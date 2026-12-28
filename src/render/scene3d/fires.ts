/**
 * What is burning in the 3D view: fuel whose cladding is reacting, as hard as
 * the oxidation operator says (../fire-fx.ts, which draws the other views').
 * Pure - no three.js; flames.ts draws them.
 */
import type { PlantComponent, PlantState } from '../../types';
import { claddingPower, fireIntensity } from '../fire-fx';
import type { ReadoutPlaces } from './readouts';
import type { Vec3 } from './types';

export interface Fire3D {
  id: string;
  /** The fuel that burns. */
  min: Vec3;
  max: Vec3;
  /** 0-1. */
  intensity: number;
  /** Flames stop short of this height: the top of the vessel the fuel is in. None over a pool with no cover, whose smoke goes up into the open. */
  lid: number | null;
}

function lidOver(c: PlantComponent, top: number, broken: ReadonlySet<string>): number | null {
  if (c.type !== 'pool') return top;
  if (broken.has(c.id)) return null;   // fallen in
  const cover = c.coverThickness ?? 0;
  return cover > 0 ? top - cover : null;
}

/** `broken`: the pools whose cover has gone. */
export function fires3D(plant: PlantState, powerByNode: ReadonlyMap<string, number>, places: ReadoutPlaces, broken: ReadonlySet<string> = new Set()): Fire3D[] {
  const out: Fire3D[] = [];
  for (const c of plant.components.values()) {
    const power = claddingPower(c.id, powerByNode), intensity = power === undefined ? 0 : fireIntensity(power);
    const fuel = intensity > 0 ? places.fuelExtent(c.id) : null;
    if (fuel) out.push({ id: c.id, min: fuel.min, max: fuel.max, intensity, lid: lidOver(c, places.extents.get(c.id)!.max.z, broken) });
  }
  return out;
}
