import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, StyleSheet, View } from "react-native";
import { GlassPlayground } from "react-native-liquid-engine/playground";
import { Icon } from "@/components/ui/icon";
import { Ink } from "@/components/ui/kit";
import { GlassMenu } from "./glass-menu";
import { useGlassTheme, usePreferences } from "./glass-provider";

export function GlassEngineLab() {
  const { t } = useTranslation("settings");
  const { theme, reduceMotion, reduceTransparency } = usePreferences();
  return (
    <GlassPlayground
      dark={theme === "dark"}
      reduceMotion={reduceMotion}
      reduceTransparency={reduceTransparency}
      labels={t("glassEngineLab", { returnObjects: true })}
    />
  );
}

export function GlassMenuLab({ direction }: { direction: "ltr" | "rtl" }) {
  const { t } = useTranslation(["settings", "common"]);
  const [selected, setSelected] = useState("recent");
  const [descending, setDescending] = useState(true);
  const { colors } = useGlassTheme();
  const actions = t("settings:glassMenuLab", { returnObjects: true });
  return (
    <View style={[labStyles.triggers, { direction }]}>
      <GlassMenu>
        <GlassMenu.Trigger
          openOnPress={false}
          morphPreview={
            <View style={[labStyles.capsule, { direction }]}>
              <View style={labStyles.button}>
                <Icon name="refresh" size={19.5} color={colors.foreground} />
              </View>
              <View style={labStyles.button}>
                <Icon name="more" size={19.5} color={colors.foreground} />
              </View>
            </View>
          }
        >
          <View
            style={[
              labStyles.capsule,
              { backgroundColor: colors.controlSurface },
            ]}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={actions.reset}
              onPress={() => setSelected("recent")}
              style={labStyles.button}
            >
              <Icon name="refresh" size={19.5} color={colors.foreground} />
            </Pressable>
            <GlassMenu.TriggerButton
              accessibilityLabel={actions.sort}
              style={labStyles.button}
            >
              <Icon name="more" size={19.5} color={colors.foreground} />
            </GlassMenu.TriggerButton>
          </View>
        </GlassMenu.Trigger>
        <GlassMenu.Content direction={direction} alignment="end">
          <GlassMenu.RadioGroup
            title={actions.sort}
            value={selected}
            onValueChange={setSelected}
          >
            <GlassMenu.RadioItem
              value="recent"
              title={actions.recent}
              keepOpen
            />
            <GlassMenu.RadioItem value="name" title={actions.name} keepOpen />
          </GlassMenu.RadioGroup>
          <GlassMenu.CheckboxItem
            title={actions.descending}
            checked={descending}
            onCheckedChange={setDescending}
            keepOpen
          />
          <GlassMenu.Separator />
          <GlassMenu.Item
            title={actions.options}
            submenu={[
              {
                id: "reset",
                title: actions.reset,
                onSelect: () => {
                  setSelected("recent");
                  setDescending(true);
                },
              },
              { id: "done", title: t("common:done") },
            ]}
          />
        </GlassMenu.Content>
      </GlassMenu>
      <GlassMenu>
        <GlassMenu.Trigger
          accessibilityLabel={actions.scroll}
          style={labStyles.button}
          origin="touch"
          morphPreview={
            <View style={labStyles.button}>
              <Ink kind="label">{actions.scroll}</Ink>
            </View>
          }
        >
          <Ink kind="label">{actions.scroll}</Ink>
        </GlassMenu.Trigger>
        <GlassMenu.Content
          direction={direction}
          items={Array.from({ length: 18 }, (_, index) => ({
            id: String(index + 1),
            title: t("settings:glassMenuExample", { number: index + 1 }),
            subtitle: index % 3 === 0 ? actions.subtitle : undefined,
            disabled: index % 5 === 4,
          }))}
        />
      </GlassMenu>
    </View>
  );
}

const labStyles = StyleSheet.create({
  triggers: { flexDirection: "row", gap: 12, alignItems: "center" },
  capsule: { flexDirection: "row", borderRadius: 22, overflow: "hidden" },
  button: {
    minWidth: 44,
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
  },
});
