import * as THREE from 'three';

export interface PainterlySettings {
  strength: number;
  brush: number;
  impasto: number;
}

export const PAINT_DEFAULTS: Readonly<PainterlySettings> = { strength: 0, brush: 0.5, impasto: 0.55 };

/** Display-space broken colour. One Sobel neighbourhood shared by three layers. */
export const PainterlyShader = {
  name: 'PainterlyShader',
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uResolution: { value: new THREE.Vector2(1, 1) },
    uLook: { value: new THREE.Vector2() },
    uBeat: { value: 0 },
    uStrength: { value: PAINT_DEFAULTS.strength },
    uBrush: { value: PAINT_DEFAULTS.brush },
    uImpasto: { value: PAINT_DEFAULTS.impasto },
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
    uniform sampler2D tDiffuse;
    uniform vec2 uResolution, uLook;
    uniform float uStrength, uBrush, uImpasto, uBeat;

    vec3 seed(vec2 cell) {
      vec3 p = fract(cell.xyx * vec3(.1031, .1030, .0973));
      p += dot(p, p.yxz + 33.33);
      return fract((p.xxy + p.yxx) * p.zyx);
    }
    vec3 hsv(vec3 c) {
      vec4 k = vec4(0., -1./3., 2./3., -1.);
      vec4 p = c.g < c.b ? vec4(c.bg, k.wz) : vec4(c.gb, k.xy);
      vec4 q = c.r < p.x ? vec4(p.xyw, c.r) : vec4(c.r, p.yzx);
      float d = q.x - min(q.w, q.y);
      return vec3(abs(q.z + (q.w - q.y) / (6. * d + 1e-6)), d / (q.x + 1e-6), q.x);
    }
    vec3 rgb(vec3 c) {
      vec3 ramp = abs(fract(c.x + vec3(0., 2./3., 1./3.)) * 6. - 3.);
      return c.z * mix(vec3(1.), clamp(ramp - 1., 0., 1.), c.y);
    }
    float lum(vec2 offset) {
      return dot(texture2D(tDiffuse, vUv + offset / uResolution).rgb, vec3(.299,.587,.114));
    }
    vec2 sobel(float r) {
      float a = lum(vec2(-r,r)), b = lum(vec2(r,r));
      float c = lum(vec2(-r,-r)), d = lum(vec2(r,-r));
      return .25 * vec2(b+d-a-c + 2.*(lum(vec2(r,0))-lum(vec2(-r,0))),
                        a+b-c-d + 2.*(lum(vec2(0,r))-lum(vec2(0,-r))));
    }

    // Four surrounding lattice points. Even at maximum jitter the capsule
    // fades before a point falls out of the neighbourhood.
    vec3 layer(vec3 base, vec3 source, vec2 pos, vec2 flow, float edge,
               float size, float opacity, inout float height) {
      vec2 grid = pos / size;
      vec3 pigment = vec3(0.);
      float coverage = 0., relief = 0.;
      for (int i = 0; i < 4; ++i) {
        vec2 cell = floor(grid) + vec2(i % 2, i / 2);
        vec3 rnd = seed(cell);
        vec2 delta = grid - cell - .26 * (rnd.xy - .5);
        vec2 axis = normalize(flow + vec2(-flow.y,flow.x) * (rnd.z-.5) * (1.35-edge));
        vec2 p = vec2(dot(delta,axis), dot(delta,vec2(-axis.y,axis.x)));
        float bristle = sin(3.6 * size * p.y + 2. * p.x + rnd.y * 23.);
        float tooth = sin(31. * p.x + rnd.x * 17.) * sin(17. * p.y + uBeat);
        float sdf = length(vec2(max(abs(p.x)-.46,0.), p.y)) - .28
                  + .032 * bristle + .04 * tooth;
        float mask = 1. - smoothstep(-.11,.085,sdf);
        vec3 sampleRgb = texture2D(tDiffuse, vUv - delta * size / uResolution).rgb;
        vec3 diff = sampleRgb - source;
        mask *= 1. - smoothstep(.025,.32,dot(diff,diff));
        vec3 paint = hsv(sampleRgb);
        float tint = rnd.z - .5;
        paint.x += .046*tint;
        paint.y = clamp(paint.y + .095*(rnd.x-.5),0.,1.);
        vec3 light = mix(vec3(.31,.29,.65), vec3(1.,.79,.38), smoothstep(.23,.87,paint.z));
        pigment += mask * (mix(rgb(paint), light, .055 + .06*tint) + .08*(rnd.y-.5));
        relief += mask * (.45 + .16*bristle + .52*(1.-smoothstep(0.,.10,abs(sdf+.075))));
        coverage += mask;
      }
      float amount = opacity * min(coverage,1.);
      float norm = 1. / max(coverage,.001);
      height = mix(height,relief * norm,amount);
      return mix(base,pigment * norm,amount);
    }

    void main() {
      vec3 source = texture2D(tDiffuse,vUv).rgb;
      vec3 tone = hsv(source);
      float skin = (1.-smoothstep(.035,.085,abs(tone.x-.064)))
                 * smoothstep(.14,.34,tone.y) * (1.-smoothstep(.90,1.,tone.z));
      float size = mix(5.,16.,uBrush);
      vec2 g = sobel(size * .21);
      float edge = smoothstep(.012,.125,length(g));
      vec2 tangent = vec2(-g.y,g.x);
      // Choose the undirected tangent closest to the wash direction.
      vec2 pos = vUv * uResolution - uLook * uResolution.y * .76;
      vec2 wash = vec2(1., .38*sin(pos.x*.023 + pos.y*.012));
      if (dot(tangent,wash) < 0.) tangent = -tangent;
      vec2 flow = normalize(mix(wash,tangent / max(.001,length(g)),edge));
      float detail = max(edge,.58*skin);
      // Keep lattice scales fixed; change their relative weights instead
      // of making the grid swim as silhouettes pass beneath it.
      float h = 0.;
      vec3 col = layer(source,source,pos,flow,edge,size*2.12,.87*(1.-detail),h);
      col = layer(col,source,pos+37.,flow,edge,size,.95-.64*detail,h);
      col = layer(col,source,pos-19.,flow,edge,size*.48,.32+.54*detail,h);
      col = mix(col,source,.46*detail);
      vec2 thread = sin(gl_FragCoord.xy * vec2(2.18,2.42));
      float weave = thread.x*thread.y + .3*(thread.x+thread.y);
      float slope = dot(vec2(dFdx(h),dFdy(h)),vec2(-.82,.57));
      col += .005*weave + uImpasto * clamp(slope,-.45,.45) * vec3(.18,.155,.12);
      gl_FragColor = vec4(mix(source,clamp(col,0.,1.),uStrength),1.);
    }
  `,
};
