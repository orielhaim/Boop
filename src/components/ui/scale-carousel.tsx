import {
  useLayoutEffect,
  useRef,
  useState,
  type ComponentRef,
  type ReactNode,
} from "react";
import {
  StyleSheet,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  ScrollView,
} from "react-native";
import Animated, {
  Extrapolation,
  interpolate,
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useSharedValue,
  type SharedValue,
} from "react-native-reanimated";

export function ScaleCarousel<T>({
  data,
  itemWidth,
  itemHeight,
  initialIndex,
  selectedIndex,
  reduceMotion,
  onSelect,
  renderItem,
  keyExtractor,
}: {
  data: readonly T[];
  itemWidth: number;
  itemHeight: number;
  initialIndex: number;
  selectedIndex: number;
  reduceMotion: boolean;
  onSelect: (index: number) => void;
  renderItem: (item: T, index: number) => ReactNode;
  keyExtractor: (item: T, index: number) => string;
}) {
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const [offset] = useState(() => ({ x: initialIndex * itemWidth, y: 0 }));
  const [settledIndex, setSettledIndex] = useState(initialIndex);
  const position = useSharedValue(initialIndex);
  const nativeIndex = useRef(initialIndex);
  const targetIndex = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    if (nativeIndex.current === selectedIndex) return;
    targetIndex.current = reduceMotion ? undefined : selectedIndex;
    scroll.current?.scrollTo({
      x: selectedIndex * itemWidth,
      animated: !reduceMotion,
    });
    nativeIndex.current = selectedIndex;
  }, [itemWidth, selectedIndex, reduceMotion]);

  const fromIndex = reduceMotion ? selectedIndex : settledIndex;
  const firstMounted = Math.min(fromIndex, selectedIndex) - 1;
  const lastMounted = Math.max(fromIndex, selectedIndex) + 1;

  const onScroll = useAnimatedScrollHandler((event) => {
    position.set(event.contentOffset.x / itemWidth);
  });
  const settle = (
    event: NativeSyntheticEvent<NativeScrollEvent>,
    dragging = false,
  ) => {
    const { contentOffset, targetContentOffset, velocity } = event.nativeEvent;
    const page = contentOffset.x / itemWidth;
    const index = Math.max(0, Math.min(Math.round(page), data.length - 1));
    const x = index * itemWidth;
    const aligned = Math.abs(contentOffset.x - x) <= 1;
    if (targetIndex.current !== undefined) {
      if (!aligned || index !== targetIndex.current) return;
      targetIndex.current = undefined;
    }
    if (dragging) {
      const willScroll = targetContentOffset
        ? Math.abs(targetContentOffset.x - contentOffset.x) > 1
        : Math.abs(velocity?.x ?? 0) >= 0.01;
      if (willScroll || !aligned) return;
    } else if (!aligned) {
      scroll.current?.scrollTo({ x, animated: false });
    }
    nativeIndex.current = index;
    setSettledIndex(index);
    onSelect(index);
  };

  return (
    <Animated.ScrollView
      ref={scroll}
      style={[styles.track, { width: itemWidth, height: itemHeight }]}
      contentContainerStyle={styles.track}
      horizontal
      pagingEnabled
      disableIntervalMomentum
      decelerationRate="fast"
      bounces={false}
      overScrollMode="never"
      showsHorizontalScrollIndicator={false}
      contentInsetAdjustmentBehavior="never"
      contentOffset={offset}
      onScroll={onScroll}
      onScrollBeginDrag={() => {
        targetIndex.current = undefined;
      }}
      onScrollEndDrag={(event) => settle(event, true)}
      onMomentumScrollEnd={settle}
      scrollEventThrottle={16}
    >
      {data.map((item, index) => (
        <ScaleCarouselItem
          key={keyExtractor(item, index)}
          index={index}
          selected={index === selectedIndex}
          width={itemWidth}
          height={itemHeight}
          position={position}
          reduceMotion={reduceMotion}
        >
          {index >= firstMounted && index <= lastMounted
            ? renderItem(item, index)
            : null}
        </ScaleCarouselItem>
      ))}
    </Animated.ScrollView>
  );
}

function ScaleCarouselItem({
  children,
  index,
  selected,
  width,
  height,
  position,
  reduceMotion,
}: {
  children: ReactNode;
  index: number;
  selected: boolean;
  width: number;
  height: number;
  position: SharedValue<number>;
  reduceMotion: boolean;
}) {
  const motion = useAnimatedStyle(() => {
    const page = position.get();
    const neighbors = [index - 1, index, index + 1];
    return {
      transform: [
        {
          scale: reduceMotion
            ? 1
            : interpolate(page, neighbors, [1.6, 1, 1.6], Extrapolation.CLAMP),
        },
        {
          rotate: reduceMotion
            ? "0deg"
            : `${interpolate(page, neighbors, [15, 0, -10], Extrapolation.CLAMP)}deg`,
        },
      ],
    };
  });
  return (
    <View
      accessibilityElementsHidden={!selected}
      importantForAccessibility={selected ? "auto" : "no-hide-descendants"}
      pointerEvents={selected ? "auto" : "none"}
      style={[styles.page, { width, height }]}
    >
      <Animated.View style={[styles.item, motion]}>{children}</Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  track: { direction: "ltr", flexGrow: 0 },
  page: { overflow: "hidden" },
  item: { flex: 1 },
});
