import { useRef, type ComponentProps, type ComponentRef } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { ActionMenu } from "@/components/ui/action-menu";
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
  menuLabel = title,
}: {
  title: string;
  detail?: string;
  icon?: ComponentProps<typeof Icon>["name"];
  value: Value;
  options: readonly { value: Value; label: string }[];
  disabled?: boolean;
  onChange: (value: Value) => void;
  menuLabel?: string;
}) {
  const { colors } = useTheme();
  const accessory = useRef<ComponentRef<typeof View>>(null);
  const label = options.find((option) => option.value === value)?.label;
  const row = (
    <ListRow
      title={title}
      detail={detail}
      detailLines={0}
      icon={icon}
      disabled={disabled}
      trailing={
        <View ref={accessory} collapsable={false} style={styles.trigger}>
          <Ink kind="control" style={styles.label}>
            {label}
          </Ink>
          {!disabled && <Icon name="expand" size={15} color={colors.accent} />}
        </View>
      }
    />
  );
  if (disabled) return row;
  return (
    <ActionMenu
      anchorRef={accessory}
      label={detail ? `${menuLabel}, ${detail}` : menuLabel}
      value={label}
      actions={options.map((option) => ({
        id: String(option.value),
        title: option.label,
        state: option.value === value ? "on" : "off",
      }))}
      onSelect={(id) => {
        const option = options.find((option) => String(option.value) === id);
        if (!option || option.value === value) return;
        tapFeedback();
        onChange(option.value);
      }}
    >
      {row}
    </ActionMenu>
  );
}

const styles = StyleSheet.create((theme) => ({
  trigger: {
    maxWidth: "48%",
    flexShrink: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.space.xs,
  },
  label: { color: theme.colors.accent, flexShrink: 1 },
}));
