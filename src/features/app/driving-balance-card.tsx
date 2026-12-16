import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useQuery } from "@tanstack/react-query";
import * as UI from "@/ui/elements";
import { Icon } from "@/ui/icon";
import { Segmented } from "@/ui/segmented";
import { colors, controlHeight, spacing, styles } from "@/ui/styles";
import {
  formatDriveCount,
  formatUncoveredCount,
  validBalanceWindow,
  type BalanceWindowDays,
} from "@/lib/driving-balance";
import { loadCircleDrivingBalance } from "@/services/driving-balance";
import { useSession } from "@/services/session";

export function DrivingBalanceCard({
  circleId,
  initialOpen = false,
}: {
  circleId: string;
  initialOpen?: boolean;
}) {
  const { user, ready } = useSession();
  const [expanded, setExpanded] = useState(initialOpen);
  const [days, setDays] = useState<BalanceWindowDays>(30);

  const balance = useQuery({
    queryKey: [
      "account",
      user?.id ?? "public",
      "circle-driving-balance",
      circleId,
      days,
    ],
    queryFn: () => loadCircleDrivingBalance(circleId, days),
    enabled: ready && expanded,
    retry: false,
  });

  const rows = balance.data ?? [];
  const uncovered = rows[0]?.upcoming_uncovered_rides ?? 0;
  const title = `Recent driving (last ${days} days)`;

  return (
    <UI.Section className="panel" aria-label={title}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={title}
        aria-expanded={expanded}
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((open) => !open)}
        style={{
          minHeight: controlHeight,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: spacing.md,
        }}
      >
        <Text
          style={[
            styles.text,
            { fontSize: 16, fontWeight: "600", color: colors.ink },
          ]}
        >
          {title}
        </Text>
        <Icon
          name={expanded ? "chevron-up" : "chevron-down"}
          size={18}
          color={colors.muted}
        />
      </Pressable>

      {expanded && (
        <View
          style={{
            marginTop: spacing.md,
            paddingTop: spacing.md,
            borderTopWidth: 1,
            borderTopColor: colors.line,
            gap: spacing.md,
          }}
        >
          <View style={{ maxWidth: 220 }}>
            <Segmented
              label="Driving history window"
              options={[
                { value: "30", label: "30 days" },
                { value: "90", label: "90 days" },
              ]}
              value={String(days)}
              onChange={(value) => setDays(validBalanceWindow(Number(value)))}
            />
          </View>

          {balance.isLoading && !balance.data ? (
            <UI.Loading />
          ) : balance.error ? (
            <UI.Box style={{ gap: spacing.sm }}>
              <UI.Paragraph role="alert" style={{ marginVertical: 0 }}>
                {balance.error instanceof Error
                  ? balance.error.message
                  : "Pool couldn’t load recent driving for this circle."}
              </UI.Paragraph>
              <UI.Button onPress={() => void balance.refetch()}>
                Try again
              </UI.Button>
            </UI.Box>
          ) : (
            <>
              <UI.Paragraph style={{ marginVertical: 0 }}>
                {formatUncoveredCount(uncovered)}
              </UI.Paragraph>

              {rows.length > 0 && (
                <UI.Box
                  role="list"
                  aria-label="Completed drives by family"
                  style={{ borderTopWidth: 1, borderTopColor: colors.line }}
                >
                  {rows.map((row) => (
                    <UI.Box
                      key={row.family_id}
                      role="listitem"
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: spacing.md,
                        paddingVertical: spacing.sm,
                        borderBottomWidth: 1,
                        borderBottomColor: colors.line,
                      }}
                    >
                      <UI.Inline style={{ flex: 1 }}>{row.family_name}</UI.Inline>
                      <UI.Small style={{ color: colors.muted }}>
                        {formatDriveCount(row.completed_drives)}
                      </UI.Small>
                    </UI.Box>
                  ))}
                </UI.Box>
              )}

              <UI.Small style={{ color: colors.muted }}>
                Completed rides where every child’s drop-off was confirmed.
              </UI.Small>
            </>
          )}
        </View>
      )}
    </UI.Section>
  );
}
