import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentRef,
  type ReactNode,
  type RefObject,
} from "react";
import {
  AccessibilityInfo,
  Keyboard,
  Pressable,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from "react-native";
import { GestureDetector } from "react-native-gesture-handler";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Defs, RadialGradient, Rect, Stop } from "react-native-svg";
import { useTranslation } from "react-i18next";
import {
  interpolateGlassMaterial,
  GlassContentLens,
  GlassRenderer,
  glassMaterials,
  type GlassMaterial,
  type GlassScene,
  type GlassShape,
} from "react-native-liquid-engine";
import Animated, {
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withSpring,
  type DerivedValue,
  type SharedValue,
} from "react-native-reanimated";
import { Icon } from "@/components/ui/icon";
import { tapFeedback } from "@/components/ui/tap-feedback";
import { useTheme, type as typography } from "@/theme";
import { themes } from "@/theme/tokens";
import { useAnchoredOverlayFrame } from "./lib/anchored-overlay";
import {
  anchoredPlacementInHost,
  placeAnchoredOverlay,
  type AnchoredRect,
} from "./lib/anchored-placement";
import {
  resolveMenuPage,
  type MenuAction,
  type MenuContentProps,
  type MenuRow,
} from "./lib/menu-items";
import { menuMaterial } from "./lib/menu-material";
import {
  menuForegroundBlur,
  projectMenuContent,
} from "./lib/menu-content-motion";
import type { readMenuMorph } from "./lib/menu-morph";
import {
  menuPlateInset,
  menuPlateLightSize,
  useMenuDrag,
} from "./lib/use-menu-drag";

type SurfaceProps = Omit<MenuContentProps, "children" | "items"> & {
  anchor: AnchoredRect;
  placementAnchor: AnchoredRect;
  point?: Pick<AnchoredRect, "x" | "y">;
  rows: MenuRow[];
  direction: "ltr" | "rtl";
  colorScheme: "light" | "dark";
  interactive: boolean;
  progress: DerivedValue<ReturnType<typeof readMenuMorph>>;
  morphOpacity: Readonly<Pick<SharedValue<number>, "get">>;
  triggerPress: SharedValue<number>;
  sourceRadius: number;
  sourceMaterial: GlassMaterial;
  morphPreview?: ReactNode;
  onSelect: (action: MenuAction, index: number) => void;
  onDismiss: () => void;
  onSurfaceLayout: () => void;
  submenuBackRef: RefObject<(() => boolean) | null>;
};

function clamp(value: number) {
  "worklet";
  return Math.min(1, Math.max(0, value));
}

function estimatedHeight(row: MenuRow) {
  if (row.kind === "separator") return 9;
  if (row.kind === "heading") return 30;
  if (row.kind === "item" && row.action.subtitle) return 58;
  return 44;
}

const placementSpring = {
  damping: 27,
  stiffness: 220,
  mass: 0.8,
};

export function GlassMenuSurface({
  anchor: windowAnchor,
  placementAnchor: windowPlacementAnchor,
  point: windowPoint,
  rows,
  direction,
  width = 250,
  colorScheme,
  interactive,
  progress,
  morphOpacity,
  triggerPress,
  sourceRadius,
  sourceMaterial,
  morphPreview,
  onSelect,
  onDismiss,
  onSurfaceLayout,
  submenuBackRef,
  cornerRadius = 34,
  overlapAnchor = false,
  offset = overlapAnchor ? 0 : 4,
  edgePadding = 16,
  side,
  alignment,
  config,
}: SurfaceProps) {
  const { reduceTransparency, reduceMotion } = useTheme();
  const { colors } = themes[colorScheme];
  const { t } = useTranslation("common");
  const windowInsets = useSafeAreaInsets();
  const window = useWindowDimensions();
  const host = useAnchoredOverlayFrame() ?? { x: 0, y: 0, ...window };
  const anchor = {
    ...windowAnchor,
    x: windowAnchor.x - host.x,
    y: windowAnchor.y - host.y,
  };
  const point = windowPoint && {
    x: windowPoint.x - host.x,
    y: windowPoint.y - host.y,
  };
  const [keyboardTop, setKeyboardTop] = useState(
    () => Keyboard.metrics()?.screenY,
  );
  const [path, setPath] = useState<string[]>([]);
  const [measured, setMeasured] = useState<number>();
  const page = useMemo(() => resolveMenuPage(rows, path), [rows, path]);
  const pageKey = JSON.stringify(page.keys);
  const visibleRows = page.rows;
  const nested = page.keys.length > 0;
  const desiredHeight =
    measured ??
    20 +
      (nested ? 44 : 0) +
      visibleRows.reduce((total, row) => total + estimatedHeight(row), 0);
  const {
    x: targetX,
    y: targetY,
    maxWidth,
    maxHeight,
  } = placeAnchoredOverlay({
    ...anchoredPlacementInHost(
      {
        anchor: windowPlacementAnchor,
        viewport: window,
        insets: windowInsets,
        keyboardTop,
      },
      host,
    ),
    direction,
    offset,
    overlapAnchor,
    edgePadding,
    overlay: { width: Math.max(44, width), height: desiredHeight },
    side: side === "auto" ? undefined : side,
    align: alignment === "auto" ? undefined : alignment,
  });
  const destination = {
    x: targetX,
    y: targetY,
    width: maxWidth,
    height: maxHeight,
  };
  const movingTarget = useSharedValue(destination);
  useLayoutEffect(() => {
    const target = {
      x: targetX,
      y: targetY,
      width: maxWidth,
      height: maxHeight,
    };
    movingTarget.set(
      reduceMotion ? target : withSpring(target, placementSpring),
    );
  }, [maxHeight, maxWidth, movingTarget, reduceMotion, targetX, targetY]);
  const source: GlassShape = {
    ...anchor,
    radius: sourceRadius,
    kind: "continuous",
  };
  const origin = {
    x: Math.min(
      anchor.x + anchor.width,
      Math.max(anchor.x, point?.x ?? anchor.x + anchor.width / 2),
    ),
    y: Math.min(
      anchor.y + anchor.height,
      Math.max(anchor.y, point?.y ?? anchor.y + anchor.height / 2),
    ),
  };
  const material = menuMaterial(colorScheme, destination, config ?? {});
  const jelly = config?.jelly ?? 14;
  const shine = config?.shine ?? 1;
  const choose = useCallback(
    (index: number) => {
      const row = visibleRows[index];
      if (!interactive || row?.kind !== "item" || row.action.disabled) return;
      if (row.action.submenu) {
        setMeasured(undefined);
        setPath([...page.keys, row.key]);
      } else {
        onSelect(row.action, index);
      }
    },
    [interactive, onSelect, page.keys, setMeasured, setPath, visibleRows],
  );
  const pop = useCallback(() => {
    if (!interactive || !nested) return false;
    setMeasured(undefined);
    setPath(page.keys.slice(0, -1));
    return true;
  }, [interactive, nested, page.keys, setMeasured, setPath]);
  useEffect(() => {
    submenuBackRef.current = pop;
    return () => {
      submenuBackRef.current = null;
    };
  }, [pop, submenuBackRef]);
  const dismiss = () => {
    if (!pop()) onDismiss();
  };
  const rowKeys = useMemo(
    () =>
      visibleRows.map((row, index) =>
        interactive && row.kind === "item" && !row.action.disabled
          ? `${pageKey}:${index}:${row.key}`
          : null,
      ),
    [interactive, pageKey, visibleRows],
  );
  const scrollable = desiredHeight > destination.height + 1;
  const {
    gesture,
    leanX,
    leanY,
    light,
    lightStrength,
    onRowLayout,
    onScroll,
    resetScroll,
    plate,
    plateLight,
  } = useMenuDrag({
    rows: rowKeys,
    width: destination.width,
    height: destination.height,
    scrollable,
    reduceMotion,
    onSelect: choose,
    onMove: tapFeedback,
  });
  useEffect(resetScroll, [resetScroll, pageKey]);
  const firstAction = useRef<ComponentRef<typeof View>>(null);
  const firstEnabledIndex = rowKeys.findIndex((key) => key !== null);
  useEffect(() => {
    if (!interactive) return;
    const frame = requestAnimationFrame(() => {
      if (firstAction.current)
        AccessibilityInfo.sendAccessibilityEvent(firstAction.current, "focus");
    });
    return () => cancelAnimationFrame(frame);
  }, [interactive, pageKey]);
  useEffect(() => {
    const show = Keyboard.addListener("keyboardDidShow", (event) =>
      setKeyboardTop(event.endCoordinates.screenY),
    );
    const hide = Keyboard.addListener("keyboardDidHide", () =>
      setKeyboardTop(undefined),
    );
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);

  const baseMaterial = {
    ...sourceMaterial,
    gaussianBlur: material.gaussianBlur,
  };
  const morphGeometry = useDerivedValue(() => {
    const destination = movingTarget.get();
    const frame = progress.get();
    const travel = Math.max(0, frame.travel);
    const t = clamp(travel);
    const side = Math.min(anchor.width, anchor.height);
    const targetX = destination.x + destination.width / 2;
    const targetY = destination.y + destination.height / 2;
    const kick =
      Math.min(1, Math.max(0.5, (destination.height - 60) / 140)) *
      (2 * clamp((origin.y - destination.y) / Math.max(1, destination.height)) -
        1);
    const dragX = Math.tanh(leanX.get() / 260);
    const dragY = Math.tanh(leanY.get() / 260);
    const jellyAmount = (t * jelly) / 14;
    const dx = 21 * dragX * jellyAmount;
    const dy = 21 * dragY * jellyAmount;
    const pullX = Math.abs(dragX);
    const pullY = Math.abs(dragY);
    const stretchX = (16 * pullX - 21 * pullY) * jellyAmount;
    const stretchY = (16 * pullY - 21 * pullX) * jellyAmount;
    const diameter = Math.max(
      1,
      (destination.width * 0.5 * anchor.height) /
        Math.max(1, destination.width, destination.height),
    );
    const seedScale = diameter / Math.max(1, destination.width);
    const scale = Math.max(0.001, seedScale + (1 - seedScale) * travel);
    const growth = point ? Math.min(1.2, travel) : 1;
    const w = Math.max(
      1,
      destination.width * (1 - 0.16 * frame.pinch) * scale + stretchX,
    );
    const h = Math.max(
      1,
      (destination.width + (destination.height - destination.width) * travel) *
        scale +
        stretchY,
    );
    const centerX = origin.x + (targetX - origin.x) * travel * growth + dx;
    const centerY =
      origin.y +
      ((targetY - origin.y) * travel -
        kick * (80 + jelly) * frame.kick * scale) *
        growth +
      dy;
    const radius = Math.max(
      0,
      (destination.width *
        (0.5 + 0.5 * (1 - frame.corner) * t) *
        (1 - frame.corner) +
        cornerRadius * frame.corner) *
        scale,
    );
    const sourceScale = (1 - 0.75 * t) * (1 + triggerPress.get() * 0.065);
    const sourceSize = clamp(frame.sourceSize);
    const sourceWidth =
      (anchor.width + (side - anchor.width) * sourceSize) * sourceScale;
    const sourceHeight =
      (anchor.height + (side - anchor.height) * sourceSize) * sourceScale;
    const keepSource = t < 0.999 || frame.neck > 0.015;
    const lobeX = Math.min(
      destination.x + destination.width - side / 8,
      Math.max(destination.x + side / 8, origin.x * 0.75 + targetX * 0.25),
    );
    const lobeY = Math.min(
      destination.y + destination.height - side / 8,
      Math.max(destination.y + side / 8, origin.y * 0.75 + targetY * 0.25),
    );
    const sourceX = anchor.x + anchor.width / 2;
    const sourceY = anchor.y + anchor.height / 2;
    const sourceLobe = {
      ...source,
      x: sourceX + (lobeX - sourceX) * t - sourceWidth / 2,
      y:
        sourceY +
        (lobeY - sourceY) * t +
        kick * 40 * frame.sourceKick * sourceScale -
        sourceHeight / 2,
      width: sourceWidth,
      height: sourceHeight,
      radius:
        (Math.min(sourceWidth, sourceHeight) / 2) * t + sourceRadius * (1 - t),
    };
    const incoming: GlassShape = {
      ...destination,
      kind: "continuous",
      x: centerX - w / 2,
      y: centerY - h / 2,
      width: w,
      height: h,
      radius,
      radiusY: radius,
    };
    return { sourceLobe, incoming, keepSource };
  });
  const field = useDerivedValue<GlassScene>(() => {
    const { sourceLobe, incoming, keepSource } = morphGeometry.get();
    const { neck } = progress.get();
    const merge = keepSource ? clamp(neck) : 0;
    return {
      shapes: keepSource ? [sourceLobe, incoming] : [incoming],
      mergeSmoothness: 28 * merge,
      fieldSmoothing: 7 * merge,
      materialSmoothness: 10 * merge,
    };
  });
  const scene = useDerivedValue<GlassScene>(() => {
    const destination = movingTarget.get();
    const { incoming } = morphGeometry.get();
    const { travel, lens } = progress.get();
    const t = clamp(travel);
    const blended = interpolateGlassMaterial(baseMaterial, material, t);
    const morphBlur =
      baseMaterial.blurRadius + (1.2 - baseMaterial.blurRadius) * clamp(t * 6);
    const extent = Math.min(incoming.width, incoming.height);
    const lensDepth = 75 * clamp(lens) * Math.min(1, extent / 250);
    const touch = light.get();
    return {
      ...field.get(),
      material: {
        ...blended,
        blurRadius: morphBlur + (material.blurRadius - morphBlur) * t ** 3,
        refractionDepth: Math.max(blended.refractionDepth, lensDepth),
        thickness: Math.max(blended.thickness, Math.min(36, lensDepth)),
      },
      lights: [
        { x: destination.x - 32, y: destination.y - 64, intensity: 0.75 },
        {
          x: destination.x + touch.x,
          y: destination.y + touch.y,
          intensity: clamp(lightStrength.get()) * shine,
        },
      ],
    };
  });
  const foreground = useDerivedValue<GlassScene>(() => {
    const frame = field.get();
    const motion = progress.get();
    const { lens, travel } = motion;
    const distortion = lens > 0.015 ? clamp(lens) : 0;
    return {
      ...frame,
      material: {
        ...glassMaterials.lens,
        blurRadius: menuForegroundBlur(motion),
        lensProfile: 1,
        refractionStrength: -distortion * 1.25,
        refractionDepth: 22,
        thickness: Math.min(16, 3 + clamp(travel) * 13),
        magnification: distortion * 0.12,
        chromaticAberration: 0,
      },
    };
  });
  const foregroundPassthrough = useDerivedValue(() => {
    if (morphOpacity.get() === 0) return true;
    const { travel, rows, lens, blur, neck, kick } = progress.get();
    return (
      travel === 1 &&
      rows === 1 &&
      lens === 0 &&
      blur === 0 &&
      neck === 0 &&
      kick === 0
    );
  });
  const visibility = useAnimatedStyle(() => ({
    opacity: morphOpacity.get(),
  }));
  const zoomDelta = 0.65 - 0.45 * clamp((destination.height - 215) / 305);
  const previewStyle = useAnimatedStyle(() => {
    const { sourceLobe } = morphGeometry.get();
    const { travel, blur } = progress.get();
    const frame = projectMenuContent(
      sourceLobe,
      anchor,
      1 + zoomDelta * clamp(blur),
    );
    return {
      opacity: 1 - clamp(travel),
      transform: [
        { translateX: frame.translateX },
        { translateY: frame.translateY },
        { scaleX: frame.scaleX },
        { scaleY: frame.scaleY },
      ],
    };
  });
  const contentStyle = useAnimatedStyle(() => {
    const { incoming } = morphGeometry.get();
    const { rows, blur, travel } = progress.get();
    const opacity = Math.max(clamp(rows), 0.35 * clamp(travel));
    if (reduceMotion) return { opacity };
    const frame = projectMenuContent(
      reduceTransparency ? movingTarget.get() : incoming,
      destination,
      reduceTransparency ? 1 : 1 + zoomDelta * clamp(blur),
    );
    return {
      opacity,
      transform: [
        { translateX: frame.translateX },
        { translateY: frame.translateY },
        { scaleX: frame.scaleX },
        { scaleY: frame.scaleY },
      ],
    };
  });
  const hasIcons = visibleRows.some(
    (row) => row.kind === "item" && row.action.icon,
  );
  const hasChecks = visibleRows.some(
    (row) => row.kind === "item" && row.action.checked !== undefined,
  );
  const highlight =
    config?.highlightOpacity ?? (colorScheme === "dark" ? 0.19 : 0.12);
  const selected = reduceTransparency
    ? colors.selected
    : colorScheme === "dark"
      ? `rgba(255, 255, 255, ${highlight})`
      : `rgba(25, 38, 63, ${highlight})`;

  if (destination.width <= 0 || destination.height <= 0) return null;
  return (
    <Animated.View
      pointerEvents="box-none"
      onLayout={onSurfaceLayout}
      style={[StyleSheet.absoluteFill, styles.frame, visibility]}
      accessibilityViewIsModal
      onAccessibilityEscape={dismiss}
    >
      <Pressable
        accessible={false}
        importantForAccessibility="no"
        onPress={onDismiss}
        style={StyleSheet.absoluteFill}
      />
      <GlassRenderer
        scene={scene}
        shapeCount={2}
        style={StyleSheet.absoluteFill}
        enabled={!reduceTransparency}
        colorScheme={colorScheme}
        opaqueColor={colors.raised}
      />
      <GlassContentLens
        scene={foreground}
        passthrough={foregroundPassthrough}
        outsideField="clip"
        enabled={!reduceTransparency}
        matteColor={colors.raised}
        pointerEvents="box-none"
        style={StyleSheet.absoluteFill}
      >
        {morphPreview != null && (
          <Animated.View
            accessible={false}
            importantForAccessibility="no-hide-descendants"
            pointerEvents="none"
            style={[
              previewStyle,
              {
                position: "absolute",
                left: anchor.x,
                top: anchor.y,
                width: anchor.width,
                height: anchor.height,
                borderRadius: sourceRadius,
                overflow: "hidden",
              },
            ]}
          >
            {morphPreview}
          </Animated.View>
        )}
        <GestureDetector gesture={gesture}>
          <View
            collapsable={false}
            pointerEvents={interactive ? "box-none" : "none"}
            importantForAccessibility={
              interactive ? "auto" : "no-hide-descendants"
            }
            style={{
              position: "absolute",
              left: destination.x,
              top: destination.y,
              width: destination.width,
              height: destination.height,
            }}
          >
            <Animated.View
              style={[
                styles.body,
                { borderRadius: cornerRadius },
                contentStyle,
              ]}
            >
              <Animated.ScrollView
                key={pageKey}
                bounces={false}
                removeClippedSubviews={false}
                keyboardShouldPersistTaps="handled"
                scrollEnabled={scrollable}
                contentContainerStyle={[styles.rows, { direction }]}
                accessibilityRole="menu"
                onScroll={onScroll}
                scrollEventThrottle={16}
                onContentSizeChange={(_width, height) =>
                  setMeasured(Math.ceil(height))
                }
              >
                <Animated.View
                  pointerEvents="none"
                  style={[styles.plate, { backgroundColor: selected }, plate]}
                >
                  {!reduceTransparency && (
                    <Animated.View style={[styles.plateLight, plateLight]}>
                      <Svg
                        width={menuPlateLightSize}
                        height={menuPlateLightSize}
                      >
                        <Defs>
                          <RadialGradient id="menu-touch-light">
                            <Stop
                              offset={0}
                              stopColor="#fff"
                              stopOpacity={colorScheme === "dark" ? 0.32 : 0.5}
                            />
                            <Stop offset={1} stopColor="#fff" stopOpacity={0} />
                          </RadialGradient>
                        </Defs>
                        <Rect
                          width={menuPlateLightSize}
                          height={menuPlateLightSize}
                          fill="url(#menu-touch-light)"
                        />
                      </Svg>
                    </Animated.View>
                  )}
                </Animated.View>
                {nested && (
                  <Pressable
                    accessibilityRole="menuitem"
                    onPress={pop}
                    style={styles.back}
                  >
                    <Text style={[typography.body, { color: colors.text }]}>
                      {t("back")}
                    </Text>
                  </Pressable>
                )}
                {visibleRows.map((row, index) => {
                  if (row.kind === "separator")
                    return (
                      <View
                        key={row.key}
                        style={[
                          styles.separator,
                          { backgroundColor: colors.line },
                        ]}
                      />
                    );
                  if (row.kind === "content")
                    return (
                      <View key={row.key} style={styles.custom}>
                        {typeof row.content === "string" ||
                        typeof row.content === "number" ? (
                          <Text style={{ color: colors.text }}>
                            {row.content}
                          </Text>
                        ) : (
                          row.content
                        )}
                      </View>
                    );
                  if (row.kind === "heading")
                    return (
                      <View key={row.key} style={styles.heading}>
                        <Text
                          accessibilityRole="header"
                          style={[typography.caption, { color: colors.muted }]}
                        >
                          {row.title}
                        </Text>
                      </View>
                    );
                  const action = row.action;
                  const ink = action.destructive ? colors.danger : colors.text;
                  const icon =
                    typeof action.icon === "function"
                      ? action.icon({ color: ink })
                      : action.icon;
                  const rowKey = rowKeys[index];
                  return (
                    <Pressable
                      key={row.key}
                      ref={
                        index === firstEnabledIndex ? firstAction : undefined
                      }
                      onLayout={({ nativeEvent }) => {
                        if (rowKey) onRowLayout(rowKey, nativeEvent.layout);
                      }}
                      accessibilityRole={action.role ?? "menuitem"}
                      accessibilityState={{
                        disabled: action.disabled,
                        checked: action.checked,
                      }}
                      disabled={action.disabled}
                      onPress={() => choose(index)}
                      style={({ pressed }) => [
                        styles.row,
                        action.subtitle && styles.subtitleRow,
                        action.disabled && styles.disabled,
                        pressed && { backgroundColor: selected },
                      ]}
                      focusable={!action.disabled}
                    >
                      {hasChecks && (
                        <View
                          style={styles.check}
                          importantForAccessibility="no-hide-descendants"
                        >
                          {action.checked && (
                            <Icon name="check" color={ink} size={16} />
                          )}
                        </View>
                      )}
                      {hasIcons && <View style={styles.icon}>{icon}</View>}
                      <View style={styles.copy}>
                        <Text style={[styles.title, { color: ink }]}>
                          {action.title}
                        </Text>
                        {action.subtitle && (
                          <Text
                            style={[
                              typography.caption,
                              { color: colors.muted },
                            ]}
                          >
                            {action.subtitle}
                          </Text>
                        )}
                      </View>
                      {action.accessory}
                      {action.submenu && (
                        <Text
                          accessible={false}
                          style={{ color: colors.muted }}
                        >
                          {direction === "rtl" ? "‹" : "›"}
                        </Text>
                      )}
                    </Pressable>
                  );
                })}
              </Animated.ScrollView>
            </Animated.View>
          </View>
        </GestureDetector>
      </GlassContentLens>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  frame: { direction: "ltr" },
  body: { flex: 1, overflow: "hidden" },
  rows: { paddingVertical: 10, position: "relative" },
  plate: {
    position: "absolute",
    left: menuPlateInset,
    right: menuPlateInset,
    overflow: "hidden",
  },
  plateLight: { position: "absolute", top: 0, left: 0 },
  back: { minHeight: 44, justifyContent: "center", paddingHorizontal: 16 },
  row: {
    minHeight: 44,
    paddingHorizontal: 16,
    paddingVertical: 7,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  subtitleRow: { minHeight: 58 },
  title: { fontSize: 17, lineHeight: 23 },
  check: { width: 18, alignItems: "center" },
  icon: {
    width: 20,
    minHeight: 20,
    alignItems: "center",
    justifyContent: "center",
  },
  copy: { flex: 1, gap: 1 },
  disabled: { opacity: 0.38 },
  heading: { minHeight: 30, justifyContent: "center", paddingHorizontal: 16 },
  separator: {
    height: StyleSheet.hairlineWidth,
    marginHorizontal: 16,
    marginVertical: 4,
  },
  custom: { paddingHorizontal: 16 },
});
