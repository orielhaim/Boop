import { expect, test } from "bun:test";
import {
  advanceGlassSpring,
  glassResistance,
  glassSpringTrack,
  glassTravel,
  sampleGlassTravel,
  restingGlassMotion,
  retargetGlassMotion,
  sampleGlassMotion,
  sampleGlassTrack,
  type GlassTransition,
} from "../src/motion";
import { morphGlass } from "../src/morph";
import { packGlassEffects, packScene } from "../src/geometry";

test("tapping and retargeting preserve the moving surface's position and speed", () => {
  const spring = { response: 0.315, dampingRatio: 0.935 };
  const start = { value: 0, velocity: 0 };
  const first = glassTravel(start, 1, spring);
  for (let n = 0; n < 54; n++) {
    const state = sampleGlassTravel(first, n / 120);
    for (const target of [0, 2]) {
      const reversal = glassTravel(state, target, spring);
      expect(sampleGlassTravel(reversal, 0)).toEqual(state);
      const next = sampleGlassTravel(reversal, 1e-7);
      expect(next.value).toBeCloseTo(state.value, 5);
      expect(next.velocity).toBeCloseTo(state.velocity, 3);
      expect(sampleGlassTravel(reversal, 1)).toEqual({
        value: target,
        velocity: 0,
      });
    }
  }
});

test("the first detent stops a fast spring permanently, in either direction", () => {
  for (const dampingRatio of [0.33, 0.935, 1]) {
    for (const sign of [-1, 1]) {
      const motion = glassTravel({ value: 0, velocity: sign * 40 }, sign, {
        response: 0.315,
        dampingRatio,
      });
      for (let step = 1; step < 180; step++) {
        const state = sampleGlassTravel(motion, step / 120);
        expect(sign * state.value).toBeLessThanOrEqual(1);
        if (step / 120 >= motion.duration)
          expect(state).toEqual({ value: sign, velocity: 0 });
      }
    }
  }
});

test("spring momentum and stages are independent of display cadence", () => {
  for (const ratio of [0.45, 0.8, 1, 1.24]) {
    const initial = { value: 23, velocity: -324 };
    const direct = advanceGlassSpring(initial, 124, 0.25, 0.355, ratio);
    for (const rate of [60, 90, 120, 144]) {
      let state = initial;
      let elapsed = 0;
      while (elapsed < 0.25) {
        const step = Math.min(1 / rate, 0.25 - elapsed);
        state = advanceGlassSpring(state, 124, step, 0.355, ratio);
        elapsed += step;
      }
      expect(state.value).toBeCloseTo(direct.value, 8);
      expect(state.velocity).toBeCloseTo(direct.velocity, 8);
    }
  }
  const track = glassSpringTrack({ value: 0, velocity: 0 }, [
    { at: 0, target: 1, response: 0.14, dampingRatio: 0.8 },
    { at: 0.07, target: 0, response: 0.23, dampingRatio: 0.62 },
  ]);
  const before = sampleGlassTrack(track, 0.07 - 1e-9);
  const after = sampleGlassTrack(track, 0.07 + 1e-9);
  expect(after.value).toBeCloseTo(before.value, 6);
  expect(after.velocity).toBeCloseTo(before.velocity, 4);
  expect(Math.abs(sampleGlassTrack(track, 0.64).value)).toBeLessThan(0.001);
  expect(glassResistance(1e5, 14)).toBe(14);
  expect(glassResistance(-1e5, 14)).toBe(-14);
});

const from = { x: 308, y: 50, width: 44, height: 44, radius: 22 };
const to = { x: 84, y: 102, width: 268, height: 364, radius: 31 };

test("every channel retains value and velocity on a reversal including a fully faded foreground", () => {
  let transition = retargetGlassMotion(true, null, 0);
  for (let n = 0; n < 52; n++) {
    const time = [0.155, 0.28, 0.077, 0.008, 0.22, 0.31][n % 6];
    const switchTo = retargetGlassMotion(
      !transition.expanded,
      transition,
      time,
    );
    const before = sampleGlassMotion(transition, time);
    expect(sampleGlassMotion(switchTo, 0)).toEqual(before);
    for (const channel of Object.keys(
      transition.tracks,
    ) as (keyof GlassTransition["tracks"])[]) {
      const velocity = sampleGlassTrack(
        transition.tracks[channel],
        time,
      ).velocity;
      expect(switchTo.tracks[channel][0].velocity).toBeCloseTo(velocity, 8);
    }
    transition = switchTo;
  }
  const settled = morphGlass(from, to, sampleGlassMotion(transition, 1));
  expect(settled.absorbed).toBe(true);
  expect(settled.body).toMatchObject(to);
  expect(settled.projection).toMatchObject({
    opacity: 1,
    zoom: 1,
    blur: 0,
    sourceOpacity: 0,
    refraction: 0,
  });
  const rest = morphGlass(from, to, restingGlassMotion(false));
  expect(rest.origin).toMatchObject(from);
  expect(rest.projection).toMatchObject({
    opacity: 0,
    sourceOpacity: 1,
    sourceZoom: 1,
    sourceBlur: 0,
  });
});

test("an upward and a downward transfer mirror and maintain lobe contact at oblique corners", () => {
  for (const expanded of [true, false]) {
    const track = retargetGlassMotion(expanded, null, 0);
    for (const rate of [60, 120])
      for (let i = 0; i <= rate * 0.7; i++) {
        const frame = sampleGlassMotion(track, i / rate);
        const a = morphGlass(from, to, frame);
        const b = morphGlass(
          { ...from, y: 800 - from.y - from.height },
          { ...to, y: 800 - to.y - to.height },
          frame,
        );
        expect(a.body.y + a.body.height + b.body.y).toBeCloseTo(800, 7);
        expect(a.origin.y + a.origin.height + b.origin.y).toBeCloseTo(800, 7);
        const { body, origin } = a;
        const dx = body.x + body.width / 2 - origin.x - origin.width / 2;
        const dy = body.y + body.height / 2 - origin.y - origin.height / 2;
        const length = Math.hypot(dx, dy);
        const radius =
          length /
          Math.max(0.001, 2 * Math.hypot(dx / body.width, dy / body.height));
        expect(length - radius - origin.width / 2).toBeLessThanOrEqual(
          a.fusionSigma * 0.8 + 0.001,
        );
        expect(body.width).toBeGreaterThan(0);
        expect(body.height).toBeGreaterThan(0);
        expect(body.cornerAxes![0]).toBeLessThanOrEqual(body.width / 2);
        expect(body.cornerAxes![1]).toBeLessThanOrEqual(body.height / 2);
      }
  }
});

test("independent corner axes and both optical inputs retain their native slots", () => {
  const scene = {
    shapes: [{ ...to, cornerAxes: [88, 17] as const }, from],
    fusionSigma: 13,
    pointer: { x: 240, y: 180, intensity: 0.62, radius: 76 },
    shadow: { radius: 42, offsetY: 7 },
  };
  expect(packScene(scene).slice(11, 17)).toEqual([88, 17, 0, 0, 0, 3]);
  expect(packGlassEffects(scene)).toEqual([13, 240, 180, 76, 0.62, 42, 7]);
  expect(packScene(scene).slice(17)).toEqual([
    308, 50, 44, 44, 22, 22, 22, 22, 0, 0,
  ]);
});
