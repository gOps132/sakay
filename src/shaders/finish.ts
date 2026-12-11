import * as THREE from 'three';

/** Display-space "analog finish": grain, warm vignette, a breath of lifted black. */
export const FinishShader = {
  name: 'FinishShader',
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uTime: { value: 0 },
    uGrain: { value: 0.5 },
    uVignette: { value: 0.5 },
    uVignetteColor: { value: new THREE.Color('#2a1204') },
    uResolution: { value: new THREE.Vector2(1, 1) },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uTime;
    uniform float uGrain;
    uniform float uVignette;
    uniform vec3 uVignetteColor;
    uniform vec2 uResolution;
    varying vec2 vUv;

    float hash(vec2 p) {
      vec3 p3 = fract(vec3(p.xyx) * 0.1031);
      p3 += dot(p3, p3.yzx + 33.33);
      return fract((p3.x + p3.y) * p3.z);
    }

    void main() {
      vec2 centered = vUv - 0.5;
      // Slight chromatic fringing toward the edges.
      vec2 fringe = centered * dot(centered, centered) * 0.006 * uVignette;
      vec3 color = vec3(
        texture2D(tDiffuse, vUv - fringe).r,
        texture2D(tDiffuse, vUv).g,
        texture2D(tDiffuse, vUv + fringe).b
      );

      // Grain sized in CSS-ish pixels, refreshed at 24 fps.
      vec2 cell = floor(vUv * uResolution / 1.6);
      float frame = floor(uTime * 24.0);
      float n = hash(cell + frame * 17.13) + hash(cell * 1.37 - frame * 7.7) - 1.0;
      float l = dot(color, vec3(0.299, 0.587, 0.114));
      color += n * uGrain * 0.085 * (1.0 - l * 0.65);

      float edge = smoothstep(0.28, 0.82, length(centered * vec2(1.05, 1.0)));
      color = mix(color, uVignetteColor * (0.4 + color * 0.6), edge * uVignette);

      gl_FragColor = vec4(color, 1.0);
    }
  `,
};
