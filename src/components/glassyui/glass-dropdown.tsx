import {
  Children,
  Fragment,
  isValidElement,
  useCallback,
  useContext,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
  type ComponentRef,
  type ReactNode,
  type Ref,
} from "react";
import {
  AccessibilityInfo,
  AppState,
  Platform,
  Pressable,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { IsFocusedContext } from "expo-router/build/react-navigation/core/useIsFocused";
import { NavigationContext } from "expo-router/build/react-navigation/core/NavigationContext";
import { GestureDetector } from "react-native-gesture-handler";
import Animated, {
  useAnimatedStyle,
  withTiming,
} from "react-native-reanimated";
import {
  GlassAnchor,
  getGlassCapabilities,
  useGlassSceneEnabled,
  type GlassMorphTuning,
} from "react-native-liquid-engine";
import { StyleSheet } from "react-native-unistyles";
import { scheduleOnUI } from "react-native-worklets";
import { useTranslation } from "react-i18next";
import type { IconName } from "@/components/ui/icon";
import { DialogAccessContext } from "@/components/ui/dialog-context";
import { useGlassTheme } from "./glass-provider";
import { useControllableState } from "./lib/use-controllable-state";
import { useLayerPresence } from "./lib/modal-layer";
import { DropdownHostContext, type WindowView } from "./dropdown/host";
import { useDropdownGesture, useDropdownInput } from "./dropdown/input";
import { DropdownSurface } from "./dropdown/surface";
import type { DropdownAlignment, DropdownPlacement } from "./dropdown/layout";

export interface GlassDropdownHandle {
  open(): void;
  close(): void;
  toggle(): void;
}

export interface GlassDropdownProps {
  children: ReactNode;
  ref?: Ref<GlassDropdownHandle>;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  disabled?: boolean;
  /** Override logical direction for an embedded preview. */
  rtl?: boolean;
  reduceMotion?: boolean;
  reduceTransparency?: boolean;
}

export interface DropdownTriggerProps {
  children: ReactElement;
  /** Use the visual sub-control as the origin, keeping the entire row tappable. */
  anchorRef?: WindowView;
  accessibilityLabel?: string;
  accessibilityValue?: string;
  /** Manual mode preserves the child's own tap, long press and accessibility actions. */
  activation?: "press" | "manual";
  style?: StyleProp<ViewStyle>;
  cornerRadius?: number;
  /** Set false for artwork without a resting glass surface. */
  glass?: boolean;
  testID?: string;
}

export interface DropdownContentProps {
  children: ReactNode;
  minWidth?: number;
  maxWidth?: number;
  alignment?: DropdownAlignment;
  placement?: DropdownPlacement;
  gap?: number;
  tuning?: GlassMorphTuning;
}
type ActionProps = {
  icon?: IconName;
  subtitle?: string;
  disabled?: boolean;
  destructive?: boolean;
  checked?: boolean;
  selected?: boolean;
  accessibilityLabel?: string;
};
export type DropdownItemProps = ActionProps & {
  children: string;
  keepOpen?: boolean;
  onSelect: () => void;
};
export type DropdownSubmenuProps = ActionProps & {
  label: string;
  children: ReactNode;
};
export type MenuEntry =
  | (ActionProps & {
      key: string;
      label: string;
      keepOpen?: boolean;
      onSelect?: () => void;
      submenu?: MenuEntry[];
      back?: boolean;
      separator?: false;
    })
  | { key: string; separator: true };

function Trigger(_props: DropdownTriggerProps) {
  return null;
}
function Content(_props: DropdownContentProps) {
  return null;
}
function Item(_props: DropdownItemProps) {
  return null;
}
function Submenu(_props: DropdownSubmenuProps) {
  return null;
}
function Separator() {
  return null;
}

function elements(children: ReactNode): ReactElement[] {
  return Children.toArray(children).flatMap((child) => {
    if (!isValidElement(child)) return [];
    if (
      child.type === Fragment &&
      isValidElement<{ children: ReactNode }>(child)
    )
      return elements(child.props.children);
    return [child];
  });
}

function entries(children: ReactNode): MenuEntry[] {
  return elements(children).map((child, i) => {
    const key = String(child.key ?? i);
    if (child.type === Separator) return { key, separator: true };
    if (child.type === Submenu && isValidElement<DropdownSubmenuProps>(child)) {
      const { children, ...props } = child.props;
      const submenu = entries(children);
      return {
        ...props,
        key,
        submenu,
        disabled: props.disabled || submenu.length === 0,
      };
    }
    if (child.type === Item && isValidElement<DropdownItemProps>(child)) {
      const { children: label, ...props } = child.props;
      return { ...props, key, label };
    }
    throw new Error(
      "GlassDropdown.Content accepts Item, Submenu and Separator children.",
    );
  });
}

function pageRows(
  items: MenuEntry[],
  path: string[],
  back: string,
): MenuEntry[] {
  let result = items;
  for (const key of path) {
    const entry = result.find((item) => item.key === key);
    if (!entry || entry.separator || !entry.submenu || entry.disabled)
      return [];
    result = entry.submenu;
  }
  return path.length
    ? [{ key: "back", label: back, back: true }, ...result]
    : result;
}

function Root({
  children,
  ref,
  open: controlled,
  defaultOpen = false,
  onOpenChange,
  disabled = false,
  rtl,
  reduceMotion,
  reduceTransparency,
}: GlassDropdownProps) {
  const parts = useMemo(() => {
    const nodes = elements(children);
    const trigger = nodes.find((node) => node.type === Trigger);
    const content = nodes.find((node) => node.type === Content);
    if (
      nodes.length !== 2 ||
      !isValidElement<DropdownTriggerProps>(trigger) ||
      !isValidElement<DropdownContentProps>(content)
    ) {
      throw new Error("GlassDropdown requires one Trigger and one Content.");
    }
    return {
      trigger: trigger.props,
      content: content.props,
      items: entries(content.props.children),
    };
  }, [children]);
  const { trigger, content, items } = parts;
  const host = useContext(DropdownHostContext);
  if (!host) throw new Error("GlassDropdown requires a window DialogBoundary.");
  const owner = useId();
  const sourceId = "glass-anchor-" + owner;
  const access = useContext(DialogAccessContext);
  const allowed = useSyncExternalStore(access.subscribe, access.read);
  const focused = useContext(IsFocusedContext) ?? true;
  const navigation = useContext(NavigationContext);
  const { colors, preferences } = useGlassTheme();
  const { i18n, t } = useTranslation("common");
  const direction = rtl ?? i18n.dir() === "rtl";
  const reduced = preferences.reduceMotion || Boolean(reduceMotion);
  const authorized = useGlassSceneEnabled(true);
  const opaque =
    !authorized ||
    preferences.reduceTransparency ||
    Boolean(reduceTransparency);
  const [opened, setOpen] = useControllableState(
    controlled,
    defaultOpen,
    onOpenChange,
  );
  const [suspended, setSuspended] = useState(false);
  const [path, setPath] = useState<string[]>([]);
  const enabled = allowed && focused && !disabled && items.length > 0;
  const open = enabled && opened && !suspended;
  const [retained, hide] = useLayerPresence(
    open,
    reduced || !enabled || suspended,
  );
  const present = retained && enabled && !suspended;
  if (!opened && suspended) setSuspended(false);
  if (!present && path.length) setPath([]);
  const anchor = useRef<ComponentRef<typeof View>>(null);
  const current = useRef({ open, enabled, setOpen, opened });
  const requested = useRef<boolean | null>(null);
  const isControlled = controlled !== undefined;
  const rows = useMemo(
    () => pageRows(items, path, t("back")),
    [items, path, t],
  );
  const page = JSON.stringify([
    path,
    rows.map((entry) =>
      entry.separator
        ? [entry.key]
        : [
            entry.key,
            entry.label,
            entry.subtitle,
            entry.icon,
            !!entry.submenu,
            entry.checked !== undefined || entry.selected !== undefined,
          ],
    ),
  ]);
  const depth = path.length;
  const activeRows = useRef({ page, rows, depth });

  useLayoutEffect(() => {
    current.current = { open, enabled, setOpen, opened };
    requested.current = null;
    activeRows.current = { page, rows, depth };
  }, [depth, enabled, open, opened, page, rows, setOpen]);

  const canPresent = useCallback(
    () =>
      current.current.enabled &&
      access.read() &&
      (navigation?.isFocused() ?? true) &&
      AppState.currentState !== "background" &&
      AppState.currentState !== "inactive",
    [access, navigation],
  );
  const request = useCallback(
    (next: boolean) => {
      if (next && !canPresent()) return;
      // Consecutive imperative calls can arrive before React commits either
      // one. Compare against the pending intent, then let controlled props win.
      if ((requested.current ?? current.current.open) === next) return;
      requested.current = next;
      if (isControlled)
        queueMicrotask(() => {
          requested.current = null;
        });
      setSuspended(false);
      current.current.setOpen(next);
    },
    [canPresent, isControlled],
  );
  const back = useCallback(() => {
    if (!current.current.open) return;
    if (activeRows.current.depth > 0)
      setPath((previous) => previous.slice(0, -1));
    else request(false);
  }, [request]);
  const select = useCallback(
    (index: number, key: string) => {
      if (
        !canPresent() ||
        !current.current.open ||
        requested.current === false ||
        activeRows.current.page !== key ||
        host.read()?.owner !== owner
      )
        return;
      const row = activeRows.current.rows[index];
      if (!row || row.separator || row.disabled) return;
      if (row.back) back();
      else if (row.submenu) setPath((previous) => [...previous, row.key]);
      else {
        if (!row.keepOpen) request(false);
        row.onSelect?.();
      }
    },
    [back, canPresent, host, owner, request],
  );
  const input = useDropdownInput(
    anchor,
    host.stage,
    reduced,
    select,
    request,
    trigger.anchorRef,
  );
  const replacesTrigger = content.placement === "overlap" && !trigger.anchorRef;
  const {
    measureAnchor,
    release,
    glow,
    pressure,
    lightX,
    lightY,
    anchor: location,
  } = input;
  const manual = trigger.activation === "manual";
  const gesture = useDropdownGesture(input, true, false, !enabled || manual);
  const revoke = useCallback(() => {
    host.remove(owner);
    setSuspended(true);
    hide();
    setPath([]);
    scheduleOnUI(release);
    if (current.current.opened) current.current.setOpen(false);
  }, [hide, host, owner, release]);
  const rest = useCallback(
    (expanded: boolean) => {
      if (expanded || current.current.open || host.read()?.owner !== owner)
        return;
      host.remove(owner);
      hide();
      setPath([]);
      const node = anchor.current;
      if (node && canPresent())
        AccessibilityInfo.sendAccessibilityEvent(node, "focus");
    },
    [anchor, canPresent, hide, host, owner],
  );

  useImperativeHandle(
    ref,
    () => ({
      open: () => request(true),
      close: () => request(false),
      toggle: () => request(!(requested.current ?? current.current.open)),
    }),
    [request],
  );

  useLayoutEffect(() => {
    if (opened && !suspended && (!enabled || !rows.length || !canPresent())) {
      host.remove(owner);
      const id = requestAnimationFrame(revoke);
      return () => cancelAnimationFrame(id);
    }
    if (open) {
      measureAnchor();
    } else if (present) {
      scheduleOnUI(release);
    }
  }, [
    canPresent,
    enabled,
    host,
    measureAnchor,
    open,
    opened,
    owner,
    present,
    release,
    revoke,
    rows.length,
    suspended,
  ]);

  useEffect(() => {
    if (!present) return;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active") revoke();
    });
    return () => subscription.remove();
  }, [present, revoke]);
  useLayoutEffect(
    () => () => {
      host.remove(owner);
    },
    [host, owner],
  );
  useLayoutEffect(() => {
    if (!present) {
      host.remove(owner);
      return;
    }
    host.present({
      owner,
      open,
      back,
      revoke,
      content: (
        <DropdownSurface
          key={owner}
          sourceId={replacesTrigger ? sourceId : undefined}
          input={input}
          open={open}
          rows={rows}
          page={page}
          content={content}
          triggerRadius={trigger.cornerRadius}
          glass={trigger.glass !== false}
          rtl={direction}
          reduced={reduced}
          opaque={opaque}
          onRest={rest}
          onInvalid={revoke}
          onSelect={select}
          onBack={back}
        />
      ),
    });
  }, [
    back,
    content,
    direction,
    host,
    input,
    opaque,
    open,
    owner,
    page,
    present,
    reduced,
    rest,
    replacesTrigger,
    revoke,
    rows,
    select,
    sourceId,
    trigger.cornerRadius,
    trigger.glass,
  ]);

  const nativeProjection =
    getGlassCapabilities().backend === "android-render-node" && !opaque;
  const subControl = !!trigger.anchorRef;
  const swell = useAnimatedStyle(() => {
    const height = location.get()?.height ?? 44;
    const scale = subControl
      ? 1
      : 1 + (pressure.get() * 3.6) / Math.max(30, height);
    return {
      opacity:
        !replacesTrigger || nativeProjection
          ? 1
          : reduced
            ? Number(!open)
            : withTiming(open ? 0 : 1, { duration: open ? 120 : 240 }),
      transform: [{ scale }],
    };
  });
  const shine = useAnimatedStyle(() => {
    const pos = location.get();
    return {
      opacity: glow.get() * 0.32,
      transform: [
        { translateX: lightX.get() - (pos?.hitX ?? 0) - 66 },
        { translateY: lightY.get() - (pos?.hitY ?? 0) - 66 },
      ],
    };
  });
  const refresh = useCallback(
    (visible = true) => {
      if (!visible && present) revoke();
      else if (visible) measureAnchor();
    },
    [measureAnchor, present, revoke],
  );

  const child = trigger.children;
  if (manual) {
    return (
      <View
        ref={anchor}
        collapsable={false}
        style={trigger.style}
        onLayout={() => refresh()}
      >
        <Animated.View style={swell}>
          <GlassAnchor
            sourceId={sourceId}
            tracking={present}
            onPositionChange={refresh}
          >
            {child}
          </GlassAnchor>
        </Animated.View>
      </View>
    );
  }
  const label =
    trigger.accessibilityLabel ??
    (isValidElement<{ accessibilityLabel?: string }>(child)
      ? child.props.accessibilityLabel
      : undefined);
  return (
    <View
      ref={anchor}
      collapsable={false}
      style={[styles.trigger, trigger.style]}
      onLayout={() => refresh()}
    >
      <GestureDetector gesture={gesture}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={label}
          accessibilityValue={
            trigger.accessibilityValue
              ? { text: trigger.accessibilityValue }
              : undefined
          }
          accessibilityState={{ disabled: !enabled, expanded: open }}
          disabled={!enabled}
          testID={trigger.testID}
          onPress={(event) => {
            if (
              Platform.OS === "web" ||
              !event.nativeEvent.changedTouches?.length
            )
              request(true);
          }}
        >
          <Animated.View
            style={swell}
            pointerEvents="none"
            accessibilityElementsHidden={!!label}
            importantForAccessibility={label ? "no-hide-descendants" : "auto"}
          >
            <GlassAnchor
              sourceId={sourceId}
              tracking={present}
              onPositionChange={refresh}
            >
              {child}
              <View
                pointerEvents="none"
                style={[
                  styles.mask,
                  { borderRadius: trigger.cornerRadius ?? 999 },
                ]}
              >
                <Animated.View
                  style={[
                    styles.shine,
                    { backgroundColor: colors.rimHighlight },
                    shine,
                  ]}
                />
              </View>
            </GlassAnchor>
          </Animated.View>
        </Pressable>
      </GestureDetector>
    </View>
  );
}

const styles = StyleSheet.create({
  trigger: { alignSelf: "flex-start" },
  mask: { ...StyleSheet.absoluteFill, overflow: "hidden" },
  shine: {
    position: "absolute",
    left: 0,
    top: 0,
    width: 132,
    height: 132,
    borderRadius: 66,
    experimental_backgroundImage:
      "radial-gradient(circle, rgba(255,255,255,0.64) 0%, rgba(255,255,255,0) 70%)",
  },
});

export const GlassDropdown = Object.assign(Root, {
  Trigger,
  Content,
  Item,
  Separator,
  Submenu,
});
