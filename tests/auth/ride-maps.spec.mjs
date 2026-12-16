import { expect, test } from "@playwright/test";
import { AxeBuilder } from "@axe-core/playwright";
import { Buffer } from "node:buffer";
import { join } from "node:path";
import { account, family, session } from "./helpers.mjs";
import { authenticatedRpc } from "./rpc.mjs";

const edge = "**/functions/v1/ride-map";
const fixtureImageUrl = "http://localhost:3100/ride-map-fixture.png";
const button = (page, name) => page.getByRole("button", { name, exact: true });
const idFromUrl = (url) => new URL(url).pathname.split("/").at(-1);
const sampleImage = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAJCAIAAAC0SDtlAAAAFElEQVR4nGN4/u45SYhhVMOg0AAAO3aJ0LZ2Nb4AAAAASUVORK5CYII=",
  "base64",
);

async function rpc(page, name, args) {
  const response = await authenticatedRpc(page, name, args);
  const body = await response.text();
  const result = body.length ? JSON.parse(body) : null;
  expect(response.ok(), `${name}: ${response.status()} ${result?.code ?? ""}`).toBe(true);
  return result;
}

async function rideFixture(guardian, driver) {
  const guardianFamily = idFromUrl(await family(guardian.page, "Map test family", "Map test guardian"));
  const driverFamily = idFromUrl(await family(driver.page, "Map driver family", "Map test driver"));
  const driverId = (await session(driver.page)).user.id;
  const circle = await rpc(guardian.page, "create_circle", {
    p_family_id: guardianFamily,
    p_name: "Map test circle",
  });
  const [invite] = await rpc(guardian.page, "create_invitation", {
    p_kind: "circle",
    p_scope_id: circle,
    p_email: driver.email,
  });
  await rpc(driver.page, "accept_invitation", {
    p_kind: "circle",
    p_token: invite.token,
    p_family_id: driverFamily,
    p_display_name: "Map test driver",
  });
  const child = await rpc(guardian.page, "save_own_child", {
    p_id: crypto.randomUUID(),
    p_family_id: guardianFamily,
    p_display_name: "Map test rider",
    p_seat_requirement: "standard",
    p_revision: 0,
  });
  const car = await rpc(driver.page, "save_vehicle", {
    p_id: crypto.randomUUID(),
    p_label: "Map test car",
    p_passenger_seats: 3,
    p_version: 0,
    p_retire: false,
  });
  const now = Date.now();
  const rideId = await rpc(guardian.page, "create_ride", {
    p_id: crypto.randomUUID(),
    p_family_id: guardianFamily,
    p_circle_id: circle,
    p_pickup_summary: "Map test pickup",
    p_destination_summary: "Map test drop-off",
    p_pickup: "Private map pickup",
    p_destination: "Private map drop-off",
    p_direction: "outbound",
    p_timezone: "UTC",
    p_starts_at: new Date(now + 15 * 60_000).toISOString(),
    p_ends_at: new Date(now + 55 * 60_000).toISOString(),
    p_child_ids: [child],
    p_invited_family_ids: [],
  });
  const proposal = await rpc(guardian.page, "propose_driver", {
    p_id: crypto.randomUUID(),
    p_ride_id: rideId,
    p_family_id: guardianFamily,
    p_revision: 1,
    p_driver_id: driverId,
    p_driver_family_id: driverFamily,
    p_vehicle_id: car,
    p_vehicle_version: 1,
  });
  return { rideId, proposal, url: `/app/rides/${rideId}` };
}

function denyGeolocation(page) {
  return page.addInitScript(() => {
    const query = navigator.permissions.query.bind(navigator.permissions);
    let attempts = 0;
    Object.defineProperty(window, "locationPermissionAttempts", { get: () => attempts });
    navigator.permissions.query = (permission) => {
      if (permission.name !== "geolocation") return query(permission);
      attempts += 1;
      return Promise.resolve({ state: "denied" });
    };
  });
}

// Mapbox needs a token in production. In this journey, only the Edge response
// is projected locally, with real permission-checked database reads and writes.
async function mapResponses(page, rideId, { providerFixture = () => null } = {}) {
  let renders = 0;
  let shareStarts = 0;
  await page.route(fixtureImageUrl, (route) => route.fulfill({
    contentType: "image/png",
    body: sampleImage,
  }));
  page.on("request", (request) => {
    if (request.url().endsWith("/rpc/ride_map_start") && request.method() === "POST") shareStarts += 1;
  });
  await page.route(edge, async (route) => {
    const headers = {
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "authorization, apikey, content-type, x-client-info",
      "access-control-allow-methods": "POST, OPTIONS",
    };
    if (route.request().method() === "OPTIONS") {
      await route.fulfill({ status: 204, headers });
      return;
    }
    renders += 1;
    expect(route.request().postDataJSON()).toEqual({ rideId });
    const sample = providerFixture();
    const snapshot = sample ?? await rpc(page, "ride_map_snapshot", { p_ride_id: rideId });
    const pins = snapshot.pins.map(({ id, name, accuracy, updatedAt, expiresAt, isDriver, isYou }, index) => ({
      id, name, accuracy, updatedAt, expiresAt, isDriver, isYou, marker: String(index + 1),
    }));
    const pin = pins.find((item) => item.isDriver);
    const ready = Boolean(sample && pin);
    const expiresAt = new Date(Date.now() + 30_000).toISOString();
    await route.fulfill({
      headers,
      json: {
        status: snapshot.status,
        checkedAt: new Date().toISOString(),
        retryAfterSeconds: 0,
        pins: ready ? pins.map((item) => ({ ...item, expiresAt })) : pins,
        map: ready ? {
          status: "ready",
          imageUri: fixtureImageUrl,
          expiresAt,
          markers: [{ label: "1", x: 0.5, y: 0.5, isDriver: true }],
        } : { status: "not-configured" },
        eta: ready ? {
          status: "ready",
          arrivalAt: new Date(Date.now() + 10 * 60_000).toISOString(),
          expiresAt,
        } : { status: "not-configured" },
      },
    });
  });
  return { renders: () => renders, shareStarts: () => shareStarts };
}

test("the ride map is opt-in, offers a keyless view, and expires driver location and ETA", async ({ browser }) => {
  const [guardian, driver] = await Promise.all([
    account(browser, "map-guardian"),
    account(browser, "map-driver"),
  ]);
  try {
    const { rideId, proposal, url } = await rideFixture(guardian, driver);
    const driverMap = await mapResponses(driver.page, rideId);
    await driver.page.goto(url);
    await expect(driver.page.getByRole("heading", { name: "Can you drive this ride?" })).toBeVisible();
    await expect(button(driver.page, "Show map")).toHaveCount(0);
    expect(driverMap.renders()).toBe(0);

    await rpc(driver.page, "accept_driver_proposal", {
      p_id: proposal,
      p_revision: 2,
      p_available_seats: 3,
      p_restraints: true,
    });
    let providerFixture = null;
    const guardianMap = await mapResponses(guardian.page, rideId, { providerFixture: () => providerFixture });
    await denyGeolocation(guardian.page);
    await guardian.page.setViewportSize({ width: 390, height: 844 });
    await guardian.page.goto(url);
    await expect(button(guardian.page, "Show map")).toBeVisible();
    expect(guardianMap.renders()).toBe(0);
    expect(await guardian.page.evaluate(() => window.locationPermissionAttempts)).toBe(0);

    await button(guardian.page, "Show map").click();
    await expect(guardian.page.getByText(/map.{0,50}(configured|set up)/i)).toBeVisible();
    await expect(guardian.page.getByRole("img", { name: /ride map/i })).toHaveCount(0);
    expect(guardianMap.renders()).toBe(1);
    expect(await guardian.page.evaluate(() => window.locationPermissionAttempts)).toBe(0);

    // Reopening immediately must issue another authorized snapshot instead of
    // showing an empty card until the next minute's polling interval.
    await button(guardian.page, "Hide map").click();
    await button(guardian.page, "Show map").click();
    await expect(guardian.page.getByText(/map.{0,50}(configured|set up)/i)).toBeVisible();
    expect(guardianMap.renders()).toBe(2);
    expect(await guardian.page.evaluate(() => window.locationPermissionAttempts)).toBe(0);
    if (process.env.POOL_SCREENSHOTS_DIR) {
      await guardian.page.getByRole("heading", { name: "Ride map", exact: true })
        .evaluate((heading) => heading.scrollIntoView({ block: "center" }));
      await guardian.page.evaluate(() => document.fonts.ready);
      await guardian.page.screenshot({
        path: join(process.env.POOL_SCREENSHOTS_DIR, "pool-ride-map-keyless.png"),
        animations: "disabled",
      });
    }

    await button(guardian.page, "Share my location").click();
    await expect(guardian.page.getByText(/location permission.{0,35}(off|denied)|allow location.{0,20}settings/i)).toBeVisible();
    expect(await guardian.page.evaluate(() => window.locationPermissionAttempts)).toBe(1);
    expect(guardianMap.shareStarts()).toBe(0);
    await button(guardian.page, "Hide map").click();

    await driver.context.grantPermissions(["geolocation"]);
    await driver.context.setGeolocation({ latitude: 39.7392, longitude: -104.9903, accuracy: 15 });
    await driver.page.reload();
    await driver.page.bringToFront();
    await driver.page.clock.install();
    await expect(button(driver.page, "Show map")).toBeVisible();
    expect(driverMap.renders()).toBe(0);
    await button(driver.page, "Show map").click();
    await button(driver.page, "Share my location").click();
    await expect.poll(async () => {
      const snapshot = await rpc(driver.page, "ride_map_snapshot", { p_ride_id: rideId });
      return snapshot.pins.map(({ isDriver, isYou }) => [isDriver, isYou]);
    }).toEqual([[true, true]]);
    expect(driverMap.shareStarts()).toBe(1);

    await driver.context.setGeolocation({ latitude: 39.731, longitude: -104.9803, accuracy: 15 });
    await driver.page.clock.fastForward(25_000);
    await expect.poll(async () => {
      const snapshot = await rpc(driver.page, "ride_map_snapshot", { p_ride_id: rideId });
      return snapshot.pins[0]?.latitude;
    }).toBe(39.731);

    providerFixture = await rpc(guardian.page, "ride_map_snapshot", { p_ride_id: rideId });
    await button(driver.page, "Hide map").click();
    await expect.poll(async () => {
      const snapshot = await rpc(driver.page, "ride_map_snapshot", { p_ride_id: rideId });
      return snapshot.pins;
    }).toEqual([]);

    // Give the other participant an artificial successful map and route from
    // the captured response so clock-driven expiry also runs without a key.
    expect(providerFixture.pins).toHaveLength(1);
    await guardian.page.bringToFront();
    await guardian.page.reload();
    await guardian.page.clock.install();
    const readyMap = guardian.page.waitForResponse((response) =>
      response.url().endsWith("/functions/v1/ride-map") &&
      response.request().method() === "POST",
    );
    await button(guardian.page, "Show map").click();
    expect((await (await readyMap).json()).map.status).toBe("ready");
    const image = guardian.page.getByAltText(/ride map/i);
    const eta = guardian.page.getByText(/estimated arrival|drop.off eta/i);
    await expect(eta).toBeVisible();
    await expect(image).toBeVisible();
    await expect.poll(() => image.evaluate((node) => node.naturalWidth)).toBe(16);
    const driverPin = guardian.page.getByRole("listitem").filter({ hasText: /Map test driver.*Driver/ });
    await expect(driverPin).toBeVisible();
    await expect(driverPin.getByText("1", { exact: true })).toBeVisible();
    await expect.poll(() => guardian.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await guardian.page.clock.fastForward(31_000);
    await expect(image).toHaveCount(0);
    await expect(eta).toHaveCount(0);
    await expect(driverPin).toHaveCount(0);
  } finally {
    await Promise.all([guardian.context.close(), driver.context.close()]);
  }
});

test("Where card offers one-tap Open in Maps only when exact ride_locations are visible and meets WCAG 2.1 AA", async ({
  browser,
}) => {
  const [guardian, driver] = await Promise.all([
    account(browser, "maps-handoff-guardian"),
    account(browser, "maps-handoff-driver"),
  ]);
  try {
    const fixture = await rideFixture(guardian, driver);
    const expectedHref =
      "https://www.google.com/maps/dir/?api=1&origin=Private+map+pickup&destination=Private+map+drop-off&travelmode=driving";

    // Before accepting, the unconfirmed outside driver must not see exact addresses or Open in Maps.
    await driver.page.goto(fixture.url);
    await expect(
      driver.page.getByText("Map test pickup", { exact: true }),
    ).toBeVisible();
    await expect(
      driver.page.getByRole("link", { name: "Open in Maps" }),
    ).toHaveCount(0);
    await expect(driver.page.locator("body")).not.toContainText(
      "Private map pickup",
    );
    await expect(driver.page.locator("body")).not.toContainText(
      "Private map drop-off",
    );

    // Joined family sees exact ride_locations and one-tap Open in Maps inside Where.
    await guardian.page.goto(fixture.url);
    const guardianMapsLink = guardian.page.getByRole("link", {
      name: "Open in Maps",
    });
    await expect(guardianMapsLink).toBeVisible();
    await expect(guardianMapsLink).toHaveAttribute("href", expectedHref);
    await expect(guardianMapsLink).toHaveAttribute("target", "_blank");
    await expect(guardianMapsLink).toHaveAttribute("rel", "noopener noreferrer");

    const guardianAxe = await new AxeBuilder({ page: guardian.page })
      .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
      .analyze();
    expect(guardianAxe.violations.map(({ id }) => id)).toEqual([]);

    // Once the driver confirms, the driver also sees exact addresses and Open in Maps.
    await rpc(driver.page, "accept_driver_proposal", {
      p_id: fixture.proposal,
      p_revision: 2,
      p_available_seats: 3,
      p_restraints: true,
    });
    await driver.page.reload();
    const driverMapsLink = driver.page.getByRole("link", {
      name: "Open in Maps",
    });
    await expect(driverMapsLink).toBeVisible();
    await expect(driverMapsLink).toHaveAttribute("href", expectedHref);

    const driverAxe = await new AxeBuilder({ page: driver.page })
      .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
      .analyze();
    expect(driverAxe.violations.map(({ id }) => id)).toEqual([]);
  } finally {
    await Promise.all([guardian.context.close(), driver.context.close()]);
  }
});
