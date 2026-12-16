import { useState } from "react";
import * as Linking from "expo-linking";
import { Platform, Pressable, Text, View } from "react-native";
import { buildExternalMapsUrl } from "@/lib/external-maps";
import * as UI from "@/ui/elements";
import { Icon } from "@/ui/icon";
import { colors, spacing, styles } from "@/ui/styles";

export type OpenInMapsActionProps = {
  pickup?: string | null;
  destination?: string | null;
};

export function OpenInMapsAction({
  pickup,
  destination,
}: OpenInMapsActionProps) {
  const [failed, setFailed] = useState(false);
  const url = buildExternalMapsUrl({ pickup, destination }, Platform.OS);
  if (!url) return null;

  return (
    <View style={{ gap: spacing.xs, marginTop: spacing.xs }}>
      <Pressable
        accessibilityRole="link"
        accessibilityLabel="Open in Maps"
        onPress={() => {
          setFailed(false);
          void Linking.openURL(url).catch(() => setFailed(true));
        }}
        style={({ pressed }) => [styles.button, pressed ? styles.pressed : undefined]}
      >
        <Icon name="pin" size={16} color={colors.ink} />
        <Text style={[styles.text, styles.buttonText]}>Open in Maps</Text>
      </Pressable>
      {failed && (
        <UI.Small role="alert">Couldn’t open Maps on this device.</UI.Small>
      )}
    </View>
  );
}
