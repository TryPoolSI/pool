import {
  createContext,
  useContext,
  useRef,
  type ComponentRef,
  type ReactNode,
  type RefObject,
} from "react";
import {
  AccessibilityInfo,
  Platform,
  View,
  type ScrollViewInstance,
} from "react-native";
import { followAnchor } from "./platform";

type Anchors = {
  scroll: RefObject<ScrollViewInstance | null>;
  rows: Map<string, ComponentRef<typeof View>>;
};

export const ContentAnchors = createContext<Anchors | null>(null);

export function useFocusContentAnchor() {
  const anchors = useContext(ContentAnchors);
  return (id: string) => {
    if (Platform.OS === "web") {
      followAnchor(id);
      return;
    }
    const scroll = anchors?.scroll.current;
    const contents = scroll?.getInnerViewRef();
    const row = anchors?.rows.get(id);
    if (!scroll || !contents || !row) return;
    row.measureLayout(contents, (_x, y) => {
      scroll.scrollTo({ y: Math.max(0, y - 110), animated: true });
      AccessibilityInfo.sendAccessibilityEvent(row, "focus");
    });
  };
}

export function ContentAnchor({
  id,
  label,
  focusOnLoad,
  children,
}: {
  id: string;
  label: string;
  focusOnLoad?: boolean;
  children: ReactNode;
}) {
  const anchors = useContext(ContentAnchors);
  const focus = useFocusContentAnchor();
  const focused = useRef(false);
  return (
    <View
      ref={(view) => {
        if (view) anchors?.rows.set(id, view);
        else anchors?.rows.delete(id);
      }}
      accessible={Platform.OS === "web" ? undefined : true}
      accessibilityRole={Platform.OS === "web" ? undefined : "header"}
      accessibilityLabel={Platform.OS === "web" ? undefined : label}
      collapsable={false}
      style={{ flex: 1 }}
      onLayout={
        focusOnLoad
          ? () => {
              if (focused.current) return;
              focused.current = true;
              focus(id);
            }
          : undefined
      }
    >
      {children}
    </View>
  );
}
