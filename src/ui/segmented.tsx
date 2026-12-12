import type { KeyboardEvent } from "react";
import { Platform, Pressable, Text, View, type ViewProps } from "react-native";
import { tap } from "./haptics";
import { colors, compactHeight, radius, styles } from "./styles";

// Use for two to four short, mutually exclusive options. Five or more, or any
// option longer than two words, belongs in a Select.
export function Segmented({
  label,
  options,
  value,
  onChange,
  disabled = false,
  stacked = false,
  announceGroup = false,
  testID,
}: {
  label: string;
  options: { value: string; label: string }[];
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  stacked?: boolean;
  announceGroup?: boolean;
  testID?: string;
}) {
  function select(next: string) {
    if (next === value) return;
    tap();
    onChange(next);
  }

  function chooseWithKeyboard(event: KeyboardEvent<HTMLElement>) {
    if (disabled) return;
    const radios = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]'));
    const current = radios.indexOf(event.target as HTMLElement);
    if (current < 0) return;
    let next = current;
    switch (event.key) {
      case "ArrowLeft":
      case "ArrowUp":
        next = (current + radios.length - 1) % radios.length;
        break;
      case "ArrowRight":
      case "ArrowDown":
        next = (current + 1) % radios.length;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = radios.length - 1;
        break;
      case " ":
      case "Enter":
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    radios[next]?.focus();
    select(options[next].value);
  }

  const selectedIndex = options.findIndex((option) => option.value === value);
  const tabStopIndex = disabled ? -1 : Math.max(0, selectedIndex);
  const keyboard: Pick<ViewProps, "onKeyDownCapture"> | undefined =
    Platform.OS === "web"
      ? {
          // React Native Web supplies a DOM keyboard event to View.
          onKeyDownCapture: (event) => chooseWithKeyboard(event as unknown as KeyboardEvent<HTMLElement>),
        }
      : undefined;
  return (
    <View
      {...keyboard}
      testID={testID}
      role="radiogroup"
      accessibilityLabel={label}
      style={[
        {
          flexDirection: stacked ? "column" : "row",
          backgroundColor: colors.tint,
          borderRadius: radius.md,
          padding: 3,
          gap: 3,
        },
        disabled ? styles.disabled : undefined,
      ]}
    >
      {options.map((option, index) => {
        const selected = index === selectedIndex;
        return (
          <Pressable
            key={option.value}
            role="radio"
            accessibilityLabel={announceGroup && Platform.OS !== "web" ? `${label}, ${option.label}` : option.label}
            aria-checked={selected}
            accessibilityState={{ checked: selected, disabled }}
            disabled={disabled}
            tabIndex={Platform.OS === "web" ? (index === tabStopIndex ? 0 : -1) : undefined}
            onPress={() => select(option.value)}
            style={{
              flex: stacked ? undefined : 1,
              minHeight: compactHeight,
              alignItems: "center",
              justifyContent: "center",
              paddingHorizontal: 6,
              borderRadius: radius.md - 3,
              backgroundColor: selected ? colors.surface : "transparent",
              boxShadow: selected ? "0 1px 3px rgba(20,41,74,0.14)" : undefined,
            }}
          >
            <Text
              numberOfLines={stacked ? undefined : 1}
              style={[
                styles.text,
                {
                  fontSize: 15,
                  lineHeight: 20,
                  fontWeight: selected ? "700" : "500",
                  color: selected ? colors.ink : colors.muted,
                },
              ]}
            >
              {option.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}
