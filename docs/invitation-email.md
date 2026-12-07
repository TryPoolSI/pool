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

Each hosted environment needs these Supabase Edge Function secrets.

| Supabase Edge Function secret | Value |
| --- | --- |
| `POOL_INVITATION_WEB_ORIGIN` | The environment's canonical HTTPS Pool web origin without a path. |
| `POOL_INVITATION_TOKEN_SECRET` | A distinct random value per environment. Generate it with `openssl rand -hex 32` and keep it stable across deploys. |

Pool can reuse the Gmail account that sends Supabase Auth email. Set `POOL_INVITATION_GMAIL_ADDRESS` to that account's email address and `POOL_INVITATION_GMAIL_APP_PASSWORD` to a Google app password created for invitation delivery. The Edge Function connects directly to `smtp.gmail.com:465` over TLS. Google requires 2-Step Verification to create an app password. [Gmail SMTP](https://developers.google.com/workspace/gmail/imap/imap-smtp#server-addresses-and-ports) · [Google app passwords](https://support.google.com/mail/answer/185833)

Pool reserves each Gmail send for 30 seconds to prevent concurrent attempts. Gmail shares the account's sending limits across invitations and Auth emails. If Gmail accepts an email and Pool can't confirm delivery, a later retry can send another copy of the same link. [Gmail sending limits](https://developers.google.com/workspace/gmail/imap/imap-smtp#sending-and-bandwidth-limits)

To use Resend, leave the Gmail settings unset and set `POOL_INVITATION_RESEND_API_KEY` to a sending key scoped to the verified domain and `POOL_INVITATION_FROM` to a sender on that domain. Disable click tracking for invite links. Resend deduplicates retries within its [24-hour idempotency window](https://resend.com/changelog/idempotency-keys).

Leave the local Mailpit setting unset in hosted environments. Once Pool records a confirmed send, repeating the invitation reports the pending state. If the token secret changes, revoke any invitation with unconfirmed delivery before retrying it. Existing emailed links remain usable.

Validate in isolated staging. Coordinate the additive database migration and Edge Function deployment ahead of the updated client. The migration closes the previous client-side creation RPC, so an older client may temporarily be unable to create invitations during rollout. Existing acceptance links continue working. The function independently checks the user's Auth session on every send, including with modern Supabase API keys. See [Supabase Edge Function secrets](https://supabase.com/docs/guides/functions/secrets) and [Resend domain setup](https://resend.com/docs/dashboard/domains/introduction).

The inactive Actions delivery path does not deploy Edge Functions. Supporting them through that path would require an update to its reviewed release contract.
