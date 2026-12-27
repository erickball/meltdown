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
 * seen through it (its walls, the racks) takes on the water's colour with the
 * length of water it is seen through, from above or through a cut wall
 * (installImmersion). Where it boils the vapour in it makes it milky, bubbles
 * climb through it, and its surface is a foam.
 *
 * A STREAM over the ground is thin and streaked with broken water that goes
 * along with it.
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

/** Bubbles about `size` m across that fill `share` of a plane, at q (m) in it: how bright a bubble shows there. */
const BUBBLES_GLSL = `
float bubbleHash(vec2 c) { return fract(sin(dot(c, vec2(127.1, 311.7))) * 43758.5453); }
float bubbleAt(vec2 q, float size, float share) {
  float cell = 1.6 * size;
  // Each row set along by its own amount, so they stand in no lattice
  q.x += cell * 7.0 * bubbleHash(vec2(floor(q.y / cell), 3.3));
  vec2 c = floor(q / cell);
  float here = bubbleHash(c);
  if (here > 1.8 * share) return 0.0;
  float r = 0.5 * size * (0.3 + 0.7 * bubbleHash(c + 17.3));
  vec2 room = vec2(0.5 * cell - r);
  vec2 d = q - (c + 0.5) * cell - (2.0 * vec2(bubbleHash(c + 5.1), bubbleHash(c + 9.7)) - 1.0) * room;
  float x = length(d) / r, soft = clamp(fwidth(x), 0.02, 1.0);
  // A bright rim round a paler middle, and the light it catches at the top
  return (1.0 - smoothstep(1.0 - soft, 1.0 + soft, x)) * (0.35 + 0.65 * smoothstep(0.5, 0.95, x) + 0.5 * (1.0 - smoothstep(0.1, 0.35, length(d / r - vec2(-0.3, 0.4)))));
}
`;

/** ...a pool's. `wet`: its own water, as the parts in it know it. */
export function installPool(mat: THREE.MeshStandardMaterial, clock: WaterClock, wet: Immersion): void {
  // (a sheet of the legend's deep blue over pale concrete looks violet: it is seen through, so it takes the tint thin water has)
  install(mat, clock, 'pool', `uniform vec2 uWetVoid;\nuniform float uWetSplit;\nuniform float uWetY;\n${BUBBLES_GLSL}`, `diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.05, 0.27, 0.36), 0.75);
diffuseColor.a = mix(diffuseColor.a, 1.0, 0.25);
{
  // Foam: as much of it as there is vapour coming up through the surface, each patch of bubbles there a moment
  float beat = floor(uWaterTime * 3.0), turn = fract(uWaterTime * 3.0);
  vec2 p = vWaterWorld.xz, on = vec2(3.7, 1.9);
  float now = bubbleAt(p + on * mod(beat, 61.0), 0.34, 0.5) + bubbleAt(p + 7.0 + on * mod(beat, 53.0), 0.17, 0.5);
  float next = bubbleAt(p + on * mod(beat + 1.0, 61.0), 0.34, 0.5) + bubbleAt(p + 7.0 + on * mod(beat + 1.0, 53.0), 0.17, 0.5);
  float patchy = 0.5 + 0.9 * noiseAt(vec3(p / 0.9, 0.7 * uWaterTime)) + 0.6 * noiseAt(vec3(p / 0.3, 1.3 * uWaterTime));
  float froth = clamp(0.35 + 0.8 * (patchy - 0.5) + 0.6 * mix(now, next, turn), 0.0, 1.0);
  diffuseColor.rgb = mix(diffuseColor.rgb, mix(vec3(0.42, 0.56, 0.61), vec3(0.93, 0.96, 0.97), froth), foaming);
  diffuseColor.a = mix(diffuseColor.a, 0.97, foaming);
}`,
    `float wpx = waterPx(); float foaming = smoothstep(0.0, ${FOAM_VOID.toFixed(3)}, uWetSplit < uWetY - 0.01 ? uWetVoid.y : uWetVoid.x);
vec2 slope = waveTrain(vWaterWorld.xz, 1.1, 0.035, vec2(0.8, 0.6), 0.12, wpx) + waveTrain(vWaterWorld.xz, 0.37, 0.03, vec2(-0.5, 0.87), 0.09, wpx);
// Boiling, it heaves
if (foaming > 0.0) slope += foaming * (waveTrain(vWaterWorld.xz, 0.8, 0.5, vec2(0.6, -0.8), 0.7, wpx) + waveTrain(vWaterWorld.xz, 0.45, 0.4, vec2(-0.9, 0.44), 0.6, wpx));`,
    // Light goes about in foam, so its shaded side is white too
    'roughnessFactor = mix(roughnessFactor, 0.85, foaming);\ntotalEmissiveRadiance += 0.32 * foaming * diffuseColor.rgb;', wet);
}

/** Vapour share under a boiling pool's surface at which its foam is all there is to see. */
export const FOAM_VOID = 0.22;

/** How far along itself a stream has gone (m). */
export interface StreamFlow { uGone: { value: number } }
/** Per vertex of a stream: m along it, -1 to 1 across it, m across it, and how much of it there is (0 to 1). */
export const STREAM_ATTR = 'aStream';

/** Make a material a stream's. */
export function installStream(mat: THREE.MeshStandardMaterial, flow: StreamFlow): void {
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uGone = flow.uGone;
    shader.uniforms.uNoise = { value: noiseTexture() };
    shader.vertexShader = put(put(shader.vertexShader, '#include <common>', `attribute vec4 ${STREAM_ATTR};\nvarying vec4 vStream;`),
      '#include <project_vertex>', `vStream = ${STREAM_ATTR};`);
    let f = put(shader.fragmentShader, '#include <common>', `${NOISE_GLSL}\nuniform float uGone;\nvarying vec4 vStream;`);
    f = put(f, '#include <color_fragment>', `
float sx = vStream.x, sy = vStream.z;
float spx = max(max(length(dFdx(vStream.xz)), length(dFdy(vStream.xz))), 1e-5);
// The middle runs ahead of the edges; its bed (ragged edge) stays where it is
float edge = abs(vStream.y) + 0.45 * noiseAt(vec3(sx / 1.3, sy / 0.8, 2.5)) + 0.25 * noiseAt(vec3(sx / 0.4, sy / 0.3, 6.5));
float body = 1.0 - smoothstep(0.55, 0.9, edge);
float gone = sx - uGone;
float streak = noiseAt(vec3(gone / 1.4, sy / 0.22, 0.5)) + 0.7 * noiseAt(vec3(gone / 0.5, sy / 0.10, 4.5)) * noiseSeen(0.1, spx);
float broken = smoothstep(0.12, 0.5, streak + 0.25 * noiseAt(vec3(gone / 4.0, sy / 1.5, 8.5))) + 0.5 * smoothstep(0.3, 0.6, edge) * smoothstep(0.0, 0.3, streak);
diffuseColor.rgb = mix(vec3(0.07, 0.24, 0.32), vec3(0.82, 0.88, 0.90), clamp(broken, 0.0, 1.0));
diffuseColor.a = body * vStream.w * mix(0.62, 0.92, clamp(broken, 0.0, 1.0));`);
    f = put(f, '#include <normal_fragment_maps>', `{
  vec2 g = vec2(dFdx(streak), dFdy(streak));
  normal = normalize(normal - 0.12 * vec3(g / spx, 0.0) * 0.1);
}`);
    shader.fragmentShader = f;
  };
  mat.customProgramCacheKey = () => 'scene3d-stream';
}

/** ...standing water's. Its geometry carries BED_ATTR. */
export function installPuddle(mat: THREE.MeshStandardMaterial, clock: WaterClock): void {
  install(mat, clock, 'puddle', 'varying float vWaterBed;\n', `float depth = vWaterWorld.y - vWaterBed;
diffuseColor.rgb = mix(vec3(0.05, 0.27, 0.42), diffuseColor.rgb, 1.0 - exp(-max(depth, 0.0) / 0.8));
diffuseColor.a = smoothstep(0.0, 0.03, depth) * max(0.82, 1.0 - exp(-max(depth, 0.0) / 0.7));`,
    'float wpx = waterPx(); vec2 slope = waveTrain(vWaterWorld.xz, 1.7, 0.03, vec2(0.8, 0.6), 0.15, wpx) + waveTrain(vWaterWorld.xz, 0.5, 0.03, vec2(-0.5, 0.87), 0.1, wpx);',
    '');
}

function install(mat: THREE.MeshStandardMaterial, clock: WaterClock, kind: 'sea' | 'pool' | 'puddle', extra: string, colour: string, slope: string, finish: string, more?: object): void {
  const before = mat.onBeforeCompile, key = mat.customProgramCacheKey();
  mat.onBeforeCompile = (shader, renderer) => {
    before.call(mat, shader, renderer);
    shader.uniforms.uWaterTime = clock.uWaterTime;
    shader.uniforms.uNoise = { value: noiseTexture() };
    Object.assign(shader.uniforms, more);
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

/**
 * The water a part may be in: its live height, its floor and its plan (three's
 * x0, z0, x1, z1); and the share of it that is vapour, below the height
 * uWetSplit (x) and above it (y).
 */
export interface Immersion {
  uWetY: { value: number }; uWetFloor: { value: number }; uWetPlan: { value: THREE.Vector4 };
  uWetSplit: { value: number }; uWetVoid: { value: THREE.Vector2 };
}

/** Below this there is no water. */
const DRY = -1e30;

export function immersion(plan: THREE.Vector4, floor: number): Immersion {
  return { uWetY: { value: DRY }, uWetFloor: { value: floor }, uWetPlan: { value: plan }, uWetSplit: { value: DRY }, uWetVoid: { value: new THREE.Vector2() } };
}

/**
 * Show a part through the water between it and the eye: less of it the longer
 * the way through (red goes first, as it does in water), and more of the
 * water's own light. Vapour in it scatters far more, and white.
 */
export function installImmersion(mat: THREE.MeshStandardMaterial, wet: Immersion, clock: WaterClock): void {
  const before = mat.onBeforeCompile, key = mat.customProgramCacheKey();
  mat.onBeforeCompile = (shader, renderer) => {
    before.call(mat, shader, renderer);
    Object.assign(shader.uniforms, wet);
    shader.uniforms.uWetTime = clock.uWaterTime;
    shader.vertexShader = put(put(shader.vertexShader, '#include <common>', 'varying vec3 vWetWorld;'),
      '#include <project_vertex>', 'vWetWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;');
    shader.fragmentShader = put(put(put(shader.fragmentShader, '#include <common>',
      `varying vec3 vWetWorld;\nuniform float uWetY;\nuniform float uWetFloor;\nuniform vec4 uWetPlan;\nuniform float uWetSplit;\nuniform vec2 uWetVoid;\nuniform float uWetTime;
${BUBBLES_GLSL}
/** Where the line from the eye to here is in the water between two heights: shares of the way (x to y, none if x >= y). */
vec2 wetSpan(vec3 way, float lo, float hi) {
  vec3 inv = 1.0 / mix(way, vec3(1e-6), lessThan(abs(way), vec3(1e-6)));
  vec3 a = (vec3(uWetPlan.x, lo, uWetPlan.y) - cameraPosition) * inv, b = (vec3(uWetPlan.z, hi, uWetPlan.w) - cameraPosition) * inv;
  vec3 near = min(a, b), far = max(a, b);
  return vec2(max(max(near.x, near.y), max(near.z, 0.0)), min(min(far.x, far.y), min(far.z, 1.0)));
}`),
      '#include <lights_physical_fragment>', `{
  // The light that gets down to it
  vec2 in0 = vWetWorld.xz - uWetPlan.xy, in1 = uWetPlan.zw - vWetWorld.xz;
  float down = uWetY - vWetWorld.y;
  if (down > 0.0 && min(min(in0.x, in0.y), min(in1.x, in1.y)) > -0.02) {
    diffuseColor.rgb *= exp(-down * vec3(0.10, 0.03, 0.016));
    // Light scattered in the water reaches where the sun does not
    totalEmissiveRadiance += diffuseColor.rgb * 0.45 * (1.0 - exp(-0.8 * down));
  }
}`, true), '#include <opaque_fragment>', `if (uWetY > uWetFloor) {
  vec3 way = vWetWorld - cameraPosition;
  float far = length(way), split = clamp(uWetSplit, uWetFloor, uWetY);
  vec2 all = wetSpan(way, uWetFloor, uWetY), low = wetSpan(way, uWetFloor, split), high = wetSpan(way, split, uWetY);
  float through = far * max(all.y - all.x, 0.0);
  float vapour = far * (max(low.y - low.x, 0.0) * uWetVoid.x + max(high.y - high.x, 0.0) * uWetVoid.y);
  if (through > 0.0) {
    vec3 water = through * vec3(0.26, 0.115, 0.085);
    float milk = 2.6 * vapour;
    vec3 seen = exp(-water - milk);
    vec3 own = mix(vec3(0.020, 0.115, 0.165), vec3(0.42, 0.53, 0.57), milk / (milk + water.g + 1e-6));
    outgoingLight = outgoingLight * seen + own * (1.0 - seen);
    // Bubbles climbing, at three depths into it from where the eye enters
    // laid out on planes along the face it enters by, the top or a side
    vec3 door = cameraPosition + way * all.x;
    bool down1 = uWetY - door.y < 0.01;
    bool eastWest = min(door.x - uWetPlan.x, uWetPlan.z - door.x) < min(door.z - uWetPlan.y, uWetPlan.w - door.z);
    for (int i = 0; i < 3; i++) {
      float in1 = all.x + (0.05 + 0.45 * float(i)) / far;
      if (in1 > all.y) break;
      vec3 p = cameraPosition + way * in1;
      float share = p.y < split ? uWetVoid.x : uWetVoid.y;
      if (share <= 0.0) continue;
      // (each depth at its own size and speed)
      float size = 0.13 + 0.06 * float(i), side = eastWest ? p.z : p.x;
      vec2 q = vec2(side + 3.1 * float(i), p.y - (0.45 + 0.12 * float(i)) * uWetTime);
      if (down1) q = p.xz + 3.1 * float(i);
      float b = bubbleAt(q, size, share) + 0.7 * bubbleAt(q + 5.0, 0.5 * size, share);
      outgoingLight = mix(outgoingLight, vec3(0.78, 0.86, 0.89), min(1.0, 0.75 * b) * exp(-0.5 * float(i)));
    }
  }
}`, true);
  };
  mat.customProgramCacheKey = () => `${key}|wet`;
}
