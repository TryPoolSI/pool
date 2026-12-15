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
