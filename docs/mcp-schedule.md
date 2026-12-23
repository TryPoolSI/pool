# Read-Only Schedule MCP Connection

Pool's first MCP release exposes a single hosted, read-only Streamable HTTP tool (`get_upcoming_schedule`) answering:

- **"When am I driving?"**
- **"What rides does my family have coming up?"**

Anything that needs attention — pickup status, pending swaps, handoffs, rider details, and ride changes — stays behind a static link into Pool (`/app/attention`).

## Architecture

| Layer | Location | Responsibility |
| --- | --- | --- |
| Database schema & RPCs | [20261221120000_mcp_read_only_schedule.sql](../supabase/migrations/20261221120000_mcp_read_only_schedule.sql) | Persistent OAuth clients, expiring single-use server-side authorization requests (SHA-256 digest only), private grants anchored to `pool_private.notification_periods` and `credential_epoch`, SHA-256 digests only for codes and short-lived access tokens (no refresh tokens), automatic `auth.users` password-change revocation trigger, fail-closed kill switch (disabled by default until pilot enablement), minimal audit records, daily pruning cron job, single-statement MVCC schedule routine, and least-privilege `pool_mcp_runtime` role. |
| Hosted MCP + OAuth 2.1 backend | `backend/mcp-schedule/` | Standalone Node 24 HTTP server (`server.ts`), RFC 9728 Protected Resource Metadata, RFC 8414 Authorization Server Metadata, RFC 7591 Dynamic Client Registration (HTTPS/loopback only, persisted in DB with rate limits & quotas), OAuth 2.1 + PKCE `S256` + RFC 8707 canonical `resource` binding, RFC 7009 token revocation (returns 503 on backend failure), lightweight `/docs` endpoint, Streamable HTTP `/mcp` with strict `Origin`/`MCP-Protocol-Version`/`Accept` (RFC 9110)/`Content-Type`/JSON-RPC 2.0 validation and bearer-token DB validation on every protected method, fail-closed startup & per-request guards against privileged env secrets, secret API keys, and expired JWTs, synthetic mode for Stage 1 testing, and Supabase runtime RPC provider (`pool_mcp_runtime` JWT only). |
| App UI | [connected-agents.tsx](../src/features/app/account/connected-agents.tsx), [connected-agents-authorize.tsx](../src/features/app/account/connected-agents-authorize.tsx) | **Account → Connected agents** and the OAuth consent route receiving only a 64-hex opaque `req` ID, resolving client metadata server-side, locking reviewed membership period IDs across background refetches, live-session approval check, automatic web callback navigation in the same browser context, distinct `pending` / `active` / `reauthorization_required` / `expired` / `revoked` statuses (all live connections shown separately from capped 50-entry history), individual/bulk disconnect, minimal audit log display, and kill-switch notice. |
| Client usage guidance | [mcp-schedule-skill.md](mcp-schedule-skill.md) | Optional skill instructions for parent-facing MCP clients. |

## Privacy, security, and early-pickup invariance guarantees

1. **Strict allowlist projection** (`mcp_schedule_for_token` and `sanitizeSchedulePayload`):
   - Returned ride fields: `starts_at`, `ends_at`, `timezone`, `direction`, `circle_label` (deterministic generated label such as `Circle 1`), `role` (`driver`, `family`, or `driver_and_family`), and `status` (`confirmed`, `needs_driver`, or `cancelled`).
   - Top-level fields: `window` (`start_at`, `end_at`, `days`), `role_filter`, `limit`, `rides`, `truncated`, and static `attention` (`pool_url`, `note`).
   - `ride_id` stays strictly internal inside SQL for deterministic ordering and is never emitted.
   - Window defaults to **7 days** and is hard-capped at **30 days** and **50 results** (`truncated: true` when more rides match than the requested `limit`, up to the 50-ride maximum).
   - Never returned: ride UUIDs, child names, rosters, exact street addresses, pickup/drop-off summaries, real circle names, contact or vehicle information, free text, or live pickup/handoff/completion timing.
2. **Early pickup and completion invariance**:
   - Pool closes pending driver swaps on first pickup (`supabase/migrations/20261027000600_driver_replacements.sql`) and permits early pickup before the scheduled start (`supabase/migrations/20261212043838_practice_handoffs.sql`).
   - Removing a pending swap or changing an attention badge count would reveal pickup timing. Therefore, this release omits pickup-sensitive attention completely (returning only a static `/app/attention` link), and `mcp_schedule_for_token` filters strictly on planned interval overlap while preserving completed driver/status projections.
   - Starting a ride early, recording pickups/arrivals, or completing a ride leaves the schedule payload unchanged. Genuine cancellation (`cancelled`), driver reassignment (old driver loses the ride, new driver gains it), driver withdrawal (`needs_driver`), and membership loss take effect immediately.
3. **OAuth client identity, single-use requests, rate limits, quotas, and RFC 8707 audience binding**:
   - Clients must register via `POST /register` (persisted in `pool_private.mcp_oauth_clients`) with HTTPS or loopback redirect URIs; unknown `client_id` values and unregistered `redirect_uri` values are rejected on both `/authorize` and `/token`.
   - Dynamically registered client names are unverified/self-reported: both the consent screen and **Account → Connected agents** show the **registered callback origin** prominently alongside the unverified label and `client_id`, and explicitly state that Pool has not verified the client's identity or domain ownership. ("Verified" is reserved for independently vetted clients.)
   - Application-layer fixed-window rate limits (`10/min` on `POST /register`, `30/min` on `GET /authorize` per IP, returning `429` with `Retry-After`) pair with database-enforced capacity caps (`max_unreferenced_clients = 1000`, `max_pending_auth_requests = 500` in `pool_private.mcp_runtime_controls`). When the ungranted-client quota is reached, `mcp_register_oauth_client` safely reclaims oldest abandoned ungranted clients idle for at least 1 hour with no active unexpired authorization request (using `FOR UPDATE SKIP LOCKED`) before rejecting with `capacity_exceeded` and returning a `Retry-After` derived from the earliest remaining reclaimable/expiring entry. Always enforce additional edge/reverse-proxy rate limiting (for example Cloudflare, Fly Proxy, or Nginx `limit_req`) in front of `/register` and `/authorize`.
   - `/authorize` stores an expiring (10-minute), single-use server-side request (SHA-256 digest only) bound to the operator-configured `canonical_resource` in `pool_private.mcp_runtime_controls` and redirects to `/app/account/connected-agents/authorize?req=<64-hex-id>`.
   - Both `/authorize` and `/token` AND every database RPC (`mcp_create_auth_request`, `mcp_approve_authorization`, `mcp_oauth_exchange_code`, `mcp_validate_token_by_digest`, `mcp_schedule_for_token`) enforce exact equality with `pool_private.mcp_runtime_controls.canonical_resource`.
4. **Membership-period consent binding, post-lock revalidation, and single-snapshot authorization**:
   - Approval verifies a live, non-expired, recently authenticated row in `auth.sessions` (`created_at` within 12 hours, `greatest(created_at, updated_at, refreshed_at)` within 1 hour, `created_at >= credentials_reset_at`), then **revalidates everything after acquiring all blocking locks** (advisory lock, auth request, family, circles) using a fresh post-lock `clock_timestamp()`: live session, account eligibility, kill switch, canonical resource, request expiry, `credentials_reset_at`, and unchanged `credential_epoch`.
   - Approval binds `family_period_id` and each selected `circle_period_id` from `pool_private.notification_periods`. Removing a circle removes its rides immediately; rejoining starts a new period and requires fresh consent; stale period IDs raise `PT409` (`membership_changed`).
   - `mcp_oauth_exchange_code`, `mcp_validate_token_by_digest`, and `mcp_schedule_for_token` capture `clock_timestamp()` **after** acquiring the parent grant lock so a blocked request cannot slip past expiry. `mcp_schedule_for_token` evaluates the complete authorization chain and schedule rows in **one SQL statement** (single MVCC snapshot) with a canonical lock order (advisory account lock → auth request → families → circles → grants in ascending UUID order → token → code). `ride_id` stays internal for deterministic ordering only and is never emitted.
5. **Least-privilege runtime isolation, recovery trigger, retention, and pruning**:
   - `pool_mcp_runtime` is `nologin noinherit`, has zero table/view/sequence access, and can execute **only** seven RPCs: `mcp_runtime_status`, `mcp_register_oauth_client`, `mcp_create_auth_request`, `mcp_oauth_exchange_code`, `mcp_validate_token_by_digest`, `mcp_schedule_for_token`, and `mcp_revoke_token_by_digest`.
   - Authorization requests (10-min TTL), codes (5-min TTL), and access tokens (up to 1-hour TTL, no refresh tokens) are stored exclusively as SHA-256 digests. Replaying a consumed code revokes its parent grant immediately.
   - Changing `auth.users.encrypted_password` triggers `pool_private.mcp_revoke_on_password_change()`, which acquires the per-account advisory lock **before** capturing `clock_timestamp()`, advances `credentials_reset_at`, and revokes active grants, tokens, and unconsumed codes. Advancing `credentials_reset_at` is reserved exclusively for this trigger — client-initiated `mcp_revoke_connection` and `mcp_revoke_all_connections` require a live session and can never advance the recovery cutoff. `mcp_revoke_all_connections('account_recovery')` additionally requires a recorded recent password reset (`credentials_reset_at` within 15 minutes). During `resetPassword`, revocation confirmation and global sign-out run on an isolated recovery client pinned to the verified recovery session so another tab switching accounts is never affected. If revocation confirmation fails while global sign-out succeeds, Pool redirects to `/sign-in?message=password-updated-agents-unconfirmed`; if global sign-out fails after clearing the local session, Pool redirects to `/sign-in?message=password-updated-signout-unconfirmed` (never the normal success message).
   - `effective_expires_at` is persisted directly on `pool_private.mcp_agent_grants` (set to code expiry on approval, updated to token expiry on exchange) so pruning codes/tokens never alters historical connection expiry timestamps.
   - Daily `pg_cron` job `pool-mcp-pruning` executes `pool_private.mcp_prune_expired_records()`, locking affected grants in ascending UUID order before deleting expired codes (>1 day) and expired/revoked tokens (>30 days), removing historical grants and circle bindings 90 days after the earliest terminal event (`LEAST(COALESCE(revoked_at, effective_expires_at), effective_expires_at)`), pruning audit events (>30 days), deleting expired auth requests (>1 day, no FK to grants), and deleting idle ungranted OAuth clients (>24 hours with no active unexpired auth request, using `FOR UPDATE SKIP LOCKED`). Clients referenced by retained grants remain preserved for the full 90-day grant retention window.

## Stage 1: Prove the connection with synthetic data

Run the local synthetic MCP + OAuth 2.1 server:

```sh
node scripts/mcp-synthetic-server.mjs
```

It serves on `http://127.0.0.1:4310` with:
- MCP endpoint: `http://127.0.0.1:4310/mcp`
- RFC 9728 metadata: `http://127.0.0.1:4310/.well-known/oauth-protected-resource`
- RFC 8414 metadata: `http://127.0.0.1:4310/.well-known/oauth-authorization-server`
- Endpoints advertised by discovery: `/register`, `/authorize`, `/token`, `/revoke`, `/docs`, and `/health`
- Demo sign-in: `parent@synthetic.pool.test` / `synthetic-demo-only`

Exercise one real parent-facing MCP client through:
1. Unauthenticated `POST /mcp` → `401` + `WWW-Authenticate` discovery.
2. Protected resource & authorization server metadata fetch.
3. Dynamic client registration (`POST /register`).
4. Signed-out sign-in → adult confirmation + circle selection + expiry consent (`GET`/`POST /authorize` with `resource=http://127.0.0.1:4310/mcp`).
5. Token exchange (`POST /token` with PKCE `S256` verifier and matching `resource`).
6. `get_upcoming_schedule` query (verify only the 7 allowed ride fields, no `ride_id`, top-level `limit`, and static attention link).
7. Disconnect via `POST /revoke` → subsequent `/mcp` requests return `401`.

## Isolated hosted deployment (`backend/mcp-schedule/server.ts`)

> **Why default Supabase-hosted Edge Functions are NOT used:** Supabase injects `SUPABASE_SERVICE_ROLE_KEY` (and privileged project secrets) into hosted Edge Function environments by default. Even if application code does not read them, their presence breaks process-level runtime credential isolation.

Deploy `backend/mcp-schedule/server.ts` on an isolated runtime (dedicated Node 24 container on Fly.io, Cloud Run, Render, ECS/Fargate, or similar) behind HTTPS termination at a dedicated canonical host (e.g. `https://mcp.trypool.app`).

The server **fails closed at startup and per request** when `MCP_DATA_MODE=supabase` if:
- Any privileged environment variable key is present (`SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_SECRET_KEY`, `SUPABASE_SECRET_KEYS`, `SUPABASE_JWT_SECRET`, `SUPABASE_JWT_SIGNING_KEYS`, `SUPABASE_DB_PASSWORD`, `JWT_SECRET`, `PGRST_JWT_SECRET`, `GOTRUE_JWT_SECRET`, `JWT_SIGNING_KEY`, `JWT_SIGNING_KEYS`, `MIGRATION_DATABASE_URL`, `SUPABASE_DB_URL`, `DATABASE_URL`, `POSTGRES_URL`, `POSTGRES_PASSWORD`, `DB_PASSWORD`, `PGPASSWORD`, or matching `*_JWT_SECRET`, `*_SIGNING_KEY(S)`, `*_DB_PASSWORD`, `*_PRIVATE_KEY(S)`, or privileged Supabase/Postgres/DB key patterns).
- Any non-empty environment variable in the `SUPABASE_*`, `PGRST_*`, `GOTRUE_*`, `PG*`, `POSTGRES_*`, `JWT_*`, or `MCP_*` namespaces is not in the explicit runtime allowlist below.
- Any environment variable value contains `sb_secret_` key material, a `postgres://` / `postgresql://` connection string, PEM private key material, or a JWT with a privileged role (`service_role`, `supabase_admin`, `postgres`, `authenticator`, `supabase_auth_admin`, `supabase_storage_admin`, `supabase_realtime_admin`).
- `SUPABASE_PUBLISHABLE_KEY` is missing or does not match `sb_publishable_*` or an `anon`-role JWT.
- `MCP_RUNTIME_DB_JWT` is missing, malformed, does not carry `role="pool_mcp_runtime"`, lacks a finite `exp`, is expired (`exp <= now`), or is not yet valid (`nbf`).

### Runtime environment variables (complete allowlist)

- `MCP_DATA_MODE=supabase` (defaults to `synthetic` when unset)
- `MCP_KILL_SWITCH=false` (set to `true` to halt traffic immediately without hitting the DB)
- `MCP_HOST=0.0.0.0`
- `MCP_PORT=4310`
- `MCP_PUBLIC_ORIGIN=https://mcp.trypool.app`
- `MCP_BASE_PATH=` (optional mounted prefix such as `/pool-mcp`; leave empty for dedicated root host)
- `MCP_TRUST_PROXY=false` (set to `true` only behind a reverse proxy that overwrites `X-Forwarded-For` / `X-Real-IP`)
- `APP_ORIGIN=https://trypool.app`
- `MCP_ALLOWED_ORIGINS=` (optional comma-separated list of trusted browser origins allowed to call `/mcp` and OAuth POST endpoints)
- `SUPABASE_URL=https://<project-ref>.supabase.co`
- `SUPABASE_PUBLISHABLE_KEY=sb_publishable_...`
- `MCP_RUNTIME_DB_JWT=<ES256/RS256 JWT carrying matching kid header, role="pool_mcp_runtime", and short exp>`

### Reverse-proxy routing (canonical host `https://mcp.trypool.app`)

Forward all paths without stripping prefixes so discovery URLs match live endpoints exactly, and configure proxy-level rate limiting on `/register` and `/authorize` (complementing the in-process fixed-window limiter and database quota caps):

```text
/.well-known/oauth-protected-resource       -> http://mcp-runtime:4310/.well-known/oauth-protected-resource
/.well-known/oauth-protected-resource/mcp   -> http://mcp-runtime:4310/.well-known/oauth-protected-resource/mcp
/.well-known/oauth-authorization-server     -> http://mcp-runtime:4310/.well-known/oauth-authorization-server
/register                                   -> http://mcp-runtime:4310/register
/authorize                                  -> http://mcp-runtime:4310/authorize
/token                                      -> http://mcp-runtime:4310/token
/revoke                                     -> http://mcp-runtime:4310/revoke
/docs                                       -> http://mcp-runtime:4310/docs
/mcp                                        -> http://mcp-runtime:4310/mcp
/health                                     -> http://mcp-runtime:4310/health
```

If mounted under a prefix (for example `MCP_BASE_PATH=/pool-mcp`), forward `/.well-known/oauth-protected-resource/pool-mcp/mcp`, `/.well-known/oauth-authorization-server/pool-mcp`, and `/pool-mcp/*` verbatim.

### Provisioning and rotating `MCP_RUNTIME_DB_JWT`

> **Important:** Supabase-managed private JWT signing keys cannot be exported from the dashboard or API. To mint `MCP_RUNTIME_DB_JWT` externally without exposing privileged keys to the MCP runtime, import an asymmetric signing key that you control (or use a supported external OIDC/JWKS issuer).

1. **Generate an external asymmetric key pair** (for example `ES256` P-256 or `RS256` RSA-2048) inside your KMS, HSM, or offline key-management workflow, assigning a unique key ID (`kid`, e.g. `pool-mcp-2026-12`). Keep the private key strictly outside both the MCP runtime and Git.
2. **Import and activate the key in Supabase JWT Signing Keys**:
   - In the Supabase Dashboard under **Project Settings → JWT Keys** (or via the Supabase Management API / CLI JWT signing-key import flow), import the asymmetric key JWK (with matching `kid`, `alg`, and `use: "sig"`), verify it appears in the project's JWKS endpoint, and keep it set as **active** (or in the accepted standby/active set during rotation so PostgREST verifies tokens signed by that `kid`).
   - Do **not** switch off the existing signing keys used by GoTrue user sessions unless you have verified both issuers/keys coexist cleanly in JWKS.
3. **Mint short-lived runtime JWTs externally** (CI/CD secret manager or dedicated token-minting job) signed with the imported private key:
   - Header: `{ "alg": "ES256", "typ": "JWT", "kid": "pool-mcp-2026-12" }`
   - Claims: `{ "sub": "pool-mcp-runtime", "role": "pool_mcp_runtime", "iss": "pool-mcp-issuer", "iat": <now>, "exp": <now + 24h..7d> }`
   - Inject **only** the signed token as `MCP_RUNTIME_DB_JWT` into the isolated MCP runtime.
4. **Rotate without downtime**:
   - Import the new asymmetric key (`kid: pool-mcp-2027-01`) into Supabase JWT Signing Keys so both old and new public keys are published in JWKS.
   - Mint a fresh `MCP_RUNTIME_DB_JWT` signed with the new `kid` and roll the MCP runtime deployment to pick up the new token.
   - **Before retiring or revoking the old signing key**, run the positive PostgREST acceptance probe from step 5 (`POST $SUPABASE_URL/rest/v1/rpc/mcp_runtime_status`) directly with the replacement `MCP_RUNTIME_DB_JWT` and confirm it returns HTTP `200` with boolean `kill_switch_active` JSON.
   - Do **not** rely on `/health` returning `200` to confirm signing-key acceptance: when `MCP_KILL_SWITCH=true`, `/health` intentionally skips PostgREST (`kill_switch_source: "env"`) and returns `200` even if the replacement JWT is signed by an unaccepted key.
   - Only after the positive PostgREST `mcp_runtime_status` probe passes for the replacement JWT should you revoke/retire the old signing key in Supabase.
   - Never store any signing private key, `SUPABASE_JWT_SECRET`, `SUPABASE_SERVICE_ROLE_KEY`, or `SUPABASE_SECRET_KEYS` in the MCP runtime environment.
5. **Staging PostgREST acceptance test** (must pass before enabling the pilot):

```sh
set -eu
# Positive: least-privilege RPC returns HTTP 200 with boolean kill_switch_active JSON
body_file="$(mktemp)"
trap 'rm -f "$body_file"' EXIT
status_code="$(curl -sS -o "$body_file" -w '%{http_code}' -X POST "$SUPABASE_URL/rest/v1/rpc/mcp_runtime_status" \
  -H "apikey: $SUPABASE_PUBLISHABLE_KEY" \
  -H "Authorization: Bearer $MCP_RUNTIME_DB_JWT" \
  -H "Content-Type: application/json" \
  -d '{}')"
if [ "$status_code" != "200" ]; then
  echo "Expected 200 for mcp_runtime_status, got $status_code" >&2
  exit 1
fi
node -e 'const fs = require("node:fs"); const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); if (typeof d?.kill_switch_active !== "boolean") { console.error("Unexpected mcp_runtime_status payload:", d); process.exit(1); }' "$body_file" || exit 1

# Negative: direct table access and non-allowlisted RPCs must return strictly 401 or 403
rides_code="$(curl -sS -o /dev/null -w '%{http_code}' "$SUPABASE_URL/rest/v1/rides?select=*&limit=1" \
  -H "apikey: $SUPABASE_PUBLISHABLE_KEY" \
  -H "Authorization: Bearer $MCP_RUNTIME_DB_JWT")"
case "$rides_code" in 401|403) ;; *) echo "Expected 401/403 for rides, got $rides_code" >&2; exit 1 ;; esac

overview_code="$(curl -sS -o /dev/null -w '%{http_code}' -X POST "$SUPABASE_URL/rest/v1/rpc/mcp_connections_overview" \
  -H "apikey: $SUPABASE_PUBLISHABLE_KEY" \
  -H "Authorization: Bearer $MCP_RUNTIME_DB_JWT" \
  -H "Content-Type: application/json" -d '{}')"
case "$overview_code" in 401|403) ;; *) echo "Expected 401/403 for mcp_connections_overview, got $overview_code" >&2; exit 1 ;; esac
```

## Kill-switch behavior (consistent policy)

Real-family MCP access defaults to **disabled** (`kill_switch_active = true`, `reason = 'pilot_not_enabled'`, `canonical_resource = null`) in `20261221120000_mcp_read_only_schedule.sql` until explicitly enabled with the exact canonical MCP resource URI via `service_role`:

```sql
select public.set_mcp_kill_switch(false, '', 'https://mcp.trypool.app/mcp');
```

| Endpoint | `MCP_KILL_SWITCH=true` (env) | DB `kill_switch_active=true` |
| --- | --- | --- |
| `GET /.well-known/*` | `200` (discovery stays readable) | `200` (discovery stays readable) |
| `GET /health` | `200` (`kill_switch_active: true`, `kill_switch_source: "env"`, **no DB call**) | `200` (`kill_switch_active: true`, `kill_switch_source: "database"`) |
| `POST /register` | `503` (no DB call) | `503` |
| `GET /authorize` | `503` (no DB call) | `503` |
| `POST /token` | `503` (no DB call) | `503` |
| `POST/DELETE /mcp` | `503` (no DB call) | `503` |
| `POST /revoke` | **Operational** (`200` confirmed, `503` on DB error) | **Operational** (`200` confirmed, `503` on DB error) |
| `mcp_approve_authorization` RPC | N/A | Raises `PT503` |

## Stage 3: Staging verification & pre-pilot gates

Complete every item before running `set_mcp_kill_switch(false, '')` for real families:

- [ ] **Catalog & PostgREST permission audit**: Confirm `pool_mcp_runtime` has zero table/view/sequence access and executes only the 7 allowlisted runtime RPCs through real PostgREST using `MCP_RUNTIME_DB_JWT` + `SUPABASE_PUBLISHABLE_KEY`.
- [ ] **Runtime secret isolation verified**: Confirm the deployed container environment contains none of `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_SECRET_KEY`, `SUPABASE_SECRET_KEYS`, `SUPABASE_JWT_SECRET`, `SUPABASE_JWT_SIGNING_KEYS`, `SUPABASE_DB_PASSWORD`, `JWT_SECRET`, `PGRST_JWT_SECRET`, `GOTRUE_JWT_SECRET`, `JWT_SIGNING_KEY`, `JWT_SIGNING_KEYS`, `MIGRATION_DATABASE_URL`, `SUPABASE_DB_URL`, `DATABASE_URL`, `POSTGRES_URL`, `POSTGRES_PASSWORD`, `DB_PASSWORD`, or `PGPASSWORD`, no unallowlisted `SUPABASE_*`/`PGRST_*`/`GOTRUE_*`/`PG*`/`POSTGRES_*`/`JWT_*`/`MCP_*` vars, and no `sb_secret_*`, PEM private key, `postgres(ql)://`, or privileged JWT values.
- [ ] **Stale-session & membership reauthorization**: Verify stale/revoked `auth.sessions` fail approval with `PT401`, circle removal drops rides immediately, rejoin requires fresh consent, and stale period IDs fail with `PT409`.
- [ ] **Account recovery trigger**: Change a test account's password and confirm grants, access tokens, and unconsumed codes are revoked automatically server-side.
- [ ] **Kill switch & rollback drill**:
  1. Confirm default migration state starts with `kill_switch_active = true`.
  2. Toggle `MCP_KILL_SWITCH=true` and confirm `/health` skips the DB, `/register`/`/authorize`/`/token`/`/mcp` return `503`, and `/revoke` remains operational (returning `503` on DB failure).
  3. Toggle `set_mcp_kill_switch(true, 'drill')` and confirm the same policy across DB + app RPCs.
- [ ] **Co-guardian notice / consent policy**: Decide whether sharing a family's upcoming schedule with an external MCP client requires notice to or consent from co-guardians in the same family.
- [ ] **Provider retention & deletion terms**: Review and approve data retention, logging, model-training exclusion, and deletion terms for the chosen MCP host and parent-facing client provider.
- [ ] **Usefulness comparison vs. calendar feed**: Compare pilot engagement and parent value against Pool's existing one-way `.ics` calendar feed ([calendar-sync.md](calendar-sync.md)) before expanding scope.
