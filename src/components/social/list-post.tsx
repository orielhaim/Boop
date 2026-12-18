import {
  useViewability,
  useViewabilityAmount,
  type ViewabilityConfig,
} from "@legendapp/list/react-native";
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import type { SocialPost } from "@/core/social/native";
import { SocialPostRow, type SocialPostRowProps } from "./post";
import { useSocialPersonalizationDwell } from "./use-personalization-dwell";

const postViewabilityId = "social-post";
export const postViewability: ViewabilityConfig = {
  id: postViewabilityId,
  viewAreaCoveragePercentThreshold: 5,
  minimumViewTime: 80,
};

export function postItemType(post: SocialPost) {
  if (post.visibility !== "visible" && post.visibility !== "sensitive")
    return "unavailable";
  if (post.poll) return "poll";
  if (post.attachments.length) return "media";
  return post.kind === "article" ? "article" : "text";
}

export const SocialListPostScope = createContext<
  | (Omit<
      SocialPostRowProps,
      "post" | "visible" | "focused" | "active" | "showReplyReference" | "link"
    > & {
      active: boolean;
      onPostVisible?: (id: string, visible: boolean) => void;
      recordReading?: boolean;
    })
  | null
>(null);

export const SocialListPost = memo(function SocialListPost({
  itemKey,
  post,
  focused,
  link,
  showReplyReference,
}: Pick<
  SocialPostRowProps,
  "post" | "focused" | "showReplyReference" | "link"
> & {
  itemKey: string;
}) {
  const scope = useContext(SocialListPostScope);
  if (!scope) throw new Error("SocialListPost requires its list scope");
  const { active, onPostVisible, recordReading, ...presentation } = scope;
  const [visibleKey, setVisibleKey] = useState<string>();
  useViewability(
    useCallback(({ key, isViewable }) => {
      setVisibleKey((current) =>
        isViewable ? key : current === key ? undefined : current,
      );
    }, []),
    postViewabilityId,
  );
  const visible = active && visibleKey === itemKey;
  useEffect(() => {
    if (!visible || !onPostVisible) return;
    onPostVisible(post.id, true);
    return () => onPostVisible(post.id, false);
  }, [onPostVisible, post.id, visible]);

  return (
    <>
      {recordReading && visible && post.visibility === "visible" && (
        <PostReading itemKey={itemKey} id={post.id} />
      )}
      <SocialPostRow
        {...presentation}
        post={post}
        focused={focused}
        link={link}
        showReplyReference={showReplyReference}
        active={active}
        visible={visible}
      />
    </>
  );
});

const PostReading = memo(function PostReading({
  itemKey,
  id,
}: {
  itemKey: string;
  id: string;
}) {
  const [readableKey, setReadableKey] = useState<string>();
  const latestKey = useRef<string>(undefined);
  useViewabilityAmount(
    useCallback(({ key, percentVisible, percentOfScroller, sizeVisible }) => {
      const meaningful =
        sizeVisible > 0 && (percentVisible >= 60 || percentOfScroller >= 45);
      const current = latestKey.current;
      const next = meaningful ? key : current === key ? undefined : current;
      if (current === next) return;
      latestKey.current = next;
      setReadableKey(next);
    }, []),
  );
  useSocialPersonalizationDwell(
    { kind: "post", eventId: id },
    readableKey === itemKey,
  );
  return null;
});
