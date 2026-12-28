/**
 * How a pebble core's bed stands as it drains, in the 3D view: its surface
 * goes down, and once the core is empty so do the pebbles in the pipe under
 * it, as in the 2.5D view (pebble-bed-shape.ts). The scene model has them as
 * built; this is what is left of each part.
 *
 * No three.js here: view3d.ts reshapes the parts.
 */
import type { CoreBarrelComponent, PlantState } from '../../types';
import { bedApexAt, bedPieces, chutePipeFillAt, type BedPiece } from '../pebble-bed-shape';
import type { CylinderPart, PebbleBed3D, Scene3DModel } from './types';

/** The surface is drawn to about the nearest this, m (a whole number of them in the as-built bed), so a slow drain does not remake it every frame. */
const STEP = 0.005;

/** Where a cylinder stands now; no length: nothing is left of it. */
export type CylinderShape = Pick<CylinderPart, 'base' | 'length' | 'radius' | 'radiusEnd'>;

const fillOf = (bed: PebbleBed3D, plant: PlantState): number =>
  (plant.components.get(bed.coreId) as CoreBarrelComponent | undefined)?.bedFillFraction ?? 1;

/** Every part of a pebble bed and its defuel pipes, as full as the plant has them. */
export function pebbleLevels(model: Scene3DModel, plant: PlantState): Map<string, CylinderShape> {
  const out = new Map<string, CylinderShape>();
  if (!model.beds?.length) return out;
  const parts = new Map(model.parts.map(p => [p.id, p]));
  for (const bed of model.beds) {
    const { shape, bottom } = bed, fill = fillOf(bed, plant);
    const depth = shape.apex - shape.chuteBottom, steps = Math.ceil(depth / STEP);
    const apex = shape.chuteBottom + depth * (Math.round((bedApexAt(shape, fill, bed.below) - shape.chuteBottom) / depth * steps) / steps);
    const put = (name: string, p: BedPiece) => {
      const id = `${bed.coreId}:${name}`;
      if (parts.has(id)) out.set(id, { base: { ...bottom, z: bottom.z + p.from }, length: p.to - p.from, radius: p.radiusFrom, radiusEnd: p.radiusTo });
    };
    const pieces = bedPieces(shape, apex);
    put('fuel-chute', pieces.chute);
    put('fuel-hopper', pieces.hopper);
    put('fuel', pieces.side);
    put('fuel-heap', pieces.heap);
    for (const pipe of bed.pipes) {
      const legs = pipe.legs.map(l => ({ ...l, part: parts.get(l.partId) as CylinderPart }));
      const full = chutePipeFillAt(shape, fill, pipe.volume);
      let left = full * legs.reduce((sum, l) => sum + l.part.length, 0);
      for (const { part: p, baseIsLower } of legs) {
        const length = full === 1 ? p.length : Math.min(p.length, Math.round(left / STEP) * STEP);
        const empty = baseIsLower ? 0 : p.length - length;
        out.set(p.id, { base: { x: p.base.x + p.axis.x * empty, y: p.base.y + p.axis.y * empty, z: p.base.z + p.axis.z * empty }, length, radius: p.radius });
        left = Math.max(0, left - p.length);
      }
    }
  }
  return out;
}

/** The defuel pipes with room in them above the pebbles, and the flow node that fills it. */
export function drainedPipes(model: Scene3DModel, plant: PlantState): Map<string, string> {
  const out = new Map<string, string>();
  for (const bed of model.beds ?? []) {
    for (const p of bed.pipes) if (chutePipeFillAt(bed.shape, fillOf(bed, plant), p.volume) < 1) out.set(p.pipeId, p.nodeId);
  }
  return out;
}
