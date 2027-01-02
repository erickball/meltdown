/**
 * Pools of salt or metal lying on a floor or the ground, for both views: how
 * big each is, what colour, and which break it came from. The simulation says
 * how much there is and how it lies (operators/spill-bed.ts).
 */
import { coolantById, coolantOf, spillState, type SimulationState } from '../simulation';
import { plainLiquidColor, type RGB } from './colors';

export interface SpillMark {
  id: string;
  /** The node it lies in, and a burst node that lets that liquid out there. */
  roomId: string;
  breakNodeId: string;
  /** m, were it round. */
  radius: number;
  depth: number;
  color: RGB;
}

/** Salt goes white as it sets; lead only goes dull. */
const SET: Record<string, RGB> = { lead: { r: 96, g: 98, b: 104 }, 'lead-bismuth': { r: 104, g: 96, b: 106 }, sodium: { r: 190, g: 192, b: 186 }, nak: { r: 184, g: 190, b: 192 } };
const SET_SALT: RGB = { r: 236, g: 232, b: 222 };

export function spillMarks(sim: SimulationState | null): SpillMark[] {
  const marks: SpillMark[] = [];
  for (const [id, bed] of sim?.spills ?? []) {
    if (!(bed.mass > 0.1)) continue;
    const from = sim!.flowConnections.find(c => c.toNodeId === bed.nodeId && c.id.startsWith('break-')
      && coolantOf(sim!.flowNodes.get(c.fromNodeId)!).id === bed.coolant);
    if (!from) continue;
    const { temperature, solid, area, depth } = spillState(sim!, bed), liquid = coolantById(bed.coolant);
    const hot = plainLiquidColor({ coolant: bed.coolant, temperature, pressure: 1e5, phase: 'liquid', quality: 0 });
    if (!hot) throw new Error(`[Spill] ${liquid.name} has no colour`);
    const set = SET[bed.coolant] ?? SET_SALT, x = 0.8 * solid;
    marks.push({
      id, roomId: bed.nodeId, breakNodeId: from.fromNodeId, radius: Math.sqrt(area / Math.PI), depth,
      color: { r: hot.r + x * (set.r - hot.r), g: hot.g + x * (set.g - hot.g), b: hot.b + x * (set.b - hot.b) },
    });
  }
  return marks;
}
