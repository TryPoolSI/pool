import { expect, test } from "@playwright/test";
import { AxeBuilder } from "@axe-core/playwright";
import { account } from "./helpers.mjs";
import { authenticatedRpc } from "./rpc.mjs";

async function rpc(page, name, args = {}) {
  const response = await authenticatedRpc(page, name, args);
  expect(response.ok(), `${name}: ${await response.text()}`).toBe(true);
  return response.json();
}

test("parent creates a weekly series and invited family batch-joins all occurrences", async ({
  browser,
}) => {
  const [owner, invitee] = await Promise.all([
    account(browser, "series-owner"),
    account(browser, "series-invitee"),
  ]);

  try {
    const familyA = await rpc(owner.page, "create_family", {
      p_name: "Cedar family",
      p_display_name: "Cedar Parent",
    });
    const circle = await rpc(owner.page, "create_circle", {
      p_family_id: familyA,
      p_name: "U9 Soccer",
    });
    const code = await rpc(invitee.page, "my_personal_code");
    const [invite] = await rpc(owner.page, "create_personal_code_invitation", {
      p_kind: "circle",
      p_scope_id: circle,
      p_personal_code: code,
    });
    const familyB = await rpc(invitee.page, "accept_account_invitation", {
      p_id: invite.invitation_id,
      p_display_name: "Birch Parent",
      p_new_family_name: "Birch family",
    });

    await rpc(owner.page, "save_own_child", {
      p_id: crypto.randomUUID(),
      p_family_id: familyA,
      p_display_name: "Cedar Kid",
      p_seat_requirement: "standard",
      p_revision: 0,
    });
    await rpc(invitee.page, "save_own_child", {
      p_id: crypto.randomUUID(),
      p_family_id: familyB,
      p_display_name: "Birch Kid",
      p_seat_requirement: "booster",
      p_revision: 0,
    });

    await owner.page.goto("/app/rides/series/new");
    await expect(
      owner.page.getByRole("heading", { name: "Plan a ride series" }),
    ).toBeVisible();

    await owner.page.getByLabel("Series name", { exact: true }).fill("Tuesday Practice");
    await owner.page.getByLabel("From", { exact: true }).fill("Cedar Corner");
    await owner.page.getByLabel("To", { exact: true }).fill("North Fields");

    const previewHeading = owner.page.getByRole("heading", {
      name: /^Preview \(\d+ rides?\)$/,
    });
    await expect(previewHeading).toBeVisible();

    const axeNew = await new AxeBuilder({ page: owner.page })
      .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
      .analyze();
    expect(axeNew.violations.map(({ id }) => id)).toEqual([]);

    await owner.page.getByRole("button", { name: /^Create \d+ rides?$/ }).click();
    await expect(owner.page).toHaveURL(/\/app\/rides\/series\/[a-f0-9-]+$/i);
    await expect(
      owner.page.getByRole("heading", { name: "Tuesday Practice" }),
    ).toBeVisible();

    const seriesUrl = new URL(owner.page.url()).pathname;

    // Invitee opens the series and batch-joins all invited occurrences in one tap.
    await invitee.page.goto(seriesUrl);
    await expect(
      invitee.page.getByRole("heading", { name: /^Reply to \d+ invited rides?$/ }),
    ).toBeVisible();

    const axeDetail = await new AxeBuilder({ page: invitee.page })
      .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
      .analyze();
    expect(axeDetail.violations.map(({ id }) => id)).toEqual([]);

    await invitee.page.getByRole("button", { name: /^Join \d+ rides?$/ }).click();
    await expect(invitee.page.getByRole("status")).toContainText(/^Joined \d+ rides?\.$/);
    await expect(
      invitee.page.getByRole("heading", { name: /^Reply to \d+ invited rides?$/ }),
    ).toHaveCount(0);

    // Clicking "Open ride →" shows the "Series: Tuesday Practice →" back-link.
    await invitee.page.getByRole("link", { name: "Open ride →" }).first().click();
    await expect(invitee.page).toHaveURL(/\/app\/rides\/[a-f0-9-]+$/i);
    await expect(
      invitee.page.getByRole("link", { name: "Series: Tuesday Practice →" }),
    ).toBeVisible();
  } finally {
    await Promise.all([owner.context.close(), invitee.context.close()]);
  }
});
