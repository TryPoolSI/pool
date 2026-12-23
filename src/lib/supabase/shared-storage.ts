export const SHARED_AUTH_STORAGE_KEY = "pool-auth-v2";

export type AuthStorageAdapter = {
  getItem: (key: string) => string | null | Promise<string | null>;
  setItem: (key: string, value: string) => void | Promise<void>;
  removeItem: (key: string) => void | Promise<void>;
};

export type RemoveIfOutcome = "removed" | "empty" | "mismatch";

export type SynchronizedAuthStorage = AuthStorageAdapter & {
  removeItemIf: (
    key: string,
    predicate: (raw: string) => boolean,
    companionKeys?: string[],
  ) => Promise<RemoveIfOutcome>;
};

export type LocalSessionCleanupResult = {
  status: "cleared" | "account-switched" | "failed";
  error?: unknown;
};

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return (
    typeof value === "object" &&
    value !== null &&
    "then" in value &&
    typeof (value as PromiseLike<T>).then === "function"
  );
}

export function decodeJwtSubject(token: unknown): string | null {
  if (typeof token !== "string") return null;
  const parts = token.trim().split(".");
  if (
    parts.length !== 3 ||
    !parts.every((part) => /^[A-Za-z0-9_-]+$/.test(part))
  ) {
    return null;
  }
  try {
    const base64 = parts[1]
      .replaceAll("-", "+")
      .replaceAll("_", "/")
      .padEnd(Math.ceil(parts[1].length / 4) * 4, "=");
    const payload = JSON.parse(atob(base64)) as unknown;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return null;
    }
    const sub = (payload as { sub?: unknown }).sub;
    if (typeof sub !== "string") return null;
    const trimmed = sub.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

export function sessionMatchesUser(
  session:
    | { user?: { id?: string } | null; access_token?: string }
    | null
    | undefined,
  expectedUserId: string,
): boolean {
  if (!session || !expectedUserId) return false;
  const storedUserId =
    typeof session.user?.id === "string" ? session.user.id : null;
  const storedSub = decodeJwtSubject(session.access_token);
  if (storedSub !== null) {
    return (
      storedSub === expectedUserId &&
      (!storedUserId || storedUserId === expectedUserId)
    );
  }
  return storedUserId === expectedUserId;
}

export function storedSessionMatchesUser(
  raw: string | null,
  expectedUserId: string,
): boolean {
  if (!raw || !expectedUserId) return false;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return false;
    }
    return sessionMatchesUser(
      parsed as { user?: { id?: string } | null; access_token?: string },
      expectedUserId,
    );
  } catch {
    return false;
  }
}

const inProcessQueues = new Map<string, Promise<void>>();

export async function withSharedStorageLock<R>(
  storageKey: string,
  fn: () => Promise<R> | R,
): Promise<R> {
  const previous = inProcessQueues.get(storageKey) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  inProcessQueues.set(storageKey, tail);

  await previous;
  try {
    const locks = (
      globalThis as {
        navigator?: {
          locks?: {
            request?: <T>(
              name: string,
              options: { mode: "exclusive" },
              callback: () => Promise<T> | T,
            ) => Promise<T>;
          };
        };
      }
    ).navigator?.locks;
    if (typeof locks?.request === "function") {
      let ran = false;
      try {
        return await locks.request(
          `pool-auth-storage:${storageKey}`,
          { mode: "exclusive" },
          async () => {
            ran = true;
            return await fn();
          },
        );
      } catch (err) {
        if (ran) throw err;
        // Fall back to the in-process FIFO lock if Web Locks are unavailable
        // (for example, SecurityError in an opaque origin).
      }
    }
    return await fn();
  } finally {
    release();
    if (inProcessQueues.get(storageKey) === tail) {
      inProcessQueues.delete(storageKey);
    }
  }
}

async function compareAndRemove(
  base: AuthStorageAdapter,
  key: string,
  predicate: (raw: string) => boolean,
  companionKeys: string[],
): Promise<RemoveIfOutcome> {
  const maybeRaw = base.getItem(key);
  const raw = isPromiseLike<string | null>(maybeRaw)
    ? await maybeRaw
    : maybeRaw;
  if (raw === null || raw === undefined) {
    return "empty";
  }
  if (!predicate(raw)) {
    return "mismatch";
  }
  const maybeRemoved = base.removeItem(key);
  if (isPromiseLike<void>(maybeRemoved)) {
    await maybeRemoved;
  }
  for (const companionKey of companionKeys) {
    const maybeCompanionRemoved = base.removeItem(companionKey);
    if (isPromiseLike<void>(maybeCompanionRemoved)) {
      await maybeCompanionRemoved;
    }
  }
  return "removed";
}

export function createSynchronizedAuthStorage(
  base: AuthStorageAdapter,
  storageKey = SHARED_AUTH_STORAGE_KEY,
): SynchronizedAuthStorage {
  return {
    getItem(key: string) {
      return base.getItem(key);
    },
    setItem(key: string, value: string) {
      return withSharedStorageLock(storageKey, async () => {
        await base.setItem(key, value);
      });
    },
    removeItem(key: string) {
      return withSharedStorageLock(storageKey, async () => {
        await base.removeItem(key);
      });
    },
    removeItemIf(
      key: string,
      predicate: (raw: string) => boolean,
      companionKeys: string[] = [],
    ) {
      return withSharedStorageLock(storageKey, () =>
        compareAndRemove(base, key, predicate, companionKeys),
      );
    },
  };
}

type InternalAuthLike = {
  storage?: Partial<SynchronizedAuthStorage>;
  userStorage?: Partial<AuthStorageAdapter>;
  storageKey?: string;
  lock?: <R>(
    name: string,
    acquireTimeout: number,
    fn: () => Promise<R>,
  ) => Promise<R>;
  lockAcquireTimeout?: number;
  _sessionRemovalEpoch?: number;
  lastRefreshFailure?: unknown;
  suppressGetSessionWarning?: boolean;
  _notifyAllSubscribers?: (
    event: string,
    session: unknown,
  ) => Promise<void> | void;
  getSession: () => Promise<{
    data: {
      session: {
        user?: { id?: string } | null;
        access_token?: string;
      } | null;
    };
  }>;
  signOut: (options?: { scope?: "local" | "global" | "others" }) => Promise<{
    error: unknown;
  }>;
};

export async function clearMatchingLocalSession(
  client: { auth: unknown },
  recoveryUserId: string,
): Promise<LocalSessionCleanupResult> {
  const internal = client.auth as InternalAuthLike;
  const storage = internal?.storage;

  if (
    storage &&
    typeof storage.getItem === "function" &&
    typeof storage.removeItem === "function"
  ) {
    const storageAdapter = storage as AuthStorageAdapter &
      Partial<SynchronizedAuthStorage>;
    const storageKey =
      typeof internal.storageKey === "string" && internal.storageKey
        ? internal.storageKey
        : SHARED_AUTH_STORAGE_KEY;
    const companionKeys = [`${storageKey}-user`, `${storageKey}-code-verifier`];

    const runStorageRemove = () => {
      const predicate = (raw: string) =>
        storedSessionMatchesUser(raw, recoveryUserId);
      if (typeof storageAdapter.removeItemIf === "function") {
        return storageAdapter.removeItemIf(
          storageKey,
          predicate,
          companionKeys,
        );
      }
      return withSharedStorageLock(storageKey, () =>
        compareAndRemove(storageAdapter, storageKey, predicate, companionKeys),
      );
    };

    const execute = async (): Promise<LocalSessionCleanupResult> => {
      const outcome = await runStorageRemove();
      if (outcome === "mismatch") {
        return { status: "account-switched" };
      }
      if (outcome === "removed") {
        if (
          internal.userStorage &&
          typeof internal.userStorage.removeItem === "function"
        ) {
          await internal.userStorage.removeItem(`${storageKey}-user`);
        }
        if (typeof internal._sessionRemovalEpoch === "number") {
          internal._sessionRemovalEpoch += 1;
        }
        internal.lastRefreshFailure = null;
        internal.suppressGetSessionWarning = false;
      }
      const afterRaw = await withSharedStorageLock(storageKey, () =>
        storageAdapter.getItem(storageKey),
      );
      if (afterRaw && !storedSessionMatchesUser(afterRaw, recoveryUserId)) {
        return { status: "account-switched" };
      }
      if (typeof internal._notifyAllSubscribers === "function") {
        await internal._notifyAllSubscribers("SIGNED_OUT", null);
      }
      return { status: "cleared" };
    };

    try {
      if (typeof internal.lock === "function") {
        return await internal.lock(
          `lock:${storageKey}`,
          internal.lockAcquireTimeout ?? 10_000,
          execute,
        );
      }
      return await execute();
    } catch (error) {
      try {
        const currentRaw = await storageAdapter.getItem(storageKey);
        if (!currentRaw) {
          return { status: "cleared", error };
        }
        if (!storedSessionMatchesUser(currentRaw, recoveryUserId)) {
          return { status: "account-switched" };
        }
      } catch {
        /* Keep original error as failed cleanup when storage cannot be read. */
      }
      return { status: "failed", error };
    }
  }

  // Fallback for lightweight unit-test mocks that do not expose auth.storage.
  const {
    data: { session: sharedBefore },
  } = await internal.getSession();
  if (!sharedBefore) {
    return { status: "cleared" };
  }
  if (!sessionMatchesUser(sharedBefore, recoveryUserId)) {
    return { status: "account-switched" };
  }

  let localSignOutError: unknown = null;
  try {
    const { error: signOutError } = await internal.signOut({ scope: "local" });
    localSignOutError = signOutError ?? null;
  } catch (err) {
    localSignOutError = err;
  }

  const {
    data: { session: sharedAfter },
  } = await internal.getSession();
  if (sharedAfter && !sessionMatchesUser(sharedAfter, recoveryUserId)) {
    return { status: "account-switched" };
  }
  if (!sharedAfter) {
    return { status: "cleared", error: localSignOutError ?? undefined };
  }
  return {
    status: "failed",
    error: localSignOutError ?? new Error("local_session_remaining"),
  };
}
