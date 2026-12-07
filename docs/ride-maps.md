# Ride maps and drop-off ETA

Ride Detail on web and iOS includes a map for the confirmed driver and adults in joined families with an enrolled rider. Sharing opens 30 minutes before pickup and closes when the ride is cancelled or completed, when driver coverage ends, or two hours after the scheduled drop-off. Each adult chooses whether to share and can stop from the same card. Pool also stops sharing when the card closes, the screen loses focus, or the app goes to the background.

Pool retains the latest rounded fix while sharing. Unrefreshed fixes stop appearing after 90 seconds and a database job removes expired leases once a minute. A remote viewer can see a previously fetched pin until their next refresh or the fix expires. On an in-progress ride, the driver's current fix can generate a traffic-aware arrival estimate while riders are still on the way to drop-off. Enter a complete street address in the existing private drop-off address field for routing. An address that fails geocoding leaves the participant map available.

## Provider choice

Rates checked December 5, 2026. Figures below refer to API requests, and the account terms and limits apply.

| Provider | Fit for Pool | Pricing and setup |
| --- | --- | --- |
| **Mapbox** | Static Images works on both Expo platforms without a native map SDK. Directions `driving-traffic` uses current traffic where available. Temporary Geocoding resolves the existing address and its results are used only for the request. | Card-free trial includes 5,000 static images and 10,000 temporary geocodes and Directions requests each per month. Standard account monthly free tiers are 50,000 static images and 100,000 each for the other APIs. An account with a payment method supports separate tokens. [Trial](https://docs.mapbox.com/accounts/guides/signup/) · [Pricing](https://www.mapbox.com/pricing) · [Routing](https://docs.mapbox.com/api/navigation/directions/) · [Geocoding](https://docs.mapbox.com/api/search/geocoding/) |
| **Google Maps Platform** | Routes supports live traffic and Maps Static can render on web and mobile. Direct-device static requests carry a key. Route content also has attribution and display requirements. | Billing setup is required. Published monthly free caps are 10,000 Static Maps requests and 5,000 Routes Pro requests. First paid tiers are $2 and $10 per 1,000 respectively. [Pricing](https://developers.google.com/maps/billing-and-pricing/pricing) · [Traffic](https://developers.google.com/maps/documentation/routes/config_trade_offs) · [Routes policies](https://developers.google.com/maps/documentation/routes/policies) |
| **HERE** | Map Image API and Routing v8 also fit both clients. Traffic-aware routing is enabled by default for car routes. | HERE offers Base Plan signup. Time-aware routing has separate transaction charges, so assess each required API against the account's pricing before estimating spend. [Base plan](https://www.here.com/get-started/pricing) · [Car routing](https://docs.here.com/routing/docs/routing-v8-car-routing) · [Map rendering](https://docs.here.com/policies/docs/service-availability) |

Pool uses Mapbox for a read-only view of the ride and an estimated arrival time. The device requests the Mapbox basemap directly with a public token and a rounded viewport. It draws pins from the authenticated Pool response. Pool sends the saved drop-off address and current driver coordinate for routing. It omits participant names, ride identifiers, and rider records from provider requests. Mapbox attribution stays visible. Provider results are never persisted by Pool. The Edge Function permits a provider refresh at most once per minute per viewer per ride and skips provider work when there are no fresh pins. [Static image policy](https://www.mapbox.com/static-maps) · [Privacy FAQ](https://www.mapbox.com/legal/legal-faq) · [Terms](https://www.mapbox.com/legal/tos)

At that cadence a viewer can request up to 60 basemaps per hour while the map remains open and a participant shares. Geocoding and routing run only with a fresh driver fix during the drive to drop-off. Monitor API usage in the Mapbox console if using a paid account. [Account usage](https://docs.mapbox.com/accounts/guides/signup/#limits)

## Configure a development or staging project

1. Apply the repository migration using the normal migration workflow. The migration installs the ride-scoped RPCs and a Supabase Cron job for expired leases. [Supabase Cron](https://supabase.com/docs/guides/cron)
2. Deploy the `ride-map` Edge Function separately from the SQL workflow. From the repository root, stage the tracked function in a temporary Supabase CLI directory. The Supabase delivery guard expects tracked backend changes under `supabase/` to be SQL migrations. Leave the function's default JWT verification enabled. The function forwards the caller's JWT to the Data API, where the RPC checks the current ride assignment and membership. [Supabase function deployment](https://supabase.com/docs/guides/functions/deploy) · [Authorization headers](https://supabase.com/docs/guides/functions/auth-headers)

   ```sh
   pool_maps_stage=$(mktemp -d)
   mkdir -p "$pool_maps_stage/supabase/functions/ride-map"
   printf 'project_id = "pool-ride-map-function"\n' > "$pool_maps_stage/supabase/config.toml"
   cp backend/ride-map/*.ts "$pool_maps_stage/supabase/functions/ride-map/"
   pool_maps_project_ref=your_staging_project_ref
   npx supabase functions deploy ride-map --workdir "$pool_maps_stage" --project-ref "$pool_maps_project_ref" --use-api
   ```

3. Start a card-free Mapbox trial whenever you're ready. Add its public `pk.` token as `MAPBOX_PUBLIC_TOKEN` in the staging project's Edge Function secrets. The trial provides one public token, which the function also uses for routing. When separate tokens are available, give the public token only the `styles:tiles` scope and set a separate `MAPBOX_ROUTING_TOKEN` for routing and geocoding. Keep the routing token in Supabase Edge Function secrets. [Trial token](https://docs.mapbox.com/accounts/guides/signup/) · [Mapbox token scopes](https://docs.mapbox.com/accounts/guides/tokens/) · [Supabase secrets](https://supabase.com/docs/guides/functions/secrets)
4. Point Pool at that Supabase project using the existing Expo Supabase URL and publishable key. Rebuild the iOS app to include the new foreground permission. Open an eligible ride on two adult accounts, share from the driver view and open the map from the guardian view. Confirm a recent pin appears for the driver and that the ETA appears after pickup. Stop sharing and refresh the guardian view after the cooldown to check the pin disappears. [Expo Location](https://docs.expo.dev/versions/latest/sdk/location/)

With the function running and no Mapbox token, participants can opt into sharing and see names and freshness in the text list. The map and ETA show the missing configuration state. Repo verification uses simulated provider responses and real disposable Supabase sessions, so it can also run before signup.

## Release checklist for ride-map privacy changes

The web deployment does not apply Supabase migrations or deploy the `ride-map` Edge Function. Treat the web release, database, and function as separate checks. Before enabling location sharing for real rides:

- In the intended Supabase project, verify that the initial ride-map migration and `20261207011657_revoke_ride_map_shares_on_membership_loss` are recorded. Confirm the revocation triggers for guardian removal, circle removal, and ride withdrawal are enabled. Do not apply unrelated pending migrations as part of a ride-map-only rollout.
- Deploy only `ride-map` from the reviewed release commit using the command above. Keep JWT verification enabled, keep the existing project secrets, and compare the deployed source against that commit. The handler must recheck that the driver is still sharing immediately before requesting directions.
- In staging, use two adult test accounts and a synthetic route. Confirm stop-sharing removes the pin on refresh, and that leaving and rejoining requires fresh opt-in. With Mapbox configured, verify the ETA while the driver is sharing, and confirm routing is skipped when sharing stops during the geocoding step. Use the disposable test harness for the simulated timing case.
- Record the migration version, deployed function version, and test result in the release notes. A green web deploy alone does not clear this checklist.

```sh
npm test
npm run test:db
npm run test:auth -- --ride-maps-only
```
