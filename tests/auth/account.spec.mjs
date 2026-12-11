import { expect, test } from "@playwright/test";
import { account, authMail, closeAction, expectToast, openAction, session, submitSignIn } from "./helpers.mjs";

test("Account saves and clears private details and accepts the old Profile link", async ({ browser }) => {
  const person = await account(browser, "private-details");
  const { page } = person;
  const phone = "+1 303 555 0100";
  const address = "123 Example Street, Unit 4\nDenver, CO 80202";
  try {
    await page.goto("/app/profile");
    await expect(page).toHaveURL(/\/app\/account$/);
    await expect(page.getByRole("heading", { level: 1, name: "Account" })).toBeVisible();

    const edit = () => openAction(page, "Edit details");
    let dialog = await edit();
    await dialog.getByLabel("Name", { exact: true }).fill("Updated adult");
    await dialog.getByLabel("Phone number (optional)").fill(phone);
    await dialog.getByLabel("Home address (optional)").fill(address);
    await dialog.getByRole("button", { name: "Save details", exact: true }).click();
    await expect(dialog).toHaveCount(0);

    await page.reload();
    dialog = await edit();
    await expect(dialog.getByLabel("Name", { exact: true })).toHaveValue("Updated adult");
    await expect(dialog.getByLabel("Phone number (optional)")).toHaveValue(phone);
    await expect(dialog.getByLabel("Home address (optional)")).toHaveValue(address);
    await dialog.getByLabel("Name", { exact: true }).fill("Discarded edit");
    await closeAction(page, "Edit details");
    dialog = await edit();
    await expect(dialog.getByLabel("Name", { exact: true })).toHaveValue("Updated adult");
    await dialog.getByLabel("Phone number (optional)").clear();
    await dialog.getByLabel("Home address (optional)").clear();
    await dialog.getByRole("button", { name: "Save details", exact: true }).click();
    await expect(dialog).toHaveCount(0);

    await page.reload();
    dialog = await edit();
    await expect(dialog.getByLabel("Phone number (optional)")).toHaveValue("");
    await expect(dialog.getByLabel("Home address (optional)")).toHaveValue("");
    await page.goto("/app/vehicles");
    await expect(page.getByRole("button", { name: "Add a car", exact: true })).toHaveCount(0);
    await page.getByRole("link", { name: "Set up your family", exact: true }).click();
    await expect(page).toHaveURL(/\/app\/welcome$/);
    await page.getByLabel("Family name").fill("Account test family");
    await expect(page.getByLabel("Your name", { exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Create family", exact: true }).click();
    await expectToast(page, "Family created");
    await expect(page).toHaveURL(/\/app\/families\/[a-f0-9-]{36}$/);
    await expect(page.getByText("Updated adult", { exact: true }).first()).toBeVisible();
  } finally {
    await person.context.close();
  }
});

test("email change requires both inboxes and preserves the browser's existing identity", async ({ browser }) => {
  const owner = await account(browser, "email-change-owner");
  const other = await account(browser, "email-change-other");
  const fresh = await browser.newContext();
  const newEmail = `pool-changed-${crypto.randomUUID()}@example.test`;
  try {
    const ownerId = (await session(owner.page)).user.id;
    const otherId = (await session(other.page)).user.id;
    await owner.page.goto("/app/account");
    await expect(owner.page.getByText(owner.email, { exact: true })).toBeVisible();
    const dialog = await openAction(owner.page, "Change email");
    await dialog.getByLabel("New email address").fill(newEmail);
    await dialog.getByRole("button", { name: "Send confirmation", exact: true }).click();
    const [currentLink, newLink] = await Promise.all([
      authMail(owner.email, "email_change"),
      authMail(newEmail, "email_change"),
    ]);
    await expect(dialog.getByRole("status")).toContainText(/both/i);
    await expect(owner.page.getByText(owner.email, { exact: true })).toBeVisible();

    const confirmation = (page) => page.getByRole("button", { name: "Confirm email change", exact: true });
    await other.page.goto(currentLink.link);
    await confirmation(other.page).click();
    await expect(other.page.getByRole("status")).toContainText(/other email/i);
    expect((await session(other.page)).user.id).toBe(otherId);
    await owner.page.reload();
    await expect(owner.page.getByText(owner.email, { exact: true })).toBeVisible();

    await other.page.goto(newLink.link);
    await confirmation(other.page).click();
    await expect(other.page.getByRole("status")).toContainText(/email.*(?:updated|changed)/i);
    expect((await session(other.page)).user.id).toBe(otherId);
    await owner.page.reload();
    await expect(owner.page.getByText(newEmail, { exact: true })).toBeVisible();

    const signIn = await fresh.newPage();
    await signIn.goto("/sign-in?next=/app/account");
    await submitSignIn(signIn, owner.email);
    await expect(signIn.getByRole("alert")).toContainText("didn’t work");
    await submitSignIn(signIn, newEmail);
    await expect(signIn).toHaveURL(/\/app\/account$/);
    await expect(signIn.getByText(newEmail, { exact: true })).toBeVisible();
    await expect.poll(async () => (await session(signIn))?.user.id).toBe(ownerId);

    await other.page.goto(newLink.link);
    await confirmation(other.page).click();
    await expect(other.page.getByRole("heading", { level: 1 })).toContainText(/could not be used/i);
    expect((await session(other.page)).user.id).toBe(otherId);
  } finally {
    await Promise.all([owner.context.close(), other.context.close(), fresh.close()]);
  }
});
