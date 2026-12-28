/**
 * Fuel pebbles pouring out of a break, and the heaps they lie in, placed on
 * the 3D model. The simulation says how much comes out and how big each heap
 * is (operators/pebble-spill.ts), and break-marks.ts where the hole is; this
 * only puts them together, as pebble-spill-fx.ts does for the 2.5D view.
 *
 * No three.js here: pebble-spill.ts draws what this returns.
 */
import { PEBBLE_BED_VOID_FRACTION, pebbleHeapStates, pebbleSpillFlows, type SimulationState } from '../../simulation';
import { pebbleMass } from '../pebble-spill-fx';
import type { BreakMark3D, SprayRoom3D } from './break-marks';
import { pebbleColor } from './scene-colors';
import type { PartColor, Vec3 } from './types';

const G = 9.81;

export interface PebbleStream3D {
  id: string;
  /** Middle of the hole the pebbles leave through, its diameter, and the plan direction (unit) they leave in. */
  hole: Vec3;
  width: number;
  out: { x: number; y: number };
  floor: number;
  /** m/s through the hole, and pebbles a second. */
  speed: number;
  rate: number;
  /** Of one pebble, m. */
  diameter: number;
  color: PartColor;
  seed: number;
}

export interface PebbleHeap3D {
  id: string;
  /** Middle of the cone's base. */
  base: Vec3;
  radius: number;
  height: number;
  diameter: number;
  /** Spacing of the pebbles, m. */
  pitch: number;
  color: PartColor;
}

export interface PebbleSpill3D { streams: PebbleStream3D[]; heaps: PebbleHeap3D[] }

/** How long a pebble is in the air, s. */
export function pebbleFlight(s: PebbleStream3D): number {
  return Math.sqrt(2 * Math.max(0, s.hole.z - s.floor - s.diameter / 2) / G);
}

/** The nearest a heap of this radius can stand to (x, y) with its foot inside the walls; in the middle where it does not fit. */
function standing(room: SprayRoom3D, x: number, y: number, radius: number): { x: number; y: number } {
  const dx = x - room.x, dy = y - room.y, p = room.plan;
  if ('round' in p) {
    const d = Math.hypot(dx, dy), k = d > 0 ? Math.min(1, Math.max(0, p.round - radius) / d) : 0;
    return { x: room.x + k * dx, y: room.y + k * dy };
  }
  const within = (q: number, half: number) => { const free = Math.max(0, half - radius); return Math.min(free, Math.max(-free, q)); };
  const a = within(dx * p.c + dy * p.s, p.along), b = within(dy * p.c - dx * p.s, p.across);
  return { x: room.x + a * p.c - b * p.s, y: room.y + a * p.s + b * p.c };
}

export function pebbleSpill3D(sim: SimulationState | null, breaks: readonly BreakMark3D[]): PebbleSpill3D {
  const streams: PebbleStream3D[] = [], heaps: PebbleHeap3D[] = [];
  if (!sim || breaks.length === 0) return { streams, heaps };
  const at = new Map(breaks.map(b => [b.id, b]));
  for (const f of pebbleSpillFlows(sim)) {
    const mark = at.get(f.breakNodeId);
    if (!mark || !(f.massFlow > 0)) continue;
    const bed = sim.thermalNodes.get(f.bedMatrixNodeId);
    if (!bed) throw new Error(`[pebble spill] bed '${f.bedMatrixNodeId}' is missing`);
    const width = f.orificeDiameter;
    streams.push({
      id: f.breakNodeId, hole: { x: mark.foot.x, y: mark.foot.y, z: (mark.foot.z + mark.top) / 2 }, width,
      out: mark.out, floor: mark.floor,
      speed: f.massFlow / (f.bulkDensity * Math.PI * width * width / 4),
      rate: f.massFlow / pebbleMass(f.bulkDensity, f.pebbleDiameter),
      diameter: f.pebbleDiameter, color: pebbleColor(bed.temperature), seed: mark.seed,
    });
  }
  for (const h of pebbleHeapStates(sim)) {
    // One nothing has fallen into holds only the factory's seed
    const mark = h.fedByBreakNodeId === undefined ? undefined : at.get(h.fedByBreakNodeId);
    if (!mark) continue;
    const foot = mark.room ? standing(mark.room, mark.foot.x, mark.foot.y, h.radius) : mark.foot;
    heaps.push({
      id: h.matrixNodeId, base: { x: foot.x, y: foot.y, z: mark.floor }, radius: h.radius, height: h.height,
      diameter: h.pebbleDiameter, pitch: h.pebbleDiameter * Math.cbrt(Math.PI / 6 / (1 - PEBBLE_BED_VOID_FRACTION)),
      color: pebbleColor(h.surfaceTemperature),
    });
  }
  return { streams, heaps };
}
