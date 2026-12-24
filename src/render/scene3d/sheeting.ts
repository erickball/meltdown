/**
 * Profiled steel sheet, as sheds are clad in: upright ribs, lapped every
 * metre or so. Only view3d.ts imports this (it pulls in three.js).
 *
 * A factor on the colour, worked out in the fragment shader from the point's
 * place along the wall and faded out before it is finer than a pixel.
 */
import * as THREE from 'three';

/** Between ribs, and between the laps of two sheets (m). */
const RIB = 0.25, SHEET = 1.0;

const SHEET_GLSL = `
varying vec3 vSheetWorld;
float sheetTone(vec3 N) {
  vec3 along = abs(N.y) > 0.5 ? vec3(1.0, 0.0, 0.0) : normalize(vec3(-N.z, 0.0, N.x));
  float u = dot(vSheetWorld, along), px = max(fwidth(u), 1e-5);
  float ribs = smoothstep(0.55, 0.95, abs(2.0 * fract(u / ${RIB.toFixed(2)}) - 1.0)) - 0.25;
  float lap = 1.0 - smoothstep(0.004, 0.012 + px, abs(fract(u / ${SHEET.toFixed(2)} + 0.5) - 0.5) * ${SHEET.toFixed(2)});
  return 1.0 - 0.22 * ribs * (1.0 - smoothstep(0.15, 0.5, px / ${RIB.toFixed(2)})) - 0.25 * lap * (1.0 - smoothstep(0.05, 0.25, px / ${SHEET.toFixed(2)}));
}
`;

export function installSheeting(mat: THREE.Material): void {
  const before = mat.onBeforeCompile, key = mat.customProgramCacheKey();
  mat.onBeforeCompile = (shader, renderer) => {
    before.call(mat, shader, renderer);
    const put = (source: string, after: string, text: string): string => {
      if (!source.includes(after)) throw new Error(`View3D: three.js's shader has no ${after} for the sheeting to follow`);
      return source.replace(after, () => `${after}\n${text}`);
    };
    shader.vertexShader = put(put(shader.vertexShader, '#include <common>', 'varying vec3 vSheetWorld;'),
      '#include <project_vertex>', 'vSheetWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;');
    shader.fragmentShader = put(put(shader.fragmentShader, '#include <common>', SHEET_GLSL),
      '#include <normal_fragment_maps>', 'diffuseColor.rgb *= sheetTone(normalize((vec4(normal, 0.0) * viewMatrix).xyz));');
  };
  mat.customProgramCacheKey = () => `${key}|sheet`;
}
