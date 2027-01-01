// What a connection that leaves its length or bore unsaid takes from the pipes
// it joins. Apart from connection-length.ts so that the simulation, which needs
// only this, does not load the drawing code that measures a plan.

import type { PlantComponent, PipeComponent } from '../types';

/**
 * m - length of a connection that states none: half of each pipe it joins
 * (it runs from the middle of the pipe, where the pipe's node is, to the
 * joint), or a metre where it joins none.
 */
export function unstatedConnectionLength(from: PlantComponent | undefined, to: PlantComponent | undefined): number {
  const half = (c: PlantComponent | undefined): number => c?.type === 'pipe' ? (c as PipeComponent).length / 2 : 0;
  return half(from) + half(to) || 1;
}

/** m² - flow area of a connection that states none: the bore of the pipe it joins, or 0.1. */
export function unstatedFlowArea(from: PlantComponent | undefined, to: PlantComponent | undefined): number {
  const pipe = [from, to].find(c => c?.type === 'pipe') as PipeComponent | undefined;
  return pipe ? Math.PI * pipe.diameter ** 2 / 4 : 0.1;
}
