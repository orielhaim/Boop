export const glassShader = `
uniform shader backdrop;
uniform float4 shapeRect[8];
uniform float4 shapeRadii[8];
uniform float4 shapeRadiiY[8];
uniform float4 shapeTransform[8];
uniform int shapeCount;
uniform float mergeRadius;
uniform float fieldSigma;
uniform float materialRadius;
uniform float4 optics;
uniform float4 colorControls;
uniform float4 lighting;
uniform float4 finish;
uniform float4 extras;
uniform float4 tint;
uniform float4 lens;
uniform float4 tone;
uniform float4 faceFill;
uniform float4 rimControls;
uniform float4 shadowControls;
uniform float4 touchControls;
uniform float4 fallback;
uniform int refractContent;
uniform int clipContent;
uniform int preblurred;
uniform float3 lightA;
uniform float3 lightB;
uniform int usesShapeMaterials;
uniform float4 shapeMaterials[96];

float cornerRadius(float2 q, float4 radii) {
  return q.x < 0.0 ? (q.y < 0.0 ? radii.x : radii.w)
                   : (q.y < 0.0 ? radii.y : radii.z);
}

float2 unitVector(float2 v) {
  return v / max(length(v), 0.00001);
}

// Return distance and its gradient in renderer coordinates.
float3 contour(float2 p, float4 rect, float4 radiiX, float4 radiiY, float4 transform) {
  float2 delta = p - rect.xy;
  float2 q = float2(delta.x * transform.x + delta.y * transform.y,
                    delta.y * transform.x - delta.x * transform.y);
  float2 side = step(float2(0.0), q) * 2.0 - 1.0;
  float rx = cornerRadius(q, radiiX);
  float ry = cornerRadius(q, radiiY);
  if (rx == ry) rx = ry = min(rx, min(rect.z, rect.w));
  float2 radius = float2(rx, ry);
  if (transform.z == 1.0) radius = rect.zw;
  float2 edge = abs(q) - rect.zw;
  float2 corner = edge + radius;
  float distance = max(edge.x, edge.y);
  float2 n = edge.x > edge.y ? float2(1.0, 0.0) : float2(0.0, 1.0);
  if (min(corner.x, corner.y) > 0.0 && min(radius.x, radius.y) > 0.0) {
    float2 u = corner / radius;
    float norm = length(u);
    float2 slope = u / max(norm, 0.00001) / radius;
    if (transform.z == 2.0) {
      float2 squared = u * u;
      float quartic = sqrt(sqrt(dot(squared, squared)));
      float2 quarticSlope = squared * u / max(quartic * quartic * quartic, 0.00001) / radius;
      float2 extent = rect.zw / radius;
      float curve = smoothstep(1.0, 1.65, min(extent.x, extent.y));
      norm = mix(norm, quartic, curve);
      slope = mix(slope, quarticSlope, curve);
    }
    distance = (norm - 1.0) / max(length(slope), 0.00001);
    n = unitVector(slope);
  }
  n *= side;
  return float3(distance, n.x * transform.x - n.y * transform.y,
                          n.x * transform.y + n.y * transform.x);
}

float3 field(float2 p, float normalAware, out float gap) {
  float3 result = contour(p, shapeRect[0], shapeRadii[0], shapeRadiiY[0], shapeTransform[0]);
  float nearest = result.x;
  float second = 1000000.0;
  for (int i = 1; i < 8; ++i) {
    if (i >= shapeCount) break;
    float3 next = contour(p, shapeRect[i], shapeRadii[i], shapeRadiiY[i], shapeTransform[i]);
    second = min(second, max(nearest, next.x));
    nearest = min(nearest, next.x);
    float radius = mergeRadius;
    if (normalAware > 0.0) {
      radius *= mix(1.0, 0.5 - 0.5 * clamp(dot(result.yz, next.yz), -1.0, 1.0), normalAware);
    }
    if (radius <= 0.001) {
      if (next.x < result.x) result = next;
    } else {
      float weight = clamp(0.5 + (next.x - result.x) * 0.5 / radius, 0.0, 1.0);
      result = mix(next, result, weight);
      result.x -= radius * weight * (1.0 - weight);
    }
  }
  gap = second - nearest;
  return result;
}

float3 opticalField(float2 p) {
  float gap;
  float3 center = field(p, 0.0, gap);
  if (fieldSigma <= 0.01 || shapeCount < 2) return center;
  // Tensor-product Gauss-Hermite quadrature. The sample offsets stay in layout space.
  float reach = fieldSigma * 1.7320508;
  float limit = reach * 1.414214 + 2.0 * extras.y;
  float joinLimit = mergeRadius + 2.0 * limit;
  if (abs(center.x) >= limit || gap >= joinLimit) return center;
  float joinWeight = 1.0 - smoothstep(mergeRadius + limit, joinLimit, gap);
  float blend = clamp(fieldSigma / max(2.0 * extras.y, 0.01), 0.0, 1.0);
  float ignoredGap;
  float3 smoothed = field(p, blend, ignoredGap) * (4.0 / 9.0);
  for (int y = -1; y <= 1; ++y) {
    for (int x = -1; x <= 1; ++x) {
      if (x != 0 || y != 0) {
        float weight = x == 0 || y == 0 ? 1.0 / 9.0 : 1.0 / 36.0;
        smoothed += field(p + float2(float(x), float(y)) * reach, blend, ignoredGap) * weight;
      }
    }
  }
  float edgeWeight = 1.0 - smoothstep(limit * 0.7, limit, abs(center.x));
  return mix(center, smoothed, blend * edgeWeight * joinWeight);
}

float2 materialCenter(float2 p) {
  if (shapeCount == 1) return shapeRect[0].xy;
  float distance = contour(p, shapeRect[0], shapeRadii[0], shapeRadiiY[0], shapeTransform[0]).x;
  float2 center = shapeRect[0].xy;
  for (int i = 1; i < 8; ++i) {
    if (i >= shapeCount) break;
    float next = contour(p, shapeRect[i], shapeRadii[i], shapeRadiiY[i], shapeTransform[i]).x;
    float weight = materialRadius > 0.0
      ? clamp(0.5 + (distance - next) * 0.5 / materialRadius, 0.0, 1.0)
      : (next < distance ? 1.0 : 0.0);
    distance = min(distance, next);
    center = mix(center, shapeRect[i].xy, weight);
  }
  return center;
}

struct Material {
  float4 optics;
  float4 colorControls;
  float4 lighting;
  float4 finish;
  float4 extras;
  float4 tint;
  float4 lens;
  float4 tone;
  float4 faceFill;
  float4 rimControls;
  float4 shadowControls;
  float4 touchControls;
};

Material materialAt(float2 p) {
  if (usesShapeMaterials == 0) return Material(optics, colorControls, lighting, finish, extras, tint, lens, tone, faceFill, rimControls, shadowControls, touchControls);
  Material m = Material(shapeMaterials[0], shapeMaterials[1], shapeMaterials[2], shapeMaterials[3], shapeMaterials[4], shapeMaterials[5], shapeMaterials[6], shapeMaterials[7], shapeMaterials[8], shapeMaterials[9], shapeMaterials[10], shapeMaterials[11]);
  float distance = contour(p, shapeRect[0], shapeRadii[0], shapeRadiiY[0], shapeTransform[0]).x;
  for (int i = 1; i < 8; ++i) {
    if (i >= shapeCount) break;
    float next = contour(p, shapeRect[i], shapeRadii[i], shapeRadiiY[i], shapeTransform[i]).x;
    float weight = materialRadius > 0.0
      ? clamp(0.5 + (distance - next) * 0.5 / materialRadius, 0.0, 1.0)
      : (next < distance ? 1.0 : 0.0);
    distance = min(distance, next);
    m = Material(mix(m.optics, shapeMaterials[i * 12 + 0], weight),
                 mix(m.colorControls, shapeMaterials[i * 12 + 1], weight),
                 mix(m.lighting, shapeMaterials[i * 12 + 2], weight),
                 mix(m.finish, shapeMaterials[i * 12 + 3], weight),
                 mix(m.extras, shapeMaterials[i * 12 + 4], weight),
                 mix(m.tint, shapeMaterials[i * 12 + 5], weight),
                 mix(m.lens, shapeMaterials[i * 12 + 6], weight),
                 mix(m.tone, shapeMaterials[i * 12 + 7], weight),
                 mix(m.faceFill, shapeMaterials[i * 12 + 8], weight),
                 mix(m.rimControls, shapeMaterials[i * 12 + 9], weight),
                 mix(m.shadowControls, shapeMaterials[i * 12 + 10], weight),
                 mix(m.touchControls, shapeMaterials[i * 12 + 11], weight));
  }
  return m;
}

half3 sampleBackdrop(float2 p) {
  half4 source = backdrop.eval(p);
  return source.rgb + half3(fallback.rgb) * (1.0 - source.a);
}

half3 frost(float2 p, float radius) {
  if (radius <= 0.01) return sampleBackdrop(p);
  float2 x = float2(radius * 0.56, 0.0);
  float2 y = x.yx;
  return sampleBackdrop(p) * 0.28 + (sampleBackdrop(p + x) + sampleBackdrop(p - x)
       + sampleBackdrop(p + y) + sampleBackdrop(p - y)) * 0.12
       + (sampleBackdrop(p + x + y) + sampleBackdrop(p - x + y)
       + sampleBackdrop(p + x - y) + sampleBackdrop(p - x - y)) * 0.06;
}

float diffuse(float2 n, float2 p, float3 light) {
  float2 ray = light.xy - p;
  return max(dot(n, ray / max(length(ray), 0.001)), 0.0) * light.z;
}

float displacementProfile(float depth, float profile) {
  float rim = 1.0 - depth;
  return mix(rim * rim, 1.0 - sqrt(max(0.0, 1.0 - rim * rim)), profile);
}

float rawWeight(int offset) {
  return offset == 0 ? 0.40262 : (offset == -1 || offset == 1 ? 0.24420 : 0.05449);
}

half4 gaussianSample(float2 p, float radius, float opaque) {
  if (radius <= 0.01) return backdrop.eval(p);
  half4 color = half4(0.0);
  for (int y = -2; y <= 2; ++y) {
    for (int x = -2; x <= 2; ++x) {
      half4 tap = backdrop.eval(p + float2(float(x), float(y)) * radius * 0.5);
      tap.rgb += half3(fallback.rgb) * (1.0 - tap.a) * opaque;
      tap.a = mix(tap.a, 1.0, opaque);
      color += tap * (rawWeight(x) * rawWeight(y));
    }
  }
  return color;
}

half4 foregroundSample(float2 p, float radius) {
  return preblurred != 0 ? backdrop.eval(p) : gaussianSample(p, radius, 0.0);
}

float lightPool(float2 p, float3 lamp, float radius) {
  float2 offset = (p - lamp.xy) / max(radius, 0.001);
  return exp(-0.5 * dot(offset, offset)) * lamp.z;
}

float shadowTail(float signedDistance, float reach) {
  float x = signedDistance * 3.0 / reach;
  if (abs(x) >= 3.0) return step(x, 0.0);
  float tail = 0.5 * exp(-0.5 * x * x)
    / (1.0 + 0.8 * abs(x) + 0.15 * x * x);
  return x < 0.0 ? 1.0 - tail : tail;
}

half4 main(float2 p) {
  if (shapeCount == 0) return refractContent != 0 && clipContent == 0 ? backdrop.eval(p) : half4(0.0);
  float3 sd = opticalField(p);
  float aa = extras.y * max(abs(sd.y) + abs(sd.z), 0.35);
  float coverage = clamp(0.5 - sd.x / aa, 0.0, 1.0);
  if (coverage <= 0.0 && refractContent != 0) {
    return clipContent == 0 ? backdrop.eval(p) : half4(0.0);
  }
  Material m = materialAt(p);

  float shadow = 0.0;
  if (refractContent == 0 && m.finish.y > 0.0 && m.shadowControls.z > 0.0 && coverage < 1.0) {
    float shadowDistance = sd.x;
    if (m.shadowControls.xy != float2(0.0)) shadowDistance = opticalField(p - m.shadowControls.xy).x;
    shadow = shadowTail(shadowDistance, m.shadowControls.z) * m.finish.y;
  }
  if (coverage <= 0.0 && (m.touchControls.w <= 0.0 || sd.x >= m.shadowControls.w)) {
    return half4(0.0, 0.0, 0.0, shadow * m.extras.w);
  }

  float2 normal = unitVector(sd.yz);
  float2 radial = float2(0.0);
  if (m.lens.w > 0.0 || abs(m.extras.x) > 0.0) radial = p - materialCenter(p);
  float2 lensNormal = mix(normal, unitVector(radial), m.lens.w);
  float depth = clamp(-sd.x / max(m.optics.z, 0.001), 0.0, 1.0);
  float slope = displacementProfile(depth, m.lens.x);
  float bend = m.optics.y * m.optics.w * slope;
  float zoom = m.extras.x * (1.0 - slope) * min(1.0, m.optics.z / max(length(radial), 0.001));
  float2 samplePoint = p - lensNormal * bend - radial * zoom;
  float2 spread = lensNormal * bend * m.finish.w;
  float outerWeight = m.lens.y != 0.0 ? smoothstep(-m.lens.z, 0.0, sd.x) * 0.6 : 0.0;
  float outerBend = 0.0;
  if (outerWeight > 0.0) {
    outerBend = m.lens.y * displacementProfile(clamp(abs(sd.x) / max(m.lens.z, 0.001), 0.0, 1.0), m.lens.x);
  }
  if (refractContent != 0) {
    half4 green = foregroundSample(samplePoint, m.optics.x);
    if (m.finish.w > 0.0 && abs(bend) > 0.01) {
      half4 red = foregroundSample(samplePoint + spread, m.optics.x);
      half4 blue = foregroundSample(samplePoint - spread, m.optics.x);
      half alpha = max(red.a, max(green.a, blue.a));
      half3 channelAlpha = half3(red.a, green.a, blue.a);
      half3 rgb = half3(red.r, green.g, blue.b) + half3(fallback.rgb) * (alpha - channelAlpha);
      green = half4(rgb, alpha);
    }
    if (outerWeight > 0.0) green = mix(green, foregroundSample(p - lensNormal * outerBend, m.optics.x), outerWeight);
    if (clipContent != 0) return green * (coverage * m.extras.w);
    return mix(backdrop.eval(p), green, coverage * m.extras.w);
  }

  half3 rgb;
  half3 center = half3(0.0);
  if (preblurred != 0) {
    center = sampleBackdrop(samplePoint);
    rgb = center;
  } else if (m.tone.w >= 0.999) {
    rgb = gaussianSample(samplePoint, m.optics.x, 1.0).rgb;
  } else {
    rgb = frost(samplePoint, m.optics.x);
    if (m.tone.w > 0.0) rgb = mix(rgb, gaussianSample(samplePoint, m.optics.x, 1.0).rgb, m.tone.w);
  }
  if (outerWeight > 0.0) rgb = mix(rgb, sampleBackdrop(p - lensNormal * outerBend), outerWeight);
  if (m.finish.w > 0.0 && abs(bend) > 0.01) {
    if (preblurred == 0) center = sampleBackdrop(samplePoint);
    rgb.r += sampleBackdrop(samplePoint + spread).r - center.r;
    rgb.b += sampleBackdrop(samplePoint - spread).b - center.b;
  }

  float gray = dot(float3(rgb), float3(0.2126, 0.7152, 0.0722));
  float chroma = max(rgb.r, max(rgb.g, rgb.b)) - min(rgb.r, min(rgb.g, rgb.b));
  float saturation = m.colorControls.x + m.colorControls.w * (1.0 - chroma);
  float lumaGain = 1.0 - clamp(gray, 0.0, 1.0) * m.tone.z;
  rgb = half3(m.tone.x + gray * lumaGain * (m.tone.y - m.tone.x) + (float3(rgb) - gray) * saturation * lumaGain);
  rgb = (rgb - 0.5) * m.colorControls.y + 0.5;
  rgb *= m.colorControls.z;
  rgb = mix(rgb, half3(m.faceFill.rgb), m.faceFill.a);
  rgb = mix(rgb, half3(m.tint.rgb), m.tint.a);

  float lit = diffuse(normal, p, lightA) + diffuse(normal, p, lightB);
  float rim = 1.0 - smoothstep(0.0, max(m.lighting.z, 0.001), abs(sd.x));
  float reflection = m.lighting.x * rim * (m.lighting.w + 0.38 * lit);
  float glint = m.lighting.y * pow(min(lit, 1.0), 8.0) * slope * 0.48;
  float noise = 0.0;
  if (m.finish.z > 0.0) {
    noise = (fract(sin(dot(floor(p / extras.y), float2(12.9898, 78.233))) * 43758.5453) - 0.5) * m.finish.z;
  }
  float pool = 0.0;
  if (m.touchControls.x > 0.0 && lightB.z > 0.0) pool = lightPool(p, lightB, m.touchControls.x);
  float directional = abs(dot(normal, float2(sin(m.rimControls.z), -cos(m.rimControls.z))));
  float directionalFalloff = pow(max(directional, 0.001), m.rimControls.y);
  float shapedRim = directionalFalloff * rim;
  float outsideRim = (1.0 - coverage)
    * (1.0 - smoothstep(0.0, max(m.shadowControls.w, 0.001), max(0.0, sd.x)))
    * directionalFalloff * m.touchControls.w;
  half3 highlight = mix(half3(1.0), clamp(rgb * 1.25 + half3(0.15), 0.0, 1.0), m.rimControls.w);
  rgb *= 1.0 - m.finish.x * slope * (1.0 - min(lit, 1.0)) * 0.42;
  rgb += half3(reflection + glint + noise + pool * (m.touchControls.y + rim * m.touchControls.z));
  rgb = mix(rgb, highlight, clamp(shapedRim * m.rimControls.x + outsideRim, 0.0, 1.0));
  float alpha = max(coverage, outsideRim) * m.extras.w;
  return half4(clamp(rgb, 0.0, 1.0) * alpha, alpha + shadow * (1.0 - alpha) * m.extras.w);
}
`;
