// When a run between two ports is built as a real pipe, and when it stays a
// direct connection. One rule for everything that lays a run - the connection
// dialog, and the headless level checks that build a level's answer the way a
// player would - so the two cannot drift apart.
//
// A direct connection carries flow but holds no fluid of its own. How much
// that matters depends on what the run joins, so the run is measured against
// the smaller of its two neighbours. Between two tanks, leaving out a run that
// holds a tenth of the smaller one put its pressure no further from a line of
// real pipes than leaving out one that holds a hundredth; from about a third
// it shows (2026-12-30, four pairs of steam, water and gas).
//
// Pumps and valves are not neighbours in this sense. The factory adds half of
// each run they touch to a pump's node, and folds a valve into the line it
// stands in, so a run is judged by what is beyond a valve, and by its far end
// where it meets a pump. Measured against the pump itself, every long
// small-bore suction or discharge line would be a pipe. What a direct line to
// a pump gives up is time: hot water comes through it in about half the time
// it takes to cross the real one.

import type { PlantState } from '../types';
import { portNodeVolume } from '../simulation/factory';

/** A run holding more than this share of its smaller neighbour is a pipe. */
export const AUTO_PIPE_NEIGHBOUR_SHARE = 0.1;

/** One end of a run: the port it meets, and how high above the component's base (m). */
export interface RunEnd { componentId: string; portId: string; elevation?: number }

/**
 * m3 - what the smaller of a run's neighbours holds, looking through valves to
 * what is already connected behind them. Infinity if it has none that count:
 * pumps at both ends, or nothing behind the valve yet.
 */
export function smallerNeighbourVolume(plant: PlantState, from: RunEnd, to: RunEnd): number {
  const seen = new Set<string>();
  const beyond = (end: RunEnd): number => {
    const type = plant.components.get(end.componentId)?.type;
    if (type === undefined) return Infinity;   // the outside air
    if (type === 'pump' || type === 'turbine-driven-pump') return Infinity;
    if (type !== 'valve') return portNodeVolume(plant, end.componentId, end.portId, end.elevation);
    if (seen.has(end.componentId)) return Infinity;
    seen.add(end.componentId);
    let least = Infinity;
    for (const c of plant.connections) {
      if (c.fromComponentId === end.componentId) {
        least = Math.min(least, beyond({ componentId: c.toComponentId, portId: c.toPortId, elevation: c.toElevation }));
      } else if (c.toComponentId === end.componentId) {
        least = Math.min(least, beyond({ componentId: c.fromComponentId, portId: c.fromPortId, elevation: c.fromElevation }));
      }
    }
    return least;
  };
  return Math.min(beyond(from), beyond(to));
}

/** Does a run of this flow area (m²) and length (m) get its own pipe, next to a neighbour of this size (m³)? */
export function createsPipe(flowArea: number, length: number, neighbourVolume: number): boolean {
  return flowArea * length > AUTO_PIPE_NEIGHBOUR_SHARE * neighbourVolume;
}

// A pipe is ONE well-mixed node, and that node sits at the middle of its run
// (factory pipeMidRun). For a run that climbs, that means water arriving at
// the low end is priced as if it were already halfway up: a 250 m discharge
// line rising 20 m put its node 10 m above the pump, so the instant the flow
// into it turned from air to water it had to lift 10 m in one step against
// 7 m of sea head, and the 60 m suction column stopped dead - 21.7 bar, burst
// casing. Real water climbs the line and is slowed by gravity as it goes. A
// sloped run is therefore laid as a chain of pipes that each climb no more
// than this, so the head builds in steps of at most this much.

/** Most a single laid pipe may rise (or fall) end to end before the run is
 *  laid as a chain of pipes instead. */
export const AUTO_PIPE_MAX_SEGMENT_RISE = 5;   // m

/** How many pipes a run rising `rise` metres (either way) is laid as. */
export function pipeSegmentCount(rise: number): number {
  return Math.max(1, Math.ceil(Math.abs(rise) / AUTO_PIPE_MAX_SEGMENT_RISE));
}
