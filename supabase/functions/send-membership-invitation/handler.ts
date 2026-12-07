type InvitationKind = "guardian" | "circle";
type PreparedInvitation = {
  invitation_id: string;
  token: string | null;
  email: string;
  email_sent_at: string | null;
};

export type InvitationMessage = {
  to: string;
  subject: string;
  text: string;
  html: string;
};

type Dependencies = {
  confirmedUserId: (token: string) => Promise<string | null>;
  prepare: (input: {
    p_actor_id: string;
    p_kind: InvitationKind;
    p_scope_id: string;
    p_email: string;
    p_token_secret: string;
  }) => Promise<{
    data: PreparedInvitation[] | null;
    error: { code: string } | null;
  }>;
  claimSend: (id: string) => Promise<{ data: string | null; error: unknown }>;
  markSent: (id: string) => Promise<{ data: boolean | null; error: unknown }>;
  fetch: typeof fetch;
};

export type InvitationMailConfig = {
  webOrigin: string;
  tokenSecret: string;
  transport:
    | { kind: "resend"; from: string; key: string }
    | { kind: "gmail"; send: (message: InvitationMessage) => Promise<boolean> }
    | { kind: "mailpit"; origin: string }
    | null;
};

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const emailAddress = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Require a single bare mailbox. Providers can parse display names or lists.
const mailboxSyntax = /[<>,;:"()\[\]\\]/;
const failureStatuses: Record<string, number> = {
  PT400: 400,
  PT401: 401,
  PT404: 404,
  PT409: 409,
  PT429: 429,
};
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, apikey, x-client-info, content-type, x-sb-edge-region",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Cache-Control": "no-store",
};

function reply(body: object, status = 200) {
  return Response.json(body, { status, headers: cors });
}

function origin(value: string) {
  try {
    const url = new URL(value);
    return !url.username && !url.password && url.pathname === "/" &&
        !url.search && !url.hash
      ? url
      : null;
  } catch {
    return null;
  }
}

const loopback = (hostname: string) =>
  ["localhost", "127.0.0.1", "[::1]"].includes(hostname);

function mailSettings(config: InvitationMailConfig) {
  const web = origin(config.webOrigin);
  if (!web || config.tokenSecret.length < 32 || !config.transport) return;
  if (config.transport.kind === "mailpit") {
    const local = origin(config.transport.origin);
    if (
      !loopback(web.hostname) || !["http:", "https:"].includes(web.protocol) ||
      !local || local.protocol !== "http:" ||
      !(loopback(local.hostname) || local.hostname === "mailpit" ||
        /^supabase_(inbucket|mailpit)_[a-z0-9_-]+$/.test(local.hostname))
    ) return;
  } else if (web.protocol !== "https:" || (
    config.transport.kind === "resend" &&
    (!config.transport.from || !config.transport.key)
  )) {
    return;
  }
  return { web, transport: config.transport };
}

async function sendMail(
  request: typeof fetch,
  transport: NonNullable<InvitationMailConfig["transport"]>,
  invitation: PreparedInvitation,
  kind: InvitationKind,
  webOrigin: URL,
) {
  const { invitation_id: id, token, email } = invitation;
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return false;
  const link = new URL("/app/invitations", webOrigin);
  link.hash = new URLSearchParams({ kind, token }).toString();
  const group = kind === "guardian" ? "a family" : "a circle";
  const subject = `You’re invited to join ${group} on Pool`;
  const details =
    `Sign in or create a Pool account with the email address that received this invitation. The invitation expires seven days after it was created.`;
  const text =
    `You’re invited to join ${group} on Pool.\n\nOpen your invitation: ${link.href}\n\n${details}\n\nIf you weren’t expecting this invitation, you can ignore this email.`;
  const html =
    `<h1>You’re invited to Pool</h1><p>You’ve been invited to join ${group}.</p><p><a href="${
      link.href.replaceAll("&", "&amp;").replaceAll('"', "&quot;")
    }">Open invitation</a></p><p>${details}</p><p>If you weren’t expecting this invitation, you can ignore this email.</p>`;
  if (transport.kind === "gmail") {
    return await transport.send({ to: email, subject, text, html });
  }
  const options: RequestInit = {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(8_000),
  };
  if (transport.kind === "mailpit") {
    const result = await request(new URL("/api/v1/send", transport.origin), {
      ...options,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        From: { Email: "invitations@example.test", Name: "Pool" },
        To: [{ Email: email }],
        Subject: subject,
        Text: text,
        HTML: html,
      }),
    });
    if (!result.ok) return false;
    const receipt = await result.json();
    return typeof receipt?.ID === "string" && receipt.ID.length > 0;
  }
  const result = await request("https://api.resend.com/emails", {
    ...options,
    headers: {
      Authorization: `Bearer ${transport.key}`,
      "Content-Type": "application/json",
      "Idempotency-Key": `pool-membership-invitation/${id}`,
    },
    body: JSON.stringify({
      from: transport.from,
      to: [email],
      subject,
      text,
      html,
    }),
  });
  if (!result.ok) return false;
  const receipt = await result.json();
  return typeof receipt?.id === "string" && receipt.id.length > 0;
}

export function handleInvitationMail(
  config: InvitationMailConfig,
  deps: Dependencies,
) {
  const settings = mailSettings(config);
  return async (request: Request) => {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }
    if (request.method !== "POST") return reply({ code: "method" }, 405);
    const jwt = request.headers.get("Authorization")?.match(
      /^Bearer ([^\s]+)$/i,
    )?.[1];
    if (!jwt) return reply({ code: "PT401" }, 401);

    let input;
    try {
      input = await request.json();
    } catch {
      return reply({ code: "PT400" }, 400);
    }
    const { kind, scopeId, email } = input ?? {};
    const recipient = typeof email === "string"
      ? email.trim().toLowerCase()
      : "";
    if (
      (kind !== "guardian" && kind !== "circle") ||
      typeof scopeId !== "string" || !uuid.test(scopeId) ||
      recipient.length > 254 || !emailAddress.test(recipient) ||
      mailboxSyntax.test(recipient)
    ) {
      return reply({ code: "PT400" }, 400);
    }

    try {
      const actor = await deps.confirmedUserId(jwt);
      if (!actor) return reply({ code: "PT401" }, 401);
      if (!settings) return reply({ code: "delivery-unavailable" }, 503);
      if (
        settings.transport.kind === "mailpit" && !recipient.endsWith(".test")
      ) {
        return reply({ code: "PT400" }, 400);
      }

      const { data, error } = await deps.prepare({
        p_actor_id: actor,
        p_kind: kind,
        p_scope_id: scopeId,
        p_email: recipient,
        p_token_secret: config.tokenSecret,
      });
      if (error) {
        const status = failureStatuses[error.code];
        return status
          ? reply({ code: error.code }, status)
          : reply({ code: "delivery-unconfirmed" }, 502);
      }
      const invitation = data?.[0];
      if (!invitation) return reply({ code: "delivery-unconfirmed" }, 502);
      if (invitation.email_sent_at) {
        return reply({ email: invitation.email, alreadyPending: true });
      }
      if (settings.transport.kind === "gmail") {
        const claim = await deps.claimSend(invitation.invitation_id);
        if (claim.error) return reply({ code: "delivery-unconfirmed" }, 502);
        switch (claim.data) {
          case "sent":
            return reply({ email: invitation.email, alreadyPending: true });
          case "busy":
            return reply({ code: "delivery-in-progress" }, 409);
          case "closed":
            return reply({ code: "invitation-closed" }, 410);
          case "claimed":
            break;
          default:
            return reply({ code: "delivery-unconfirmed" }, 502);
        }
      }
      if (
        !(await sendMail(
          deps.fetch,
          settings.transport,
          invitation,
          kind,
          settings.web,
        ))
      ) {
        return reply({ code: "delivery-unconfirmed" }, 502);
      }
      const saved = await deps.markSent(invitation.invitation_id);
      if (saved.error) return reply({ code: "delivery-unconfirmed" }, 502);
      if (!saved.data) return reply({ code: "invitation-closed" }, 410);
      return reply({ email: invitation.email });
    } catch {
      // Never expose the token, email provider payload, or service credentials.
      return reply({ code: "delivery-unconfirmed" }, 502);
    }
  };
}
