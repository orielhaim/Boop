import { router, useIsFocused } from "expo-router";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { FlatList, Keyboard, View, useWindowDimensions } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { GlassTray, GlassTrayScreen } from "@/components/glassyui/glass-tray";
import { CategoryIcon } from "@/components/ui/category-icon";
import { Empty, Search } from "@/components/ui/kit";
import { ListRow } from "@/components/ui/list-group";
import { namespaces } from "@/i18n";
import { useFeatureConfiguration } from "@/services/local-context";
import { controlLabels, searchSettings, settingsDirectory } from "./directory";

export function SettingsSearch({
  open,
  close,
}: {
  open: boolean;
  close: () => void;
}) {
  const { t } = useTranslation(namespaces);
  const focused = useIsFocused();
  if (!focused) return null;
  return (
    <GlassTray
      presentation="sheet"
      initialScreen="search"
      open={open}
      onOpenChange={close}
    >
      <GlassTrayScreen name="search" title={t("settings:search")}>
        <Results close={close} />
      </GlassTrayScreen>
    </GlassTray>
  );
}

function Results({ close }: { close: () => void }) {
  const { t } = useTranslation(namespaces);
  const { height } = useWindowDimensions();
  const { enabled } = useFeatureConfiguration();
  const [query, setQuery] = useState("");
  const items = useMemo(
    () =>
      settingsDirectory(enabled).map(({ titleKey, detailKey, ...item }) => ({
        ...item,
        title: t(titleKey),
        detail: t(detailKey),
        controls: controlLabels(item.route).map((key) => t(key)),
      })),
    [enabled, t],
  );
  const matches = searchSettings(items, query);
  type Result = (typeof items)[number];

  function select(item: Result) {
    Keyboard.dismiss();
    close();
    router.push(item.route);
  }

  return (
    <View style={[styles.body, { height: Math.min(550, height * 0.62) }]}>
      <View style={styles.field}>
        <Search
          autoFocus
          autoCapitalize="none"
          onChangeText={setQuery}
          value={query}
          accessibilityLabel={t("settings:search")}
          placeholder={t("settings:search")}
          onSubmitEditing={() => {
            if (matches.length === 1) select(matches[0]);
          }}
        />
      </View>
      <FlatList
        data={matches}
        keyExtractor={(item) => item.route}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        initialNumToRender={8}
        renderItem={({ item }) => (
          <ListRow
            title={item.title}
            detail={item.nested ? item.detail : undefined}
            leading={<CategoryIcon category={item.category} />}
            onPress={() => select(item)}
          />
        )}
        ListEmptyComponent={
          <Empty
            compact
            icon="search"
            title={t("settings:noMatches")}
            detail={t("settings:refineSearch")}
          />
        }
      />
    </View>
  );
}

const styles = StyleSheet.create(({ space }) => ({
  body: { flexShrink: 1, gap: space.sm, paddingTop: space.sm },
  field: { paddingHorizontal: space.lg },
}));
