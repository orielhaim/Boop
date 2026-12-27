import { useEffect, useMemo, useState } from "react";
import { Pressable, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { Avatar, Ink } from "@/components/ui/kit";
import {
  cachedSocialReference,
  openSocialThread,
  type SocialWindow,
  type SocialContentReference,
  type SocialTarget,
} from "@/core/social/native";
import { applySocialUpdate } from "@/core/social/projection";
import { useSocialNavigation } from "@/components/social/navigation";
import { useSocialSession } from "@/components/social/use-window";
import { SocialMedia, SocialMediaOwner } from "@/components/social/media";
import { useTheme } from "@/theme";
import { decodeNostrReference } from "@/core/social/references";

function referenceFromText(text: string): SocialTarget | undefined {
  const token = text.match(/nostr:(?:note1|nevent1|naddr1)[a-z0-9]+/iu)?.[0];
  const decoded = token ? decodeNostrReference(token) : undefined;
  return decoded?.kind === "post" ? decoded.target : undefined;
}

export function SocialReferencePreview({ text }: { text: string }) {
  const { session } = useSocialSession();
  const target = useMemo(() => referenceFromText(text), [text]);
  if (!target || !session) return null;
  const key = `${session.account}:${session.generation}:${target.kind}:${target.kind === "event" ? target.id : target.kind === "address" ? target.coordinate : target.identifier}`;
  return (
    <ObservedSocialReference
      key={key}
      session={session}
      target={target}
      referenceKey={key}
    />
  );
}

function ObservedSocialReference({
  session,
  target,
  referenceKey,
}: {
  session: NonNullable<ReturnType<typeof useSocialSession>["session"]>;
  target: SocialTarget;
  referenceKey: string;
}) {
  const { t } = useTranslation("social");
  const { colors } = useTheme();
  const navigation = useSocialNavigation();
  const [cached, setCached] = useState<{
    key: string;
    reference: SocialContentReference;
  }>();
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const controller = new AbortController();
    let window: SocialWindow | undefined;
    async function observe() {
      try {
        window = await openSocialThread(session, target, controller.signal, 1);
        if (controller.signal.aborted) {
          await window.close().catch(() => {});
          return;
        }
        let snapshot = window.initial;
        const read = async () => {
          const reference = await cachedSocialReference(
            session,
            target,
            controller.signal,
          );
          if (!controller.signal.aborted)
            setCached({ key: referenceKey, reference });
        };
        await read();
        while (!controller.signal.aborted) {
          const update = await window.observe(
            snapshot.revision,
            controller.signal,
          );
          if (controller.signal.aborted) return;
          snapshot =
            applySocialUpdate(snapshot, update) ?? (await window.snapshot());
          await read();
        }
      } catch {
        setCached((current) =>
          current?.key === referenceKey ? undefined : current,
        );
        // The text reference stays tappable and opens through normal Social navigation.
      }
    }
    void observe();
    return () => {
      controller.abort();
      void window?.close().catch(() => {});
    };
  }, [referenceKey, session, target]);

  const reference = cached?.key === referenceKey ? cached.reference : undefined;
  const preview = reference?.preview;
  const safePreview =
    preview?.visibility === "visible" &&
    (preview.expires_at === null || preview.expires_at > now / 1_000)
      ? preview
      : undefined;
  const unavailable = Boolean(preview && !safePreview);
  useEffect(() => {
    const expiresAt = safePreview?.expires_at;
    if (expiresAt == null) return;
    const timer = setTimeout(
      () => setNow(Date.now()),
      Math.max(0, expiresAt * 1_000 - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [safePreview?.expires_at]);
  return (
    <View style={[styles.card, { borderColor: colors.line }]}>
      <Pressable
        accessibilityRole={unavailable ? undefined : "button"}
        disabled={unavailable}
        onPress={() => navigation.onTarget(target)}
      >
        {safePreview ? (
          <>
            <View style={styles.author}>
              <Avatar
                name={
                  safePreview.author.display_name ||
                  safePreview.author.name ||
                  t("post.unknownAuthor")
                }
                publicKey={safePreview.author.public_key}
                autoLoad={false}
                size="sm"
              />
              <Ink numberOfLines={1} style={styles.authorName}>
                {safePreview.author.display_name ||
                  safePreview.author.name ||
                  t("post.unknownAuthor")}
              </Ink>
            </View>
            {safePreview.title ? (
              <Ink kind="label">{safePreview.title}</Ink>
            ) : null}
            {safePreview.excerpt ? (
              <Ink muted numberOfLines={3}>
                {safePreview.excerpt}
              </Ink>
            ) : null}
          </>
        ) : (
          <Ink muted>
            {unavailable
              ? t("post.referenceUnavailable")
              : t("media.openSharedPost")}
          </Ink>
        )}
      </Pressable>
      {safePreview && reference?.preview_attachment ? (
        <SocialMediaOwner.Provider
          value={{
            id: safePreview.id,
            visible: true,
            session,
            automatic: false,
          }}
        >
          <SocialMedia attachment={reference.preview_attachment} compact />
        </SocialMediaOwner.Provider>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((_theme) => ({
  card: {
    borderWidth: 1,
    borderRadius: 14,
    padding: 10,
    marginTop: 8,
    gap: 6,
  },
  author: { flexDirection: "row", alignItems: "center", gap: 8 },
  authorName: { flex: 1 },
}));
