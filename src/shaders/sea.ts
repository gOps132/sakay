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
  uShallowColor: { value: THREE.Color };
  uNightGlow: { value: number };
  uRain: { value: number };
  uHaze: { value: number };
}

/**
 * Rich Cebu Strait & Mactan Channel ocean shader:
 * - Unmistakable deep cobalt-cerulean & coastal turquoise-teal water (luminous Prussian sapphire at Night)
 * - 4-layer directional rolling wave impressions with crisp crest-vs-trough contrast & shoreline whitecaps
 * - Balanced Schlick Fresnel sky-gradient reflections that enrich rather than wash out the blue water
 */
export function createSeaMaterial(): THREE.ShaderMaterial {
  const uniforms: SeaUniforms = {
    uTime: { value: 0 },
    uWorldOffset: { value: new THREE.Vector2() },
    uSunDir: { value: new THREE.Vector3(0.8, 0.2, -0.4) },
    uSunColor: { value: new THREE.Color('#ffa544') },
    uSunDisk: { value: 1 },
    uSkyTop: { value: new THREE.Color('#446ca8') },
    uSkyHorizon: { value: new THREE.Color('#ffab5e') },
    uFogColor: { value: new THREE.Color('#e29963') },
    uDeepColor: { value: new THREE.Color('#094d8c') },
    uShallowColor: { value: new THREE.Color('#188eb5') },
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
      uniform vec3 uShallowColor;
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

      /**
       * 4-layer directional Cebu Strait rolling wave heightfield.
       * Strong horizontal rolling swell bands + cross-chop + sunlit ripple ridges.
       */
      float waveHeight(vec2 p, float t, float detailFade) {
        // Gentle domain warp so swell crests curve organically like painted ocean rollers.
        float warp = (vnoise(p * 0.022 + vec2(t * 0.08, -t * 0.06)) - 0.5) * 4.5;

        // 1. Primary rolling ocean swells marching shoreward (strong visible horizontal wave bands).
        float ph1 = (p.x * 0.145 - p.y * 0.085) + warp * 0.35 - t * 1.15;
        float s1 = sin(ph1);
        // Trochoidal sharpening: pinched crests, broad deep-blue troughs.
        float swell1 = (s1 + 0.28 * sin(ph1 * 2.0 - 0.4)) * 0.58;

        // 2. Secondary angled cross-swell breaking bands into rhythmic wave impressions.
        float ph2 = (p.x * 0.095 + p.y * 0.135) - warp * 0.25 - t * 0.88;
        float swell2 = (sin(ph2) + 0.22 * sin(ph2 * 2.0)) * 0.42;

        // 3. Mid-scale chop ridges (crisp horizontal dash structure across mid-field 25..280m).
        float ph3 = (p.x * 0.29 - p.y * 0.16) + t * 1.45;
        float chop = sin(ph3 + (vnoise(p * 0.16 + vec2(t * 0.3, -t * 0.2)) - 0.5) * 2.6) * 0.28 * (0.35 + 0.65 * detailFade);

        // 4. Fine sunlit / rain ripple texture.
        float fine = (vnoise(p * 0.52 + vec2(-t * 0.62, t * 0.48)) - 0.5) * 0.34 * detailFade;
        float rainChop = (vnoise(p * 1.15 + vec2(t * 1.5, t * 0.95)) - 0.5) * 0.18 * uRain * detailFade;

        return swell1 + swell2 + chop + fine + rainChop;
      }

      void main() {
        vec3 toCam = cameraPosition - vCabinPos;
        float dist = length(toCam);
        vec3 V = toCam / max(dist, 1e-4);

        // Preserve rolling swell readability far out while softening ultra-fine noise.
        float detailFade = 1.0 - smoothstep(65.0, 520.0, dist);
        float swellFade = 1.0 - smoothstep(260.0, 1250.0, dist);
        float slopeScale = mix(0.18, 0.46, detailFade) * (1.0 + uRain * 0.3);

        float eps = mix(0.55, 1.9, smoothstep(30.0, 340.0, dist));
        float h0 = waveHeight(vSeaCoord, uTime, detailFade);
        float hx = waveHeight(vSeaCoord + vec2(eps, 0.0), uTime, detailFade);
        float hz = waveHeight(vSeaCoord + vec2(0.0, eps), uTime, detailFade);
        vec3 N = normalize(vec3((h0 - hx) / eps * slopeScale, 1.0, (h0 - hz) / eps * slopeScale));

        // Coastal shallows (turquoise-cerulean near the seawall/bridge) -> deep cobalt-sapphire further out.
        float coastalMask = 1.0 - smoothstep(18.0, 175.0, dist);
        vec3 baseWater = mix(uDeepColor, uShallowColor, coastalMask * 0.72);

        // Strong artistic crest-vs-trough wave impressions:
        // Front slope facing the camera catches deep Prussian trough shadow; wave crests catch luminous turquoise/cerulean lift!
        float crest = smoothstep(-0.32, 0.76, h0);
        float sharpRidge = smoothstep(0.38, 0.92, h0);
        // Directional wave-face shading (uses screen-facing wave normal component so rolling ridges pop cleanly!).
        float faceShade = clamp(dot(N.xz, normalize(V.xz + vec2(1e-4))) * 1.65, -0.55, 0.65);

        vec3 troughCol = baseWater * (0.48 - 0.14 * max(-faceShade, 0.0));
        vec3 crestTint = mix(
          uShallowColor * 1.55 + vec3(0.04, 0.16, 0.18),
          uShallowColor * 1.42 + vec3(0.08, 0.16, 0.28),
          uNightGlow
        );
        vec3 waterBody = mix(troughCol, crestTint, crest * (0.58 + 0.34 * swellFade));
        // Subtle sunlit turquoise/cerulean subsurface glow right through thin wave peaks.
        vec3 sssTint = mix(vec3(0.06, 0.42, 0.56), vec3(0.10, 0.28, 0.52), uNightGlow);
        waterBody += sssTint * sharpRidge * (0.28 + 0.22 * max(faceShade, 0.0)) * swellFade;

        // Capped Schlick Fresnel reflection: keeps 55-65% of the sea unmistakably rich Cebu blue
        // even at seated grazing angles, while letting sky gradient kiss the wave slopes!
        float ndv = clamp(dot(N, V), 0.0, 1.0);
        float fresnel = pow(1.0 - ndv, 3.8);
        // Modulate Fresnel by wave ridges so troughs stay deep cobalt while angled wave backs catch sky reflections.
        float reflWeight = clamp(mix(0.10, 0.44, fresnel) * (0.72 + 0.42 * max(faceShade, 0.0)), 0.06, 0.48);
        reflWeight *= (1.0 - uRain * 0.12);

        // Reflected sky gradient kept cool-harmonious (cobalt zenith -> tinted horizon) so gold never muddies blue to beige.
        vec3 R = reflect(-V, N);
        float ry = clamp(R.y, 0.0, 1.0);
        vec3 blueSkyRefl = mix(uSkyTop * 1.15, mix(uSkyHorizon, uShallowColor * 1.35, 0.45), 1.0 - smoothstep(0.0, 0.32, ry));
        vec3 nightSkyRefl = mix(vec3(0.09, 0.24, 0.48), vec3(0.18, 0.36, 0.62), smoothstep(0.0, 0.35, ry));
        vec3 skyRefl = mix(blueSkyRefl, nightSkyRefl, uNightGlow);

        vec3 color = mix(waterBody, skyRefl, reflWeight);

        // Crisp broken specular glitter dashes dancing ON TOP of the rich blue wave ridges!
        vec3 L = normalize(uSunDir);
        vec3 H = normalize(L + V);
        float specTight = pow(max(dot(N, H), 0.0), 190.0);
        float specMid = pow(max(dot(N, H), 0.0), 34.0);
        float sunElevFade = smoothstep(-0.04, 0.08, L.y);
        float dashNoise = smoothstep(0.42, 0.86, vnoise(vec2(vSeaCoord.x * 0.28, vSeaCoord.y * 0.72) + vec2(uTime * 0.55, -uTime * 0.4)));
        float ridgeGate = 0.35 + 0.65 * sharpRidge;
        vec3 sunGlint = uSunColor * (specTight * (1.7 + 1.5 * dashNoise) + specMid * 0.26 * dashNoise) * ridgeGate * sunElevFade * (0.14 + 0.86 * uSunDisk);
        color += min(sunGlint, vec3(1.55));

        // Subtle Monet wave-crest foam / shoreline whitecap flecks along high-energy peaks & near seawall.
        float foamNoise = vnoise(vSeaCoord * 0.46 + vec2(uTime * 0.42, -uTime * 0.34));
        float peakFoam = smoothstep(0.68, 0.98, h0 + (foamNoise - 0.5) * 0.48) * smoothstep(0.48, 0.84, foamNoise) * (0.45 + 0.55 * detailFade);
        float shoreFoam = smoothstep(34.0, 14.0, dist) * smoothstep(0.32, 0.78, h0 + foamNoise * 0.45) * 0.75;
        float foam = clamp(peakFoam * 0.75 + shoreFoam, 0.0, 0.85);
        vec3 foamCol = mix(
          mix(vec3(0.86, 0.95, 1.0), vec3(1.0, 0.94, 0.84), uSunDisk * 0.45),
          vec3(0.30, 0.56, 0.84),
          uNightGlow
        );
        float foamStrength = mix(0.56 - 0.14 * uRain, 0.36, uNightGlow);
        color = mix(color, foamCol, foam * foamStrength);

        // Night / Rainy Dusk: luminous sapphire moonlight ribbons + sparkling amber/cyan Cebu coastal reflections.
        if (uNightGlow > 0.01) {
          vec3 moonDir = normalize(vec3(0.70, 0.24, -0.32));
          float moonSpec = pow(max(dot(N, normalize(moonDir + V)), 0.0), 54.0);
          float moonBroad = pow(max(dot(N, normalize(moonDir + V)), 0.0), 12.0);
          float shoreWave = vnoise(vec2(vSeaCoord.x * 0.009, vSeaCoord.y * 0.009));
          float shimmer = smoothstep(0.38, 0.86, vnoise(vec2(vSeaCoord.x * 0.18, vSeaCoord.y * 0.42) + vec2(0.0, uTime * 0.5)));
          vec3 cityRefl = mix(vec3(1.0, 0.62, 0.24), vec3(0.38, 0.78, 1.0), shoreWave);
          float band = smoothstep(22.0, 240.0, dist) * (1.0 - smoothstep(460.0, 1300.0, dist));
          color += cityRefl * shimmer * ridgeGate * band * uNightGlow * 0.42;
          color += vec3(0.48, 0.76, 1.0) * (moonSpec * (0.85 + 0.85 * dashNoise) + moonBroad * 0.20) * ridgeGate * uNightGlow * 0.72;
        }

        // Eased cerulean-tinted distance mist: keeps the ocean unmistakably blue right out to the misty horizon!
        float hazeFactor = clamp(uHaze, 0.3, 2.5);
        float fogStart = 280.0 / (0.65 + 0.35 * hazeFactor);
        float fogEnd = 1480.0 / (0.65 + 0.35 * hazeFactor);
        float mist = smoothstep(fogStart, fogEnd, dist);
        vec3 horizonMist = mix(
          mix(uDeepColor * 1.45 + uSkyTop * 0.32, uSkyHorizon * 0.88, 0.42),
          mix(vec3(0.08, 0.20, 0.42), uSkyHorizon, 0.38),
          uNightGlow
        );
        color = mix(color, horizonMist, mist * 0.72);

        gl_FragColor = vec4(color, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
    depthWrite: true,
    fog: false,
  });
}
