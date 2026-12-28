/**
 * Melted fuel in the 3D view: where each pool's falls and lies (../melt-fx.ts
 * says what there is of it). Pure - no three.js; melt.ts draws it.
 */
import type { PlantState, PoolComponent } from '../../types';
import type { SimulationState } from '../../simulation';
import { meltDrops, poolMelt, type MeltDropDrawn, type PoolMelt } from '../melt-fx';
import { RACKS_WIDE } from './fuel-racks';
import type { Scene3DModel } from './types';

export interface Melt3D {
  id: string;
  /** Middle of the pool's floor. */
  x: number;
  y: number;
  floor: number;
  /** Half the width of the racks, and the spacing of the lanes between assemblies: melt falls down those, where it shows. */
  half: number;
  lane: number;
  melt: PoolMelt;
}

export function melts3D(plant: PlantState, sim: SimulationState, model: Scene3DModel): Melt3D[] {
  const out: Melt3D[] = [];
  for (const c of plant.components.values()) {
    if (c.type !== 'pool') continue;
    const p = c as PoolComponent, melt = poolMelt(p, sim), water = melt && model.parts.find(w => w.id === `${p.id}:water`);
    if (!melt || water?.shape !== 'surface' || !water.levelRange) continue;
    const { bottom, top } = water.levelRange, half = RACKS_WIDE * (p.side - 2 * p.wallThickness) / 2;
    out.push({
      id: p.id, x: p.position.x, y: p.position.y, floor: bottom, half, lane: 2 * half / Math.max(1, Math.ceil(Math.sqrt(p.assemblyCount))),
      melt: { ...melt, surface: melt.surface / p.depth * (top - bottom) },
    });
  }
  return out;
}

/**
 * Where a drop is, in the model's axes. Half of them are drawn down the
 * outside of the racks: it falls all through them, but the assemblies hide
 * what falls inside.
 */
export function dropAt(m: Melt3D, d: MeltDropDrawn): { x: number; y: number; z: number } {
  const free = (s: number): number => (2 * s - 1) * m.half;
  if (d.own >= 0.5) {
    const out = m.half + 0.06, along = free(d.a);
    const [x, y] = d.b < 0.25 ? [along, -out] : d.b < 0.5 ? [out, along] : d.b < 0.75 ? [along, out] : [-out, along];
    return { x: m.x + x, y: m.y + y, z: m.floor + d.z };
  }
  // On a line between two rows of assemblies one way, anywhere along it the other
  const line = (s: number): number => Math.round(2 * m.half * s / m.lane) * m.lane - m.half;
  return { x: m.x + (d.own < 0.25 ? line(d.a) : free(d.a)), y: m.y + (d.own < 0.25 ? free(d.b) : line(d.b)), z: m.floor + d.z };
}

export { meltDrops };
