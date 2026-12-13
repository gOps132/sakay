import * as THREE from 'three';

export interface PainterlySettings {
  strength: number;
  brush: number;
  impasto: number;
}

export const PAINT_DEFAULTS: Readonly<PainterlySettings> = { strength: 0.71, brush: 1.0, impasto: 0.0 };

const FULLSCREEN_VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

/**
 * Pass 1: 2-layer Voronoi-cell deformed-SDF brushstroke reconstruction at CSS resolution.
 * Stroke angles follow a 3D semantic flow field driven by light (sun halo & 3D isophotes),
 * surface geometry (view normals, gravity drape & structural contours), and jeep motion.
 * Writes painted canvas RGB and accumulated physical paint height into A for Pass 2
 * (or blends directly into target when uImpasto <= 0.001).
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
    uSunScreen: { value: new THREE.Vector2(0.5, 0.75) },
    uSunVisibility: { value: 1.0 },
    /** Unit sun direction in camera view space (same frame as tSemantic.rg view normals). */
    uSunDirView: { value: new THREE.Vector3(0.4, 0.5, 0.76) },
    /** Screen-space travel parallax vector of the passing street, scaled by jeep cruise speed. */
    uMotion: { value: new THREE.Vector2(-1, 0) },
    uStrength: { value: PAINT_DEFAULTS.strength },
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
    uniform vec2 uSunScreen;
    uniform float uSunVisibility;
    uniform vec3 uSunDirView;
    uniform vec2 uMotion;
    uniform float uStrength;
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

    vec2 safeNorm(vec2 v, vec2 fallback) {
      float l = length(v);
      return l > 1e-3 ? v / l : fallback;
    }

    /** Doubles direction angle into nematic (180°-symmetric) representation for seam-free flow blending. */
    vec2 nematic(vec2 d) {
      return vec2(d.x * d.x - d.y * d.y, 2.0 * d.x * d.y);
    }

    float nematicAngle(vec2 t) {
      return 0.5 * atan(t.y, t.x);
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

      if (rnd.x > 0.65) {
        float compMix = mix(0.08, 0.135, (rnd.x - 0.65) / 0.35) * scale;
        vec3 compRgb = hsv2rgb(vec3(fract(hsv.x + 0.5), clamp(hsv.y * 0.88, 0.08, 0.76), hsv.z));
        col = mix(col, compRgb, compMix);
      }

      float lum = dot(col, LUMA);
      float tempJitter = (rnd.y - 0.5) * 0.10 * scale;
      vec3 warmTint = vec3(1.045, 1.01, 0.94);
      vec3 coolTint = vec3(0.935, 0.955, 1.075);
      float warmAmt = smoothstep(0.18, 0.76, lum + tempJitter);
      col *= mix(vec3(1.0), mix(coolTint, warmTint, warmAmt), 0.50 * scale);

      float valShift = (rnd.z - 0.5) * 0.08 * scale;
      return clamp(col * (1.0 + valShift), 0.0, 1.0);
    }

    /**
     * Semantic directional flow field: computes each brushstroke's orientation from the 3D meaning
     * of light (sun halo & 3D isophote cross(N, L)), surface geometry (normal tangent, gravity drape,
     * structural contour), and jeep travel parallax.
     */
    float computeSemanticFlowAngle(
      float classId,
      vec2 uvC,
      vec2 cellId,
      vec2 packedNormal,
      vec3 rnd,
      vec2 isoTensor,
      float isoConf
    ) {
      if (classId < 0.1) {
        // Sky: sun-halo concentric tangential swirl near glare, blending into atmospheric horizon wind sweep.
        float aspect = uResolution.x / max(uResolution.y, 1.0);
        vec2 sunVec = (uvC - uSunScreen) * vec2(aspect, 1.0);
        float sunDist = length(sunVec);
        vec2 haloTan = sunDist > 0.01 ? vec2(-sunVec.y, sunVec.x) / sunDist : vec2(1.0, 0.0);
        float windTilt = 0.18 + 0.18 * sin(cellId.x * 0.19 + cellId.y * 0.13);
        vec2 windDir = normalize(vec2(1.0, windTilt));
        float haloW = exp(-sunDist * sunDist * 4.2) * clamp(0.35 + uSunVisibility * 0.65, 0.0, 1.0);
        vec2 t = mix(nematic(windDir), nematic(haloTan), haloW);
        return nematicAngle(t) + (rnd.x - 0.5) * 0.24;
      }

      vec2 nxy = packedNormal * 2.0 - 1.0;
      float nLen = length(nxy);
      float nz = sqrt(max(0.0, 1.0 - dot(nxy, nxy)));
      vec3 N = vec3(nxy, nz);
      vec2 surfTan = nLen > 0.08 ? vec2(-nxy.y, nxy.x) / nLen : vec2(1.0, 0.0);

      // Exact 3D light-terminator isophote: tangent to the 3D surface AND perpendicular to key light.
      vec3 lightCross = cross(N, uSunDirView);
      float lcLen = length(lightCross.xy);
      vec2 lightIso = lcLen > 0.06 ? lightCross.xy / lcLen : surfTan;

      if (isClass(classId, 0.2)) {
        // City: architectural vertical gravity + jeep travel parallax, horizontal road perspective, sculpted foliage.
        float absNy = abs(N.y);
        if (absNy >= 0.48) {
          // Roofs, roads & ground: sweep along perspective / road travel direction.
          vec2 persp = safeNorm(uvC - vec2(0.5, 0.52), vec2(1.0, 0.0));
          float mLen = length(uMotion);
          vec2 travel = mLen > 0.06 ? safeNorm(mix(persp, uMotion / mLen, clamp(mLen * 0.72, 0.25, 0.85)), vec2(1.0, 0.0)) : persp;
          vec2 t = mix(nematic(travel), isoTensor, isoConf * 0.42);
          return nematicAngle(t) + (rnd.x - 0.5) * 0.20;
        }
        if (absNy > 0.18 && nLen > 0.34) {
          // Rounded/sloped foliage & tree crowns: follow 3D normal tangent + light contour.
          vec2 t = mix(nematic(surfTan), nematic(lightIso), 0.35);
          return nematicAngle(t) + (rnd.x - 0.5) * 0.34;
        }
        // Steep architectural facades: strong vertical structural strokes subtly leaned by travel parallax + edges.
        vec2 arch = normalize(vec2(uMotion.x * 0.22, 1.0));
        vec2 t = mix(nematic(arch), isoTensor, isoConf * 0.55);
        return nematicAngle(t) + (rnd.x - 0.5) * 0.20;
      }

      if (isClass(classId, 0.4)) {
        // Cabin: 3D surface tangent + local structural edge contour (vertical mullions, lengthwise benches/coves, rails).
        vec2 baseCabin = nLen > 0.10 ? surfTan : vec2(1.0, 0.0);
        vec2 t = mix(nematic(baseCabin), isoTensor, clamp(isoConf * 0.84, 0.0, 0.84));
        return nematicAngle(t) + (rnd.x - 0.5) * 0.20;
      }

      if (isClass(classId, 0.6)) {
        // Cloth & props: 3D garment curvature + gravity drape + light-terminator isophote + crisp prop contours.
        vec2 grav = safeNorm(vec2(N.x * N.y, N.y * N.y - 1.0), vec2(0.0, -1.0));
        vec2 t = mix(nematic(surfTan), nematic(grav), 0.24);
        t = mix(t, nematic(lightIso), smoothstep(0.08, 0.45, lcLen) * 0.52);
        t = mix(t, isoTensor, isoConf * 0.55);
        return nematicAngle(t) + (rnd.x - 0.5) * 0.22;
      }

      if (isClass(classId, 0.8)) {
        // Skin: sculptural portrait planes following 3D facial normal tangent + light isophote.
        vec2 t = mix(nematic(surfTan), nematic(lightIso), smoothstep(0.08, 0.45, lcLen) * 0.56);
        t = mix(t, isoTensor, isoConf * 0.56);
        return nematicAngle(t) + (rnd.x - 0.5) * 0.16;
      }

      // Hair: crown-to-gravity drape projected onto 3D head curvature so bangs/bobs flow like hair strands.
      vec2 grav = safeNorm(vec2(N.x * N.y, N.y * N.y - 1.0), vec2(0.0, -1.0));
      vec2 t = mix(nematic(grav), nematic(surfTan), 0.30);
      t = mix(t, isoTensor, isoConf * 0.24);
      return nematicAngle(t) + (rnd.x - 0.5) * 0.22;
    }

    /**
     * Evaluates a deformed 2D filbert/flat brushstroke SDF in cell units.
     * Returns vec2(alpha, paintHeight).
     * Cell jitter is <= 0.31, so keeping halfLen <= 1.15 guarantees zero 3x3 grid clipping.
     */
    vec2 evalStroke(
      vec2 delta,
      vec2 uvC,
      vec2 cellId,
      float classId,
      vec2 packedNormal,
      vec3 rnd,
      vec2 isoTensor,
      float isoConf,
      bool isFine
    ) {
      // Early radial reject before any trig/flow work (max halfLen 1.14 + margin 0.28 -> r^2 = 2.02).
      float d2 = dot(delta, delta);
      if (d2 > 2.02) return vec2(0.0);

      float halfLen = 0.92;
      float halfWid = 0.46;
      float waveAmp = 0.05;
      float waveFreq = 2.5;
      float dryness = 0.18;
      float corner = 0.22;
      float softness = 0.14;
      float impastoW = 0.65;

      if (classId < 0.1) {
        // Sky: sweeping curved diagonal/halo scumbled cloud strokes.
        halfLen = mix(0.88, 1.14, rnd.y);
        halfWid = mix(0.42, 0.58, rnd.z);
        waveAmp = 0.14;
        waveFreq = 2.1;
        dryness = 0.38;
        corner = 0.28;
        softness = 0.17;
        impastoW = 1.28;
      } else if (isClass(classId, 0.2)) {
        // City: bold architectural / perspective / foliage strokes.
        halfLen = mix(0.72, 1.12, rnd.y);
        halfWid = mix(0.36, 0.54, rnd.z);
        waveAmp = 0.04;
        waveFreq = 2.5;
        dryness = 0.24;
        corner = 0.16;
        softness = 0.12;
        impastoW = 0.96;
      } else if (isClass(classId, 0.4)) {
        // Cabin: structured directional brushwork following interior geometry.
        halfLen = mix(0.78, 1.10, rnd.y);
        halfWid = mix(0.40, 0.54, rnd.z);
        waveAmp = 0.04;
        waveFreq = 2.3;
        dryness = 0.16;
        corner = 0.24;
        softness = 0.15;
        impastoW = 0.36;
      } else if (isClass(classId, 0.6)) {
        // Cloth & props: expressive light-contour & garment-drape strokes.
        halfLen = mix(0.72, 1.06, rnd.y);
        halfWid = mix(0.38, 0.52, rnd.z);
        waveAmp = 0.06;
        waveFreq = 2.7;
        dryness = 0.18;
        corner = 0.22;
        softness = 0.13;
        impastoW = 0.64;
      } else if (isClass(classId, 0.8)) {
        // Skin: smooth velvety portrait strokes sculpting planes toward light.
        halfLen = mix(0.62, 0.88, rnd.y);
        halfWid = mix(0.38, 0.50, rnd.z);
        waveAmp = 0.03;
        waveFreq = 2.6;
        dryness = 0.09;
        corner = 0.24;
        softness = 0.13;
        impastoW = isFine ? 0.20 : 0.28;
      } else {
        // Hair: flowing crown-to-gravity brushed strand strokes.
        halfLen = mix(0.68, 1.00, rnd.y);
        halfWid = mix(0.36, 0.50, rnd.z);
        waveAmp = 0.06;
        waveFreq = 2.9;
        dryness = 0.20;
        corner = 0.24;
        softness = 0.13;
        impastoW = 0.72;
      }

      if (isFine) {
        halfLen *= 0.90;
        halfWid *= 0.90;
        softness *= 0.85;
        impastoW *= 0.68;
      }

      // Tight class-specific radial reject before computing semantic flow angle & rotation.
      float maxR = halfLen + 0.28;
      if (d2 > maxR * maxR) return vec2(0.0);

      float angle = computeSemanticFlowAngle(classId, uvC, cellId, packedNormal, rnd, isoTensor, isoConf);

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

      // Skip physical impasto height math when impasto lighting is off (default).
      if (uImpasto <= 0.001) return vec2(alpha, 0.0);

      // Sculptural asymmetric oil-paint height: pushed ridge along one edge + lift-off paint lip + soft bristle tracks.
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
        gl_FragColor = vec4(debugView(sem0), 1.0);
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

      // ==================== SHARED LOCAL CONTOUR / ISOPHOTE PROBE (once per fragment) ====================
      // Powers BOTH the semantic stroke flow field (light/depth edge contours) AND Layer 2 detail gating.
      float maxClass = sem0.a;
      float edgeStrength = 0.0;
      vec2 isoTensor = vec2(1.0, 0.0);
      float isoConf = 0.0;

      if (sem0.a >= 0.1) {
        vec2 probe = uTexelSize * max(3.0, cell2 * 0.55);
        vec4 sL = texture2D(tSemantic, clamp(vUv - vec2(probe.x, 0.0), uvMin, uvMax));
        vec4 sR = texture2D(tSemantic, clamp(vUv + vec2(probe.x, 0.0), uvMin, uvMax));
        vec4 sD = texture2D(tSemantic, clamp(vUv - vec2(0.0, probe.y), uvMin, uvMax));
        vec4 sU = texture2D(tSemantic, clamp(vUv + vec2(0.0, probe.y), uvMin, uvMax));
        maxClass = max(sem0.a, max(max(sL.a, sR.a), max(sD.a, sU.a)));

        vec2 lumProbe = uTexelSize * 2.5;
        float lL = dot(texture2D(tDiffuse, clamp(vUv - vec2(lumProbe.x, 0.0), uvMin, uvMax)).rgb, LUMA);
        float lR = dot(texture2D(tDiffuse, clamp(vUv + vec2(lumProbe.x, 0.0), uvMin, uvMax)).rgb, LUMA);
        float lD = dot(texture2D(tDiffuse, clamp(vUv - vec2(0.0, lumProbe.y), uvMin, uvMax)).rgb, LUMA);
        float lU = dot(texture2D(tDiffuse, clamp(vUv + vec2(0.0, lumProbe.y), uvMin, uvMax)).rgb, LUMA);
        vec2 lumG = vec2(lR - lL, lU - lD);
        float lumMag = length(lumG);

        vec2 depthG = vec2(sR.b - sL.b, sU.b - sD.b) / max(sem0.b + 0.008, 0.012);
        float depMag = length(depthG);
        edgeStrength = max(lumMag * 1.65, depMag * 0.42);

        // Nematic contour tangent: perpendicular to luminance & depth gradients (follows mullions, edges, terminators).
        vec2 lumTan = lumMag > 1e-3 ? vec2(-lumG.y, lumG.x) / lumMag : vec2(1.0, 0.0);
        vec2 depTan = depMag > 1e-3 ? vec2(-depthG.y, depthG.x) / depMag : lumTan;
        float lumW = smoothstep(0.025, 0.22, lumMag);
        float depW = smoothstep(0.08, 0.55, depMag);
        vec2 isoSum = nematic(lumTan) * lumW + nematic(depTan) * (depW * 1.35);
        float isoLen = length(isoSum);
        if (isoLen > 1e-3) {
          isoTensor = isoSum / isoLen;
          isoConf = clamp(isoLen, 0.0, 1.0);
        }
      }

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
          vec2 delta = g1 - centerG;
          float d2 = dot(delta, delta);
          // Skip out-of-reach corner cells before touching tSemantic (max stroke reach r^2 = 2.02).
          if (d2 > 2.02) continue;

          vec2 uvC = clamp((centerG * cell1 + lookPx) * uTexelSize, uvMin, uvMax);
          vec4 sem = texture2D(tSemantic, uvC);

          // Foreground-biased nearest Voronoi cell fallback (guarantees zero gaps and zero raw CG pixels).
          float dist2 = d2 + sem.b * 0.35;
          if (dist2 < nearScore) {
            nearScore = dist2;
            nearUv = uvC;
            nearClass = sem.a;
            nearDepth = sem.b;
            nearRnd = rnd;
          }

          // Sky is painted on its own huge sweeping canvas behind foreground strokes.
          if (sem.a < 0.1) continue;

          vec2 sh = evalStroke(delta, uvC, cell, sem.a, sem.rg, rnd, isoTensor, isoConf, false);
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
            vec2 delta = gS - centerG;
            float sd2 = dot(delta, delta);
            if (sd2 > 2.02) continue;

            vec2 centerPx = centerG * cellSky + lookPx;
            vec2 uvC = clamp(centerPx * uTexelSize, uvMin, uvMax);
            vec4 sem = texture2D(tSemantic, uvC);
            vec2 sampleUv = sem.a < 0.1 ? uvC : (sem0.a < 0.1 ? vUv : nearUv);
            if (sd2 < sNearD2) {
              sNearD2 = sd2;
              sNearUv = sampleUv;
            }
            vec2 sh = evalStroke(delta, uvC, cell, 0.0, vec2(0.5), rnd, vec2(1.0, 0.0), 0.0, false);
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

      if (maxClass > 0.52 || edgeStrength > 0.135) {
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
              // Skin (faces, hands, arms): crisp fine portrait strokes sculpted toward light.
              need = 1.0;
            } else if (sem.a > 0.9) {
              // Hair: flowing crown-to-gravity strand strokes.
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

            vec2 sh = evalStroke(delta, uvC, cell, sem.a, sem.rg, rnd, isoTensor, isoConf, true);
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

      vec3 painted = clamp(finalCol, 0.0, 1.0);
      // When impasto is off (default), PaintPass skips Pass 2 and blends straight into target.
      if (uImpasto <= 0.001) {
        vec3 raw = texture2D(tDiffuse, vUv).rgb;
        gl_FragColor = vec4(mix(raw, painted, uStrength), 1.0);
        return;
      }
      gl_FragColor = vec4(painted, finalH);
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

      // Fast single-tap blend when impasto is off (default); full 4-tap bump lighting when uImpasto > 0.
      if (uImpasto <= 0.001) {
        gl_FragColor = vec4(mix(raw, paint, uStrength), 1.0);
        return;
      }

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

      gl_FragColor = vec4(mix(raw, clamp(paint, 0.0, 1.0), uStrength), 1.0);
    }
  `,
};
