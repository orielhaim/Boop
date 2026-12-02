export const liquidContours = `
float ellipseDistance(float2 q, float2 axes) {
  float2 v = q / axes;
  float ellipse = length(v);
  return (ellipse - 1.0) * ellipse / max(length(v / axes), 0.0001)
         - (1.0 - step(0.0001, ellipse)) * min(axes.x, axes.y);
}

float unionWeight(float a, float b, float radius) {
  if (radius <= 0.0) return a < b ? 1.0 : 0.0;
  return clamp(0.5 + (b - a) * 0.5 / radius, 0.0, 1.0);
}

float smoothUnion(float a, float b, float radius, float weight) {
  return mix(b, a, weight) - radius * weight * (1.0 - weight);
}
`;

export const glassShader = `
uniform shader backdrop;
uniform float4 shapeRect[8];
uniform float4 shapeRadii[8];
uniform float4 shapeTransform[8];
uniform int shapeCount;
uniform float mergeRadius;
uniform float4 optics;
uniform float4 colorControls;
uniform float4 lighting;
uniform float4 finish;
uniform float4 extras;
uniform float4 tint;
uniform float4 fallback;
uniform int refractContent;
uniform float3 lightA;
uniform float3 lightB;
uniform int usesShapeMaterials;
uniform float4 shapeMaterials[48];
const bool translucent = false;

${liquidContours}

float contour(float2 p, float4 rect, float4 radii, float4 transform) {
  float2 delta = p - rect.xy;
  float2 q = float2(delta.x * transform.x + delta.y * transform.y,
                    delta.y * transform.x - delta.x * transform.y);
  if (transform.z == 1.0) {
    return ellipseDistance(q, max(rect.zw, float2(0.01)));
  }
  float2 d = abs(q);
  float radius = q.x < 0.0 ? (q.y < 0.0 ? radii.x : radii.w)
                           : (q.y < 0.0 ? radii.y : radii.z);
  d -= rect.zw - radius;
  float2 corner = max(d, 0.0);
  float edge = length(corner);
  if (transform.z == 2.0) {
    float2 squared = corner * corner;
    edge = sqrt(sqrt(dot(squared, squared)));
  }
  return edge + min(max(d.x, d.y), 0.0) - radius;
}

float4 field(float2 p) {
  float d = contour(p, shapeRect[0], shapeRadii[0], shapeTransform[0]);
  float3 profile = shapeRect[0].xyw;
  for (int i = 1; i < 8; ++i) {
    if (i >= shapeCount) break;
    float next = contour(p, shapeRect[i], shapeRadii[i], shapeTransform[i]);
    if (mergeRadius <= 0.0) {
      if (next < d) {
        d = next;
        profile = shapeRect[i].xyw;
      }
    } else {
      float mixRatio = unionWeight(d, next, mergeRadius);
      d = smoothUnion(d, next, mergeRadius, mixRatio);
      profile = mix(shapeRect[i].xyw, profile, mixRatio);
    }
  }
  return float4(d, p - profile.xy, profile.z);
}

float fieldDistance(float2 p) {
  float d = contour(p, shapeRect[0], shapeRadii[0], shapeTransform[0]);
  for (int i = 1; i < 8; ++i) {
    if (i >= shapeCount) break;
    float next = contour(p, shapeRect[i], shapeRadii[i], shapeTransform[i]);
    d = mergeRadius <= 0.0 ? min(d, next)
                         : smoothUnion(d, next, mergeRadius, unionWeight(d, next, mergeRadius));
  }
  return d;
}

struct Material {
  float4 optics;
  float4 colorControls;
  float4 lighting;
  float4 finish;
  float4 extras;
  float4 tint;
};

Material materialAt(float2 p) {
  if (usesShapeMaterials == 0) return Material(optics, colorControls, lighting, finish, extras, tint);
  Material m = Material(shapeMaterials[0], shapeMaterials[1], shapeMaterials[2],
                        shapeMaterials[3], shapeMaterials[4], shapeMaterials[5]);
  float sd = contour(p, shapeRect[0], shapeRadii[0], shapeTransform[0]);
  for (int i = 1; i < 8; ++i) {
    if (i >= shapeCount) break;
    float next = contour(p, shapeRect[i], shapeRadii[i], shapeTransform[i]);
    float weight = next < sd ? 1.0 : 0.0;
    if (mergeRadius > 0.0) {
      weight = unionWeight(next, sd, mergeRadius);
      sd = smoothUnion(next, sd, mergeRadius, weight);
    } else {
      sd = min(sd, next);
    }
    m = Material(mix(m.optics, shapeMaterials[i * 6], weight),
                 mix(m.colorControls, shapeMaterials[i * 6 + 1], weight),
                 mix(m.lighting, shapeMaterials[i * 6 + 2], weight),
                 mix(m.finish, shapeMaterials[i * 6 + 3], weight),
                 mix(m.extras, shapeMaterials[i * 6 + 4], weight),
                 mix(m.tint, shapeMaterials[i * 6 + 5], weight));
  }
  return m;
}

half3 sampleBackdrop(float2 p) {
  half4 source = backdrop.eval(p);
  return source.rgb + half3(fallback.rgb) * (1.0 - source.a);
}

half3 frost(float2 p, float radius, half3 center) {
  if (radius <= 0.01) return center;
  float2 x = float2(radius * 0.56, 0.0);
  float2 y = x.yx;
  return center * 0.28 + (sampleBackdrop(p + x) + sampleBackdrop(p - x)
       + sampleBackdrop(p + y) + sampleBackdrop(p - y)) * 0.12
       + (sampleBackdrop(p + x + y) + sampleBackdrop(p - x + y)
       + sampleBackdrop(p + x - y) + sampleBackdrop(p - x - y)) * 0.06;
}

float diffuse(float2 n, float2 p, float3 light) {
  if (light.z == 0.0) return 0.0;
  float2 ray = light.xy - p;
  return max(dot(n, ray / max(length(ray), 0.001)), 0.0) * light.z;
}

half4 main(float2 p) {
  if (shapeCount == 0) return refractContent != 0 ? backdrop.eval(p) : half4(0.0);
  float4 sd = field(p);
  Material m = materialAt(p);
  float coverage = 1.0 - smoothstep(-extras.y, extras.y, sd.x);
  if (coverage <= 0.0) {
    if (refractContent != 0) return backdrop.eval(p);
    float shadow = max(0.0, 1.0 - sd.x / max(extras.z, 0.001));
    return half4(0.0, 0.0, 0.0, m.finish.y * shadow * shadow);
  }

  float depth = clamp(-sd.x / max(m.optics.z, 0.001), 0.0, 1.0);
  float slope = (1.0 - depth) * (1.0 - depth);
  float bend = m.optics.y * m.optics.w * slope;
  float rim = 1.0 - smoothstep(0.0, max(m.lighting.z, 0.001), abs(sd.x));
  bool needsNormal = (!translucent && bend != 0.0) ||
    (refractContent == 0 && (lightA.z != 0.0 || lightB.z != 0.0) &&
    (m.lighting.x * rim != 0.0 || (m.lighting.y + m.finish.x) * slope != 0.0));
  float2 normal = float2(0.0);
  if (needsNormal) {
    float2 dx = float2(extras.y, 0.0);
    float2 dy = dx.yx;
    float2 gradient = float2(fieldDistance(p + dx) - fieldDistance(p - dx),
                             fieldDistance(p + dy) - fieldDistance(p - dy));
    normal = gradient / max(length(gradient), 0.0001);
  }
  if (translucent) {
    float height = clamp(0.5 + 0.5 * sd.z / max(sd.w, 0.001), 0.0, 1.0);
    float sheen = (1.0 - height) * (1.0 - height);
    float lit = diffuse(normal, p, lightA) + diffuse(normal, p, lightB);
    float glint = m.lighting.y * pow(min(lit, 1.0), 8.0) * slope * 0.48;
    float reflection = m.lighting.x * rim * (m.lighting.w + 0.38 * lit);
    float inside = m.finish.x * slope * (1.0 - min(lit, 1.0)) * 0.42;
    float coat = mix(0.26, 0.94, m.tint.a);
    float3 base = mix(fallback.rgb, m.tint.rgb, min(m.tint.a * 2.0, 1.0));
    base *= 1.0 - inside - 0.04 * height;
    float highlight = clamp(0.075 * sheen + reflection + glint, 0.0, 0.72);
    float alpha = coverage * m.extras.w;
    return half4(mix(clamp(base, 0.0, 1.0) * coat, float3(1.0), highlight) * alpha,
                 mix(coat, 1.0, highlight) * alpha);
  }

  // Magnification follows the center, so it stays continuous where the rim normal flips.
  float2 radial = sd.yz;
  float zoom = m.extras.x * (1.0 - slope) * min(1.0, m.optics.z / max(length(radial), 0.001));
  float2 samplePoint = p - normal * bend - radial * zoom;
  float2 spread = normal * bend * m.finish.w;
  if (refractContent != 0) {
    half4 original = backdrop.eval(p);
    half4 green = backdrop.eval(samplePoint);
    if (m.finish.w <= 0.0 || abs(bend) <= 0.01) {
      return mix(original, green, coverage * m.extras.w);
    }
    half4 red = backdrop.eval(samplePoint + spread);
    half4 blue = backdrop.eval(samplePoint - spread);
    half3 channelAlpha = half3(red.a, green.a, blue.a);
    half alpha = max(red.a, max(green.a, blue.a));
    // Fill only the missing channel coverage with the surface's matte color.
    half3 rgb = half3(red.r, green.g, blue.b) + half3(fallback.rgb) * (alpha - channelAlpha);
    return mix(original, half4(rgb, alpha), coverage * m.extras.w);
  }
  half3 center = sampleBackdrop(samplePoint);
  half3 rgb = frost(samplePoint, m.optics.x, center);
  if (m.finish.w > 0.0 && abs(bend) > 0.01) {
    rgb.r += sampleBackdrop(samplePoint + spread).r - center.r;
    rgb.b += sampleBackdrop(samplePoint - spread).b - center.b;
  }

  float gray = dot(float3(rgb), float3(0.2126, 0.7152, 0.0722));
  float chroma = max(rgb.r, max(rgb.g, rgb.b)) - min(rgb.r, min(rgb.g, rgb.b));
  rgb = half3(mix(float3(gray), float3(rgb), m.colorControls.x + m.colorControls.w * (1.0 - chroma)));
  rgb = (rgb - 0.5) * m.colorControls.y + 0.5;
  rgb *= m.colorControls.z;
  rgb = mix(rgb, half3(m.tint.rgb), m.tint.a);

  float lit = diffuse(normal, p, lightA) + diffuse(normal, p, lightB);
  float reflection = m.lighting.x * rim * (m.lighting.w + 0.38 * lit);
  float glint = m.lighting.y * pow(min(lit, 1.0), 8.0) * slope * 0.48;
  float grain = m.finish.z == 0.0 ? 0.0 :
    (fract(sin(dot(floor(p / extras.y), float2(12.9898, 78.233))) * 43758.5453) - 0.5) * m.finish.z;
  rgb *= 1.0 - m.finish.x * slope * (1.0 - min(lit, 1.0)) * 0.42;
  rgb += half3(reflection + glint + grain);
  float alpha = coverage * m.extras.w;
  return half4(clamp(rgb, 0.0, 1.0) * alpha, alpha);
}
`;
