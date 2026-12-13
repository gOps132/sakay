import * as THREE from 'three';

export interface PainterlySettings {
  strength: number;
  brush: number;
  impasto: number;
}

export const PAINT_DEFAULTS: Readonly<PainterlySettings> = { strength: 0, brush: 0.5, impasto: 0.55 };

const FULLSCREEN_VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

/**
 * Pass 1: 2-layer Voronoi-cell deformed-SDF brushstroke reconstruction at CSS resolution.
 * Writes painted canvas RGB and accumulated physical paint height into A for Pass 2.
 */
export const MonetStrokesShader = {
  name: 'MonetStrokesShader',
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    /** RG view normal, B linear depth (m / 90), A class (sky 0, city .2, cabin .4, cloth/prop .6, skin .8, hair 1). */
    tSemantic: { value: null as THREE.Texture | null },
    uResolution: { value: new THREE.Vector2(1, 1) },
    uTexelSize: { value: new THREE.Vector2(1, 1) },
    uLook: { value: new THREE.Vector2() },
    uBrush: { value: PAINT_DEFAULTS.brush },
    uImpasto: { value: PAINT_DEFAULTS.impasto },
    /** G-buffer inspection: 1 normals, 2 depth, 3 classes. */
    uDebug: { value: 0 },
  },
  vertexShader: FULLSCREEN_VERTEX,
  fragmentShader: /* glsl */ `
    precision highp float;

    varying vec2 vUv;
    uniform sampler2D tDiffuse;
    uniform sampler2D tSemantic;
    uniform vec2 uResolution;
    uniform vec2 uTexelSize;
    uniform vec2 uLook;
    uniform float uBrush;
    uniform float uImpasto;
    uniform int uDebug;

    const vec3 LUMA = vec3(0.299, 0.587, 0.114);

    bool isClass(float id, float target) {
      return abs(id - target) < 0.1;
    }

    vec3 hash3(vec2 p) {
      vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
      p3 += dot(p3, p3.yxz + 33.33);
      return fract((p3.xxy + p3.yxx) * p3.zyx);
    }

    float vnoise(vec2 p) {
      vec2 i = floor(p);
      vec2 f = fract(p);
      vec2 u = f * f * (3.0 - 2.0 * f);
      float a = hash3(i).x;
      float b = hash3(i + vec2(1.0, 0.0)).x;
      float c = hash3(i + vec2(0.0, 1.0)).x;
      float d = hash3(i + vec2(1.0, 1.0)).x;
      return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
    }

    vec3 rgb2hsv(vec3 c) {
      vec4 K = vec4(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);
      vec4 p = mix(vec4(c.bg, K.wz), vec4(c.gb, K.xy), step(c.b, c.g));
      vec4 q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r));
      float d = q.x - min(q.w, q.y);
      float e = 1.0e-5;
      return vec3(abs(q.z + (q.w - q.y) / (6.0 * d + e)), d / (q.x + e), q.x);
    }

    vec3 hsv2rgb(vec3 c) {
      vec3 p = abs(fract(c.xxx + vec3(1.0, 2.0 / 3.0, 1.0 / 3.0)) * 6.0 - 3.0);
      return c.z * mix(vec3(1.0), clamp(p - 1.0, 0.0, 1.0), c.y);
    }

    vec3 debugView(vec4 g) {
      if (uDebug == 1) {
        vec2 n = g.rg * 2.0 - 1.0;
        return vec3(g.rg, 0.5 + 0.5 * sqrt(max(0.0, 1.0 - dot(n, n))));
      }
      if (uDebug == 2) return vec3(sqrt(g.b));
      if (g.a < 0.1) return vec3(0.55, 0.75, 1.0);          // sky
      if (isClass(g.a, 0.2)) return vec3(0.45, 0.45, 0.45); // city
      if (isClass(g.a, 0.4)) return vec3(0.15, 0.45, 0.25); // cabin
      if (isClass(g.a, 0.6)) return vec3(0.95, 0.55, 0.10); // cloth & props
      if (isClass(g.a, 0.8)) return vec3(1.0, 0.25, 0.55);  // skin
      return vec3(0.45, 0.15, 0.85);                        // hair
    }

    /**
     * Monet optical complementary mixing: randomly selected strokes nudge toward their
     * HSV complement or warm-highlight / cool-shadow vibration so adjacent dabs mix in the eye.
     */
    vec3 monetColor(vec3 col, float classId, vec3 rnd, bool isFine) {
      vec3 hsv = rgb2hsv(col);
      float skinScale = isClass(classId, 0.8) ? 0.28 : 1.0;
      float fineScale = isFine ? 0.62 : 1.0;
      float scale = skinScale * fineScale;

      // Randomly selected strokes get a subtle complementary hue mix (~8-13%).
      if (rnd.x > 0.65) {
        float compMix = mix(0.08, 0.135, (rnd.x - 0.65) / 0.35) * scale;
        vec3 compRgb = hsv2rgb(vec3(fract(hsv.x + 0.5), clamp(hsv.y * 0.88, 0.08, 0.76), hsv.z));
        col = mix(col, compRgb, compMix);
      }

      // Warm golden-hour highlight vs cool violet-blue shadow optical contrast.
      float lum = dot(col, LUMA);
      float tempJitter = (rnd.y - 0.5) * 0.10 * scale;
      vec3 warmTint = vec3(1.045, 1.01, 0.94);
      vec3 coolTint = vec3(0.935, 0.955, 1.075);
      float warmAmt = smoothstep(0.18, 0.76, lum + tempJitter);
      col *= mix(vec3(1.0), mix(coolTint, warmTint, warmAmt), 0.50 * scale);

      // Gentle per-stroke value brush variety (preserves overall tone).
      float valShift = (rnd.z - 0.5) * 0.08 * scale;
      return clamp(col * (1.0 + valShift), 0.0, 1.0);
    }

    /**
     * Evaluates a deformed 2D filbert/flat brushstroke SDF in cell units.
     * Returns vec2(alpha, paintHeight).
     * Cell jitter is <= 0.31, so keeping halfLen <= 1.15 guarantees zero 3x3 grid clipping.
     */
    vec2 evalStroke(vec2 delta, vec2 cellId, float classId, vec2 packedNormal, vec3 rnd, bool isFine) {
      // Early radial reject before any trig/atan work (max halfLen 1.14 + margin 0.28 -> r^2 = 2.02).
      float d2 = dot(delta, delta);
      if (d2 > 2.02) return vec2(0.0);

      vec2 n = packedNormal * 2.0 - 1.0;
      float nLen = length(n);
      float tangentAngle = atan(-n.x, n.y);
      float flow = 0.36 * sin(cellId.x * 0.21 + cellId.y * 0.17) + 0.26 * cos(cellId.x * 0.13 - cellId.y * 0.29);

      float angle = 0.0;
      float halfLen = 0.90;
      float halfWid = 0.50;
      float waveAmp = 0.05;
      float waveFreq = 2.5;
      float dryness = 0.18;
      float corner = 0.24;
      float softness = 0.14;
      float impastoW = 0.65;

      if (classId < 0.1) {
        // Sky: sweeping curved diagonal scumbled cloud strokes, lush sculptural cloud impasto.
        angle = 0.34 + flow * 0.52 + (rnd.x - 0.5) * 0.44;
        halfLen = mix(0.86, 1.14, rnd.y);
        halfWid = mix(0.44, 0.62, rnd.z);
        waveAmp = 0.15;
        waveFreq = 2.1;
        dryness = 0.38;
        corner = 0.28;
        softness = 0.17;
        impastoW = 1.28;
      } else if (isClass(classId, 0.2)) {
        // City: bold chunky vertical/architectural strokes (Houses of Parliament / roof style).
        float archAxis = rnd.z > 0.28 ? 1.5708 : (rnd.z > 0.12 ? 0.0 : 0.72);
        angle = archAxis + (rnd.x - 0.5) * 0.44 + flow * 0.28;
        halfLen = mix(0.64, 1.12, rnd.y);
        halfWid = mix(0.36, 0.58, rnd.z);
        waveAmp = 0.045;
        waveFreq = 2.5;
        dryness = 0.26;
        corner = 0.18;
        softness = 0.13;
        impastoW = 0.96;
      } else if (isClass(classId, 0.4)) {
        // Cabin: broad calm wet-on-wet oil brushwork following 3D view-space normal tangent.
        angle = mix(0.08 + flow * 0.60, tangentAngle, smoothstep(0.12, 0.52, nLen)) + (rnd.x - 0.5) * 0.74;
        halfLen = mix(0.72, 1.08, rnd.y);
        halfWid = mix(0.44, 0.60, rnd.z);
        waveAmp = 0.055;
        waveFreq = 2.3;
        dryness = 0.18;
        corner = 0.26;
        softness = 0.16;
        impastoW = 0.36;
      } else if (isClass(classId, 0.6)) {
        // Cloth & props: expressive strokes following 3D garment surface normal tangent.
        angle = mix(0.82 + flow * 0.48, tangentAngle, smoothstep(0.08, 0.38, nLen)) + (rnd.x - 0.5) * 0.66;
        halfLen = mix(0.66, 1.04, rnd.y);
        halfWid = mix(0.40, 0.56, rnd.z);
        waveAmp = 0.068;
        waveFreq = 2.7;
        dryness = 0.18;
        corner = 0.24;
        softness = 0.13;
        impastoW = 0.64;
      } else if (isClass(classId, 0.8)) {
        // Skin: smooth velvety portrait brushwork, subtle impasto so faces read cleanly.
        angle = mix(0.45, tangentAngle, smoothstep(0.08, 0.35, nLen)) + (rnd.x - 0.5) * 0.38;
        halfLen = mix(0.58, 0.84, rnd.y);
        halfWid = mix(0.42, 0.54, rnd.z);
        waveAmp = 0.03;
        waveFreq = 2.6;
        dryness = 0.09;
        corner = 0.24;
        softness = 0.13;
        impastoW = isFine ? 0.20 : 0.28;
      } else {
        // Hair: clustered organic diagonal impressionist dabs (Monet foliage/trees).
        angle = 0.95 + (rnd.x - 0.5) * 1.45 + flow * 0.45;
        halfLen = mix(0.60, 0.92, rnd.y);
        halfWid = mix(0.40, 0.56, rnd.z);
        waveAmp = 0.065;
        waveFreq = 3.0;
        dryness = 0.22;
        corner = 0.26;
        softness = 0.14;
        impastoW = 0.72;
      }

      if (isFine) {
        halfLen *= 0.90;
        halfWid *= 0.92;
        softness *= 0.85;
        impastoW *= 0.68;
      }

      // Tight class-specific radial reject before rotation/SDF work.
      float maxR = halfLen + 0.28;
      if (d2 > maxR * maxR) return vec2(0.0);

      float cs = cos(angle);
      float sn = sin(angle);
      vec2 local = vec2(delta.x * cs + delta.y * sn, -delta.x * sn + delta.y * cs);

      // Gentle sweeping sine-wave curvature along stroke travel.
      local.y += sin(local.x * waveFreq + rnd.z * 6.28318) * waveAmp;

      float u = local.x / max(halfLen, 1e-3);
      float v = local.y / max(halfWid, 1e-3);

      // Broad hog-bristle streaks (~2-3 soft grooves across width, organic brush texture).
      float bPhase = v * 4.4 + rnd.x * 29.0 + u * 0.40;
      float bristle = 0.5
        + 0.34 * sin(bPhase)
        + 0.16 * sin(bPhase * 2.05 + rnd.y * 13.0);

      // Full-bellied organic filbert brush shape with frayed tips & slight hand wobble.
      float belly = (1.0 - 0.18 * u * u) * (1.0 + 0.09 * smoothstep(0.15, 0.85, u));
      float tipZone = smoothstep(0.28, 1.0, abs(u));
      float fray = (bristle - 0.5) * tipZone * (0.34 + 0.36 * dryness * smoothstep(-0.1, 1.0, u));
      float edgeWobble = sin(u * 4.1 + rnd.y * 19.0) * 0.045 + cos(v * 3.3 + rnd.z * 11.0) * 0.025;

      vec2 boxHalf = vec2(halfLen * (1.0 + fray * 0.48), halfWid * belly + edgeWobble);
      vec2 q = abs(local) - max(boxHalf - corner, vec2(0.01));
      float sdf = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - corner;

      float alpha = 1.0 - smoothstep(-softness, softness * 0.72, sdf);
      if (alpha <= 0.01) return vec2(0.0);

      // Scumbled dry-brush fade along trailing end.
      float scumble = 1.0 - dryness * smoothstep(0.18, 1.06, u + (0.5 - bristle) * 0.68);
      alpha *= clamp(scumble, 0.0, 1.0);
      if (alpha <= 0.01) return vec2(0.0);

      // Sculptural asymmetric oil-paint height: pushed ridge along one edge + lift-off paint lip + soft bristle tracks.
      // Asymmetric ridge avoids neat 4-sided "cookie-cutter tile" bevels while making real directional impasto pop!
      float inside = clamp(-sdf / max(halfWid, 0.01), 0.0, 1.0);
      float dome = smoothstep(0.0, 0.65, inside);
      float sideBias = smoothstep(-0.35, 0.75, v * (rnd.x > 0.5 ? 1.0 : -1.0));
      float edgeBead = exp(-pow((inside - 0.24) / 0.20, 2.0)) * (0.35 + 0.65 * sideBias);
      float endLip = smoothstep(0.20, 0.86, u) * smoothstep(1.05, 0.70, u);
      float paintLoad = 0.65 + 0.70 * rnd.y;
      float height = (0.32 * dome + 0.34 * edgeBead + 0.28 * endLip + 0.14 * bristle) * paintLoad * impastoW * alpha;

      return vec2(alpha, height);
    }

    float depthPriority(float depth, float rndZ) {
      // Log-depth ordering: closer foreground always paints over farther background
      // across every depth scale, while same-surface neighbors shuffle organically via rndZ.
      return -log2(depth + 0.004) * 5.0 + rndZ * 0.92;
    }

    void main() {
      vec4 sem0 = texture2D(tSemantic, vUv);
      if (uDebug > 0) {
        gl_FragColor = vec4(debugView(sem0), 0.0);
        return;
      }

      float resScale = uResolution.y / 720.0;
      float brushScale = mix(0.60, 1.50, uBrush) * resScale;
      float cellSky = 40.0 * brushScale;
      float cell1 = 20.0 * brushScale;
      float cell2 = cell1 / 2.75;

      // Gentle camera-anchored canvas coordinates so strokes feel painted onto the world.
      vec2 lookPx = uLook * uResolution.y * 0.72;
      vec2 pWorld = vUv * uResolution - lookPx;
      vec2 uvMin = uTexelSize * 0.5;
      vec2 uvMax = vec2(1.0) - uvMin;

      // ==================== LAYER 1: COARSE FOREGROUND/SCENE STROKES (3x3 Voronoi) ====================
      vec2 g1 = pWorld / cell1;
      vec2 base1 = floor(g1);

      float prio1 = -1e5, prio2 = -1e5;
      vec2 uv1 = vUv, uv2 = vUv;
      float a1 = 0.0, a2 = 0.0;
      float h1 = 0.0, h2 = 0.0;
      float c1 = sem0.a, c2 = sem0.a;
      float d1 = sem0.b, d2 = sem0.b;
      vec3 r1 = vec3(0.5), r2 = vec3(0.5);

      float nearScore = 1e5;
      vec2 nearUv = vUv;
      float nearClass = sem0.a;
      float nearDepth = sem0.b;
      vec3 nearRnd = vec3(0.5);

      for (int dy = -1; dy <= 1; dy++) {
        for (int dx = -1; dx <= 1; dx++) {
          vec2 cell = base1 + vec2(float(dx), float(dy));
          vec3 rnd = hash3(cell);
          vec2 centerG = cell + 0.5 + (rnd.xy - 0.5) * 0.62;
          vec2 uvC = clamp((centerG * cell1 + lookPx) * uTexelSize, uvMin, uvMax);
          vec4 sem = texture2D(tSemantic, uvC);
          vec2 delta = g1 - centerG;

          // Foreground-biased nearest Voronoi cell fallback (guarantees zero gaps and zero raw CG pixels).
          float dist2 = dot(delta, delta) + sem.b * 0.35;
          if (dist2 < nearScore) {
            nearScore = dist2;
            nearUv = uvC;
            nearClass = sem.a;
            nearDepth = sem.b;
            nearRnd = rnd;
          }

          // Sky is painted on its own huge sweeping canvas behind foreground strokes.
          if (sem.a < 0.1) continue;

          vec2 sh = evalStroke(delta, cell, sem.a, sem.rg, rnd, false);
          if (sh.x > 0.015) {
            float pr = depthPriority(sem.b, rnd.z);
            if (pr > prio1) {
              if (a1 > 0.015) {
                prio2 = prio1; uv2 = uv1; a2 = a1; h2 = h1; c2 = c1; d2 = d1; r2 = r1;
              }
              prio1 = pr; uv1 = uvC; a1 = sh.x; h1 = sh.y; c1 = sem.a; d1 = sem.b; r1 = rnd;
            } else if (pr > prio2) {
              prio2 = pr; uv2 = uvC; a2 = sh.x; h2 = sh.y; c2 = sem.a; d2 = sem.b; r2 = rnd;
            }
          }
        }
      }

      // ==================== SWEEPING MONET SKY CANVAS (only when sky peeks through) ====================
      float fgCover = a1 + a2 * (1.0 - a1);
      bool needBg = fgCover < 0.99;
      bool needSkyBg = needBg && (sem0.a < 0.1 || nearClass < 0.1);

      vec3 bgCol = vec3(0.0);
      float bgH = 0.28;

      if (needSkyBg) {
        vec2 gS = pWorld / cellSky;
        vec2 baseS = floor(gS);

        float sPrio1 = -1e5, sPrio2 = -1e5;
        vec2 sUv1 = vUv, sUv2 = vUv;
        float sA1 = 0.0, sA2 = 0.0;
        float sH1 = 0.0, sH2 = 0.0;
        vec3 sR1 = vec3(0.5), sR2 = vec3(0.5);
        vec2 sPos1 = pWorld, sPos2 = pWorld;
        float sNearD2 = 1e5;
        vec2 sNearUv = nearUv;

        for (int dy = -1; dy <= 1; dy++) {
          for (int dx = -1; dx <= 1; dx++) {
            vec2 cell = baseS + vec2(float(dx), float(dy));
            vec3 rnd = hash3(cell + vec2(19.7, 53.3));
            vec2 centerG = cell + 0.5 + (rnd.xy - 0.5) * 0.62;
            vec2 centerPx = centerG * cellSky + lookPx;
            vec2 uvC = clamp(centerPx * uTexelSize, uvMin, uvMax);
            vec4 sem = texture2D(tSemantic, uvC);
            vec2 sampleUv = sem.a < 0.1 ? uvC : (sem0.a < 0.1 ? vUv : nearUv);
            vec2 delta = gS - centerG;
            float d2 = dot(delta, delta);
            if (d2 < sNearD2) {
              sNearD2 = d2;
              sNearUv = sampleUv;
            }
            vec2 sh = evalStroke(delta, cell, 0.0, vec2(0.5), rnd, false);
            if (sh.x > 0.015) {
              float pr = rnd.z;
              if (pr > sPrio1) {
                if (sA1 > 0.015) {
                  sPrio2 = sPrio1; sUv2 = sUv1; sA2 = sA1; sH2 = sH1; sR2 = sR1; sPos2 = sPos1;
                }
                sPrio1 = pr; sUv1 = sampleUv; sA1 = sh.x; sH1 = sh.y; sR1 = rnd; sPos1 = centerG * cellSky;
              } else if (pr > sPrio2) {
                sPrio2 = pr; sUv2 = sampleUv; sA2 = sh.x; sH2 = sh.y; sR2 = rnd; sPos2 = centerG * cellSky;
              }
            }
          }
        }

        // Impressionist Monet cloud banks (creamy sunlit clouds sweeping over pastel sky).
        vec3 baseSky = texture2D(tDiffuse, sNearUv).rgb;
        float skyLum = dot(baseSky, LUMA);
        float dayMask = smoothstep(0.24, 0.68, skyLum);

        vec3 skyC = baseSky;
        float skyH = 0.28 * dayMask;
        if (sA2 > 0.015 && sA1 < 0.99) {
          vec3 raw2 = texture2D(tDiffuse, sUv2).rgb;
          float cWave2 = vnoise(sPos2 / (cellSky * 3.6) * vec2(0.7, 1.35));
          float cloud2 = smoothstep(0.38, 0.78, cWave2) * dayMask;
          raw2 = mix(raw2, mix(raw2 * vec3(0.93, 0.98, 1.10), vec3(1.0, 0.96, 0.90), cloud2), 0.40 * dayMask);
          vec3 c2Rgb = monetColor(raw2, 0.0, sR2, false);
          float h2Sky = sH2 * mix(0.30, 1.42, cloud2 * 0.72 + dayMask * 0.28);
          skyC = mix(skyC, c2Rgb, sA2);
          skyH = mix(skyH, h2Sky, sA2);
        }
        if (sA1 > 0.015) {
          vec3 raw1 = texture2D(tDiffuse, sUv1).rgb;
          float cWave1 = vnoise(sPos1 / (cellSky * 3.6) * vec2(0.7, 1.35));
          float cloud1 = smoothstep(0.38, 0.78, cWave1) * dayMask;
          raw1 = mix(raw1, mix(raw1 * vec3(0.92, 0.98, 1.10), vec3(1.0, 0.96, 0.90), cloud1), 0.46 * dayMask);
          vec3 c1Rgb = monetColor(raw1, 0.0, sR1, false);
          float h1Sky = sH1 * mix(0.34, 1.52, cloud1 * 0.75 + dayMask * 0.25);
          skyC = mix(skyC, c1Rgb, sA1);
          skyH = mix(skyH, h1Sky + 0.18 * cloud1 * sA1, sA1);
        }
        bgCol = skyC;
        bgH = skyH;
      } else if (needBg) {
        // Solid Voronoi underpaint base so semi-transparent stroke borders never blend with black.
        bgCol = monetColor(texture2D(tDiffuse, nearUv).rgb, nearClass, nearRnd, false);
        bgH = 0.28;
      }

      // Composite foreground Layer 1 (top 2 depth-sorted strokes) over valid underpaint/sky canvas.
      vec3 colL1 = bgCol;
      float heightL1 = bgH;
      float depthL1 = needSkyBg ? 1.0 : nearDepth;

      if (a2 > 0.015 && a1 < 0.99) {
        vec3 col2 = monetColor(texture2D(tDiffuse, uv2).rgb, c2, r2, false);
        colL1 = mix(colL1, col2, a2);
        heightL1 = mix(heightL1, h2 + 0.06 * a2, a2);
        depthL1 = mix(depthL1, d2, step(0.35, a2));
      }
      if (a1 > 0.015) {
        vec3 col1 = monetColor(texture2D(tDiffuse, uv1).rgb, c1, r1, false);
        colL1 = mix(colL1, col1, a1);
        heightL1 = mix(heightL1, h1 + 0.12 * a1, a1);
        depthL1 = a1 > 0.30 ? d1 : depthL1;
      }

      // ==================== LAYER 2: FINE DETAIL LAYER (3x3 Voronoi) ====================
      vec3 finalCol = colL1;
      float finalH = heightL1;

      // Pure open sky skips both the edge probe and Layer 2 completely.
      if (!(sem0.a < 0.1 && a1 <= 0.015 && a2 <= 0.015)) {
        vec2 probe = uTexelSize * max(3.0, cell2 * 0.65);
        vec4 sL = texture2D(tSemantic, clamp(vUv - vec2(probe.x, 0.0), uvMin, uvMax));
        vec4 sR = texture2D(tSemantic, clamp(vUv + vec2(probe.x, 0.0), uvMin, uvMax));
        vec4 sD = texture2D(tSemantic, clamp(vUv - vec2(0.0, probe.y), uvMin, uvMax));
        vec4 sU = texture2D(tSemantic, clamp(vUv + vec2(0.0, probe.y), uvMin, uvMax));
        float maxClass = max(sem0.a, max(max(sL.a, sR.a), max(sD.a, sU.a)));

        vec2 lumProbe = uTexelSize * 2.2;
        float lL = dot(texture2D(tDiffuse, clamp(vUv - vec2(lumProbe.x, 0.0), uvMin, uvMax)).rgb, LUMA);
        float lR = dot(texture2D(tDiffuse, clamp(vUv + vec2(lumProbe.x, 0.0), uvMin, uvMax)).rgb, LUMA);
        float lD = dot(texture2D(tDiffuse, clamp(vUv - vec2(0.0, lumProbe.y), uvMin, uvMax)).rgb, LUMA);
        float lU = dot(texture2D(tDiffuse, clamp(vUv + vec2(0.0, lumProbe.y), uvMin, uvMax)).rgb, LUMA);
        float lumGrad = length(vec2(lR - lL, lU - lD));

        float depthGrad = max(abs(sR.b - sL.b), abs(sU.b - sD.b)) / max(sem0.b + 0.008, 0.012);
        float edgeStrength = max(lumGrad * 1.65, depthGrad * 0.42);

        if (maxClass > 0.52 || edgeStrength > 0.085) {
          vec2 g2 = (pWorld + vec2(17.3, 29.1) * brushScale) / cell2;
          vec2 base2 = floor(g2);

          float fPrio1 = -1e5, fPrio2 = -1e5;
          vec2 fUv1 = vUv, fUv2 = vUv;
          float fA1 = 0.0, fA2 = 0.0;
          float fH1 = 0.0, fH2 = 0.0;
          float fC1 = sem0.a, fC2 = sem0.a;
          vec3 fR1 = vec3(0.5), fR2 = vec3(0.5);

          // Foreground guard: Layer 2 never lets a far background stroke paint over a closer Layer 1 silhouette.
          float maxAllowedDepth = depthL1 * 1.18 + 0.003;

          for (int dy = -1; dy <= 1; dy++) {
            for (int dx = -1; dx <= 1; dx++) {
              vec2 cell = base2 + vec2(float(dx), float(dy));
              vec3 rnd = hash3(cell + vec2(73.1, 41.7));
              vec2 centerG = cell + 0.5 + (rnd.xy - 0.5) * 0.46;
              vec2 delta = g2 - centerG;
              if (dot(delta, delta) > 1.85) continue;

              vec2 uvC = clamp((centerG * cell2 - vec2(17.3, 29.1) * brushScale + lookPx) * uTexelSize, uvMin, uvMax);
              vec4 sem = texture2D(tSemantic, uvC);

              // Never clutter sky clouds with tiny detail dabs, and respect Layer 1 foreground depth.
              if (sem.a < 0.1 || sem.b > maxAllowedDepth) continue;

              float need = 0.0;
              if (isClass(sem.a, 0.8)) {
                // Skin (faces, hands, arms): always crisp fine impressionist portrait strokes.
                need = 1.0;
              } else if (sem.a > 0.9) {
                // Hair: clustered impressionist dabs.
                need = 0.92;
              } else if (isClass(sem.a, 0.6)) {
                // Cloth & props (sunglasses, ribbons, lanyards, phones, tote logos).
                need = mix(0.54, 1.0, smoothstep(0.03, 0.15, edgeStrength));
              } else if (isClass(sem.a, 0.4)) {
                // Cabin fixtures & frames on strong edges only; keep wall/ceiling panels broad & calm.
                need = smoothstep(0.12, 0.30, edgeStrength) * 0.82;
              } else {
                // City windows/signs on strong edges only, preserving chunky Layer 1 rooflines.
                need = smoothstep(0.16, 0.36, edgeStrength) * 0.70;
              }
              if (need <= 0.04) continue;

              vec2 sh = evalStroke(delta, cell, sem.a, sem.rg, rnd, true);
              float alpha = sh.x * need;
              if (alpha > 0.02) {
                float pr = depthPriority(sem.b, rnd.z);
                if (pr > fPrio1) {
                  if (fA1 > 0.02) {
                    fPrio2 = fPrio1; fUv2 = fUv1; fA2 = fA1; fH2 = fH1; fC2 = fC1; fR2 = fR1;
                  }
                  fPrio1 = pr; fUv1 = uvC; fA1 = alpha; fH1 = sh.y * need; fC1 = sem.a; fR1 = rnd;
                } else if (pr > fPrio2) {
                  fPrio2 = pr; fUv2 = uvC; fA2 = alpha; fH2 = sh.y * need; fC2 = sem.a; fR2 = rnd;
                }
              }
            }
          }

          if (fA2 > 0.02 && fA1 < 0.98) {
            vec3 fineCol2 = monetColor(texture2D(tDiffuse, fUv2).rgb, fC2, fR2, true);
            finalCol = mix(finalCol, fineCol2, fA2);
            finalH = mix(finalH, fH2 + 0.06 * fA2, fA2);
          }
          if (fA1 > 0.02) {
            vec3 fineCol1 = monetColor(texture2D(tDiffuse, fUv1).rgb, fC1, fR1, true);
            finalCol = mix(finalCol, fineCol1, fA1);
            finalH = mix(finalH, fH1 + 0.10 * fA1, fA1);
          }
        }
      }

      gl_FragColor = vec4(clamp(finalCol, 0.0, 1.0), finalH);
    }
  `,
};

/**
 * Pass 2: 4-tap central-difference impasto bump lighting at CSS resolution.
 * Turns the accumulated paintHeight in strokeTarget.a into directional 3D ridge shading and sheen.
 */
export const MonetImpastoShader = {
  name: 'MonetImpastoShader',
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    tStrokes: { value: null as THREE.Texture | null },
    uTexelSize: { value: new THREE.Vector2(1, 1) },
    uSunScreen: { value: new THREE.Vector2(0.25, 0.85) },
    uSunColor: { value: new THREE.Color('#ffd4a0') },
    uSunVisibility: { value: 1.0 },
    uStrength: { value: PAINT_DEFAULTS.strength },
    uImpasto: { value: PAINT_DEFAULTS.impasto },
    uDebug: { value: 0 },
  },
  vertexShader: FULLSCREEN_VERTEX,
  fragmentShader: /* glsl */ `
    precision highp float;

    varying vec2 vUv;
    uniform sampler2D tDiffuse;
    uniform sampler2D tStrokes;
    uniform vec2 uTexelSize;
    uniform vec2 uSunScreen;
    uniform vec3 uSunColor;
    uniform float uSunVisibility;
    uniform float uStrength;
    uniform float uImpasto;
    uniform int uDebug;

    void main() {
      vec4 stroke = texture2D(tStrokes, vUv);
      if (uDebug > 0) {
        gl_FragColor = vec4(stroke.rgb, 1.0);
        return;
      }

      vec3 raw = texture2D(tDiffuse, vUv).rgb;
      vec3 paint = stroke.rgb;

      if (uImpasto > 0.001) {
        // 4-tap central-difference gradient on physical paint height (stroke.a).
        vec2 stepUv = uTexelSize * 1.5;
        float hL = texture2D(tStrokes, vUv - vec2(stepUv.x, 0.0)).a;
        float hR = texture2D(tStrokes, vUv + vec2(stepUv.x, 0.0)).a;
        float hD = texture2D(tStrokes, vUv - vec2(0.0, stepUv.y)).a;
        float hU = texture2D(tStrokes, vUv + vec2(0.0, stepUv.y)).a;

        float dHdx = hR - hL;
        float dHdy = hU - hD;

        float impastoScale = mix(0.0, 3.0, uImpasto);
        vec3 N = normalize(vec3(-dHdx * impastoScale, -dHdy * impastoScale, 1.0));

        // Directional 2D raking key light aligned with uSunScreen / golden-hour fallback.
        vec2 toSun = uSunScreen - vec2(0.5);
        float sunMag = length(toSun);
        vec2 sunDir = sunMag > 0.08 ? toSun / sunMag : vec2(-0.58, 0.81);
        vec2 lightXY = normalize(mix(vec2(-0.55, 0.83), sunDir, clamp(uSunVisibility * 0.78, 0.15, 0.80)));
        vec3 L = normalize(vec3(lightXY * 0.86, 0.58));

        float ndl = dot(N, L);
        float relief = ndl - L.z;

        // Sculpted directional ridge shading: warm sunlit lip + cool-tinted trough shadow.
        vec3 warmKey = mix(vec3(1.0, 0.96, 0.91), uSunColor, 0.42);
        vec3 litLift = max(relief, 0.0) * warmKey * (0.38 * uImpasto);
        float trough = min(relief, 0.0) * (0.36 * uImpasto);
        paint = paint * (1.0 + trough * vec3(1.10, 1.03, 0.88)) + litLift * (0.32 + 0.68 * paint);

        // Subtle glossy oil-paint specular sheen on thick sunlit ridges.
        vec3 H = normalize(L + vec3(0.0, 0.0, 1.0));
        float spec = pow(max(dot(N, H), 0.0), 20.0);
        float ridge = smoothstep(0.05, 0.30, length(vec2(dHdx, dHdy)) * impastoScale);
        paint += warmKey * spec * ridge * (0.24 * uImpasto);
      }

      gl_FragColor = vec4(mix(raw, clamp(paint, 0.0, 1.0), uStrength), 1.0);
    }
  `,
};
