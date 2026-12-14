import * as THREE from 'three';
import { rimUniforms } from '../materials';

/** Night/dusk brightness of every lit window, shared by all facades. */
export const facadeUniforms = { uWindowGlow: { value: 0 } };

export type FacadeStyle = 'shopfront' | 'midrise' | 'glass';

const STYLE: Record<FacadeStyle, { bay: number; floor: number; glass: [number, number, number, number]; lit: number }> = {
  shopfront: { bay: 1.3, floor: 3.1, glass: [0.22, 0.78, 0.34, 0.72], lit: 0.48 },
  midrise: { bay: 1.5, floor: 3.3, glass: [0.16, 0.84, 0.3, 0.78], lit: 0.46 },
  glass: { bay: 1.85, floor: 3.6, glass: [0.06, 0.94, 0.14, 0.94], lit: 0.42 },
};

/**
 * Vague, poetic architectural facade material: soft Fresnel atmospheric rim tinting +
 * diffused warm/cool window glow at Night and Rainy Dusk, with no sharp signage clutter.
 */
export function facadeMaterial(style: FacadeStyle): THREE.MeshStandardMaterial {
  const spec = STYLE[style];
  const glassy = style === 'glass';
  const material = new THREE.MeshStandardMaterial({ roughness: glassy ? 0.34 : 0.94, metalness: glassy ? 0.28 : 0 });
  const n = (v: number) => v.toFixed(3);

  material.onBeforeCompile = (shader) => {
    shader.uniforms.uWindowGlow = facadeUniforms.uWindowGlow;
    shader.uniforms.uRimColor = rimUniforms.uRimColor;
    shader.uniforms.uRimStrength = rimUniforms.uRimStrength;
    shader.uniforms.uRimDir = rimUniforms.uRimDir;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vFacade; varying vec3 vFaceN; varying vec3 vSize;')
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        #ifdef USE_INSTANCING
          mat4 sized = instanceMatrix;
        #else
          mat4 sized = modelMatrix;
        #endif
        vSize = vec3(length(sized[0].xyz), length(sized[1].xyz), length(sized[2].xyz));
        vFacade = (position + 0.5) * vSize;
        vFaceN = normal;`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uWindowGlow;
        uniform vec3 uRimColor;
        uniform float uRimStrength;
        uniform vec3 uRimDir;
        varying vec3 vFacade; varying vec3 vFaceN; varying vec3 vSize;
        float facadeHash(vec2 p) { return fract(sin(dot(p, vec2(41.3, 289.1))) * 43758.5453); }
        float windowMask; float windowLit; float windowSeed;`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        {
          float across = abs(vFaceN.x) > 0.5 ? vFacade.z : vFacade.x;
          vec2 g = vec2(across / ${n(spec.bay)}, vFacade.y / ${n(spec.floor)});
          vec2 cell = floor(g);
          vec2 f = fract(g);
          float side = 1.0 - step(0.5, abs(vFaceN.y));
          // Soft-edged window openings so impressions stay painterly rather than rigid CAD grids.
          float wx = smoothstep(${n(spec.glass[0] - 0.04)}, ${n(spec.glass[0] + 0.05)}, f.x)
            * (1.0 - smoothstep(${n(spec.glass[1] - 0.05)}, ${n(spec.glass[1] + 0.04)}, f.x));
          float wy = smoothstep(${n(spec.glass[2] - 0.04)}, ${n(spec.glass[2] + 0.05)}, f.y)
            * (1.0 - smoothstep(${n(spec.glass[3] - 0.05)}, ${n(spec.glass[3] + 0.04)}, f.y));
          windowMask = wx * wy * side * step(g.y + 0.25, vSize.y / ${n(spec.floor)});
          windowSeed = facadeHash(cell + floor(vSize.xz * 13.7));
          windowLit = step(${n(1 - spec.lit)}, windowSeed);
          // Subtle vertical height tint: cooler base, warmer sunlit upper walls.
          float hGrad = clamp(vFacade.y / max(vSize.y, 1.0), 0.0, 1.0);
          diffuseColor.rgb *= mix(0.86, 1.08, hGrad);
          ${
            glassy
              ? `vec3 pane = mix(vec3(0.08, 0.12, 0.18), vec3(0.24, 0.35, 0.45), hGrad);
          pane *= 0.85 + 0.28 * facadeHash(cell);
          diffuseColor.rgb = mix(diffuseColor.rgb, pane, windowMask * 0.85);`
              : `diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * 0.40, windowMask * 0.85);
          diffuseColor.rgb *= 1.0 - 0.08 * smoothstep(0.88, 0.98, f.y) * side;`
          }
        }`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
        {
          // Soft atmospheric Fresnel rim catching golden-hour sun or night horizon glow.
          vec3 rimV = normalize(vViewPosition);
          float rim = pow(1.0 - clamp(dot(normal, rimV), 0.0, 1.0), 2.8);
          vec3 rimWorldN = inverseTransformDirection(normal, viewMatrix);
          float facing = clamp(0.45 + 0.55 * dot(rimWorldN, uRimDir) + 0.35 * rimWorldN.y, 0.0, 1.0);
          totalEmissiveRadiance += uRimColor * (diffuseColor.rgb * 0.65 + 0.35) * rim * facing * uRimStrength * 0.34;

          // Warm sodium / tungsten & occasional cool-TV window glow at Night & Rainy Dusk.
          vec3 warm = mix(vec3(1.0, 0.64, 0.30), vec3(0.72, 0.84, 1.0), step(${n(glassy ? 0.68 : 0.88)}, windowSeed));
          float far = smoothstep(18.0, 75.0, length(vViewPosition));
          float strength = (0.45 + windowSeed) * mix(0.55 + 0.85 * step(0.95, windowSeed), 1.0 + 1.8 * step(0.93, windowSeed), far);
          totalEmissiveRadiance += warm * windowMask * windowLit * uWindowGlow * strength * ${n(glassy ? 1.05 : 1.55)};
        }`,
      );
  };
  material.customProgramCacheKey = () => `sakay-impression-facade-${style}`;
  return material;
}
