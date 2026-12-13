import * as THREE from 'three';
import { canvasTexture } from '../materials';

/** Night/dusk brightness of every lit window, shared by all facades. */
export const facadeUniforms = { uWindowGlow: { value: 0 } };

export type FacadeStyle = 'shopfront' | 'midrise' | 'glass';

const STYLE: Record<FacadeStyle, { bay: number; floor: number; glass: [number, number, number, number]; lit: number }> = {
  shopfront: { bay: 1.15, floor: 3.0, glass: [0.18, 0.82, 0.34, 0.74], lit: 0.55 },
  midrise: { bay: 1.35, floor: 3.2, glass: [0.14, 0.86, 0.3, 0.8], lit: 0.52 },
  glass: { bay: 1.7, floor: 3.5, glass: [0.04, 0.96, 0.12, 0.96], lit: 0.45 },
};

/**
 * Facade with a window grid computed from each box's own size, so one instanced
 * unit cube serves every building.
 */
export function facadeMaterial(style: FacadeStyle): THREE.MeshStandardMaterial {
  const spec = STYLE[style];
  const glassy = style === 'glass';
  const material = new THREE.MeshStandardMaterial({ roughness: glassy ? 0.28 : 0.92, metalness: glassy ? 0.35 : 0 });
  const n = (v: number) => v.toFixed(3);

  material.onBeforeCompile = (shader) => {
    shader.uniforms.uWindowGlow = facadeUniforms.uWindowGlow;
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
          windowMask = step(${n(spec.glass[0])}, f.x) * step(f.x, ${n(spec.glass[1])})
            * step(${n(spec.glass[2])}, f.y) * step(f.y, ${n(spec.glass[3])}) * side;
          windowMask *= step(g.y + 0.2, vSize.y / ${n(spec.floor)});
          windowSeed = facadeHash(cell + floor(vSize.xz * 13.7));
          windowLit = step(${n(1 - spec.lit)}, windowSeed);
          ${
            glassy
              ? `// Curtain wall: sky-tinted panes, brighter toward the top.
          vec3 pane = mix(vec3(0.07, 0.11, 0.16), vec3(0.24, 0.36, 0.46), clamp(vFacade.y / vSize.y, 0.0, 1.0));
          pane *= 0.85 + 0.3 * facadeHash(cell);
          diffuseColor.rgb = mix(diffuseColor.rgb, pane, windowMask);`
              : `diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * 0.34, windowMask);
          diffuseColor.rgb *= 1.0 - 0.12 * step(0.93, f.y) * side;`
          }
        }`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
        {
          vec3 warm = mix(vec3(1.0, 0.62, 0.28), vec3(0.72, 0.84, 1.0), step(${n(glassy ? 0.7 : 0.9)}, windowSeed));
          // Panes close by stay soft (they fill the window); distant ones are pinpricks
          // and need the radiance, a few far brighter, for the eye to streak.
          float far = smoothstep(18.0, 75.0, length(vViewPosition));
          float strength = (0.5 + windowSeed) * mix(0.55 + 0.9 * step(0.95, windowSeed), 1.0 + 1.9 * step(0.93, windowSeed), far);
          totalEmissiveRadiance += warm * windowMask * windowLit * uWindowGlow * strength * ${n(glassy ? 1.1 : 1.6)};
        }`,
      );
  };
  material.customProgramCacheKey = () => `sakay-facade-${style}`;
  return material;
}

/**
 * Night windows for an exterior model: the faces on the palette's `glass` slot glow
 * with the facades, pane by pane. Nothing else about the authored material changes.
 */
export function litWindows(material: THREE.MeshStandardMaterial): void {
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uWindowGlow = facadeUniforms.uWindowGlow;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vPane;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvPane = position;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uWindowGlow;\nvarying vec3 vPane;')
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
        {
          // Slot 3 of the 5x1 palette is glass.
          float glass = step(0.6, vMapUv.x) * step(vMapUv.x, 0.8);
          vec3 cell = floor(vPane / vec3(2.96, 3.3, 2.96) + 0.5);
          float seed = fract(sin(dot(cell, vec3(41.3, 289.1, 97.7))) * 43758.5453);
          totalEmissiveRadiance += vec3(1.0, 0.62, 0.28) * glass * step(0.45, seed) * uWindowGlow * (0.3 + 0.6 * seed);
        }`,
      );
  };
  material.customProgramCacheKey = () => 'sakay-exterior';
}

const SIGN_TEXT: [string, string, string][] = [
  ['SARI-SARI', '#f2e3c2', '#9c3524'],
  ['PHARMACY', '#e8f1ea', '#23704a'],
  ['LECHON', '#f4c95d', '#5a2415'],
  ['LOAD HERE', '#d8e6f5', '#244a7c'],
  ['CARENDERIA', '#f6ded2', '#7a2f2a'],
  ['PAWNSHOP', '#ffd75e', '#1d2f55'],
];

export function signMaterial(text: string, background: string, ink: string, width = 256): THREE.MeshStandardMaterial {
  const map = canvasTexture(width, 64, (ctx) => {
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, width, 64);
    ctx.fillStyle = ink;
    ctx.font = '800 32px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, width / 2, 34, width - 20);
  });
  return new THREE.MeshStandardMaterial({ map, emissive: '#ffffff', emissiveMap: map, emissiveIntensity: 0 });
}

export const shopSigns = (): THREE.MeshStandardMaterial[] => SIGN_TEXT.map(([t, bg, ink]) => signMaterial(t, bg, ink));
