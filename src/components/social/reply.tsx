import { useIsFocused, usePathname } from "expo-router";
import {
  type ReactNode,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Pressable, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import {
  Avatar,
  Icon,
  IconButton,
  Ink,
  tapFeedback,
} from "@/components/ui/kit";
import type { PrivateReply } from "@/core/social/wire";
import type { SocialDraftPreview } from "@/core/social/mutations";
import type {
  SocialPost,
  SocialSessionHandle,
  SocialSnapshot,
} from "@/core/social/native";
import { useLocal } from "@/services/local-context";
import { ReplyComposer, type ReplyRequest } from "./reply-composer";
import { useSocialPresentation } from "./use-window";

type Entry = "expanded" | "media";
type Open = {
  updateParent(snapshot: SocialSnapshot): void;
  reply: (post: SocialPost, entry?: Entry, privately?: boolean) => void;
  answer: (reply: PrivateReply) => void;
  resume: (draft: SocialDraftPreview, onDismiss: () => void) => void;
};
type ActiveReply = ReplyRequest & {
  session: SocialSessionHandle;
  onDismiss?: () => void;
};
const Actions = createContext<Open | null>(null);
const Active = createContext(false);

function useReplyActions() {
  const actions = useContext(Actions);
  if (!actions) throw new Error("SocialReplyProvider is missing");
  return actions;
}

// Use the open window's verified author updates, without looking up a
// private correspondent or opening another relay subscription.
export function useReplyParent(
  snapshot: SocialSnapshot | undefined,
  active: boolean,
) {
  const editing = useIsReplying();
  const { updateParent } = useReplyActions();
  useEffect(() => {
    if (active && editing && snapshot) updateParent(snapshot);
  }, [active, editing, snapshot, updateParent]);
}

export function useOpenReply() {
  return useReplyActions().reply;
}

export function useAnswerPrivateReply() {
  return useReplyActions().answer;
}
export function useIsReplying() {
  return useContext(Active);
}

export function useResumeReply() {
  return useReplyActions().resume;
}

// Keep the navigator and its list cells mounted. Only the host owns editing
// state, so typing and keyboard frames never go through the feed.
export function SocialReplyProvider({
  children,
  enabled,
}: {
  children: ReactNode;
  enabled: boolean;
}) {
  const { social, socialTerms } = useLocal();
  const [request, setRequest] = useState<ActiveReply>();
  const actions = useMemo<Open>(() => {
    function present(value: ReplyRequest, onDismiss?: () => void) {
      const { session } = social.getState();
      if (!session || !socialTerms.getState()) return;
      setRequest((current) => current ?? { ...value, session, onDismiss });
    }
    return {
      updateParent(snapshot) {
        const { session } = social.getState();
        setRequest((current) => {
          if (!current?.parent || session !== current.session) return current;
          const { parent } = current;
          if (current.privateTarget?.parent_id) {
            const updated = snapshot.info.thread?.private_replies.find(
              (row) => row.id === parent.id,
            );
            if (
              !updated ||
              updated.peer !== current.recipient?.public_key ||
              updated.author !== parent.author.public_key ||
              (updated.peer_name === current.recipient.name &&
                updated.author_name === parent.author.name)
            )
              return current;
            return {
              ...current,
              recipient: { ...current.recipient, name: updated.peer_name },
              parent: {
                ...parent,
                author: { ...parent.author, name: updated.author_name },
              },
            };
          }
          const post = snapshot.posts.find(({ id }) => id === parent.id);
          if (!post || post.author.public_key !== parent.author.public_key)
            return current;
          const excerpt = post.visibility === "visible" ? parent.excerpt : null;
          if (
            post.author.name === parent.author.name &&
            post.author.display_name === parent.author.display_name &&
            excerpt === parent.excerpt
          )
            return current;
          return {
            ...current,
            parent: { ...parent, author: post.author, excerpt },
          };
        });
      },
      reply(post, entry, privately) {
        if (privately && post.relationship.is_self) return;
        if (post.visibility !== "visible" && post.visibility !== "sensitive")
          return;
        present({
          target: { kind: "event", id: post.id },
          entry,
          privateTarget: privately
            ? { post_id: post.id, parent_id: null }
            : undefined,
          parent: {
            id: post.id,
            author: post.author,
            expires_at: post.expires_at,
            excerpt:
              post.visibility === "visible"
                ? (post.title || post.content?.original || "").slice(0, 512)
                : null,
          },
        });
      },
      answer(reply) {
        present({
          target: { kind: "event", id: reply.target.post_id },
          privateTarget: { post_id: reply.target.post_id, parent_id: reply.id },
          recipient: { public_key: reply.peer, name: reply.peer_name },
          parent: {
            id: reply.id,
            author: { public_key: reply.author, name: reply.author_name },
            expires_at: null,
            excerpt: reply.text.slice(0, 512),
          },
        });
      },
      resume(draft, onDismiss) {
        if (
          (draft.kind !== "reply" && draft.kind !== "private_reply") ||
          draft.published_event
        )
          return;
        present(
          {
            draftId: draft.id,
            entry: "expanded",
          },
          onDismiss,
        );
      },
    };
  }, [social, socialTerms]);
  const finish = useCallback(() => {
    setRequest(undefined);
    request?.onDismiss?.();
  }, [request]);
  if (!enabled && request) setRequest(undefined);
  const open = Boolean(enabled && request);
  return (
    <Actions.Provider value={actions}>
      <Active.Provider value={open}>
        <View
          style={styles.frame}
          pointerEvents={open ? "none" : "auto"}
          accessibilityElementsHidden={open}
          importantForAccessibility={open ? "no-hide-descendants" : "auto"}
        >
          {children}
        </View>
        {enabled && request ? (
          <ReplyHost request={request} finish={finish} />
        ) : null}
      </Active.Provider>
    </Actions.Provider>
  );
}

function ReplyHost({
  request,
  finish,
}: {
  request: ActiveReply;
  finish: () => void;
}) {
  const focused = useIsFocused();
  const session = useSocialPresentation();
  const path = usePathname();
  const [initialPath] = useState(path);
  const valid = focused && session === request.session && initialPath === path;
  useEffect(() => {
    if (!valid) {
      finish();
    }
  }, [finish, valid]);
  return valid ? <ReplyComposer request={request} finish={finish} /> : null;
}

export function ThreadReplyBar({
  post,
  active,
  privately,
}: {
  privately: boolean;
  post: SocialPost;
  active: boolean;
}) {
  const { t } = useTranslation("social");
  const { identity, initialProfile } = useLocal();
  const reply = useOpenReply();
  const editing = useContext(Active);
  const placeholder = t(
    privately ? "composer.writePrivate" : "media.writeReply",
  );
  return (
    <View style={styles.footer}>
      <View style={[styles.bar, editing && styles.hidden]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={placeholder}
          disabled={!active}
          onPress={() => {
            tapFeedback();
            reply(post, "expanded", privately);
          }}
          style={({ pressed }) => [styles.write, pressed && styles.pressed]}
        >
          <Avatar
            name={initialProfile.name || identity.publicKey}
            publicKey={identity.publicKey}
            size="sm"
            autoLoad={false}
          />
          <Ink muted style={styles.frame} numberOfLines={1}>
            {placeholder}
          </Ink>
          {privately ? <Icon name="timedLock" weight="fill" size={18} /> : null}
        </Pressable>
        {!privately ? (
          <IconButton
            icon="media"
            label={t("composer.addMedia")}
            tone="plain"
            disabled={!active}
            onPress={() => reply(post, "media")}
          />
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create(({ colors, space }) => ({
  frame: { flex: 1 },
  footer: { paddingHorizontal: space.sm, paddingVertical: space.sm },
  bar: {
    flexDirection: "row",
    alignItems: "center",
    paddingStart: space.sm,
    paddingEnd: space.xs,
    minHeight: 56,
    borderRadius: 28,
    backgroundColor: colors.grouped,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
  },
  write: {
    flex: 1,
    minHeight: 54,
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
  },
  hidden: { opacity: 0 },
  pressed: { opacity: 0.7 },
}));
