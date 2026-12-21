import {
  installOnUIRuntime,
  requireNativeView,
  requireOptionalNativeModule,
  useReleasingSharedObject,
  type SharedObject,
} from "expo";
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
  useAnimatedReaction,
  useAnimatedProps,
  useAnimatedStyle,
  useDerivedValue,
  type SharedValue,
} from "react-native-reanimated";
import { getUIRuntimeHolder, isUIRuntime } from "react-native-worklets";
import {
  MAX_GLASS_SHAPES,
  packGlassEffects,
  packScene,
  packSceneOptics,
  shapeCorners,
  type GlassScene,
} from "./geometry";
import { packProjection, type GlassProjection } from "./morph";
import { resolveGlassMaterial, type GlassMaterialInput } from "./material";

const moduleName = "LiquidGlassEngine";
interface OpticsProps extends ViewProps {
  frameChannel?: number;
  sourceId?: string;
  captureEnabled?: boolean;
  coatingProgress?: number;
  refractContent?: boolean;
  clipContent?: boolean;
  effects?: number[];
  projectionSource?: string;
  projectContent?: boolean;
  projection?: number[];
  backdropBlurRadius?: number;
  opaqueColor?: number;
  geometry?: number[];
  optics?: number[];
}

type FrameWriter = {
  write(
    geometry: number[],
    optics: number[],
    effects: number[],
    projection: number[],
    blur: number,
    coating: number,
  ): void;
};
type ChannelClass = new () => InstanceType<SharedObject> & {
  __expo_shared_object_id__: number;
};
let channelClass: ChannelClass | null | undefined;
function getChannelClass() {
  if (channelClass !== undefined) return channelClass;
  const native = requireOptionalNativeModule<{
    GlassFrameChannel?: ChannelClass;
  }>(moduleName);
  if (!native?.GlassFrameChannel) return null;
  try {
    installOnUIRuntime(getUIRuntimeHolder());
    channelClass = native.GlassFrameChannel;
  } catch {
    channelClass = null;
  }
  return channelClass;
}

// Expo SDK 58 installs SharedObject proxies in the worklet runtime. Resolve
// once per mounted renderer. A stock animated-props path remains available
// to hosts that built Expo Modules without the optional worklet integration.
function resolveFrameWriter(id: number): FrameWriter | null {
  "worklet";
  if (!id || !isUIRuntime()) return null;
  const runtime = globalThis as unknown as {
    expo?: {
      SharedObject?: { __resolveInWorklet?: (key: number) => FrameWriter };
    };
  };
  try {
    const writer = runtime.expo?.SharedObject?.__resolveInWorklet?.(id);
    return writer?.write ? writer : null;
  } catch {
    return null;
  }
}

type FrameProps = {
  geometry: number[];
  optics: number[];
  effects: number[];
  projection?: number[];
  coatingProgress: number;
  backdropBlurRadius: number;
};

function ProjectingView({
  Renderer,
  Channel,
  samples,
  ...props
}: OpticsProps & {
  Renderer: ReturnType<typeof registerAndroidViews>["OpticsView"];
  Channel: ChannelClass;
  samples: Pick<SharedValue<FrameProps>, "get">;
}) {
  const channel = useReleasingSharedObject(() => new Channel(), [Channel]);
  const id = channel.__expo_shared_object_id__;
  const writer = useDerivedValue(() => resolveFrameWriter(id));
  const fallback = useAnimatedProps(() => (writer.get() ? {} : samples.get()));
  useAnimatedReaction(
    () => (writer.get() ? samples.get() : null),
    (frame) => {
      if (!frame?.projection) return;
      writer
        .get()
        ?.write(
          frame.geometry,
          frame.optics,
          frame.effects,
          frame.projection,
          frame.backdropBlurRadius,
          frame.coatingProgress,
        );
    },
  );
  return <Renderer {...props} frameChannel={id} animatedProps={fallback} />;
}

function registerAndroidViews() {
  return {
    BackdropView: requireNativeView<
      ViewProps & {
        sourceId?: string;
        projectable?: boolean;
        trackPosition?: boolean;
        onAnchorChange?: (event: { nativeEvent: { visible: boolean } }) => void;
      }
    >(moduleName, "GlassBackdropView"),
    OpticsView: Animated.createAnimatedComponent(
      requireNativeView<OpticsProps>(moduleName, "GlassOpticsView"),
    ),
  };
}

let androidViews: ReturnType<typeof registerAndroidViews> | undefined;

function getAndroidViews() {
  if (Platform.OS !== "android") return;
  if (androidViews) return androidViews;
  // A lookup while the JS bundle is loading can precede Expo's native registry.
  // Only retain successful registration so mounting a screen can recover.
  const module = requireOptionalNativeModule<{
    supportsRecordedBackdrop: boolean;
  }>(moduleName);
  if (module?.supportsRecordedBackdrop) {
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
      maxShapes: MAX_GLASS_SHAPES,
      customOptics: true,
      translucent: true,
    } as const;
  if (systemGlass)
    return {
      backend: "ios-system",
      maxShapes: MAX_GLASS_SHAPES,
      customOptics: false,
      translucent: false,
    } as const;
  return {
    backend: "opaque",
    maxShapes: MAX_GLASS_SHAPES,
    customOptics: false,
    translucent: false,
  } as const;
}

interface BackdropScope {
  id: string;
  active: boolean;
}

const BackdropContext = createContext<BackdropScope | null>(null);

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
  const scopeId = sourceId ?? id;
  const scopeActive = active && foreground && (parent?.active ?? true);
  const scope = useMemo(
    () => ({ id: scopeId, active: scopeActive }),
    [scopeId, scopeActive],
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

/** Lend just this subtree to a projection in the same window. No recording at rest. */
export function GlassAnchor({
  sourceId,
  tracking = false,
  onPositionChange,
  ...props
}: ViewProps & {
  sourceId: string;
  tracking?: boolean;
  onPositionChange?: (visible: boolean) => void;
}) {
  const Anchor = getAndroidViews()?.BackdropView;
  const active = useGlassSceneEnabled(true);
  if (!Anchor) return <View {...props} />;
  return (
    <Anchor
      {...props}
      sourceId={active ? sourceId : undefined}
      projectable={active}
      trackPosition={tracking}
      onAnchorChange={
        tracking ? (e) => onPositionChange?.(e.nativeEvent.visible) : undefined
      }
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
  /** Android rendering strategy. Optical glass samples the surrounding GlassBackdrop. */
  mode?: GlassRenderingMode;
  /** Android Gaussian prefilter in layout points, applied before the optical field. */
  backdropBlurRadius?: number;
  colorScheme?: "auto" | "light" | "dark";
  systemStyle?: "clear" | "regular";
  systemTint?: string;
  systemSpacing?: number;
  /** Children are laid out in destination coordinates and projected through the first shape. */
  projection?: {
    /** Lend source artwork only when the new surface replaces that control. */
    sourceId?: string;
    frame: Readonly<Pick<SharedValue<GlassProjection>, "get">>;
    children: ReactNode;
  };
}

export type GlassRenderingMode = "optical" | "translucent";

export interface GlassContentLensProps extends ViewProps {
  scene: GlassRendererProps["scene"];
  material?: GlassMaterialInput;
  /** Color behind the content, used to composite the separated color channels. */
  matteColor?: string;
  enabled?: boolean;
  clipToScene?: boolean;
}

/** Refract the live pixels of a view subtree in place. Coordinates are local to this view. */
export function GlassContentLens({
  scene,
  material = "lens",
  matteColor = "#ffffff",
  enabled = true,
  clipToScene = false,
  ...props
}: GlassContentLensProps) {
  const OpticsView = getAndroidViews()?.OpticsView;
  const active = useGlassSceneEnabled(enabled);
  const resolved = useMemo(() => resolveGlassMaterial(material), [material]);
  const color = processColor(matteColor);
  const animatedProps = useAnimatedProps(() => {
    const frame = scene.get();
    return {
      geometry: packScene(frame),
      optics: packSceneOptics(frame, resolved),
      effects: packGlassEffects(frame),
      backdropBlurRadius: frame.foregroundBlurRadius ?? 0,
    };
  });
  if (!OpticsView) return <View {...props} />;
  return (
    <OpticsView
      {...props}
      captureEnabled={active}
      refractContent
      clipContent={clipToScene}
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
  mode = "optical",
  backdropBlurRadius,
  colorScheme = "auto",
  systemStyle = "regular",
  systemTint,
  systemSpacing,
  projection,
  ...viewProps
}: GlassRendererProps) {
  const OpticsView = getAndroidViews()?.OpticsView;
  const source = useContext(BackdropContext);
  const active = enabled && (source?.active ?? true);
  const material = useMemo(() => resolveGlassMaterial(input), [input]);
  const projectionFrame = projection?.frame;
  const canProject = !!(
    projection &&
    active &&
    OpticsView &&
    source &&
    mode === "optical"
  );
  const Channel = canProject ? getChannelClass() : null;
  const direct = !!Channel;
  const samples = useDerivedValue<FrameProps>(() => {
    const frame = scene.get();
    return {
      coatingProgress:
        mode === "translucent" ? 1 : (frame.coatingProgress ?? 0),
      geometry: packScene(frame),
      optics: packSceneOptics(frame, material),
      effects: packGlassEffects(frame),
      backdropBlurRadius:
        mode === "optical"
          ? (frame.backdropBlurRadius ?? backdropBlurRadius ?? 0)
          : 0,
      ...(canProject && projectionFrame
        ? { projection: packProjection(projectionFrame.get()) }
        : {}),
    };
  });
  const animatedProps = useAnimatedProps(() => (direct ? {} : samples.get()));
  const fallback = {
    ...viewProps,
    pointerEvents: "none",
    accessible: false,
    importantForAccessibility: "no-hide-descendants",
  } as const;
  if (
    OpticsView &&
    (source || mode === "translucent") &&
    (!projection || canProject)
  ) {
    const color = processColor(opaqueColor);
    const props: OpticsProps = {
      ...fallback,
      sourceId: mode === "optical" ? source?.id : undefined,
      projectContent: !!projection,
      projectionSource: projection?.sourceId,
      pointerEvents: projection ? "box-none" : "none",
      importantForAccessibility: projection ? "auto" : "no-hide-descendants",
      captureEnabled: active,
      opaqueColor: typeof color === "number" ? color : undefined,
      children: projection?.children,
    };
    return Channel ? (
      <ProjectingView
        {...props}
        Renderer={OpticsView}
        Channel={Channel}
        samples={samples}
      />
    ) : (
      <OpticsView {...props} animatedProps={animatedProps} />
    );
  }

  const native = systemGlass && active && mode === "optical";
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
  const background =
    native && shapeCount > 1 ? (
      <SystemContainer {...fallback} spacing={systemSpacing}>
        {shapes}
      </SystemContainer>
    ) : (
      <View {...fallback}>{shapes}</View>
    );
  if (!projection) return background;
  return (
    <>
      {background}
      <ProjectedContent
        scene={scene}
        frame={projection.frame}
        style={viewProps.style}
      >
        {projection.children}
      </ProjectedContent>
    </>
  );
}

function ProjectedContent({
  scene,
  frame,
  style,
  children,
}: {
  scene: GlassRendererProps["scene"];
  frame: NonNullable<GlassRendererProps["projection"]>["frame"];
  style: ViewProps["style"];
  children: ReactNode;
}) {
  const pose = useAnimatedStyle(() => {
    const body = scene.get().shapes[0];
    if (!body) return { opacity: 0 };
    const { destination, opacity, zoom } = frame.get();
    const sx = body.width / Math.max(1, destination.width);
    const sy = body.height / Math.max(1, destination.height);
    return {
      opacity,
      left: body.x,
      top: body.y,
      width: body.width,
      height: body.height,
      borderRadius: shapeCorners(body)[0],
      transform: [{ scale: 1 + (zoom - 1) * Math.min(sx, sy) * 0.08 }],
    };
  });
  const layout = useAnimatedStyle(() => {
    const body = scene.get().shapes[0];
    if (!body) return { opacity: 0 };
    const { destination: d, zoom } = frame.get();
    const sx = (body.width * zoom) / Math.max(1, d.width);
    const sy = (body.height * zoom) / Math.max(1, d.height);
    return {
      opacity: 1,
      transform: [
        { translateX: body.width / 2 - (d.x + d.width / 2) * sx },
        { translateY: body.height / 2 - (d.y + d.height / 2) * sy },
        { scaleX: sx },
        { scaleY: sy },
      ],
    };
  });
  return (
    <View style={style} pointerEvents="box-none">
      <Animated.View pointerEvents="box-none" style={[styles.shape, pose]}>
        <Animated.View pointerEvents="box-none" style={[styles.plane, layout]}>
          {children}
        </Animated.View>
      </Animated.View>
    </View>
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
  shape?: Pick<GlassScene["shapes"][number], "radius" | "kind">;
  material?: GlassMaterialInput;
  opaqueColor?: string;
  enabled?: boolean;
  mode?: GlassRenderingMode;
  colorScheme?: GlassRendererProps["colorScheme"];
  systemStyle?: GlassRendererProps["systemStyle"];
  systemTint?: string;
}

export function GlassSurface({
  shape = { radius: 22, kind: "roundedRect" },
  material,
  opaqueColor,
  enabled,
  mode,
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
        mode={mode}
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
  plane: {
    ...StyleSheet.absoluteFill,
    transformOrigin: "top left",
    overflow: "visible",
  },
});
