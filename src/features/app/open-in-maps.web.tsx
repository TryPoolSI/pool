import { Platform, View } from "react-native";
import { buildExternalMapsUrl } from "@/lib/external-maps";
import { Icon } from "@/ui/icon";
import { colors, controlHeight, radius, spacing } from "@/ui/styles";

export type OpenInMapsActionProps = {
  pickup?: string | null;
  destination?: string | null;
};

export function OpenInMapsAction({
  pickup,
  destination,
}: OpenInMapsActionProps) {
  const url = buildExternalMapsUrl({ pickup, destination }, Platform.OS);
  if (!url) return null;

  return (
    <View style={{ marginTop: spacing.xs }}>
      <a
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        style={{
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          gap: spacing.sm,
          minHeight: controlHeight,
          padding: `${spacing.md}px ${spacing.xl}px`,
          borderRadius: radius.md,
          border: `1px solid ${colors.line}`,
          backgroundColor: colors.surface,
          color: colors.ink,
          fontSize: 15,
          fontWeight: 600,
          lineHeight: "20px",
          textDecoration: "none",
          alignSelf: "flex-start",
          maxWidth: "100%",
          boxSizing: "border-box",
        }}
      >
        <Icon name="pin" size={16} color={colors.ink} />
        <span>Open in Maps</span>
      </a>
    </View>
  );
}
