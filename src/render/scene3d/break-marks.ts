/**
 * Where the plant is broken, on the 3D model: the crack on the wall the break
 * faces, and what is coming out of it. The numbers are the ones the other two
 * views draw from (break-fx.ts breakDischarge); this only finds the wall, and
 * the walls of the space it comes out into.
 *
 * No three.js here: spray.ts draws what this returns.
 */
import type { PlantState } from '../../types';
import type { SimulationState } from '../../simulation';
import { terrainHeightAt } from '../../simulation/terrain';
import { nodeLiquidLevelFraction } from '../../simulation/operators/control-system';
import { breakDischarge, type BreakDischarge } from '../break-fx';
import type { RGB } from '../colors';
import type { Part3D, Scene3DModel, Vec3 } from './types';

export interface BreakMark3D {
  /** The node that burst. */
  id: string;
  /** Foot of the crack on the outside of the wall, and the plan direction (unit) it faces. */
  foot: Vec3;
  out: { x: number; y: number };
  /** Height of the crack's top and of the top of its part under water. */
  top: number;
  wet: number;
  /** Height of what the discharge comes down on. */
  land: number;
  /** Height of the floor or ground there, under any water. */
  floor: number;
  flow: number;
  speed: number;
  area: number;
  liquid: boolean;
  /** Of a liquid that is not water. */
  color?: RGB;
  seed: number;
  /** The space it comes out into; absent in the open. */
  room?: SprayRoom3D;
}

/** The inside of the solid a break discharges into. */
export interface SprayRoom3D {
  x: number;
  y: number;
  bottom: number;
  top: number;
  /** Plan direction of its long side, and its half length along and across that; or upright and round. */
  plan: { round: number } | { c: number; s: number; along: number; across: number };
  /** Lying round: the height of its axis, `across` being its radius there. */
  axisZ?: number;
}

/**
 * How far, in lengths of (dx, dy), something `margin` across its middle gets
 * from (x, y) at height z before a wall stops it. 0 when it is there already.
 */
export function roomReach(room: SprayRoom3D, x: number, y: number, dx: number, dy: number, z: number, margin: number): number {
  const px = x - room.x, py = y - room.y, p = room.plan;
  if ('round' in p) {
    const R = Math.max(0, p.round - margin), a = dx * dx + dy * dy, b = px * dx + py * dy;
    const disc = b * b - a * (px * px + py * py - R * R);
    return disc > 0 && a > 0 ? Math.max(0, (Math.sqrt(disc) - b) / a) : 0;
  }
  const off = room.axisZ === undefined ? 0 : z - room.axisZ;
  const half = [p.along - margin, Math.sqrt(Math.max(0, p.across * p.across - off * off)) - margin];
  const q = [px * p.c + py * p.s, py * p.c - px * p.s], d = [dx * p.c + dy * p.s, dy * p.c - dx * p.s];
  let reach = Infinity;
  for (const i of [0, 1]) if (d[i] !== 0) reach = Math.min(reach, ((d[i] > 0 ? half[i] : -half[i]) - q[i]) / d[i]);
  return Math.max(0, reach);
}

function roomOf(p: Part3D): SprayRoom3D | null {
  if (p.shape === 'box') {
    const t = p.wall ?? 0, floor = p.wall !== undefined && !p.openBase ? t : 0;
    return {
      x: p.center.x, y: p.center.y, bottom: p.center.z - p.size.z / 2 + floor, top: p.center.z + p.size.z / 2,
      plan: { c: Math.cos(p.yaw ?? 0), s: Math.sin(p.yaw ?? 0), along: p.size.x / 2 - t, across: p.size.y / 2 - t },
    };
  }
  if (p.shape !== 'cylinder') return null;
  const { base: b, axis: a, length: L } = p, R = p.radius - (p.wall ?? 0);
  if (Math.abs(a.z) > 0.5) return { x: b.x, y: b.y, bottom: Math.min(b.z, b.z + a.z * L), top: Math.max(b.z, b.z + a.z * L), plan: { round: R } };
  const z = b.z + a.z * L / 2, h = Math.hypot(a.x, a.y);
  return { x: b.x + a.x * L / 2, y: b.y + a.y * L / 2, bottom: z - R, top: z + R, axisZ: z,
    plan: { c: a.x / h, s: a.y / h, along: L / 2, across: R } };
}

/** The biggest solid among some parts. */
function biggest(parts: Part3D[]): { part: Part3D; body: Body } | null {
  let best: { part: Part3D; body: Body } | null = null;
  for (const part of parts) {
    const body = bodyOf(part);
    if (body && (!best || body.size > best.body.size)) best = { part, body };
  }
  return best;
}

/** The solid whose inside a node is: the one coloured by it, or, for a pool, the one its water stands in. */
function solidOf(model: Scene3DModel, nodeId: string): Part3D | null {
  const showing = model.parts.filter(p => p.color?.kind === 'flowNode' && p.color.nodeId === nodeId);
  const own = biggest(showing);
  if (own) return own.part;
  // (Terrain water is a surface with no solid round it)
  const holder = showing.find(p => p.componentId !== undefined)?.componentId;
  return holder === undefined ? null : biggest(model.parts.filter(p => p.componentId === holder))?.part ?? null;
}

/** How far out from the wall the ground a jet comes down on is taken, m. */
const LANDING_OUT = 1.5;

/** A solid's middle, its lowest and highest points, and how far its outside is from its middle along a plan bearing. */
interface Body { x: number; y: number; bottom: number; top: number; reach: (dx: number, dy: number) => number; size: number }

function bodyOf(p: Part3D): Body | null {
  if (p.shape === 'box') {
    const c = Math.cos(p.yaw ?? 0), s = Math.sin(p.yaw ?? 0);
    return {
      x: p.center.x, y: p.center.y, bottom: p.center.z - p.size.z / 2, top: p.center.z + p.size.z / 2, size: p.size.x * p.size.y * p.size.z,
      reach: (dx, dy) => Math.min(p.size.x / 2 / Math.max(1e-9, Math.abs(dx * c + dy * s)), p.size.y / 2 / Math.max(1e-9, Math.abs(dy * c - dx * s))),
    };
  }
  if (p.shape === 'cylinder') {
    const { base: b, axis: a, length: L, radius: R } = p;
    const size = Math.PI * R * R * L, x = b.x + a.x * L / 2, y = b.y + a.y * L / 2, z = b.z + a.z * L / 2;
    const half = Math.abs(a.z) * L / 2 + Math.sqrt(Math.max(0, 1 - a.z * a.z)) * R;
    return {
      x, y, bottom: z - half, top: z + half, size,
      // Lying down, its side is R out across the axis and its end L/2 along it
      reach: (dx, dy) => {
        const along = Math.abs(dx * a.x + dy * a.y), across = Math.sqrt(Math.max(0, 1 - along * along));
        return Math.abs(a.z) > 0.5 ? R : Math.min(R / Math.max(1e-9, across), L / 2 / Math.max(1e-9, along));
      },
    };
  }
  if (p.shape === 'tube') {
    let run = 0;
    const legs = p.path.slice(1).map((q, i) => { const a = p.path[i], l = Math.hypot(q.x - a.x, q.y - a.y, q.z - a.z); run += l; return { a, q, l }; });
    let to = run / 2;
    for (const { a, q, l } of legs) {
      if (to > l) { to -= l; continue; }
      const t = l > 0 ? to / l : 0, z = a.z + (q.z - a.z) * t;
      return { x: a.x + (q.x - a.x) * t, y: a.y + (q.y - a.y) * t, bottom: z - p.radius, top: z + p.radius, reach: () => p.radius, size: Math.PI * p.radius * p.radius * run };
    }
  }
  return null;
}

export function breakMarks3D(plant: PlantState, sim: SimulationState | null, model: Scene3DModel,
                             puddleAt: (p: { x: number; y: number }) => number | undefined): BreakMark3D[] {
  const marks: BreakMark3D[] = [];
  for (const [, bs] of sim?.burstStates ?? []) {
    if (!bs.isBurst || !plant.components.has(bs.componentId)) continue;
    const d: BreakDischarge = breakDischarge(bs, sim!);
    const into = d.into === undefined ? null : solidOf(model, d.into);
    const room = into && roomOf(into);
    // The wall is the biggest solid the component is drawn as; but a tube that
    // breaks into its own shell does so in the bundle, not on the shell
    const own = model.parts.filter(p => p.componentId === bs.componentId);
    const inner = into?.componentId === bs.componentId
      ? own.filter(p => p !== into && p.color?.kind === 'flowNode' && p.color.nodeId === bs.nodeId) : [];
    const body = (biggest(inner) ?? biggest(own))?.body;
    if (!body) continue;
    // A pool's water is drawn standing on its floor, over the depth above
    // that, and the crack goes by the water; anything else is where it is
    const water = model.parts.find(p => p.shape === 'surface' && p.componentId === bs.componentId && p.levelRange);
    const range = water?.shape === 'surface' && water.levelRange ? water.levelRange : null;
    const out = { x: Math.cos(d.bearing), y: Math.sin(d.bearing) };
    const r = body.reach(out.x, out.y);
    // (With no height to be at, halfway up)
    const o = d.opening ?? { lo: 0, hi: 0, wet: 0, nodeHeight: 1, nodeBase: (body.bottom + body.top) / 2 };
    const z = (h: number) => range ? range.bottom + (h / o.nodeHeight) * (range.top - range.bottom) : o.nodeBase + h;
    const x = body.x + out.x * r, y = body.y + out.y * r;
    const below = { x: x + out.x * LANDING_OUT, y: y + out.y * LANDING_OUT };
    // It comes down on the ground, the water standing there, or the floor its component stands on
    const ground = plant.terrain ? terrainHeightAt(plant.terrain, below) : model.ground.flat?.z ?? body.bottom;
    const node = d.into === undefined ? undefined : sim!.flowNodes.get(d.into);
    const floor = room ? room.bottom
      : Math.max(ground, plant.components.get(bs.componentId)!.containedBy ? body.bottom : -Infinity);
    const land = Math.min(z(o.lo), room
      ? room.bottom + (node ? nodeLiquidLevelFraction(node) : 0) * (room.top - room.bottom)
      : Math.max(floor, puddleAt(below) ?? -Infinity));
    marks.push({ id: bs.nodeId, foot: { x, y, z: z(o.lo) }, out, top: z(o.hi), wet: z(o.wet), land, floor,
      flow: d.flow, speed: d.speed, area: d.area, liquid: d.liquid, color: d.color, seed: bs.breakSizeSeed, ...(room ? { room } : {}) });
  }
  return marks;
}
