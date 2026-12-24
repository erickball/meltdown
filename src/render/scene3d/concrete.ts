/**
 * What makes concrete look like concrete: the marks of how it was cast.
 *
 * Only view3d.ts imports this (it pulls in three.js).
 *
 * A wall is poured against plywood panels, so its face carries their joints
 * as fine dark lines, each panel's own slightly different tone, and four
 * holes per panel where ties held the two sides of the form together. Every
 * few panels up is a deeper line where one day's pour stopped. Everything
 * cast is blotchy, and the outside of a wall is streaked by rain. A floor or
 * roof is trowelled: blotches only.
 *
 * All of it is worked out in the fragment shader from the point's place in
 * the world, at true size, as a factor on the colour the surface already has
 * (the inside of a room keeps its live fluid colour). Whatever is finer than
 * a pixel fades to its average, so nothing crawls as the camera moves.
 */
import * as THREE from 'three';
import type { Part3D } from './types';

/** A formwork panel, across and up (m): a sheet of plywood on its side. */
const PANEL_W = 2.44, PANEL_H = 1.22;
/** Panels to one pour. */
const POUR_PANELS = 3;

/** Random values on a repeating cube this many points a side: the noise's lattice. Looked up rather than worked out, as working it out made the shader slow to compile. */
const NOISE_N = 32;
let noiseCube: THREE.Data3DTexture | null = null;
function noise(): THREE.Data3DTexture {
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

interface Forms {
  /** Plan point (three x, z) the panels are set out from, and the height they start at. */
  origin: THREE.Vector3;
  /** Panels round an upright cylinder; 0 = flat faces. */
  round: number;
}

function formsOf(part: Part3D, bounds: THREE.Box3): Forms {
  const c = bounds.getCenter(new THREE.Vector3());
  const origin = new THREE.Vector3(c.x, bounds.min.y, c.z);
  if (part.shape !== 'cylinder' || Math.abs(part.axis.z) < 1) return { origin, round: 0 };
  const r = Math.max(part.radius, part.radiusEnd ?? part.radius);
  // Whole panels round it, so they meet; a small pier is cast in one tube, with a single seam
  return { origin, round: Math.max(1, Math.round(2 * Math.PI * r / PANEL_W)) };
}

const CONCRETE_GLSL = `
varying vec3 vCastWorld;
uniform vec3 uFormO;
uniform float uFormRound;
uniform highp sampler3D uCastNoise;
float castHash(ivec3 c) {
  uvec3 v = uvec3(c) * 1664525u + 1013904223u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  v ^= v >> 16u;
  v.x += v.y * v.z;
  return float(v.x >> 8u) / 16777215.0;
}
/** Smooth noise about 0, within +-0.5, one blotch per unit. (The nearest level only: castSeen fades it.) */
float castNoise(vec3 p) {
  vec3 f = fract(p);
  return textureLod(uCastNoise, (floor(p) + 0.5 + f * f * (3.0 - 2.0 * f)) / ${NOISE_N.toFixed(1)}, 0.0).r - 0.5;
}
/** 1 while a thing this size (m) spans a few pixels, 0 once it is under one or two. */
float castSeen(float size, float px) { return 1.0 - smoothstep(0.2, 0.6, px / size); }
/** Share of a pixel px across that a line 2h wide covers, d away from it. */
float castLine(float d, float h, float px) {
  return clamp((min(d + 0.5 * px, h) - max(d - 0.5 * px, -h)) / px, 0.0, 1.0);
}
float castTone(vec3 N, bool weathered) {
  vec3 dx = dFdx(vCastWorld), dy = dFdy(vCastWorld);
  float px = max(max(length(dx), length(dy)), 1e-5);
  vec3 p = vCastWorld;
  float tone = 1.0 + 0.13 * castNoise(p / 3.1) * castSeen(3.1, px) + 0.11 * castNoise(p / 0.63) * castSeen(0.63, px)
    + 0.09 * castNoise(p / 0.09) * castSeen(0.09, px) + 0.10 * castNoise(p / 0.018) * castSeen(0.018, px);
  if (abs(N.y) > 0.5) return tone;

  // Along the wall (u) and up it (v), in metres, and how much of each one pixel spans
  vec3 q = p - uFormO;
  vec3 along = uFormRound > 0.5 ? normalize(vec3(-q.z, 0.0, q.x)) : normalize(vec3(-N.z, 0.0, N.x));
  float w = ${PANEL_W.toFixed(3)}, u = dot(q, along);
  if (uFormRound > 0.5) {
    w = 6.2831853 * length(q.xz) / uFormRound;
    u = (atan(q.z, q.x) / 6.2831853 + 0.5) * uFormRound * w;
  }
  float du = max(abs(dot(dx, along)) + abs(dot(dy, along)), 1e-5), dv = max(abs(dx.y) + abs(dy.y), 1e-5);
  const float h = ${PANEL_H.toFixed(3)};
  vec2 cell = floor(vec2(u / w, q.y / h));
  vec2 at = vec2(u, q.y) - cell * vec2(w, h);
  vec2 edge = min(at, vec2(w, h) - at);
  float shown = castSeen(h, max(du, dv));

  // Each panel's own tone
  tone += 0.06 * (castHash(ivec3(cell, 7)) - 0.5) * shown;
  // The joints, and the stop between two pours
  float pour = mod(floor(q.y / h + 0.5), ${POUR_PANELS.toFixed(1)}) < 0.5 ? 1.0 : 0.0;
  float joint = max(castLine(edge.x, 0.012, du), castLine(edge.y, mix(0.012, 0.03, pour), dv));
  // Paste leaked at the joints leaves a soft darker edge, which is what carries from afar
  float bleed = max(exp(-edge.x / 0.07) * castSeen(0.3, du), exp(-edge.y / 0.07) * castSeen(0.3, dv));
  tone *= 1.0 - (0.34 * joint + 0.06 * bleed) * shown;
  // Tie holes, plugged a little below the face
  vec2 tie = abs(at - 0.5 * vec2(w, h)) - vec2(0.25 * w, 0.25 * h);
  float tiePx = max(du, dv);
  tone *= 1.0 - 0.45 * (1.0 - smoothstep(0.028 - 0.5 * tiePx, 0.028 + 0.5 * tiePx, length(tie))) * castSeen(0.06, tiePx);
  if (weathered) {
    float run = castNoise(vec3(u / 0.35, q.y / 6.0, 3.5)) + 0.6 * castNoise(vec3(u / 0.12, q.y / 3.0, 9.5)) * castSeen(0.12, du);
    tone *= 1.0 - 0.16 * max(run, 0.0) * castSeen(0.35, du);
  }
  return tone;
}
`;

/**
 * Give a concrete part's material its texture. Call after the part's own
 * shader additions, which set the colour this works on. `walls`: the part is
 * a cut shell, whose shader tells its inside (dry) from its outside.
 */
export function installConcrete(mat: THREE.Material, part: Part3D, bounds: THREE.Box3, walls: boolean): void {
  const forms = formsOf(part, bounds);
  const before = mat.onBeforeCompile, key = mat.customProgramCacheKey();
  mat.onBeforeCompile = (shader, renderer) => {
    before.call(mat, shader, renderer);
    shader.uniforms.uFormO = { value: forms.origin };
    shader.uniforms.uFormRound = { value: forms.round };
    shader.uniforms.uCastNoise = { value: noise() };
    const put = (source: string, after: string, text: string): string => {
      if (!source.includes(after)) throw new Error(`View3D: three.js's shader has no ${after} for the concrete to follow`);
      return source.replace(after, () => `${after}\n${text}`);
    };
    shader.vertexShader = put(put(shader.vertexShader, '#include <common>', 'varying vec3 vCastWorld;'),
      '#include <project_vertex>', 'vCastWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;');
    // The declarations go last before main, after the shell shader's own varyings
    shader.fragmentShader = put(put(shader.fragmentShader, '#include <clipping_planes_pars_fragment>', CONCRETE_GLSL),
      '#include <normal_fragment_maps>',
      `diffuseColor.rgb *= castTone(normalize((vec4(normal, 0.0) * viewMatrix).xyz), ${walls ? 'gl_FrontFacing && vPartInside < 0.5' : 'false'});`);
  };
  mat.customProgramCacheKey = () => `${key}|cast${walls ? '-walls' : ''}`;
}
