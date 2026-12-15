import { useMutation, useQuery } from "@tanstack/react-query";
import { accountAuthorization } from "@/lib/auth/identity";
import { createClient } from "@/lib/supabase/client";
import {
  parsePushDevice,
  parsePushDevices,
  type PushDevice,
} from "@/lib/push";
import { queryClient } from "./cache";
import { useSession } from "./session";
import {
  getDevicePushState,
  subscribeCurrentDevice,
  unsubscribeCurrentDevice,
} from "./push-device";

export { revokeCurrentDevicePushOnSignOut } from "./push-device";

function usePushAccount() {
  const { user, ready, error } = useSession();
  return {
    key: ["account", user?.id, "push"] as const,
    enabled: Boolean(user && ready && !error),
  };
}

export function usePushDevices() {
  const { key, enabled } = usePushAccount();
  return useQuery({
    queryKey: [...key, "devices"],
    enabled,
    queryFn: async ({ signal }) => {
      const client = createClient();
      const authorization = await accountAuthorization(client, key[1]);
      const { data, error } = await client
        .rpc("push_devices")
        .setHeader("Authorization", authorization)
        .abortSignal(signal);
      if (error) throw new Error("Pool couldn’t load your push devices.");
      return parsePushDevices(data);
    },
  });
}

export function useDevicePushState() {
  const { key, enabled } = usePushAccount();
  return useQuery({
    queryKey: [...key, "device-state"],
    enabled,
    queryFn: () => getDevicePushState(),
  });
}

export function useEnableDevicePush() {
  const { key } = usePushAccount();
  return useMutation<PushDevice, Error, void>({
    mutationFn: async () => {
      const client = createClient();
      const authorization = await accountAuthorization(client, key[1]);
      const subscription = await subscribeCurrentDevice();
      const args =
        subscription.transport === "expo"
          ? {
              p_platform: subscription.platform,
              p_transport: subscription.transport,
              p_device_label: subscription.deviceLabel,
              p_expo_token: subscription.expoToken,
            }
          : {
              p_platform: subscription.platform,
              p_transport: subscription.transport,
              p_device_label: subscription.deviceLabel,
              p_web_endpoint: subscription.webEndpoint,
              p_web_p256dh: subscription.webP256dh,
              p_web_auth: subscription.webAuth,
            };
      const { data, error } = await client
        .rpc("register_push_device", args)
        .setHeader("Authorization", authorization);
      if (error) {
        throw new Error(
          error.message.includes("push_device_limit")
            ? "You’ve reached the 20-device limit. Remove an older device first."
            : "Pool couldn’t turn on push alerts on this device. Try again.",
        );
      }
      return parsePushDevice(data);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: key });
    },
  });
}

export function useDisableDevicePush() {
  const { key } = usePushAccount();
  return useMutation<void, Error, void>({
    mutationFn: async () => {
      const client = createClient();
      const authorization = await accountAuthorization(client, key[1]);
      const token = await unsubscribeCurrentDevice();
      if (!token) return;
      const { error } = await client
        .rpc("revoke_push_device", { p_token: token })
        .setHeader("Authorization", authorization);
      if (error) {
        throw new Error(
          "Pool couldn’t turn off push alerts on this device. Try again.",
        );
      }
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: key });
    },
  });
}

export function useRemovePushDevice() {
  const { key } = usePushAccount();
  return useMutation<void, Error, string>({
    mutationFn: async (deviceId: string) => {
      const client = createClient();
      const authorization = await accountAuthorization(client, key[1]);
      const cached = queryClient.getQueryData<PushDevice[]>([
        ...key,
        "devices",
      ]);
      const removed = cached?.find((device) => device.id === deviceId);
      const { error } = await client
        .rpc("revoke_push_device", { p_device_id: deviceId })
        .setHeader("Authorization", authorization);
      if (error) {
        throw new Error("Pool couldn’t remove that device. Try again.");
      }
      if (removed) {
        try {
          const local = await getDevicePushState();
          if (
            local.status === "enabled" &&
            local.tokenDigest === removed.token_digest
          ) {
            await unsubscribeCurrentDevice();
          }
        } catch {
          // Server revocation already succeeded; reconciliation handles any mismatch.
        }
      }
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: key });
    },
  });
}
