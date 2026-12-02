import { router } from "expo-router";
import { useMemo } from "react";
import { Linking } from "react-native";
import { useTranslation } from "react-i18next";
import { useDialog } from "@/components/ui/dialog";
import { type SocialFeedSource, type SocialTarget } from "@/core/social/native";

const pathname = "/social-browse/[view]" as const;

export function useSocialNavigation() {
  const { t } = useTranslation("social");
  const dialog = useDialog();

  return useMemo(() => {
    function openFeed(source: SocialFeedSource, title: string) {
      router.push({
        pathname,
        params: { view: "feed", source: JSON.stringify(source), title },
      });
    }
    function onTarget(target: SocialTarget, reply?: string) {
      router.push({
        pathname,
        params: { view: "thread", target: JSON.stringify(target), reply },
      });
    }
    function compose(mode?: "reply" | "quote", target?: SocialTarget) {
      router.push({
        pathname: "/social-compose",
        params: mode && target ? { mode, target: JSON.stringify(target) } : {},
      });
    }
    return {
      openFeed,
      onTarget,
      compose,
      publications: () => router.push("/social-compose/publications"),
      onProfile: (key: string) =>
        router.push({
          pathname: "/person/[key]",
          params: { key, profileOrigin: "social" },
        }),
      connections: (
        key: string,
        direction: "following" | "followers" | "shared",
      ) =>
        router.push({
          pathname,
          params: { view: "connections", key, direction },
        }),
      onHashtag: (hashtag: string) =>
        openFeed({ kind: "hashtag", hashtag }, "#" + hashtag),
      search: () => router.push({ pathname, params: { view: "search" } }),
      notifications: () =>
        router.push({ pathname, params: { view: "notifications" } }),
      library: () => router.push({ pathname, params: { view: "library" } }),
      openLink: (value: string) => {
        try {
          const url = new URL(value);
          if (
            !["https:", "http:"].includes(url.protocol) ||
            !url.host ||
            url.username ||
            url.password
          )
            return;
          void dialog.show({
            title: t("openLink"),
            message: url.host,
            actions: [
              { label: t("cancel"), tone: "cancel" },
              {
                label: t("openLink"),
                onSelect: () => {
                  void Linking.openURL(url.href).catch(() => {});
                },
              },
            ],
          });
        } catch {
          // Skip invalid URLs without giving them to the OS.
        }
      },
    };
  }, [dialog, t]);
}
