import { useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { accountAuthorization } from "@/lib/auth/identity";
import { createClient } from "@/lib/supabase/client";
import {
  parseAction,
  parsePage,
  parsePreferences,
  parseSummary,
  parseUpdate,
  type NotificationPage,
  type NotificationSettings,
  type PreRideReminderSettings,
  type ActionCard,
  type UpdateCard,
} from "@/lib/notifications";
import { queryClient } from "./cache";
import { useSession } from "./session";

function useNotificationAccount() {
  const { user, ready, error } = useSession();
  return {
    key: ["account", user?.id, "notifications"] as const,
    enabled: Boolean(user && ready && !error),
  };
}

export function useNotificationSummary() {
  const { key, enabled } = useNotificationAccount();
  const summary = useQuery({
    queryKey: [...key, "summary"],
    enabled,
    retryOnMount: false,
    queryFn: async ({ signal }) => {
      const client = createClient();
      const authorization = await accountAuthorization(client, key[1]);
      const { data, error } = await client
        .rpc("notification_summary")
        .setHeader("Authorization", authorization)
        .abortSignal(signal);
      if (error) throw new Error("Pool couldn’t refresh notifications.");
      return parseSummary(data);
    },
  });
  return summary.isError ? undefined : summary.data;
}

type InboxPage = NotificationPage<ActionCard | UpdateCard>;

export function useNotificationSection(section: "actions" | "updates") {
  const { key, enabled } = useNotificationAccount();
  const queryKey = [...key, section] as const;
  const requestedMore = useRef(false);
  const [isFetchingNextPage, setIsFetchingNextPage] = useState(false);
  const query = useQuery({
    queryKey,
    enabled,
    queryFn: async ({ signal, client }) => {
      const backend = createClient();
      const authorization = await accountAuthorization(backend, key[1]);
      const readPage = async (cursor?: string | null) => {
        const { data, error } = await backend
          .rpc("notifications", {
            p_section: section,
            ...(cursor ? { p_cursor: cursor } : {}),
          })
          .setHeader("Authorization", authorization)
          .abortSignal(signal);
        if (error) throw new Error("Pool couldn’t load these notifications.");
        return parsePage<ActionCard | UpdateCard>(
          data,
          section === "actions" ? parseAction : parseUpdate,
        );
      };
      const previous = client.getQueryData<InboxPage[]>(queryKey) ?? [];
      const more = requestedMore.current;
      requestedMore.current = false;
      const cursor = previous.at(-1)?.next_cursor;
      if (more && cursor) {
        const next = await readPage(cursor);
        return next.restarted ? [next] : [...previous, next];
      }
      const first = await readPage();
      const refreshed = [first];
      if (first.digest !== previous[0]?.digest) return refreshed;
      for (let index = 1; index < previous.length; index++) {
        const nextCursor = refreshed.at(-1)?.next_cursor;
        if (!nextCursor) break;
        const next = await readPage(nextCursor);
        if (next.restarted) return [next];
        refreshed.push(next);
      }
      return refreshed;
    },
  });
  return {
    ...query,
    pages: query.data,
    isFetchingNextPage,
    fetchNextPage: async () => {
      if (query.isFetching || requestedMore.current) return;
      requestedMore.current = true;
      setIsFetchingNextPage(true);
      try {
        await query.refetch({ cancelRefetch: false });
      } finally {
        requestedMore.current = false;
        setIsFetchingNextPage(false);
      }
    },
  };
}

export function useNotificationPreferences() {
  const { key, enabled } = useNotificationAccount();
  return useQuery({
    queryKey: [...key, "preferences"],
    enabled,
    queryFn: async ({ signal }) => {
      const client = createClient();
      const authorization = await accountAuthorization(client, key[1]);
      const { data, error } = await client
        .rpc("notification_preferences")
        .setHeader("Authorization", authorization)
        .abortSignal(signal);
      if (error)
        throw new Error("Pool couldn’t load your notification settings.");
      return parsePreferences(data);
    },
  });
}

export function useSaveNotificationPreferences() {
  const { key } = useNotificationAccount();
  return useMutation({
    mutationFn: async ({
      settings,
      reminders,
      version,
    }: {
      settings: NotificationSettings;
      reminders?: PreRideReminderSettings;
      version: number;
    }) => {
      const client = createClient();
      const authorization = await accountAuthorization(client, key[1]);
      const { data, error } = await client
        .rpc("save_notification_preferences", {
          p_settings: settings,
          p_version: version,
          ...(reminders ? { p_reminders: reminders } : {}),
        })
        .setHeader("Authorization", authorization);
      if (error)
        throw new Error(
          "Pool couldn’t save your settings. Your choices are still here.",
        );
      return parsePreferences(data);
    },
    onSuccess: async (data) => {
      const preferences = { queryKey: [...key, "preferences"], exact: true };
      await queryClient.cancelQueries(preferences);
      queryClient.setQueriesData(preferences, data);
      if (!data.conflict) void queryClient.invalidateQueries({ queryKey: key });
    },
  });
}

export type ReadNotifications = { p_keys: string[] } | { p_snapshot: string };

export function useReadNotifications() {
  const { key } = useNotificationAccount();
  return useMutation({
    mutationFn: async (input: ReadNotifications) => {
      const client = createClient();
      const authorization = await accountAuthorization(client, key[1]);
      const { error } = await client
        .rpc("mark_notifications_read", input)
        .setHeader("Authorization", authorization);
      if (error?.code === "PT409")
        throw new Error(
          "Your updates have changed. Refresh them and try again.",
        );
      if (error)
        throw new Error("Pool couldn’t mark the update as read. Try again.");
    },
    onSettled: (_data, error) => {
      if (!error) void queryClient.invalidateQueries({ queryKey: key });
    },
  });
}
