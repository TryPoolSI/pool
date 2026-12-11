import {
  invitationParts,
  captureInvitation,
  forgetInvitation,
  rememberInvitation,
  pendingInvitation,
  normalizeInvitationCode,
  normalizePersonalCode,
  looksLikePersonalCode,
} from "@/services/invitation-link";
import * as SecureStore from "expo-secure-store";
import { createClient } from "@/lib/supabase/client";
import { membershipError } from "@/lib/membership";

jest.mock("@/lib/supabase/client", () => ({ createClient: jest.fn() }));

const pendingKey = "pool-pending-invitation";
const codeA = "JOIN-7K9M-P2WX-Q4TR";
const codeB = "JOIN-8N3V-K5RT-W9HY";
const familyId = "11111111-1111-4111-8111-111111111111";
const acceptCode = {
  command: "accept-invitation-code",
  code: "join 7k9m p2wx q4tr",
  effective_kind: "guardian",
  display_name: "Jamie",
};

function freshInvitationServices() {
  function load() {
    return {
      ...jest.requireActual<typeof import("@/services/invitation-link")>(
        "@/services/invitation-link",
      ),
      ...jest.requireActual<typeof import("@/services/membership-actions")>(
        "@/services/membership-actions",
      ),
      ...jest.requireActual<typeof import("@/lib/supabase/storage")>(
        "@/lib/supabase/storage",
      ),
    };
  }
  let services!: ReturnType<typeof load>;
  jest.isolateModules(() => {
    services = load();
  });
  return services;
}

function membershipClient(rpc: jest.Mock, signedIn = true) {
  const user = signedIn
    ? {
        id: "jamie",
        email: "jamie@example.test",
        email_confirmed_at: "2026-12-10",
      }
    : null;
  return {
    auth: { getUser: async () => ({ data: { user }, error: null }) },
    rpc,
  } as unknown as ReturnType<typeof createClient>;
}

const codeAccepted = {
  data: [{ status: "accepted", family_id: familyId }],
  error: null,
};

beforeEach(() => {
  jest.resetAllMocks();
  const values = new Map<string, string>();
  jest
    .mocked(SecureStore.getItemAsync)
    .mockImplementation(async (key) => values.get(key) ?? null);
  jest
    .mocked(SecureStore.setItemAsync)
    .mockImplementation(async (key, value) => {
      values.set(key, value);
    });
  jest.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
    values.delete(key);
  });
});

afterEach(() => {
  jest.restoreAllMocks();
});

test.each(["same code", "A to B to A"])(
  "accepting A preserves a newer generation of %s",
  async (sequence) => {
    const { membershipAction, pendingInvitation, rememberInvitation, storage } =
      freshInvitationServices();
    const clientReady =
      Promise.withResolvers<ReturnType<typeof createClient>>();
    const rpc = jest.fn().mockResolvedValue(codeAccepted);
    jest
      .mocked(createClient)
      .mockImplementation(
        () => clientReady.promise as unknown as ReturnType<typeof createClient>,
      );
    await rememberInvitation(codeA);

    const accepting = membershipAction({}, acceptCode);
    if (sequence === "A to B to A") await rememberInvitation(codeB);
    await rememberInvitation(
      "pool:///app/invitations#code=join-7k9m-p2wx-q4tr",
    );
    clientReady.resolve(membershipClient(rpc));

    await expect(accepting).resolves.toMatchObject({
      path: `/app/families/${familyId}`,
    });
    expect(rpc).toHaveBeenCalledWith("accept_invitation_code", {
      p_code: codeA,
      p_display_name: "Jamie",
    });
    expect(await pendingInvitation()).toBe(codeA);
    expect(await storage.getItem(pendingKey)).toBe(codeA);
  },
);

test.each(["cold old value", "warm published value"])(
  "a current failed paste clears the %s and sends an empty update",
  async (setup) => {
    const { storage, onInvitation, pendingInvitation, rememberInvitation } =
      freshInvitationServices();
    const setItem = storage.setItem;
    if (setup === "cold old value") await setItem(pendingKey, codeB);
    else await rememberInvitation(codeB);
    const failure = new Error("write failed");
    jest
      .spyOn(storage, "setItem")
      .mockImplementationOnce(async (key, value) => {
        if (setup === "warm published value") await setItem(key, value);
        throw failure;
      });
    const listener = jest.fn();
    const unsubscribe = onInvitation(listener);
    await expect(
      rememberInvitation(codeA, { rollbackOnError: true }),
    ).rejects.toBe(failure);
    expect(listener.mock.calls.slice(-2)).toEqual([
      [codeA, { initial: false }],
      ["", { initial: false }],
    ]);
    expect(await pendingInvitation()).toBe("");
    expect(await storage.getItem(pendingKey)).toBeNull();
    unsubscribe();
  },
);

test("a failed rollback removal keeps its queue slot and the original error", async () => {
  const { storage, onInvitation, pendingInvitation, rememberInvitation } =
    freshInvitationServices();
  const failure = new Error("write failed");
  const removalStarted = Promise.withResolvers<void>();
  const remove = Promise.withResolvers<void>();
  const setItem = jest.spyOn(storage, "setItem").mockRejectedValueOnce(failure);
  const removeItem = jest
    .spyOn(storage, "removeItem")
    .mockImplementationOnce(() => {
      removalStarted.resolve();
      return remove.promise;
    });
  const listener = jest.fn();
  const unsubscribe = onInvitation(listener);
  const failedSave = expect(
    rememberInvitation(codeA, { rollbackOnError: true }),
  ).rejects.toBe(failure);
  await removalStarted.promise;
  const newerSave = rememberInvitation(codeB);
  expect(await pendingInvitation()).toBe(codeB);
  expect(setItem).toHaveBeenCalledTimes(1);
  remove.reject(new Error("removal failed"));
  await failedSave;
  await newerSave;
  expect(listener).toHaveBeenLastCalledWith(codeB, { initial: false });
  expect(await storage.getItem(pendingKey)).toBe(codeB);

  removeItem.mockRejectedValueOnce(new Error("clear failed"));
  await expect(
    rememberInvitation("", { rollbackOnError: true }),
  ).rejects.toThrow("clear failed");
  expect(removeItem).toHaveBeenCalledTimes(2);
  await rememberInvitation(codeA);
  expect(await storage.getItem(pendingKey)).toBe(codeA);
  unsubscribe();
});

test("resubscribing a callback does not revive a cancelled read or suppress sibling hydration", async () => {
  const { onInvitation, storage } = freshInvitationServices();
  const oldRead = Promise.withResolvers<string>();
  const currentRead = Promise.withResolvers<string>();
  jest
    .spyOn(storage, "getItem")
    .mockReturnValueOnce(oldRead.promise)
    .mockReturnValue(currentRead.promise);
  const listener = jest.fn();
  const siblingReady = Promise.withResolvers<void>();
  const sibling = jest.fn(() => siblingReady.resolve());
  onInvitation(listener)();
  onInvitation(listener);
  onInvitation(sibling);
  oldRead.resolve(codeA);
  currentRead.resolve(codeB);
  await siblingReady.promise;
  expect(listener.mock.calls).toEqual([[codeB, { initial: true }]]);
  expect(sibling.mock.calls).toEqual([[codeB, { initial: true }]]);
});

test("a reentrant replacement prevents stale delivery to remaining listeners", async () => {
  const { onInvitation, rememberInvitation } = freshInvitationServices();
  await rememberInvitation("");
  const received = jest.fn();
  let replacement: ReturnType<typeof rememberInvitation> | undefined;
  onInvitation((value) => {
    if (value === codeA) replacement = rememberInvitation(codeB);
  });
  onInvitation(received);
  await rememberInvitation(codeA);
  await replacement;
  expect(received.mock.calls).toEqual([
    ["", { initial: true }],
    [codeB, { initial: false }],
  ]);
});

test.each(["matching", "different", "replaced during read"])(
  "cold acceptance clears only its captured generation (%s)",
  async (scenario) => {
    const {
      captureInvitation,
      forgetInvitation,
      storage,
      onInvitation,
      rememberInvitation,
    } = freshInvitationServices();
    const stored = scenario === "different" ? codeB : codeA;
    await storage.setItem(pendingKey, stored);
    const listener = jest.fn();
    const hydrated = Promise.withResolvers<void>();
    onInvitation((value, delivery) => {
      listener(value, delivery);
      if (delivery.initial) hydrated.resolve();
    });
    await hydrated.promise;
    const staleRead = Promise.withResolvers<string>();
    if (scenario === "replaced during read")
      jest.spyOn(storage, "getItem").mockReturnValueOnce(staleRead.promise);
    const clearing = forgetInvitation(captureInvitation({ code: codeA }));
    if (scenario === "replaced during read") {
      await rememberInvitation(codeA);
      staleRead.resolve(codeA);
    }
    await clearing;
    expect(await storage.getItem(pendingKey)).toBe(
      scenario === "matching" ? null : stored,
    );
    expect(listener.mock.calls).toEqual([
      [stored, { initial: true }],
      ...(scenario === "replaced during read"
        ? [[codeA, { initial: false }]]
        : []),
    ]);
  },
);

test.each([true, false])(
  "token acceptance distinguishes shareable and addressed links (%s addressed)",
  async (addressed) => {
    const { membershipAction, pendingInvitation, rememberInvitation } =
      freshInvitationServices();
    const token = "a".repeat(64);
    const link = `https://pool.invalid/app/invitations#${addressed ? "kind=guardian&" : ""}token=${token}`;
    await rememberInvitation(link);
    const rpc = jest.fn().mockResolvedValue({ data: familyId, error: null });
    jest.mocked(createClient).mockReturnValue(membershipClient(rpc));
    await membershipAction(
      {},
      {
        command: "accept-invitation",
        token,
        effective_kind: "guardian",
        display_name: "Jamie",
      },
    );
    expect(await pendingInvitation()).toBe(addressed ? link : "");
  },
);

test.each([
  { command: "accept-invitation", token: 123 as unknown as string },
  { command: "accept-invitation-code", code: "invalid" },
])("unauthenticated malformed $command still asks the user to sign in", async (input) => {
  const { membershipAction } = freshInvitationServices();
  const rpc = jest.fn();
  jest.mocked(createClient).mockReturnValue(membershipClient(rpc, false));
  await expect(membershipAction({}, input)).resolves.toMatchObject({
    error: membershipError("PT401"),
  });
  expect(rpc).not.toHaveBeenCalled();
});

test.each([
  { data: null, error: { code: "PT410", message: "expired" } },
  { data: null, error: { code: "", message: "network failure" } },
  { data: [{ status: "unavailable" }], error: null },
])(
  "unsuccessful acceptance preserves the pending code (%j)",
  async (response) => {
    const { membershipAction, pendingInvitation, rememberInvitation } =
      freshInvitationServices();
    await rememberInvitation(codeA);
    jest
      .mocked(createClient)
      .mockReturnValue(membershipClient(jest.fn().mockResolvedValue(response)));
    await expect(membershipAction({}, acceptCode)).resolves.toMatchObject({
      error: expect.any(String),
    });
    expect(await pendingInvitation()).toBe(codeA);
  },
);

test("a malformed new invitation cannot fall back to a previously retained capability", async () => {
  const valid = `https://pool.invalid/app/invitations#kind=guardian&token=${"a".repeat(64)}`;
  expect(invitationParts(valid)).toEqual({
    kind: "guardian",
    token: "a".repeat(64),
  });
  await rememberInvitation(valid);
  expect(await pendingInvitation()).toBe(valid);
  await rememberInvitation(
    "https://pool.invalid/app/invitations#kind=guardian&token=invalid",
  );
  expect(await pendingInvitation()).toBe("");
});

test("accepting one invitation leaves a newer native link available", async () => {
  const acceptedToken = "a".repeat(64);
  const nextToken = "b".repeat(64);
  const original = `https://pool.invalid/app/invitations#kind=guardian&token=${acceptedToken}`;
  const next = `pool:///app/invitations#kind=circle&token=${nextToken}`;
  await rememberInvitation(original);
  const accepted = captureInvitation({
    kind: "guardian",
    token: acceptedToken,
  });
  await rememberInvitation(next);
  await forgetInvitation(accepted);
  expect(await pendingInvitation()).toBe(next);
  expect(invitationParts(next)).toEqual({ kind: "circle", token: nextToken });
  await forgetInvitation(
    captureInvitation({ kind: "circle", token: nextToken }),
  );
  expect(await pendingInvitation()).toBe("");
});

test("shareable token links and normalized JOIN codes round-trip without treating personal codes as invites", async () => {
  const token = "c".repeat(64);
  const shareableLink = `https://pool.invalid/app/invitations#token=${token}`;
  expect(invitationParts(shareableLink)).toEqual({ token });
  expect(normalizeInvitationCode("  join 7k9m-p2wx q4tr ")).toBe(
    "JOIN-7K9M-P2WX-Q4TR",
  );
  expect(normalizeInvitationCode("JOIN-7K9M-P2WX")).toBeNull();
  expect(normalizeInvitationCode("JOIN-0K9M-P2WX-Q4TR")).toBeNull();
  expect(invitationParts("join 7k9m p2wx q4tr")).toEqual({
    code: "JOIN-7K9M-P2WX-Q4TR",
  });

  // Personal codes normalize cleanly but are never accepted as invitation join grants.
  expect(normalizePersonalCode(" pool 8n3v k5rt w9hy ")).toBe(
    "POOL-8N3V-K5RT-W9HY",
  );
  expect(looksLikePersonalCode("POOL-8N3V-K5RT-W9HY")).toBe(true);
  expect(invitationParts("POOL-8N3V-K5RT-W9HY")).toBeNull();

  await rememberInvitation("join 7k9m p2wx q4tr");
  expect(await pendingInvitation()).toBe("JOIN-7K9M-P2WX-Q4TR");
  await forgetInvitation(captureInvitation({ code: "JOIN-7K9M-P2WX-Q4TR" }));
  expect(await pendingInvitation()).toBe("");
});
