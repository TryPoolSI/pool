import { Pressable, View } from "react-native";
import * as UI from "@/ui/elements";
import { spacing, styles } from "@/ui/styles";
import { Icon } from "../presentation";

export function PeriodNavigation({
  unit,
  title,
  onPrevious,
  onNext,
  onToday,
}: {
  unit: "week" | "month";
  title: string;
  onPrevious?: () => void;
  onNext?: () => void;
  onToday?: () => void;
}) {
  return (
    <View
      role="navigation"
      accessibilityLabel={unit === "week" ? "Weeks" : "Months"}
      style={[styles.row, { marginBottom: spacing.md }]}
    >
      <UI.Heading2 style={{ flex: 1, minWidth: 0, marginBottom: 0 }}>
        {title}
      </UI.Heading2>
      {onToday && (
        <UI.Button className="quiet" onPress={onToday}>
          Today
        </UI.Button>
      )}
      {([
        [`Previous ${unit}`, "chevron-left", onPrevious],
        [`Next ${unit}`, "chevron-right", onNext],
      ] as const).map(([label, icon, onPress]) => (
        <Pressable
          key={label}
          accessibilityRole="button"
          accessibilityLabel={label}
          accessibilityState={{ disabled: !onPress }}
          disabled={!onPress}
          onPress={onPress}
          style={({ pressed }) => [
            styles.button,
            styles.iconButton,
            { alignSelf: "center" },
            !onPress ? styles.disabled : undefined,
            pressed ? styles.pressed : undefined,
          ]}
        >
          <Icon name={icon} size={20} />
        </Pressable>
      ))}
    </View>
  );
}
