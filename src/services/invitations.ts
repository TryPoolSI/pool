import * as Clipboard from "expo-clipboard";
import { Share } from "react-native";
import { useQuery } from "@tanstack/react-query";
import { createClient } from "@/lib/supabase/client";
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

export function usePendingAccountInvitations() {
  const { user, ready, error } = useSession();
  return useQuery({
    queryKey: ["account", user?.id, "pending-invitations"],
    enabled: Boolean(user && ready && !error),
    queryFn: async (): Promise<PendingAccountInvitation[]> => {
      const { data, error: rpcError } = await createClient().rpc(
        "my_pending_invitations",
      );
      if (rpcError) throw new Error("Pool couldn’t load your invitations.");
      return (data ?? []).map((row) => ({
        ...row,
        kind: row.kind as "guardian" | "circle",
      }));
    },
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
