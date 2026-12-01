import type { ComponentRef, ReactNode, Ref } from "react";
import {
  View,
  type ScrollView,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { GestureDetector } from "react-native-gesture-handler";
import Animated, {
  type ScrollHandlerProcessed,
  useComposedEventHandler,
} from "react-native-reanimated";
import { useAnimateScrollView } from "../hooks/useAnimatedScrollView";

// Adapted from Reacticx's parallax-header. Only the artwork zooms, so the
// navigation controls retain their native touch targets and sizes.
export function ParallaxScrollView({
  children,
  bodyStyle,
  header,
  headerControls,
  stickyTabs,
  headerMaxHeight,
  headerOverlap,
  backgroundColor,
  onScroll,
  scrollRef,
  scrollEventThrottle = 16,
  overscroll = "content",
}: {
  children: ReactNode;
  bodyStyle: StyleProp<ViewStyle>;
  header: ReactNode;
  headerControls: ReactNode;
  stickyTabs?: ReactNode;
  headerMaxHeight: number;
  headerOverlap: number;
  backgroundColor: string;
  onScroll?: ScrollHandlerProcessed;
  scrollRef?: Ref<ComponentRef<typeof ScrollView>>;
  scrollEventThrottle?: number;
  overscroll?: "content" | "artwork";
}) {
  const artworkOnly = overscroll === "artwork";
  const motion = useAnimateScrollView(headerMaxHeight, artworkOnly);
  const canBounce = !artworkOnly && !motion.reduceMotion;
  const scrollHandler = useComposedEventHandler([
    motion.onScroll,
    onScroll ?? null,
  ]);
  const scrollView = (
    <Animated.ScrollView
      ref={scrollRef}
      alwaysBounceVertical={canBounce}
      bounces={canBounce}
      overScrollMode={!artworkOnly && motion.reduceMotion ? "auto" : "never"}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      onScroll={scrollHandler}
      scrollEventThrottle={scrollEventThrottle}
      stickyHeaderIndices={stickyTabs ? [1] : undefined}
    >
      <View
        pointerEvents="box-none"
        style={{ height: headerMaxHeight - headerOverlap }}
      >
        <Animated.View
          pointerEvents="none"
          style={[styles.artwork, { height: headerMaxHeight }, motion.artwork]}
        >
          {header}
        </Animated.View>
        {headerControls}
      </View>
      {stickyTabs}
      <Animated.View style={[bodyStyle, motion.body]}>
        <View
          pointerEvents="none"
          style={[
            StyleSheet.absoluteFill,
            { top: headerOverlap, backgroundColor },
          ]}
        />
        {children}
      </Animated.View>
    </Animated.ScrollView>
  );

  return !motion.reduceMotion && (motion.android || artworkOnly) ? (
    <GestureDetector gesture={motion.pullGesture}>{scrollView}</GestureDetector>
  ) : (
    scrollView
  );
}

const styles = StyleSheet.create({
  artwork: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    overflow: "hidden",
    transformOrigin: "center top",
  },
});
