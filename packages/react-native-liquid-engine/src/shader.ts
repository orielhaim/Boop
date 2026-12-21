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
uniform float coatingProgress;
uniform float3 lightA;
uniform float3 lightB;
uniform float4 pointerLight;
uniform float3 lensOptions;
uniform float3 fieldOptions;
uniform int usesShapeMaterials;
uniform float4 shapeMaterials[48];
const bool translucent = false;
// HWUI can specialize the same program when it already prefiltered the
// inputs and a transfer has at most two shapes sharing one material.
const int fieldCapacity = 8;
const int fixedLayer = -1;

${liquidContours}

float2 unitVector(float2 v) {
  return v / max(length(v), 0.00001);
}

// Local signed distance and its outward normal. Straight portions stay in
// Euclidean units even as the two radii cross or a corner becomes an ellipse.
float3 contour(float2 p, float4 rect, float4 radii, float4 transform) {
  float2 delta = p - rect.xy;
  float2 q = float2(delta.x * transform.x + delta.y * transform.y,
                    delta.y * transform.x - delta.x * transform.y);
  float radius = q.x < 0.0 ? (q.y < 0.0 ? radii.x : radii.w)
                           : (q.y < 0.0 ? radii.y : radii.z);
  float2 axes = transform.z == 3.0 ? radii.xy : float2(radius);
  if (transform.z == 1.0) axes = rect.zw;
  float2 edge = abs(q) - rect.zw;
  float2 d = edge + axes;
  float2 n;
  float sd;
  if (min(d.x, d.y) <= 0.0) {
    n = edge.x > edge.y ? float2(1.0, 0.0) : float2(0.0, 1.0);
    sd = max(edge.x, edge.y);
  } else if (transform.z == 1.0 || transform.z == 3.0) {
    axes = max(axes, float2(0.01));
    sd = ellipseDistance(d, axes);
    n = unitVector(d / (axes * axes));
  } else if (transform.z == 2.0) {
    float2 squared = d * d;
    sd = sqrt(sqrt(dot(squared, squared))) - radius;
    n = unitVector(squared * d);
  } else {
    sd = length(d) - radius;
    n = unitVector(d);
  }
  n *= float2(q.x < 0.0 ? -1.0 : 1.0, q.y < 0.0 ? -1.0 : 1.0);
  return float3(sd, n.x * transform.x - n.y * transform.y,
                    n.y * transform.x + n.x * transform.y);
}

// For tangent distances A and B under an isotropic Gaussian displacement,
// std(A-B) = sigma * |grad A - grad B|. Integrate min(A,B) in closed form.
// The CDF is also the derivative with respect to A and blends the normals.
float2 joinFields(float3 a, float3 b) {
  if (fieldOptions.x > 0.0) {
    float spread = fieldOptions.x * length(a.yz - b.yz);
    float delta = b.x - a.x;
    if (spread < 0.0001 || abs(delta) >= 4.5 * spread) {
      return float2(min(a.x, b.x), a.x < b.x ? 1.0 : 0.0);
    }
    float z = abs(delta) / spread;
    float t = 1.0 / (1.0 + 0.2316419 * z);
    float pdf = 0.39894228 * exp(-0.5 * z * z);
    float tail = pdf * t * (0.31938153 + t * (-0.35656378 + t *
                 (1.78147794 + t * (-1.82125598 + 1.33027443 * t))));
    float w = delta >= 0.0 ? 1.0 - tail : tail;
    return float2(mix(b.x, a.x, w) - spread * pdf, w);
  }
  float w = unionWeight(a.x, b.x, mergeRadius);
  return float2(smoothUnion(a.x, b.x, mergeRadius, w), w);
}

struct Field {
  float3 surface;
  float3 profile;
};

Field field(float2 p) {
  float3 surface = contour(p, shapeRect[0], shapeRadii[0], shapeTransform[0]);
  float3 profile = shapeRect[0].xyw;
  for (int i = 1; i < fieldCapacity; ++i) {
    if (i >= shapeCount) break;
    float3 next = contour(p, shapeRect[i], shapeRadii[i], shapeTransform[i]);
    float2 join = joinFields(surface, next);
    surface = float3(join.x, mix(next.yz, surface.yz, join.y));
    profile = mix(shapeRect[i].xyw, profile, join.y);
  }
  return Field(surface, float3(p - profile.xy, profile.z));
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
  if (fixedLayer >= 0 || usesShapeMaterials == 0)
    return Material(optics, colorControls, lighting, finish, extras, tint);
  Material m = Material(shapeMaterials[0], shapeMaterials[1], shapeMaterials[2],
                        shapeMaterials[3], shapeMaterials[4], shapeMaterials[5]);
  float3 sd = contour(p, shapeRect[0], shapeRadii[0], shapeTransform[0]);
  for (int i = 1; i < fieldCapacity; ++i) {
    if (i >= shapeCount) break;
    float3 next = contour(p, shapeRect[i], shapeRadii[i], shapeTransform[i]);
    float2 join = joinFields(sd, next);
    float weight = 1.0 - join.y;
    sd = float3(join.x, mix(sd.yz, next.yz, weight));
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

// Transparent artwork must stay premultiplied, including while it blurs.
// A native prefilter leaves radius at zero. Image-backed Skia can sample here.
half4 projectedInk(float2 p, float radius) {
  half4 c = backdrop.eval(p);
  if (radius <= 0.01) return c;
  float2 x = float2(radius * 0.56, 0.0);
  float2 y = x.yx;
  return c * 0.28 + (backdrop.eval(p + x) + backdrop.eval(p - x)
    + backdrop.eval(p + y) + backdrop.eval(p - y)) * 0.12
    + (backdrop.eval(p + x + y) + backdrop.eval(p - x + y)
    + backdrop.eval(p + x - y) + backdrop.eval(p - x - y)) * 0.06;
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
  int layer = fixedLayer >= 0 ? fixedLayer : refractContent;
  if (shapeCount == 0) return layer == 1 ? backdrop.eval(p) : half4(0.0);
  Field f = field(p);
  float4 sd = float4(f.surface.x, f.profile);
  Material m = materialAt(p);
  float aa = max(0.42, extras.y * length(f.surface.yz));
  float sweep = layer == 1 ? 0.5 * abs(dot(f.surface.yz, lensOptions.xy)) : 0.0;
  float edgeWidth = max(aa, sweep);
  float coverage = 1.0 - smoothstep(-edgeWidth, edgeWidth, sd.x);
  if (coverage <= 0.0) {
    if (layer == 2) return half4(0.0);
    if (layer != 0) return backdrop.eval(p);
    if (fieldOptions.y > 0.0) {
      float shadowDist = fieldOptions.z == 0.0 ? sd.x : field(p - float2(0.0, fieldOptions.z)).surface.x;
      float falloff = max(0.0, shadowDist) / fieldOptions.y;
      float shadowAlpha = exp(-4.5 * falloff * falloff);
      return half4(0.0, 0.0, 0.0, m.finish.y * shadowAlpha * m.extras.w);
    }
    float shadow = max(0.0, 1.0 - sd.x / max(extras.z, 0.001));
    return half4(0.0, 0.0, 0.0, m.finish.y * shadow * shadow);
  }

  float depth = clamp(-sd.x / max(m.optics.z, 0.001), 0.0, 1.0);
  float slope = (1.0 - depth) * (1.0 - depth);
  if (layer == 2 || fieldOptions.y > 0.0) {
    slope = 1.0 - sqrt(max(0.0, depth * (2.0 - depth)));
  }
  float raySlope = slope;
  float rayZoom = 1.0 - slope;
  float inkCoverage = coverage;
  if (sweep > aa) {
    // Average the ray over the exposure instead of cross-fading two
    // copies of a glyph. Only speed normal to the local rim matters.
    // Integral of (1-d/R)^2 on the part of the sweep inside the bevel.
    float reach = max(m.optics.z, 0.001);
    float a = 1.0 - clamp((-sd.x - sweep) / reach, 0.0, 1.0);
    float b = 1.0 - clamp((-sd.x + sweep) / reach, 0.0, 1.0);
    float meanSlope = (a - b) * (a * a + a * b + b * b) * reach / (6.0 * sweep);
    float fraction = clamp(0.5 - sd.x / (2.0 * sweep), 0.0, 1.0);
    float continuous = smoothstep(aa, 3.0 * aa, sweep);
    raySlope = mix(slope, meanSlope, continuous);
    rayZoom = mix(rayZoom, max(0.0, fraction - meanSlope), continuous);
    inkCoverage = mix(coverage, 1.0, continuous);
  }
  float bend = m.optics.y * m.optics.w * raySlope;
  float rim = 1.0 - smoothstep(0.0, max(m.lighting.z, 0.001), abs(sd.x));
  float2 normal = unitVector(f.surface.yz);
  float lit = diffuse(normal, p, lightA) + diffuse(normal, p, lightB);
  float reflection = m.lighting.x * rim * (m.lighting.w + 0.38 * lit);
  float glint = m.lighting.y * pow(min(lit, 1.0), 8.0) * slope * 0.48;
  if (pointerLight.w > 0.0) {
    float2 ray = (pointerLight.xy - p) / max(pointerLight.z, 0.001);
    float pool = exp(-0.5 * dot(ray, ray)) * pointerLight.w;
    float align = max(0.0, dot(-normal, unitVector(ray)));
    glint += pool * (0.07 + rim * (0.12 + 0.22 * align));
  }
  float inside = m.finish.x * slope * (1.0 - min(lit, 1.0)) * 0.42;
  half4 coating = half4(0.0);
  if (translucent || (fixedLayer < 0 && coatingProgress > 0.0)) {
    float height = clamp(0.5 + 0.5 * sd.z / max(sd.w, 0.001), 0.0, 1.0);
    float sheen = (1.0 - height) * (1.0 - height);
    float coat = mix(0.26, 0.94, m.tint.a);
    float3 base = mix(fallback.rgb, m.tint.rgb, min(m.tint.a * 2.0, 1.0));
    base *= 1.0 - inside - 0.04 * height;
    float highlight = clamp(0.075 * sheen + reflection + glint, 0.0, 0.72);
    float alpha = coverage * m.extras.w;
    coating = half4(mix(clamp(base, 0.0, 1.0) * coat, float3(1.0), highlight) * alpha,
                    mix(coat, 1.0, highlight) * alpha);
    if (translucent || coatingProgress >= 1.0) return coating;
  }

  // Magnification follows the center, so it stays continuous where the rim normal flips.
  float2 radial = sd.yz;
  float zoom = m.extras.x * rayZoom * min(1.0, m.optics.z / max(length(radial), 0.001));
  float2 samplePoint = p - normal * bend - radial * zoom;
  if (fixedLayer == 2) return backdrop.eval(samplePoint) * half(coverage);
  if (layer == 2) return projectedInk(samplePoint, m.optics.x) * half(coverage);
  float2 spread = normal * bend * m.finish.w;
  if (layer != 0) {
    half4 original = backdrop.eval(p);
    half4 green = backdrop.eval(samplePoint);
    half4 ink = green;
    if (m.finish.w > 0.0 && abs(bend) > 0.01) {
      half4 red = backdrop.eval(samplePoint + spread);
      half4 blue = backdrop.eval(samplePoint - spread);
      half3 channelAlpha = half3(red.a, green.a, blue.a);
      half alpha = max(red.a, max(green.a, blue.a));
      // Fill only the missing channel coverage with the surface's matte color.
      half3 rgb = half3(red.r, green.g, blue.b) + half3(fallback.rgb) * (alpha - channelAlpha);
      ink = half4(rgb, alpha);
    }
    half4 result = mix(original, ink, inkCoverage * m.extras.w);
    if (lensOptions.z > 0.0) {
      // Reflect light underneath the artwork. Never wash out opaque ink.
      float shine = clamp(reflection + glint, 0.0, 0.84);
      float lift = (1.0 - result.a) * coverage * lensOptions.z;
      result += half4(float3(shine), max(shine, inside)) * half(lift);
    }
    return result;
  }
  half3 center = sampleBackdrop(samplePoint);
  half3 rgb = fixedLayer == 0 ? center : frost(samplePoint, m.optics.x, center);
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

  float grain = m.finish.z == 0.0 ? 0.0 :
    (fract(sin(dot(floor(p / extras.y), float2(12.9898, 78.233))) * 43758.5453) - 0.5) * m.finish.z;
  rgb *= 1.0 - inside;
  rgb += half3(reflection + glint + grain);
  float alpha = coverage * m.extras.w;
  half4 optical = half4(clamp(rgb, 0.0, 1.0) * alpha, alpha);
  return fixedLayer == 0 ? optical : mix(optical, coating, coatingProgress);
}
`;
