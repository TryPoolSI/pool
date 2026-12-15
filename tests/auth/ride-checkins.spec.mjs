import { expect, test } from "@playwright/test";
import { AxeBuilder } from "@axe-core/playwright";
import { account, family, session } from "./helpers.mjs";
import { authenticatedRpc } from "./rpc.mjs";

const idFromUrl = (url) => new URL(url).pathname.split("/").at(-1);

async function rpc(page, name, args = {}) {
  const response = await authenticatedRpc(page, name, args);
  const body = await response.text();
  const result = body.length ? JSON.parse(body) : null;
  expect(
    response.ok(),
    `${name}: ${response.status()} ${result?.code ?? ""} ${result?.message ?? ""}`,
  ).toBe(true);
  return result;
}

async function expectWcagAA(page) {
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(results.violations).toEqual([]);
}

test("joined parent and confirmed driver exchange ride check-ins, receive coarse notifications, and lock on completion", async ({
  browser,
}) => {
  const [parent, driver] = await Promise.all([
    account(browser, "checkins-parent"),
    account(browser, "checkins-driver"),
  ]);

  try {
    const parentFamily = idFromUrl(
      await family(parent.page, "Pine Family", "Morgan Parent"),
    );
    const driverFamily = idFromUrl(
      await family(driver.page, "Cedar Family", "Casey Driver"),
    );
    const driverId = (await session(driver.page)).user.id;
    const parentId = (await session(parent.page)).user.id;

    const circle = await rpc(parent.page, "create_circle", {
      p_family_id: parentFamily,
      p_name: "Check-in Circle",
    });
    const code = await rpc(driver.page, "my_personal_code");
    const [invite] = await rpc(parent.page, "create_personal_code_invitation", {
      p_kind: "circle",
      p_scope_id: circle,
      p_personal_code: code,
    });
    await rpc(driver.page, "accept_account_invitation", {
      p_id: invite.invitation_id,
      p_display_name: "Casey Driver",
      p_family_id: driverFamily,
    });

    const child = await rpc(parent.page, "save_own_child", {
      p_id: crypto.randomUUID(),
      p_family_id: parentFamily,
      p_display_name: "Riley",
      p_seat_requirement: "standard",
      p_revision: 0,
    });
    const car = await rpc(driver.page, "save_vehicle", {
      p_id: crypto.randomUUID(),
      p_label: "Blue Wagon",
      p_passenger_seats: 3,
      p_version: 0,
      p_retire: false,
    });

    const now = Date.now();
    const rideId = await rpc(parent.page, "create_ride", {
      p_id: crypto.randomUUID(),
      p_family_id: parentFamily,
      p_circle_id: circle,
      p_pickup_summary: "Oak School",
      p_destination_summary: "Swim Club",
      p_pickup: "100 Oak Street",
      p_destination: "200 Swim Lane",
      p_direction: "outbound",
      p_timezone: "UTC",
      p_starts_at: new Date(now + 20 * 60_000).toISOString(),
      p_ends_at: new Date(now + 55 * 60_000).toISOString(),
      p_child_ids: [child],
      p_invited_family_ids: [],
    });

    const proposal = await rpc(parent.page, "propose_driver", {
      p_id: crypto.randomUUID(),
      p_ride_id: rideId,
      p_family_id: parentFamily,
      p_revision: 1,
      p_driver_id: driverId,
      p_driver_family_id: driverFamily,
      p_vehicle_id: car,
      p_vehicle_version: 1,
    });
    await rpc(driver.page, "accept_driver_proposal", {
      p_id: proposal,
      p_revision: 2,
      p_available_seats: 3,
      p_restraints: true,
    });

    // Driver opens Ride Detail and taps a one-tap check-in preset.
    await driver.page.goto(`/app/rides/${rideId}`);
    const driverPanel = driver.page.getByRole("region", {
      name: "Day-of check-ins",
    });
    await expect(driverPanel).toBeVisible();
    await driverPanel
      .getByRole("button", { name: "Running 5 min late", exact: true })
      .click();

    const driverBanner = driver.page.getByRole("region", {
      name: "Latest check-in",
    });
    await expect(driverBanner).toContainText(
      "Latest check-in: Running 5 min late",
    );
    await expect(driverBanner).toContainText("Casey Driver (You) · Driver");

    // Parent opens Ride Detail, sees the latest check-in banner and timeline, and posts a custom status note.
    await parent.page.goto(`/app/rides/${rideId}`);
    const parentBanner = parent.page.getByRole("region", {
      name: "Latest check-in",
    });
    await expect(parentBanner).toContainText(
      "Latest check-in: Running 5 min late",
    );
    await expect(parentBanner).toContainText("Casey Driver · Driver");

    const parentPanel = parent.page.getByRole("region", {
      name: "Day-of check-ins",
    });
    const privateNote = "Waiting by the north gate with Riley";
    await parentPanel
      .getByLabel("Short status note (optional)")
      .fill(privateNote);
    await parentPanel
      .getByRole("button", { name: "Post status note", exact: true })
      .click();

    await expect(parentBanner).toContainText("Latest check-in: Status note");
    await expect(parentBanner).toContainText(privateNote);

    const timeline = parentPanel.getByRole("list", {
      name: "Check-in timeline",
    });
    const timelineItems = timeline.getByRole("listitem");
    await expect(timelineItems).toHaveCount(2);
    await expect(timelineItems.nth(0)).toContainText("Running 5 min late");
    await expect(timelineItems.nth(1)).toContainText("Status note");
    await expect(timelineItems.nth(1)).toContainText(privateNote);

    // Accessibility check (WCAG 2.1 AA) with banner, composer, and timeline visible.
    await expectWcagAA(parent.page);

    // Driver checks notification inbox: sees coarse, privacy-safe check-in update (no free-text note leak).
    await driver.page.goto("/app/notifications");
    const driverUpdates = driver.page.getByRole("region", {
      name: "Updates",
      exact: true,
    });
    await expect(driverUpdates).toContainText(
      "Morgan posted a ride status note",
    );
    await expect(driverUpdates).not.toContainText(privateNote);

    // Complete the ride and verify check-ins lock automatically while keeping the timeline readable.
    const handoff = (version) => ({
      p_ride_id: rideId,
      p_child_id: child,
      p_revision: 2,
      p_version: version,
    });
    await rpc(parent.page, "designate_recipient", {
      ...handoff(0),
      p_recipient_id: parentId,
    });
    await rpc(driver.page, "record_pickup", {
      ...handoff(1),
      p_request_id: crypto.randomUUID(),
    });
    await rpc(driver.page, "report_arrival", {
      ...handoff(2),
      p_request_id: crypto.randomUUID(),
    });
    await rpc(parent.page, "confirm_handoff", {
      ...handoff(3),
      p_request_id: crypto.randomUUID(),
    });

    await parent.page.reload();
    const lockedPanel = parent.page.getByRole("region", {
      name: "Day-of check-ins",
    });
    await expect(lockedPanel).toContainText(
      "Check-ins are locked because this ride is complete.",
    );
    await expect(
      lockedPanel.getByRole("button", { name: "Running 5 min late" }),
    ).toHaveCount(0);
    await expect(
      lockedPanel.getByRole("list", { name: "Check-in timeline" }),
    ).toContainText(privateNote);

    // Accessibility check (WCAG 2.1 AA) in locked state.
    await expectWcagAA(parent.page);
  } finally {
    await Promise.all([parent.context.close(), driver.context.close()]);
  }
});
