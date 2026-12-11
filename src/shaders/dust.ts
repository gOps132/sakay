import * as THREE from 'three';

export function createDustMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uColor: { value: new THREE.Color('#ffd9a0') },
      uIntensity: { value: 1 },
      uPixelRatio: { value: 1 },
      uDrift: { value: new THREE.Vector2() },
      uBoxMin: { value: new THREE.Vector3() },
      uBoxSize: { value: new THREE.Vector3(1, 1, 1) },
      uSunSide: { value: new THREE.Vector2(1, 0) },
    },
    vertexShader: /* glsl */ `
      attribute float aSeed;
      uniform float uTime;
      uniform float uPixelRatio;
      uniform vec2 uDrift;
      uniform vec3 uBoxMin;
      uniform vec3 uBoxSize;
      uniform vec2 uSunSide;
      varying float vAlpha;

      void main() {
        vec3 p = position;
        float t = uTime * 0.09;
        p.x += sin(t * 1.3 + aSeed * 40.0) * 0.09 + uDrift.x;
        p.y += t * 0.12 * (0.4 + aSeed) + sin(t * 2.1 + aSeed * 17.0) * 0.05;
        p.z += cos(t * 1.7 + aSeed * 23.0) * 0.11 + uDrift.y;
        p = uBoxMin + mod(p - uBoxMin, uBoxSize);

        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        gl_Position = projectionMatrix * mv;
        gl_PointSize = (3.0 + aSeed * 7.0) * uPixelRatio / max(0.35, -mv.z);

        // Motes glow where the window light falls and twinkle as they tumble.
        float toward = dot(vec2(p.x, p.z * 0.35), uSunSide);
        float shaft = smoothstep(-0.5, 0.9, toward) * smoothstep(0.3, 1.1, p.y);
        float twinkle = 0.55 + 0.45 * sin(uTime * (0.6 + aSeed) + aSeed * 90.0);
        vAlpha = (0.12 + shaft * 0.88) * twinkle * smoothstep(0.15, 0.5, -mv.z);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform float uIntensity;
      varying float vAlpha;
      void main() {
        float d = length(gl_PointCoord - 0.5);
        float soft = smoothstep(0.5, 0.05, d);
        gl_FragColor = vec4(uColor * uIntensity * 1.6, soft * vAlpha * clamp(uIntensity, 0.0, 1.0));
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
}
