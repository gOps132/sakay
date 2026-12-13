import * as THREE from 'three';

export interface PainterlySettings {
  strength: number;
  brush: number;
  impasto: number;
}

export const PAINT_DEFAULTS: Readonly<PainterlySettings> = { strength: 0, brush: 0.5, impasto: 0.55 };

/**
 * Display-space brush filter at CSS resolution, steered by the semantic G-buffer: strokes run
 * across the slope of each surface, are sized by what is being painted, and never cross a
 * depth or class boundary.
 */
export const PainterlyShader = {
  name: 'PainterlyShader',
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    /** RG view normal, B linear depth, A class; see `SemanticPass`. */
    tSemantic: { value: null as THREE.Texture | null },
    uSemanticTexelSize: { value: new THREE.Vector2(1, 1) },
    uResolution: { value: new THREE.Vector2(1, 1) },
    uLook: { value: new THREE.Vector2() },
    uBeat: { value: 0 },
    uStrength: { value: PAINT_DEFAULTS.strength },
    uBrush: { value: PAINT_DEFAULTS.brush },
    uImpasto: { value: PAINT_DEFAULTS.impasto },
    /** G-buffer inspection: 1 normals, 2 depth, 3 classes. */
    uDebug: { value: 0 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    varying vec2 vUv;
    uniform sampler2D tDiffuse, tSemantic;
    uniform vec2 uSemanticTexelSize, uResolution, uLook;
    uniform float uStrength, uBrush, uImpasto, uBeat;
    uniform int uDebug;

    const vec3 LUMA = vec3(0.299, 0.587, 0.114);

    bool isClass(float id, float value) { return abs(id - value) < 0.1; }

    // Broad sky, chunky city, medium cabin and cloth, crisp skin.
    float brushScale(float id) {
      if (id < 0.1) return 2.2;
      if (isClass(id, 0.2)) return 1.5;
      if (isClass(id, 0.4)) return 1.0;
      if (isClass(id, 0.6)) return 0.8;
      if (isClass(id, 0.8)) return 0.35;
      return 0.65;
    }

    float hash(vec2 p) {
      vec3 p3 = fract(vec3(p.xyx) * 0.1031);
      p3 += dot(p3, p3.yzx + 33.33);
      return fract((p3.x + p3.y) * p3.z);
    }
    float noise(vec2 p) {
      vec2 i = floor(p), f = fract(p);
      f = f * f * (3.0 - 2.0 * f);
      return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + 1.0), f.x), f.y);
    }

    vec3 debugView(vec4 g) {
      if (uDebug == 1) {
        vec2 n = g.rg * 2.0 - 1.0;
        return vec3(g.rg, 0.5 + 0.5 * sqrt(max(0.0, 1.0 - dot(n, n))));
      }
      if (uDebug == 2) return vec3(sqrt(g.b));
      if (g.a < 0.1) return vec3(0.55, 0.75, 1.0);      // sky
      if (isClass(g.a, 0.2)) return vec3(0.45, 0.45, 0.45); // city
      if (isClass(g.a, 0.4)) return vec3(0.15, 0.45, 0.25); // cabin
      if (isClass(g.a, 0.6)) return vec3(0.95, 0.55, 0.10); // cloth and props
      if (isClass(g.a, 0.8)) return vec3(1.0, 0.25, 0.55);  // skin
      return vec3(0.45, 0.15, 0.85);                        // hair
    }

    void main() {
      vec4 g = texture2D(tSemantic, vUv);
      if (uDebug > 0) {
        gl_FragColor = vec4(debugView(g), 1.0);
        return;
      }
      vec3 source = texture2D(tDiffuse, vUv).rgb;
      bool sky = g.a < 0.1;
      float radius = mix(2.5, 8.0, uBrush) * brushScale(g.a);

      // Sky strokes hang on the view direction, so turning the head carries them along.
      vec2 wind = vUv * uResolution - uLook * uResolution.y * 0.76;
      vec2 wash = normalize(vec2(1.0, 0.35 * sin(wind.x * 0.018 + wind.y * 0.011)));
      vec2 slope = g.rg * 2.0 - 1.0;
      vec2 contour = vec2(-slope.y, slope.x);
      if (dot(contour, wash) < 0.0) contour = -contour;
      float curved = sky ? 0.0 : smoothstep(0.12, 0.5, length(slope));
      vec2 flow = normalize(mix(wash, contour / max(length(slope), 1e-3), curved));
      vec2 along = flow * radius / 3.0 * uSemanticTexelSize;
      vec2 across = vec2(-flow.y, flow.x) * radius * 0.45 * uSemanticTexelSize;

      // Three parallel lanes; the calmest wins, which keeps edges crisp and flattens noise.
      float depthGate = 0.0012 + g.b * 0.05;
      vec3 painted = vec3(0.0);
      float total = 0.0;
      float light[3];
      for (int lane = 0; lane < 3; ++lane) {
        vec3 sum = vec3(0.0);
        float squares = 0.0, weight = 0.0;
        for (int i = -3; i <= 3; ++i) {
          vec2 uv = vUv + along * float(i) + across * float(lane - 1);
          vec4 s = texture2D(tSemantic, uv);
          float w = (1.0 - 0.22 * abs(float(i)))
            * step(abs(s.a - g.a), 0.05)
            * (1.0 - smoothstep(depthGate, 2.0 * depthGate, abs(s.b - g.b)));
          vec3 c = texture2D(tDiffuse, uv).rgb;
          vec3 d = c - source;
          w *= exp(-dot(d, d) * 9.0);
          sum += c * w;
          float l = dot(c, LUMA);
          squares += l * l * w;
          weight += w;
        }
        // The pixel itself keeps every lane defined, even when a lane falls off the surface.
        sum += source * 0.05;
        float l = dot(source, LUMA);
        squares += l * l * 0.05;
        weight += 0.05;
        vec3 mean = sum / weight;
        light[lane] = dot(mean, LUMA);
        float variance = max(squares / weight - light[lane] * light[lane], 0.0);
        float pick = weight / (2e-4 + variance);
        painted += mean * pick;
        total += pick;
      }
      painted /= total;

      // Ridge catching light between neighbouring lanes.
      painted += uImpasto * clamp(light[0] - light[2], -0.12, 0.12) * vec3(0.22, 0.19, 0.14);
      if (sky) {
        // Bend the lattice itself: rotating it per pixel would fold into moiré far from the origin.
        vec2 q = vec2(wind.x, wind.y + 9.0 * sin(wind.x * 0.018));
        float dab = noise(q / vec2(46.0, 11.0) + uBeat * 0.02) - 0.5;
        float hue = noise(q / vec2(31.0, 17.0) + 19.0) - 0.5;
        painted += 0.07 * dab + hue * vec3(0.045, -0.005, -0.055);
      }
      gl_FragColor = vec4(mix(source, clamp(painted, 0.0, 1.0), uStrength), 1.0);
    }
  `,
};
