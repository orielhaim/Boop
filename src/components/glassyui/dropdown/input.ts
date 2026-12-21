import { useMemo } from "react";
import { Gesture } from "react-native-gesture-handler";
import { useSharedValue, withSpring } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import type { WindowView } from "./host";
import { springConfig, type GlassBox } from "react-native-liquid-engine";
import { tapFeedback } from "@/components/ui/tap-feedback";
import { rowAt, type HitRow } from "./layout";

interface Anchor extends GlassBox {
  hitX: number;
  hitY: number;
  stageX: number;
  stageY: number;
  stageWidth: number;
  stageHeight: number;
}
interface Panel {
  body: GlassBox;
  height: number;
  rows: readonly HitRow[];
  page: string;
}
const pressSpring = springConfig(0.33, 0.62);
const glide = springConfig(0.143, 0.85);
const fade = springConfig(0.145, 1);
const follow = springConfig(0.15, 0.78);
const bounce = springConfig(0.42, 0.54);

export function useDropdownInput(
  trigger: WindowView,
  stage: WindowView,
  reduced: boolean,
  select: (index: number, page: string) => void,
  request: (open: boolean) => void,
  visualAnchor?: WindowView,
) {
  const anchor = useSharedValue<Anchor | null>(null);
  const panel = useSharedValue<Panel | null>(null);
  const scroll = useSharedValue(0);
  const pressure = useSharedValue(0);
  const glow = useSharedValue(0);
  const lightX = useSharedValue(0);
  const lightY = useSharedValue(0);
  const dx = useSharedValue(0);
  const dy = useSharedValue(0);
  const pressOrigin = useSharedValue({ x: 0, y: 0, page: "" });
  const hover = useSharedValue(-1);
  const previous = useSharedValue(-1);
  const plateTop = useSharedValue(0);
  const plateHeight = useSharedValue(0);
  const plateAlpha = useSharedValue(0);
  const scrubbing = useSharedValue(false);

  return useMemo(() => {
    const measureAnchor = () => {
      // Read both native boxes in the same Fabric commit. GestureDetector
      // may replace its own child's ref, so the owner measures a stable parent.
      const hit = trigger.current?.getBoundingClientRect();
      const a = visualAnchor
        ? visualAnchor.current?.getBoundingClientRect()
        : hit;
      const host = stage.current?.getBoundingClientRect();
      if (
        !a ||
        !hit ||
        !host ||
        a.width <= 0 ||
        a.height <= 0 ||
        host.width <= 0 ||
        host.height <= 0
      ) {
        anchor.set(null);
        return false;
      }
      const next = {
        hitX: hit.x - host.x,
        hitY: hit.y - host.y,
        x: a.x - host.x,
        y: a.y - host.y,
        width: a.width,
        height: a.height,
        stageX: host.x,
        stageY: host.y,
        stageWidth: host.width,
        stageHeight: host.height,
      };
      anchor.set(next);
      return true;
    };
    const highlight = (x: number, y: number) => {
      "worklet";
      const layout = panel.get();
      if (!layout) return -1;
      const index = rowAt(
        layout.rows,
        layout.body,
        layout.height,
        scroll.get(),
        x,
        y,
      );
      if (index === hover.get()) return index;
      hover.set(index);
      if (index >= 0) {
        const row = layout.rows[index];
        const last = previous.get();
        const animate = !reduced && last >= 0;
        if (last >= 0 && index !== last) scheduleOnRN(tapFeedback);
        previous.set(index);
        plateTop.set(animate ? withSpring(row.top, glide) : row.top);
        plateHeight.set(animate ? withSpring(row.height, glide) : row.height);
      }
      plateAlpha.set(
        reduced ? Number(index >= 0) : withSpring(Number(index >= 0), fade),
      );
      return index;
    };
    const down = (absoluteX: number, absoluteY: number, source: boolean) => {
      "worklet";
      const loc = anchor.get();
      const x = absoluteX - (loc?.stageX ?? 0);
      const y = absoluteY - (loc?.stageY ?? 0);
      pressOrigin.set({ x, y, page: source ? "" : (panel.get()?.page ?? "") });
      previous.set(-1);
      lightX.set(x);
      lightY.set(y);
      pressure.set(reduced ? 0 : withSpring(1, pressSpring));
      glow.set(reduced ? 1 : withSpring(1, fade));
      if (!source) highlight(x, y);
    };
    const move = (absoluteX: number, absoluteY: number, source: boolean) => {
      "worklet";
      const loc = anchor.get();
      if (!loc) return;
      const x = absoluteX - loc.stageX;
      const y = absoluteY - loc.stageY;
      const start = pressOrigin.get();
      lightX.set(reduced ? x : withSpring(x, follow));
      lightY.set(reduced ? y : withSpring(y, follow));
      if (!reduced) {
        const gain = source ? 0.48 : 1;
        dx.set(withSpring((x - start.x) * gain, follow));
        dy.set(withSpring((y - start.y) * gain, follow));
      }
      highlight(x, y);
    };
    const release = () => {
      "worklet";
      scrubbing.set(false);
      hover.set(-1);
      previous.set(-1);
      plateAlpha.set(reduced ? 0 : withSpring(0, fade));
      pressure.set(reduced ? 0 : withSpring(0, pressSpring));
      glow.set(
        reduced ? 0 : withSpring(0, { ...fade, stiffness: 380, damping: 36 }),
      );
      dx.set(reduced ? 0 : withSpring(0, bounce));
      dy.set(reduced ? 0 : withSpring(0, bounce));
    };
    const commit = (absoluteX: number, absoluteY: number, source: boolean) => {
      "worklet";
      const loc = anchor.get();
      const layout = panel.get();
      if (loc && layout && (source || pressOrigin.get().page === layout.page)) {
        const x = absoluteX - loc.stageX;
        const y = absoluteY - loc.stageY;
        const start = pressOrigin.get();
        // An overlapping panel may have formed over a stationary fingertip.
        // Releasing the long press only opens it until the user actually drags.
        if (source && Math.hypot(x - start.x, y - start.y) <= 12) {
          release();
          return;
        }
        const index = highlight(x, y);
        if (index >= 0) scheduleOnRN(select, index, layout.page);
        else if (source) scheduleOnRN(request, false);
      }
      release();
    };
    return {
      anchor,
      measureAnchor,
      panel,
      scroll,
      pressure,
      glow,
      lightX,
      lightY,
      dx,
      dy,
      plateTop,
      plateHeight,
      plateAlpha,
      scrubbing,
      down,
      move,
      commit,
      release,
      request,
    };
  }, [
    anchor,
    dx,
    dy,
    glow,
    hover,
    lightX,
    lightY,
    panel,
    plateAlpha,
    plateHeight,
    plateTop,
    pressOrigin,
    pressure,
    previous,
    reduced,
    request,
    scroll,
    scrubbing,
    select,
    stage,
    trigger,
    visualAnchor,
  ]);
}

export type DropdownInput = ReturnType<typeof useDropdownInput>;

export function useDropdownGesture(
  input: DropdownInput,
  source: boolean,
  scrollable: boolean,
  disabled: boolean,
) {
  return useMemo(() => {
    const { down, move, commit, release, request, scrubbing } = input;
    // Scrolling wins if the user moves before the hold. Once a hold starts,
    // keep ownership of the same finger all the way from the trigger to a row.
    const pan = Gesture.Pan()
      .enabled(!disabled)
      .maxPointers(1)
      .minDistance(source || scrollable ? 12 : 2)
      .activateAfterLongPress(source || scrollable ? 170 : 0)
      .onStart(() => {
        scrubbing.set(true);
        if (source) scheduleOnRN(request, true);
      })
      .onUpdate((event) => move(event.absoluteX, event.absoluteY, source))
      .onEnd((event, success) => {
        if (success) commit(event.absoluteX, event.absoluteY, source);
      })
      .onFinalize((_event, success) => {
        if (success || !scrubbing.get()) return;
        release();
        if (source) scheduleOnRN(request, false);
      });
    const tap = Gesture.Tap()
      .enabled(!disabled)
      .maxDistance(12)
      .onBegin((event) => down(event.absoluteX, event.absoluteY, source))
      .onEnd((event, success) => {
        if (!success) return;
        if (source) {
          scheduleOnRN(request, true);
        } else commit(event.absoluteX, event.absoluteY, false);
      })
      .onFinalize(() => {
        if (!scrubbing.get()) release();
      });
    return Gesture.Race(pan, tap);
  }, [disabled, input, scrollable, source]);
}
