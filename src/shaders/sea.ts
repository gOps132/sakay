import * as THREE from 'three';

export interface SeaUniforms {
  [uniform: string]: THREE.IUniform;
  uTime: { value: number };
  uWorldOffset: { value: THREE.Vector2 };
  uSunDir: { value: THREE.Vector3 };
  uSunColor: { value: THREE.Color };
  uSunDisk: { value: number };
  uSkyTop: { value: THREE.Color };
  uSkyHorizon: { value: THREE.Color };
  uFogColor: { value: THREE.Color };
  uDeepColor: { value: THREE.Color };
  uNightGlow: { value: number };
  uRain: { value: number };
  uHaze: { value: number };
}

/**
 * Custom Fresnel + multi-stop atmospheric gradient ocean shader for Cebu Strait & Mactan Channel.
 * Waves are anchored in world coordinates via `uWorldOffset` so ripples glide cleanly past the jeep.
 */
export function createSeaMaterial(): THREE.ShaderMaterial {
  const uniforms: SeaUniforms = {
    uTime: { value: 0 },
    uWorldOffset: { value: new THREE.Vector2() },
    uSunDir: { value: new THREE.Vector3(0.8, 0.2, -0.4) },
    uSunColor: { value: new THREE.Color('#ffa544') },
    uSunDisk: { value: 1 },
    uSkyTop: { value: new THREE.Color('#5278b4') },
    uSkyHorizon: { value: new THREE.Color('#ffae64') },
    uFogColor: { value: new THREE.Color('#e89e66') },
    uDeepColor: { value: new THREE.Color('#092c3e') },
    uNightGlow: { value: 0 },
    uRain: { value: 0 },
    uHaze: { value: 1 },
  };

  return new THREE.ShaderMaterial({
    name: 'SeaFresnelMaterial',
    uniforms,
    vertexShader: /* glsl */ `
      uniform vec2 uWorldOffset;
      varying vec3 vCabinPos;
      varying vec2 vSeaCoord;

      void main() {
        vSeaCoord = position.xz + uWorldOffset;
        vec4 worldPos = modelMatrix * vec4(position, 1.0);
        vCabinPos = worldPos.xyz;
        gl_Position = projectionMatrix * viewMatrix * worldPos;
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;

      uniform float uTime;
      uniform vec3 uSunDir;
      uniform vec3 uSunColor;
      uniform float uSunDisk;
      uniform vec3 uSkyTop;
      uniform vec3 uSkyHorizon;
      uniform vec3 uFogColor;
      uniform vec3 uDeepColor;
      uniform float uNightGlow;
      uniform float uRain;
      uniform float uHaze;

      varying vec3 vCabinPos;
      varying vec2 vSeaCoord;

      float hash21(vec2 p) {
        p = fract(p * vec2(123.34, 456.21));
        p += dot(p, p + 45.32);
        return fract(p.x * p.y);
      }

      float vnoise(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        vec2 u = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
          mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x),
          u.y
        );
      }

      /** Multi-octave calm tropical Cebu Strait wave heightfield. */
      float waveHeight(vec2 p, float t, float detailFade) {
        float swell1 = sin(p.x * 0.085 + p.y * 0.052 + t * 0.85) * 0.48;
        float swell2 = sin(p.x * -0.058 + p.y * 0.112 - t * 0.68) * 0.36;
        float chop = (vnoise(p * 0.13 + vec2(t * 0.35, -t * 0.22)) - 0.5) * 0.62;
        float fine = (vnoise(p * 0.38 + vec2(-t * 0.52, t * 0.44)) - 0.5) * 0.32 * detailFade;
        float rainChop = (vnoise(p * 1.05 + vec2(t * 1.4, t * 0.9)) - 0.5) * 0.16 * uRain * detailFade;
        return swell1 + swell2 + chop + fine + rainChop;
      }

      void main() {
        vec3 toCam = cameraPosition - vCabinPos;
        float dist = length(toCam);
        vec3 V = toCam / max(dist, 1e-4);

        // Smoothly damp high-frequency ripples in the distance so waves read clearly near & velvety far.
        float detailFade = 1.0 - smoothstep(55.0, 460.0, dist);
        float slopeScale = mix(0.075, 0.22, detailFade) * (1.0 + uRain * 0.35);

        float eps = mix(0.65, 2.2, smoothstep(35.0, 340.0, dist));
        float h0 = waveHeight(vSeaCoord, uTime, detailFade);
        float hx = waveHeight(vSeaCoord + vec2(eps, 0.0), uTime, detailFade);
        float hz = waveHeight(vSeaCoord + vec2(0.0, eps), uTime, detailFade);
        vec3 N = normalize(vec3((h0 - hx) / eps * slopeScale, 1.0, (h0 - hz) / eps * slopeScale));

        // Schlick Fresnel: steeper near angles reveal deep tropical turquoise/indigo;
        // grazing horizon angles glide into luminous multi-stop sky/sunset reflections.
        float ndv = clamp(dot(N, V), 0.0, 1.0);
        float fresnel = clamp(0.04 + 0.96 * pow(1.0 - ndv, 4.6), 0.0, 1.0);
        // Keep mid-field water colour rich so Monet horizontal brushstrokes show jewel-like blue/amber contrast.
        float reflWeight = mix(0.24, 0.88, fresnel) * (1.0 - uRain * 0.12);

        // Multi-stop reflected sky gradient: warm apricot/gold -> rose-violet mid -> deep cobalt/indigo zenith.
        vec3 R = reflect(-V, N);
        float ry = clamp(R.y, 0.0, 1.0);
        vec3 roseMid = mix(uSkyHorizon, uSkyTop, 0.44) + vec3(0.07, 0.01, 0.06) * (1.0 - uNightGlow);
        vec3 reflLow = mix(uSkyHorizon * 0.92, roseMid, smoothstep(0.0, 0.22, ry));
        vec3 skyRefl = mix(reflLow, uSkyTop * 0.95, pow(clamp((ry - 0.08) / 0.92, 0.0, 1.0), 0.62));

        // Deep tropical Cebu Strait water body with luminous teal crest scatter & wave-trough depth.
        float crest = smoothstep(-0.38, 0.68, h0);
        vec3 troughCol = uDeepColor * 0.78;
        vec3 crestCol = uDeepColor * 1.55 + mix(vec3(0.02, 0.09, 0.11), vec3(0.02, 0.04, 0.08), uNightGlow);
        vec3 waterBody = mix(troughCol, crestCol, crest);

        vec3 color = mix(waterBody, skyRefl, reflWeight);

        // Controlled sun specular glitter path across wave crests (never blows out to flat white).
        vec3 L = normalize(uSunDir);
        vec3 H = normalize(L + V);
        float specTight = pow(max(dot(N, H), 0.0), 220.0);
        float specBroad = pow(max(dot(N, H), 0.0), 26.0);
        float sunElevFade = smoothstep(-0.04, 0.08, L.y);
        float glitterNoise = smoothstep(0.34, 0.84, vnoise(vSeaCoord * 0.48 + vec2(uTime * 0.65, -uTime * 0.48)));
        vec3 rawGlint = uSunColor * (specTight * (1.45 + 1.35 * glitterNoise) + specBroad * 0.24) * sunElevFade * (0.14 + 0.86 * uSunDisk);
        color += min(rawGlint, vec3(1.65));

        // At Night / Rainy Dusk: luminous indigo sheen + shimmering warm Cebu/Mactan shore-light & moonlight glitter ribbons.
        if (uNightGlow > 0.01) {
          vec3 moonDir = normalize(vec3(0.72, 0.24, -0.32));
          float moonSpec = pow(max(dot(N, normalize(moonDir + V)), 0.0), 68.0);
          float moonBroad = pow(max(dot(N, normalize(moonDir + V)), 0.0), 14.0);
          float shoreBand = vnoise(vec2(vSeaCoord.x * 0.007, vSeaCoord.y * 0.007));
          float shimmer = smoothstep(0.36, 0.88, vnoise(vSeaCoord * 0.22 + vec2(0.0, uTime * 0.55)));
          vec3 cityRefl = mix(vec3(1.0, 0.56, 0.22), vec3(0.54, 0.72, 1.0), shoreBand);
          float band = smoothstep(25.0, 260.0, dist) * (1.0 - smoothstep(420.0, 1250.0, dist));
          color += cityRefl * shimmer * band * uNightGlow * 0.36 * (0.45 + 0.55 * fresnel);
          color += vec3(0.58, 0.72, 1.0) * (moonSpec * (0.7 + 0.8 * glitterNoise) + moonBroad * 0.14) * uNightGlow * 0.65;
        }

        // Seamless distance atmospheric mist blending distant ocean into the horizon sky gradient.
        float hazeFactor = clamp(uHaze, 0.3, 2.5);
        float fogStart = 180.0 / (0.65 + 0.35 * hazeFactor);
        float fogEnd = 1280.0 / (0.65 + 0.35 * hazeFactor);
        float mist = smoothstep(fogStart, fogEnd, dist);
        vec3 horizonMist = mix(uFogColor * 0.92, uSkyHorizon * 0.94, 0.65);
        color = mix(color, horizonMist, mist * 0.88);

        gl_FragColor = vec4(color, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
    depthWrite: true,
    fog: false,
  });
}
