import { readFileSync } from "node:fs";
import { AxeBuilder } from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { account, family } from "./helpers.mjs";
import { authenticatedRpc } from "./rpc.mjs";

const idFromUrl = (url) => new URL(url).pathname.split("/").at(-1);

async function rpc(page, name, args = {}) {
  const response = await authenticatedRpc(page, name, args);
  const body = await response.text();
  const result = body.length ? JSON.parse(body) : null;
  expect(response.ok(), `${name}: ${response.status()} ${result?.code ?? ""}`).toBe(
    true,
  );
  return result;
}

test("parent manages calendar subscription link and downloads coarse ride ICS", async ({
  browser,
}) => {
  const owner = await account(browser, "cal-owner");
  try {
    const familyId = idFromUrl(
      await family(owner.page, "Pine Family", "Pine Parent"),
    );
    const circleId = await rpc(owner.page, "create_circle", {
      p_family_id: familyId,
      p_name: "U10 Soccer",
    });

    const privateChildName = "Private Pine Child";
    const privatePickup = "123 Secret Pickup Ct";
    const privateDropoff = "456 Secret Dropoff Ave";

    const childId = await rpc(owner.page, "save_own_child", {
      p_id: crypto.randomUUID(),
      p_family_id: familyId,
      p_display_name: privateChildName,
      p_seat_requirement: "standard",
      p_revision: 0,
    });

    const start = new Date(Date.now() + 2 * 3600_000).toISOString();
    const end = new Date(Date.now() + 3 * 3600_000).toISOString();
    const rideId = await rpc(owner.page, "create_ride", {
      p_id: crypto.randomUUID(),
      p_family_id: familyId,
      p_circle_id: circleId,
      p_pickup_summary: "Cedar Corner",
      p_destination_summary: "North Fields",
      p_pickup: privatePickup,
      p_destination: privateDropoff,
      p_direction: "outbound",
      p_timezone: "UTC",
      p_starts_at: start,
      p_ends_at: end,
      p_child_ids: [childId],
      p_invited_family_ids: [],
    });

    await owner.page.goto("/app/account/calendar");
    await expect(
      owner.page.getByRole("heading", { level: 1, name: "Calendar sync" }),
    ).toBeVisible();
    await expect(
      owner.page.getByRole("button", { name: "Create calendar link" }),
    ).toBeVisible();

    const axeInactive = await new AxeBuilder({ page: owner.page })
      .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
      .analyze();
    expect(axeInactive.violations.map(({ id }) => id)).toEqual([]);

    await owner.page
      .getByRole("button", { name: "Create calendar link" })
      .click();

    const linkField = owner.page.getByLabel("Calendar subscription link", {
      exact: true,
    });
    await expect(linkField).toBeVisible();
    const linkValue = await linkField.inputValue();
    expect(linkValue).toMatch(
      /\/functions\/v1\/calendar-feed\?token=[a-f0-9]{64}$/,
    );
    await expect(
      owner.page.getByRole("button", { name: "Copy calendar link" }),
    ).toBeVisible();
    await expect(
      owner.page.getByRole("button", { name: "Open in Apple / Outlook" }),
    ).toBeVisible();
    await expect(
      owner.page.getByRole("button", { name: "Add to Google Calendar" }),
    ).toBeVisible();

    const axeActive = await new AxeBuilder({ page: owner.page })
      .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
      .analyze();
    expect(axeActive.violations.map(({ id }) => id)).toEqual([]);

    const checkbox = owner.page.getByRole("checkbox", {
      name: "Include rides you haven’t replied to yet",
    });
    await checkbox.click();
    await owner.page.getByRole("button", { name: "Save preference" }).click();
    await expect(owner.page.getByRole("status")).toContainText(
      "Calendar sync preference saved.",
    );

    await owner.page.getByRole("button", { name: "Replace link" }).click();
    await expect(owner.page.getByRole("status")).toContainText(
      "New calendar link ready.",
    );
    expect(await linkField.inputValue()).not.toBe(linkValue);

    await owner.page
      .getByRole("button", { name: "Turn off calendar link" })
      .click();
    await expect(
      owner.page.getByRole("button", { name: "Create calendar link" }),
    ).toBeVisible();

    await owner.page.goto(`/app/rides/${rideId}`);
    const addToCal = owner.page.getByRole("button", {
      name: "Add to calendar (.ics)",
    });
    await expect(addToCal).toBeVisible();

    const [download] = await Promise.all([
      owner.page.waitForEvent("download"),
      addToCal.click(),
    ]);
    const path = await download.path();
    expect(path).toBeTruthy();
    const icsText = readFileSync(path, "utf8");
    expect(icsText).toContain("BEGIN:VCALENDAR");
    expect(icsText).toContain("SUMMARY:Carpool: Cedar Corner → North Fields");
    expect(icsText).toContain("LOCATION:North Fields");
    expect(icsText).not.toContain(privatePickup);
    expect(icsText).not.toContain(privateDropoff);
    expect(icsText).not.toContain(privateChildName);
  } finally {
    await owner.context.close();
  }
});
