import { requireNativeView, requireOptionalNativeModule } from "expo";
import {
  GlassContainer as SystemContainer,
  GlassView,
  isGlassEffectAPIAvailable,
  isLiquidGlassAvailable,
} from "expo-glass-effect";
import {
  createContext,
  useContext,
  useId,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type Ref,
  type ComponentRef,
} from "react";
import {
  AppState,
  Platform,
  processColor,
  StyleSheet,
  View,
  type ViewProps,
} from "react-native";
import Animated, {
  useAnimatedProps,
  useAnimatedStyle,
  useDerivedValue,
  type SharedValue,
} from "react-native-reanimated";
import {
  MAX_GLASS_SHAPES,
  packScene,
  packSceneOptics,
  shapeCorners,
  type GlassScene,
} from "./geometry";
import { resolveGlassMaterial, type GlassMaterialInput } from "./material";

const moduleName = "LiquidGlassEngine";
interface OpticsProps extends ViewProps {
  touchMode?: ViewProps["pointerEvents"];
  sourceId?: string;
  captureEnabled?: boolean;
  sampleWindow?: boolean;
  refractContent?: boolean;
  clipContent?: boolean;
  contentPassthrough?: boolean;
  opaqueColor?: number;
  geometry?: number[];
  optics?: number[];
}

function registerAndroidViews() {
  return {
    BackdropView: requireNativeView<ViewProps & { sourceId?: string }>(
      moduleName,
      "GlassBackdropView",
    ),
    OpticsView: Animated.createAnimatedComponent(
      requireNativeView<OpticsProps>(moduleName, "GlassOpticsView"),
    ),
  };
}

let androidViews: ReturnType<typeof registerAndroidViews> | undefined;
const androidPackingVersion = 2;

function getAndroidModule() {
  // A lookup while the JS bundle is loading can precede Expo's native registry.
  // Only retain successful registration so mounting a screen can recover.
  return requireOptionalNativeModule<{
    supportsRecordedBackdrop: boolean;
    packingVersion?: number;
  }>(moduleName);
}

function getAndroidViews() {
  if (Platform.OS !== "android") return;
  if (androidViews) return androidViews;
  const module = getAndroidModule();
  if (
    module?.supportsRecordedBackdrop &&
    module.packingVersion === androidPackingVersion
  ) {
    androidViews = registerAndroidViews();
  }
  return androidViews;
}

function hasSystemGlass() {
  if (Platform.OS !== "ios") return false;
  try {
    return isGlassEffectAPIAvailable() && isLiquidGlassAvailable();
  } catch {
    return false;
  }
}

const systemGlass = hasSystemGlass();
const AnimatedSystemGlass = systemGlass
  ? Animated.createAnimatedComponent(GlassView)
  : null;

export function getGlassCapabilities() {
  if (getAndroidViews())
    return {
      backend: "android-render-node",
      packingVersion: androidPackingVersion,
      maxShapes: MAX_GLASS_SHAPES,
      customOptics: true,
      gaussianFields: true,
      anisotropicCorners: true,
      foregroundRefraction: true,
      foregroundFieldMask: true,
    } as const;
  if (systemGlass)
    return {
      backend: "ios-system",
      maxShapes: MAX_GLASS_SHAPES,
      customOptics: false,
      gaussianFields: false,
      anisotropicCorners: false,
      foregroundRefraction: false,
      foregroundFieldMask: false,
    } as const;
  const androidModule = Platform.OS === "android" ? getAndroidModule() : null;
  const fallbackReason =
    Platform.OS !== "android"
      ? "system-glass-unavailable"
      : !androidModule
        ? "android-module-unavailable"
        : androidModule.packingVersion !== androidPackingVersion
          ? "packing-version-mismatch"
          : "recorded-backdrop-unavailable";
  return {
    backend: "opaque",
    packingVersion: androidModule?.packingVersion ?? null,
    fallbackReason,
    maxShapes: MAX_GLASS_SHAPES,
    customOptics: false,
    gaussianFields: false,
    anisotropicCorners: false,
    foregroundRefraction: false,
    foregroundFieldMask: false,
  } as const;
}

interface BackdropScope {
  id: string;
  active: boolean;
}

const BackdropContext = createContext<BackdropScope | null>(null);

export function useGlassBackdropScope() {
  return useContext(BackdropContext);
}

export function GlassBackdropScopeProvider({
  scope,
  children,
}: {
  scope: BackdropScope | null;
  children: ReactNode;
}) {
  const parent = useGlassBackdropScope();
  const value = useMemo(
    () =>
      scope && { ...scope, active: scope.active && (parent?.active ?? true) },
    [scope, parent?.active],
  );
  return (
    <BackdropContext.Provider value={value}>
      {children}
    </BackdropContext.Provider>
  );
}

function subscribeToAppState(notify: () => void) {
  const subscription = AppState.addEventListener("change", notify);
  return () => subscription.remove();
}

function isForeground() {
  return AppState.currentState === "active" || AppState.currentState === null;
}

export function useGlassSceneEnabled(enabled: boolean) {
  const scope = useContext(BackdropContext);
  return enabled && (scope?.active ?? true);
}

export function GlassProvider({
  children,
  active = true,
  sourceId,
}: {
  children: ReactNode;
  active?: boolean;
  /** Lets controls outside the source subtree sample the same window-local backdrop. */
  sourceId?: string;
}) {
  const parent = useContext(BackdropContext);
  const id = useId();
  const foreground = useSyncExternalStore(
    subscribeToAppState,
    isForeground,
    isForeground,
  );
  const scopedId = sourceId ?? id;
  const enabled = active && foreground && (parent?.active ?? true);
  const scope = useMemo(
    () => ({ id: scopedId, active: enabled }),
    [scopedId, enabled],
  );
  return (
    <BackdropContext.Provider value={scope}>
      {children}
    </BackdropContext.Provider>
  );
}

/** Render one source per scope. A named source can be sampled across React subtrees. */
export function GlassBackdrop({
  sourceId,
  ...props
}: ViewProps & { sourceId?: string }) {
  const backdrop = useContext(BackdropContext);
  const BackdropView = getAndroidViews()?.BackdropView;
  const id = sourceId ?? backdrop?.id;
  if (!BackdropView || !id) return <View {...props} />;
  return (
    <BackdropView
      {...props}
      sourceId={backdrop?.active === false ? undefined : id}
    />
  );
}

export interface GlassRendererProps extends Pick<
  ViewProps,
  "style" | "testID"
> {
  /** Local layout points. Give the renderer a box that contains its entire scene. */
  scene: Readonly<Pick<SharedValue<GlassScene>, "value" | "get">>;
  /** The number of animated shape slots used by the system-glass and opaque backends. */
  shapeCount: number;
  material?: GlassMaterialInput;
  opaqueColor?: string;
  enabled?: boolean;
  /** Window sampling is explicit. Android falls back to the named source where unavailable. */
  backdrop?: "source" | "window";
  colorScheme?: "auto" | "light" | "dark";
  systemStyle?: "clear" | "regular";
  systemTint?: string;
  systemSpacing?: number;
}

export interface GlassContentLensProps extends ViewProps {
  scene: GlassRendererProps["scene"];
  material?: GlassMaterialInput;
  /** Color behind the content, used to composite the separated color channels. */
  matteColor?: string;
  enabled?: boolean;
  outsideField?: "preserve" | "clip";
  /** Skip the optical pass when the caller already clips and positions the children. */
  passthrough?: Readonly<Pick<SharedValue<boolean>, "get">>;
}

/** Refract the live pixels of a view subtree in place. Coordinates are local to this view. */
export function GlassContentLens({
  scene,
  material = "lens",
  matteColor = "#ffffff",
  enabled = true,
  outsideField = "preserve",
  passthrough,
  pointerEvents,
  ...props
}: GlassContentLensProps) {
  const OpticsView = getAndroidViews()?.OpticsView;
  const active = useGlassSceneEnabled(enabled);
  const resolved = resolveGlassMaterial(material);
  const color = processColor(matteColor);
  const animatedProps = useAnimatedProps<OpticsProps>(() => {
    if (passthrough?.get()) return { contentPassthrough: true };
    const frame = scene.get();
    return {
      contentPassthrough: false,
      geometry: packScene(frame),
      optics: packSceneOptics(frame, resolved),
    };
  });
  if (!OpticsView) return <View {...props} pointerEvents={pointerEvents} />;
  return (
    <OpticsView
      {...props}
      touchMode={pointerEvents}
      captureEnabled={active}
      refractContent
      clipContent={outsideField === "clip"}
      opaqueColor={typeof color === "number" ? color : undefined}
      animatedProps={animatedProps}
    />
  );
}

export function GlassRenderer({
  scene,
  shapeCount,
  material: input = "regular",
  opaqueColor = "#202228",
  enabled = true,
  backdrop = "source",
  colorScheme = "auto",
  systemStyle = "regular",
  systemTint,
  systemSpacing,
  ...viewProps
}: GlassRendererProps) {
  const OpticsView = getAndroidViews()?.OpticsView;
  const source = useContext(BackdropContext);
  const active = enabled && (source?.active ?? true);
  const material = resolveGlassMaterial(input);
  const animatedProps = useAnimatedProps(() => {
    const frame = scene.get();
    return {
      geometry: packScene(frame),
      optics: packSceneOptics(frame, material),
    };
  });
  const fallback = {
    ...viewProps,
    pointerEvents: "none",
    accessible: false,
    importantForAccessibility: "no-hide-descendants",
  } as const;
  if (OpticsView && (source || backdrop === "window")) {
    const color = processColor(opaqueColor);
    return (
      <OpticsView
        {...fallback}
        touchMode="none"
        sourceId={source?.id}
        captureEnabled={active}
        sampleWindow={backdrop === "window"}
        opaqueColor={typeof color === "number" ? color : undefined}
        animatedProps={animatedProps}
      />
    );
  }

  const native = systemGlass && active;
  const shapes = Array.from(
    { length: Math.min(MAX_GLASS_SHAPES, shapeCount) },
    (_, index) => (
      <ShapeLayer
        key={index}
        index={index}
        scene={scene}
        native={native}
        color={opaqueColor}
        colorScheme={colorScheme}
        effect={systemStyle}
        tint={systemTint}
      />
    ),
  );
  return native && shapeCount > 1 ? (
    <SystemContainer {...fallback} spacing={systemSpacing}>
      {shapes}
    </SystemContainer>
  ) : (
    <View {...fallback}>{shapes}</View>
  );
}

function ShapeLayer({
  index,
  scene,
  native,
  color,
  colorScheme,
  effect,
  tint,
}: {
  index: number;
  scene: GlassRendererProps["scene"];
  native: boolean;
  color: string;
  colorScheme: GlassRendererProps["colorScheme"];
  effect: GlassRendererProps["systemStyle"];
  tint: string | undefined;
}) {
  const style = useAnimatedStyle(() => {
    const shape = scene.get().shapes[index];
    if (!shape) return { width: 0, height: 0, opacity: 0 };
    const [topLeft, topRight, bottomRight, bottomLeft] = shapeCorners(shape);
    return {
      left: shape.x,
      top: shape.y,
      width: shape.width,
      height: shape.height,
      opacity: 1,
      borderTopLeftRadius: topLeft,
      borderTopRightRadius: topRight,
      borderBottomRightRadius: bottomRight,
      borderBottomLeftRadius: bottomLeft,
      borderRadius: Math.min(topLeft, topRight, bottomRight, bottomLeft),
      borderCurve: shape.kind === "continuous" ? "continuous" : "circular",
      transform: [{ rotate: `${shape.rotation ?? 0}rad` }],
    };
  });
  if (native && AnimatedSystemGlass) {
    return (
      <AnimatedSystemGlass
        glassEffectStyle={effect}
        colorScheme={colorScheme}
        tintColor={tint}
        pointerEvents="none"
        style={[styles.shape, style]}
      />
    );
  }
  return (
    <Animated.View
      pointerEvents="none"
      style={[styles.shape, style, { backgroundColor: color }]}
    />
  );
}

export interface GlassSurfaceProps extends ViewProps {
  ref?: Ref<ComponentRef<typeof View>>;
  shape?: Pick<GlassScene["shapes"][number], "radius" | "radiusY" | "kind">;
  material?: GlassMaterialInput;
  opaqueColor?: string;
  enabled?: boolean;
  backdrop?: GlassRendererProps["backdrop"];
  colorScheme?: GlassRendererProps["colorScheme"];
  systemStyle?: GlassRendererProps["systemStyle"];
  systemTint?: string;
}

export function GlassSurface({
  shape = { radius: 22, kind: "roundedRect" },
  material,
  opaqueColor,
  enabled,
  backdrop,
  colorScheme,
  systemStyle,
  systemTint,
  children,
  onLayout,
  ...props
}: GlassSurfaceProps) {
  const [size, setSize] = useState({ width: 0, height: 0 });
  const scene = useDerivedValue<GlassScene>(() => ({
    shapes: [{ ...shape, ...size, x: 0, y: 0 }],
  }));
  return (
    <View
      {...props}
      onLayout={(event) => {
        const { width, height } = event.nativeEvent.layout;
        setSize((current) =>
          current.width === width && current.height === height
            ? current
            : { width, height },
        );
        onLayout?.(event);
      }}
    >
      <GlassRenderer
        style={StyleSheet.absoluteFill}
        scene={scene}
        shapeCount={1}
        material={material}
        opaqueColor={opaqueColor}
        enabled={enabled}
        backdrop={backdrop}
        colorScheme={colorScheme}
        systemStyle={systemStyle}
        systemTint={systemTint}
      />
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  shape: { position: "absolute", overflow: "hidden" },
});
