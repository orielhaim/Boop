import type { ComponentProps } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { ActionMenu } from "@/components/ui/action-menu";
import { GlassMenu } from "@/components/glassyui/glass-menu";
import { Icon, Ink, tapFeedback } from "@/components/ui/kit";
import { useTheme } from "@/theme";
import { ListRow } from "@/components/ui/list-group";

export function SettingsMenuRow<Value extends string | number>({
  title,
  detail,
  icon,
  value,
  options,
  disabled = false,
  onChange,
  onTitlePress,
  menuLabel = title,
  glass = false,
}: {
  title: string;
  detail?: string;
  icon?: ComponentProps<typeof Icon>["name"];
  value: Value;
  options: readonly { value: Value; label: string }[];
  disabled?: boolean;
  onChange: (value: Value) => void;
  onTitlePress?: () => void;
  menuLabel?: string;
  glass?: boolean;
}) {
  const { colors } = useTheme();
  const label = options.find((option) => option.value === value)?.label;
  const choose = (id: string) => {
    const option = options.find((option) => String(option.value) === id);
    if (!option || option.value === value) return;
    tapFeedback();
    onChange(option.value);
  };
  const trigger = (
    <View style={styles.trigger}>
      <Ink kind="caption" muted style={styles.label}>
        {label}
      </Ink>
      <Icon name="expand" size={15} color={colors.muted} />
    </View>
  );
  return (
    <ListRow
      title={title}
      detail={detail}
      icon={icon}
      onTitlePress={onTitlePress}
      trailing={
        disabled ? (
          <Ink kind="caption" muted>
            {label}
          </Ink>
        ) : glass ? (
          <View style={styles.menu}>
            <GlassMenu onSelect={({ id }) => choose(id)}>
              <GlassMenu.Trigger
                glass={false}
                morphPreview={trigger}
                accessibilityLabel={
                  label ? `${menuLabel}, ${label}` : menuLabel
                }
              >
                {trigger}
              </GlassMenu.Trigger>
              <GlassMenu.Content
                alignment="end"
                items={options.map((option) => ({
                  id: String(option.value),
                  title: option.label,
                  checked: option.value === value,
                  role: "radio",
                }))}
              />
            </GlassMenu>
          </View>
        ) : (
          <ActionMenu
            style={styles.menu}
            label={menuLabel}
            value={label}
            actions={options.map((option) => ({
              id: String(option.value),
              title: option.label,
              state: option.value === value ? "on" : "off",
            }))}
            onSelect={choose}
          >
            {trigger}
          </ActionMenu>
        )
      }
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  menu: { maxWidth: "48%", flexShrink: 1 },
  trigger: {
    minHeight: 44,
    minWidth: 44,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.space.xs,
  },
  label: { ...theme.type.control, flexShrink: 1 },
}));
