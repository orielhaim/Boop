import {
  Bubble,
  ContextMenu,
  DEFAULT_REACTION_EMOJIS,
  type BubbleProps,
  type IMessage,
} from "@kesha-antonov/react-native-chat";
import { type ComponentRef, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";

type Anchor = {
  pageX: number;
  pageY: number;
  bubbleWidth: number;
  bubbleHeight: number;
  touchX?: number;
  touchY?: number;
};

/** Taps and holds use the same current action list. Leave the Chat Kit hold,
 * swipe-to-reply and selection gestures intact. Only text rows opt in. */
export function TextActionBubble<T extends IMessage>(props: BubbleProps<T>) {
  const { currentMessage: message, messageActions, reactions, user } = props;
  const surface = useRef<ComponentRef<typeof View>>(null);
  const touch = useRef<{ touchX: number; touchY: number }>(undefined);
  const [anchor, setAnchor] = useState<Anchor>();
  const items =
    anchor &&
    (typeof messageActions === "function"
      ? messageActions(message)
      : messageActions);
  return (
    <View
      ref={surface}
      collapsable={false}
      style={styles.row}
      onTouchStart={({ nativeEvent }) => {
        touch.current = {
          touchX: nativeEvent.pageX,
          touchY: nativeEvent.pageY,
        };
      }}
    >
      <Bubble
        {...props}
        onPressMessage={() => {
          const point = touch.current;
          surface.current?.measureInWindow(
            (pageX, pageY, bubbleWidth, bubbleHeight) => {
              if (bubbleWidth && bubbleHeight)
                setAnchor({
                  pageX,
                  pageY,
                  bubbleWidth,
                  bubbleHeight,
                  ...point,
                });
            },
          );
        }}
      />
      {anchor && items && items.length > 0 && (
        <ContextMenu
          visible
          {...anchor}
          items={items}
          onDismiss={() => setAnchor(undefined)}
          reactions={
            reactions?.isEnabled
              ? {
                  emojis: reactions.emojis ?? DEFAULT_REACTION_EMOJIS,
                  selected: message.reactions
                    ?.filter((item) => user && item.userIds.includes(user._id))
                    .map((item) => item.emoji),
                  onSelect: (emoji) =>
                    reactions.onReactionPress?.(message, emoji),
                  renderExpandedPicker:
                    reactions.renderExpandedPicker ?? undefined,
                  renderReactionIcon: reactions.renderReactionIcon,
                }
              : undefined
          }
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({ row: { flex: 1, flexDirection: "row" } });
