import { liquidContours } from "./shader";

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
  const padding = Math.max(source.width, source.height) * 0.75;
  const left = Math.floor(Math.min(source.x, target.x) - padding);
  const top = Math.floor(Math.min(source.y, target.y) - padding);
  const toUniform = (bounds: LiquidBounds) => [
    bounds.x + bounds.width / 2 - left,
    bounds.y + bounds.height / 2 - top,
    bounds.width / 2,
    bounds.height / 2,
  ];
  return {
    left,
    top,
    width:
      Math.ceil(
        Math.max(source.x + source.width, target.x + target.width) + padding,
      ) - left,
    height:
      Math.ceil(
        Math.max(source.y + source.height, target.y + target.height) + padding,
      ) - top,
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

${liquidContours}

half4 main(float2 p) {
  if (progress < 0.0 || progress >= 1.0) return half4(0.0);
  float2 path = sink.xy - source.xy;
  float2 center = source.xy + path * (progress + 0.18 * progress * (1.0 - progress));
  float2 delta = p - center;
  float sourceRadius = min(source.z, source.w);
  float sinkRadius = min(sink.z, sink.w);
  float attraction = smoothstep(0.25, 0.72, progress) *
                     (1.0 - smoothstep(0.82, 1.0, progress));
  float taper = smoothstep(0.66, 1.0, progress);
  float scale = mix(1.0 - 0.64 * progress, min(0.3, 0.42 * sinkRadius / sourceRadius), taper);
  float2 radii = source.zw * scale;
  float strain = 0.78 * attraction;
  float radius = attraction * min(sourceRadius * 0.66, sinkRadius * 1.9);
  float edge = 1.0 + (radius * 0.25 + antialias) / min(radii.x, radii.y);
  float extent = max(radii.x, radii.y) * edge * (1.0 + strain * edge);
  if (max(abs(delta.x), abs(delta.y)) >= extent) return half4(0.0);
  float pathLength = length(path);
  float2 axis = pathLength > 0.0 ? path / pathLength : float2(0.0, -1.0);
  float2 transverse = float2(-axis.y, axis.x);
  float x = dot(delta, axis) / radii.x;
  float y = dot(delta, transverse) / radii.y;
  // Invert x = u + strain * max(u, 0)^2. The front moves first, while
  // the back retains its round shoulder. The texture follows the same map.
  float u = x < 0.0 ? x : 2.0 * x / (1.0 + sqrt(1.0 + 4.0 * strain * x));
  float v = y / (1.0 - 0.22 * strain * smoothstep(0.0, 0.9, u));
  float2 materialPoint = float2(u, v);
  float drop = (length(materialPoint) - 1.0) * min(radii.x, radii.y);
  float target = ellipseDistance(p - sink.xy, sink.zw);
  float weight = unionWeight(drop, target, radius);
  float unionDistance = smoothUnion(drop, target, radius, weight);
  // Use only the bulge of the union to deform the droplet. Its second
  // contour belongs to the cutout, so it must never draw a separate lobe.
  float bulge = min(drop, target) - unionDistance;
  float distance = max(drop - bulge, -target);
  float coverage = 1.0 - smoothstep(-antialias, antialias, distance);
  if (coverage <= 0.0) return half4(0.0);
  float stretch = 1.0 + strain * (1.0 - weight) * smoothstep(0.0, 1.4, u);
  float2 uv = axis * (u / stretch) + transverse * v;
  uv /= max(1.0, length(uv));
  return image.eval((uv * 0.5 + 0.5) * textureSize) * half(coverage);
}
`;
