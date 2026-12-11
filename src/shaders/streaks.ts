import * as THREE from 'three';

/**
 * Astigmatic starburst, drawn at half CSS resolution from the bloom pass's softened
 * highlights. `halation.ts` adds the result over the full-resolution frame.
 */
export const StreakShader = {
  name: 'StreakShader',
  uniforms: {
    tHighlights: { value: null as THREE.Texture | null },
    uAspect: { value: 1.6 },
    uAstigmatism: { value: 0 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tHighlights;
    uniform float uAspect;
    uniform float uAstigmatism;
    varying vec2 vUv;

    float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }

    /*
     * One streak axis, marched both ways. Only light brighter than this pixel
     * counts, so lamps spill into the dark while broad bright sky stays put.
     */
    vec3 streak(vec2 axis, float reach, vec3 own, float jitter, int taps) {
      vec2 stepUv = vec2(axis.x / uAspect, axis.y) * reach;
      vec3 sum = vec3(0.0);
      float norm = 0.0;
      for (int i = 0; i < taps; i++) {
        float t = (float(i) + 0.2 + jitter * 0.8) / float(taps);
        t *= sqrt(t);                       // denser near the source
        float falloff = exp(-3.4 * t);
        // Dispersion: red carries further, with a faint spectral fringe at the tips.
        vec3 spectrum = exp(-t * vec3(-0.5, 0.0, 0.55))
          * (1.0 + 0.55 * t * cos(t * 11.0 + vec3(0.0, 2.1, 4.2)));
        vec3 light = max(texture2D(tHighlights, vUv + stepUv * t).rgb - own, 0.0)
          + max(texture2D(tHighlights, vUv - stepUv * t).rgb - own, 0.0);
        sum += min(light, vec3(8.0)) * falloff * spectrum;
        norm += falloff;
      }
      return sum / norm;
    }

    void main() {
      float amount = uAstigmatism;
      vec3 own = texture2D(tHighlights, vUv).rgb;
      float jitter = hash(vUv * 517.0);
      float reach = 0.55 + 0.45 * amount;   // streaks lengthen as the dial rises
      vec3 light = streak(vec2(-0.17, 0.985), 0.24 * reach, own, jitter, 24)
        + streak(vec2(0.766, 0.643), 0.1 * reach, own, jitter, 12) * 0.45
        + streak(vec2(-0.866, 0.5), 0.085 * reach, own, jitter, 10) * 0.36;
      // Lift faint sources (lit windows, LEDs) while keeping headlights from clipping.
      light *= 1.7 / (1.0 + light * 0.8);
      gl_FragColor = vec4(light * amount, 1.0);
    }
  `,
};
