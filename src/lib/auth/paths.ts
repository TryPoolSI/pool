import { parseRideReuse, rideReusePath, unavailableRideReusePath } from "../ride-reuse-path";

export const ACCOUNT_PATH = "/app/account";
export const CALENDAR_SYNC_PATH = "/app/account/calendar";
export const CONNECTED_AGENTS_PATH = "/app/account/connected-agents";
export const CONNECTED_AGENTS_AUTHORIZE_PATH =
  "/app/account/connected-agents/authorize";
export const RIDE_PLANNING_PATH = "/app/account/ride-planning";
export const INVITATIONS_PATH = "/app/invitations";
export const INVITATION_SIGN_IN = "/sign-in?next=/app/invitations";
export const INVITATION_SIGN_UP = "/sign-up?next=/app/invitations";

// Return only normalized application paths, never an arbitrary URL. Decode
// repeatedly to reject encoded slashes, controls and dot-segment bypasses too.
export function appReturnPath(value: unknown): string {
  if (typeof value !== "string" || value.length > 2048) return "/app";
  let decoded = value;
  try {
    for (let i = 0; i < 4; i++) {
      if (/[\\\s\u0000-\u001f\u007f]/.test(decoded)) return "/app";
      if (!decoded.startsWith("/app") || !/^\/app(?:\/|\?|$)/.test(decoded))
        return "/app";
      const url = new URL(decoded, "https://pool.invalid");
      if (
        url.origin !== "https://pool.invalid" ||
        !/^\/app(?:\/|$)/.test(url.pathname)
      )
        return "/app";
      const next = decodeURIComponent(decoded);
      if (next === decoded) return url.pathname + url.search;
      decoded = next;
    }
  } catch {
    /* Invalid URL or percent encoding. */
  }
  return "/app";
}

export const SIGN_IN_MESSAGES = [
  "signed-out",
  "password-updated",
  "password-updated-agents-unconfirmed",
  "password-updated-signout-unconfirmed",
  "email-confirmed",
] as const;
export type SignInMessage = (typeof SIGN_IN_MESSAGES)[number];

export function signInMessage(value: unknown): SignInMessage | null {
  return typeof value === "string" &&
    (SIGN_IN_MESSAGES as readonly string[]).includes(value)
    ? (value as SignInMessage)
    : null;
}

export function emailLinkType(
  value: unknown,
): "signup" | "recovery" | "email_change" | null {
  return value === "signup" || value === "recovery" || value === "email_change"
    ? value
    : null;
}

export function validTokenHash(value: unknown): value is string {
  return (
    typeof value === "string" && /^(?:pkce_)?[a-f0-9]{40,128}$/i.test(value)
  );
}

export function protectedReturnPath(
  pathname: string,
  params: Record<string, string | string[] | undefined>,
) {
  if (pathname === "/app/rides/new") {
    const draft = parseRideReuse(params);
    if (draft.kind === "reuse") return rideReusePath(draft.mode, draft.source);
    if (draft.kind === "unavailable") return unavailableRideReusePath;
  }
  if (pathname === CONNECTED_AGENTS_AUTHORIZE_PATH) {
    const req = params.req;
    if (typeof req === "string" && /^[a-f0-9]{64}$/.test(req)) {
      return appReturnPath(`${pathname}?req=${req}`);
    }
    return appReturnPath(pathname);
  }
  const names =
    pathname === "/app/rides/new"
      ? ["family", "circle"]
      : pathname.startsWith("/app/rides/")
        ? ["family", "after_replacement"]
        : pathname === "/app/children"
          ? ["family"]
          : pathname === INVITATIONS_PATH
            ? ["invitation"]
            : [];
  const query = new URLSearchParams();
  for (const name of names) {
    const value = params[name];
    if (typeof value === "string" && /^[a-f0-9-]{1,36}$/i.test(value))
      query.set(name, value);
  }
  const search = query.toString();
  return appReturnPath(search ? `${pathname}?${search}` : pathname);
}
