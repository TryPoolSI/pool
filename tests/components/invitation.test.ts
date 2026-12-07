import {
  invitationParts,
  forgetInvitation,
  rememberInvitation,
  pendingInvitation,
  normalizeInvitationCode,
  normalizePersonalCode,
  looksLikePersonalCode,
} from "@/services/invitation-link";
import * as SecureStore from "expo-secure-store";
beforeEach(() => {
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
  const finishing = forgetInvitation(acceptedToken);
  await rememberInvitation(next);
  await finishing;
  expect(await pendingInvitation()).toBe(next);
  expect(invitationParts(next)).toEqual({ kind: "circle", token: nextToken });
  await forgetInvitation(nextToken);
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
  await forgetInvitation("JOIN-7K9M-P2WX-Q4TR");
  expect(await pendingInvitation()).toBe("");
});
