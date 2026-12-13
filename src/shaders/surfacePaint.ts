import type * as THREE from 'three';

/**
 * Brushwork painted onto the surfaces themselves: dabs live in object space, so they ride with
 * a swaying commuter or a passing building instead of sliding over the lens. Everything sits
 * behind one uniform branch and costs only two varyings while the paint is off.
 */
export const surfacePaintUniforms = {
  uPaintStrength: { value: 0 },
  /** 0..1, small to large dabs. */
  uPaintBrush: { value: 0.5 },
  /** 0..1, relief along the edge of each dab. */
  uPaintImpasto: { value: 0.55 },
  /** Stepped clock for any boil in the brushwork; unused by the baseline look. */
  uPaintTime: { value: 0 },
};

export type PaintKind = 'commuter' | 'prop' | 'cabin' | 'city';

const KIND: Record<PaintKind, number> = { commuter: 0, prop: 1, cabin: 2, city: 3 };

const VARYINGS = /* glsl */ `
  varying vec3 vPaintPosition;
  varying vec3 vPaintNormal;
`;

const VERTEX = /* glsl */ `
  {
    // Skinned riders paint in bind pose, so the dabs are carried by the bones.
    #ifdef USE_SKINNING
      vec3 paintScale = vec3(1.0);
    #else
      #ifdef USE_INSTANCING
        mat4 paintBasis = instanceMatrix;
      #else
        mat4 paintBasis = modelMatrix;
      #endif
      vec3 paintScale = vec3(length(paintBasis[0].xyz), length(paintBasis[1].xyz), length(paintBasis[2].xyz));
    #endif
    vPaintPosition = position * paintScale;
    // Sized boxes get their own pattern; it follows the box, not the floating origin.
    #ifdef USE_INSTANCING
      vPaintPosition += paintScale * vec3(7.31, 3.77, 5.13);
    #endif
    vPaintNormal = normal / max(paintScale, vec3(1e-4));
  }
`;

const FRAGMENT_PARS = /* glsl */ `
  uniform float uPaintStrength, uPaintBrush, uPaintImpasto, uPaintTime;

  // Art-direction table: dab cell in metres, stroke angle, value break, hue break.
  #if SURFACE_PAINT_KIND == 0
    const vec4 PAINT_PROFILE = vec4(0.045, 1.35, 0.36, 0.11);
  #elif SURFACE_PAINT_KIND == 1
    const vec4 PAINT_PROFILE = vec4(0.03, 0.9, 0.30, 0.09);
  #elif SURFACE_PAINT_KIND == 2
    const vec4 PAINT_PROFILE = vec4(0.09, 0.15, 0.34, 0.10);
  #else
    const vec4 PAINT_PROFILE = vec4(0.55, 0.05, 0.38, 0.13);
  #endif
  const vec3 PAINT_COOL = vec3(0.86, 0.89, 1.20);
  const vec3 PAINT_WARM = vec3(1.11, 1.01, 0.84);
  const vec3 PAINT_LUMA = vec3(0.2126, 0.7152, 0.0722);

  vec3 paintHash(vec2 cell) {
    vec3 p = fract(cell.xyx * vec3(0.1031, 0.1030, 0.0973));
    p += dot(p, p.yxz + 33.33);
    return fract((p.xxy + p.yxx) * p.zyx);
  }

  // Overlapping oriented dabs on one plane, p in cells. x value, y relief, z hue.
  vec3 paintDabs(vec2 p, float angle) {
    vec2 first = floor(p - 0.5);
    vec3 dab = vec3(0.0);
    for (int i = 0; i < 4; ++i) {
      vec2 cell = first + vec2(i % 2, i / 2);
      vec3 rnd = paintHash(cell);
      vec2 delta = p - cell - 0.5 - 0.5 * (rnd.xy - 0.5);
      float a = angle + 1.1 * (rnd.z - 0.5);
      vec2 axis = vec2(cos(a), sin(a));
      vec2 q = vec2(dot(delta, axis), dot(delta, vec2(-axis.y, axis.x)));
      float reach = length(q * vec2(0.62, 1.55)) + 0.07 * sin(q.y * 27.0 + rnd.x * 19.0);
      float mask = 1.0 - smoothstep(0.5, 0.72, reach);
      vec3 pigment = vec3(rnd.x - 0.5, clamp(q.y * 2.6, -1.0, 1.0) * smoothstep(0.2, 0.55, reach), rnd.y - 0.5);
      dab = mix(dab, pigment, mask);
    }
    return dab;
  }

  vec3 paintTriplanar(vec3 p, vec3 n, float angle) {
    vec3 w = n * n;
    w *= w;
    w /= max(w.x + w.y + w.z, 1e-5);
    vec3 dab = vec3(0.0);
    if (w.x > 0.02) dab += w.x * paintDabs(p.zy, angle);
    if (w.y > 0.02) dab += w.y * paintDabs(p.xz + 17.0, angle);
    if (w.z > 0.02) dab += w.z * paintDabs(p.xy + 41.0, angle);
    return dab;
  }
`;

const FRAGMENT = /* glsl */ `
  if (uPaintStrength > 0.001) {
    float cellSize = PAINT_PROFILE.x * mix(0.6, 1.4, uPaintBrush);
    float detail = 1.0;
    #if SURFACE_PAINT_KIND == 0 && defined(USE_MAP)
      // Palette U below .2 is skin: quieter paint keeps faces readable.
      if (vMapUv.x < 0.2) detail = 0.4;
    #endif
    // Dabs fade out before they shrink to pixels, so distant walls do not shimmer.
    float footprint = length(fwidth(vPaintPosition)) / cellSize;
    float amount = uPaintStrength * detail * (1.0 - smoothstep(0.3, 0.8, footprint));
    vec3 dab = amount > 0.001
      ? paintTriplanar(vPaintPosition / cellSize, normalize(vPaintNormal), PAINT_PROFILE.y)
      : vec3(0.0);

    vec3 painted = outgoingLight;
    painted *= 1.0 + amount * (PAINT_PROFILE.z * dab.x + 0.26 * uPaintImpasto * dab.y);
    painted *= 1.0 + amount * PAINT_PROFILE.w * dab.z * vec3(1.6, 0.1, -1.8);

    // Soft value steps in log space; the dabs ragged their boundaries.
    float luma = max(dot(painted, PAINT_LUMA), 1e-4);
    float level = log2(luma) * 1.5 + 0.4 * dab.x * amount;
    float stepped = floor(level) + smoothstep(0.22, 0.78, fract(level));
    painted *= mix(1.0, exp2((stepped - level) / 1.5), 0.55 * uPaintStrength * detail);

    // Warm golden key, cool violet-indigo shade: judged by light received, not by albedo.
    float shade = luma / max(dot(diffuseColor.rgb, PAINT_LUMA), 0.04);
    vec3 temperature = mix(PAINT_COOL, PAINT_WARM, smoothstep(0.3, 1.2, shade));
    painted *= mix(vec3(1.0), temperature, 0.65 * uPaintStrength);
    outgoingLight = painted;
  }
`;

/**
 * Chains the paint onto a lit material (standard or Lambert), after any hook it already has.
 * Safe to call twice on a shared material.
 */
export function applySurfacePaint<T extends THREE.Material>(material: T, kind: PaintKind): T {
  if (material.userData.surfacePaint) return material;
  material.userData.surfacePaint = kind;
  const compile = material.onBeforeCompile.bind(material);
  // Read before wrapping: the default key is the source of `onBeforeCompile` itself.
  const key = material.customProgramCacheKey();
  material.onBeforeCompile = (shader, renderer) => {
    compile(shader, renderer);
    Object.assign(shader.uniforms, surfacePaintUniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${VARYINGS}`)
      .replace('#include <fog_vertex>', `#include <fog_vertex>\n${VERTEX}`);
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>\n#define SURFACE_PAINT_KIND ${KIND[kind]}\n${VARYINGS}${FRAGMENT_PARS}`,
      )
      .replace('#include <opaque_fragment>', `${FRAGMENT}\n#include <opaque_fragment>`);
  };
  material.customProgramCacheKey = () => `${key}|paint-${kind}`;
  return material;
}

/** Paints every opaque lit material below `root`, leaving glass and lit signs alone. */
export function paintSurfaces(root: THREE.Object3D, kind: PaintKind): void {
  root.traverse((object) => {
    const { material } = object as THREE.Mesh;
    if (!material) return;
    for (const each of [material].flat() as THREE.MeshStandardMaterial[]) {
      const lit = each.isMeshStandardMaterial || (each as THREE.Material as THREE.MeshLambertMaterial).isMeshLambertMaterial;
      if (lit && !each.transparent && !each.emissiveMap) applySurfacePaint(each, kind);
    }
  });
}
