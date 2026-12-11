import * as THREE from 'three';

/** Shared by every rim-lit material, so one write relights the whole cabin. */
export const rimUniforms = {
  uRimColor: { value: new THREE.Color('#ffb866') },
  uRimStrength: { value: 1 },
  /** Cabin-space direction the backlight comes from. */
  uRimDir: { value: new THREE.Vector3(1, 0.2, 0) },
};

/**
 * Standard material with a soft fresnel edge that stands in for backlight
 * wrapping around a silhouette.
 */
export function createRimMaterial(
  params: THREE.MeshStandardMaterialParameters,
  rimScale = 1,
): THREE.MeshStandardMaterial {
  const material = new THREE.MeshStandardMaterial({ roughness: 0.78, metalness: 0, ...params });
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uRimColor = rimUniforms.uRimColor;
    shader.uniforms.uRimStrength = rimUniforms.uRimStrength;
    shader.uniforms.uRimScale = { value: rimScale };
    shader.uniforms.uRimDir = rimUniforms.uRimDir;
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform vec3 uRimColor;
        uniform float uRimStrength;
        uniform float uRimScale;
        uniform vec3 uRimDir;`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
        {
          vec3 rimV = normalize(vViewPosition);
          float rim = pow(1.0 - clamp(dot(normal, rimV), 0.0, 1.0), 2.6);
          vec3 rimWorldN = inverseTransformDirection(normal, viewMatrix);
          // Edges turned toward the live sun (and the ceiling) catch the most.
          float facing = clamp(0.55 + 0.5 * dot(rimWorldN, uRimDir) + 0.35 * rimWorldN.y, 0.0, 1.0);
          totalEmissiveRadiance += uRimColor * (diffuseColor.rgb * 0.7 + 0.3)
            * rim * facing * uRimStrength * uRimScale;
        }`,
      );
  };
  material.customProgramCacheKey = () => 'sakay-rim';
  return material;
}

const cache = new Map<string, THREE.MeshStandardMaterial>();

/** Cached rim material per colour/roughness pair, shared across riders. */
export function cloth(color: string, roughness = 0.82): THREE.MeshStandardMaterial {
  const key = `${color}:${roughness}`;
  let material = cache.get(key);
  if (!material) {
    material = createRimMaterial({ color, roughness });
    cache.set(key, material);
  }
  return material;
}

/** Frees the shared rider materials. */
export function disposeCloth(): void {
  for (const material of cache.values()) material.dispose();
  cache.clear();
}

/** Small helper for procedurally painted textures. */
export function canvasTexture(
  width: number,
  height: number,
  paint: (ctx: CanvasRenderingContext2D) => void,
): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2D canvas unavailable');
  paint(ctx);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  return texture;
}

export function box(
  parent: THREE.Object3D,
  size: [number, number, number],
  position: [number, number, number],
  material: THREE.Material,
  shadows = true,
): THREE.Mesh {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(...size), material);
  mesh.position.set(...position);
  mesh.castShadow = shadows;
  mesh.receiveShadow = shadows;
  parent.add(mesh);
  return mesh;
}
