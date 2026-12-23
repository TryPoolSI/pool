export type SessionEndReason =
  | "signed-out"
  | "password-updated"
  | "password-updated-agents-unconfirmed"
  | "password-updated-signout-unconfirmed"
  | "switch-account";
export type PendingSessionEndReason =
  | SessionEndReason
  | "password-reset-pending";
type SessionEndListener = (reason: SessionEndReason | undefined) => void;

let pending: PendingSessionEndReason | undefined;
let tokenCounter = 0;
const listeners = new Set<SessionEndListener>();

export function beginSessionEnd(reason: SessionEndReason) {
  const token = ++tokenCounter;
  pending = reason;
  return () => {
    if (tokenCounter === token && pending === reason) pending = undefined;
  };
}

export function beginPendingSessionEnd() {
  const token = ++tokenCounter;
  pending = "password-reset-pending";
  let settled = false;
  return {
    settle(reason: SessionEndReason | undefined) {
      if (settled) return;
      settled = true;
      if (tokenCounter !== token) return;
      if (pending === "password-reset-pending") pending = undefined;
      for (const listener of listeners) {
        listener(reason);
      }
    },
  };
}

export function subscribeSessionEnd(listener: SessionEndListener) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function sessionEndReason() {
  return pending;
}
