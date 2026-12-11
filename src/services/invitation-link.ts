import { INVITATIONS_PATH } from "@/lib/auth/paths";
import { storage } from "@/lib/supabase/storage";

const key = "pool-pending-invitation";
type InvitationListener = (
  value: string,
  delivery: { initial: boolean },
) => void;
const subscriptions = new Set<{
  callback: InvitationListener;
  active: boolean;
}>();
let currentLink: string | undefined;
let generation = 0;
let writes: Promise<unknown> = Promise.resolve();

const CODE_BODY = "[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{12}";
const INVITATION_CODE_RE = new RegExp(`^JOIN${CODE_BODY}$`);
const PERSONAL_CODE_RE = new RegExp(`^POOL${CODE_BODY}$`);

function formatCode(prefix: "JOIN" | "POOL", compact: string) {
  return `${prefix}-${compact.slice(4, 8)}-${compact.slice(8, 12)}-${compact.slice(12, 16)}`;
}

export function normalizeInvitationCode(value: string): string | null {
  const compact = value.trim().replace(/[\s-]+/g, "").toUpperCase();
  return INVITATION_CODE_RE.test(compact) ? formatCode("JOIN", compact) : null;
}

export function normalizePersonalCode(value: string): string | null {
  const compact = value.trim().replace(/[\s-]+/g, "").toUpperCase();
  return PERSONAL_CODE_RE.test(compact) ? formatCode("POOL", compact) : null;
}

export function looksLikePersonalCode(value: string): boolean {
  const compact = value.trim().replace(/[\s-]+/g, "").toUpperCase();
  return PERSONAL_CODE_RE.test(compact);
}

export type InvitationParts =
  | { kind: "guardian" | "circle"; token: string }
  | { token: string }
  | { code: string };

function invitationUrl(value: string) {
  try {
    const url = new URL(value.trim());
    if (
      url.pathname === INVITATIONS_PATH &&
      (url.protocol === "http:" ||
        url.protocol === "https:" ||
        (url.protocol === "pool:" && !url.host))
    )
      return url;
  } catch {
    // A pasted link must be a complete URL.
  }
  return null;
}

export function isInvitationLink(value: string) {
  return Boolean(invitationUrl(value)?.hash);
}

export function invitationParts(value: string): InvitationParts | null {
  const url = invitationUrl(value);
  if (url) {
    if (url.search || url.username || url.password) return null;
    const query = new URLSearchParams(url.hash.slice(1));
    const kind = query.get("kind");
    const token = query.get("token");
    const code = query.get("code");
    if (
      (kind === "guardian" || kind === "circle") &&
      token &&
      /^[a-f0-9]{64}$/.test(token) &&
      query.getAll("kind").length === 1 &&
      query.getAll("token").length === 1 &&
      !query.has("code")
    )
      return { kind, token };
    if (
      !query.has("kind") &&
      !query.has("code") &&
      token &&
      /^[a-f0-9]{64}$/.test(token) &&
      query.getAll("token").length === 1
    )
      return { token };
    if (
      !query.has("kind") &&
      !query.has("token") &&
      code &&
      query.getAll("code").length === 1
    ) {
      const normalized = normalizeInvitationCode(code);
      return normalized ? { code: normalized } : null;
    }
    return null;
  }
  const code = normalizeInvitationCode(value);
  return code ? { code } : null;
}

export function invitationKey(parts: InvitationParts) {
  return "token" in parts
    ? `${"kind" in parts ? parts.kind : "shareable"}:${parts.token}`
    : `code:${parts.code}`;
}

export function onInvitation(callback: InvitationListener) {
  const subscription = { callback, active: true };
  subscriptions.add(subscription);
  const startGeneration = generation;
  if (currentLink !== undefined) callback(currentLink, { initial: true });
  else {
    void pendingInvitation()
      .then((value) => {
        if (
          subscription.active &&
          isCurrentInvitationGeneration(startGeneration)
        )
          callback(value, { initial: true });
      })
      .catch(() => {});
  }
  return () => {
    subscription.active = false;
    subscriptions.delete(subscription);
  };
}

function notifyInvitation(value: string, expectedGeneration: number) {
  for (const subscription of [...subscriptions]) {
    if (
      subscription.active &&
      isCurrentInvitationGeneration(expectedGeneration)
    )
      subscription.callback(value, { initial: false });
  }
}

function storedInvitationValue(value: string) {
  const parts = invitationParts(value);
  if (!parts) return "";
  return "code" in parts ? parts.code : value.trim();
}

function replaceInvitation(value: string) {
  currentLink = value;
  return ++generation;
}

export function isCurrentInvitationGeneration(expectedGeneration: number) {
  return generation === expectedGeneration;
}

function saveInvitation(value: string, rollbackOnError: boolean) {
  const savedGeneration = replaceInvitation(value);
  const write = writes.then(async () => {
    try {
      if (value) await storage.setItem(key, value);
      else await storage.removeItem(key);
    } catch (error) {
      if (
        value &&
        rollbackOnError &&
        isCurrentInvitationGeneration(savedGeneration)
      ) {
        const clearedGeneration = replaceInvitation("");
        notifyInvitation("", clearedGeneration);
        // The failed write may have published its value or left an older one.
        // Remove it in this queue slot before any newer write can publish.
        try {
          await storage.removeItem(key);
        } catch {
          // The caller must receive the original save error.
        }
      }
      throw error;
    }
    return savedGeneration;
  });
  writes = write.catch(() => {});
  return { write, savedGeneration };
}

export function rememberInvitation(
  value: string,
  { rollbackOnError = false } = {},
) {
  const stored = storedInvitationValue(value);
  const { write, savedGeneration } = saveInvitation(stored, rollbackOnError);
  notifyInvitation(stored || value.trim(), savedGeneration);
  return write;
}

export async function pendingInvitation() {
  const stored = currentLink ?? (await storage.getItem(key)) ?? "";
  const link = currentLink ?? stored;
  return invitationParts(link) ? link : "";
}

export function captureInvitation(parts: InvitationParts) {
  return { key: invitationKey(parts), generation };
}

export async function forgetInvitation(
  captured: ReturnType<typeof captureInvitation> | null,
) {
  if (!captured || !isCurrentInvitationGeneration(captured.generation)) return;
  const link = currentLink ?? (await pendingInvitation());
  if (!isCurrentInvitationGeneration(captured.generation)) return;
  const parts = invitationParts(link);
  if (parts && invitationKey(parts) === captured.key)
    await saveInvitation("", false).write;
}
