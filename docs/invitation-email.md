# Invitation email setup

Pool sends family and circle invitations from the Supabase Edge Function `send-membership-invitation`. The server verifies the sender's session and scope permissions, then hands the message to a transactional email provider. Pool shows **Pending** after the provider accepts the email. **Email not confirmed** means Pool could not confirm the send. Sending to the same address again retries the same invitation. A link expires seven days after creation. It can only be used by an account with the matching confirmed email.

## Local captured mail

Start the local Supabase project with these settings in the ignored `supabase/functions/.env`. If the project is already running, restart it to load the function and its settings.

```dotenv
POOL_INVITATION_WEB_ORIGIN=http://localhost:3000
POOL_INVITATION_MAILPIT_URL=http://supabase_inbucket_pool:8025
POOL_INVITATION_TOKEN_SECRET=replace-with-a-locally-generated-random-secret
```

Generate the token secret with `openssl rand -hex 32`. The Mailpit URL above uses the internal container name for the default local project. Pool restricts this mode to local mail servers and addresses ending in `.test`. Open the captured message in [Mailpit](http://localhost:54324). The isolated `npm run test:auth` harness uses its own local Mailpit and function settings.

## Hosted setup

Each hosted environment needs:

| Supabase Edge Function secret | Value |
| --- | --- |
| `POOL_INVITATION_WEB_ORIGIN` | The environment's canonical HTTPS Pool web origin without a path. |
| `POOL_INVITATION_RESEND_API_KEY` | A Resend sending key scoped to that environment's verified domain. |
| `POOL_INVITATION_FROM` | A sender on the verified domain, such as `Pool <invitations@your-domain.example>`. |
| `POOL_INVITATION_TOKEN_SECRET` | A distinct random value per environment. Generate it with `openssl rand -hex 32` and keep it stable across deploys. |

Verify the sender domain and disable click tracking for this mail so links go straight to Pool. Leave the local Mailpit setting unset in hosted environments. Store these values in Supabase Edge Function secrets only. Resend's [idempotency window](https://resend.com/changelog/idempotency-keys) is 24 hours. A later retry can send another copy of the same link. Once Pool records a confirmed send, repeating the same invitation reports the pending state without sending again. If the token secret changes, revoke any invitation with unconfirmed delivery before sending it again. Invitations whose emails were already sent remain usable.

Validate in isolated staging. Coordinate the additive database migration and Edge Function deployment ahead of the updated client. The migration closes the previous client-side creation RPC, so an older client may temporarily be unable to create invitations during rollout. Existing acceptance links continue working. The function independently checks the user's Auth session on every send, including with modern Supabase API keys. See [Supabase Edge Function secrets](https://supabase.com/docs/guides/functions/secrets) and [Resend domain setup](https://resend.com/docs/dashboard/domains/introduction).

The inactive Actions delivery path does not deploy Edge Functions. Supporting them through that path would require an update to its reviewed release contract.
