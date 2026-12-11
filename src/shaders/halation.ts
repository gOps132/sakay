import * as THREE from 'three';

/** Linear-HDR pass: astigmatism, crepuscular scatter, milky veil, film halation and lens flare. */
export const HalationShader = {
  name: 'HalationShader',
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uSunScreen: { value: new THREE.Vector2(0.5, 0.6) },
    uSunVisibility: { value: 1 },
    uScatter: { value: 1 },
    uTint: { value: new THREE.Color('#ffb36a') },
    uAspect: { value: 1.6 },
    /** Blurred, thresholded highlights (borrowed from the bloom pass). */
    tStreaks: { value: null as THREE.Texture | null },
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
    uniform sampler2D tDiffuse;
    uniform vec2 uSunScreen;
    uniform float uSunVisibility;
    uniform float uScatter;
    uniform vec3 uTint;
    uniform float uAspect;
    uniform sampler2D tStreaks;
    uniform float uAstigmatism;
    varying vec2 vUv;

    float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

    vec3 highlight(vec2 uv, float threshold) {
      vec3 c = texture2D(tDiffuse, uv).rgb;
      float l = luma(c);
      return c * (max(l - threshold, 0.0) / max(l, 0.001));
    }

    float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }

    float disc(vec2 p, vec2 center, float radius) {
      return smoothstep(radius, radius * 0.55, length(p - center));
    }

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
        vec3 light = max(texture2D(tStreaks, vUv + stepUv * t).rgb - own, 0.0)
          + max(texture2D(tStreaks, vUv - stepUv * t).rgb - own, 0.0);
        sum += min(light, vec3(8.0)) * falloff * spectrum;
        norm += falloff;
      }
      return sum / norm;
    }

    vec3 astigmatism(vec3 color) {
      float amount = uAstigmatism;
      // Directional defocus: soft along the primary axis, sharp across it.
      vec2 primary = vec2(-0.17, 0.985);
      // Steps stay within a couple of pixels, or the smear splits into ghost copies.
      vec2 blurStep = vec2(primary.x / uAspect, primary.y) * (0.0009 + 0.0006 * amount);
      vec3 smear = (
        texture2D(tDiffuse, vUv + blurStep).rgb + texture2D(tDiffuse, vUv - blurStep).rgb +
        (texture2D(tDiffuse, vUv + blurStep * 2.0).rgb + texture2D(tDiffuse, vUv - blurStep * 2.0).rgb) * 0.6
      ) / 3.2;
      color = mix(color, smear, clamp(amount * 0.4, 0.0, 0.65));

      vec3 own = texture2D(tStreaks, vUv).rgb;
      float jitter = hash(vUv * 517.0);
      float reach = 0.55 + 0.45 * amount;   // streaks lengthen as the dial rises
      vec3 light = streak(primary, 0.24 * reach, own, jitter, 20)
        + streak(vec2(0.766, 0.643), 0.1 * reach, own, jitter, 10) * 0.45
        + streak(vec2(-0.866, 0.5), 0.085 * reach, own, jitter, 8) * 0.36;
      // Lift faint sources (lit windows, LEDs) while keeping headlights from clipping.
      light *= 1.7 / (1.0 + light * 0.8);
      return color + light * amount;
    }

    void main() {
      vec3 color = texture2D(tDiffuse, vUv).rgb;
      if (uAstigmatism > 0.001) color = astigmatism(color);
      vec2 aspect = vec2(uAspect, 1.0);
      vec2 toSun = uSunScreen - vUv;
      float sunDist = length(toSun * aspect);
      float strength = uScatter * uSunVisibility;

      // Light shafts: march toward the sun, gathering bright pixels.
      const int STEPS = 28;
      vec2 delta = toSun / float(STEPS) * 0.82;
      vec2 uv = vUv + delta * hash(vUv * 731.0);
      vec3 shafts = vec3(0.0);
      float weight = 1.0;
      for (int i = 0; i < STEPS; i++) {
        uv += delta;
        shafts += min(highlight(uv, 0.85), vec3(5.0)) * weight;
        weight *= 0.935;
      }
      shafts /= float(STEPS) * 0.45;
      color += shafts * uTint * strength * 0.34 * smoothstep(1.7, 0.1, sunDist);

      // Red-orange halation bleeding around highlights, as on film stock.
      vec3 halo = vec3(0.0);
      for (int i = 0; i < 10; i++) {
        float a = float(i) * 0.628318 + hash(vUv * 311.0) * 0.6;
        vec2 offset = vec2(cos(a), sin(a)) / aspect * (i % 2 == 0 ? 0.018 : 0.036);
        halo += min(highlight(vUv + offset, 0.75), vec3(4.0));
      }
      color += halo / 10.0 * vec3(1.0, 0.45, 0.2) * uScatter * 0.28;

      // Milky veil: lifts the shadows, strongest around the sun.
      float veil = exp(-sunDist * sunDist * 2.4);
      color += uTint * strength * (veil * 0.17 + 0.022);
      color = mix(color, uTint * (0.35 + luma(color) * 0.8), clamp(veil * strength * 0.22, 0.0, 0.5));

      // Glare core, anamorphic smear and a few ghosts.
      vec2 p = (vUv - uSunScreen) * aspect;
      color += uTint * exp(-dot(p, p) * 30.0) * strength * 0.42;
      color += uTint * exp(-abs(p.y) * 26.0) * exp(-abs(p.x) * 2.2) * strength * 0.07;

      vec2 axis = vec2(0.5) - uSunScreen;
      vec2 q = vUv * aspect;
      color += vec3(1.0, 0.62, 0.34) * disc(q, (uSunScreen + axis * 1.35) * aspect, 0.055) * strength * 0.028;
      color += vec3(0.55, 0.85, 0.75) * disc(q, (uSunScreen + axis * 1.72) * aspect, 0.028) * strength * 0.03;
      color += vec3(1.0, 0.8, 0.55) * disc(q, (uSunScreen + axis * 2.25) * aspect, 0.12) * strength * 0.014;

      gl_FragColor = vec4(color, 1.0);
    }
  `,
};
