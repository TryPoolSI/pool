import { expect, test } from "@playwright/test";
import { AxeBuilder } from "@axe-core/playwright";
import { account, expectToast, submitSignIn } from "./helpers.mjs";
import { captureState } from "./presentation.mjs";
import { authenticatedRpc } from "./rpc.mjs";

async function rpc(page, name, args = {}) {
  const response = await authenticatedRpc(page, name, args);
  expect(response.ok(), `${name}: ${await response.text()}`).toBe(true);
  return response.json();
}

const bell = (page) => page.getByRole("link", { name: /^Notifications,/ });
const needs = (page) =>
  page.getByRole("region", { name: "Needs you", exact: true });
const updates = (page) =>
  page.getByRole("region", { name: "Updates", exact: true });
const settings = "/app/notifications/settings";

test("one inbox follows invitation and ride decisions across two accounts", async ({
  browser,
}) => {
  const [owner, driver] = await Promise.all([
    account(browser, "notifications-owner"),
    account(browser, "notifications-driver"),
  ]);
  const secondDevice = await browser.newContext();
  try {
    const familyA = await rpc(owner.page, "create_family", {
      p_name: "Sky family",
      p_display_name: "Sky Parent",
    });
    const circle = await rpc(owner.page, "create_circle", {
      p_family_id: familyA,
      p_name: "Pool practice",
    });
    const code = await rpc(driver.page, "my_personal_code");
    const [invite] = await rpc(owner.page, "create_personal_code_invitation", {
      p_kind: "circle",
      p_scope_id: circle,
      p_personal_code: code,
    });
    await driver.page.setViewportSize({ width: 320, height: 844 });
    await driver.page.reload();
    await expect(bell(driver.page)).toHaveAccessibleName(
      "Notifications, 1 action needed, 0 unread updates",
    );
    await bell(driver.page).click();
    await expect(needs(driver.page)).toContainText("Review an invitation");
    await captureState(driver.page, "notifications-inbox");
    await expect(
      driver.page.getByRole("link", { name: "Review invitation", exact: true }),
    ).toHaveAttribute(
      "href",
      `/app/invitations?invitation=${invite.invitation_id}`,
    );
    await driver.page
      .getByRole("link", { name: "Review invitation", exact: true })
      .click();
    await expect(
      driver.page.getByRole("heading", { name: /Join circle.*Pool practice/ }),
    ).toBeVisible();
    const familyB = await rpc(driver.page, "accept_account_invitation", {
      p_id: invite.invitation_id,
      p_display_name: "River Parent",
      p_new_family_name: "River family",
    });

    const child = await rpc(owner.page, "save_own_child", {
      p_id: crypto.randomUUID(),
      p_family_id: familyA,
      p_display_name: "Sky child",
      p_seat_requirement: "standard",
      p_revision: 0,
    });
    await rpc(driver.page, "save_own_child", {
      p_id: crypto.randomUUID(),
      p_family_id: familyB,
      p_display_name: "River child",
      p_seat_requirement: "standard",
      p_revision: 0,
    });
    const vehicle = await rpc(driver.page, "save_vehicle", {
      p_id: crypto.randomUUID(),
      p_label: "River car",
      p_passenger_seats: 3,
      p_version: 0,
      p_retire: false,
    });
    const ride = await rpc(owner.page, "create_ride", {
      p_id: crypto.randomUUID(),
      p_circle_id: circle,
      p_family_id: familyA,
      p_pickup_summary: "Library lot",
      p_destination_summary: "Practice",
      p_pickup: "Private library address",
      p_destination: "Private practice address",
      p_direction: "outbound",
      p_timezone: "UTC",
      p_starts_at: new Date(Date.now() + 4 * 3600_000).toISOString(),
      p_ends_at: new Date(Date.now() + 5 * 3600_000).toISOString(),
      p_child_ids: [child],
      p_invited_family_ids: [familyB],
    });
    const { user } = await driver.page.evaluate(() =>
      JSON.parse(localStorage.getItem("pool-auth-v2")),
    );
    await rpc(owner.page, "propose_driver", {
      p_id: crypto.randomUUID(),
      p_ride_id: ride,
      p_family_id: familyA,
      p_revision: 1,
      p_driver_id: user.id,
      p_driver_family_id: familyB,
      p_vehicle_id: vehicle,
      p_vehicle_version: 1,
    });
    await driver.page.goto("/app/notifications");
    await expect(needs(driver.page).getByRole("listitem")).toHaveCount(1);
    await expect(needs(driver.page)).toContainText(
      "Decide whether your children are riding",
    );
    await expect(needs(driver.page)).toContainText(
      "Reply to a driving request",
    );
    await expect(needs(driver.page)).not.toContainText(
      "Private library address",
    );
    await needs(driver.page).getByRole("link", { name: "Open ride" }).click();
    const next = driver.page.getByRole("region", { name: "Your next step" });
    await expect(next).toHaveCount(1);
    await expect(next.getByRole("button", { name: "Join ride" })).toBeVisible();
    await expect(
      next.getByRole("button", { name: "Yes, I’ll drive" }),
    ).toBeVisible();
    await next.getByRole("button", { name: "Join ride" }).click();
    await expectToast(driver.page, "You’re in");
    await next.getByRole("button", { name: "Yes, I’ll drive" }).click();
    await expectToast(driver.page, "You’re driving");
    await driver.page.goto("/app/notifications");
    await expect(needs(driver.page)).not.toContainText(
      "Reply to a driving request",
    );

    await owner.page.goto("/app/notifications");
    await expect(updates(owner.page)).toContainText("River is driving");
    await expect(updates(owner.page)).toContainText("Unread");
    await owner.page.goto("/app");
    await owner.page
      .getByRole("region", { name: "What changed" })
      .getByRole("link", { name: /River is driving/ })
      .click();
    await expect(owner.page).toHaveURL(new RegExp(ride));
    await owner.page.goto("/app/notifications");
    await expect(
      updates(owner.page)
        .getByRole("listitem")
        .filter({ hasText: "River is driving" }),
    ).not.toContainText("Unread");
    await updates(owner.page)
      .getByRole("button", { name: "Mark all updates read" })
      .click();
    await expect(updates(owner.page)).not.toContainText("Unread");

    await driver.page.goto(settings);
    await expect(
      driver.page.getByRole("heading", { name: "Push alerts on your devices" }),
    ).toBeVisible();
    await expect(
      driver.page
        .getByRole("radiogroup", { name: "When I’m driving" })
        .getByRole("radio", { name: "30 min" }),
    ).toBeChecked();
    await expect(
      driver.page
        .getByRole("radiogroup", { name: "When my family is riding" })
        .getByRole("radio", { name: "Off" }),
    ).toBeChecked();
    await expect(
      driver.page
        .getByRole("radiogroup", { name: "Ride cancellations" })
        .getByRole("radio", { name: "On" }),
    ).toBeChecked();
    await captureState(driver.page, "notification-settings");
    await driver.page.emulateMedia({
      forcedColors: "active",
      reducedMotion: "reduce",
    });
    const familyReminder = driver.page.getByRole("radiogroup", {
      name: "When my family is riding",
    });
    await familyReminder.getByRole("radio", { name: "15 min" }).click();
    await expect(
      familyReminder.getByRole("radio", { name: "15 min" }),
    ).toBeChecked();
    const cancellations = driver.page.getByRole("radiogroup", {
      name: "Ride cancellations",
    });
    const quiet = cancellations.getByRole("radio", { name: "Quiet" });
    await quiet.focus();
    await expect(quiet).toBeFocused();
    await driver.page.keyboard.press("Space");
    await expect(quiet).toBeChecked();
    const axe = await new AxeBuilder({ page: driver.page })
      .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
      .analyze();
    expect(axe.violations.map(({ id }) => id)).toEqual([]);

    const other = await secondDevice.newPage();
    await other.goto(`/sign-in?next=${settings}`);
    await submitSignIn(other, driver.email);
    await expect(other).toHaveURL(new RegExp(settings));
    const otherGroup = other.getByRole("radiogroup", {
      name: "Rider changes when I drive",
    });
    await otherGroup.getByRole("radio", { name: "Off" }).click();
    await other.getByRole("button", { name: "Save", exact: true }).click();
    await expect(
      other
        .getByRole("status")
        .filter({ hasText: "Notification settings saved." }),
    ).toBeVisible();
    const save = driver.page.getByRole("button", { name: "Save", exact: true });
    await save.click();
    await expect(driver.page.getByRole("alert")).toContainText(
      "Your settings changed on another device.",
    );
    await expect(quiet).toBeChecked();
    await expect(
      driver.page
        .getByRole("radiogroup", { name: "Rider changes when I drive" })
        .getByRole("radio", { name: "Off" }),
    ).toBeChecked();
    await save.click();
    await expect(
      driver.page
        .getByRole("status")
        .filter({ hasText: "Notification settings saved." }),
    ).toBeVisible();
    await other.reload();
    await expect(
      other
        .getByRole("radiogroup", { name: "Ride cancellations" })
        .getByRole("radio", { name: "Quiet" }),
    ).toBeChecked();
    await expect(
      other
        .getByRole("radiogroup", { name: "When my family is riding" })
        .getByRole("radio", { name: "15 min" }),
    ).toBeChecked();

    const [current] = await rpc(owner.page, "ride_offer", { p_id: ride });
    await rpc(owner.page, "cancel_ride", {
      p_ride_id: ride,
      p_family_id: familyA,
      p_revision: current.revision,
    });
    await driver.page.goto("/app/notifications");
    await expect(updates(driver.page)).toContainText("The ride was cancelled");
    await expect(bell(driver.page)).toHaveAccessibleName(
      "Notifications, 0 actions needed, 0 unread updates",
    );
  } finally {
    await Promise.all([
      owner.context.close(),
      driver.context.close(),
      secondDevice.close(),
    ]);
  }
});
