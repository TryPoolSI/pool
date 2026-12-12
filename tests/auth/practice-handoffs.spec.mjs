import { Buffer } from "node:buffer";
import { expect, test } from "@playwright/test";
import {
  account,
  addChild,
  family,
  expectToast,
  openAction,
  refresh,
  visit,
} from "./helpers.mjs";
import {
  authenticatedRpc,
  designateOwnRecipient,
  privateChildId,
  sessionToken,
} from "./rpc.mjs";

const button = (scope, name) =>
  scope.getByRole("button", { name, exact: true });
const title = (page, name) =>
  page.getByRole("heading", { level: 1, name, exact: true });
const minutesFromNow = (minutes) =>
  new Date(Date.now() + minutes * 60_000).toISOString();

async function rpc(page, name, args) {
  const response = await authenticatedRpc(page, name, args);
  const body = await response.json();
  expect(response.ok(), `${name}: ${JSON.stringify(body)}`).toBe(true);
  return body;
}

test("practice handoff through settings, request, driver arrival and separate receipt", async ({
  browser,
}) => {
  const zone = new Date().getUTCHours() >= 20 ? "Asia/Tokyo" : "UTC";
  const device = {
    newContext: (options) =>
      browser.newContext({ ...options, timezoneId: zone }),
  };
  const [guardian, adult, driver] = await Promise.all([
    account(device, "practice-guardian"),
    account(device, "practice-adult"),
    account(device, "practice-driver"),
  ]);
  try {
    const [guardianFamily, adultFamily, driverFamily] = (
      await Promise.all([
        family(guardian.page, "Practice family", "Pascal Parent"),
        family(adult.page, "Volunteer family", "Val Volunteer"),
        family(driver.page, "Driver family", "Drew Driver"),
      ])
    ).map((url) => new URL(url).pathname.split("/").at(-1));
    const circle = await rpc(guardian.page, "create_circle", {
      p_family_id: guardianFamily,
      p_name: "Practice circle",
    });
    for (const [person, familyId, name] of [
      [adult, adultFamily, "Val Volunteer"],
      [driver, driverFamily, "Drew Driver"],
    ]) {
      const [invite] = await rpc(guardian.page, "create_invitation", {
        p_kind: "circle",
        p_scope_id: circle,
        p_email: person.email,
      });
      await rpc(person.page, "accept_invitation", {
        p_kind: "circle",
        p_token: invite.token,
        p_family_id: familyId,
        p_display_name: name,
      });
    }
    await visit(adult.page, `/app/circles/${circle}`);
    await adult.page
      .getByRole("link", { name: "Offer to meet children at practice" })
      .click();
    await expect(title(adult.page, "Practice handoffs")).toBeVisible();
    await expect(
      adult.page.getByText("Your family hasn’t added any children yet."),
    ).toBeVisible();
    const availability = adult.page.getByRole("switch", {
      name: "Families in Practice circle can ask me to meet children at practice",
    });
    await expect(availability).not.toBeChecked();
    await availability.click();
    await expect(availability).toBeChecked();
    await expect(adult.page.getByRole("dialog")).toHaveCount(0);

    await addChild(guardian.page, "Kai");
    const child = await privateChildId(guardian.page, "Kai");
    const planRide = (invited = []) =>
      rpc(guardian.page, "create_ride", {
        p_id: crypto.randomUUID(),
        p_family_id: guardianFamily,
        p_circle_id: circle,
        p_pickup_summary: "School gate",
        p_pickup: "Private school gate",
        p_destination_summary: "Practice field",
        p_destination: "450 Practice Lane",
        p_starts_at: minutesFromNow(38),
        p_ends_at: minutesFromNow(78),
        p_timezone: "UTC",
        p_direction: "outbound",
        p_child_ids: [child],
        p_invited_family_ids: invited,
      });
    const ride = await planRide();
    await visit(guardian.page, `/app/rides/${ride}`);
    const ask = () => openAction(guardian.page, "Ask someone from my circle");
    let dialog = await ask();
    await expect(
      dialog.getByText(/No approved adults are available/),
    ).toBeVisible();
    await dialog.getByRole("link", { name: "Manage trusted adults" }).click();
    await expect(title(guardian.page, "Practice handoffs")).toBeVisible();
    await button(guardian.page, "Add Val Volunteer").click();
    await expect(button(guardian.page, "Remove Val Volunteer")).toBeVisible();
    await guardian.page.getByRole("link", { name: "Return to ride" }).click();
    dialog = await ask();
    await expect(button(dialog, "Ask Val Volunteer")).toHaveCount(0);
    await button(dialog, "Choose Val Volunteer, Volunteer family").click();
    await expect(dialog.getByText(/450 Practice Lane/)).toBeVisible();
    await expect(dialog.getByText(/Reply by/)).toBeVisible();
    const attempted = [];
    await guardian.page.route("**/rpc/request_handoff", async (route) => {
      attempted.push(route.request().postDataJSON().p_request_id);
      if (attempted.length === 1) await route.abort();
      else await route.continue();
    });
    await button(dialog, "Ask Val Volunteer").click();
    await expect(dialog.getByRole("alert")).toBeVisible();
    await button(dialog, "Ask Val Volunteer").click();
    await expect(dialog).toHaveCount(0);
    expect(attempted).toHaveLength(2);
    expect(attempted[0]).toBe(attempted[1]);
    await expect(
      guardian.page.getByText(/Waiting for Val Volunteer to reply/),
    ).toBeVisible();

    await adult.page.setViewportSize({ width: 320, height: 780 });
    await visit(adult.page, "/app");
    await expect(
      adult.page.getByText("1 ride needs you", { exact: true }),
    ).toBeVisible();
    await visit(adult.page, "/app/attention");
    const reply = adult.page.getByRole("link", {
      name: /Reply to request for Kai at Practice field/,
    });
    await expect(reply).toBeVisible();
    await expect(adult.page.getByText(/School gate/)).toHaveCount(0);
    await reply.click();
    await expect(title(adult.page, "Meet Kai at practice")).toBeVisible();
    const requestUrl = adult.page.url();
    await expect(adult.page.getByText("450 Practice Lane")).toHaveCount(0);
    await expect(adult.page.getByText(/confirm separately/)).toBeVisible();
    const accept = button(adult.page, "I can meet Kai");
    expect((await accept.boundingBox()).height).toBeGreaterThanOrEqual(44);
    expect(
      await adult.page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(320);
    await accept.focus();
    await adult.page.keyboard.press("Enter");
    await expect(adult.page.getByText("Driver still needed.")).toBeVisible();
    await expect(adult.page.getByText("450 Practice Lane")).toBeVisible();
    await expect(button(adult.page, "I have Kai")).toHaveCount(0);

    const token = await sessionToken(driver.context);
    const driverId = JSON.parse(
      Buffer.from(token.split(".")[1], "base64url").toString(),
    ).sub;
    const vehicle = await rpc(driver.page, "save_vehicle", {
      p_id: crypto.randomUUID(),
      p_label: "Practice car",
      p_passenger_seats: 3,
      p_version: 0,
      p_retire: false,
    });
    const proposal = await rpc(guardian.page, "propose_driver", {
      p_id: crypto.randomUUID(),
      p_ride_id: ride,
      p_family_id: guardianFamily,
      p_revision: 1,
      p_driver_id: driverId,
      p_driver_family_id: driverFamily,
      p_vehicle_id: vehicle,
      p_vehicle_version: 1,
    });
    await rpc(driver.page, "accept_driver_proposal", {
      p_id: proposal,
      p_revision: 2,
      p_available_seats: 3,
      p_restraints: true,
    });
    await visit(driver.page, `/app/rides/${ride}`);
    await expect(
      driver.page.getByText("Val Volunteer", { exact: true }),
    ).toBeVisible();
    await button(driver.page, "Picked up Kai").click();
    await expect(button(driver.page, "Arrived with Kai")).toBeVisible();
    await button(driver.page, "Arrived with Kai").click();
    await refresh(adult.page);
    await expect(button(adult.page, "I can’t make it")).toHaveCount(0);
    await expect(
      adult.page.getByText("Tap when Kai is with you."),
    ).toBeVisible();
    await button(adult.page, "I have Kai").click();
    await expect(title(adult.page, "Handoff complete")).toBeVisible();
    await expect(adult.page.getByText("450 Practice Lane")).toHaveCount(0);
    await visit(guardian.page, requestUrl);
    await expect(title(guardian.page, "Request unavailable")).toBeVisible();
    await expect(
      guardian.page.getByRole("link", { name: "Back to Today" }),
    ).toBeVisible();

    const replanRide = await planRide();
    await visit(guardian.page, `/app/rides/${replanRide}`);
    const askVal = async () => {
      const sheet = await ask();
      await button(sheet, "Choose Val Volunteer, Volunteer family").click();
      await button(sheet, "Ask Val Volunteer").click();
      await expect(sheet).toHaveCount(0);
    };
    await askVal();
    await visit(adult.page, "/app/attention");
    await adult.page
      .getByRole("link", { name: /Reply to request for Kai/ })
      .click();
    await button(adult.page, "I can’t").click();
    await expect(title(adult.page, "Request unavailable")).toBeVisible();
    await visit(guardian.page, "/app");
    await expect(
      guardian.page.getByRole("heading", { name: "1 ride needs you" }),
    ).toBeVisible();
    await visit(guardian.page, "/app/attention");
    await guardian.page
      .getByRole("region", { name: "Needs you" })
      .getByRole("link", { name: /Choose meeting plan/ })
      .click();
    await expect(
      guardian.page.getByRole("heading", { name: "Choose a new meeting plan" }),
    ).toBeVisible();
    const review = button(guardian.page, "Review who meets your child");
    await review.focus();
    await guardian.page.keyboard.press("Enter");
    await expect(
      guardian.page.getByRole("heading", { name: "Kai", exact: true }),
    ).toBeFocused();
    await expect(
      guardian.page.getByText(
        "Val Volunteer declined. Choose a new meeting plan for Kai.",
      ),
    ).toBeVisible();

    await askVal();
    await visit(
      adult.page,
      `/app/families/${adultFamily}/handoffs?circle=${circle}`,
    );
    await availability.click();
    const pause = adult.page.getByRole("dialog", {
      name: "Pause availability",
    });
    await expect(pause.getByText(/This ends 1 meeting plan/)).toBeVisible();
    await expect(pause.getByText(/Kai · Practice field/)).toBeVisible();
    await expect(pause.getByRole("link")).toHaveCount(0);
    // The guardian sends a replacement while the affected set is on screen.
    await askVal();
    await button(pause, "Pause availability").click();
    await expect(pause.getByRole("alert")).toHaveText(/affected plans changed/);
    await button(pause, "Pause availability").click();
    await expect(pause).toHaveCount(0);
    await expect(availability).not.toBeChecked();
    await refresh(guardian.page);
    await expect(
      guardian.page.getByText(
        "Val Volunteer is unavailable for this handoff. Choose a new meeting plan for Kai.",
      ),
    ).toBeVisible();
    await button(guardian.page, "I’ll meet Kai").click();
    await expect(guardian.page.getByText("You", { exact: true })).toBeVisible();
    await expect(
      guardian.page.getByRole("heading", { name: "Choose a new meeting plan" }),
    ).toHaveCount(0);

    // Val can receive their child as a guardian and Kai by separate request.
    await availability.click();
    await expect(availability).toBeChecked();
    await visit(adult.page, `/app/families/${adultFamily}`);
    await addChild(adult.page, "Rae");
    const ownChild = await privateChildId(adult.page, "Rae");
    const mixed = await planRide([adultFamily]);
    await rpc(adult.page, "respond_to_ride_invitation", {
      p_ride_id: mixed,
      p_family_id: adultFamily,
      p_revision: 1,
      p_accept: true,
      p_child_ids: [ownChild],
    });
    await designateOwnRecipient(adult.page, mixed, ownChild, 2);
    await visit(guardian.page, `/app/rides/${mixed}`);
    await askVal();
    const mixedDriver = await rpc(guardian.page, "propose_driver", {
      p_id: crypto.randomUUID(),
      p_ride_id: mixed,
      p_family_id: guardianFamily,
      p_revision: 2,
      p_driver_id: driverId,
      p_driver_family_id: driverFamily,
      p_vehicle_id: vehicle,
      p_vehicle_version: 1,
    });
    await rpc(driver.page, "accept_driver_proposal", {
      p_id: mixedDriver,
      p_revision: 3,
      p_available_seats: 3,
      p_restraints: true,
    });
    await visit(driver.page, `/app/rides/${mixed}`);
    await expect(
      driver.page.getByText("Pickup waiting", { exact: true }),
    ).toBeVisible();
    await expect(
      driver.page.getByRole("button", { name: /^Picked up/ }),
    ).toHaveCount(0);
    await visit(driver.page, "/app/driving");
    await expect(
      driver.page.getByText("Pickup waiting", { exact: true }),
    ).toBeVisible();
    await visit(driver.page, "/app/attention");
    await expect(
      driver.page.getByText("Pickup waiting", { exact: true }),
    ).toBeVisible();
    await expect(
      driver.page.getByRole("button", { name: /^Picked up/ }),
    ).toHaveCount(0);
    const [mixedOffer] = await rpc(guardian.page, "ride_offer", {
      p_id: mixed,
    });
    const mixedDay = new Intl.DateTimeFormat("sv-SE", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date(mixedOffer.starts_at));
    await visit(guardian.page, `/app/schedule?date=${mixedDay}`);
    await expect(
      guardian.page.getByRole("link", { name: /Pickup waiting/ }),
    ).toBeVisible();

    await visit(adult.page, "/app/attention");
    await adult.page
      .getByRole("link", { name: /Reply to request for Kai/ })
      .click();
    await button(adult.page, "I can meet Kai").click();
    await expect(adult.page.getByText("Drew Driver is driving.")).toBeVisible();
    await visit(driver.page, `/app/rides/${mixed}`);
    await button(driver.page, "Picked up everyone").click();
    await button(driver.page, "Arrived with everyone").click();
    await expectToast(driver.page, "Arrived");
    await visit(adult.page, `/app/rides/${mixed}`);
    await expect(button(adult.page, "I have Rae")).toBeVisible();
    await expect(
      adult.page.getByRole("link", { name: "Confirm receipt for Kai" }),
    ).toBeVisible();
    await visit(adult.page, "/app");
    await expect(
      adult.page.getByRole("heading", { name: "1 ride needs you" }),
    ).toBeVisible();
    await visit(adult.page, "/app/attention");
    const ownReceipt = button(adult.page, "I have Rae");
    const externalReceipt = adult.page.getByRole("link", {
      name: /Confirm receipt for Kai/,
    });
    await expect(ownReceipt).toBeVisible();
    await expect(externalReceipt).toBeVisible();
    await ownReceipt.click();
    await expect(ownReceipt).toHaveCount(0);
    await externalReceipt.click();
    await button(adult.page, "I have Kai").click();
    await expect(title(adult.page, "Handoff complete")).toBeVisible();
    await visit(adult.page, `/app/rides/${mixed}`);
    await expect(button(adult.page, "History")).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    const history = adult.page.getByRole("listitem");
    await expect(
      history.filter({ hasText: /Val Volunteer met Rae$/ }),
    ).toHaveCount(1);
    await expect(
      history.filter({ hasText: /Val Volunteer met Kai$/ }),
    ).toHaveCount(1);
  } finally {
    await Promise.all([
      guardian.context.close(),
      adult.context.close(),
      driver.context.close(),
    ]);
  }
});
