import * as THREE from 'three';

/**
 * Multi-stop atmospheric sky dome with hazy distant island & ridge silhouettes
 * (Mactan, Olango, Bohol mountains, Cebu highlands) anchored to true compass bearings.
 */
export function createSkyMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uTop: { value: new THREE.Color() },
      uHorizon: { value: new THREE.Color() },
      uSunColor: { value: new THREE.Color() },
      uSunDir: { value: new THREE.Vector3(1, 0.2, 0) },
      uSunDisk: { value: 1 },
      uHeading: { value: 0 },
      uNightGlow: { value: 0 },
    },
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = position;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;

      uniform vec3 uTop;
      uniform vec3 uHorizon;
      uniform vec3 uSunColor;
      uniform vec3 uSunDir;
      uniform float uSunDisk;
      uniform float uHeading;
      uniform float uNightGlow;
      varying vec3 vDir;

      /** Smooth poetic distant island/mountain ridge elevation (radians above horizon) by world compass azimuth. */
      float ridgeHeight(float az) {
        // Multi-frequency low mountain silhouettes: Bohol hills (SE ~2.45 rad), Mactan low coast (E ~1.45 rad),
        // Cebu highlands (NW ~5.5 rad).
        float bohol = exp(-pow(sin((az - 2.48) * 0.5) * 2.5, 2.0)) * (0.024 + 0.012 * sin(az * 13.0) + 0.006 * cos(az * 27.0));
        float mactan = exp(-pow(sin((az - 1.42) * 0.5) * 2.8, 2.0)) * (0.011 + 0.004 * sin(az * 19.0 + 1.2));
        float olango = exp(-pow(sin((az - 1.72) * 0.5) * 6.5, 2.0)) * 0.009;
        float busay = exp(-pow(sin((az - 5.45) * 0.5) * 1.4, 2.0)) * (0.052 + 0.018 * sin(az * 7.0 + 0.6) + 0.009 * cos(az * 17.0));
        return max(max(bohol, mactan), max(olango, busay));
      }

      void main() {
        vec3 dir = normalize(vDir);
        float h = clamp(dir.y, 0.0, 1.0);

        // Multi-stop poetic horizon -> warm apricot/rose-violet mid-band -> zenith gradient.
        vec3 midBand = mix(uHorizon, uTop, 0.36) + vec3(0.08, 0.025, 0.065) * (1.0 - uNightGlow);
        vec3 lowGrad = mix(uHorizon, midBand, smoothstep(0.0, 0.24, h));
        vec3 color = mix(lowGrad, uTop, pow(clamp((h - 0.08) / 0.92, 0.0, 1.0), 0.58));

        // Subtle luminous horizon mist band (warm glow at golden hour, silvery-violet at dusk, city skyglow at night).
        float horizonGlow = exp(-abs(dir.y) * 13.0);
        vec3 glowTint = mix(uSunColor * 0.35 + uHorizon * 0.25, vec3(0.45, 0.30, 0.42), uNightGlow);
        color += glowTint * horizonGlow * (0.28 + 0.22 * uSunDisk);

        // Sun disk & atmospheric scatter halo.
        float s = max(dot(dir, uSunDir), 0.0);
        color += uSunColor * (pow(s, 1400.0) * 22.0 + pow(s, 90.0) * 2.2 + pow(s, 8.0) * 0.55) * uSunDisk;

        // Hazy distant island/mountain horizon silhouette (Mactan, Olango, Bohol, Cebu highlands).
        if (dir.y > -0.02 && dir.y < 0.09) {
          // Cabin space: -Z is forward, +X is right. Rotate by uHeading to get true compass azimuth (0 = N, pi/2 = E).
          float relAz = atan(dir.x, -dir.z);
          float worldAz = relAz + uHeading;
          float ridge = ridgeHeight(worldAz);
          float mask = smoothstep(ridge + 0.004, ridge - 0.003, dir.y) * smoothstep(-0.015, 0.001, dir.y);
          // Atmospheric Fresnel mist keeps distant ridges low-contrast and dreamy.
          vec3 ridgeCol = mix(uTop * 0.42 + uHorizon * 0.48, vec3(0.06, 0.08, 0.14), uNightGlow);
          float mistFade = mix(0.42, 0.62, uNightGlow);
          color = mix(color, ridgeCol, mask * mistFade);

          // Tiny distant Mactan/Cebu shoreline pinpoint shimmer along the base of distant islands at night.
          if (uNightGlow > 0.1 && dir.y > -0.002 && dir.y < 0.0045) {
            float shoreSpark = smoothstep(0.68, 0.96, sin(worldAz * 190.0) * cos(worldAz * 73.0));
            float islandMask = smoothstep(0.005, 0.012, ridge);
            color += vec3(1.0, 0.68, 0.32) * shoreSpark * islandMask * uNightGlow * 0.45;
          }
        }

        gl_FragColor = vec4(color, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
  });
}
