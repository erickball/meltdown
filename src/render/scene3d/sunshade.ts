/**
 * Where the sun's shadows fall.
 *
 * Only view3d.ts imports this (it pulls in three.js).
 *
 * The cutaway opens a shell for the camera, not for the sun. So out in the
 * open a building's shadow is that of the closed building, whatever stands
 * in it and wherever the wedge points; and what stands in a room shades that
 * room and nothing else - not the ground outside, the next room or the
 * building next door. Inside a vessel or a casing there is no sun at all to
 * be shaded from: it is lit evenly, and picture.ts's contact shading does the
 * rest.
 *
 * That takes two shadow maps of the one sun:
 *  - outdoors: everything casts, every shell closed. What a shell holds
 *    casts too, but its shadow lies wholly inside the shell's own.
 *  - indoors: the same without the buildings' walls, floors and roofs.
 *
 * three.js draws one map per light, so the second belongs to a second light
 * of no brightness that stands where the sun does. Each surface decides by
 * its place in the world which map to read (SHADE_GLSL).
 *
 * A point in a room is shaded when something stands between it and where its
 * ray to the sun leaves the room. The map says whether anything at all
 * stands sunward of a point; asked again for the leaving point, it says
 * whether that thing is outside the room, and then it does not count. Both
 * points are on one ray, so they read the same texels and differ in depth
 * alone. (Where one thing outside the room and another in it are on the same
 * ray the map knows only the outer one, and the point is lit.)
 */
import * as THREE from 'three';
import type { Part3D } from './types';

/** A surface lying in a room's floor or ceiling plane counts as in the room (m). */
const FLOOR_SLOP = 0.05;
/** Kept in from a room's outside face, where the building next door may begin (m). */
const FACE_SLOP = 0.02;

/** The walled rooms of the scene, in three's axes. */
export interface Rooms {
  /** Centre x, z and half extents across them (before the turn), wall included. */
  plan: THREE.Vector4[];
  /** Bottom, top, cos and sin of the turn. */
  span: THREE.Vector4[];
  round: number[];
}

export function roomsOf(parts: Part3D[]): Rooms {
  const rooms: Rooms = { plan: [], span: [], round: [] };
  // A lost floor adds no room: every material's shader is written for the number there are
  const opened = new Map(parts.flatMap(p => p.roomBelow === undefined ? [] : [[p.roomBelow, p] as const]));
  for (const p of parts) {
    if (!p.building || p.solid || p.roomBelow !== undefined) continue;
    const gone = opened.get(p.id);
    const up = !gone ? 0 : gone.shape === 'box' ? gone.size.z : gone.shape === 'cylinder' ? gone.length : 0;
    if (p.shape === 'box') {
      const yaw = p.yaw ?? 0;
      rooms.plan.push(new THREE.Vector4(p.center.x, -p.center.y, p.size.x / 2 - FACE_SLOP, p.size.y / 2 - FACE_SLOP));
      rooms.span.push(new THREE.Vector4(p.center.z - p.size.z / 2 - FLOOR_SLOP, p.center.z + p.size.z / 2 + up + FLOOR_SLOP, Math.cos(yaw), Math.sin(yaw)));
      rooms.round.push(0);
    } else if (p.shape === 'cylinder' && p.axis.z === 1) {
      const r = Math.max(p.radius, p.radiusEnd ?? p.radius) - FACE_SLOP;
      // A domed roof is part of the room's own wall: the room goes up into it
      const top = p.base.z + p.length + (p.capEnd === 'dome' ? p.radius / 2 : 0) + up;
      rooms.plan.push(new THREE.Vector4(p.base.x, -p.base.y, r, r));
      rooms.span.push(new THREE.Vector4(p.base.z - FLOOR_SLOP, top + FLOOR_SLOP, 1, 0));
      rooms.round.push(1);
    } else {
      throw new Error(`View3D: building part ${p.id} is neither an upright cylinder nor a box, so the room in it is unknown`);
    }
  }
  return rooms;
}

export interface SunShade {
  rooms: Rooms;
  uToSun: { value: THREE.Vector3 };
  /** Depth in the shadow maps per metre toward the sun. */
  uSunDepthPerM: { value: number };
}

/**
 * What the material is on, as far as its shade goes:
 *  - plain: by its place;
 *  - vessel: a cut shell, by its place outside and unshaded on its inside;
 *  - wall: a building's wall, outdoors outside and by its place on its inside.
 * The last two need the shell shader's vPartInside.
 */
export type ShadeKind = 'plain' | 'vessel' | 'wall';

const DIR_SHADOW_LINE = /directLight\.color \*= [^;]*directionalShadowMap\[ i \][^;]*;/;

function patched(source: string, find: string | RegExp, to: string, what: string): string {
  const out = source.replace(find, () => to);
  if (out === source) throw new Error(`View3D: three.js's ${what} is not as the shadow shader expects it`);
  return out;
}

const mapGlsl = (k: number, coord: string) => `getShadow(directionalShadowMap[${k}], directionalLightShadows[${k}].shadowMapSize, `
  + `directionalLightShadows[${k}].shadowIntensity, directionalLightShadows[${k}].shadowBias, directionalLightShadows[${k}].shadowRadius, ${coord})`;

function shadeGlsl(n: number, kind: ShadeKind): string {
  const outside = 'gl_FrontFacing && vPartInside < 0.5';
  return `
varying vec3 vSunWorld;
uniform vec3 uToSun;
uniform float uSunDepthPerM;
${n > 0 ? `uniform vec4 uRoomPlan[${n}]; uniform vec4 uRoomSpan[${n}]; uniform float uRoomRound[${n}];` : ''}
/** How far toward the sun the room round this point reaches (m); under 0 outdoors. */
float roomReach(vec3 p) {
  float reach = -1.0;
${n > 0 ? `  for (int i = 0; i < ${n}; i++) {
    vec4 plan = uRoomPlan[i], span = uRoomSpan[i];
    if (p.y < span.x || p.y > span.y) continue;
    vec2 q = p.xz - plan.xy, l = uToSun.xz;
    // The room's own axes (plan z runs the other way from model y)
    q = vec2(span.z * q.x - span.w * q.y, span.w * q.x + span.z * q.y);
    l = vec2(span.z * l.x - span.w * l.y, span.w * l.x + span.z * l.y);
    float side;
    if (uRoomRound[i] > 0.5) {
      float c = dot(q, q) - plan.z * plan.z;
      if (c > 0.0) continue;
      float a = dot(l, l), b = dot(q, l);
      side = (sqrt(b * b - a * c) - b) / a;
    } else {
      if (abs(q.x) > plan.z || abs(q.y) > plan.w) continue;
      vec2 t = (plan.zw - q * sign(l)) / max(abs(l), vec2(1e-9));
      side = min(t.x, t.y);
    }
    reach = min(side, (span.y - p.y) / uToSun.y);
    break;
  }
` : ''}  return reach;
}
float sunShade() {
  float lit = 1.0;
  if (${kind === 'vessel' ? outside : 'true'}) {
    float reach = ${kind === 'wall' ? `${outside} ? -1.0 : ` : ''}roomReach(vSunWorld);
    if (reach < 0.0) {
      lit = ${mapGlsl(0, 'vDirectionalShadowCoord[0]')};
    } else {
      vec4 leaving = vDirectionalShadowCoord[1];
      leaving.z -= reach * uSunDepthPerM * leaving.w;
      lit = min(1.0, ${mapGlsl(1, 'vDirectionalShadowCoord[1]')} + 1.0 - ${mapGlsl(1, 'leaving')});
    }
  }
  return lit;
}
`;
}

/** Make a material read its shade as above. Call after any other shader additions: it adds to them. */
export function installSunShade(mat: THREE.Material, shade: SunShade, kind: ShadeKind): void {
  const n = shade.rooms.plan.length;
  const before = mat.onBeforeCompile, key = mat.customProgramCacheKey();
  mat.onBeforeCompile = (shader, renderer) => {
    before.call(mat, shader, renderer);
    shader.uniforms.uToSun = shade.uToSun;
    shader.uniforms.uSunDepthPerM = shade.uSunDepthPerM;
    if (n > 0) {
      shader.uniforms.uRoomPlan = { value: shade.rooms.plan };
      shader.uniforms.uRoomSpan = { value: shade.rooms.span };
      shader.uniforms.uRoomRound = { value: shade.rooms.round };
    }
    shader.vertexShader = patched(patched(shader.vertexShader,
      '#include <common>', '#include <common>\nvarying vec3 vSunWorld;', 'vertex shader'),
      '#include <shadowmap_vertex>', '#include <shadowmap_vertex>\nvSunWorld = worldPosition.xyz;', 'vertex shader');
    const lights = patched(THREE.ShaderChunk.lights_fragment_begin, DIR_SHADOW_LINE,
      `#if UNROLLED_LOOP_INDEX == 0
		directLight.color *= ( directLight.visible && receiveShadow ) ? sunShade() : 1.0;
		#endif`, 'directional light shader');
    shader.fragmentShader = patched(patched(shader.fragmentShader,
      '#include <shadowmap_pars_fragment>', `#include <shadowmap_pars_fragment>${shadeGlsl(n, kind)}`, 'fragment shader'),
      '#include <lights_fragment_begin>', lights, 'fragment shader');
  };
  mat.customProgramCacheKey = () => `${key}|sun-${kind}-${n}`;
}

/** Leave a building's part out of the indoor map, whose shadow camera is given. */
export function castOutdoorsOnly(mesh: THREE.Mesh, indoor: THREE.Camera): void {
  mesh.onBeforeShadow = (_r, _o, _c, shadowCamera, geometry) => {
    if (shadowCamera === indoor) geometry.setDrawRange(0, 0);
  };
  mesh.onAfterShadow = (_r, _o, _c, shadowCamera, geometry) => {
    if (shadowCamera === indoor) geometry.setDrawRange(0, Infinity);
  };
}
