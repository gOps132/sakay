import * as THREE from 'three';

const vertexShader = /* glsl */ `
  varying vec2 vUv;
  varying vec2 vSize;
  varying vec3 vWorld;
  uniform vec2 uSize;
  void main() {
    vUv = uv;
    vSize = uSize;
    vec4 world = modelMatrix * vec4(position, 1.0);
    vWorld = world.xyz;
    gl_Position = projectionMatrix * viewMatrix * world;
  }
`;

export interface FilmUniforms {
  uSunDir: { value: THREE.Vector3 };
  uSunColor: { value: THREE.Color };
  uSunStrength: { value: number };
  uSkyColor: { value: THREE.Color };
}

/** Perforated one-way vision film: a dot lattice that catches and spreads sunlight. */
export function createFilmMaterial(width: number, height: number, shared: FilmUniforms): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: { ...shared, uSize: { value: new THREE.Vector2(width, height) } },
    vertexShader,
    fragmentShader: /* glsl */ `
      uniform vec3 uSunDir;
      uniform vec3 uSunColor;
      uniform float uSunStrength;
      uniform vec3 uSkyColor;
      varying vec2 vUv;
      varying vec2 vSize;
      varying vec3 vWorld;

      void main() {
        // Hex lattice of holes, 17 mm pitch.
        vec2 p = vUv * vSize / 0.017;
        p.y *= 1.1547;
        p.x += mod(floor(p.y), 2.0) * 0.5;
        vec2 cell = fract(p) - 0.5;
        float aa = clamp(fwidth(p.x), 0.02, 0.9);
        float hole = 1.0 - smoothstep(0.33 - aa * 0.5, 0.33 + aa * 0.5, length(cell));
        // Fade to average coverage when the lattice is below pixel size (no moire).
        hole = mix(hole, 0.36, smoothstep(0.35, 0.8, aa));

        vec3 view = normalize(vWorld - cameraPosition);
        float toward = max(dot(view, uSunDir), 0.0);
        float scatter = pow(toward, 14.0) * 2.4 + pow(toward, 3.0) * 0.5;

        vec3 mesh = uSkyColor * 0.12 + uSunColor * uSunStrength * (0.1 + scatter * 0.75);
        // Soft bleed through each perforation.
        vec3 glint = uSunColor * uSunStrength * hole * (0.12 + scatter * 0.9);
        float alpha = mix(0.66, 0.1, hole);

        float edge = smoothstep(0.0, 0.05, vUv.y);
        gl_FragColor = vec4(mesh * (1.0 - hole) + glint, alpha * edge + hole * 0.08);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
}

export interface RainUniforms {
  uTime: { value: number };
  uRain: { value: number };
  uLight: { value: THREE.Color };
  uSpeed: { value: number };
}

/** Beads and running drops on the inside-facing glass. */
export function createRainGlassMaterial(width: number, height: number, shared: RainUniforms): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: { ...shared, uSize: { value: new THREE.Vector2(width, height) } },
    vertexShader,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uRain;
      uniform float uSpeed;
      uniform vec3 uLight;
      varying vec2 vUv;
      varying vec2 vSize;
      varying vec3 vWorld;

      float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }

      // Returns (body, highlight) for a lens-like drop.
      vec2 drop(vec2 d, float r) {
        float dist = length(d);
        float body = smoothstep(r, r * 0.65, dist);
        float glint = smoothstep(r * 0.55, 0.0, length(d + vec2(r * 0.15, r * 0.38)));
        return vec2(body, glint);
      }

      void main() {
        vec2 m = vUv * vSize;            // metres
        m.x += vWorld.z * 0.001;
        float slant = clamp(uSpeed / 14.0, 0.0, 1.0) * 0.35;
        vec2 p = vec2(m.x + m.y * slant, m.y);

        vec2 acc = vec2(0.0);

        // Resting beads.
        for (int layer = 0; layer < 2; layer++) {
          float s = layer == 0 ? 0.034 : 0.019;
          vec2 g = p / s + float(layer) * 7.3;
          vec2 id = floor(g);
          vec2 f = fract(g) - 0.5;
          float seed = hash(id);
          if (seed > 0.55) {
            vec2 jitter = vec2(hash(id + 3.1), hash(id + 5.7)) - 0.5;
            float life = fract(uTime * 0.07 + seed * 9.0);
            acc += drop(f - jitter * 0.55, 0.2 * (0.5 + seed * 0.6)) * smoothstep(1.0, 0.7, life);
          }
        }

        // Runners with trails.
        float columns = p.x / 0.075;
        float col = floor(columns);
        float seed = hash(vec2(col, 4.2));
        float speed = 0.09 + seed * 0.22;
        float head = vSize.y - fract(uTime * speed / vSize.y + seed * 11.0) * (vSize.y + 0.3);
        float wobble = sin(m.y * 38.0 + col) * 0.006;
        float dx = (fract(columns) - 0.5) * 0.075 + wobble;
        acc += drop(vec2(dx, (m.y - head) * 0.72), 0.013 + seed * 0.007) * 1.3;
        float trail = smoothstep(0.006, 0.0, abs(dx)) * step(head, m.y) * smoothstep(0.28, 0.0, m.y - head);
        acc.x += trail * 0.55;
        acc.y += trail * step(0.5, fract(m.y * 70.0 + seed)) * 0.25;

        float mist = 0.06;
        float alpha = clamp(mist + acc.x * 0.22 + acc.y * 0.65, 0.0, 0.85) * uRain;
        vec3 color = mix(uLight * 0.35, uLight * 1.9, clamp(acc.y, 0.0, 1.0));
        gl_FragColor = vec4(color, alpha);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
}
