import { expect, test } from "@playwright/test";
import { AxeBuilder } from "@axe-core/playwright";
import { account, expectToast, family, session } from "./helpers.mjs";
import { authenticatedRpc } from "./rpc.mjs";
import { captureState } from "./presentation.mjs";

const idFromUrl = (url) => new URL(url).pathname.split("/").at(-1);
const stopsEdge = "**/functions/v1/ride-stops";

async function rpc(page, name, args) {
  const response = await authenticatedRpc(page, name, args);
  const body = await response.text();
  const result = body.length ? JSON.parse(body) : null;
  expect(response.ok(), `${name}: ${response.status()} ${result?.code ?? ""}`).toBe(true);
  return result;
}

async function checkAccessible(page) {
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
    .analyze();
  expect(
    results.violations.map(({ id, nodes }) => ({
      id,
      targets: nodes.map((n) => n.target),
    })),
  ).toEqual([]);
  await expect
    .poll(() =>
      page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    )
    .toBe(true);
}

test("multi-stop pickups and drop-offs protect unjoined invitees, support home-address prefill, manual reorder, and confirmed suggestions", async ({
  browser,
}) => {
  const [creator, invitee, driver] = await Promise.all([
    account(browser, "stops-creator"),
    account(browser, "stops-invitee"),
    account(browser, "stops-driver"),
  ]);
  try {
    const creatorFamily = idFromUrl(
      await family(creator.page, "Maple Family", "Creator Adult"),
    );
    const inviteeFamily = idFromUrl(
      await family(invitee.page, "Oak Family", "Invitee Adult"),
    );
    const driverFamily = idFromUrl(
      await family(driver.page, "Pine Driver Family", "Driver Adult"),
    );
    const driverId = (await session(driver.page)).user.id;

    // Save private home addresses in account_details for one-tap prefill.
    const creatorHome = "101 Maple Crest Way, Denver, CO";
    const inviteeHome = "202 Oak Valley Rd, Denver, CO";
    await rpc(creator.page, "save_account_details", {
      p_display_name: "Creator Adult",
      p_home_address: creatorHome,
    });
    await rpc(invitee.page, "save_account_details", {
      p_display_name: "Invitee Adult",
      p_home_address: inviteeHome,
    });

    const circle = await rpc(creator.page, "create_circle", {
      p_family_id: creatorFamily,
      p_name: "Multi-stop Circle",
    });
    for (const [person, fam, name] of [
      [invitee, inviteeFamily, "Invitee Adult"],
      [driver, driverFamily, "Driver Adult"],
    ]) {
      const [invite] = await rpc(creator.page, "create_invitation", {
        p_kind: "circle",
        p_scope_id: circle,
        p_email: person.email,
      });
      await rpc(person.page, "accept_invitation", {
        p_kind: "circle",
        p_token: invite.token,
        p_family_id: fam,
        p_display_name: name,
      });
    }

    await rpc(creator.page, "save_own_child", {
      p_id: crypto.randomUUID(),
      p_family_id: creatorFamily,
      p_display_name: "Sam Maple",
      p_seat_requirement: "standard",
      p_revision: 0,
    });
    await rpc(invitee.page, "save_own_child", {
      p_id: crypto.randomUUID(),
      p_family_id: inviteeFamily,
      p_display_name: "Mia Oak",
      p_seat_requirement: "booster",
      p_revision: 0,
    });
    const car = await rpc(driver.page, "save_vehicle", {
      p_id: crypto.randomUUID(),
      p_label: "Honda Odyssey",
      p_passenger_seats: 5,
      p_version: 0,
      p_retire: false,
    });

    // Creator creates a multi-stop pickup ride on /app/rides/new using one-tap home-address prefill.
    await creator.page.goto("/app/rides/new?date=2027-11-10");
    await expect(
      creator.page.getByRole("heading", { level: 1, name: "Plan a ride" }),
    ).toBeVisible();
    await creator.page.getByLabel("Pickup", { exact: true }).fill("07:30");
    await creator.page.getByLabel("Drop-off", { exact: true }).fill("08:15");
    await creator.page.getByLabel("From", { exact: true }).fill("West Neighborhood");
    await creator.page.getByLabel("To", { exact: true }).fill("Lincoln Elementary");

    await creator.page
      .getByRole("checkbox", { name: "Multiple pickup stops" })
      .click();
    await creator.page
      .getByRole("button", { name: "Use my home address for pickup", exact: true })
      .click();
    await expect(
      creator.page.getByLabel("Your pickup stop address", { exact: true }),
    ).toHaveValue(creatorHome);
    await creator.page
      .getByLabel("Your pickup stop label (optional)", { exact: true })
      .fill("Maple Porch");

    await checkAccessible(creator.page);

    await creator.page
      .getByRole("button", { name: "Create ride", exact: true })
      .click();
    await expectToast(creator.page, "Ride created");
    await expect(creator.page).toHaveURL(/\/app\/rides\/[a-f0-9-]{36}$/);
    const rideId = idFromUrl(creator.page.url());
    const rideUrl = `/app/rides/${rideId}`;

    // Creator sees stop 1 on Ride Detail.
    const creatorStops = creator.page.getByRole("region", { name: "Stops" });
    await expect(creatorStops.getByText("1. Maple Porch")).toBeVisible();
    await expect(creatorStops.getByText(creatorHome)).toBeVisible();

    // Unjoined invitee must NEVER see stops or private addresses on Ride Detail or Schedule.
    await invitee.page.goto("/app/schedule");
    await expect(invitee.page.getByText(creatorHome)).toHaveCount(0);
    await expect(invitee.page.getByText("Maple Porch")).toHaveCount(0);

    await invitee.page.goto(rideUrl);
    await expect(
      invitee.page.getByRole("heading", { name: "Are your children joining this ride?" }),
    ).toBeVisible();
    await expect(invitee.page.getByRole("region", { name: "Stops" })).toHaveCount(0);
    await expect(invitee.page.getByText(creatorHome)).toHaveCount(0);
    await expect(invitee.page.getByText("Maple Porch")).toHaveCount(0);

    // Invitee joins the ride, then uses "Change riders" with one-tap home-address prefill to supply their pickup stop.
    await invitee.page.getByRole("button", { name: "Join ride", exact: true }).click();
    await expectToast(invitee.page, "You’re in");
    await expect(invitee.page.getByRole("region", { name: "Stops" })).toBeVisible();
    await expect(invitee.page.getByText(creatorHome)).toBeVisible();

    await invitee.page.getByRole("button", { name: "Change riders", exact: true }).click();
    const ridersDialog = invitee.page.getByRole("dialog", { name: "Change riders" });
    await expect(ridersDialog).toBeVisible();
    await ridersDialog
      .getByRole("button", { name: "Use my home address for pickup", exact: true })
      .click();
    await expect(
      ridersDialog.getByLabel("Your pickup stop address", { exact: true }),
    ).toHaveValue(inviteeHome);
    await ridersDialog
      .getByLabel("Your pickup stop label (optional)", { exact: true })
      .fill("Oak Driveway");
    await ridersDialog.getByRole("button", { name: "Save riders", exact: true }).click();
    await expectToast(invitee.page, "Riders and stops updated");

    // Non-creator joined participant sees both ordered stops, but NEVER sees reorder or suggest buttons.
    const inviteeStops = invitee.page.getByRole("region", { name: "Stops" });
    await expect(inviteeStops.getByText("1. Maple Porch")).toBeVisible();
    await expect(inviteeStops.getByText("2. Oak Driveway")).toBeVisible();
    await expect(inviteeStops.getByText(inviteeHome)).toBeVisible();
    await expect(inviteeStops.getByRole("button", { name: /Move .* up/i })).toHaveCount(0);
    await expect(inviteeStops.getByRole("button", { name: /Suggest fastest/i })).toHaveCount(0);

    // Creator reloads and manually reorders stops using Move down.
    await creator.page.reload();
    await expect(creatorStops.getByText("1. Maple Porch")).toBeVisible();
    await expect(creatorStops.getByText("2. Oak Driveway")).toBeVisible();
    await creatorStops.getByRole("button", { name: "Move Maple Porch down", exact: true }).click();
    await expect(creatorStops.getByText("1. Oak Driveway")).toBeVisible();
    await expect(creatorStops.getByText("2. Maple Porch")).toBeVisible();

    // Confirmed driver (non-riding family) confirms driving and sees ordered stops + reorder + suggest controls.
    const [latestOffer] = await rpc(creator.page, "ride_offer", { p_id: rideId });
    const proposal = await rpc(creator.page, "propose_driver", {
      p_id: crypto.randomUUID(),
      p_ride_id: rideId,
      p_family_id: creatorFamily,
      p_revision: latestOffer.revision,
      p_driver_id: driverId,
      p_driver_family_id: driverFamily,
      p_vehicle_id: car,
      p_vehicle_version: 1,
    });
    // Before confirming, driver cannot see stops.
    await driver.page.goto(rideUrl);
    await expect(driver.page.getByRole("region", { name: "Stops" })).toHaveCount(0);
    await expect(driver.page.getByText(creatorHome)).toHaveCount(0);

    await rpc(driver.page, "accept_driver_proposal", {
      p_id: proposal,
      p_revision: latestOffer.revision + 1,
      p_available_seats: 5,
      p_restraints: true,
    });

    // Mock Edge Function response: first keyless fallback, then ready suggestion requiring explicit confirmation.
    let mode = "not-configured";
    const stopRows = await driver.page.evaluate(async (id) => {
      // Read stop IDs via session in page isn't needed; we'll read via RPC below.
      return id;
    }, rideId);
    expect(stopRows).toBe(rideId);

    const optContext = await rpc(driver.page, "ride_stops_optimization_context", {
      p_ride_id: rideId,
      p_kind: "pickup",
      p_reserve: false,
    });
    const currentStopIds = optContext.stops.map((stop) => stop.id);
    const reversedStopIds = [...currentStopIds].reverse();

    await driver.page.route(stopsEdge, async (route) => {
      const headers = {
        "access-control-allow-origin": "*",
        "access-control-allow-headers": "authorization, apikey, content-type, x-client-info",
        "access-control-allow-methods": "POST, OPTIONS",
      };
      if (route.request().method() === "OPTIONS") {
        await route.fulfill({ status: 204, headers });
        return;
      }
      expect(route.request().postDataJSON()).toEqual({ rideId, kind: "pickup" });
      if (mode === "not-configured") {
        await route.fulfill({
          headers,
          json: { status: "not-configured", kind: "pickup" },
        });
        return;
      }
      await route.fulfill({
        headers,
        json: {
          status: "ready",
          kind: "pickup",
          suggestedStopIds: reversedStopIds,
          alreadyOptimal: false,
          durationSeconds: 780,
        },
      });
    });

    await driver.page.reload();
    const driverStops = driver.page.getByRole("region", { name: "Stops" });
    await expect(driverStops.getByText("1. Oak Driveway")).toBeVisible();
    await expect(driverStops.getByText("2. Maple Porch")).toBeVisible();

    // Keyless fallback shows helpful message without errors.
    await driverStops
      .getByRole("button", { name: "Suggest fastest pickup order", exact: true })
      .click();
    await expect(
      driverStops.getByText(/aren’t configured on this server/i),
    ).toBeVisible();

    // Ready suggestion shows preview WITHOUT changing persisted order until user clicks Apply.
    mode = "ready";
    await driverStops
      .getByRole("button", { name: "Suggest fastest pickup order", exact: true })
      .click();
    const preview = driverStops.getByRole("region", { name: "Suggested stop order" });
    await expect(preview).toBeVisible();
    await expect(preview.getByText(/about 13 min/)).toBeVisible();
    // Order in the list is STILL Oak Driveway first until confirmed!
    await expect(driverStops.getByText("1. Oak Driveway")).toBeVisible();

    // Confirm applying the suggested order -> order updates and persists across reload!
    await preview
      .getByRole("button", { name: "Apply suggested order", exact: true })
      .click();
    await expect(preview).toHaveCount(0);
    await expect(driverStops.getByText("Suggested stop order applied.")).toBeVisible();
    await expect(driverStops.getByText("1. Maple Porch", { exact: true })).toBeVisible();
    await expect(driverStops.getByText("2. Oak Driveway", { exact: true })).toBeVisible();
    await driver.page.reload();
    await expect(driverStops.getByText("1. Maple Porch", { exact: true })).toBeVisible();
    await expect(driverStops.getByText("2. Oak Driveway", { exact: true })).toBeVisible();

    // Full WCAG 2.1 AA + touch target + viewport overflow checks on desktop, phone, and 320px!
    await captureState(driver.page, "ride-stops-driver", "Stops");
    await captureState(creator.page, "ride-stops-creator", "Stops");
  } finally {
    await Promise.all([
      creator.context.close(),
      invitee.context.close(),
      driver.context.close(),
    ]);
  }
});
