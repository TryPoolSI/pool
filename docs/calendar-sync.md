# Outbound Calendar Sync

Pool supports one-way outbound calendar sync (`Pool → Google / Apple / Outlook`) via:

1. **Private revocable `.ics` subscription feed** (`/app/account/calendar`):
   - Generates a 256-bit random token per adult (`public.calendar_feed_tokens`), storing only its SHA-256 digest (`token_digest`) and last 4 hex characters (`token_last4`) in Postgres.
   - Rotating or revoking a link immediately invalidates the old digest.
   - Optionally includes invited rides awaiting reply (`include_invited`); otherwise exports rides the parent is driving or their family has joined (14 days past to 180 days ahead, capped at 250 rides).
2. **One-tap `.ics` event download / share** on each active ride detail page (`Add to calendar (.ics)`).

## Privacy boundaries

- Events export **only coarse summaries**: `pickup_summary`, `destination_summary`, circle name, date/time, confirmation status (`CONFIRMED` / `TENTATIVE` / `CANCELLED`), and whether the parent is driving.
- Exact pickup/destination addresses (`public.ride_locations`) and children's names (`public.children`, `public.ride_riders`) are **never** included in exported `.ics` feeds or downloads.

## Edge Function configuration (`backend/calendar-feed`)

- `SUPABASE_URL`: Supabase project URL
- `SUPABASE_SERVICE_ROLE_KEY`: Service role key used strictly to invoke `public.calendar_feed_for_token(p_token_digest)`
- `APP_ORIGIN` (optional): Canonical Pool web origin included as the event link (`/app/rides/<id>`)

### Deploying `calendar-feed`

Calendar apps fetch the subscription URL without an `Authorization` header, so the Supabase Edge Function gateway must skip JWT verification (`verify_jwt = false`) and let `backend/calendar-feed/handler.ts` authenticate requests via the 256-bit revocable `?token=` query parameter.

The Supabase delivery guard requires tracked changes under `supabase/` to be versioned SQL migrations, so `backend/calendar-feed/config.toml` holds the function-specific `[functions.calendar-feed]` `verify_jwt = false` setting. Stage and deploy the function from the repository root:

```sh
pool_calendar_stage=$(mktemp -d)
mkdir -p "$pool_calendar_stage/supabase/functions/calendar-feed"
cp backend/calendar-feed/config.toml "$pool_calendar_stage/supabase/config.toml"
cp backend/calendar-feed/*.ts "$pool_calendar_stage/supabase/functions/calendar-feed/"
pool_calendar_project_ref=your_project_ref
npx supabase functions deploy calendar-feed \
  --workdir "$pool_calendar_stage" \
  --project-ref "$pool_calendar_project_ref" \
  --no-verify-jwt \
  --use-api
```
