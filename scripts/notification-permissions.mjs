import assert from "node:assert/strict";
import pg from "pg";
import { setup } from "./handoff-permissions.mjs";

async function rpc(db, name, args = {}) {
  const { data, error } = await db.rpc(name, args);
  assert.ifError(error);
  return data;
}

async function denied(db, name, args, code) {
  const { error } = await db.rpc(name, args);
  assert.ok(error, `${name} was allowed`);
  if (code) assert.equal(error.code, code, error.message);
}

const page = (person, section, args) =>
  rpc(person.db, "notifications", {
    p_section: section,
    p_limit: 100,
    ...args,
  });
const rideCards = async (person, section, ride) =>
  (await page(person, section)).items.filter(
    (item) => item.ride_id === ride.ride,
  );
const updates = (person, ride) => rideCards(person, "updates", ride);
const duties = async (person, ride) =>
  (await rideCards(person, "actions", ride)).flatMap((item) =>
    item.responsibilities.map((duty) => duty.kind),
  );
const accept = (person, reply) =>
  rpc(person.db, "accept_driver_proposal", {
    ...reply,
    p_available_seats: 3,
    p_restraints: true,
  });
const command = (ride, child, version) => ({
  p_ride_id: ride.ride,
  p_child_id: child,
  p_revision: ride.revision,
  p_version: version,
});
const step = (person, name, ride, child, version) =>
  rpc(person.db, name, {
    ...command(ride, child, version),
    p_request_id: crypto.randomUUID(),
  });
const designate = (person, ride, child, recipient, version = 0) =>
  rpc(person.db, "designate_recipient", {
    ...command(ride, child, version),
    p_recipient_id: recipient.id,
  });

async function invite(owner, person, kind = "guardian", scope = owner.family) {
  const code = await rpc(person.db, "my_personal_code");
  const [record] = await rpc(owner.db, "create_personal_code_invitation", {
    p_kind: kind,
    p_scope_id: scope,
    p_personal_code: code,
  });
  return record.invitation_id;
}

export async function notificationUpgradeIdentity(status) {
  const { a, b, d, confirmed, proposed } = await setup(status);
  const covered = await confirmed();
  const pending = await proposed();
  return async () => {
    assert.deepEqual(await duties(d, pending), ["reply_to_driver_request"]);
    assert.deepEqual(
      (await updates(a, covered)).map(({ kind, unread }) => [kind, unread]),
      [["driver_set", false]],
    );
    assert.deepEqual(
      (await updates(d, covered)).map(({ kind, unread }) => [kind, unread]),
      [["family_joined", false]],
    );
    assert.ok(
      (
        await rpc(b.db, "ride_updates", {
          p_since: new Date(Date.now() - 3600_000).toISOString(),
        })
      ).some((row) => row.ride_id === covered.ride),
    );
  };
}

export async function notificationPermissionTests(status, sql) {
  const {
    a,
    b,
    d,
    out,
    bGuardian: g,
    driverGuardian: candidate,
    children: [ca, cb],
    circle,
    car,
    planned,
    proposed,
    confirmed,
    anon,
  } = await setup(status);
  for (const [name, args] of [
    ["notification_summary", {}],
    ["notifications", { p_section: "actions" }],
    ["notification_preferences", {}],
    ["mark_notifications_read", { p_keys: ["absent"] }],
    ["save_notification_preferences", { p_version: 0, p_settings: {} }],
    ["pending_account_invitations_page", {}],
  ])
    await denied(anon, name, args);
  for (const table of [
    "notification_reads",
    "notification_deliveries",
    "ride_reminder_dispatches",
  ])
    assert.equal(
      sql(
        `select has_table_privilege('authenticated','pool_private.${table}','select')`,
      ),
      "f",
    );
  assert.equal(
    sql(
      "select has_function_privilege('authenticated','pool_private.notification_update_sources(uuid,timestamptz)','execute')",
    ),
    "f",
  );
  for (const role of ["anon", "authenticated"]) {
    for (const fn of [
      "ride_reminders_due(timestamptz,integer)",
      "ride_reminder_delivered(uuid,uuid,text,timestamptz)",
      "ride_reminder_release(uuid,uuid,text)",
      "claim_reminder_push_deliveries(uuid,uuid,text,integer)",
    ]) {
      assert.equal(
        sql(
          `select has_function_privilege('${role}','pool_private.${fn}','execute')`,
        ),
        "f",
      );
      assert.equal(
        sql(
          `select has_function_privilege('${role}','public.${fn}','execute')`,
        ),
        "f",
      );
    }
  }
  for (const fn of [
    "ride_reminders_due(timestamptz,integer)",
    "ride_reminder_delivered(uuid,uuid,text,timestamptz)",
    "ride_reminder_release(uuid,uuid,text)",
    "claim_reminder_push_deliveries(uuid,uuid,text,integer)",
  ]) {
    assert.equal(
      sql(
        `select has_function_privilege('service_role','public.${fn}','execute')`,
      ),
      "t",
    );
  }
  await denied(anon, "ride_reminders_due", {});
  await denied(a.db, "ride_reminders_due", {});

  const prefs = await rpc(b.db, "notification_preferences");
  assert.equal(prefs.version, 0);
  assert.deepEqual(prefs.defaults, {
    account_invitations: "on",
    ride_invitations: "on",
    driving_requests: "on",
    trip_steps: "on",
    cancellations: "on",
    coverage: "on",
    driver_roster: "on",
    family_decisions: "quiet",
    receiving_guardian: "on",
    child_progress: "on",
    trip_completion: "quiet",
    membership: "on",
  });
  assert.deepEqual(prefs.settings, prefs.defaults);
  assert.deepEqual(prefs.reminder_defaults, { driver: "30m", family: "off" });
  assert.deepEqual(prefs.reminders, { driver: "30m", family: "off" });
  assert.deepEqual(await rpc(out.db, "notification_summary"), {
    action_count: 0,
    invitation_count: 0,
    home_reply_count: 0,
    unread_count: 0,
    home_updates: [],
  });
  const initialSnapshots = sql(
    "select count(*) from pool_private.notification_snapshots",
  );
  await rpc(b.db, "notification_summary");
  assert.equal(
    sql("select count(*) from pool_private.notification_snapshots"),
    initialSnapshots,
  );

  // Invitations are visible even without a profile. Pin a target beyond the
  // first 100, and never reveal the same target to a different account.
  const adminAccount = await (async () => {
    const { createClient } = await import("@supabase/supabase-js");
    const create = (key) =>
      createClient(status.API_URL, key, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
    const email = `notification-no-profile-${crypto.randomUUID()}@example.test`;
    const password = `Pool-${crypto.randomUUID()}`;
    const admin = create(status.SERVICE_ROLE_KEY);
    const account = await admin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
    });
    assert.ifError(account.error);
    const db = create(status.PUBLISHABLE_KEY || status.ANON_KEY);
    assert.ifError(
      (await db.auth.signInWithPassword({ email, password })).error,
    );
    return { id: account.data.user.id, db };
  })();
  const target = await invite(a, adminAccount);
  assert.deepEqual(
    (await page(adminAccount, "actions")).items.map(
      (item) => item.invitation_id,
    ),
    [target],
  );
  assert.equal(
    (
      await rpc(out.db, "pending_account_invitations_page", {
        p_target_id: target,
      })
    ).target,
    null,
  );
  sql(`insert into public.invitations(kind,family_id,delivery_mode,recipient_id,recipient_code_last4,created_by,created_at,expires_at)
    select 'guardian','${a.family}','account','${adminAccount.id}','AAAA','${a.id}',clock_timestamp() + interval '1 second',
      clock_timestamp() + interval '8 days' from generate_series(1,104)`);
  const invitationPage = await rpc(
    adminAccount.db,
    "pending_account_invitations_page",
    { p_limit: 100, p_target_id: target },
  );
  assert.equal(invitationPage.target.id, target);
  assert.equal(invitationPage.items.length, 100);
  assert.ok(
    invitationPage.items.every(
      (item) => item.id !== target && !("code" in item),
    ),
  );
  const remaining = await rpc(
    adminAccount.db,
    "pending_account_invitations_page",
    { p_cursor: invitationPage.next_cursor, p_target_id: target },
  );
  assert.equal(remaining.items.length, 4);
  assert.equal(remaining.target, null);
  assert.equal(
    (await rpc(adminAccount.db, "my_pending_invitations")).length,
    100,
  );
  const first = await page(adminAccount, "actions");
  assert.equal(first.total, 105);
  const second = await page(adminAccount, "actions", {
    p_cursor: first.next_cursor,
  });
  assert.equal(second.items.length, 5);
  assert.equal(
    new Set([...first.items, ...second.items].map((item) => item.key)).size,
    105,
  );
  await rpc(adminAccount.db, "decline_invitation", { p_id: target });
  assert.equal(
    (
      await rpc(adminAccount.db, "pending_account_invitations_page", {
        p_target_id: target,
      })
    ).target,
    null,
  );
  const restarted = await page(adminAccount, "actions", {
    p_cursor: first.next_cursor,
  });
  assert.equal(restarted.restarted, true);
  assert.equal(restarted.items.length, 100);
  assert.ok(
    (await page(a, "updates")).items.some(
      (item) => item.kind === "invitation_declined",
    ),
  );
  await denied(
    adminAccount.db,
    "notifications",
    { p_section: "updates", p_cursor: first.next_cursor },
    "PT400",
  );
  for (const cursor of [
    "null",
    "{}",
    "bad",
    '{"section":"updates","time":"infinity"}',
  ])
    await denied(
      a.db,
      "notifications",
      { p_section: "updates", p_cursor: cursor },
      "PT400",
    );
  await denied(a.db, "mark_notifications_read", { p_keys: [] }, "PT400");
  await denied(
    a.db,
    "mark_notifications_read",
    { p_keys: Array(101).fill("absent") },
    "PT400",
  );
  await denied(
    a.db,
    "mark_notifications_read",
    { p_keys: ["absent"], p_snapshot: crypto.randomUUID() },
    "PT400",
  );
  await rpc(a.db, "mark_notifications_read", {
    p_keys: ["absent", "ride/" + crypto.randomUUID()],
  });

  const declinedRide = await planned({ respond: false });
  await rpc(b.db, "respond_to_ride_invitation", {
    p_ride_id: declinedRide.ride,
    p_family_id: b.family,
    p_revision: 1,
    p_accept: false,
    p_child_ids: [],
  });
  const declinedVersion = (await updates(g, declinedRide)).find(
    (item) => item.kind === "family_declined",
  );
  assert.equal(declinedVersion?.topic, "family_decisions");
  assert.deepEqual(await updates(b, declinedRide), []);
  await rpc(b.db, "respond_to_ride_invitation", {
    p_ride_id: declinedRide.ride,
    p_family_id: b.family,
    p_revision: 2,
    p_accept: false,
    p_child_ids: [],
  });
  assert.equal(
    (await updates(g, declinedRide))[0].version,
    declinedVersion.version,
  );
  const offered = await planned({ respond: false });
  assert.deepEqual(await duties(b, offered), ["decide_riders"]);
  assert.deepEqual(await duties(g, offered), ["decide_riders"]);
  assert.deepEqual(await duties(out, offered), []);
  const request = {
    p_id: await rpc(a.db, "propose_driver", {
      p_id: crypto.randomUUID(),
      p_ride_id: offered.ride,
      p_family_id: a.family,
      p_revision: 1,
      p_driver_id: d.id,
      p_driver_family_id: d.family,
      p_vehicle_id: car,
      p_vehicle_version: 1,
    }),
    p_revision: 2,
  };
  assert.deepEqual(await duties(d, offered), ["reply_to_driver_request"]);
  assert.deepEqual(await updates(d, offered), []);
  assert.equal(await accept(d, request), "confirmed");
  assert.deepEqual(await duties(d, offered), []);
  assert.deepEqual(await updates(b, offered), []);
  assert.deepEqual(await duties(a, offered), ["choose_guardian"]);
  const snapshot = (await page(a, "updates")).snapshot;
  assert.ok(snapshot);
  const expires = sql(
    `select expires_at from pool_private.notification_snapshots where id='${snapshot}'`,
  );
  assert.equal((await page(a, "updates")).snapshot, snapshot);
  assert.ok(
    sql(
      `select expires_at from pool_private.notification_snapshots where id='${snapshot}'`,
    ) >= expires,
  );
  await denied(
    b.db,
    "mark_notifications_read",
    { p_snapshot: snapshot },
    "PT409",
  );
  await rpc(b.db, "respond_to_ride_invitation", {
    p_ride_id: offered.ride,
    p_family_id: b.family,
    p_revision: 2,
    p_accept: true,
    p_child_ids: [cb],
  });
  const ride = { ...offered, revision: 2 };
  assert.deepEqual(await duties(g, ride), ["choose_guardian"]);
  assert.ok(
    (await updates(g, ride)).some(
      (item) =>
        item.kind === "family_joined" && item.topic === "family_decisions",
    ),
  );
  const homeUpdate = (await rpc(b.db, "notification_summary")).home_updates.find(
    (item) => item.kind === "driver_set" && item.ride_id === ride.ride,
  );
  assert.ok(homeUpdate?.unread);
  await rpc(b.db, "mark_notifications_read", { p_keys: [homeUpdate.version] });
  assert.deepEqual(
    (await updates(b, ride)).map(({ kind, unread }) => [kind, unread]),
    [["driver_set", false]],
  );
  assert.ok(
    (await updates(d, ride)).some((item) => item.kind === "family_joined"),
  );
  assert.deepEqual(await updates(out, ride), []);
  const beforeNoOp = await updates(d, ride);
  await rpc(b.db, "set_own_ride_riders", {
    p_ride_id: ride.ride,
    p_family_id: b.family,
    p_revision: 2,
    p_child_ids: [cb],
  });
  assert.deepEqual(await updates(d, ride), beforeNoOp);

  await designate(a, ride, ca, a);
  await designate(b, ride, cb, g);
  const assigned = (await updates(g, ride)).find(
    (item) => item.kind === "guardian_designated",
  );
  assert.ok(assigned?.unread);
  await designate(b, ride, cb, g);
  assert.equal(
    (await updates(g, ride)).find((item) => item.kind === "guardian_designated")
      .version,
    assigned.version,
  );
  await rpc(g.db, "mark_notifications_read", { p_keys: [assigned.version] });
  assert.equal(
    (await updates(g, ride)).find((item) => item.kind === "guardian_designated")
      .unread,
    false,
  );
  await designate(b, ride, cb, b, 1);
  assert.ok(
    (await updates(g, ride)).some((item) => item.kind === "guardian_replaced"),
  );
  assert.ok(
    !(await updates(b, ride)).some(
      (item) => item.kind === "guardian_designated",
    ),
  );
  assert.deepEqual(await duties(g, ride), []);
  await step(d, "record_pickup", ride, ca, 1);
  assert.deepEqual(await duties(d, ride), ["confirm_pickup", "report_arrival"]);
  assert.ok((await updates(a, ride)).some((item) => item.kind === "picked_up"));
  assert.ok(
    !(await updates(b, ride)).some((item) => item.kind === "picked_up"),
  );
  await step(d, "record_pickup", ride, cb, 2);
  await step(d, "report_arrival", ride, cb, 3);
  assert.deepEqual(await duties(b, ride), ["confirm_handoff"]);
  assert.deepEqual(await duties(g, ride), []);
  assert.ok(
    !(await updates(b, ride)).some((item) => item.kind === "awaiting_handoff"),
  );
  assert.ok(
    (await updates(g, ride)).some((item) => item.kind === "awaiting_handoff"),
  );
  await step(b, "confirm_handoff", ride, cb, 4);
  assert.ok(
    (await updates(d, ride)).some((item) => item.kind === "handoff_confirmed"),
  );
  assert.ok(
    (await updates(g, ride)).some((item) => item.kind === "handoff_confirmed"),
  );
  await rpc(a.db, "mark_notifications_read", { p_snapshot: snapshot });
  assert.ok(
    (await updates(a, ride)).some(
      (item) => item.kind === "picked_up" && item.unread,
    ),
    "An event outside the snapshot remains unread",
  );
  await step(d, "report_arrival", ride, ca, 2);
  await step(a, "confirm_handoff", ride, ca, 3);
  assert.deepEqual(await updates(a, ride), []);
  assert.deepEqual(
    (await updates(g, ride)).map((item) => item.kind),
    ["trip_completed", "family_joined"],
  );
  assert.deepEqual(await duties(d, ride), []);
  assert.ok(
    (await updates(d, ride)).some((item) => item.kind === "trip_completed"),
  );

  const pending = await proposed({ two: false });
  const expiryCount = await page(a, "updates");
  // Both forms of expiry have the same key and occur at the deadline.
  sql(
    `update public.driver_proposals set deadline=clock_timestamp()-interval '1 second' where id='${pending.reply.p_id}'`,
  );
  const expired = (await updates(a, pending)).find(
    (item) => item.kind === "request_expired",
  );
  assert.ok(expired?.unread);
  assert.deepEqual(await duties(d, pending), []);
  sql(`select pool_private.expire_driver('${pending.ride}')`);
  assert.equal(
    (await updates(a, pending)).find((item) => item.kind === "request_expired")
      .version,
    expired.version,
  );
  await rpc(a.db, "mark_notifications_read", {
    p_snapshot: expiryCount.snapshot ?? snapshot,
  });
  assert.ok(
    (await updates(a, pending)).find((item) => item.kind === "request_expired")
      .unread,
  );

  const swapRide = await confirmed({ two: false });
  const candidateCar = await rpc(candidate.db, "save_vehicle", {
    p_id: crypto.randomUUID(),
    p_label: "Candidate car",
    p_passenger_seats: 3,
    p_version: 0,
    p_retire: false,
  });
  async function swap(ride) {
    const [s] = await rpc(a.db, "driver_status", { p_ride_id: ride.ride });
    const id = await rpc(a.db, "request_replacement", {
      p_id: crypto.randomUUID(),
      p_ride_id: ride.ride,
      p_family_id: a.family,
      p_revision: ride.revision,
      p_driver_id: candidate.id,
      p_driver_family_id: d.family,
      p_vehicle_id: candidateCar,
      p_vehicle_version: 1,
      p_mode: "optional_swap",
      p_original_assignment_id: s.current_assignment_id,
      p_original_assignment_revision: s.current_assignment_revision,
      p_deadline: s.starts_at,
    });
    return { p_id: id, p_revision: ride.revision };
  }
  const swapReply = await swap(swapRide);
  assert.deepEqual(await duties(candidate, swapRide), [
    "reply_to_driver_request",
  ]);
  assert.deepEqual(await updates(d, swapRide), []);
  await rpc(a.db, "cancel_driver_proposal", {
    ...swapReply,
    p_family_id: a.family,
  });
  const cancelledCandidate = (await updates(candidate, swapRide)).find(
    (item) => item.kind === "request_cancelled",
  );
  assert.ok(cancelledCandidate?.personal);
  const newCar = await rpc(d.db, "save_vehicle", {
    p_id: crypto.randomUUID(),
    p_label: "Second car",
    p_passenger_seats: 3,
    p_version: 0,
    p_retire: false,
  });
  const carChange = await rpc(d.db, "request_ride_vehicle_change", {
    p_id: crypto.randomUUID(),
    p_proposal_id: swapRide.reply.p_id,
    p_revision: swapRide.revision,
    p_vehicle_id: newCar,
    p_vehicle_version: 1,
  });
  assert.deepEqual(await duties(d, swapRide), ["finish_car_change"]);
  const coarseRequest = (await updates(candidate, swapRide)).find(
    (item) => item.version === cancelledCandidate.version,
  );
  assert.equal(coarseRequest?.can_open_ride, false);
  assert.equal(coarseRequest?.covered, false);
  await accept(d, { p_id: carChange, p_revision: swapRide.revision });
  assert.equal(
    (await updates(a, swapRide)).find((item) => item.topic === "coverage").kind,
    "car_changed",
  );
  const nextSwap = await swap(swapRide);
  await accept(candidate, nextSwap);
  const former = (await updates(d, swapRide)).find(
    (item) => item.kind === "driver_released",
  );
  assert.equal(former?.can_open_ride, false);
  assert.equal(former.who, undefined);
  assert.equal(former.circle_name, null);
  assert.ok(!JSON.stringify(former).includes("R6 private"));
  assert.equal(
    (await updates(a, swapRide)).find((item) => item.topic === "coverage").kind,
    "driver_changed",
  );

  const lineage = await proposed({ two: false });
  const substitute = await rpc(d.db, "request_ride_vehicle_change", {
    p_id: crypto.randomUUID(),
    p_proposal_id: lineage.reply.p_id,
    p_revision: lineage.revision,
    p_vehicle_id: newCar,
    p_vehicle_version: 1,
  });
  const finalRequest = await rpc(d.db, "request_ride_vehicle_change", {
    p_id: crypto.randomUUID(),
    p_proposal_id: substitute,
    p_revision: lineage.revision,
    p_vehicle_id: car,
    p_vehicle_version: 1,
  });
  assert.deepEqual(await updates(a, lineage), []);
  assert.deepEqual(await duties(d, lineage), ["reply_to_driver_request"]);
  await rpc(d.db, "decline_driver_proposal", {
    p_id: finalRequest,
    p_revision: lineage.revision,
  });
  assert.deepEqual(
    (await updates(a, lineage)).map((item) => item.kind),
    ["request_declined"],
  );
  assert.deepEqual(await updates(d, lineage), []);

  const vacant = await confirmed({ two: false });
  const pendingSwap = await swap(vacant);
  await rpc(d.db, "withdraw_driver", vacant.reply);
  assert.deepEqual(
    (await updates(a, vacant)).map((item) => item.kind),
    ["driver_left"],
  );
  assert.deepEqual(
    (await updates(candidate, vacant)).map((item) => item.kind),
    ["request_invalidated"],
  );
  assert.deepEqual(await duties(candidate, vacant), []);
  assert.ok(pendingSwap.p_id);

  // The inbox can be stale when a sibling is picked up before the first
  // card is opened. Only the account that received it can acknowledge it.
  const sibling = await rpc(b.db, "save_own_child", {
    p_id: crypto.randomUUID(),
    p_family_id: b.family,
    p_display_name: "Sibling",
    p_seat_requirement: "standard",
    p_revision: 0,
  });
  const soon = {
    ride: await rpc(a.db, "create_ride", {
      p_id: crypto.randomUUID(),
      p_family_id: a.family,
      p_circle_id: circle,
      p_pickup_summary: "Library",
      p_destination_summary: "Practice",
      p_pickup: "Private first address",
      p_destination: "Private second address",
      p_direction: "outbound",
      p_timezone: "UTC",
      p_starts_at: new Date(Date.now() + 20 * 60_000).toISOString(),
      p_ends_at: new Date(Date.now() + 70 * 60_000).toISOString(),
      p_child_ids: [ca],
      p_invited_family_ids: [b.family],
    }),
    revision: 3,
  };
  await rpc(b.db, "respond_to_ride_invitation", {
    p_ride_id: soon.ride,
    p_family_id: b.family,
    p_revision: 1,
    p_accept: true,
    p_child_ids: [cb, sibling],
  });
  const soonRequest = await rpc(a.db, "propose_driver", {
    p_id: crypto.randomUUID(),
    p_ride_id: soon.ride,
    p_family_id: a.family,
    p_revision: 2,
    p_driver_id: d.id,
    p_driver_family_id: d.family,
    p_vehicle_id: car,
    p_vehicle_version: 1,
  });
  await accept(d, { p_id: soonRequest, p_revision: 3 });
  assert.deepEqual(await duties(d, soon), []);
  assert.deepEqual(await duties(b, soon), ["choose_guardian"]);
  await designate(a, soon, ca, a);
  await designate(b, soon, cb, b);
  await designate(b, soon, sibling, b);
  assert.deepEqual(await duties(d, soon), ["confirm_pickup"]);
  sql(`update public.vehicles set version=2 where id='${car}'`);
  assert.deepEqual(await duties(d, soon), []);
  sql(`update public.vehicles set version=1 where id='${car}'`);
  await step(d, "record_pickup", soon, cb, 1);
  const firstSibling = (await updates(g, soon)).find(
    (item) => item.kind === "picked_up",
  );
  await step(d, "record_pickup", soon, sibling, 1);
  for (const person of [g, b])
    await rpc(person.db, "mark_notifications_read", {
      p_keys: [firstSibling.version],
    });
  const bothSiblings = (await updates(g, soon)).find(
    (item) => item.kind === "picked_up",
  );
  assert.equal(bothSiblings.quantity, 2);
  assert.equal(bothSiblings.unread, true);
  assert.notEqual(bothSiblings.version, firstSibling.version);
  await step(d, "report_arrival", soon, sibling, 2);
  assert.equal(
    (await updates(g, soon)).find((item) => item.kind === "picked_up").unread,
    false,
  );
  assert.equal(
    (await updates(b, soon)).find((item) => item.kind === "picked_up").unread,
    true,
  );
  assert.deepEqual(await duties(b, soon), ["confirm_handoff"]);

  await step(d, "report_arrival", soon, cb, 2);
  await step(b, "confirm_handoff", soon, cb, 3);
  await step(b, "confirm_handoff", soon, sibling, 3);
  await step(d, "record_pickup", soon, ca, 1);
  await step(d, "report_arrival", soon, ca, 2);
  await step(a, "confirm_handoff", soon, ca, 3);
  const cancelled = await confirmed({ two: false });
  await swap(cancelled);
  await rpc(a.db, "cancel_ride", {
    p_ride_id: cancelled.ride,
    p_family_id: a.family,
    p_revision: cancelled.revision,
  });
  for (const person of [d, candidate]) {
    assert.deepEqual(
      (await updates(person, cancelled)).map((item) => item.kind),
      ["ride_cancelled"],
    );
    assert.deepEqual(await duties(person, cancelled), []);
  }
  assert.deepEqual(await updates(a, cancelled), []);
  // Model an acceptance transaction that had already begun when the
  // owner removed this guardian. Its now() precedes the actual activation.
  const database = new URL(status.DB_URL);
  assert.equal(database.hostname, "127.0.0.1");
  assert.equal(database.port, "55322");
  const olderTransaction = new pg.Client({ connectionString: status.DB_URL });
  await olderTransaction.connect();
  try {
    await olderTransaction.query("begin");
    await olderTransaction.query("set local role authenticated");
    await olderTransaction.query(
      "select set_config('request.jwt.claim.sub',$1,true)",
      [candidate.id],
    );
    await rpc(d.db, "remove_family_member", {
      p_family_id: d.family,
      p_user_id: candidate.id,
    });
    assert.deepEqual(await updates(candidate, cancelled), []);
    const rejoin = await invite(d, candidate);
    await olderTransaction.query(
      "select public.accept_account_invitation(p_id => $1, p_display_name => $2)",
      [rejoin, "R6 extra"],
    );
    await olderTransaction.query("commit");
  } finally {
    await olderTransaction.end();
  }
  assert.equal(
    sql(`select (p.activated_at > m.joined_at) from public.family_members m
    join pool_private.notification_periods p on p.scope='family' and p.parent_id=m.family_id and p.member_id=m.user_id
    where m.family_id='${d.family}' and m.user_id='${candidate.id}'`),
    "t",
  );
  assert.deepEqual(await updates(candidate, cancelled), []);

  const save = (person, settings, version, reminders) =>
    rpc(person.db, "save_notification_preferences", {
      p_settings: settings,
      p_version: version,
      ...(reminders ? { p_reminders: reminders } : {}),
    });
  await denied(
    b.db,
    "save_notification_preferences",
    { p_version: 0, p_settings: { ...prefs.settings, coverage: "maybe" } },
    "PT400",
  );
  await denied(
    b.db,
    "save_notification_preferences",
    {
      p_version: 0,
      p_settings: prefs.settings,
      p_reminders: { driver: "45m", family: "off" },
    },
    "PT400",
  );
  await denied(
    b.db,
    "save_notification_preferences",
    {
      p_version: 0,
      p_settings: prefs.settings,
      p_reminders: { driver: "30m" },
    },
    "PT400",
  );
  const saveResults = await Promise.all([
    save(b, { ...prefs.settings, coverage: "off" }, 0),
    save(b, { ...prefs.settings, coverage: "off" }, 0),
  ]);
  assert.deepEqual(saveResults.map((item) => item.conflict).sort(), [
    false,
    true,
  ]);
  const saveAgain = await save(
    b,
    { ...prefs.settings, coverage: "quiet" },
    1,
    { driver: "15m", family: "30m" },
  );
  assert.equal(saveAgain.conflict, false);
  assert.equal(saveAgain.version, 2);
  assert.deepEqual(saveAgain.reminders, { driver: "15m", family: "30m" });
  const reloadedPrefs = await rpc(b.db, "notification_preferences");
  assert.deepEqual(reloadedPrefs.reminders, { driver: "15m", family: "30m" });
  assert.deepEqual(
    Object.keys(
      JSON.parse(
        sql(
          `select read_through from pool_private.notification_preferences_store where user_id='${b.id}'`,
        ),
      ),
    ),
    ["coverage"],
  );
  const expiring = (await page(d, "updates")).snapshot;
  assert.ok(expiring);
  sql(
    `update pool_private.notification_snapshots set expires_at=clock_timestamp()-interval '1 second' where id='${expiring}'`,
  );
  await denied(
    d.db,
    "mark_notifications_read",
    { p_snapshot: expiring },
    "PT409",
  );
  assert.notEqual((await page(d, "updates")).snapshot, expiring);
  sql(`insert into pool_private.notification_facts(kind,ride_id,occurred_at)
    select 'riders_changed',gen_random_uuid(),clock_timestamp()-interval '40 days' from generate_series(1,20000);
    analyze pool_private.notification_facts`);
  const plan = sql(
    `explain (analyze,buffers) select kind from pool_private.notification_facts where ride_id='${soon.ride}'`,
  );
  assert.match(plan, /notification_facts_ride/);
  sql(`insert into public.invitations(kind,family_id,delivery_mode,recipient_id,recipient_code_last4,created_by,created_at,expires_at)
    select 'guardian','${a.family}','account','${adminAccount.id}','AAAA','${a.id}',clock_timestamp() - interval '8 days',
      clock_timestamp() - interval '1 day' from generate_series(1,20000);
    analyze public.invitations`);
  assert.match(
    sql(`explain (analyze,buffers) select * from public.invitations where id='${target}'`),
    /invitations_pkey/,
  );
  const prune = sql(
    "select command from cron.job where jobname='pool-notification-pruning'",
  );
  assert.ok(prune);
  sql(`update pool_private.notification_deliveries set occurred_at=clock_timestamp()-interval '31 days'
    where user_id='${g.id}' and version='${firstSibling.version}'`);
  sql(prune);
  assert.equal(
    sql(`select count(*) from pool_private.notification_deliveries
      where user_id='${g.id}' and version='${firstSibling.version}'`),
    "0",
  );
  assert.equal(
    sql(
      "select count(*) from pool_private.notification_facts where occurred_at <= clock_timestamp() - interval '30 days'",
    ),
    "0",
  );

  // Pre-ride reminder claiming: default on (30m) for confirmed drivers, opt-in
  // for joined families, idempotent deduplication, and skipping cancelled/unjoined rides.
  const { createClient } = await import("@supabase/supabase-js");
  const serviceClient = createClient(status.API_URL, status.SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  // Opt guardian g (joined on activeRide via b's family) and a (joined) into family reminders,
  // while leaving b at 30m (saved above). Also create a fresh confirmed ride starting in 25m
  // and a cancelled ride starting in 25m, plus an unjoined invited family.
  const reminderRide = await confirmed();
  const cancelledReminderRide = await confirmed();
  await rpc(a.db, "cancel_ride", {
    p_ride_id: cancelledReminderRide.ride,
    p_family_id: a.family,
    p_revision: cancelledReminderRide.revision,
  });
  const unjoinedRide = await planned({ invited: [b.family] });
  const reminderStartsAt = sql(
    `select starts_at from public.rides where id='${reminderRide.ride}'`,
  );
  const reminderNow = new Date(
    Date.parse(reminderStartsAt) - 25 * 60_000,
  ).toISOString();
  const claimedFirst = await rpc(serviceClient, "ride_reminders_due", {
    p_now: reminderNow,
  });
  const forReminderRide = claimedFirst.filter(
    (row) => row.ride_id === reminderRide.ride,
  );
  // Confirmed driver d gets default 30m reminder; b opted in at 30m and joined reminderRide;
  // a has default family='off' so a is not claimed.
  assert.deepEqual(
    forReminderRide
      .map((row) => [row.user_id, row.reminder_kind, row.lead_minutes])
      .sort(),
    [
      [b.id, "family_pre_ride", 30],
      [d.id, "driver_pre_ride", 30],
    ].sort(),
  );
  // Coarse privacy-safe fields only (no exact street addresses).
  for (const row of forReminderRide) {
    assert.ok(row.pickup_summary);
    assert.ok(row.destination_summary);
    assert.equal("pickup" in row, false);
    assert.equal("destination" in row, false);
  }
  // Cancelled and unjoined rides are skipped.
  assert.equal(
    claimedFirst.some((row) => row.ride_id === cancelledReminderRide.ride),
    false,
  );
  assert.equal(
    claimedFirst.some(
      (row) => row.ride_id === unjoinedRide.ride && row.user_id === b.id,
    ),
    false,
  );
  // Active lease prevents duplicate claims at the same timestamp.
  const claimedWhileLeased = await rpc(serviceClient, "ride_reminders_due", {
    p_now: reminderNow,
  });
  assert.equal(
    claimedWhileLeased.some((row) => row.ride_id === reminderRide.ride),
    false,
  );
  // Releasing a failed delivery makes it eligible for immediate retry.
  assert.equal(
    await rpc(serviceClient, "ride_reminder_release", {
      p_ride_id: reminderRide.ride,
      p_user_id: d.id,
      p_reminder_kind: "driver_pre_ride",
    }),
    true,
  );
  const reclaimedAfterRelease = await rpc(serviceClient, "ride_reminders_due", {
    p_now: reminderNow,
  });
  assert.deepEqual(
    reclaimedAfterRelease
      .filter((row) => row.ride_id === reminderRide.ride)
      .map((row) => [row.user_id, row.reminder_kind]),
    [[d.id, "driver_pre_ride"]],
  );
  // Acknowledging delivery prevents future retries even after the lease expires.
  for (const row of forReminderRide) {
    assert.equal(
      await rpc(serviceClient, "ride_reminder_delivered", {
        p_ride_id: row.ride_id,
        p_user_id: row.user_id,
        p_reminder_kind: row.reminder_kind,
        p_delivered_at: reminderNow,
      }),
      true,
    );
  }
  const afterLeaseExpiry = new Date(
    Date.parse(reminderNow) + 5 * 60_000,
  ).toISOString();
  const claimedAfterAck = await rpc(serviceClient, "ride_reminders_due", {
    p_now: afterLeaseExpiry,
  });
  assert.equal(
    claimedAfterAck.some((row) => row.ride_id === reminderRide.ride),
    false,
  );
  assert.ok(
    sql("select command from cron.job where jobname='pool-ride-reminder-pruning'"),
  );

  // The webhook uses a real current lease and the same device ledger as other
  // push notifications. One transient failure must not resend a confirmed device.
  const nearRide = await confirmed({
    startAt: new Date(Date.now() + 25 * 60_000).toISOString(),
    endAt: new Date(Date.now() + 85 * 60_000).toISOString(),
  });
  const devices = await Promise.all([1, 2].map(() => rpc(d.db, "register_push_device", {
    p_platform: "ios", p_transport: "expo", p_device_label: "Reminder test",
    p_expo_token: `ExponentPushToken[${crypto.randomUUID().replace(/-/g, "")}]`,
  })));
  const reminderArgs = {
    p_ride_id: nearRide.ride, p_user_id: d.id, p_reminder_kind: "driver_pre_ride",
  };
  await denied(d.db, "claim_reminder_push_deliveries", reminderArgs);
  await denied(serviceClient, "claim_reminder_push_deliveries", reminderArgs, "PT409");
  await rpc(serviceClient, "ride_reminders_due");
  const deviceClaim = await rpc(serviceClient, "claim_reminder_push_deliveries", reminderArgs);
  assert.equal(deviceClaim.pending, 2);
  assert.deepEqual(deviceClaim.deliveries.map(item => item.device_id).sort(), devices.map(device => device.id).sort());
  assert.deepEqual((await rpc(serviceClient, "claim_reminder_push_deliveries", reminderArgs)).deliveries, []);
  const [sent, retry] = deviceClaim.deliveries;
  assert.equal(sent.payload.kind, "driver_pre_ride");
  assert.equal("pickup" in sent.payload, false);
  await rpc(serviceClient, "record_push_outcome", { p_outcomes: [
    { device_id: sent.device_id, status: "delivered", delivered_keys: [sent.dedupe_key], retry_keys: [] },
    { device_id: retry.device_id, status: "transient_error", delivered_keys: [], retry_keys: [retry.dedupe_key] },
  ] });
  const retryClaim = await rpc(serviceClient, "claim_reminder_push_deliveries", reminderArgs);
  assert.equal(retryClaim.pending, 1);
  assert.deepEqual(retryClaim.deliveries.map(item => item.device_id), [retry.device_id]);
  await rpc(serviceClient, "record_push_outcome", { p_outcomes: [
    { device_id: retry.device_id, status: "delivered", delivered_keys: [retry.dedupe_key], retry_keys: [] },
  ] });
  assert.deepEqual(await rpc(serviceClient, "claim_reminder_push_deliveries", reminderArgs), { pending: 0, deliveries: [] });

  console.log(
    "Notifications real sessions passed: actor scope, upgrade defaults, live responsibilities, Home, coarse releases, invitations beyond 100, keyset, reads, expiry, concurrent settings and pre-ride reminders.",
  );
}
