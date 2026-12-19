# Notifications

Notifications is the shared web and iOS inbox for signed-in adults, including people who have yet to create a profile or family. It refreshes on foreground and every 20 seconds while the app is visible. Signed-in adults can also register devices in **Notification settings** for opt-in Web Push or iOS push delivery. Account confirmation email and invitations that adults share themselves still work as before.

## Needs you

Pool reads current ride and invitation state to show the decisions an adult can make now. The adult can review an account invitation, decide whether their children are riding, answer a driving request, finish a car change, choose a receiving guardian, confirm pickup, report arrival or confirm a handoff. A ride gets one card even when the same adult has several responsibilities. Each card opens the screen that owns the decision.

Handoffs lead, followed by active driving steps, pickups that can start within an hour, and other decisions. Pool uses the same roster, guardian, car, restraint and unfinished-trip requirements as first pickup. An unstarted pickup or guardian prompt can stay available for up to 12 hours past the scheduled end. Started rides keep their remaining steps until the adults confirm them. A pending takeover leaves the incumbent responsible.

## Updates

Pool keeps authorized updates for 30 days. The same person generally sees one update for the latest relevant change and can mark it read in Notifications or by opening it from Home. Updates with no accessible destination have their own **Mark read** button. **Mark all updates read** covers the updates available when the inbox loaded, including pages the adult has yet to open.

| Topic | Recommended | Responsibilities and updates |
| --- | --- | --- |
| Family and circle invitations | On | Review an invitation addressed to this account |
| Ride invitations | On | Decide whether the family's children are riding |
| Driving requests and replies | On | Reply to a request or finish a car change. See declined, withdrawn, cancelled, invalidated or expired requests that affect you |
| Driving and handoff steps | On | Confirm pickup, report arrival or confirm a handoff |
| Ride cancellations | On | Cancellation of a ride that affects your family or driving plans |
| Driver and car changes | On | A driver confirms, takes over, changes cars or stops driving. An affected former driver can see their personal release |
| Rider changes when I drive | On | Another family joins, withdraws or materially changes its roster |
| My family’s ride decisions | Quiet | Another guardian joins, declines, withdraws or changes who is riding |
| Who meets my children | On | Choose who meets the children. See when you are selected or replaced as a receiving guardian |
| My children’s pickup and arrival | On | The driver explicitly confirms your children's pickup or arrival |
| Handoffs and ride completion | Quiet | A guardian confirms receipt, or every child on the ride has been handed off |
| Family and circle membership | On | A guardian or family joins or leaves, or someone declines an account invitation you sent |

**On** includes the inbox, bell and applicable previews. **Quiet** keeps the item in the inbox and tracks read state. **Off** hides it from notification surfaces. Settings follow the adult's account across devices. Re-enabling a topic brings back any current responsibilities and treats prior updates on that topic as read.

Home keeps its existing seven-day coverage and volunteering workflow. Its reply count uses On ride invitations within the next seven days, driving requests and handoff confirmations. Home's **What changed** shows up to five linkable driver, car and family join or withdrawal announcements from the last 72 hours for upcoming, uncompleted rides. Today, Driving, Schedule, ride detail and Invitations show their full workflows regardless of notification settings.

## Access and delivery

Every read rechecks current account, family and circle access. Scoped history also requires continuous membership that covers the event. Removal and rejoining start a new membership period. A named driver may receive a personal notice after losing ordinary ride access if the same family and circle membership continues. The notice gives the familiar time and route summaries. Opening the ride still requires ordinary ride access.

The database stores source identities, membership periods and exact per-account acknowledgements for notification history. Responses have coarse route summaries and approved destination identifiers. Child identities, private addresses, invitation codes and contact details stay in their existing protected workflows. Grouped versions reflect the underlying occurrences, so a new sibling event is unread and an older acknowledgement can still apply to its original occurrences.

The migration starts new update history at installation and can carry forward eligible announcements from the prior three days as read. It preserves prior RPCs for installed clients. The existing release pipeline applies the compatible migration before the application. Operational checks cover sanitized notification RPC failures, latency and the daily retention job. See [Deployment](deployment.md).

## Push alert delivery

Adults can opt in per device under **Notification settings → Push alerts on your devices**. Push delivery follows each account's topic settings strictly:

- **On** topics trigger push alerts for newly arriving updates (recorded at or after `enabled_since`) and active **Needs you** responsibilities.
- **Quiet** and **Off** topics stay inside Pool and never send push alerts.
- Web Push endpoints must belong to a browser vendor push service (FCM, Mozilla autopush, Apple Web Push or WNS). Registration and dispatch both reject other hosts, so the dispatcher can't be pointed at loopback or private-network addresses.
- Payloads contain only coarse route/scope labels and an internal Pool path—never child names, exact addresses, or contact details.
- Signing out revokes the current browser's subscription on the server, and registering a shared device under another account immediately revokes the prior account's registration on that token/endpoint.
- A daily cron job (`pool-push-pruning`) removes delivery deduplication history and revoked device rows older than 30 days.

### Staging dispatch function (`backend/push-dispatch`)

The `backend/push-dispatch` Edge Function claims pending deliveries via the `service_role`-only `claim_push_deliveries` RPC, sends batches to Expo Push (`exp.host`) and encrypted Web Push (`aes128gcm` + VAPID), and records delivery outcomes via `record_push_outcome`. A claim is a 10-minute lease: confirmed sends are kept so they are never repeated, transiently failed ones (timeouts, HTTP 429/5xx) are released for the next run, and a dispatcher that dies mid-run loses its lease, with up to 5 attempts per alert. Devices are auto-revoked on `DeviceNotRegistered` / HTTP 404/410 or after 5 consecutive transient failures.

Required Edge Function secrets:

- `PUSH_DISPATCH_SECRET`: Bearer token required on `POST /push-dispatch`.
- `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`: provided by Supabase Edge runtime.
- `EXPO_ACCESS_TOKEN` *(optional)*: Expo push access token when enabled.
- `WEB_PUSH_VAPID_SUBJECT`, `WEB_PUSH_VAPID_PUBLIC_KEY`, `WEB_PUSH_VAPID_PRIVATE_KEY` *(optional for Web Push)*: matching `EXPO_PUBLIC_WEB_PUSH_VAPID_KEY` in web client configuration.

iOS device registration requires a signed TestFlight or App Store build with APNs entitlements; ad-hoc simulator builds show the native availability note without blocking settings.

## Pre-ride reminders

Confirmed drivers default to a 30-minute pre-ride reminder, and adults in joined families can opt into 15-, 30- or 60-minute reminders in notification settings. Reminders use coarse route summaries and never include exact street addresses or child names.

1. Apply the repository migration to install `ride_reminders_due` and the daily retention job.
2. Deploy the `ride-reminders` Edge Function from `backend/ride-reminders/` with JWT verification disabled (the function validates `REMINDER_DISPATCH_SECRET` directly):

   ```sh
   pool_reminders_stage=$(mktemp -d)
   mkdir -p "$pool_reminders_stage/supabase/functions/ride-reminders"
   printf 'project_id = "pool-ride-reminders-function"\n' > "$pool_reminders_stage/supabase/config.toml"
   cp backend/ride-reminders/*.ts "$pool_reminders_stage/supabase/functions/ride-reminders/"
   npx supabase functions deploy ride-reminders --no-verify-jwt --workdir "$pool_reminders_stage" --project-ref "$pool_project_ref" --use-api
   ```

3. Set the Edge Function secrets `REMINDER_DISPATCH_SECRET`, `REMINDER_WEBHOOK_URL` and `REMINDER_WEBHOOK_TOKEN`. Pool can use its own `push-dispatch` URL as the webhook and the existing `PUSH_DISPATCH_SECRET` as its token. The webhook claims only devices belonging to the eligible recipient and reuses the push delivery ledger, so a retry does not resend an already confirmed device.
4. Schedule `push-dispatch` every minute and `ride-reminders` every five minutes using Supabase Cron and encrypted Vault credentials, or use the GitHub Actions reminder workflow by setting `REMINDER_DISPATCH_ENABLED=true`, `PRODUCTION_SUPABASE_URL` and `REMINDER_DISPATCH_SECRET` in the `production` GitHub Actions environment. The webhook and delivery RPC must be deployed before scheduling reminders.

The production web build uses the public VAPID key in `Dockerfile.vercel`. Deployments that override it must use the matching public key for their configured server-side VAPID pair.
