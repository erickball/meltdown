/**
 * Fire in the 3D view: tongues of flame standing on the fuel that burns, and
 * the smoke going up from them. Flat pieces turned to the eye, shaped by noise
 * that climbs through them. As tall as the other views draw them for the same
 * power. They move with the plant's clock.
 *
 * Only view3d.ts imports this (it pulls in three.js).
 */
import * as THREE from 'three';
import { flameHeight, tongueGrown } from '../fire-fx';
import type { Fire3D } from './fires';
import { NOISE_GLSL, noiseTexture } from './noise';

const TONGUES = 40, PUFFS = 36;
/** Seconds a puff is followed, and how high it goes for the hottest fire (m). */
const PUFF_S = 9, PLUME = 26;

const PLACE_GLSL = `
#include <common>
#include <logdepthbuf_pars_vertex>
attribute float aGrown;  // a tongue's share of its full size
attribute vec4 aAt;      // where across the fuel (0-1, 0-1), and two numbers of its own
uniform vec3 uMin, uMax; // the top of the fuel
uniform float uTime, uIntensity, uTall;
varying vec2 vAt;
varying float vOwn, vAge;
/** Turned to the eye about the vertical. */
vec3 across(vec3 at) { vec3 e = cameraPosition - at; return normalize(vec3(e.z, 0.0, -e.x) + vec3(1e-5, 0.0, 0.0)); }
`;

const FLAME_VERT = `${PLACE_GLSL}
void main() {
  vAt = vec2(position.x, position.y); vOwn = aAt.z * 37.0; vAge = 0.0;
  vec3 at = vec3(mix(uMin.x, uMax.x, aAt.x), uMax.y - 0.15, mix(uMin.z, uMax.z, aAt.y));
  // Tallest over the middle, where they draw together
  float mid = 1.0 - 0.55 * length(aAt.xy * 2.0 - 1.0) / 1.42;
  float tall = uTall * mid * (0.6 + 0.4 * aAt.w) * (0.88 + 0.12 * sin(uTime * (2.0 + aAt.w) + vOwn));
  float wide = (0.09 + 0.08 * aAt.w) * (uMax.x - uMin.x) + 0.12 * tall;
  tall *= aGrown; wide *= aGrown;
  vec3 p = at + across(at) * position.x * wide + vec3(0.0, position.y * tall, 0.0);
  gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
  #include <logdepthbuf_vertex>
}`;

const FLAME_FRAG = `
#include <common>
#include <logdepthbuf_pars_fragment>
${NOISE_GLSL}
uniform float uTime, uIntensity;
varying vec2 vAt;
varying float vOwn, vAge;
void main() {
  #include <logdepthbuf_fragment>
  float y = vAt.y;
  float slow = noiseAt(vec3(vAt.x * 0.8 + vOwn, y * 2.2 - uTime * 1.5, vOwn * 1.7));
  float fine = noiseAt(vec3(vAt.x * 2.6 + vOwn * 2.3, y * 5.0 - uTime * 3.1, vOwn + uTime * 0.5));
  float x = vAt.x + (slow * 1.1 + fine * 0.35) * y;
  float half_ = 0.75 * pow(1.0 - y, 0.75) * smoothstep(-0.12, 0.2, y);
  float in_ = 1.0 - abs(x) / max(half_, 1e-3) + (fine + slow) * 1.3 * y;
  float a = smoothstep(0.0, 0.7, in_) * (1.0 - smoothstep(0.55, 1.0, y)) * smoothstep(1.0, 0.8, abs(vAt.x));
  float heat = clamp(in_, 0.0, 1.0) * (1.0 - 0.75 * y);
  vec3 c = mix(vec3(0.7, 0.06, 0.004), vec3(1.35, 0.33, 0.015), smoothstep(0.05, 0.45, heat));
  c = mix(c, vec3(1.8, 0.95, 0.2), smoothstep(0.45, 0.9, heat));
  // Part light, part body: in full sun light alone would not show
  a *= 0.55 + 0.3 * uIntensity;
  gl_FragColor = vec4(c * a, a * 0.75);
}`;

const SMOKE_VERT = `${PLACE_GLSL}
void main() {
  vAt = position.xy; vOwn = aAt.z * 37.0; vAge = fract(uTime / ${PUFF_S.toFixed(1)} + aAt.z);
  float D = uMax.x - uMin.x, up = vAge * ${PLUME.toFixed(1)} * (0.35 + 0.65 * uIntensity);
  vec3 at = vec3(mix(uMin.x, uMax.x, mix(0.5, aAt.x, 0.6)), uMax.y + 0.5 * uTall + up, mix(uMin.z, uMax.z, mix(0.5, aAt.y, 0.6)));
  // It leans with the breeze as it slows
  at += vec3(0.30, 0.0, 0.12) * up * vAge + 0.12 * up * vec3(aAt.x - 0.5, 0.0, aAt.y - 0.5);
  float r = D * (0.12 + 0.06 * aAt.w) + 0.17 * up;
  vec3 side = across(at), over = normalize(cross(cameraPosition - at, side));
  gl_Position = projectionMatrix * viewMatrix * vec4(at + (side * position.x + over * position.y) * r, 1.0);
  #include <logdepthbuf_vertex>
}`;

const SMOKE_FRAG = `
#include <common>
#include <logdepthbuf_pars_fragment>
${NOISE_GLSL}
uniform float uTime, uIntensity;
varying vec2 vAt;
varying float vOwn, vAge;
void main() {
  #include <logdepthbuf_fragment>
  float r = length(vAt) + 0.55 * noiseAt(vec3(vAt * 1.6 + vOwn, vOwn + uTime * 0.2)) + 0.25 * noiseAt(vec3(vAt * 3.7 - vOwn, uTime * 0.3));
  float a = (1.0 - smoothstep(0.25, 0.95, r)) * smoothstep(1.0, 0.85, length(vAt)) * smoothstep(0.0, 0.12, vAge) * (1.0 - vAge) * 0.5 * sqrt(uIntensity);
  gl_FragColor = vec4(vec3(mix(0.035, 0.22, vAge)) * a, a);
}`;

function hash(n: number): number {
  const x = Math.sin(n * 91.7 + 47.3) * 21374.1234;
  return x - Math.floor(x);
}

function pieces(n: number, low: number, seed: number): THREE.InstancedBufferGeometry {
  const g = new THREE.InstancedBufferGeometry(), at = new Float32Array(4 * n);
  g.setAttribute('position', new THREE.Float32BufferAttribute([-1, low, 0, 1, low, 0, 1, 1, 0, -1, 1, 0], 3));
  g.setIndex([0, 1, 2, 0, 2, 3]);
  for (let k = 0; k < 4 * n; k++) at[k] = hash(seed + k * 1.37);
  g.setAttribute('aAt', new THREE.InstancedBufferAttribute(at, 4));
  g.setAttribute('aGrown', new THREE.InstancedBufferAttribute(new Float32Array(n), 1));
  g.instanceCount = n;
  return g;
}

export class Flames {
  readonly group = new THREE.Group();
  private readonly uniforms = {
    uTime: { value: 0 }, uIntensity: { value: 0 }, uTall: { value: 1 }, uNoise: { value: noiseTexture() },
    uMin: { value: new THREE.Vector3() }, uMax: { value: new THREE.Vector3() },
  };
  private readonly smoke: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>;
  private readonly flames: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>;

  constructor() {
    const make = (g: THREE.InstancedBufferGeometry, vertexShader: string, fragmentShader: string, order: number) => {
      const mesh = new THREE.Mesh(g, new THREE.ShaderMaterial({
        vertexShader, fragmentShader, uniforms: this.uniforms, transparent: true, depthWrite: false, side: THREE.DoubleSide,
        blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
      }));
      mesh.frustumCulled = false;
      mesh.renderOrder = order;
      this.group.add(mesh);
      return mesh;
    };
    this.smoke = make(pieces(PUFFS, -1, 11), SMOKE_VERT, SMOKE_FRAG, 2);
    this.flames = make(pieces(TONGUES, 0, 503), FLAME_VERT, FLAME_FRAG, 3);
  }

  update(f: Fire3D, seconds: number): void {
    const u = this.uniforms, half = (f.max.z - f.min.z) / 2, tall = half * flameHeight(f.intensity);
    const grown = this.flames.geometry.getAttribute('aGrown') as THREE.InstancedBufferAttribute;
    for (let k = 0; k < TONGUES; k++) grown.setX(k, tongueGrown(k, TONGUES, f.intensity));
    grown.needsUpdate = true;
    u.uTime.value = seconds;
    u.uIntensity.value = f.intensity;
    u.uTall.value = f.lid === null ? tall : Math.min(tall, f.lid - f.max.z);
    u.uMin.value.set(f.min.x, f.min.z, -f.min.y);
    u.uMax.value.set(f.max.x, f.max.z, -f.max.y);
    this.smoke.visible = f.lid === null;
  }

  dispose(): void {
    this.group.removeFromParent();
    for (const m of [this.smoke, this.flames]) { m.geometry.dispose(); m.material.dispose(); }
  }
}
