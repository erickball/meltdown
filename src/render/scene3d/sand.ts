/**
 * The desert ground's texture: broad patches of paler and browner sand,
 * blotches within them, and close up its grain and scattered stones.
 *
 * Only view3d.ts imports this (it pulls in three.js).
 *
 * Worked out in the fragment shader from the point's place in the world, as
 * a factor on the colour the ground already has (terrain keeps its tint by
 * height). Each size of mark fades out before it is finer than a pixel.
 */
import * as THREE from 'three';
import { NOISE_GLSL, noiseTexture } from './noise';

/** One stone at most to each square of this side (m), in this share of them where the ground is stony. */
const STONE_CELL = 0.3, STONE_SHARE = 0.5;

const SAND_GLSL = `${NOISE_GLSL}
varying vec3 vSandWorld;
uniform vec3 uStoneSun;
/** Blotches of about this size (m). Each size is turned its own way, so where the noise repeats never lines up. */
float sandBlotch(vec3 p, float size, float turn, float px) {
  float c = cos(turn), s = sin(turn);
  return noiseAt(vec3(c * p.x - s * p.z, p.y, s * p.x + c * p.z) / size + turn) * noiseSeen(size, px);
}
vec3 sandTone() {
  vec3 p = vSandWorld;
  float px = max(max(length(dFdx(p)), length(dFdy(p))), 1e-5);
  float broad = sandBlotch(p, 61.0, 0.4, px) + 0.6 * sandBlotch(p, 23.0, 1.3, px);
  float mid = sandBlotch(p, 7.3, 2.1, px) + 0.7 * sandBlotch(p, 2.4, 0.9, px);
  float fine = sandBlotch(p, 0.7, 1.7, px) + 0.8 * sandBlotch(p, 0.16, 2.6, px);
  float grain = sandBlotch(p, 0.03, 0.2, px) + sandBlotch(p, 0.009, 1.1, px);
  float tone = 1.0 + 0.17 * broad + 0.13 * mid + 0.10 * fine + 0.14 * grain;
  // The darker patches are browner, the paler ones bleached
  vec3 tint = vec3(tone) * (1.0 + (0.12 * broad + 0.06 * mid) * vec3(-0.35, 0.0, 0.9));

  // Stones: at most one to a cell, wholly inside it, thicker on the ground in some places than others
  float seen = noiseSeen(0.05, px);
  if (seen > 0.0) {
    vec2 at = p.xz / ${STONE_CELL.toFixed(3)};
    ivec2 cell = ivec2(floor(at));
    float stony = ${STONE_SHARE.toFixed(3)} * smoothstep(-0.25, 0.35, noiseAt(p / 3.7));
    if (noiseHash(ivec3(cell, 1)) < stony) {
      float r = mix(0.012, 0.045, pow(noiseHash(ivec3(cell, 2)), 3.0));
      float room = 0.5 - 1.4 * r / ${STONE_CELL.toFixed(3)};
      vec2 mid2 = 0.5 + 2.0 * room * (vec2(noiseHash(ivec3(cell, 3)), noiseHash(ivec3(cell, 4))) - 0.5);
      vec2 d = (fract(at) - mid2) * ${STONE_CELL.toFixed(3)};
      // Lit on the side toward the sun, its own small shadow on the other
      vec2 sun = normalize(uStoneSun.xz);
      vec2 shadow = d + 0.55 * r * sun;
      tint *= 1.0 - 0.45 * (1.0 - smoothstep(0.75 * r - px, 1.05 * r + px, length(shadow))) * seen;
      float a = 6.2831853 * noiseHash(ivec3(cell, 5));
      vec2 own = vec2(cos(a) * d.x - sin(a) * d.y, sin(a) * d.x + cos(a) * d.y) * vec2(0.85, 1.2);
      // Not quite round: the outline wavers
      float turn = atan(own.y, own.x), rim = r * (1.0 + 0.10 * sin(3.0 * turn + a) + 0.07 * sin(5.0 * turn + 2.0 * a));
      float inStone = 1.0 - smoothstep(rim - 0.5 * px, rim + 0.5 * px, length(own));
      float grey = mix(0.6, 1.0, noiseHash(ivec3(cell, 6))) * (1.0 + 0.3 * dot(d / r, sun)) * (1.0 + 0.5 * noiseAt(p / 0.011));
      tint = mix(tint, vec3(0.94, 1.0, 1.15) * grey, inStone * seen);
    }
  }
  return tint;
}
`;

/** Give the ground's material its texture; `toSun` is the way to the sun, in three's axes. Call after its other shader additions. */
export function installSand(mat: THREE.Material, toSun: { value: THREE.Vector3 }): void {
  const before = mat.onBeforeCompile, key = mat.customProgramCacheKey();
  mat.onBeforeCompile = (shader, renderer) => {
    before.call(mat, shader, renderer);
    shader.uniforms.uStoneSun = toSun;
    shader.uniforms.uNoise = { value: noiseTexture() };
    const put = (source: string, after: string, text: string): string => {
      if (!source.includes(after)) throw new Error(`View3D: three.js's shader has no ${after} for the sand to follow`);
      return source.replace(after, () => `${after}\n${text}`);
    };
    shader.vertexShader = put(put(shader.vertexShader, '#include <common>', 'varying vec3 vSandWorld;'),
      '#include <project_vertex>', 'vSandWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;');
    shader.fragmentShader = put(put(shader.fragmentShader, '#include <common>', SAND_GLSL),
      '#include <color_fragment>', 'diffuseColor.rgb *= sandTone();');
  };
  mat.customProgramCacheKey = () => `${key}|sand`;
}
