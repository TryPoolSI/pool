import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, fireEvent, waitFor } from "@testing-library/react-native";
import { router } from "expo-router";
import Schedule from "@/features/app/schedule/page";
import { createClient } from "@/lib/supabase/client";
import { addDays, daysRange } from "@/lib/rides";

let mockParams: Record<string, string | undefined> = {};

jest.mock("expo-router", () => ({
  router: {
    push: jest.fn(),
    replace: jest.fn(),
    setParams: jest.fn((patch: Record<string, string | undefined>) => {
      mockParams = { ...mockParams, ...patch };
    }),
  },
  usePathname: () => "/app/schedule",
  useLocalSearchParams: () => mockParams,
  Link: jest.requireActual("react-native").Text,
}));
jest.mock("@/services/session", () => ({
  useSession: () => ({ user: { id: "adult-1" }, ready: true, error: null }),
}));
jest.mock("@/lib/supabase/client", () => ({ createClient: jest.fn() }));
jest.mock("@/lib/rides", () => ({
  ...jest.requireActual("@/lib/rides"),
  deviceTimezone: () => "America/Denver",
}));

const ZONE = "America/Denver";
const DAY_RE =
  /^(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday),?\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)/;
let rpcSpy: jest.Mock;
let client: QueryClient;

const labelOf = (n: { props: Record<string, unknown> }) =>
  String(n.props["aria-label"] ?? n.props.accessibilityLabel ?? "");

function monthCells() {
  return screen.queryAllByRole("button", { name: DAY_RE });
}

function monthCell(month: string, day: number) {
  const re = new RegExp(`\\b${month}\\s+${day}\\b`);
  const cell = monthCells().find((n) => re.test(labelOf(n)));
  if (!cell) throw new Error(`Missing month cell matching ${re}`);
  return cell;
}

const offerCalls = () =>
  rpcSpy.mock.calls
    .filter(([fn]) => fn === "ride_offers")
    .map(([, args]) => args as { p_from: string; p_until: string });

const ui = () => (
  <QueryClientProvider client={client}>
    <Schedule />
  </QueryClientProvider>
);

beforeEach(() => {
  jest.clearAllMocks();
  mockParams = {};
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  rpcSpy = jest.fn().mockResolvedValue({ data: [], error: null });
  jest.mocked(createClient).mockReturnValue({
    rpc: (name: string, args: Record<string, unknown>) => {
      const response = rpcSpy(name, args);
      const builder = {
        order: () => builder,
        range: () => response,
      };
      return name === "ride_offers" ? builder : response;
    },
  } as unknown as ReturnType<typeof createClient>);
});
afterEach(() => client.clear());

test("Month DST range key reuses same-month data and preserves selected date into Week", async () => {
  mockParams = { view: "month", date: "2026-03-14" };
  const { rerender } = await render(ui());
  await waitFor(() => expect(monthCell("March", 14)).toHaveAccessibleName(/no rides/));
  expect(screen.getByRole("radio", { name: "Month" })).toBeChecked();
  expect(screen.queryAllByRole("tab")).toHaveLength(0);
  expect(screen.getByRole("button", { name: "Previous month" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Next month" })).toBeTruthy();

  const cells = monthCells();
  expect(cells).toHaveLength(35);
  expect(labelOf(cells[0])).toMatch(/Sunday,?\s+(Mar|March)\s+1\b/);
  expect(labelOf(cells[cells.length - 1])).toMatch(/^Saturday/);
  expect(monthCell("March", 14)).toBeSelected();

  expect(offerCalls()).toEqual([{
    p_from: "2026-03-01T07:00:00.000Z",
    p_until: "2026-04-05T06:00:00.000Z",
  }]);

  await fireEvent.press(monthCell("March", 18));
  expect(router.setParams).toHaveBeenCalledWith(expect.objectContaining({ date: "2026-03-18" }));
  await rerender(ui());
  expect(monthCell("March", 18)).toBeSelected();
  expect(offerCalls()).toHaveLength(1);

  await fireEvent.press(screen.getByRole("radio", { name: "Week" }));
  await rerender(ui());

  await waitFor(() => expect(screen.getAllByRole("tab")).toHaveLength(7));
  const tab = screen.getByRole("tab", { name: /\bMar 18\b/ });
  expect(tab).toBeSelected();
  await waitFor(() => expect(tab).toHaveAccessibleName(/no rides/));
  expect(offerCalls()).toHaveLength(2);
  const validWeeks = Array.from({ length: 7 }, (_, i) => daysRange(addDays("2026-03-18", -i), 7, ZONE));
  expect(validWeeks).toContainEqual({ from: offerCalls()[1].p_from, until: offerCalls()[1].p_until });
});

test("pending and failed month navigation guards stale period data and recovers on retry", async () => {
  mockParams = { view: "month", date: "2026-03-10" };
  const { rerender } = await render(ui());
  await waitFor(() => expect(monthCell("March", 10)).toHaveAccessibleName(/no rides/));

  let resolveApril!: (v: { data: unknown[]; error: null }) => void;
  rpcSpy.mockImplementationOnce(() => new Promise((r) => { resolveApril = r; }));

  await fireEvent.press(screen.getByRole("button", { name: "Next month" }));
  await rerender(ui());
  await waitFor(() => expect(offerCalls()).toHaveLength(2));
  expect(offerCalls()[1].p_from).toBe(daysRange("2026-03-29", 35, ZONE).from);
  expect(screen.getByRole("heading", { name: "April 2026" })).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "March 2026" })).toBeNull();
  expect(monthCell("April", 12)).toHaveAccessibleName(/loading rides/);

  resolveApril({ data: [], error: null });
  await waitFor(() => expect(monthCell("April", 12)).toHaveAccessibleName(/no rides/));

  rpcSpy.mockResolvedValueOnce({ data: null, error: { message: "Network unavailable" } });
  await fireEvent.press(screen.getByRole("button", { name: "Next month" }));
  await rerender(ui());

  await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
  rpcSpy.mockResolvedValue({ data: [], error: null });
  await fireEvent.press(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  expect(offerCalls().at(-1)?.p_from).toBe(daysRange("2026-04-26", monthCells().length, ZONE).from);
});
