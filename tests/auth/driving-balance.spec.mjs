import { AxeBuilder } from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import {
  hoursFrom,
  upcomingRideStart,
} from "../../scripts/auth-test-dates.mjs";
import { authenticatedRpc } from "./rpc.mjs";
import {
  account,
  expectToast,
  family,
  invitation,
  joinInvitation,
  openAction,
  openAndCheck,
  visit,
} from "./helpers.mjs";

const zone = "UTC";
const inUtc = (browser) => ({
  newContext: (options) => browser.newContext({ ...options, timezoneId: zone }),
});

async function rpc(page, name, args) {
  const response = await authenticatedRpc(page, name, args);
  expect(response.ok(), name).toBe(true);
  return response.json();
}

async function checkAxe(page) {
  const axe = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
    .analyze();
  expect(
    axe.violations.map(({ id, nodes }) => ({
      id,
      html: nodes.map((n) => n.html),
    })),
  ).toEqual([]);
}

test("batch open drives sign-up and neutral recent driving balance across Circle Detail and Schedule", async ({
  browser,
}) => {
  const a = await account(inUtc(browser), "balance-a");
  const b = await account(inUtc(browser), "balance-b");

  try {
    const familyAUrl = await family(a.page, "Alpha Family", "Alex A");
    const familyA = familyAUrl.split("/").pop();
    const familyBUrl = await family(b.page, "Beta Family", "Blair B");
    const familyB = familyBUrl.split("/").pop();

    const circleId = await rpc(a.page, "create_circle", {
      p_family_id: familyA,
      p_name: "Track Circle",
    });
    const circleUrl = `/app/circles/${circleId}`;

    // Invite Beta Family to Track Circle and accept.
    await visit(a.page, circleUrl);
    const link = await invitation(a.page, b.email, "circle");
    await openAndCheck(b.page, link);
    await joinInvitation(b.page, "Track Circle");
    await expectToast(b.page, "You joined Track Circle");

    // Register Alex's car and child via authenticated RPCs.
    await rpc(a.page, "save_vehicle", {
      p_id: crypto.randomUUID(),
      p_label: "Blue Wagon",
      p_passenger_seats: 4,
      p_version: 0,
      p_retire: false,
    });
    const childAId = await rpc(a.page, "save_own_child", {
      p_id: crypto.randomUUID(),
      p_family_id: familyA,
      p_display_name: "Kid A",
      p_seat_requirement: "standard",
      p_revision: 0,
    });

    // Create 2 uncovered upcoming rides in Track Circle.
    const start = upcomingRideStart();
    const ride1 = await rpc(a.page, "create_ride", {
      p_id: crypto.randomUUID(),
      p_family_id: familyA,
      p_circle_id: circleId,
      p_pickup_summary: "North Lot",
      p_destination_summary: "Track Field",
      p_pickup: "100 North Ave",
      p_destination: "200 Track Rd",
      p_direction: "outbound",
      p_starts_at: hoursFrom(start, 2),
      p_ends_at: hoursFrom(start, 3),
      p_timezone: zone,
      p_child_ids: [childAId],
      p_invited_family_ids: [familyB],
    });
    const ride2 = await rpc(a.page, "create_ride", {
      p_id: crypto.randomUUID(),
      p_family_id: familyA,
      p_circle_id: circleId,
      p_pickup_summary: "South Lot",
      p_destination_summary: "Track Field",
      p_pickup: "300 South Ave",
      p_destination: "200 Track Rd",
      p_direction: "outbound",
      p_starts_at: hoursFrom(start, 6),
      p_ends_at: hoursFrom(start, 7),
      p_timezone: zone,
      p_child_ids: [childAId],
      p_invited_family_ids: [familyB],
    });

    // 1. Circle Detail: inspect quiet collapsible Recent driving card + Open drives batch flow.
    await visit(a.page, circleUrl);
    const balanceToggle = a.page.getByRole("button", {
      name: "Recent driving (last 30 days)",
    });
    await expect(balanceToggle).toHaveAttribute("aria-expanded", "false");
    await balanceToggle.click();
    await expect(balanceToggle).toHaveAttribute("aria-expanded", "true");
    await expect(
      a.page.getByText("2 upcoming rides need a driver"),
    ).toBeVisible();
    const balanceList = a.page.getByRole("list", {
      name: "Completed drives by family",
    });
    await expect(balanceList).toContainText("Alpha Family");
    await expect(balanceList).toContainText("Beta Family");
    await checkAxe(a.page);

    // Switch to 90-day window.
    await a.page.getByRole("radio", { name: "90 days" }).click();
    await expect(
      a.page.getByRole("button", { name: "Recent driving (last 90 days)" }),
    ).toBeVisible();

    // Open batch sign-up sheet from Circle Detail and claim both rides in one action.
    const openDrivesSheet = await openAction(
      a.page,
      "Open drives",
      "Open drives (2)",
    );
    await expect(
      openDrivesSheet.getByText("North Lot to Track Field"),
    ).toBeVisible();
    await expect(
      openDrivesSheet.getByText("South Lot to Track Field"),
    ).toBeVisible();
    await expect(
      a.page.getByRole("button", { name: "Close Open drives", exact: true }),
    ).toBeFocused();
    await checkAxe(a.page);

    await openDrivesSheet
      .getByRole("button", { name: "Confirm 2 drives" })
      .click();
    await expectToast(a.page, "You’re driving 2 rides");
    await expect(openDrivesSheet).toHaveCount(0);

    // Verify both rides are now confirmed.
    const statuses = await rpc(a.page, "driver_statuses", {
      p_ride_ids: [ride1, ride2],
    });
    expect(statuses.filter((s) => s.coverage === "confirmed")).toHaveLength(2);

    // 2. Schedule: create one more uncovered ride on the visible week and claim via Schedule's Open drives flow.
    const ride3 = await rpc(a.page, "create_ride", {
      p_id: crypto.randomUUID(),
      p_family_id: familyA,
      p_circle_id: circleId,
      p_pickup_summary: "East Lot",
      p_destination_summary: "Gym",
      p_pickup: "400 East Ave",
      p_destination: "500 Gym Blvd",
      p_direction: "outbound",
      p_starts_at: hoursFrom(start, 26),
      p_ends_at: hoursFrom(start, 27),
      p_timezone: zone,
      p_child_ids: [childAId],
      p_invited_family_ids: [familyB],
    });

    await visit(
      a.page,
      `/app/schedule?date=${hoursFrom(start, 26).slice(0, 10)}`,
    );
    const scheduleSheet = await openAction(
      a.page,
      "Open drives",
      "Open drives (1)",
    );
    await expect(scheduleSheet.getByText("East Lot to Gym")).toBeVisible();
    await expect(
      a.page.getByRole("button", { name: "Close Open drives", exact: true }),
    ).toBeFocused();
    await checkAxe(a.page);
    await scheduleSheet
      .getByRole("button", { name: "Confirm 1 drive" })
      .click();
    await expectToast(a.page, "You’re driving 1 ride");
    await expect(scheduleSheet).toHaveCount(0);

    const status3 = await rpc(a.page, "driver_status", { p_ride_id: ride3 });
    expect(status3[0].coverage).toBe("confirmed");
  } finally {
    await Promise.all([a.context.close(), b.context.close()]);
  }
});
