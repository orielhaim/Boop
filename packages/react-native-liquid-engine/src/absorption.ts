export type LiquidBounds = Readonly<{
  x: number;
  y: number;
  width: number;
  height: number;
}>;

export function absorptionEase(start: number, end: number, progress: number) {
  "worklet";
  const t = Math.min(1, Math.max(0, (progress - start) / (end - start)));
  return t * t * (3 - 2 * t);
}

export function absorptionGeometry(source: LiquidBounds, target: LiquidBounds) {
  // The whole contour stays within one source radius of the path. Keep
  // two extra points for antialiasing and native pixel rounding.
  const padding = Math.min(source.width, source.height) / 2 + 2;
  const fromX = source.x + source.width / 2;
  const fromY = source.y + source.height / 2;
  const toX = target.x + target.width / 2;
  const toY = target.y + target.height / 2;
  const left = Math.floor(Math.min(fromX, toX) - padding);
  const top = Math.floor(Math.min(fromY, toY) - padding);
  const toUniform = (bounds: LiquidBounds) => [
    bounds.x + bounds.width / 2 - left,
    bounds.y + bounds.height / 2 - top,
    bounds.width / 2,
    bounds.height / 2,
  ];
  return {
    left,
    top,
    width: Math.ceil(Math.max(fromX, toX) + padding) - left,
    height: Math.ceil(Math.max(fromY, toY) + padding) - top,
    source: toUniform(source),
    sink: toUniform(target),
  };
}

export const absorptionShader = `
uniform shader image;
uniform float4 source;
uniform float4 sink;
uniform float2 textureSize;
uniform float antialias;
uniform float progress;

half4 main(float2 p) {
  if (progress < 0.0 || progress >= 1.0) return half4(0.0);

  // Follow the scroll exactly. A reserved rectangle includes clearance
  // around the lens, so aim through its center, never clip to its outline.
  float2 path = sink.xy - source.xy;
  float travel = length(path);
  float2 axis = travel > 0.0 ? path / travel : float2(0.0, -1.0);
  float2 across = float2(-axis.y, axis.x);
  float2 delta = p - (source.xy + path * progress);
  float x = dot(delta, axis);
  float y = dot(delta, across);
  float remaining = travel * (1.0 - progress);
  float pull = smoothstep(0.26, 0.53, progress);
  float scale = mix(1.0 - 0.6 * progress, 1.75 * (1.0 - progress),
                    smoothstep(0.52, 0.82, progress));
  float radius = max(0.001, min(source.z, source.w) * scale);
  float lens = min(sink.z, sink.w);
  float overlap = 0.5 * min(lens, radius);
  float extension = pull * max(0.0, remaining + overlap - radius);
  if (abs(y) > radius + antialias || x < -radius - antialias ||
      x > radius + extension + antialias) return half4(0.0);

  // One continuous surface. The back stays round. In front, invert
  // x = radius*u + extension*u^2, pinning u=1 inside the camera.
  float u = x < 0.0 ? x / radius :
            2.0 * x / (radius + sqrt(radius * radius + 4.0 * extension * x));
  float taper = clamp((u - 0.15) / 0.75, 0.0, 1.0);
  float neck = pull * taper * taper * (3.0 - 2.0 * taper);
  float pinch = radius - min(0.55 * lens, 0.75 * radius);
  float width = radius - pinch * neck;
  float v = y / width;
  // Convert the warped circle's edge back to screen pixels so the long
  // tip gets the same antialiasing as the round body.
  float dx = radius + 2.0 * extension * max(0.0, u);
  float dw = -pinch * pull * 8.0 * taper * (1.0 - taper);
  float2 normal = float2((u - v * v * dw / width) / dx, v / width);
  float distance = 0.5 * (u * u + v * v - 1.0) / max(length(normal), 0.00001);
  float coverage = 1.0 - smoothstep(-antialias, antialias, distance);
  if (coverage <= 0.0) return half4(0.0);

  // Keep the texture upright on offset cameras. Ease the rim out of
  // the neck so the image itself reaches the lens without a dark seam.
  float2 uv = (axis * u + across * v) * (1.0 - 0.12 * neck);
  return image.eval((uv * 0.5 + 0.5) * textureSize) * half(coverage);
}
`;
