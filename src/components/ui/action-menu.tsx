import type { ReactNode } from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";
import {
  GlassDropdown,
  type DropdownTriggerProps,
} from "@/components/glassyui/glass-dropdown";
import type { IconName } from "@/components/ui/icon";

export type MenuAction = {
  id?: string;
  title: string;
  icon?: IconName;
  state?: "on" | "off";
  attributes?: { disabled?: boolean; destructive?: boolean; hidden?: boolean };
};

export type ActionMenuProps = {
  label: string;
  value?: string;
  style?: StyleProp<ViewStyle>;
  anchorRef?: DropdownTriggerProps["anchorRef"];
  actions: MenuAction[];
  onSelect: (id: string) => void;
  children: ReactNode;
};

/** Existing data-driven actions share the same window, gestures and optics as compound menus. */
export function ActionMenu({
  label,
  value,
  style,
  anchorRef,
  actions,
  onSelect,
  children,
}: ActionMenuProps) {
  const visible = actions.filter((item) => !item.attributes?.hidden);
  return (
    <View style={style}>
      <GlassDropdown disabled={visible.length === 0}>
        <GlassDropdown.Trigger
          anchorRef={anchorRef}
          accessibilityLabel={label}
          accessibilityValue={value}
          style={{ alignSelf: "stretch" }}
        >
          <View>{children}</View>
        </GlassDropdown.Trigger>
        <GlassDropdown.Content alignment={anchorRef ? "end" : "auto"}>
          {visible.map(({ id, title, icon, state, attributes }) => (
            <GlassDropdown.Item
              key={id ?? title}
              icon={icon}
              checked={state === undefined ? undefined : state === "on"}
              disabled={attributes?.disabled}
              destructive={attributes?.destructive}
              onSelect={() => onSelect(id ?? title)}
            >
              {title}
            </GlassDropdown.Item>
          ))}
        </GlassDropdown.Content>
      </GlassDropdown>
    </View>
  );
}
