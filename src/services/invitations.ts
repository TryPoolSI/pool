import * as Clipboard from "expo-clipboard";
import { Share } from "react-native";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { accountAuthorization } from "@/lib/auth/identity";
import { createClient } from "@/lib/supabase/client";
import {
  invitationKind,
  notificationArray,
  notificationRecord,
  notificationText,
  notificationTime,
  notificationUuid,
} from "@/lib/notifications";
import { useSession } from "./session";

export type PendingAccountInvitation = {
  id: string;
  kind: "guardian" | "circle";
  scope_name: string;
  inviter_name: string;
  created_at: string;
  expires_at: string;
};

export function usePersonalCode() {
  const { user, ready, error } = useSession();
  return useQuery({
    queryKey: ["account", user?.id, "personal-code"],
    enabled: Boolean(user && ready && !error),
    queryFn: async () => {
      const { data, error: rpcError } =
        await createClient().rpc("my_personal_code");
      if (rpcError || !data)
        throw new Error("Pool couldn’t load your personal code.");
      return data;
    },
  });
}

function parseInvitation(value: unknown): PendingAccountInvitation {
  const row = notificationRecord(value);
  return {
    id: notificationUuid(row.id),
    kind: invitationKind(row.kind),
    scope_name: notificationText(row.scope_name),
    inviter_name: notificationText(row.inviter_name),
    created_at: notificationTime(row.created_at),
    expires_at: notificationTime(row.expires_at),
  };
}

export function usePendingAccountInvitations(target?: string) {
  const { user, ready, error } = useSession();
  return useInfiniteQuery({
    queryKey: ["account", user?.id, "pending-invitations", target],
    enabled: Boolean(user && ready && !error),
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam, signal }) => {
      const client = createClient();
      const authorization = await accountAuthorization(client, user?.id);
      const { data, error: rpcError } = await client.rpc(
        "pending_account_invitations_page",
        {
          ...(pageParam ? { p_cursor: pageParam } : {}),
          ...(target ? { p_target_id: target } : {}),
        },
      ).setHeader("Authorization", authorization).abortSignal(signal);
      if (rpcError) throw new Error("Pool couldn’t load your invitations.");
      const row = notificationRecord(data);
      return {
        items: notificationArray(row.items, parseInvitation),
        target: row.target === null ? null : parseInvitation(row.target),
        nextCursor: row.next_cursor === null ? null : notificationText(row.next_cursor),
      };
    },
    getNextPageParam: (page) => page.nextCursor,
  });
}

export function useOwnDisplayName() {
  const { user, ready, error } = useSession();
  return useQuery({
    queryKey: ["account", user?.id, "own-name"],
    enabled: Boolean(user && ready && !error),
    queryFn: async ({ signal }) => {
      const { data } = await createClient()
        .from("profiles")
        .select("display_name")
        .eq("id", user!.id)
        .abortSignal(signal)
        .maybeSingle();
      return data?.display_name ?? "";
    },
  });
}

export async function shareMessage({
  title,
  message,
  fallbackText = message,
}: {
  title: string;
  message: string;
  fallbackText?: string;
}): Promise<"shared" | "copied" | "dismissed"> {
  try {
    const result = await Share.share({ title, message });
    if (result.action === Share.dismissedAction) return "dismissed";
    return "shared";
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError")
      return "dismissed";
    try {
      await Clipboard.setStringAsync(fallbackText);
      return "copied";
    } catch {
      return "dismissed";
    }
  }
}
