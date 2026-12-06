import type { Point } from "./mapbox.ts";

type Marker = { label: string; point: Point; isDriver: boolean };

const width = 640;
const height = 360;
const gridDivisions = 32768;

function project([longitude, latitude]: Point): Point {
  const clamped = Math.max(-85.05112878, Math.min(85.05112878, latitude));
  const radians = clamped * Math.PI / 180;
  return [
    longitude / 360 + 0.5,
    0.5 - Math.asinh(Math.tan(radians)) / (2 * Math.PI),
  ];
}

function wrap(value: number) {
  return value - Math.floor(value);
}

function gridCenter(values: number[]) {
  const middle = (Math.min(...values) + Math.max(...values)) / 2;
  return Math.round(middle * gridDivisions) / gridDivisions;
}

export function mapViewport(markers: Marker[], publicToken: string) {
  const [anchor] = project(markers[0].point);
  const points = markers.map(({ label, isDriver, point }) => {
    const [x, y] = project(point);
    // Keep nearby markers together even when the ride crosses the date line.
    return { label, isDriver, x: anchor + wrap(x - anchor + 0.5) - 0.5, y };
  });
  // Share the map viewport with Mapbox at grid precision. Precise marker
  // locations and the marker legend stay in Pool's authenticated response.
  const centerX = gridCenter(points.map(({ x }) => x));
  const centerY = gridCenter(points.map(({ y }) => y));
  const xRadius = Math.max(...points.map(({ x }) => Math.abs(x - centerX)));
  const yRadius = Math.max(...points.map(({ y }) => Math.abs(y - centerY)));
  const scaleLimit = Math.min(
    (width / 2 - 48) / xRadius,
    (height / 2 - 48) / yRadius,
  );
  const zoom = Math.max(
    0,
    Math.min(14, Math.floor(Math.log2(scaleLimit / 512) * 10) / 10),
  );
  const scale = 512 * 2 ** zoom;
  const longitude = (wrap(centerX) - 0.5) * 360;
  const latitude = Math.atan(Math.sinh(Math.PI * (1 - 2 * centerY))) * 180 /
    Math.PI;
  const url = new URL(
    `https://api.mapbox.com/styles/v1/mapbox/light-v11/static/${
      longitude.toFixed(8)
    },${latitude.toFixed(8)},${zoom}/${width}x${height}`,
  );
  url.searchParams.set("access_token", publicToken);
  return {
    imageUri: url.toString(),
    markers: points.map(({ label, isDriver, x, y }) => ({
      label,
      isDriver,
      x: 0.5 + (x - centerX) * scale / width,
      y: 0.5 + (y - centerY) * scale / height,
    })),
  };
}
