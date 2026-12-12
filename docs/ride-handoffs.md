# Ride handoffs

Pool records pickup, driver-reported arrival and receipt as separate actions for each child. The final receipt completes the trip and releases the driver and vehicle.

## Ordinary guardian handoffs

Pool designates a guardian when that guardian adds their child to a ride. A participating guardian can name a different active guardian from the child’s family before first pickup. A guardian who is driving can also be the designated recipient for their own child and must still confirm arrival and receipt separately.

The first pickup validates the confirmed driver, assignment, roster, vehicle, capacity, restraint attestation, and meeting plan for every child. The trip and first pickup event commit together. After first pickup, the trip’s roster and responsibilities are fixed, including for children still waiting to be picked up. The driver can report arrival only for a child already picked up. Only the designated guardian or the accepted practice recipient can confirm receipt after arrival.

## Outbound practice pilot

From **My family → Practice handoffs**, each adult can offer to meet children in individual circles. Availability defaults to off. Volunteering makes their name and family visible to guardians in that circle. A family’s guardians may save an eligible adult for a particular child and circle. Pool verifies the adult’s email and membership. Each guardian decides whom they trust.

On an outbound ride, choose **Ask someone from my circle** in the child’s Trip row. The guardian can ask before a driver is confirmed. Sending shows the destination, drop-off time and reply deadline, then replaces the current arrangement. The recipient sees the destination summary and can accept or decline privately. Acceptance reveals the recorded destination and current confirmed driver.

New requests, acceptance and decline close 15 minutes before the scheduled pickup. An accepted recipient can withdraw before first pickup while the arrangement is valid. For a ride with a current practice handoff, first pickup opens one hour before the scheduled start and closes at scheduled drop-off. Every child needs a valid meeting plan. An expired or unsuccessful request remains on the ride until a guardian explicitly chooses a replacement or removes the rider. Families with an unsuccessful plan see the ride in Today while there’s time to replan. Past unstarted rides still show the block when opened directly.

Pausing availability or removing a trusted adult closes affected live arrangements on unstarted rides. Pool previews the impact and checks the same set again on save. Pausing preserves the family’s saved approval and re-enabling it makes the adult eligible for new requests. Membership loss removes the preference and approvals for that membership. Active trips keep their responsibilities beyond the scheduled drop-off until their final reported receipt. If a recipient can no longer meet the child after departure, contact the driver and family directly.

On Today, each recipient request has its own card with the child, destination summary, drop-off time and next action. A person who is both a guardian on the ride and a practice recipient uses separate receipt actions. After the driver reports arrival, **I have [child]** records the recipient’s own confirmation.

## Database and privacy

The forward migration adds personal availability, child-specific approvals and individual ride requests. The request binds an immutable ID to the active rider enrollment, recipient, and a private fingerprint of the circle, direction, schedule, timezone and destination. An unrelated driver or roster update can leave that agreement valid. Confirming the recipient as driver closes their unstarted requests on the ride. Removing and re-adding a child creates a new enrollment.

Commands acquire sorted family locks before circle and ride locks. Settings changes, recipient decisions, membership changes and pickup serialize on those locks. The write verifies the setting or handoff version and, where required, the preview fingerprint. Creation and response commands bind the client request UUID to the original payload. Physical events retain the existing event request bindings, with one event for each child and step.

The settings and request tables are accessible through authenticated RPCs. A practice recipient receives a request-specific view. Acceptance grants access to the recorded destination until receipt. Ordinary ride, pickup and map access still depend on the account’s independent role on the ride. Each child’s guardians, the driver and the actual recipient have role-scoped progress and history. Ordinary guardian history retains its existing access.

The pilot covers individual outbound requests for adults in Pool. Return rides, recurring arrangements, recipient messaging, push notifications, and location-based confirmation remain outside this workflow.

## Validation

`npm run db:types` generates types from the isolated Supabase project and compares clean and upgraded schemas. `npm run test:db` exercises role-scoped access, the guardian upgrade, pickup and receipt, and versioned decisions. `npm run test:auth` adds signed-in browser journeys. `npm run check` also checks lint, TypeScript, unit and component tests, and web and iOS exports.
