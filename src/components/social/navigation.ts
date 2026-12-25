import { router } from "expo-router";
import { useMemo } from "react";
import { Linking } from "react-native";
import { useTranslation } from "react-i18next";
import { socialWebURL } from "@/core/social/post-preview";
import { useOpenReply } from "./reply";
import { useDialog } from "@/components/ui/dialog";
import { useLocal } from "@/services/local-context";
import {
  type SocialFeedSource,
  type SocialTarget,
  type SocialProfile,
} from "@/core/social/native";

const pathname = "/social-browse/[view]" as const;

export function useSocialNavigation() {
  const { t } = useTranslation("social");
  const dialog = useDialog();
  const reply = useOpenReply();
  const { profiles, social } = useLocal();

  return useMemo(() => {
    function openFeed(source: SocialFeedSource, title: string) {
      router.push({
        pathname,
        params: { view: "feed", source: JSON.stringify(source), title },
      });
    }
    function onTarget(target: SocialTarget) {
      router.push({
        pathname,
        params: { view: "thread", target: JSON.stringify(target) },
      });
    }
    function quote(target: SocialTarget) {
      router.push({
        pathname: "/social-compose",
        params: { mode: "quote", target: JSON.stringify(target) },
      });
    }
    return {
      openFeed,
      onTarget,
      reply,
      quote,
      publications: () => router.push("/social-compose/publications"),
      onProfile(key: string, author?: SocialProfile) {
        // Reuse verified, already-visible text while the shared person screen
        // refreshes its full profile. Never replace a contact's local override.
        if (
          author?.public_key === key &&
          author.metadata_event_id &&
          social.getState().session
        ) {
          profiles.presentVerified([
            {
              key,
              name: author.name ?? undefined,
              displayName: author.display_name ?? undefined,
              about: author.about ?? undefined,
            },
          ]);
        }
        router.push({
          pathname: "/person/[key]",
          params: { key, profileOrigin: "social" },
        });
      },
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
      openLink: (value: string, reviewed = false) => {
        const url = socialWebURL(value);
        if (!url) return;
        const open = () => void Linking.openURL(url.href).catch(() => {});
        if (reviewed) return open();
        void dialog.show({
          title: t("openLink"),
          message: url.host,
          actions: [
            { label: t("cancel"), tone: "cancel" },
            {
              label: t("openLink"),
              onSelect: open,
            },
          ],
        });
      },
    };
  }, [dialog, profiles, social, reply, t]);
}
