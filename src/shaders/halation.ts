import * as THREE from 'three';

/** Linear-HDR composite: astigmatism, shafts and halation (`scatter.ts`), milky veil and lens flare. */
export const HalationShader = {
  name: 'HalationShader',
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uSunScreen: { value: new THREE.Vector2(0.5, 0.6) },
    uSunVisibility: { value: 1 },
    uScatter: { value: 1 },
    uTint: { value: new THREE.Color('#ffb36a') },
    uAspect: { value: 1.6 },
    /** Half-resolution starburst from `StreakPass`. */
    tStreaks: { value: null as THREE.Texture | null },
    /** Light shafts and film halation from the scatter pass. */
    tScatter: { value: null as THREE.Texture | null },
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
    uniform sampler2D tScatter;
    uniform float uAstigmatism;
    varying vec2 vUv;

    float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

    float disc(vec2 p, vec2 center, float radius) {
      return smoothstep(radius, radius * 0.55, length(p - center));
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

      return color + texture2D(tStreaks, vUv).rgb;
    }

    void main() {
      vec3 color = texture2D(tDiffuse, vUv).rgb;
      if (uAstigmatism > 0.001) color = astigmatism(color);
      vec2 aspect = vec2(uAspect, 1.0);
      vec2 toSun = uSunScreen - vUv;
      float sunDist = length(toSun * aspect);
      float strength = uScatter * uSunVisibility;

      color += texture2D(tScatter, vUv).rgb;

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
