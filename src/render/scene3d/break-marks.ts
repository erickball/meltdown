/**
 * Where the plant is broken, on the 3D model: the crack on the wall the break
 * faces, and what is coming out of it. The numbers are the ones the other two
 * views draw from (break-fx.ts breakDischarge); this only finds the wall.
 *
 * No three.js here: spray.ts draws what this returns.
 */
import type { PlantState } from '../../types';
import type { SimulationState } from '../../simulation';
import { terrainHeightAt } from '../../simulation/terrain';
import { breakDischarge, type BreakDischarge } from '../break-fx';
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
  flow: number;
  speed: number;
  area: number;
  liquid: boolean;
  seed: number;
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
    // The wall is the biggest solid the component is drawn as
    let body: Body | null = null;
    for (const p of model.parts) {
      if (p.componentId !== bs.componentId) continue;
      const b = bodyOf(p);
      if (b && (!body || b.size > body.size)) body = b;
    }
    if (!body) continue;
    // A pool's water stands on its floor, not on the underside of it
    const water = model.parts.find(p => p.shape === 'surface' && p.componentId === bs.componentId && p.levelRange);
    const range = water?.shape === 'surface' && water.levelRange ? water.levelRange : body;
    const d: BreakDischarge = breakDischarge(bs, sim!);
    const out = { x: Math.cos(d.bearing), y: Math.sin(d.bearing) };
    const r = body.reach(out.x, out.y);
    const o = d.opening ?? { lo: 0.5, hi: 0.5, wet: 0.5, at: 0.5, nodeHeight: 1 };
    const z = (h: number) => range.bottom + (h / o.nodeHeight) * (range.top - range.bottom);
    const x = body.x + out.x * r, y = body.y + out.y * r;
    const below = { x: x + out.x * LANDING_OUT, y: y + out.y * LANDING_OUT };
    // It comes down on the ground, the water standing there, or the floor its component stands on
    const ground = plant.terrain ? terrainHeightAt(plant.terrain, below) : model.ground.flat?.z ?? body.bottom;
    const land = Math.min(z(o.lo), Math.max(ground, puddleAt(below) ?? -Infinity, plant.components.get(bs.componentId)!.containedBy ? body.bottom : -Infinity));
    marks.push({ id: bs.nodeId, foot: { x, y, z: z(o.lo) }, out, top: z(o.hi), wet: z(o.wet), land,
      flow: d.flow, speed: d.speed, area: d.area, liquid: d.liquid, seed: bs.breakSizeSeed });
  }
  return marks;
}
