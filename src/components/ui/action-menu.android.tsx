import {
  DropdownMenu,
  DropdownMenuItem,
  Host,
  RNHostView,
  SelectableDropdownMenuItem,
  Text,
} from "@expo/ui/jetpack-compose";
import { useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { Icon } from "@/components/ui/icon";
import type { ActionMenuProps } from "./action-menu";
import { useTheme } from "@/theme";

const popupProperties = { clippingEnabled: true, focusable: true };

function MenuTrigger({
  label,
  value,
  children,
  open = false,
  onPress,
}: Pick<ActionMenuProps, "label" | "value" | "children"> & {
  open?: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityValue={{ text: value }}
      accessibilityState={{ expanded: open }}
      onPress={onPress}
    >
      {children}
    </Pressable>
  );
}

export function ActionMenu(props: ActionMenuProps) {
  const [mounted, setMounted] = useState(false);
  if (!props.mountOnOpen || mounted)
    return <MountedActionMenu {...props} initiallyOpen={mounted} />;
  return (
    <View style={props.style}>
      <MenuTrigger
        label={props.label}
        value={props.value}
        onPress={() => setMounted(true)}
      >
        {props.children}
      </MenuTrigger>
    </View>
  );
}

function MountedActionMenu({
  label,
  value,
  style,
  actions,
  onSelect,
  children,
  initiallyOpen,
}: ActionMenuProps & { initiallyOpen: boolean }) {
  const { colors, theme } = useTheme();
  const [open, setOpen] = useState(false);
  const pendingOpen = useRef(initiallyOpen);

  return (
    <View style={style}>
      <Host
        matchContents
        colorScheme={theme}
        seedColor={colors.accent}
        onLayoutContent={
          initiallyOpen
            ? ({ nativeEvent: { width, height } }) => {
                if (!pendingOpen.current || width <= 0 || height <= 0) return;
                pendingOpen.current = false;
                setOpen(true);
              }
            : undefined
        }
      >
        <DropdownMenu
          expanded={open}
          onDismissRequest={() => setOpen(false)}
          properties={popupProperties}
          color={colors.raised}
          cornerRadius={16}
        >
          <DropdownMenu.Trigger>
            <RNHostView matchContents>
              <MenuTrigger
                label={label}
                value={value}
                open={open}
                onPress={() => {
                  if (!pendingOpen.current) setOpen(true);
                }}
              >
                {children}
              </MenuTrigger>
            </RNHostView>
          </DropdownMenu.Trigger>
          <DropdownMenu.Items>
            {actions.map(({ id, title, state, attributes, icon }, index) => {
              const select = () => {
                setOpen(false);
                onSelect(id ?? title);
              };
              if (state !== undefined) {
                return (
                  <SelectableDropdownMenuItem
                    key={id ?? title}
                    selected={state === "on"}
                    enabled={!attributes?.disabled}
                    shapes={{ index, count: actions.length }}
                    colors={{
                      textColor: colors.text,
                      containerColor: colors.raised,
                      selectedTextColor: colors.text,
                      selectedContainerColor: colors.selected,
                    }}
                    onClick={select}
                  >
                    {icon && (
                      <SelectableDropdownMenuItem.LeadingIcon>
                        <RNHostView matchContents>
                          <Icon name={icon} size={20} color={colors.text} />
                        </RNHostView>
                      </SelectableDropdownMenuItem.LeadingIcon>
                    )}
                    <SelectableDropdownMenuItem.Text>
                      <Text>{title}</Text>
                    </SelectableDropdownMenuItem.Text>
                    {icon ? (
                      state === "on" && (
                        <SelectableDropdownMenuItem.TrailingContent>
                          <Text>{"✓"}</Text>
                        </SelectableDropdownMenuItem.TrailingContent>
                      )
                    ) : (
                      <SelectableDropdownMenuItem.SelectedLeadingIcon>
                        <Text>{"✓"}</Text>
                      </SelectableDropdownMenuItem.SelectedLeadingIcon>
                    )}
                  </SelectableDropdownMenuItem>
                );
              }
              return (
                <DropdownMenuItem
                  key={id ?? title}
                  enabled={!attributes?.disabled}
                  onClick={select}
                  elementColors={
                    attributes?.destructive
                      ? { textColor: colors.danger }
                      : undefined
                  }
                >
                  {icon && (
                    <DropdownMenuItem.LeadingIcon>
                      <RNHostView matchContents>
                        <Icon
                          name={icon}
                          size={20}
                          color={
                            attributes?.destructive
                              ? colors.danger
                              : colors.text
                          }
                        />
                      </RNHostView>
                    </DropdownMenuItem.LeadingIcon>
                  )}
                  <DropdownMenuItem.Text>
                    <Text>{title}</Text>
                  </DropdownMenuItem.Text>
                </DropdownMenuItem>
              );
            })}
          </DropdownMenu.Items>
        </DropdownMenu>
      </Host>
    </View>
  );
}
