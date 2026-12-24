/**
 * The desert ground's texture: broad patches of paler and browner sand,
 * blotches within them, and close up its grain. (No stones: painted on, they
 * came and went with the viewing angle.)
 *
 * Only view3d.ts imports this (it pulls in three.js).
 *
 * Worked out in the fragment shader from the point's place in the world, as
 * a factor on the colour the ground already has (terrain keeps its tint by
 * height). Each size of mark fades out before it is finer than a pixel.
 */
import * as THREE from 'three';
import { NOISE_GLSL, noiseTexture } from './noise';

const SAND_GLSL = `${NOISE_GLSL}
varying vec3 vSandWorld;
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
  return vec3(tone) * (1.0 + (0.12 * broad + 0.06 * mid) * vec3(-0.35, 0.0, 0.9));
}
`;

/** Give the ground's material its texture. Call after its other shader additions. */
export function installSand(mat: THREE.Material): void {
  const before = mat.onBeforeCompile, key = mat.customProgramCacheKey();
  mat.onBeforeCompile = (shader, renderer) => {
    before.call(mat, shader, renderer);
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
