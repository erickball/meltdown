/**
 * Smooth random blotches for the shaders that give a surface its texture
 * (concrete.ts, sand.ts). A material that uses NOISE_GLSL sets the uniform
 * `uNoise` to noiseTexture().
 *
 * Only view3d.ts and those import this (it pulls in three.js).
 */
import * as THREE from 'three';

/** Random values on a repeating cube this many points a side: the noise's lattice. Looked up rather than worked out, as working it out made the shader slow to compile. */
const NOISE_N = 32;
let noiseCube: THREE.Data3DTexture | null = null;
export function noiseTexture(): THREE.Data3DTexture {
  if (noiseCube) return noiseCube;
  const data = new Uint8Array(NOISE_N ** 3);
  let seed = 20261223;
  for (let i = 0; i < data.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    data[i] = seed >>> 24;
  }
  const t = new THREE.Data3DTexture(data, NOISE_N, NOISE_N, NOISE_N);
  t.format = THREE.RedFormat;
  t.minFilter = t.magFilter = THREE.LinearFilter;
  t.wrapS = t.wrapT = t.wrapR = THREE.RepeatWrapping;
  t.unpackAlignment = 1;
  t.needsUpdate = true;
  noiseCube = t;
  return t;
}

export const NOISE_GLSL = `
uniform highp sampler3D uNoise;
float noiseHash(ivec3 c) {
  uvec3 v = uvec3(c) * 1664525u + 1013904223u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  v ^= v >> 16u;
  v.x += v.y * v.z;
  return float(v.x >> 8u) / 16777215.0;
}
/** Smooth noise about 0, within +-0.5, one blotch per unit. (The nearest level only: noiseSeen fades it.) */
float noiseAt(vec3 p) {
  vec3 f = fract(p);
  return textureLod(uNoise, (floor(p) + 0.5 + f * f * (3.0 - 2.0 * f)) / ${NOISE_N.toFixed(1)}, 0.0).r - 0.5;
}
/** 1 while a thing this size (m) spans a few pixels, 0 once it is under one or two. */
float noiseSeen(float size, float px) { return 1.0 - smoothstep(0.2, 0.6, px / size); }
`;
