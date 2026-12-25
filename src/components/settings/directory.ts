import type { Href } from "expo-router";
import { catalog } from "@/plugins/catalog";
import type { SettingsCategory } from "@/components/ui/category-icon";

export const categoryRows = [
  {
    category: "features",
    titleKey: "settings:featuresAndLayout",
    detailKey: "settings:categoryFeaturesHelp",
    route: "/settings/features",
  },
  {
    category: "social",
    titleKey: "social:title",
    detailKey: "social:settings.description",
    route: "/settings/social",
  },
  {
    category: "appearance",
    titleKey: "settings:appearance",
    detailKey: "settings:categoryAppearanceHelp",
    route: "/settings/appearance",
  },
  {
    category: "calls",
    titleKey: "settings:calls",
    detailKey: "settings:categoryCallsHelp",
    route: "/settings/calls",
  },
  {
    category: "audio",
    titleKey: "audio:settings",
    detailKey: "settings:categoryAudioHelp",
    route: "/settings/playback",
  },
  {
    category: "storage",
    titleKey: "storage:title",
    detailKey: "settings:categoryStorageHelp",
    route: "/settings/storage",
  },
  {
    category: "language",
    titleKey: "settings:language",
    detailKey: "settings:categoryLanguageHelp",
    route: "/settings/language",
  },
  {
    category: "identity",
    titleKey: "settings:identity",
    detailKey: "settings:categoryIdentityHelp",
    route: "/settings/identity",
  },
  {
    category: "devices",
    titleKey: "devices:title",
    detailKey: "devices:category",
    route: "/settings/devices",
  },
  {
    category: "privacy",
    titleKey: "settings:privacy",
    detailKey: "settings:categoryPrivacyHelp",
    route: "/settings/privacy",
  },
  {
    category: "connections",
    titleKey: "settings:connections",
    detailKey: "settings:categoryConnectionsHelp",
    route: "/settings/connections",
  },
  {
    category: "plugins",
    titleKey: "settings:plugins",
    detailKey: "settings:categoryPluginsHelp",
    route: "/settings/plugins",
  },
  {
    category: "about",
    titleKey: "settings:about",
    detailKey: "settings:categoryAboutHelp",
    route: "/settings/about",
  },
] as const satisfies readonly {
  category: SettingsCategory;
  titleKey: string;
  detailKey: string;
  route: Href;
}[];

// Only link to destinations whose feature gate can be entered from Settings.
const details = [
  ["identity", "settings:editProfile", "/settings/edit-profile"],
  ["identity", "messages:marmot.backups", "/settings/identity/backup", "chats"],
  ["privacy", "security:permissions", "/settings/privacy/permissions"],
  ["privacy", "security:blockedUsers", "/settings/privacy/blocked"],
  [
    "connections",
    "settings:mediaStorage",
    "/settings/connections/media-storage",
  ],
  [
    "connections",
    "connections:publishedRelays",
    "/settings/connections/relays/published",
  ],
  [
    "connections",
    "connections:addRelayTitle",
    "/settings/connections/relays/add",
  ],
  ["language", "translation:title", "/settings/language/translation", "chats"],
  [
    "language",
    "translation:manageModels",
    "/settings/language/translation/models",
    "chats",
  ],
  [
    "language",
    "translation:excluded",
    "/settings/language/translation/excluded",
    "chats",
  ],
  [
    "language",
    "translation:target",
    "/settings/language/translation/target",
    "chats",
  ],
  [
    "language",
    "speech:title",
    "/settings/language/voice-transcription",
    "chats",
  ],
  [
    "language",
    "speech:models",
    "/settings/language/voice-transcription/models",
    "chats",
  ],
  ["social", "social:settings.engagement", "/settings/social/engagement"],
  ["social", "social:settings.contentTypes", "/settings/social/content-types"],
  [
    "social",
    "social:moderationLists.mutedAccounts",
    "/settings/social/muted-accounts",
  ],
  [
    "social",
    "social:moderationLists.mutedWords",
    "/settings/social/muted-words",
  ],
  [
    "social",
    "social:moderationLists.mutedHashtags",
    "/settings/social/muted-hashtags",
  ],
  [
    "social",
    "social:moderationLists.hiddenPosts",
    "/settings/social/hidden-posts",
  ],
  ["social", "social:notifications", "/settings/social/notifications"],
  [
    "social",
    "social:settings.searchPrivacy",
    "/settings/social/search-privacy",
  ],
] as const satisfies readonly (readonly [
  SettingsCategory,
  string,
  Href,
  "chats"?,
])[];

type Destination =
  (typeof categoryRows)[number]["route"] | (typeof details)[number][2];

// Use the labels shown by the controls themselves. A match goes through its
// owning page so feature guards, confirmations and authentication still apply.
const controls = [
  [
    "/settings/features",
    "settings:featureLaunchDestination",
    "settings:separateCallsTab",
    "settings:restoreDockLayout",
  ],
  [
    "/settings/appearance",
    "settings:messageTextSize",
    "settings:messageRounding",
    "settings:chatColor",
    "settings:contours",
    "settings:dark",
    "settings:light",
    "settings:favoritesDisplay",
  ],
  [
    "/settings/calls",
    "security:incomingCalls",
    "security:whoCanCall",
    "security:videoAllowlist",
    "settings:incomingRingtone",
    "settings:haptics",
  ],
  ["/settings/playback", "audio:openWith", "audio:voiceSpeed"],
  ["/settings/storage", "storage:network", "downloads:title"],
  [
    "/settings/language",
    "settings:languageEnglish",
    "settings:languageHebrew",
    "settings:languageAuto",
  ],
  [
    "/settings/identity",
    "settings:publicAddress",
    "security:showIdentityQr",
    "security:exportIdentityKey",
    "security:importIdentityKey",
  ],
  [
    "/settings/privacy",
    "security:appLock",
    "security:lockAfter",
    "security:messageRequests",
    "security:whoCanMessage",
    "settings:profilePhotos",
    "settings:linkSecurity",
    "settings:linkReview_always",
    "settings:linkReview_long-press",
    "settings:linkPreviews",
    "security:telemetry",
  ],
  [
    "/settings/privacy/permissions",
    "common:camera",
    "common:microphone",
    "security:nearby",
  ],
  [
    "/settings/plugins",
    ...catalog.flatMap(({ descriptor }) => [
      `settings:${descriptor.title}` as const,
      ...Object.values(descriptor.settings).map(
        (setting) => `settings:${setting.title}` as const,
      ),
    ]),
  ],
  [
    "/settings/social",
    "social:settings.personalizedFeed",
    "social:moderation.sensitiveMedia",
    "social:moderation.socialDistance",
    "social:moderation.filterSpam",
  ],
] as const satisfies readonly (readonly [Destination, ...string[]])[];

export function controlLabels(route: Destination) {
  const group = controls.find(([page]) => page === route);
  if (!group) return [];
  const [, ...labels] = group;
  return labels;
}

export function settingsDirectory(enabled: {
  social: boolean;
  chats: boolean;
}) {
  return categoryRows
    .filter(({ category }) => category !== "social" || enabled.social)
    .flatMap((row) => [
      { ...row, nested: false },
      ...details.flatMap(([category, titleKey, route, guard]) =>
        category === row.category && (!guard || enabled[guard])
          ? [
              {
                category,
                titleKey,
                route,
                detailKey: row.titleKey,
                nested: true,
              },
            ]
          : [],
      ),
    ]);
}

function normalize(text: string) {
  return text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().trim();
}

export function searchSettings<
  T extends {
    title: string;
    detail: string;
    nested: boolean;
    controls?: readonly string[];
  },
>(items: readonly T[], query: string) {
  const term = normalize(query);
  if (!term) return items.filter((item) => !item.nested);
  const words = term.split(/\s+/u);
  const matches = (text: string) => words.every((word) => text.includes(word));
  return items
    .flatMap((item) => {
      const title = normalize(item.title);
      if (matches(title))
        return [{ item, rank: title.startsWith(term) ? 0 : 1 }];
      const control = item.controls?.find((label) =>
        matches(title + " " + normalize(label)),
      );
      if (control)
        return [
          {
            item: { ...item, title: control, detail: item.title, nested: true },
            rank: normalize(control).startsWith(term) ? 1 : 2,
          },
        ];
      if (matches(title + " " + normalize(item.detail)))
        return [{ item, rank: 3 }];
      return [];
    })
    .sort((a, b) => a.rank - b.rank)
    .map(({ item }) => item);
}
