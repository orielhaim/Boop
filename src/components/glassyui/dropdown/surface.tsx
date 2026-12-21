import {
  type ComponentRef,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  AccessibilityInfo,
  type LayoutChangeEvent,
  Platform,
  Pressable,
  View,
  useWindowDimensions,
} from "react-native";
import { GestureDetector } from "react-native-gesture-handler";
import { useReanimatedKeyboardAnimation } from "react-native-keyboard-controller";
import {
  GlassRenderer,
  glassMaterials,
  interpolateGlassMaterial,
  morphGlass,
  useGlassMorph,
  type GlassMaterial,
  type GlassProjection,
  type GlassScene,
} from "react-native-liquid-engine";
import Animated, {
  measure,
  useAnimatedRef,
  useAnimatedReaction,
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useDerivedValue,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet } from "react-native-unistyles";
import { isUIRuntime, scheduleOnRN } from "react-native-worklets";
import { Ink } from "@/components/ui/kit";
import { Icon } from "@/components/ui/icon";
import { useGlassTheme } from "../glass-provider";
import { glassTint } from "../glass-renderer";
import type { MenuEntry, DropdownContentProps } from "../glass-dropdown";
import { useDropdownGesture, type DropdownInput } from "./input";
import {
  dropdownWidthLimits,
  dropdownHitRows,
  menuInset,
  placeDropdown,
} from "./layout";

interface SurfaceProps {
  sourceId?: string;
  open: boolean;
  input: DropdownInput;
  rows: MenuEntry[];
  content: DropdownContentProps;
  triggerRadius?: number;
  glass: boolean;
  page: string;
  rtl: boolean;
  opaque: boolean;
  reduced: boolean;
  onInvalid: () => void;
  onRest: (expanded: boolean) => void;
  onBack: () => void;
  onSelect: (index: number, page: string) => void;
}

const emptyProjection: GlassProjection = {
  destination: { x: 0, y: 0, width: 1, height: 1 },
  opacity: 0,
  zoom: 1,
  blur: 0,
  refraction: 0,
  sourceOpacity: 1,
  sourceZoom: 1,
  sourceBlur: 0,
};

export function DropdownSurface({
  sourceId,
  input,
  rows,
  open,
  page,
  content,
  rtl,
  opaque,
  reduced,
  triggerRadius,
  glass,
  onRest,
  onInvalid,
  onSelect,
  onBack,
}: SurfaceProps) {
  const { colors, preferences } = useGlassTheme();
  const { t, i18n } = useTranslation("common");
  const mirrorsGlyphs = rtl === (i18n.dir() === "rtl");
  const { width, height, fontScale } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const { height: keyboardHeight } = useReanimatedKeyboardAnimation();
  const {
    anchor,
    measureAnchor,
    panel,
    scroll,
    dx,
    dy,
    pressure,
    glow,
    lightX,
    lightY,
    plateAlpha,
    plateTop,
    plateHeight,
    request,
    release,
  } = input;
  const { alignment, placement, gap, minWidth, maxWidth, tuning } = content;
  const [scrollable, setScrollable] = useState(false);
  const first = useRef<ComponentRef<typeof View>>(null);
  const column = useAnimatedRef<View>();
  const limits = dropdownWidthLimits(
    width - insets.left - insets.right,
    minWidth,
    maxWidth,
  );
  const [size, setSize] = useState<{
    width: number;
    height: number;
    frames: { top: number; height: number }[];
  } | null>(null);
  // Read a single Fabric commit. Summing rounded clientHeight values loses
  // several points on long menus, and offsetWidth rounds a fractional glyph.
  const measureRows = useCallback(
    (event?: LayoutChangeEvent) => {
      const node = column.current;
      if (!node) return;
      const bounds = node.getBoundingClientRect();
      if (!(bounds.width > 0 && bounds.height > 0)) return;
      const { width, height } = event?.nativeEvent.layout ?? bounds;
      const scale = height / bounds.height;
      const frames = Array.from(node.children, (child) => {
        const row = child.getBoundingClientRect();
        return {
          top: (row.top - bounds.top) * scale,
          height: row.height * scale,
        };
      });
      if (frames.length !== rows.length || frames.some((r) => r.height <= 0))
        return;
      setSize((old) =>
        old &&
        Math.abs(old.width - width) < 0.01 &&
        Math.abs(old.height - height) < 0.01 &&
        old.frames.length === frames.length &&
        old.frames.every(
          (r, i) =>
            Math.abs(r.height - frames[i].height) < 0.01 &&
            Math.abs(r.top - frames[i].top) < 0.01,
        )
          ? old
          : { width, height, frames },
      );
    },
    [column, rows.length],
  );
  useLayoutEffect(() => {
    measureRows();
  }, [measureRows, page, fontScale, limits.minWidth, limits.maxWidth, rtl]);
  const measured = !!size;
  const menuGesture = useDropdownGesture(input, false, scrollable, !open);
  const motion = useGlassMorph(open && measured, {
    reduceMotion: reduced,
    tuning,
    onRest,
  });
  const metrics = useMemo(
    () => (size ? dropdownHitRows(rows, size.frames) : []),
    [rows, size],
  );
  const fullHeight = size?.height ?? 0;
  // Read once per Yoga layout, before the first UI-thread morph sample.
  // A fallback renderer may already be transforming its parent. Never
  // feed that transform back into intrinsic sizing.
  const intrinsic = useDerivedValue(() => {
    if (!size) return null;
    const live = isUIRuntime() ? measure(column) : null;
    return live &&
      Math.abs(live.width - size.width) < 0.5 &&
      Math.abs(live.height - size.height) < 0.5
      ? live
      : size;
  });
  const layout = useDerivedValue(() => {
    const a = anchor.get();
    const p = intrinsic.get();
    if (!a || !p) return null;
    return placeDropdown(
      a,
      { width: p.width, height: p.height, gap, alignment, placement, rtl },
      {
        width: a.stageWidth,
        height: a.stageHeight,
        insets,
        keyboard: Math.max(
          0,
          -keyboardHeight.get() -
            Math.max(0, height - a.stageHeight - a.stageY),
        ),
      },
    );
  });
  useLayoutEffect(() => {
    if (!measureAnchor()) {
      const id = requestAnimationFrame(() => {
        if (!measureAnchor()) onInvalid();
      });
      return () => cancelAnimationFrame(id);
    }
  }, [height, measureAnchor, onInvalid, width]);
  useAnimatedReaction(
    () => {
      const p = layout.get();
      return p ? Number(p.scrollable) : anchor.get() && fullHeight ? -1 : -2;
    },
    (next, previous) => {
      if (next === previous) return;
      if (next === -1) scheduleOnRN(onInvalid);
      else if (next >= 0) scheduleOnRN(setScrollable, next === 1);
    },
  );
  useLayoutEffect(() => {
    scroll.set(0);
  }, [page, scroll]);
  useLayoutEffect(() => {
    plateAlpha.set(0);
    if (!open) return;
    const token = requestAnimationFrame(() => {
      if (first.current)
        AccessibilityInfo.sendAccessibilityEvent(first.current, "focus");
    });
    return () => cancelAnimationFrame(token);
  }, [open, page, plateAlpha]);

  const dark = preferences.theme === "dark";
  const base = useMemo<GlassMaterial>(
    () => ({
      ...glassMaterials.clear,
      tint: glassTint(colors.glassFill.clear),
      blurRadius: 0,
      outerShadow: 0.08,
    }),
    [colors],
  );
  const surface = useMemo<GlassMaterial>(() => {
    const [r, g, b] = glassTint(colors.opaqueSurface);
    return {
      ...glassMaterials.liquid,
      blurRadius: 0,
      tint: [r, g, b, dark ? 0.71 : 0.67],
      thickness: 29,
      refractionStrength: 1.12,
      refractionDepth: 19,
      magnification: 0.085,
      chromaticAberration: 0.062,
      saturation: 1.32,
      contrast: 1.04,
      brightness: dark ? 0.84 : 1.07,
      fresnelStrength: dark ? 0.52 : 0.68,
      highlightWidth: 1.06,
      ambientLight: 0.13,
      specularIntensity: 0.68,
      innerShadow: dark ? 0.17 : 0.11,
      outerShadow: dark ? 0.29 : 0.16,
    };
  }, [colors, dark]);
  const optical = useDerivedValue(() => {
    const a = anchor.get();
    const target = layout.get();
    if (!a || !target) return null;
    const radius = Math.min(31, target.width / 2, target.height / 2);
    const frame = motion.get();
    const result = morphGlass(
      {
        ...a,
        radius: Math.min(triggerRadius ?? 999, a.width / 2, a.height / 2),
      },
      { ...target, radius },
      frame,
      reduced
        ? undefined
        : { x: dx.get(), y: dy.get(), pressure: pressure.get() },
      tuning,
    );
    const { body, origin, progress, projection, absorbed, fusionSigma } =
      result;
    const material = interpolateGlassMaterial(base, surface, progress);
    // Content and tint release early on absorption. Keep the contour visible
    // until its remaining volume actually reaches the control.
    const volume = Math.max(0, (frame.height + frame.travel) / 2);
    const presence = Math.min(1, volume / (glass ? 0.135 : 0.25));
    material.opacity = presence * presence * (3 - 2 * presence);
    material.fresnelStrength += projection.refraction * 0.2;
    material.ambientLight += projection.refraction * 0.12;
    material.refractionDepth += projection.refraction * 34;
    material.thickness += projection.refraction * 7;
    const scene: GlassScene = {
      shapes: absorbed ? [body] : [body, origin],
      fusionSigma,
      material,
      backdropBlurRadius: 1.2 + 14.8 * progress * progress * progress,
      shadow: { radius: 10 + 34 * progress, offsetY: 7 * progress },
      lights: [
        { x: body.x + body.width * 0.23, y: body.y - 105, intensity: 0.98 },
        {
          x: body.x + body.width * 0.8,
          y: body.y + body.height + 118,
          intensity: 0.64,
        },
      ],
      pointer: {
        x: lightX.get(),
        y: lightY.get(),
        radius: 78,
        intensity: glow.get(),
      },
    };
    return { scene, projection, body };
  });
  const scene = useDerivedValue<GlassScene>(
    () => optical.get()?.scene ?? { shapes: [] },
  );
  const projection = useDerivedValue(
    () => optical.get()?.projection ?? emptyProjection,
  );
  useAnimatedReaction(
    () => {
      const position = optical.get();
      return position && open
        ? {
            body: position.body,
            height: position.projection.destination.height,
            rows: metrics,
            page,
          }
        : null;
    },
    (value) => {
      panel.set(value);
    },
  );
  useLayoutEffect(
    () => () => {
      panel.set(null);
    },
    [panel],
  );

  const resting = useAnimatedStyle(() => {
    const p = layout.get();
    if (!p)
      return { left: 0, top: 0, width: limits.maxWidth, height, opacity: 0 };
    return {
      left: p.x,
      top: p.y,
      width: p.width,
      height: p.height,
      opacity: 1,
      borderRadius: Math.min(31, p.width / 2, p.height / 2),
    };
  });
  const highlight = useAnimatedStyle(() => ({
    opacity: plateAlpha.get(),
    width: Math.max(0, (layout.get()?.width ?? 0) - 2 * menuInset),
    height: plateHeight.get(),
    transform: [{ translateY: plateTop.get() }],
  }));
  const scrollHandler = useAnimatedScrollHandler({
    onScroll: (event) => {
      scroll.set(event.contentOffset.y);
    },
    onBeginDrag: () => {
      release();
    },
  });
  const firstIndex = rows.findIndex(
    (item) => !item.separator && !item.disabled,
  );
  // Share one leading column between checkmarks, icons and the back arrow.
  // Only rows with both an icon and a state need a trailing checkmark.
  const hasLeading = rows.some(
    (row) =>
      !row.separator &&
      (row.icon ||
        row.back ||
        row.checked !== undefined ||
        row.selected !== undefined),
  );
  const direction = rtl ? "rtl" : "ltr";
  const contentView = (
    <GestureDetector gesture={menuGesture}>
      <Animated.View
        collapsable={false}
        style={[styles.panel, resting]}
        accessibilityRole="menu"
      >
        <Animated.ScrollView
          key={page}
          bounces={false}
          overScrollMode="never"
          keyboardShouldPersistTaps="always"
          scrollEnabled={scrollable}
          scrollEventThrottle={16}
          onScroll={scrollHandler}
          showsVerticalScrollIndicator={scrollable}
          contentContainerStyle={{ width: limits.maxWidth }}
        >
          <Animated.View
            pointerEvents="none"
            style={[
              styles.plate,
              { backgroundColor: dark ? colors.rim : colors.pressedSurface },
              highlight,
            ]}
          />
          <Animated.View
            ref={column}
            collapsable={false}
            style={[styles.column, limits]}
            onLayout={measureRows}
          >
            {rows.map((row, i) => {
              if (row.separator)
                return (
                  <View key={row.key} style={styles.separator}>
                    <View
                      style={[styles.rule, { backgroundColor: colors.border }]}
                    />
                  </View>
                );
              const tint = row.destructive
                ? colors.invalid
                : row.selected
                  ? colors.focusRing
                  : colors.foreground;
              return (
                <Pressable
                  key={row.key}
                  ref={i === firstIndex ? first : undefined}
                  accessibilityRole="menuitem"
                  accessibilityState={{
                    disabled: row.disabled,
                    selected: row.selected,
                    checked: row.checked,
                    expanded: row.submenu ? false : undefined,
                  }}
                  disabled={row.disabled}
                  accessibilityLabel={
                    row.accessibilityLabel ??
                    [row.label, row.subtitle].filter(Boolean).join(", ")
                  }
                  onPress={(event) => {
                    if (
                      Platform.OS === "web" ||
                      !event.nativeEvent.changedTouches?.length
                    )
                      onSelect(i, page);
                  }}
                  style={[
                    styles.row,
                    { direction, opacity: row.disabled ? 0.43 : 1 },
                  ]}
                >
                  {hasLeading && (
                    <View style={styles.icon}>
                      {row.back ? (
                        <Icon
                          name={mirrorsGlyphs ? "previous" : "next"}
                          color={tint}
                          size={19}
                        />
                      ) : row.icon ? (
                        <Icon name={row.icon} color={tint} size={21} />
                      ) : row.checked || row.selected ? (
                        <Icon
                          name="check"
                          size={17}
                          weight="bold"
                          color={tint}
                        />
                      ) : null}
                    </View>
                  )}
                  <View style={styles.label}>
                    <Ink kind="rowTitle" style={{ color: tint }}>
                      {row.label}
                    </Ink>
                    {row.subtitle && (
                      <Ink
                        kind="caption"
                        style={{
                          color: colors.mutedForeground,
                        }}
                      >
                        {row.subtitle}
                      </Ink>
                    )}
                  </View>
                  {row.icon &&
                    (row.checked !== undefined ||
                      row.selected !== undefined) && (
                      <View style={styles.trailing}>
                        {(row.checked || row.selected) && (
                          <Icon
                            name="check"
                            size={17}
                            weight="bold"
                            color={tint}
                          />
                        )}
                      </View>
                    )}
                  {row.submenu && (
                    <Icon
                      name={mirrorsGlyphs ? "next" : "previous"}
                      color={colors.mutedForeground}
                      size={18}
                    />
                  )}
                </Pressable>
              );
            })}
          </Animated.View>
        </Animated.ScrollView>
      </Animated.View>
    </GestureDetector>
  );
  return (
    <View
      style={styles.layer}
      pointerEvents={open ? "box-none" : "none"}
      accessibilityViewIsModal
      onAccessibilityEscape={onBack}
    >
      <Pressable
        style={StyleSheet.absoluteFill}
        accessibilityLabel={t("close")}
        accessibilityRole="button"
        onPress={() => request(false)}
      />
      <GlassRenderer
        scene={scene}
        shapeCount={2}
        style={StyleSheet.absoluteFill}
        enabled={!opaque}
        colorScheme={preferences.theme}
        systemSpacing={12}
        systemTint={colors.glassFill.clear}
        opaqueColor={colors.opaqueSurface}
        projection={{ sourceId, frame: projection, children: contentView }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  layer: { ...StyleSheet.absoluteFill, zIndex: 100, direction: "ltr" },
  panel: {
    position: "absolute",
    overflow: "hidden",
    borderCurve: "continuous",
  },
  column: { alignSelf: "flex-start", paddingVertical: menuInset },
  plate: {
    position: "absolute",
    top: 0,
    left: menuInset,
    borderRadius: 22,
  },
  separator: { height: 13, justifyContent: "center", paddingHorizontal: 18 },
  rule: { height: StyleSheet.hairlineWidth },
  row: {
    flexDirection: "row",
    minHeight: 48,
    paddingVertical: 11,
    paddingHorizontal: 17,
    alignItems: "center",
    gap: 8,
  },
  label: { flexGrow: 1, flexShrink: 1, gap: 1, alignItems: "flex-start" },
  icon: { width: 25, alignItems: "center" },
  trailing: { width: 17 },
});
