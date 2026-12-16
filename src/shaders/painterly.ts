import * as THREE from 'three';

export interface PainterlySettings {
  strength: number;
  brush: number;
  impasto: number;
  exteriorBrush: number;
  distanceAbstraction: number;
  pigmentGrouping: number;
  /** Distance (m) where exterior forms begin grouping into clustered strokes. */
  abstractionStart: number;
  /** Distance (m) where exterior forms fully consolidate into Monet pigment masses & wash. */
  abstractionFar: number;
  perspective: number;
  silhouette: number;
  edgeSoftness: number;
}

export const PAINT_DEFAULTS: Readonly<PainterlySettings> = {
  strength: 1.0,
  brush: 0.0,
  impasto: 0.26,
  exteriorBrush: 0.85,
  distanceAbstraction: 0.80,
  pigmentGrouping: 0.75,
  abstractionStart: 14,
  abstractionFar: 56,
  perspective: 0.65,
  silhouette: 0.45,
  edgeSoftness: 0.55,
};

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
    /** RG view normal, B linear depth (m / 90), A class (sky 0, water .1, city .2, cabin .4, cloth/prop .6, skin .8, hair 1). */
    tSemantic: { value: null as THREE.Texture | null },
    uResolution: { value: new THREE.Vector2(1, 1) },
    uTexelSize: { value: new THREE.Vector2(1, 1) },
    uLook: { value: new THREE.Vector2() },
    uExteriorLook: { value: new THREE.Vector2() },
    uSunScreen: { value: new THREE.Vector2(0.5, 0.75) },
    uExteriorSunScreen: { value: new THREE.Vector2(0.5, 0.75) },
    uSunVisibility: { value: 1.0 },
    uExteriorSunVisibility: { value: 1.0 },
    /** Unit sun direction in camera view space (same frame as tSemantic.rg view normals). */
    uSunDirView: { value: new THREE.Vector3(0.4, 0.5, 0.76) },
    uExteriorSunDirView: { value: new THREE.Vector3(0.4, 0.5, 0.76) },
    /** Screen-space travel parallax vector of the passing street, scaled by jeep cruise speed. */
    uMotion: { value: new THREE.Vector2(-1, 0) },
    uStrength: { value: PAINT_DEFAULTS.strength },
    uBrush: { value: PAINT_DEFAULTS.brush },
    uExteriorBrush: { value: PAINT_DEFAULTS.exteriorBrush },
    uDistanceAbstraction: { value: PAINT_DEFAULTS.distanceAbstraction },
    uPigmentGrouping: { value: PAINT_DEFAULTS.pigmentGrouping },
    uAbstractionStart: { value: PAINT_DEFAULTS.abstractionStart },
    uAbstractionFar: { value: PAINT_DEFAULTS.abstractionFar },
    uPerspective: { value: PAINT_DEFAULTS.perspective },
    uSilhouette: { value: PAINT_DEFAULTS.silhouette },
    uEdgeSoftness: { value: PAINT_DEFAULTS.edgeSoftness },
    uHorizonTint: { value: new THREE.Color() },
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
    uniform vec2 uExteriorLook;
    uniform vec2 uSunScreen;
    uniform vec2 uExteriorSunScreen;
    uniform float uSunVisibility;
    uniform float uExteriorSunVisibility;
    uniform vec3 uSunDirView;
    uniform vec3 uExteriorSunDirView;
    uniform vec2 uMotion;
    uniform float uStrength;
    uniform float uBrush;
    uniform float uExteriorBrush;
    uniform float uDistanceAbstraction;
    uniform float uPigmentGrouping;
    uniform float uAbstractionStart;
    uniform float uAbstractionFar;
    uniform float uPerspective;
    uniform float uSilhouette;
    uniform float uEdgeSoftness;
    uniform vec3 uHorizonTint;
    uniform float uImpasto;
    uniform int uDebug;

    const vec3 LUMA = vec3(0.299, 0.587, 0.114);

    bool isClass(float id, float target) {
      return abs(id - target) < 0.045;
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
      if (g.a < 0.05) return vec3(0.55, 0.75, 1.0);          // sky
      if (isClass(g.a, 0.1)) return vec3(0.10, 0.56, 0.76);  // water
      if (isClass(g.a, 0.2)) return vec3(0.45, 0.45, 0.45);  // city
      if (isClass(g.a, 0.4)) return vec3(0.15, 0.45, 0.25); // cabin
      if (isClass(g.a, 0.6)) return vec3(0.95, 0.55, 0.10); // cloth & props
      if (isClass(g.a, 0.8)) return vec3(1.0, 0.25, 0.55);  // skin
      return vec3(0.45, 0.15, 0.85);                        // hair
    }

    /**
     * Monet optical complementary mixing: randomly selected strokes nudge toward their
     * HSV complement or warm-highlight / cool-shadow vibration so adjacent dabs mix in the eye.
     */
    vec3 monetColor(vec3 col, float classId, vec3 rnd, bool isFine, float colorRichness) {
      vec3 hsv = rgb2hsv(col);
      if (isClass(classId, 0.1)) {
        // Water (Monet Impression, Sunrise / Argenteuil): keep rich cobalt-cerulean saturation pure
        // in troughs while letting warm gold/silver specular dashes pop cleanly without muddy orange-on-blue mixing.
        float s = (isFine ? 0.65 : 1.0) * colorRichness;
        float lum = dot(col, LUMA);
        // Subtle blue-turquoise hue vibration across adjacent wave dashes (never opposite-wheel muddy brown).
        float hueNudge = (rnd.x - 0.5) * 0.045 * s * smoothstep(0.08, 0.30, hsv.y);
        float satBoost = mix(1.06, 1.18, smoothstep(0.08, 0.45, hsv.y) * (1.0 - smoothstep(0.55, 0.85, lum)));
        vec3 vib = hsv2rgb(vec3(fract(hsv.x + hueNudge), clamp(hsv.y * satBoost, 0.0, 0.96), hsv.z));
        // Deepen troughs toward Prussian cobalt; lift sunlit/moonlit crests crisply.
        vec3 troughTint = vec3(0.88, 0.95, 1.10);
        vec3 crestTint = vec3(1.06, 1.04, 0.99);
        float crestAmt = smoothstep(0.24, 0.62, lum + (rnd.y - 0.5) * 0.14);
        vib *= mix(troughTint, crestTint, crestAmt);
        float valShift = (rnd.z - 0.5) * 0.14 * s;
        return clamp(vib * (1.0 + valShift), 0.0, 1.0);
      }

      float classScale = isClass(classId, 0.8) ? 0.28 : (isClass(classId, 0.4) ? 1.05 : 1.0);
      float fineScale = isFine ? 0.65 : 1.0;
      float scale = classScale * fineScale * colorRichness;

      // Only mix HSV complement when the surface actually has chromatic saturation;
      // neutral greys/floors get warm-ochre / cool-slate temperature vibration instead of random hue pops.
      float chromaGate = smoothstep(0.06, 0.24, hsv.y);
      if (rnd.x > 0.65 && chromaGate > 0.01) {
        float compMix = mix(0.08, 0.135, (rnd.x - 0.65) / 0.35) * scale * chromaGate;
        vec3 compRgb = hsv2rgb(vec3(fract(hsv.x + 0.5), min(hsv.y * 0.88, 0.76), hsv.z));
        col = mix(col, compRgb, compMix);
      }

      float lum = dot(col, LUMA);
      float tempJitter = (rnd.y - 0.5) * (isClass(classId, 0.4) ? 0.16 : 0.10) * scale;
      vec3 warmTint = vec3(1.045, 1.01, 0.94);
      vec3 coolTint = vec3(0.935, 0.955, 1.075);
      float warmAmt = smoothstep(0.18, 0.76, lum + tempJitter);
      col *= mix(vec3(1.0), mix(coolTint, warmTint, warmAmt), 0.52 * scale);

      float valSpread = isClass(classId, 0.4) ? 0.11 : 0.08;
      float valShift = (rnd.z - 0.5) * valSpread * scale;
      return clamp(col * (1.0 + valShift), 0.0, 1.0);
    }

    // Continuous progressive distance curves driven by uAbstractionStart & uAbstractionFar (in metres):
    // 0..5m   cabin/interior (strictly protected Bonnard oil anchor via semantic class >= 0.35)
    // near    expressive Van Gogh directional brushwork (up to startM)
    // mid     simplified forms & broader clustered strokes (startM .. startM + 0.43 * span)
    // far     overlapping Monet pigment masses + selective accents (startM + 0.24 * span .. farM)
    // horizon Sorolla/Monet atmospheric washes & lost edges (farM+ .. 90m)
    float absStartM() {
      return clamp(uAbstractionStart, 4.0, 45.0);
    }

    float absFarM() {
      return max(clamp(uAbstractionFar, 15.0, 90.0), absStartM() + 6.0);
    }

    float midAbstractCurve(float distM) {
      float s = absStartM();
      float f = absFarM();
      return smoothstep(s, s + (f - s) * 0.43, distM);
    }

    float farMassCurve(float distM) {
      float s = absStartM();
      float f = absFarM();
      return smoothstep(s + (f - s) * 0.24, f, distM);
    }

    float horizonWashCurve(float distM) {
      float s = absStartM();
      float f = absFarM();
      float lo = min(82.0, f * 0.96);
      float hi = min(90.0, max(lo + 8.0, f + max(16.0, (f - s) * 0.72)));
      return smoothstep(lo, hi, distM);
    }

    // Silhouette preservation stays responsive on near exterior forms and
    // relaxes progressively across [absStartM, absFarM] as forms consolidate into pigment masses.
    float effectiveSilhouette(float distM) {
      float s = absStartM();
      float f = absFarM();
      float onset = smoothstep(3.5, min(11.0, max(5.5, s * 0.85)), distM);
      float relaxDrive = clamp(uDistanceAbstraction * 0.62 + uPigmentGrouping * 0.42, 0.0, 1.0);
      float distRelax = smoothstep(s, f, distM) * relaxDrive;
      float farFloor = mix(0.02, 0.34, uSilhouette * uSilhouette);
      return uSilhouette * onset * mix(1.0, farFloor, distRelax);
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
      float distM,
      vec3 rnd,
      vec2 isoTensor,
      float isoConf
    ) {
      if (classId < 0.05) {
        // Sky: sun-halo concentric tangential swirl near glare, blending into atmospheric horizon wind sweep.
        float aspect = uResolution.x / max(uResolution.y, 1.0);
        vec2 sunVec = (uvC - uExteriorSunScreen) * vec2(aspect, 1.0);
        float sunDist = length(sunVec);
        vec2 haloTan = sunDist > 0.01 ? vec2(-sunVec.y, sunVec.x) / sunDist : vec2(1.0, 0.0);
        float windTilt = 0.18 + 0.18 * sin(cellId.x * 0.19 + cellId.y * 0.13);
        vec2 windDir = normalize(vec2(1.0, windTilt));
        float haloW = exp(-sunDist * sunDist * 4.2) * clamp(0.35 + uExteriorSunVisibility * 0.65, 0.0, 1.0);
        vec2 t = mix(nematic(windDir), nematic(haloTan), haloW);
        return nematicAngle(t) + (rnd.x - 0.5) * 0.24;
      }

      if (isClass(classId, 0.1)) {
        // Water (Monet Impression, Sunrise / Regatta at Argenteuil): crisp horizontal rolling wave dashes
        // with gentle swell curvature; flatter, calmer reflection ribbons toward the far horizon.
        float s = absStartM();
        float f = absFarM();
        float farW = smoothstep(s + (f - s) * 0.43, min(90.0, f + max(16.0, (f - s) * 0.72)), distM);
        float waveAmp = mix(0.055, 0.022, farW);
        float waveTilt = waveAmp * sin(cellId.x * 0.27 + cellId.y * 0.62) + mix(0.025, 0.010, farW) * (rnd.y - 0.5);
        vec2 horiz = normalize(vec2(1.0, waveTilt));
        return nematicAngle(nematic(horiz)) + (rnd.x - 0.5) * mix(0.075, 0.040, farW);
      }

      vec2 nxy = packedNormal * 2.0 - 1.0;
      float nLen = length(nxy);
      float nz = sqrt(max(0.0, 1.0 - dot(nxy, nxy)));
      vec3 N = vec3(nxy, nz);
      vec2 surfTan = nLen > 0.08 ? vec2(-nxy.y, nxy.x) / nLen : vec2(1.0, 0.0);

      // Exact 3D light-terminator isophote: tangent to the 3D surface AND perpendicular to key light.
      vec3 keyDir = classId < 0.35 ? uExteriorSunDirView : uSunDirView;
      vec3 lightCross = cross(N, keyDir);
      float lcLen = length(lightCross.xy);
      vec2 lightIso = lcLen > 0.06 ? lightCross.xy / lcLen : surfTan;

      if (isClass(classId, 0.2)) {
        // Exterior city & vegetation: Van Gogh directional brushwork nearby (5..15m),
        // freer light-following Monet masses in mid-far (15..60m), soft horizontal washes at 60..90m+.
        float farM = farMassCurve(distM) * uDistanceAbstraction;
        float horizM = horizonWashCurve(distM) * clamp(uDistanceAbstraction * 0.65 + uPerspective * 0.45, 0.0, 1.0);
        vec2 horizDir = normalize(vec2(1.0, 0.08 * sin(cellId.x * 0.23 + cellId.y * 0.17)));
        float absNy = abs(N.y);
        vec2 t;
        float jitter;
        if (absNy >= 0.48) {
          // Roofs, roads & ground: sweep along perspective / road travel direction.
          vec2 persp = safeNorm(uvC - vec2(0.5, 0.52), vec2(1.0, 0.0));
          float mLen = length(uMotion);
          vec2 travel = mLen > 0.06 ? safeNorm(mix(persp, uMotion / mLen, clamp(mLen * 0.72, 0.25, 0.85)), vec2(1.0, 0.0)) : persp;
          t = mix(nematic(travel), isoTensor, isoConf * mix(0.42, 0.14, farM));
          jitter = mix(0.20, 0.30, farM);
        } else if (absNy > 0.16 && nLen > 0.28) {
          // Rounded/sloped foliage & palm crowns: follow 3D normal tangent + light contour.
          t = mix(nematic(surfTan), nematic(lightIso), mix(0.38, 0.56, farM));
          jitter = mix(0.32, 0.46, farM * (0.4 + 0.6 * uExteriorBrush));
        } else {
          // Steep facades, trunks & street figures: vertical structural strokes near, freer light-contour far.
          vec2 arch = normalize(vec2(uMotion.x * 0.22, 1.0));
          t = mix(nematic(arch), nematic(lightIso), farM * 0.42);
          t = mix(t, isoTensor, isoConf * mix(0.55, 0.18, farM));
          jitter = mix(0.20, 0.38, farM);
        }
        t = mix(t, nematic(horizDir), horizM * 0.62);
        return nematicAngle(t) + (rnd.x - 0.5) * jitter;
      }

      if (isClass(classId, 0.4)) {
        // Cabin: 3D surface tangent + local structural edge contour. On broad flat bulkhead/wall panels
        // (low isoConf), allow freer painter wrist angle variation so strokes don't stripe like corduroy.
        vec2 baseCabin = nLen > 0.10 ? surfTan : vec2(1.0, 0.0);
        vec2 t = mix(nematic(baseCabin), isoTensor, clamp(isoConf * 0.82, 0.0, 0.82));
        float jitter = mix(0.36, 0.16, smoothstep(0.15, 0.65, isoConf));
        return nematicAngle(t) + (rnd.x - 0.5) * jitter;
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
     * Returns vec3(alpha, paintHeight, bristleShade).
     * Cell jitter is <= 0.31, so keeping halfLen <= 1.15 guarantees zero 3x3 grid clipping.
     */
    vec3 evalStroke(
      vec2 delta,
      vec2 uvC,
      vec2 cellId,
      float classId,
      vec2 packedNormal,
      float distM,
      vec3 rnd,
      vec2 isoTensor,
      float isoConf,
      bool isFine,
      float massAmt,
      float styleAmt
    ) {
      // Early radial reject before any trig/flow work (max halfLen 1.15 + margin 0.28 -> r^2 = 2.04).
      float d2 = dot(delta, delta);
      if (d2 > 2.04) return vec3(0.0);

      float halfLen = 0.92;
      float halfWid = 0.46;
      float waveAmp = 0.05;
      float waveFreq = 2.5;
      float dryness = 0.18;
      float corner = 0.22;
      float softness = 0.14;
      float impastoW = 0.65;
      float bristleFreq = 4.4;

      if (classId < 0.05) {
        // Sky: sweeping curved diagonal/halo scumbled cloud strokes.
        halfLen = mix(0.88, 1.14, rnd.y);
        halfWid = mix(0.42, 0.58, rnd.z);
        waveAmp = 0.14;
        waveFreq = 2.1;
        dryness = 0.38;
        corner = 0.28;
        softness = 0.17;
        impastoW = 1.28;
      } else if (isClass(classId, 0.1)) {
        // Water: elongated horizontal Monet wave-dash & reflection ribbon strokes.
        float s = absStartM();
        float f = absFarM();
        float farW = smoothstep(s + (f - s) * 0.43, min(90.0, f + max(16.0, (f - s) * 0.72)), distM) * uDistanceAbstraction;
        halfLen = mix(0.96, 1.15, rnd.y);
        halfWid = mix(0.24, 0.36, rnd.z) * mix(1.0, 0.78, farW);
        waveAmp = mix(0.08, 0.04, farW);
        waveFreq = 2.9;
        dryness = mix(0.22, 0.30, farW * uEdgeSoftness);
        corner = 0.18;
        softness = mix(0.13, 0.18, farW * uEdgeSoftness);
        impastoW = mix(0.96, 0.72, farW);
        bristleFreq = mix(4.5, 6.4, rnd.z);
      } else if (isClass(classId, 0.2)) {
        // Exterior city/trees: bold Van Gogh strokes near (5..15m), rounder layered Monet pigment masses far (15..90m+).
        float farW = horizonWashCurve(distM);
        float broad = clamp(massAmt + midAbstractCurve(distM) * uDistanceAbstraction * 0.35, 0.0, 1.0);
        halfLen = mix(mix(0.74, 1.10, rnd.y), mix(0.84, 1.14, rnd.y), broad);
        halfWid = mix(mix(0.36, 0.54, rnd.z), mix(0.46, 0.64, rnd.z), broad);
        waveAmp = mix(0.045, 0.082, broad) * (0.75 + 0.40 * uExteriorBrush);
        waveFreq = mix(2.5, 2.2, broad);
        dryness = mix(0.22, 0.34, broad * (0.35 + 0.65 * uEdgeSoftness)) + farW * 0.12 * uEdgeSoftness;
        corner = mix(0.17, 0.26, broad);
        // Keep stroke borders crisp like real oil-paint dabs ("less information, not less paint"),
        // softening gently only into the 60..90m+ atmospheric wash zone.
        softness = mix(0.11, 0.16, broad * (0.35 + 0.65 * uEdgeSoftness)) + farW * 0.06 * uEdgeSoftness;
        impastoW = mix(0.82, 1.18, uExteriorBrush) * mix(1.0, 0.64, farW * uPerspective);
        bristleFreq = mix(3.9, 5.8, rnd.z);
      } else if (isClass(classId, 0.4)) {
        // Cabin: crisp architectural flat-bristle brushwork (avoids mushy puddles on bulkheads & floor).
        halfLen = mix(0.76, 1.08, rnd.y);
        halfWid = mix(0.38, 0.52, rnd.z);
        waveAmp = 0.028;
        waveFreq = 2.2;
        dryness = 0.26;
        corner = 0.14;
        softness = 0.10;
        impastoW = 0.44;
        bristleFreq = mix(3.4, 5.1, rnd.z);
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

      float styleWave = mix(0.70, 1.12, styleAmt);
      waveAmp *= styleWave;
      dryness *= mix(0.75, 1.10, styleAmt);

      // Tight class-specific radial reject before computing semantic flow angle & rotation.
      float maxR = halfLen + 0.28;
      if (d2 > maxR * maxR) return vec3(0.0);

      float angle = computeSemanticFlowAngle(classId, uvC, cellId, packedNormal, distM, rnd, isoTensor, isoConf);

      float cs = cos(angle);
      float sn = sin(angle);
      vec2 local = vec2(delta.x * cs + delta.y * sn, -delta.x * sn + delta.y * cs);

      // Gentle sweeping sine-wave curvature along stroke travel.
      local.y += sin(local.x * waveFreq + rnd.z * 6.28318) * waveAmp;

      float u = local.x / max(halfLen, 1e-3);
      float v = local.y / max(halfWid, 1e-3);

      // Directional hog-bristle streaks across stroke width for tactile brush grain.
      float bPhase = v * bristleFreq + rnd.x * 29.0 + u * 0.42;
      float bristle = 0.5
        + 0.34 * sin(bPhase)
        + 0.16 * sin(bPhase * 2.05 + rnd.y * 13.0);

      // Full-bellied organic filbert/flat brush shape with frayed tips & slight hand wobble.
      float belly = (1.0 - 0.16 * u * u) * (1.0 + 0.08 * smoothstep(0.15, 0.85, u));
      float tipZone = smoothstep(0.28, 1.0, abs(u));
      float fray = (bristle - 0.5) * tipZone * (0.34 + 0.36 * dryness * smoothstep(-0.1, 1.0, u));
      float edgeWobble = sin(u * 4.1 + rnd.y * 19.0) * 0.044;

      vec2 boxHalf = vec2(halfLen * (1.0 + fray * 0.48), halfWid * belly + edgeWobble);
      vec2 q = abs(local) - max(boxHalf - corner, vec2(0.01));
      float sdf = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - corner;

      float alpha = 1.0 - smoothstep(-softness, softness * 0.72, sdf);
      if (alpha <= 0.01) return vec3(0.0);

      // Scumbled dry-brush fade along trailing end.
      float scumble = 1.0 - dryness * smoothstep(0.18, 1.06, u + (0.5 - bristle) * 0.68);
      alpha *= clamp(scumble, 0.0, 1.0);
      if (alpha <= 0.01) return vec3(0.0);

      // Tactile brush-bristle & paint-load shading visible even when uImpasto == 0 (exp-free).
      // Combines longitudinal bristle grooves, subtle paint-load taper along u, and a soft loaded edge bead.
      float inside = clamp(-sdf / max(halfWid, 0.01), 0.0, 1.0);
      float loadTaper = (0.34 - 0.68 * smoothstep(-0.75, 0.85, u)) * 0.45;
      float lipT = clamp(1.0 - abs(inside - 0.22) * 3.8, 0.0, 1.0);
      float edgeLipTone = (lipT * lipT - 0.22) * 0.30;
      float bristleShade = clamp((bristle - 0.5) * 1.05 + loadTaper + edgeLipTone, -1.0, 1.0);

      // Skip physical impasto height math when impasto lighting is off (default).
      if (uImpasto <= 0.001) return vec3(alpha, 0.0, bristleShade);

      // Sculptural asymmetric oil-paint height: pushed ridge along one edge + lift-off paint lip + soft bristle tracks.
      float dome = smoothstep(0.0, 0.65, inside);
      float sideBias = smoothstep(-0.35, 0.75, v * (rnd.x > 0.5 ? 1.0 : -1.0));
      float edgeBead = exp(-pow((inside - 0.24) / 0.20, 2.0)) * (0.35 + 0.65 * sideBias);
      float endLip = smoothstep(0.20, 0.86, u) * smoothstep(1.05, 0.70, u);
      float paintLoad = 0.65 + 0.70 * rnd.y;
      float height = (0.32 * dome + 0.34 * edgeBead + 0.28 * endLip + 0.14 * bristle) * paintLoad * impastoW * alpha;

      return vec3(alpha, height, bristleShade);
    }

    vec3 applyBristleTexture(vec3 col, float classId, float bristleShade, float styleAmt) {
      float texW = isClass(classId, 0.4)
        ? 0.058
        : (isClass(classId, 0.8) ? 0.024 : (isClass(classId, 0.2) ? mix(0.048, 0.072, uExteriorBrush) : 0.048));
      texW *= mix(0.65, 1.15, styleAmt);
      return clamp(col * (1.0 + bristleShade * texW * vec3(1.04, 1.00, 0.94)), 0.0, 1.0);
    }

    float depthPriority(float depth, float rndZ) {
      // Log-depth ordering: closer foreground always paints over farther background
      // across every depth scale, while same-surface neighbors shuffle organically via rndZ.
      return -log2(depth + 0.004) * 5.0 + rndZ * 0.92;
    }

    // Depth saturates at 90 m. Near exterior keeps tight separation; distant exterior
    // opens its depth window smoothly across [absStartM, absFarM] so neighboring trees, people & buildings group.
    float cityMatch(vec4 center, vec4 other) {
      if (!isClass(other.a, 0.2)) return 0.0;
      float distM = center.b * 90.0;
      float groupT = smoothstep(absStartM(), absFarM(), distM) * uPigmentGrouping * (0.35 + 0.65 * uDistanceAbstraction);
      float baseTol = 0.004 + 0.045 * center.b;
      float tol = mix(baseTol, 0.14 + 0.34 * center.b, groupT);
      return 1.0 - smoothstep(tol, 2.1 * tol, abs(other.b - center.b));
    }

    // Keep interior boundaries strictly intact (0..5m), preserve near exterior forms,
    // and progressively relax exterior semantic boundaries across [absStartM, absFarM].
    float cityCoverage(vec4 center, vec4 dab, float radius2) {
      if (center.a >= 0.3 || dab.a >= 0.3 || uSilhouette <= 0.001) return 1.0;
      bool onCity = isClass(center.a, 0.2);
      if (!onCity && !isClass(dab.a, 0.2)) return 1.0;
      float refDistM = (onCity ? center.b : dab.b) * 90.0;
      float guard = effectiveSilhouette(refDistM);
      if (guard <= 0.005) return 1.0;
      float mismatch = onCity ? 1.0 - cityMatch(center, dab) : 1.0;
      float s = absStartM();
      float f = absFarM();
      float farOpen = smoothstep(s + (f - s) * 0.10, f, refDistM) * (0.55 * uDistanceAbstraction + 0.45 * uEdgeSoftness);
      float reach = mix(0.014, 0.18, uEdgeSoftness) * (1.0 + uExteriorBrush * 0.50 + farOpen * 1.9);
      return 1.0 - guard * mismatch * smoothstep(0.003, reach, radius2);
    }

    // Temporally stable exterior pigment consolidation for distant brushstrokes.
    // Pools neighboring exterior color into harmonic pigment masses while strictly excluding
    // cabin/passenger pixels and keeping luminous night lights / sunlit accents thick and glowing.
    vec3 sampleExteriorPigment(vec2 uvC, vec4 semC, vec3 rnd, float horizonLum, float resScale) {
      vec3 c0 = texture2D(tDiffuse, uvC).rgb;
      if (!isClass(semC.a, 0.2)) return c0;

      float distM = semC.b * 90.0;
      float sM = absStartM();
      float fM = absFarM();
      float span = fM - sM;
      float groupStrength = smoothstep(max(4.0, sM * 0.72), sM + span * 0.68, distM)
        * clamp(uPigmentGrouping * 0.78 + uDistanceAbstraction * 0.28, 0.0, 1.0);
      if (groupStrength <= 0.02) return c0;

      float radPx = mix(2.2, 11.0, smoothstep(max(4.0, sM * 0.85), min(90.0, fM + span * 0.14), distM) * groupStrength) * resScale;
      float rot = rnd.x * 1.5707963;
      vec2 axA = vec2(cos(rot), sin(rot)) * (radPx * uTexelSize);
      vec2 axB = vec2(-axA.y, axA.x);

      float skyAirW = horizonWashCurve(distM) * uEdgeSoftness * 0.26;
      float c0Lum = dot(c0, LUMA);
      float nightMode = smoothstep(0.30, 0.14, horizonLum);

      vec3 accum = c0 * 1.20;
      float wSum = 1.20;
      vec3 peakGlow = c0;
      float peakLum = c0Lum;

      vec2 uvMin = uTexelSize * 0.5;
      vec2 uvMax = vec2(1.0) - uvMin;

      for (int k = 0; k < 4; k++) {
        vec2 off = k == 0 ? axA : k == 1 ? -axA : k == 2 ? axB : -axB;
        vec2 suv = clamp(uvC + off, uvMin, uvMax);
        vec4 s = texture2D(tSemantic, suv);
        if (s.a >= 0.3) continue;

        vec3 col = texture2D(tDiffuse, suv).rgb;
        float w = 0.0;
        if (isClass(s.a, 0.2)) {
          float depthW = mix(cityMatch(semC, s), 1.0, farMassCurve(distM) * uPigmentGrouping * 0.75);
          w = (0.45 + 0.55 * depthW) * groupStrength;
        } else if (s.a < 0.05) {
          w = skyAirW;
        }
        if (w > 0.001) {
          accum += col * w;
          wSum += w;
          float l = dot(col, LUMA);
          if (l > peakLum && isClass(s.a, 0.2)) {
            peakLum = l;
            peakGlow = col;
          }
        }
      }

      vec3 pooled = accum / wSum;
      // Preserve bright night lights & sunlit specular accents as thick luminous pigment dabs.
      float glowTrig = smoothstep(0.42, 0.76, peakLum) * mix(0.24, 0.92, nightMode);
      return mix(pooled, peakGlow, glowTrig);
    }

    // A contour pull averages pigment along a feature, never across its width.
    vec3 cityPull(vec4 surface, vec2 axis, float radius) {
      vec3 pigment = texture2D(tDiffuse, vUv).rgb;
      float weight = 1.0;
      for (int i = -2; i <= 2; i++) {
        if (i == 0) continue;
        vec2 uv = clamp(vUv + axis * uTexelSize * (float(i) * radius),
                        uTexelSize * 0.5, vec2(1.0) - uTexelSize * 0.5);
        float w = cityMatch(surface, texture2D(tSemantic, uv)) * (abs(float(i)) < 1.5 ? 0.78 : 0.38);
        pigment += texture2D(tDiffuse, uv).rgb * w;
        weight += w;
      }
      return pigment / weight;
    }

    void main() {
      vec4 sem0 = texture2D(tSemantic, vUv);
      if (uDebug > 0) {
        gl_FragColor = vec4(debugView(sem0), 1.0);
        return;
      }

      // Cross-fade raw CG -> painted canvas only over 0.00..0.25 so default 0.71 is 100% painted
      // (zero raw-CG double-exposure), while uStrength scales stroke boldness & Monet color richness.
      float canvasBlend = smoothstep(0.0, 0.25, uStrength);
      float styleAmt = clamp((uStrength - 0.25) / 0.75, 0.0, 1.0);
      float colorRichness = mix(0.45, 1.12, styleAmt);
      float strengthBrush = mix(0.76, 1.08, styleAmt);

      float resScale = uResolution.y / 720.0;
      float brushScale = mix(0.60, 1.50, uBrush) * strengthBrush * resScale;
      float cellSky = 40.0 * brushScale;
      float cell1 = 20.0 * brushScale;
      float cell2 = cell1 / 2.75;

      // Gentle camera-anchored canvas coordinates so strokes feel painted onto the world.
      // In split-FPS mode, exterior pixels lock to uExteriorLook so held exterior frames never boil.
      vec2 lookPx = (sem0.a < 0.35 ? uExteriorLook : uLook) * uResolution.y * 0.72;
      vec2 pWorld = vUv * uResolution - lookPx;
      vec2 uvMin = uTexelSize * 0.5;
      vec2 uvMax = vec2(1.0) - uvMin;
      bool isCabin0 = isClass(sem0.a, 0.4);
      bool city0 = isClass(sem0.a, 0.2);
      bool water0 = isClass(sem0.a, 0.1);
      float dist0M = sem0.b * 90.0;
      float startM = absStartM();
      float farM = absFarM();
      float spanM = farM - startM;
      float horizonLum = dot(uHorizonTint, LUMA);
      float nightMode = smoothstep(0.30, 0.14, horizonLum);
      float absDrive = clamp(uDistanceAbstraction * 0.68 + uPigmentGrouping * 0.32, 0.0, 1.0);
      float cityAbstract = city0 ? midAbstractCurve(dist0M) * uDistanceAbstraction : 0.0;
      float cityFarMass = city0 ? farMassCurve(dist0M) * absDrive : 0.0;
      float cityHorizonWash = city0 ? horizonWashCurve(dist0M) : 0.0;
      float cityGuard = city0 ? effectiveSilhouette(dist0M) : 0.0;
      float cityEdge = 0.0;
      float cityRidge = 0.0;

      // ==================== SHARED LOCAL CONTOUR / ISOPHOTE & THIN-FEATURE PROBE ====================
      // Powers semantic stroke flow, Layer 2 gating, depth-bleed guards, and thin-geometry detection.
      float maxClass = sem0.a;
      float edgeStrength = 0.0;
      vec2 isoTensor = vec2(1.0, 0.0);
      float isoConf = 0.0;
      float ridgeX = 0.0;
      float ridgeY = 0.0;
      float cylCurv = 0.0;

      if (sem0.a >= 0.05) {
        vec2 probe = uTexelSize * clamp(cell2 * 0.52, 3.0, 6.0);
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

        float depNorm = max(sem0.b + 0.006, 0.010);
        vec2 depthG = vec2(sR.b - sL.b, sU.b - sD.b) / depNorm;
        float depMag = length(depthG);

        // Foreground depth-ridge prominence: catches thin vertical poles/posts (ridgeX) and horizontal rails (ridgeY)
        // where symmetric depthG cancels to zero at the center of the thin feature.
        ridgeX = max(0.0, (min(sL.b, sR.b) - sem0.b) / depNorm);
        ridgeY = max(0.0, (min(sD.b, sU.b) - sem0.b) / depNorm);

        if (city0) {
          vec4 outside = vec4(1.0) - vec4(cityMatch(sem0, sL), cityMatch(sem0, sR),
                                          cityMatch(sem0, sD), cityMatch(sem0, sU));
          vec2 narrow = vec2(min(outside.x, outside.y), min(outside.z, outside.w));
          cityEdge = max(max(outside.x, outside.y), max(outside.z, outside.w));
          cityRidge = max(narrow.x, narrow.y);
          ridgeX = max(ridgeX, narrow.x * cityGuard);
          ridgeY = max(ridgeY, narrow.y * cityGuard);
        }

        // Same-surface normal curvature: catches cylindrical poles, rails, flanges, fare box, card reader & 90° corners,
        // while staying ~0 on flat walls, floor, and gentle ceiling coves.
        float sameTol = sem0.b * 0.08 + 0.0014;
        float sameL = step(abs(sL.b - sem0.b), sameTol);
        float sameR = step(abs(sR.b - sem0.b), sameTol);
        float sameD = step(abs(sD.b - sem0.b), sameTol);
        float sameU = step(abs(sU.b - sem0.b), sameTol);
        float nCurvX = max(sameL * length(sL.rg - sem0.rg), sameR * length(sR.rg - sem0.rg));
        float nCurvY = max(sameD * length(sD.rg - sem0.rg), sameU * length(sU.rg - sem0.rg));
        cylCurv = max(nCurvX, nCurvY);

        edgeStrength = max(lumMag * 1.65, depMag * 0.42);

        // Nematic contour tangent: perpendicular to luminance & depth gradients, plus ridge axis on thin features.
        vec2 lumTan = lumMag > 1e-3 ? vec2(-lumG.y, lumG.x) / lumMag : vec2(1.0, 0.0);
        vec2 depTan = depMag > 1e-3 ? vec2(-depthG.y, depthG.x) / depMag : lumTan;
        float lumW = smoothstep(0.025, 0.22, lumMag);
        float depW = smoothstep(0.08, 0.55, depMag);
        float ridgeW = smoothstep(0.05, 0.22, abs(ridgeX - ridgeY));
        vec2 ridgeAxis = ridgeX >= ridgeY ? vec2(0.0, 1.0) : vec2(1.0, 0.0);
        vec2 isoSum = nematic(lumTan) * lumW + nematic(depTan) * (depW * 1.35) + nematic(ridgeAxis) * (ridgeW * 1.35);
        float isoLen = length(isoSum);
        if (isoLen > 1e-3) {
          isoTensor = isoSum / isoLen;
          isoConf = clamp(isoLen, 0.0, 1.0);
        }
      }

      float ridgeTrigger = isCabin0
        ? smoothstep(0.055, 0.20, max(ridgeX, ridgeY))
        : smoothstep(0.12, 0.30, max(ridgeX, ridgeY)) * step(0.35, sem0.a) * step(sem0.a, 0.72);
      float curvTrigger = isCabin0 ? smoothstep(0.15, 0.36, cylCurv) : 0.0;
      float geomThin = max(ridgeTrigger, curvTrigger);

      // ==================== LAYER 1: COARSE FOREGROUND/SCENE STROKES (3x3 Voronoi) ====================
      vec2 g1 = pWorld / cell1;
      vec2 base1 = floor(g1);

      float prio1 = -1e5, prio2 = -1e5;
      vec2 uv1 = vUv, uv2 = vUv;
      float a1 = 0.0, a2 = 0.0;
      float h1 = 0.0, h2 = 0.0;
      float b1 = 0.0, b2 = 0.0;
      float c1 = sem0.a, c2 = sem0.a;
      float d1 = sem0.b, d2 = sem0.b;
      vec3 r1 = vec3(0.5), r2 = vec3(0.5);

      float nearScore = 1e5;
      vec2 nearUv = vUv;
      float nearClass = sem0.a;
      float nearDepth = sem0.b;
      vec3 nearRnd = vec3(0.5);
      vec4 sem1 = sem0, sem2 = sem0;
      bool sawCityInL1 = city0;

      for (int i = 0; i < 9; i++) {
        // Visit center cell (0,0) and cardinal neighbors first so opaque hits prune lower-priority cells early.
        vec2 off = i == 0 ? vec2(0.0, 0.0)
          : i == 1 ? vec2(-1.0, 0.0)
          : i == 2 ? vec2(1.0, 0.0)
          : i == 3 ? vec2(0.0, -1.0)
          : i == 4 ? vec2(0.0, 1.0)
          : i == 5 ? vec2(-1.0, -1.0)
          : i == 6 ? vec2(1.0, -1.0)
          : i == 7 ? vec2(-1.0, 1.0)
          : vec2(1.0, 1.0);
        vec2 cell = base1 + off;
        vec3 rnd = hash3(cell);
        vec2 centerG = cell + 0.5 + (rnd.xy - 0.5) * 0.62;
        vec2 delta = g1 - centerG;
        float d2 = dot(delta, delta);
        // Skip out-of-reach corner cells before touching tSemantic (max stroke reach r^2 = 2.04).
        if (d2 > 2.04) continue;

        vec2 uvC = clamp((centerG * cell1 + lookPx) * uTexelSize, uvMin, uvMax);
        vec4 sem = texture2D(tSemantic, uvC);
        if (isClass(sem.a, 0.2)) sawCityInL1 = true;

        float cityCover = cityCoverage(sem0, sem, d2);
        if (cityCover < 0.14) continue;

        // Sky is painted on its own huge sweeping canvas behind foreground strokes.
        if (sem.a < 0.05) {
          float skyDist2 = d2 + 0.35 + (sem0.a >= 0.05 ? 6.0 : 0.0);
          if (skyDist2 < nearScore) {
            nearScore = skyDist2; nearUv = uvC; nearClass = sem.a; nearDepth = sem.b; nearRnd = rnd;
          }
          continue;
        }

        // Depth-bleed & architectural-corner consistency against the center pixel's surface (sqrt-free).
        // Interior (0..5m) stays strictly guarded; distant exterior city relaxes depth slack to consolidate masses.
        vec2 dN = sem.rg - sem0.rg;
        float dn2 = dot(dN, dN);
        bool samePlane = isClass(sem.a, sem0.a) && dn2 < 0.06 && geomThin < 0.25;
        float bgMaxDepth = samePlane ? (sem0.b * 1.11 + 0.0018) : (sem0.b * 1.045 + 0.0009);
        if (city0 && isClass(sem.a, 0.2)) {
          float extGroupSlack = smoothstep(startM, farM, dist0M) * 0.24 * uPigmentGrouping * (0.4 + 0.6 * uDistanceAbstraction);
          bgMaxDepth = max(bgMaxDepth, sem0.b + extGroupSlack);
        }
        bool isBgOverFg = sem0.a >= 0.05 && (sem.b > bgMaxDepth);

        // Foreground- & same-surface-biased nearest Voronoi fallback (never lets far background beat close surface).
        float dist2 = d2 + sem.b * 0.35 + (isBgOverFg ? 6.0 : 0.0);
        if (isCabin0 && isClass(sem.a, 0.4) && dn2 > 0.16) dist2 += 2.5;
        if (dist2 < nearScore) {
          nearScore = dist2;
          nearUv = uvC;
          nearClass = sem.a;
          nearDepth = sem.b;
          nearRnd = rnd;
        }

        // Background walls/floor may NEVER stamp large blotches over closer poles, fixtures, or commuters.
        if (isBgOverFg) continue;

        // Exact priority pre-check: skip evalStroke whenever this cell cannot enter the visible top-2 strokes.
        float pr = depthPriority(sem.b, rnd.z);
        if (isClass(sem.a, 0.2) && city0) {
          // Let neighboring distant objects interleave brushstrokes organically rather than hard-stacking.
          float interleave = smoothstep(startM + spanM * 0.10, farM, dist0M) * uPigmentGrouping * 0.55;
          pr = mix(pr, -log2(sem0.b + 0.004) * 5.0 + rnd.z * 1.35, interleave);
        }
        if (pr <= prio2 || (a1 >= 0.99 && pr <= prio1)) continue;

        // Early-reject cabin cliff/corner overhang cells before expensive evalStroke trig/flow work.
        float cliffScale = 1.0;
        if (isClass(sem.a, 0.4)) {
          if (sem.b < sem0.b * 0.93 - 0.0010) {
            if (d2 >= 0.068) continue;
            cliffScale = 1.0 - smoothstep(0.012, 0.068, d2);
          } else if (isCabin0 && dn2 > 0.16) {
            if (d2 >= 0.095) continue;
            cliffScale = 1.0 - smoothstep(0.018, 0.095, d2);
          }
        }

        vec3 sh = evalStroke(delta, uvC, cell, sem.a, sem.rg, sem.b * 90.0, rnd, isoTensor, isoConf, false, 0.0, styleAmt);
        sh.x *= cliffScale * cityCover;
        sh.y *= cityCover;
        if (sh.x > 0.015) {
          if (pr > prio1) {
            if (a1 > 0.015) {
              prio2 = prio1; uv2 = uv1; a2 = a1; h2 = h1; b2 = b1; c2 = c1; d2 = d1; r2 = r1; sem2 = sem1;
            }
            prio1 = pr; uv1 = uvC; a1 = sh.x; h1 = sh.y; b1 = sh.z; c1 = sem.a; d1 = sem.b; r1 = rnd; sem1 = sem;
          } else if (pr > prio2) {
            prio2 = pr; uv2 = uvC; a2 = sh.x; h2 = sh.y; b2 = sh.z; c2 = sem.a; d2 = sem.b; r2 = rnd; sem2 = sem;
          }
        }
      }

      // ==================== SWEEPING MONET SKY CANVAS (only when sky peeks through) ====================
      float fgCover = a1 + a2 * (1.0 - a1);
      bool needBg = fgCover < 0.99;
      // Never punch accidental sky gaps through solid near/mid exterior trunks & structures when a
      // Voronoi cell center misses a narrow vertical feature; ground them in consolidated exterior underpaint.
      bool cityUnderpaint = city0 && dist0M < farM * 0.82;
      bool needSkyBg = needBg && !cityUnderpaint && (sem0.a < 0.05 || nearClass < 0.05);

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
            vec2 sampleUv = sem.a < 0.05 ? uvC : (sem0.a < 0.05 ? vUv : nearUv);
            if (sd2 < sNearD2) {
              sNearD2 = sd2;
              sNearUv = sampleUv;
            }
            float pr = rnd.z;
            if (pr <= sPrio2 || (sA1 >= 0.99 && pr <= sPrio1)) continue;
            vec3 sh = evalStroke(delta, uvC, cell, 0.0, vec2(0.5), 90.0, rnd, vec2(1.0, 0.0), 0.0, false, 0.0, styleAmt);
            if (sh.x > 0.015) {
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
          vec3 c2Rgb = monetColor(raw2, 0.0, sR2, false, colorRichness);
          float h2Sky = sH2 * mix(0.30, 1.42, cloud2 * 0.72 + dayMask * 0.28);
          skyC = mix(skyC, c2Rgb, sA2);
          skyH = mix(skyH, h2Sky, sA2);
        }
        if (sA1 > 0.015) {
          vec3 raw1 = texture2D(tDiffuse, sUv1).rgb;
          float cWave1 = vnoise(sPos1 / (cellSky * 3.6) * vec2(0.7, 1.35));
          float cloud1 = smoothstep(0.38, 0.78, cWave1) * dayMask;
          raw1 = mix(raw1, mix(raw1 * vec3(0.92, 0.98, 1.10), vec3(1.0, 0.96, 0.90), cloud1), 0.46 * dayMask);
          vec3 c1Rgb = monetColor(raw1, 0.0, sR1, false, colorRichness);
          float h1Sky = sH1 * mix(0.34, 1.52, cloud1 * 0.75 + dayMask * 0.25);
          skyC = mix(skyC, c1Rgb, sA1);
          skyH = mix(skyH, h1Sky + 0.18 * cloud1 * sA1, sA1);
        }
        bgCol = skyC;
        bgH = skyH;
      } else if (needBg) {
        // Solid Voronoi underpaint base so semi-transparent stroke borders never blend with black
        // and narrow exterior trunks never get cut by accidental sky-cell gaps.
        if (cityUnderpaint && nearClass < 0.05) {
          vec3 extUnder = sampleExteriorPigment(vUv, sem0, nearRnd, horizonLum, resScale);
          bgCol = monetColor(extUnder, 0.2, nearRnd, false, colorRichness * mix(0.84, 1.12, uExteriorBrush));
          bgH = 0.34;
        } else {
          bgCol = monetColor(texture2D(tDiffuse, nearUv).rgb, nearClass, nearRnd, false, colorRichness);
          bgH = 0.28;
        }
      }

      // Composite foreground Layer 1 (top 2 depth-sorted strokes) over valid underpaint/sky canvas.
      vec3 colL1 = bgCol;
      float heightL1 = bgH;
      float depthL1 = needSkyBg ? 1.0 : nearDepth;

      if (a2 > 0.015 && a1 < 0.99) {
        vec3 base2 = isClass(c2, 0.2) ? sampleExteriorPigment(uv2, sem2, r2, horizonLum, resScale) : texture2D(tDiffuse, uv2).rgb;
        float rich2 = isClass(c2, 0.2) ? colorRichness * mix(0.82, 1.16, uExteriorBrush) : colorRichness;
        vec3 col2 = monetColor(base2, c2, r2, false, rich2);
        col2 = applyBristleTexture(col2, c2, b2, isClass(c2, 0.2) ? mix(styleAmt * 0.7, 1.0, uExteriorBrush) : styleAmt);
        colL1 = mix(colL1, col2, a2);
        heightL1 = mix(heightL1, h2 + 0.06 * a2, a2);
        depthL1 = mix(depthL1, d2, step(0.35, a2));
      }
      if (a1 > 0.015) {
        vec3 base1 = isClass(c1, 0.2) ? sampleExteriorPigment(uv1, sem1, r1, horizonLum, resScale) : texture2D(tDiffuse, uv1).rgb;
        float rich1 = isClass(c1, 0.2) ? colorRichness * mix(0.82, 1.16, uExteriorBrush) : colorRichness;
        vec3 col1 = monetColor(base1, c1, r1, false, rich1);
        col1 = applyBristleTexture(col1, c1, b1, isClass(c1, 0.2) ? mix(styleAmt * 0.7, 1.0, uExteriorBrush) : styleAmt);
        colL1 = mix(colL1, col1, a1);
        heightL1 = mix(heightL1, h1 + 0.12 * a1, a1);
        depthL1 = a1 > 0.30 ? d1 : depthL1;
      }

      // ==================== LAYER 1B: MONET DISTANT PIGMENT-MASS CONSOLIDATION (15..90m+ exterior only) ====================
      // Never touches cabin/passengers (sem0.a >= 0.35) or open sky far from exterior structures.
      // Consolidates neighboring distant trees, palm crowns, pedestrians, stalls & buildings into
      // broad, overlapping, temporally stable Impressionist oil-paint pigment masses.
      if (sem0.a < 0.35 && absDrive > 0.01 && sawCityInL1) {
        float cellMass = cell1 * mix(1.32, 2.08, absDrive);
        vec2 massShift = vec2(41.7, 13.9) * brushScale;
        vec2 gM = (pWorld + massShift) / cellMass;
        vec2 baseM = floor(gM);

        float mPrio1 = -1e5, mPrio2 = -1e5;
        vec2 mUv1 = vUv, mUv2 = vUv;
        float mA1 = 0.0, mA2 = 0.0;
        float mH1 = 0.0, mH2 = 0.0;
        float mB1 = 0.0, mB2 = 0.0;
        float mW1 = 0.0, mW2 = 0.0;
        vec3 mR1 = vec3(0.5), mR2 = vec3(0.5);
        vec4 mSem1 = sem0, mSem2 = sem0;

        for (int i = 0; i < 9; i++) {
          vec2 off = i == 0 ? vec2(0.0, 0.0)
            : i == 1 ? vec2(-1.0, 0.0)
            : i == 2 ? vec2(1.0, 0.0)
            : i == 3 ? vec2(0.0, -1.0)
            : i == 4 ? vec2(0.0, 1.0)
            : i == 5 ? vec2(-1.0, -1.0)
            : i == 6 ? vec2(1.0, -1.0)
            : i == 7 ? vec2(-1.0, 1.0)
            : vec2(1.0, 1.0);
          vec2 cell = baseM + off;
          vec3 rnd = hash3(cell + vec2(113.7, 29.3));
          vec2 centerG = cell + 0.5 + (rnd.xy - 0.5) * 0.58;
          vec2 delta = gM - centerG;
          float md2 = dot(delta, delta);
          if (md2 > 2.04) continue;

          vec2 uvC = clamp((centerG * cellMass - massShift + lookPx) * uTexelSize, uvMin, uvMax);
          vec4 sem = texture2D(tSemantic, uvC);
          // Interior classes are strictly off-limits to exterior pigment masses.
          if (sem.a >= 0.35) continue;

          float bridgeCover = 1.0;
          vec2 sampleUv = uvC;

          // Canopy / cluster gap bridging: when a coarse Monet cell lands on a narrow sky gap
          // between distant palm fronds or neighboring trees (> 18m), smoothly capture the surrounding
          // exterior mass via 4 symmetric probes so spiky 3D gaps consolidate organically without popping.
          if (sem.a < 0.05) {
            if (uPigmentGrouping <= 0.04) continue;
            float pRad = cellMass * mix(0.24, 0.42, uPigmentGrouping) * uTexelSize.x;
            float pRadY = cellMass * mix(0.24, 0.42, uPigmentGrouping) * uTexelSize.y;
            float pAng = rnd.x * 1.5707963;
            vec2 pAx = vec2(cos(pAng) * pRad, sin(pAng) * pRadY);
            vec2 pAy = vec2(-sin(pAng) * pRad, cos(pAng) * pRadY);
            float hits = 0.0;
            float bestD = 2.0;
            vec4 bestSem = sem;
            vec2 bestUv = uvC;
            float bridgeStart = startM + spanM * 0.08;
            float bridgeEnd = startM + spanM * 0.66;
            for (int p = 0; p < 4; p++) {
              vec2 pOff = p == 0 ? pAx : p == 1 ? -pAx : p == 2 ? pAy : -pAy;
              vec2 pUv = clamp(uvC + pOff, uvMin, uvMax);
              vec4 ps = texture2D(tSemantic, pUv);
              if (isClass(ps.a, 0.2) && ps.b * 90.0 > bridgeStart) {
                hits += 1.0;
                if (ps.b < bestD) {
                  bestD = ps.b;
                  bestSem = ps;
                  bestUv = pUv;
                }
              }
            }
            if (hits < 0.5) continue;
            sem = bestSem;
            sampleUv = bestUv;
            // Smoothly ramp coverage from 1 hit (soft feathery crown tuft) to 2+ hits (full canopy bridge).
            float farBridge = smoothstep(bridgeStart, bridgeEnd, sem.b * 90.0);
            bridgeCover = smoothstep(0.0, 2.2, hits) * farBridge * uPigmentGrouping;
          }

          if (!isClass(sem.a, 0.2)) continue;
          float mDistM = sem.b * 90.0;
          // Near exterior (below startM) stays purely Layer 1 Van Gogh directional brushwork.
          float mOnset = midAbstractCurve(mDistM) * absDrive;
          if (mOnset <= 0.02) continue;

          // Never let a far pigment mass paint over a closer foreground object or closer ocean water.
          if (water0 && sem.b > sem0.b + 0.02) continue;
          if (city0) {
            float mSlack = 0.025 + smoothstep(startM, farM, dist0M) * 0.26 * uPigmentGrouping;
            if (sem.b > sem0.b + mSlack) continue;
          }

          // When extending onto sky pixels beside distant silhouettes, modulate by relaxed silhouette & edge softness.
          float edgeReach = 1.0;
          if (sem0.a < 0.05) {
            float effSil = effectiveSilhouette(mDistM);
            float relax = (1.0 - effSil * 0.88) * (0.30 + 0.70 * max(uEdgeSoftness, uPigmentGrouping));
            edgeReach = relax * smoothstep(1.55, 0.16, md2);
            if (edgeReach <= 0.04) continue;
          }

          float pr = -log2(sem.b + 0.015) * 2.4 + rnd.z * 1.45;
          if (pr <= mPrio2 || (mA1 >= 0.98 && pr <= mPrio1)) continue;

          vec3 sh = evalStroke(delta, sampleUv, cell, 0.2, sem.rg, mDistM, rnd, isoTensor, isoConf, false, 1.0, styleAmt);
          float mAlpha = sh.x * bridgeCover * edgeReach;
          if (mAlpha > 0.02) {
            float mWeight = clamp(mOnset * mix(0.68, 1.0, farMassCurve(mDistM)), 0.0, 0.96);
            if (pr > mPrio1) {
              if (mA1 > 0.02) {
                mPrio2 = mPrio1; mUv2 = mUv1; mA2 = mA1; mH2 = mH1; mB2 = mB1; mW2 = mW1; mR2 = mR1; mSem2 = mSem1;
              }
              mPrio1 = pr; mUv1 = sampleUv; mA1 = mAlpha; mH1 = sh.y; mB1 = sh.z; mW1 = mWeight; mR1 = rnd; mSem1 = sem;
            } else if (pr > mPrio2) {
              mPrio2 = pr; mUv2 = sampleUv; mA2 = mAlpha; mH2 = sh.y; mB2 = sh.z; mW2 = mWeight; mR2 = rnd; mSem2 = sem;
            }
          }
        }

        if (mA2 > 0.02 && mA1 < 0.98) {
          vec3 p2 = sampleExteriorPigment(mUv2, mSem2, mR2, horizonLum, resScale);
          vec3 mc2 = monetColor(p2, 0.2, mR2, false, colorRichness * mix(0.84, 1.18, uExteriorBrush));
          mc2 = applyBristleTexture(mc2, 0.2, mB2, mix(styleAmt * 0.72, 1.0, uExteriorBrush));
          float blend2 = mA2 * mW2;
          colL1 = mix(colL1, mc2, blend2);
          heightL1 = mix(heightL1, mH2 + 0.08 * mA2, blend2);
          if (blend2 > 0.35) depthL1 = min(depthL1, mSem2.b);
        }
        if (mA1 > 0.02) {
          vec3 p1 = sampleExteriorPigment(mUv1, mSem1, mR1, horizonLum, resScale);
          vec3 mc1 = monetColor(p1, 0.2, mR1, false, colorRichness * mix(0.84, 1.18, uExteriorBrush));
          mc1 = applyBristleTexture(mc1, 0.2, mB1, mix(styleAmt * 0.72, 1.0, uExteriorBrush));
          float blend1 = mA1 * mW1;
          colL1 = mix(colL1, mc1, blend1);
          heightL1 = mix(heightL1, mH1 + 0.14 * mA1, blend1);
          if (blend1 > 0.35) depthL1 = min(depthL1, mSem1.b);
        }
      }

      // ==================== LAYER 2: FINE DETAIL LAYER (3x3 Voronoi) ====================
      vec3 finalCol = colL1;
      float finalH = heightL1;
      float finalDepth = depthL1;

      if (geomThin < 0.88 && (maxClass > 0.52 || edgeStrength > 0.135)) {
        vec2 g2 = (pWorld + vec2(17.3, 29.1) * brushScale) / cell2;
        vec2 base2 = floor(g2);

        float fPrio1 = -1e5, fPrio2 = -1e5;
        vec2 fUv1 = vUv, fUv2 = vUv;
        float fA1 = 0.0, fA2 = 0.0;
        float fH1 = 0.0, fH2 = 0.0;
        float fB1 = 0.0, fB2 = 0.0;
        float fC1 = sem0.a, fC2 = sem0.a;
        float fD1 = sem0.b, fD2 = sem0.b;
        vec3 fR1 = vec3(0.5), fR2 = vec3(0.5);

        // Foreground guard: Layer 2 respects BOTH Layer 1's winning depth AND the pixel's own foreground depth.
        float refDepth = sem0.a >= 0.05 ? min(depthL1, sem0.b) : depthL1;
        float maxAllowedDepth = refDepth * 1.09 + 0.0015;

        for (int i = 0; i < 9; i++) {
          vec2 off = i == 0 ? vec2(0.0, 0.0)
            : i == 1 ? vec2(-1.0, 0.0)
            : i == 2 ? vec2(1.0, 0.0)
            : i == 3 ? vec2(0.0, -1.0)
            : i == 4 ? vec2(0.0, 1.0)
            : i == 5 ? vec2(-1.0, -1.0)
            : i == 6 ? vec2(1.0, -1.0)
            : i == 7 ? vec2(-1.0, 1.0)
            : vec2(1.0, 1.0);
          vec2 cell = base2 + off;
          vec3 rnd = hash3(cell + vec2(73.1, 41.7));
          vec2 centerG = cell + 0.5 + (rnd.xy - 0.5) * 0.46;
          vec2 delta = g2 - centerG;
          float fd2 = dot(delta, delta);
          if (fd2 > 1.85) continue;

          vec2 uvC = clamp((centerG * cell2 - vec2(17.3, 29.1) * brushScale + lookPx) * uTexelSize, uvMin, uvMax);
          vec4 sem = texture2D(tSemantic, uvC);

          // Never clutter sky clouds with tiny detail dabs, and never paint far background over closer geometry.
          if (sem.a < 0.05 || sem.b > maxAllowedDepth) continue;

          float pr = depthPriority(sem.b, rnd.z);
          if (pr <= fPrio2 || (fA1 >= 0.98 && pr <= fPrio1)) continue;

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
            // Cabin fixtures & frames on edges; keep broad flat walls/ceiling calm & architectural.
            need = smoothstep(0.11, 0.28, edgeStrength) * 0.88;
          } else if (isClass(sem.a, 0.1)) {
            // Water: crisp fine Monet wave-crest highlights, whitecaps & specular glitter dashes.
            need = smoothstep(0.04, 0.18, edgeStrength) * 0.88;
          } else {
            // Exterior city fine detail: crisp near-street edges only; drops away past startM
            // so tiny fine strokes never break up broad Monet pigment masses.
            float nearDetail = 1.0 - smoothstep(max(4.0, startM * 0.72), startM + spanM * 0.24, sem.b * 90.0) * (0.45 + 0.55 * uDistanceAbstraction);
            need = smoothstep(0.16, 0.36, edgeStrength) * 0.68 * nearDetail;
          }
          need *= cityCoverage(sem0, sem, fd2);
          if (need <= 0.04) continue;

          float fineCliff = 1.0;
          if (isClass(sem.a, 0.4) && sem.b < sem0.b * 0.93 - 0.0010) {
            if (fd2 >= 0.38) continue;
            fineCliff = 1.0 - smoothstep(0.08, 0.38, fd2);
          }

          vec3 sh = evalStroke(delta, uvC, cell, sem.a, sem.rg, sem.b * 90.0, rnd, isoTensor, isoConf, true, 0.0, styleAmt);
          float alpha = sh.x * need * fineCliff;
          if (alpha > 0.02) {
            if (pr > fPrio1) {
              if (fA1 > 0.02) {
                fPrio2 = fPrio1; fUv2 = fUv1; fA2 = fA1; fH2 = fH1; fB2 = fB1; fC2 = fC1; fD2 = fD1; fR2 = fR1;
              }
              fPrio1 = pr; fUv1 = uvC; fA1 = alpha; fH1 = sh.y * need; fB1 = sh.z; fC1 = sem.a; fD1 = sem.b; fR1 = rnd;
            } else if (pr > fPrio2) {
              fPrio2 = pr; fUv2 = uvC; fA2 = alpha; fH2 = sh.y * need; fB2 = sh.z; fC2 = sem.a; fD2 = sem.b; fR2 = rnd;
            }
          }
        }

        if (fA2 > 0.02 && fA1 < 0.98) {
          vec3 fineCol2 = monetColor(texture2D(tDiffuse, fUv2).rgb, fC2, fR2, true, colorRichness);
          fineCol2 = applyBristleTexture(fineCol2, fC2, fB2, styleAmt);
          finalCol = mix(finalCol, fineCol2, fA2);
          finalH = mix(finalH, fH2 + 0.06 * fA2, fA2);
          if (fA2 > 0.35) finalDepth = min(finalDepth, fD2);
        }
        if (fA1 > 0.02) {
          vec3 fineCol1 = monetColor(texture2D(tDiffuse, fUv1).rgb, fC1, fR1, true, colorRichness);
          fineCol1 = applyBristleTexture(fineCol1, fC1, fB1, styleAmt);
          finalCol = mix(finalCol, fineCol1, fA1);
          finalH = mix(finalH, fH1 + 0.10 * fA1, fA1);
          if (fA1 > 0.35) finalDepth = min(finalDepth, fD1);
        }
      }

      // ==================== LAYER 3: THIN-FEATURE CONTOUR-ALIGNED OIL BRUSHSTROKE PASS ====================
      // Rescues thin foreground geometry undersampled by Voronoi cells (stanchion poles, fare-box post,
      // tap-card reader, grab rails, flanges, bulkhead corners) using segmented contour-aligned brushwork.
      // Distant exterior poles/trunks (> 24m) are excluded so they dissolve into Monet masses & selective accents.
      if (sem0.a >= 0.15) {
        // Only trigger missedFg on genuine foreground-vs-background depth misses (>11%),
        // never on smooth oblique receding floors/walls where same-plane Layer 1 cells vary by 3-8%.
        float missedFg = smoothstep(0.11, 0.24, (finalDepth - sem0.b) / max(sem0.b + 0.006, 0.012));
        // Also rescue foreground pixels where all valid Layer 1 strokes were rejected (e.g. ultra-thin poles).
        float uncovFg = smoothstep(0.32, 0.05, fgCover) * step(0.15, geomThin + missedFg);
        float thinMask = clamp(max(max(missedFg, geomThin), uncovFg), 0.0, 1.0);
        if (city0) {
          float nearRescue = (1.0 - smoothstep(max(4.0, startM * 0.78), startM + spanM * 0.24, dist0M) * (0.45 + 0.55 * uDistanceAbstraction)) * clamp(uSilhouette * 1.4, 0.0, 1.0);
          thinMask *= nearRescue;
        }

        if (thinMask > 0.04) {
          // Exact 3D contour tangent along the pole/rail/corner axis.
          vec2 n0xy = sem0.rg * 2.0 - 1.0;
          float n0Len = length(n0xy);
          vec2 surfTan0 = n0Len > 0.08 ? vec2(-n0xy.y, n0xy.x) / n0Len : vec2(0.0, 1.0);
          vec2 ridgeDir = ridgeX >= ridgeY ? vec2(0.0, 1.0) : vec2(1.0, 0.0);
          float ridgeDirW = smoothstep(0.04, 0.18, abs(ridgeX - ridgeY));

          vec2 thinTensor = nematic(surfTan0) * smoothstep(0.08, 0.34, n0Len)
            + isoTensor * (isoConf * 0.95)
            + nematic(ridgeDir) * (ridgeDirW * 1.45);
          float thinAng = length(thinTensor) > 1e-3 ? nematicAngle(thinTensor) : 1.5707963;
          vec2 tDir = vec2(cos(thinAng), sin(thinAng));
          vec2 nDir = vec2(-tDir.y, tDir.x);

          // Project into brush-aligned coordinates for hand-pulled segmented liner/flat strokes along the feature.
          float segLen = max(13.0 * resScale, cell2 * 1.85);
          float segWid = max(2.6 * resScale, cell2 * 0.34);
          float along = dot(pWorld, tDir);
          float across = dot(pWorld, nDir);

          float bandIdx = floor(across / segWid + 0.5);
          float wobble = (vnoise(vec2(along / (segLen * 0.72), bandIdx * 1.73)) - 0.5) * 1.35 * resScale;
          float acrossW = across + wobble;

          float segPos = along / segLen + (hash3(vec2(bandIdx * 3.17, floor(thinAng * 4.0))).x - 0.5) * 0.65;
          float segIdx = floor(segPos);
          float segFrac = fract(segPos);
          float angleBucket = floor(thinAng * 3.0 + 0.5);
          vec3 rndCur = hash3(vec2(segIdx * 1.13 + bandIdx * 7.31, bandIdx * 3.77 + angleBucket * 11.1));
          vec3 rndNxt = hash3(vec2((segIdx + 1.0) * 1.13 + bandIdx * 7.31, bandIdx * 3.77 + angleBucket * 11.1));

          // Depth-guarded multi-tap brush sampling anchored toward the stroke segment center so each
          // ~18px brush pull along a pole/rail carries a unified painterly gouache load (not smooth CG).
          // Reuses a single tapUv/tapSem register pair and branchless weights for peak Metal SIMD occupancy.
          float tapTol = sem0.b * 0.065 + 0.0012;
          vec3 accumCol = texture2D(tDiffuse, vUv).rgb * 0.18;
          float accumW = 0.18;

          float centerShift = (0.5 - segFrac) * segLen * 0.62;
          vec2 tapUv;
          vec4 tapSem;
          float tapW;

          tapUv = clamp(vUv + tDir * centerShift * uTexelSize, uvMin, uvMax);
          tapSem = texture2D(tSemantic, tapUv);
          tapW = step(abs(tapSem.b - sem0.b), tapTol) * step(abs(tapSem.a - sem0.a), 0.15) * 0.64;
          accumCol += texture2D(tDiffuse, tapUv).rgb * tapW;
          accumW += tapW;

          tapUv = clamp(vUv - nDir * (1.80 * resScale) * uTexelSize, uvMin, uvMax);
          tapSem = texture2D(tSemantic, tapUv);
          tapW = step(abs(tapSem.b - sem0.b), tapTol) * step(abs(tapSem.a - sem0.a), 0.15) * 0.40;
          accumCol += texture2D(tDiffuse, tapUv).rgb * tapW;
          accumW += tapW;

          tapUv = clamp(vUv + nDir * (1.80 * resScale) * uTexelSize, uvMin, uvMax);
          tapSem = texture2D(tSemantic, tapUv);
          tapW = step(abs(tapSem.b - sem0.b), tapTol) * step(abs(tapSem.a - sem0.a), 0.15) * 0.40;
          accumCol += texture2D(tDiffuse, tapUv).rgb * tapW;
          accumW += tapW;

          vec3 strokeBase = accumCol / max(accumW, 1e-4);

          // Soft painterly tonal stepping & gouache specular compression (replaces harsh CG chrome sheen).
          if (isCabin0) {
            float luma = dot(strokeBase, LUMA);
            float softShoulder = luma / (1.0 + max(0.0, luma - 0.58) * 0.55);
            strokeBase *= luma > 1e-4 ? (softShoulder / luma) : 1.0;
            // Distinct gouache value planes (10 soft steps) to turn smooth 3D Phong cylinders into painted planes.
            float qLum = floor(luma * 10.0 + 0.5) / 10.0;
            float stepped = mix(luma, qLum, 0.38 * mix(0.6, 1.0, styleAmt));
            strokeBase *= luma > 1e-4 ? (stepped / luma) : 1.0;
          }

          // Bristle tracks aligned along the stroke axis + wet-on-dry frayed lap between sequential dabs.
          float bPhase = (acrossW / max(resScale, 0.75)) * 1.45 + rndCur.x * 23.0 + along * 0.035;
          float bristle = 0.5 + 0.35 * sin(bPhase) + 0.15 * sin(bPhase * 2.15 + rndCur.y * 13.0);
          float lap = smoothstep(0.70, 0.98, segFrac + (bristle - 0.5) * 0.28);
          vec3 thinRnd = mix(rndCur, rndNxt, lap);

          // Rich dab-to-dab Monet warm/cool & tonal cadence so poles share the exact painted language of the cabin.
          vec3 thinCol = monetColor(strokeBase, sem0.a, thinRnd, !isCabin0, colorRichness * 0.95);
          float thinBristleShade = clamp((bristle - 0.5) * 1.65 + (0.48 - segFrac) * 0.42, -1.0, 1.0);
          float thinTexW = isCabin0 ? 0.095 : 0.055;
          thinCol = clamp(thinCol * (1.0 + thinBristleShade * thinTexW * mix(0.65, 1.15, styleAmt) * vec3(1.04, 1.00, 0.94)), 0.0, 1.0);

          // Subtle organic brush-width break-up at the thin-mask transition so edges feel hand-painted, not CAD-sharp.
          float edgeOrganic = clamp(thinMask + (bristle - 0.5) * 0.18 * (1.0 - thinMask), 0.0, 1.0);
          finalCol = mix(finalCol, thinCol, edgeOrganic);
          if (uImpasto > 0.001) {
            float thinH = (0.34 + 0.24 * bristle) * mix(0.65, 1.0, styleAmt);
            finalH = mix(finalH, thinH, edgeOrganic);
          }
        }
      }

      // Near/mid exterior loaded-brush fringe: leaves expressive pigment slightly past near forms
      // (5..28m) without interfering with cabin pixels or muddying distant Monet masses.
      if (sem0.a < 0.3 && uExteriorBrush > 0.001 && (!city0 || cityEdge > 0.05)) {
        float paperScale = max(resScale, 0.7);
        vec2 paper = pWorld / paperScale;
        float pressure = vnoise(paper / vec2(9.0, 15.0));
        float fringe = paperScale * (0.7 + uExteriorBrush * (0.55 + pressure * 1.65));
        vec2 offset = vec2(fringe, 0.0) * uTexelSize;
        vec2 source = vUv;
        float best = 0.0;
        vec4 sourceSem = sem0;
        for (int i = 0; i < 4; i++) {
          vec2 probe = i < 2 ? offset : vec2(0.0, fringe * uTexelSize.y);
          vec2 uv = clamp(vUv + ((i == 0 || i == 2) ? probe : -probe), uvMin, uvMax);
          vec4 s = texture2D(tSemantic, uv);
          if (!isClass(s.a, 0.2)) continue;
          float sDistM = s.b * 90.0;
          float nearer = sem0.a < 0.05 ? 1.0 : smoothstep(0.006, 0.045, sem0.b - s.b);
          float nearBand = smoothstep(4.5, max(7.0, startM), sDistM) * mix(1.0, 0.35, farMassCurve(sDistM) * uDistanceAbstraction);
          float score = nearer * nearBand;
          if (score > best) { best = score; source = uv; sourceSem = s; }
        }
        if (best > 0.01) {
          vec3 variation = hash3(floor(paper / vec2(4.0, 11.0)));
          vec3 pigment = sampleExteriorPigment(source, sourceSem, variation, horizonLum, resScale);
          vec3 dragged = monetColor(pigment, 0.2, variation, false, colorRichness * mix(0.85, 1.15, uExteriorBrush));
          float air = smoothstep(max(5.0, startM * 0.58), min(90.0, farM + max(14.0, spanM * 0.62)), sourceSem.b * 90.0) * uPerspective;
          dragged = mix(dragged, uHorizonTint, air * 0.36 * (1.0 - nightMode * 0.45));
          float deposit = best * uExteriorBrush * smoothstep(0.14, 0.86, pressure);
          deposit *= mix(0.68, 0.44, uSilhouette) * (0.72 + 0.28 * variation.z);
          finalCol = mix(finalCol, dragged, deposit);
          finalH = mix(finalH, 0.44 + 0.24 * variation.x, deposit);
        }
      }

      // Near exterior directional brushwork + selective mid-far structural accents (30..60m)
      // + Sorolla/Monet atmospheric perspective & luminous night-light dabs (60..90m+).
      if (city0) {
        float angle = nematicAngle(isoTensor);
        vec2 tangent = vec2(cos(angle), sin(angle));
        // Near forms (5..22m) keep recognizable directional contour brushwork.
        // Mid-far masses (30..60m) drop continuous silhouette outlines and retain only selective
        // vertical structural accents (coherent downward trunk stroke / vertical pedestrian dab).
        float nearLiner = cityGuard * max(cityRidge, cityEdge * 0.68) * (1.0 - cityFarMass * 0.88);
        float verticality = smoothstep(0.55, 0.86, abs(tangent.y));
        // Vertically stretched rhythm keeps an entire trunk stroke continuous rather than slicing it horizontally.
        float accentRhythm = smoothstep(0.28, 0.72, vnoise(vec2(pWorld.x / (cell1 * 2.2), pWorld.y / (cell1 * 11.0))));
        float selectiveAccent = cityRidge * verticality * accentRhythm
          * (0.34 + 0.66 * uSilhouette)
          * (0.48 + 0.52 * uExteriorBrush)
          * smoothstep(max(5.0, startM * 0.85), startM + spanM * 0.20, dist0M)
          * (1.0 - cityHorizonWash * 0.92);
        float liner = clamp(max(nearLiner, selectiveAccent * 0.76), 0.0, 1.0);

        if (liner > 0.02) {
          float radius = clamp(resScale * mix(1.15, 2.5, cityAbstract), 0.85, 3.6);
          vec3 pigment = cityPull(sem0, tangent, radius);
          float paintAmt = clamp(uExteriorBrush * mix(1.0, 0.82, cityFarMass), 0.0, 1.0);
          vec2 normal = vec2(-tangent.y, tangent.x);
          float scalePx = max(resScale, 0.65);
          float along = dot(pWorld, tangent) / scalePx;
          float across = dot(pWorld, normal) / scalePx;
          float pullLength = mix(11.0, 25.0, cityRidge) * mix(0.9, 1.3, uBrush);
          float pullWidth = mix(4.4, 2.5, cityRidge);
          float bend = (vnoise(pWorld / (scalePx * 19.0)) - 0.5) * 1.75;
          float band = (across + bend) / pullWidth;
          float bandId = floor(band);
          float offset = hash3(vec2(bandId, 13.7)).x;
          float segment = along / pullLength + offset;
          float phase = fract(segment);
          vec2 seed = vec2(floor(segment), bandId);
          vec3 loadA = hash3(seed + vec2(37.1, 8.4));
          vec3 loadB = hash3(seed + vec2(38.1, 8.4));
          vec3 load = mix(loadA, loadB, smoothstep(0.62, 1.0, phase));
          float taper = 1.0 - smoothstep(0.56, 1.0, abs(phase * 2.0 - 1.0));
          float bristles = sin((across + bend) * 2.15 + along * 0.045 + load.x * 3.0);
          float streak = mix(0.55, 1.0, taper) * (0.8 + 0.2 * bristles);
          vec3 tint = mix(vec3(0.88, 0.94, 1.12), vec3(1.15, 1.04, 0.85), load.y);
          vec3 pulled = monetColor(pigment, sem0.a, mix(vec3(0.5), load, paintAmt), false,
                                  colorRichness * mix(0.74, 1.12, paintAmt));
          float value = (load.z - 0.5) * 0.32 + bristles * 0.08;
          pulled *= mix(vec3(1.0), tint * (1.0 + value), paintAmt);
          float catchLight = smoothstep(0.48, 0.96, load.x) * streak;
          pulled += uHorizonTint * (0.105 * catchLight * paintAmt * (1.0 - nightMode * 0.65));
          float light = smoothstep(0.30, 0.82, dot(pigment, LUMA));
          liner *= 1.0 - uEdgeSoftness * light * 0.52 * (1.0 - cityRidge * 0.65);
          liner *= 1.0 - paintAmt * (1.0 - streak) * 0.30;
          finalCol = mix(finalCol, pulled, liner);
          finalH = mix(finalH, 0.28 + 0.42 * streak * (0.65 + load.z), liner * (0.35 + 0.65 * paintAmt));
        }

        // Selective luminous highlights & night lights: thick glowing impasto dabs over dark/clustered masses.
        vec3 rawPix = texture2D(tDiffuse, vUv).rgb;
        float rawLum = dot(rawPix, LUMA);
        float massLum = dot(finalCol, LUMA);
        float nightLamp = nightMode * smoothstep(0.40, 0.72, rawLum) * smoothstep(10.0, 26.0, dist0M);
        float sunAccent = (1.0 - nightMode) * smoothstep(0.14, 0.34, rawLum - massLum)
          * smoothstep(0.48, 0.82, rawLum) * cityFarMass * (1.0 - cityHorizonWash * 0.75) * uExteriorBrush;
        if (nightLamp > 0.02) {
          vec3 lampDab = clamp(rawPix * vec3(1.12, 1.04, 0.92), 0.0, 1.0);
          finalCol = mix(finalCol, lampDab, nightLamp * 0.85);
          finalH = max(finalH, 0.78 + 0.20 * nightLamp);
        } else if (sunAccent > 0.02) {
          vec3 warmAccent = mix(rawPix, rawPix * vec3(1.06, 1.02, 0.94), 0.55);
          finalCol = mix(finalCol, warmAccent, sunAccent * 0.48);
          finalH = max(finalH, 0.56 + 0.22 * sunAccent);
        }

        // Impressionist atmospheric perspective (Sorolla daylight luminosity & cool shadow air;
        // deep luminous darks at night with glowing lamp protection; lost horizon edges at 60..90m+).
        float washNoise = vnoise(pWorld / (cellSky * 0.85));
        float air = smoothstep(max(5.0, startM * 0.58), min(90.0, farM + max(14.0, spanM * 0.62)), dist0M) * uPerspective;
        float lostEdge = cityHorizonWash * clamp(uPerspective * 0.55 + uEdgeSoftness * 0.45, 0.0, 1.0);
        float lampProtect = 1.0 - nightLamp * 0.92;
        if (nightMode > 0.5) {
          // Night: gentle indigo veil over dark masses, preserving glowing lights.
          finalCol = mix(finalCol, uHorizonTint * vec3(0.88, 0.92, 1.12), (air * 0.28 + lostEdge * 0.26) * lampProtect);
        } else {
          // Daylight / golden hour / rainy dusk: luminous aerial wash (tinted air, never muddy grey).
          float lumNow = dot(finalCol, LUMA);
          vec3 coolAir = mix(uHorizonTint, uHorizonTint * vec3(0.90, 0.96, 1.14), 0.42);
          vec3 airTarget = mix(coolAir, uHorizonTint, smoothstep(0.18, 0.65, lumNow));
          float scumbleWash = clamp(air * 0.42 + lostEdge * (0.28 + 0.18 * washNoise), 0.0, 0.82);
          finalCol = mix(finalCol, airTarget, scumbleWash * lampProtect);
        }
        // Keep brushstroke relief alive through 15..60m ("less information, not less paint");
        // soften impasto gently only into the 60..90m+ atmospheric wash zone.
        finalH = mix(finalH, 0.30, cityHorizonWash * (0.30 + 0.35 * uPerspective) * lampProtect);
      } else if (water0) {
        // Distant ocean horizon wash: soften far water into sky light while preserving broken reflections.
        float farSea = smoothstep(min(78.0, farM * 0.75), min(90.0, farM + max(16.0, spanM * 0.72)), dist0M) * uPerspective;
        float seaLum = dot(finalCol, LUMA);
        float glintKeep = 1.0 - smoothstep(0.55, 0.85, seaLum) * 0.65;
        finalCol = mix(finalCol, uHorizonTint, farSea * 0.36 * glintKeep);
      }

      vec3 painted = clamp(finalCol, 0.0, 1.0);
      // When impasto is off (default), PaintPass skips Pass 2 and outputs directly to target.
      if (uImpasto <= 0.001) {
        if (canvasBlend >= 0.999) {
          gl_FragColor = vec4(painted, 1.0);
        } else {
          vec3 raw = texture2D(tDiffuse, vUv).rgb;
          gl_FragColor = vec4(mix(raw, painted, canvasBlend), 1.0);
        }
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

      float canvasBlend = smoothstep(0.0, 0.25, uStrength);
      vec3 paint = stroke.rgb;

      // Fast single-tap blend when impasto is off (default); full 4-tap bump lighting when uImpasto > 0.
      if (uImpasto <= 0.001) {
        if (canvasBlend >= 0.999) {
          gl_FragColor = vec4(paint, 1.0);
        } else {
          vec3 raw = texture2D(tDiffuse, vUv).rgb;
          gl_FragColor = vec4(mix(raw, paint, canvasBlend), 1.0);
        }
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

      vec3 clamped = clamp(paint, 0.0, 1.0);
      if (canvasBlend >= 0.999) {
        gl_FragColor = vec4(clamped, 1.0);
      } else {
        vec3 raw = texture2D(tDiffuse, vUv).rgb;
        gl_FragColor = vec4(mix(raw, clamped, canvasBlend), 1.0);
      }
    }
  `,
};
