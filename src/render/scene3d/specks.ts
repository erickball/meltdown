/**
 * Mixed fluids in the 3D view: a mixture is painted as little blocks of its
 * parts' own colours, each part in proportion to the space it takes up, as
 * the 2.5D view speckles its cells.
 *
 * The blocks stand in a lattice fixed in the world, so they stay put as the
 * camera turns, and their size is the power of two nearest a few pixels at
 * the point's distance, so they read as blocks from any distance. Where even
 * a part's largest sensible block would be under a pixel or two it fades to
 * the mixture's average, which is the material's own colour.
 */
import * as THREE from 'three';

/** Colours one mixture can show; the smallest shares beyond it join the last. */
export const MAX_SPECKS = 8;
/** Blocks are about this many pixels across. */
const SPECK_PX = 5;

export interface SpeckUniforms {
  /** Colour (linear) and, in w, the running total of the fractions up to and with this one. */
  uSpeck: { value: THREE.Vector4[] };
  uSpeckCount: { value: number };
  /** The largest block (m): a part is always several blocks across. */
  uSpeckMax: { value: number };
  /** World size of a pixel at unit distance: shared by every part. */
  uPixel: { value: number };
  /** Seconds the plant's clock has been seen running: each block is dealt its colour afresh once in each. Shared. */
  uSpeckTime: { value: number };
}

export function speckUniforms(largest: number, shared: Pick<SpeckUniforms, 'uPixel' | 'uSpeckTime'>): SpeckUniforms {
  if (!(largest > 0)) throw new Error(`View3D: speck size ${largest}`);
  return {
    uSpeck: { value: Array.from({ length: MAX_SPECKS }, () => new THREE.Vector4()) },
    uSpeckCount: { value: 0 }, uSpeckMax: { value: largest }, uPixel: shared.uPixel, uSpeckTime: shared.uSpeckTime,
  };
}

const scratch = new THREE.Color();

type Mix = Array<{ r: number; g: number; b: number; fraction: number }> | undefined;

/** Set the mixture (none: a plain colour). */
export function setSpecks(u: SpeckUniforms, mix: Mix): void {
  u.uSpeckCount.value = writeMix(u.uSpeck.value, 0, mix);
}

/** Write a mixture into `out` from `at` on; how many colours it came to (0: not a mixture). */
export function writeMix(out: THREE.Vector4[], at: number, mix: Mix): number {
  if (!mix) return 0;
  const list = mix.length <= MAX_SPECKS ? mix : [...mix].sort((a, b) => b.fraction - a.fraction).slice(0, MAX_SPECKS);
  let sum = 0;
  list.forEach((m, i) => {
    if (!(m.fraction >= 0)) throw new Error(`View3D: mixture share ${m.fraction}`);
    sum += m.fraction;
    scratch.setRGB(m.r, m.g, m.b, THREE.SRGBColorSpace);
    out[at + i].set(scratch.r, scratch.g, scratch.b, i === list.length - 1 ? 2 : sum);
  });
  return list.length;
}

/** `vec3 specked(vec3 plain, vec3 world)`: the mixture's colour at a point, or `plain` for a single fluid; speckPick is the part of it that does not depend on which mixture (which colour, how faded). */
export const SPECK_GLSL = /* glsl */`
uniform vec4 uSpeck[${MAX_SPECKS}];
uniform int uSpeckCount;
uniform float uSpeckMax;
uniform float uPixel;
uniform float uSpeckTime;
float speckHash(vec3 c) {
  vec3 k = fract(c * vec3(0.1031, 0.1030, 0.0973));
  k += dot(k, k.yxz + 33.33);
  return fract((k.x + k.y) * k.z);
}
vec2 speckPick(vec3 world) {
  float px = uPixel * distance(cameraPosition, world);
  float size = min(exp2(floor(log2(${SPECK_PX.toFixed(1)} * px) + 0.5)), uSpeckMax);
  // Off the round numbers walls stand on: a face lying in the lattice's own plane would flicker between two layers
  vec3 cell = floor((world + vec3(0.0137, 0.0271, 0.0193)) / size);
  // Every block changes once a second, each at its own moment in it
  float turn = mod(floor(uSpeckTime + speckHash(cell + 71.0)), 997.0);
  return vec2(speckHash(cell + turn * vec3(3.0, 7.0, 13.0)), smoothstep(0.4, 0.9, px / size));
}
vec3 specked(vec3 plain, vec3 world) {
  if (uSpeckCount < 1) return plain;
  vec2 pick = speckPick(world);
  vec3 c = uSpeck[0].rgb;
  for (int i = 1; i < ${MAX_SPECKS}; i++) if (i < uSpeckCount && pick.x >= uSpeck[i - 1].w) c = uSpeck[i].rgb;
  return mix(c, plain, pick.y);
}
`;
