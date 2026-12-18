import {
  DropdownMenu,
  DropdownMenuItem,
  Host,
  RNHostView,
  SelectableDropdownMenuItem,
  Text,
} from "@expo/ui/jetpack-compose";
import { fillMaxSize } from "@expo/ui/jetpack-compose/modifiers";
import { useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Icon } from "@/components/ui/icon";
import type { ActionMenuProps } from "./action-menu";
import { useTheme } from "@/theme";

const popupProperties = { clippingEnabled: true, focusable: true };

const anchor = [fillMaxSize()];

export function ActionMenu({
  label,
  value,
  style,
  actions,
  onSelect,
  children,
}: ActionMenuProps) {
  const { colors, theme } = useTheme();
  // Leave the trigger in the React Native tree so accessibility, touches
  // and layout survive opening and closing the Compose popup.
  const [open, setOpen] = useState<boolean | null>(null);
  return (
    <View style={style}>
      {open !== null && (
        <Host
          style={StyleSheet.absoluteFill}
          colorScheme={theme}
          seedColor={colors.accent}
        >
          <DropdownMenu
            modifiers={anchor}
            expanded={open}
            onDismissRequest={() => setOpen(false)}
            properties={popupProperties}
            color={colors.raised}
            cornerRadius={16}
          >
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
      )}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityValue={value ? { text: value } : undefined}
        accessibilityState={{ expanded: open === true }}
        style={({ pressed }) => pressed && { backgroundColor: colors.pressed }}
        onPress={() => setOpen(true)}
      >
        {children}
      </Pressable>
    </View>
  );
}
