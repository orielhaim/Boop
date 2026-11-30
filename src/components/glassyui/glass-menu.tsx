import {
  Children,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentRef,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import {
  AccessibilityInfo,
  AppState,
  I18nManager,
  Pressable,
  StyleSheet,
  View,
  useWindowDimensions,
  type GestureResponderEvent,
  type PressableProps,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { NavigationContext } from "expo-router/build/react-navigation/core/NavigationContext";
import { IsFocusedContext } from "expo-router/build/react-navigation/core/useIsFocused";
import {
  GlassBackdropScopeProvider,
  resolveGlassMaterial,
  useGlassBackdropScope,
  type GlassMaterialInput,
} from "react-native-liquid-engine";
import Animated, {
  cancelAnimation,
  Easing,
  useDerivedValue,
  useAnimatedStyle,
  useSharedValue,
  type SharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN, scheduleOnUI } from "react-native-worklets";
import { radius, useTheme } from "@/theme";
import { GlassMenuSurface } from "./glass-menu-surface";
import { useAnchoredOverlay, type AnchoredRect } from "./lib/anchored-overlay";
import {
  isMenuPart,
  menuRows,
  MenuCheckboxItem,
  MenuContent,
  MenuGroup,
  MenuItem,
  MenuItemIcon,
  MenuItemIndicator,
  MenuItemSubtitle,
  MenuItemTitle,
  MenuLabel,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  type MenuAction,
} from "./lib/menu-items";
import {
  createMenuMorph,
  menuMorphSettleTime,
  readMenuMorph,
  type MenuMorph,
} from "./lib/menu-morph";
import { useControllableState } from "./lib/use-controllable-state";

export type { GlassMenuConfig, GlassMenuEntry } from "./lib/menu-items";
export type GlassMenuRect = AnchoredRect;
export type GlassMenuSelectEvent = { id: string; index: number; title: string };
export type GlassMenuHandle = {
  open: (rectangle?: GlassMenuRect) => void;
  close: () => void;
};

type NativeAnchor = ComponentRef<typeof View>;
type AnchorPoint = Pick<GlassMenuRect, "x" | "y">;
type TriggerOptions = {
  glass: boolean;
  radius: number;
  material?: GlassMaterialInput;
  morphPreview?: ReactNode;
  focus?: RefObject<NativeAnchor | null>;
};
type AnchorRequest = {
  node?: NativeAnchor | null;
  point?: AnchorPoint;
  rectangle?: GlassMenuRect;
};
type MenuPlacement = {
  anchor: GlassMenuRect;
  point?: AnchorPoint;
  closeAnchor?: GlassMenuRect;
};
type MenuTriggerProps = {
  glass?: boolean;
  cornerRadius?: number;
  material?: GlassMaterialInput;
  morphPreview?: ReactNode;
  openOnPress?: boolean;
  openOn?: "press" | "longPress";
  origin?: "anchor" | "touch";
  accessibilityLabel?: string;
  style?: StyleProp<ViewStyle>;
  children?: ReactNode;
};
type MenuRootProps = {
  colorScheme?: "auto" | "light" | "dark";
  open?: boolean;
  defaultOpen?: boolean;
  onSelect?: (event: GlassMenuSelectEvent) => void;
  onOpenChange?: (open: boolean) => void;
  ref?: Ref<GlassMenuHandle>;
  children?: ReactNode;
};
type MenuContextValue = {
  register: (node: NativeAnchor | null, options: TriggerOptions) => void;
  openFrom: (node?: NativeAnchor | null, point?: AnchorPoint) => void;
  open: boolean;
  morphOpacity: Readonly<Pick<SharedValue<number>, "get">>;
  swellTrigger: (pressed: boolean) => void;
  triggerPress: SharedValue<number>;
};
const MenuContext = createContext<MenuContextValue | null>(null);

function useMenu() {
  const context = useContext(MenuContext);
  if (!context) throw new Error("GlassMenu triggers require GlassMenu");
  return context;
}

function eventPoint({ nativeEvent: { pageX, pageY } }: GestureResponderEvent) {
  return { x: pageX, y: pageY };
}

function MenuTrigger({
  glass = true,
  cornerRadius = radius.round,
  material,
  morphPreview,
  openOnPress = true,
  openOn = "press",
  origin = "anchor",
  accessibilityLabel,
  style,
  children,
}: MenuTriggerProps) {
  const { register, openFrom, open, morphOpacity, swellTrigger, triggerPress } =
    useMenu();
  const focus = useRef<NativeAnchor>(null);
  const opacity = StyleSheet.flatten(style)?.opacity ?? 1;
  const swell = useAnimatedStyle(() => ({
    opacity: opacity * (1 - morphOpacity.get()),
    transform: [{ scale: 1 + triggerPress.get() * 0.065 }],
  }));
  const ref = useCallback(
    (node: NativeAnchor | null) => {
      register(node, {
        glass,
        radius: cornerRadius,
        material,
        morphPreview,
        focus,
      });
    },
    [cornerRadius, glass, material, morphPreview, register],
  );
  const content = (
    <Animated.View ref={ref} collapsable={false} style={[style, swell]}>
      {children}
    </Animated.View>
  );
  if (!openOnPress) return content;
  const activate = (event: GestureResponderEvent) =>
    openFrom(undefined, origin === "touch" ? eventPoint(event) : undefined);
  return (
    <Pressable
      ref={focus}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ expanded: open }}
      onPressIn={() => swellTrigger(true)}
      onPressOut={() => swellTrigger(false)}
      onPress={openOn === "press" ? activate : undefined}
      onLongPress={openOn === "longPress" ? activate : undefined}
      accessibilityActions={
        openOn === "longPress" ? [{ name: "activate" }] : undefined
      }
      onAccessibilityAction={
        openOn === "longPress" ? () => openFrom() : undefined
      }
    >
      {content}
    </Pressable>
  );
}

function MenuTriggerButton({
  onPress,
  onLongPress,
  onPressIn,
  onPressOut,
  openOn = "press",
  origin = "touch",
  ...props
}: PressableProps & {
  openOn?: "press" | "longPress";
  origin?: "anchor" | "touch";
}) {
  const { open, openFrom, swellTrigger } = useMenu();
  const ref = useRef<NativeAnchor>(null);
  const activate = (event: GestureResponderEvent) =>
    openFrom(ref.current, origin === "touch" ? eventPoint(event) : undefined);
  return (
    <Pressable
      {...props}
      ref={ref}
      accessibilityRole={props.accessibilityRole ?? "button"}
      accessibilityState={{ ...props.accessibilityState, expanded: open }}
      onPressIn={(event) => {
        onPressIn?.(event);
        swellTrigger(true);
      }}
      onPressOut={(event) => {
        onPressOut?.(event);
        swellTrigger(false);
      }}
      onPress={(event) => {
        onPress?.(event);
        if (openOn === "press") activate(event);
      }}
      onLongPress={(event) => {
        onLongPress?.(event);
        if (openOn === "longPress") activate(event);
      }}
      accessibilityActions={
        openOn === "longPress"
          ? [{ name: "activate" }]
          : props.accessibilityActions
      }
      onAccessibilityAction={
        openOn === "longPress"
          ? () => openFrom(ref.current)
          : props.onAccessibilityAction
      }
    />
  );
}

function GlassMenuRoot({
  colorScheme = "auto",
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  onSelect,
  ref,
  children,
}: MenuRootProps) {
  const { theme, reduceMotion } = useTheme();
  const scheme = colorScheme === "auto" ? theme : colorScheme;
  const overlay = useAnchoredOverlay();
  const scope = useGlassBackdropScope();
  const navigation = useContext(NavigationContext);
  const focused = useContext(IsFocusedContext) ?? true;
  const [foreground, setForeground] = useState(
    () => AppState.currentState === "active" || AppState.currentState === null,
  );
  const allowed = foreground && focused && (navigation?.isFocused() ?? true);
  const key = useId();
  const [trigger, setTrigger] = useState<NativeAnchor | null>(null);
  const options = useRef<TriggerOptions>({ glass: true, radius: radius.round });
  const focusTarget = useRef<NativeAnchor | null>(null);
  const focusFrame = useRef<number | null>(null);
  const submenuBack = useRef<(() => boolean) | null>(null);
  const [open, setOpen] = useControllableState(
    controlledOpen,
    defaultOpen,
    onOpenChange,
  );
  const [request, setRequest] = useState<AnchorRequest>({});
  const [placement, setPlacement] = useState<MenuPlacement | null>(null);
  const [surfaceReady, setSurfaceReady] = useState(false);
  const onSurfaceLayout = useCallback(() => setSurfaceReady(true), []);
  const transition = useRef(0);
  const { width, height } = useWindowDimensions();
  const morph = useSharedValue<MenuMorph | null>(null);
  const clock = useSharedValue(0);
  const restingOpen = useSharedValue(false);
  const triggerPress = useSharedValue(0);
  const swellTrigger = useCallback(
    (pressed: boolean) => {
      triggerPress.set(
        reduceMotion
          ? 0
          : withSpring(Number(pressed), {
              stiffness: ((2 * Math.PI) / 0.45) ** 2,
              damping: (2 * 0.5 * 2 * Math.PI) / 0.45,
              mass: 1,
            }),
      );
    },
    [reduceMotion, triggerPress],
  );
  const progress = useDerivedValue(() =>
    readMenuMorph(morph.get(), clock.get(), restingOpen.get()),
  );
  const morphOpacity = useDerivedValue(() =>
    Math.min(1, Math.max(0, progress.get().overlay)),
  );
  const parts = Children.toArray(children);
  const marker = parts.find((part) => isMenuPart(part, MenuContent));
  const menu = marker?.props;
  const hasMenu = menu !== undefined;

  const register = useCallback(
    (node: NativeAnchor | null, next: TriggerOptions) => {
      if (node) options.current = next;
      setTrigger(node);
    },
    [],
  );
  const close = useCallback(() => {
    if (open) setOpen(false);
  }, [open, setOpen]);
  const back = useCallback(() => {
    if (!submenuBack.current?.()) close();
  }, [close]);
  const openFrom = useCallback(
    (node?: NativeAnchor | null, point?: AnchorPoint) => {
      if (!allowed) return;
      setRequest({ node, point });
      if (!open) setOpen(true);
    },
    [allowed, open, setOpen],
  );

  useImperativeHandle(
    ref,
    () => ({
      open: (rectangle) => {
        if (!rectangle) {
          openFrom();
        } else if (allowed && validAnchor(rectangle)) {
          setRequest({ rectangle });
          if (!open) setOpen(true);
        }
      },
      close,
    }),
    [allowed, close, open, openFrom, setOpen],
  );

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) =>
      setForeground(state === "active"),
    );
    return () => subscription.remove();
  }, []);
  useEffect(
    () => () => {
      transition.current += 1;
      overlay.dismiss(key);
      if (focusFrame.current !== null) cancelAnimationFrame(focusFrame.current);
    },
    [key, overlay],
  );

  useEffect(() => {
    if (!open || !allowed || !hasMenu) return;
    if (focusFrame.current !== null) {
      cancelAnimationFrame(focusFrame.current);
      focusFrame.current = null;
    }
    const source = trigger ?? request.node;
    focusTarget.current =
      request.node ?? options.current.focus?.current ?? source ?? null;
    if (request.rectangle) {
      const anchor = request.rectangle;
      const frame = requestAnimationFrame(() => setPlacement({ anchor }));
      return () => cancelAnimationFrame(frame);
    }
    if (!source) return;
    let live = true;
    source.measureInWindow((x, y, width, height) => {
      const anchor = { x, y, width, height };
      if (!live || !validAnchor(anchor)) return;
      if (request.node && request.node !== source && !request.point) {
        request.node.measureInWindow((x, y, width, height) => {
          if (live)
            setPlacement({
              anchor,
              point: { x: x + width / 2, y: y + height / 2 },
            });
        });
      } else {
        setPlacement({ anchor, point: request.point });
      }
    });
    return () => {
      live = false;
    };
  }, [allowed, hasMenu, height, open, request, trigger, width]);

  const speed = Math.min(4, Math.max(0.2, menu?.config?.speed ?? 1));
  const damping = menu?.config?.damping;
  const present = placement !== null;
  const hasAnchor = Boolean(request.rectangle ?? trigger ?? request.node);
  const waitingForCloseAnchor =
    !open &&
    allowed &&
    surfaceReady &&
    !reduceMotion &&
    !request.rectangle &&
    present &&
    !placement.closeAnchor &&
    hasAnchor;
  useEffect(() => {
    const source = trigger ?? request.node;
    if (!waitingForCloseAnchor || !source) return;
    let live = true;
    const finish = (anchor?: GlassMenuRect) => {
      if (!live) return;
      live = false;
      setPlacement((current) => {
        if (!current) return current;
        return {
          ...current,
          closeAnchor: anchor && validAnchor(anchor) ? anchor : current.anchor,
        };
      });
    };
    const timeout = setTimeout(finish, 80);
    source.measureInWindow((x, y, width, height) => {
      clearTimeout(timeout);
      finish({ x, y, width, height });
    });
    return () => {
      live = false;
      clearTimeout(timeout);
    };
  }, [request.node, trigger, waitingForCloseAnchor]);

  useEffect(() => {
    if (!present) return;
    const run = ++transition.current;
    const finish = (restoreFocus: boolean) => {
      if (transition.current !== run) return;
      overlay.dismiss(key);
      setSurfaceReady(false);
      setPlacement(null);
      if (restoreFocus) {
        const target = focusTarget.current;
        focusFrame.current = requestAnimationFrame(() => {
          focusFrame.current = null;
          if (target) AccessibilityInfo.sendAccessibilityEvent(target, "focus");
        });
      }
    };
    if (!allowed || !hasAnchor || !hasMenu) {
      cancelAnimation(clock);
      morph.set(null);
      restingOpen.set(false);
      finish(false);
      close();
      return;
    }
    if (!surfaceReady) {
      if (!open) finish(true);
      return;
    }
    if (waitingForCloseAnchor) return;
    if (reduceMotion) {
      cancelAnimation(clock);
      morph.set(null);
      restingOpen.set(open);
      if (!open) finish(true);
      return;
    }
    scheduleOnUI(() => {
      "worklet";
      const previous = morph.get();
      const next = createMenuMorph(
        open,
        speed,
        damping,
        previous,
        clock.get(),
        restingOpen.get(),
      );
      morph.set(next);
      clock.set(0);
      const duration = menuMorphSettleTime(next);
      clock.set(
        withTiming(
          duration,
          { duration: duration * 1000, easing: Easing.linear },
          (finished) => {
            if (!finished) return;
            restingOpen.set(open);
            morph.set(null);
            if (!open) scheduleOnRN(finish, true);
          },
        ),
      );
    });
    return () => {
      transition.current += 1;
    };
  }, [
    allowed,
    clock,
    close,
    damping,
    hasAnchor,
    hasMenu,
    key,
    morph,
    open,
    overlay,
    present,
    reduceMotion,
    restingOpen,
    speed,
    surfaceReady,
    waitingForCloseAnchor,
  ]);

  useLayoutEffect(() => {
    if (!placement || !menu || !allowed) return;
    const source = options.current;
    const anchor = open
      ? placement.anchor
      : (placement.closeAnchor ?? placement.anchor);
    const point = placement.point && {
      x: placement.point.x + anchor.x - placement.anchor.x,
      y: placement.point.y + anchor.y - placement.anchor.y,
    };
    const { scope: wrap, ...surface } = menu;
    const rows = menuRows(menu);
    const select = (action: MenuAction, index: number) => {
      if (!open || action.disabled) return;
      if (!action.keepOpen) close();
      action.onSelect?.();
      onSelect?.({ id: action.id, index, title: action.title });
    };
    overlay.show(
      key,
      <GlassMenuSurface
        {...surface}
        anchor={anchor}
        placementAnchor={placement.anchor}
        point={point}
        rows={rows}
        direction={menu.direction ?? (I18nManager.isRTL ? "rtl" : "ltr")}
        colorScheme={scheme}
        progress={progress}
        morphOpacity={morphOpacity}
        triggerPress={triggerPress}
        sourceRadius={source.radius}
        sourceMaterial={{
          ...resolveGlassMaterial(source.material ?? "liquid"),
          opacity: source.glass ? 1 : 0,
        }}
        morphPreview={source.morphPreview}
        interactive={open}
        onSelect={select}
        onDismiss={close}
        onSurfaceLayout={onSurfaceLayout}
        submenuBackRef={submenuBack}
      />,
      (node) => (
        <GlassBackdropScopeProvider scope={scope}>
          {wrap ? wrap(node) : node}
        </GlassBackdropScopeProvider>
      ),
      back,
    );
  }, [
    allowed,
    back,
    close,
    key,
    menu,
    morphOpacity,
    onSurfaceLayout,
    onSelect,
    open,
    overlay,
    placement,
    progress,
    scheme,
    scope,
    triggerPress,
  ]);

  const context = {
    register,
    openFrom,
    open,
    morphOpacity,
    swellTrigger,
    triggerPress,
  };
  return (
    <MenuContext.Provider value={context}>
      {parts.filter((part) => !isMenuPart(part, MenuContent))}
    </MenuContext.Provider>
  );
}

function validAnchor({ x, y, width, height }: GlassMenuRect) {
  return (
    [x, y, width, height].every(Number.isFinite) && width > 0 && height > 0
  );
}

export const GlassMenu = Object.assign(GlassMenuRoot, {
  Trigger: MenuTrigger,
  TriggerButton: MenuTriggerButton,
  Content: MenuContent,
  Item: MenuItem,
  ItemTitle: MenuItemTitle,
  ItemSubtitle: MenuItemSubtitle,
  ItemIcon: MenuItemIcon,
  ItemIndicator: MenuItemIndicator,
  CheckboxItem: MenuCheckboxItem,
  RadioGroup: MenuRadioGroup,
  RadioItem: MenuRadioItem,
  Group: MenuGroup,
  Label: MenuLabel,
  Separator: MenuSeparator,
});
