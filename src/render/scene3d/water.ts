/**
 * Open water: the sea and a pool.
 *
 * Only view3d.ts imports this (it pulls in three.js).
 *
 * THE SEA is a sheet at the water body's live height that knows, at each of
 * its points, how high the ground under it stands. From the depth of water
 * there it is clear at the edge and deep blue offshore, breaks in lines of
 * foam where it shoals and washes up and down the beach. Its waves are a
 * tilt of the surface that lights it, not a shape. Where they are finer than
 * a pixel they are left out and the surface made rougher instead, which is
 * what a far sea looks like.
 *
 * A POOL is still and clear: a faint sheet with a ripple on it, and what is
 * under it (its walls, the racks) takes on the water's colour with depth
 * (installImmersion).
 *
 * STANDING WATER on the ground (a leak's puddle, what a wave leaves) is
 * still: thin at its edge, dark where it is deep.
 *
 * The water moves while the plant's clock does, as the rotors do.
 */
import * as THREE from 'three';
import { NOISE_GLSL, noiseTexture } from './noise';

/** Shared by all water: seconds the water has been moving. */
export interface WaterClock { uWaterTime: { value: number } }

/** Per vertex of a sea or a puddle: the height of the ground under it. */
export const BED_ATTR = 'aBed';

const WAVES_GLSL = `${NOISE_GLSL}
varying vec3 vWaterWorld;
uniform float uWaterTime;
float gWaveLost = 0.0;   // how much of the waves is finer than a pixel
/** Slope of waves about 'size' m long and 'steep' steep that run along 'dir' at 'speed' m/s. */
vec2 waveTrain(vec2 p, float size, float steep, vec2 dir, float speed, float px) {
  float seen = noiseSeen(size, px);
  gWaveLost += steep * (1.0 - seen);
  if (seen <= 0.0) return vec2(0.0);
  vec2 q = (p - dir * speed * uWaterTime) / size;
  // Crests are longer than waves are: stretched across the way they run
  q = vec2(dot(q, dir), 0.45 * dot(q, vec2(-dir.y, dir.x)));
  float w = 0.13 * uWaterTime * speed / size + size, e = 0.2;
  float h = noiseAt(vec3(q, w));
  vec2 g = vec2(noiseAt(vec3(q.x + e, q.y, w)) - h, 0.45 * (noiseAt(vec3(q.x, q.y + e, w)) - h)) / e;
  return steep * seen * (g.x * dir + g.y * vec2(-dir.y, dir.x));
}
float waterPx() { return max(max(length(dFdx(vWaterWorld)), length(dFdy(vWaterWorld))), 1e-5); }
`;

const SEA_GLSL = `
varying float vWaterBed;
/** Colour (rgb) and how much it hides of what is under it (a), of the sea 'deep' in colour offshore. */
vec4 seaLook(vec3 deep) {
  vec2 p = vWaterWorld.xz;
  float px = waterPx(), t = uWaterTime;
  float depth = vWaterWorld.y - vWaterBed;
  // The wash runs a little up the beach and back
  float wash = 0.10 * sin(0.55 * t + 5.0 * noiseAt(vec3(p / 31.0, 2.5))) + 0.05;
  float d = depth + wash;
  vec3 V = normalize(cameraPosition - vWaterWorld);
  float path = max(depth, 0.0) * (1.0 + 1.0 / max(V.y, 0.25)) * 0.5;
  // Patches of wind and of current
  float patchy = noiseAt(vec3(p / 190.0, 0.01 * t)) + 0.6 * noiseAt(vec3(p / 57.0, 4.0 + 0.02 * t)) * noiseSeen(57.0, px);
  vec3 shoal = vec3(0.035, 0.24, 0.26);
  vec3 c = mix(shoal, deep, 1.0 - exp(-max(depth, 0.0) / 3.2)) * (1.0 + 0.35 * patchy);
  float hides = 1.0 - exp(-path / 1.6);
  // Breakers: crests that follow the lines of depth and run in, ragged along their length
  float ragged = noiseAt(vec3(p / 17.0, 0.05 * t)) + 0.5 * noiseAt(vec3(p / 5.0, 7.0 + 0.1 * t));
  float lace = 0.5 + noiseAt(vec3(p / 1.1, 0.35 * t)) + 0.6 * noiseAt(vec3(p / 0.35, 0.5 * t)) * noiseSeen(0.35, px);
  float crest = fract(1.25 * depth + 0.09 * t + 0.7 * ragged);
  float breaking = smoothstep(0.45, 0.93, crest) * (1.0 - smoothstep(0.95, 1.0, crest)) * smoothstep(-0.25, 0.25, ragged + 0.5 * noiseAt(vec3(p / 41.0, 0.08 * t))) * smoothstep(0.1, 0.5, depth) * (1.0 - smoothstep(1.3, 2.4, depth + 1.2 * ragged));
  float edge = 1.0 - smoothstep(0.05, 0.42, d + 0.25 * ragged);
  // Thick foam is whole, thin foam a lace of it
  float thick = max(breaking, 0.8 * edge);
  float foam = mix(0.8 * thick, smoothstep(0.75, 1.15, thick + 0.75 * lace), noiseSeen(1.1, px)) * smoothstep(0.0, 0.15, thick);
  c = mix(c, vec3(0.86, 0.90, 0.90), foam);
  return vec4(c, max(hides, 0.9 * foam) * smoothstep(-0.02, 0.04, d));
}
vec2 seaSlope() {
  vec2 p = vWaterWorld.xz;
  float px = waterPx(), depth = max(vWaterWorld.y - vWaterBed, 0.0);
  // Waves die down into the shallows; they run in from the open sea to the east, each size a little off the others
  float all = mix(0.35, 1.0, smoothstep(0.0, 4.0, depth));
  vec2 s = waveTrain(p, 23.0, 0.20, vec2(-0.97, 0.24), 4.2, px) + waveTrain(p, 8.5, 0.24, vec2(-0.92, -0.39), 2.8, px)
    + waveTrain(p, 2.9, 0.24, vec2(-0.80, 0.60), 1.6, px) + waveTrain(p, 0.8, 0.20, vec2(-0.99, -0.14), 0.9, px);
  return all * s;
}
`;

const put = (source: string, at: string, text: string, before = false): string => {
  if (!source.includes(at)) throw new Error(`View3D: three.js's shader has no ${at} for the water to follow`);
  return source.replace(at, () => before ? `${text}\n${at}` : `${at}\n${text}`);
};

/** Make a material the sea's. Its geometry carries BED_ATTR. Call before installSunShade. */
export function installSea(mat: THREE.MeshStandardMaterial, clock: WaterClock): void {
  install(mat, clock, 'sea', SEA_GLSL, 'vec4 look = seaLook(diffuseColor.rgb);\ndiffuseColor = vec4(look.rgb, look.a);',
    'vec2 slope = seaSlope();', 'roughnessFactor = min(0.13 + 0.5 * gWaveLost, 0.42);');
}

/** ...a pool's. */
export function installPool(mat: THREE.MeshStandardMaterial, clock: WaterClock): void {
  // (a sheet of the legend's deep blue over pale concrete looks violet: it is seen through, so it takes the tint thin water has)
  install(mat, clock, 'pool', '', 'diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.05, 0.27, 0.36), 0.75);',
    'float wpx = waterPx(); vec2 slope = waveTrain(vWaterWorld.xz, 1.1, 0.035, vec2(0.8, 0.6), 0.12, wpx) + waveTrain(vWaterWorld.xz, 0.37, 0.03, vec2(-0.5, 0.87), 0.09, wpx);',
    '');
}

/** ...standing water's. Its geometry carries BED_ATTR. */
export function installPuddle(mat: THREE.MeshStandardMaterial, clock: WaterClock): void {
  install(mat, clock, 'puddle', 'varying float vWaterBed;\n', `float depth = vWaterWorld.y - vWaterBed;
diffuseColor.rgb = mix(vec3(0.05, 0.27, 0.42), diffuseColor.rgb, 1.0 - exp(-max(depth, 0.0) / 0.8));
diffuseColor.a = smoothstep(0.0, 0.03, depth) * max(0.82, 1.0 - exp(-max(depth, 0.0) / 0.7));`,
    'float wpx = waterPx(); vec2 slope = waveTrain(vWaterWorld.xz, 1.7, 0.03, vec2(0.8, 0.6), 0.15, wpx) + waveTrain(vWaterWorld.xz, 0.5, 0.03, vec2(-0.5, 0.87), 0.1, wpx);',
    '');
}

function install(mat: THREE.MeshStandardMaterial, clock: WaterClock, kind: 'sea' | 'pool' | 'puddle', extra: string, colour: string, slope: string, finish: string): void {
  const before = mat.onBeforeCompile, key = mat.customProgramCacheKey();
  mat.onBeforeCompile = (shader, renderer) => {
    before.call(mat, shader, renderer);
    shader.uniforms.uWaterTime = clock.uWaterTime;
    shader.uniforms.uNoise = { value: noiseTexture() };
    const bed = kind !== 'pool';
    shader.vertexShader = put(put(shader.vertexShader, '#include <common>',
      `varying vec3 vWaterWorld;${bed ? `\nattribute float ${BED_ATTR};\nvarying float vWaterBed;` : ''}`),
      '#include <project_vertex>', `vWaterWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;${bed ? `\nvWaterBed = ${BED_ATTR};` : ''}`);
    let f = put(shader.fragmentShader, '#include <common>', WAVES_GLSL + extra);
    // The slope first: it finds how much of the waves is lost, which the finish wants
    f = put(f, '#include <color_fragment>', `${slope}\n${colour}`);
    f = put(f, '#include <roughnessmap_fragment>', finish);
    f = put(f, '#include <normal_fragment_maps>',
      `{
  vec3 N = normalize(vec3(-slope.x, 1.0, -slope.y)), V = normalize(cameraPosition - vWaterWorld);
  // Seen low, the far side of a wave would mirror the ground's half of the sky picture: what it mirrors there is the next wave, and that the sky
  vec3 R = reflect(-V, N);
  if (V.y > 0.0 && R.y < 0.06) { R.y = 0.06; N = normalize(normalize(R) + V); }
  normal = normalize((viewMatrix * vec4(N, 0.0)).xyz);
}`);
    shader.fragmentShader = f;
  };
  mat.customProgramCacheKey = () => `${key}|water-${kind}`;
}

/** The water a part may be under: its live height, its colour and its plan (three's x0, z0, x1, z1). */
export interface Immersion { uWetY: { value: number }; uWetColour: { value: THREE.Color }; uWetPlan: { value: THREE.Vector4 } }

/** Below this there is no water. */
const DRY = -1e30;

export function immersion(plan: THREE.Vector4): Immersion {
  return { uWetY: { value: DRY }, uWetColour: { value: new THREE.Color() }, uWetPlan: { value: plan } };
}

/** Tint what of a part lies under the water, more the deeper it is: red goes first, as it does in water. */
export function installImmersion(mat: THREE.MeshStandardMaterial, wet: Immersion): void {
  const before = mat.onBeforeCompile, key = mat.customProgramCacheKey();
  mat.onBeforeCompile = (shader, renderer) => {
    before.call(mat, shader, renderer);
    Object.assign(shader.uniforms, wet);
    shader.vertexShader = put(put(shader.vertexShader, '#include <common>', 'varying vec3 vWetWorld;'),
      '#include <project_vertex>', 'vWetWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;');
    shader.fragmentShader = put(put(shader.fragmentShader, '#include <common>',
      'varying vec3 vWetWorld;\nuniform float uWetY;\nuniform vec3 uWetColour;\nuniform vec4 uWetPlan;'),
      '#include <lights_physical_fragment>', `{
  vec2 in0 = vWetWorld.xz - uWetPlan.xy, in1 = uWetPlan.zw - vWetWorld.xz;
  float down = uWetY - vWetWorld.y;
  if (down > 0.0 && min(min(in0.x, in0.y), min(in1.x, in1.y)) > -0.02) {
    vec3 through = exp(-down * vec3(0.115, 0.03, 0.016));
    diffuseColor.rgb = diffuseColor.rgb * through + uWetColour * 0.22 * (1.0 - through.r);
    // Light scattered in the water reaches where the sun does not
    totalEmissiveRadiance += diffuseColor.rgb * 0.45 * (1.0 - exp(-0.8 * down));
  }
}`, true);
  };
  mat.customProgramCacheKey = () => `${key}|wet`;
}
