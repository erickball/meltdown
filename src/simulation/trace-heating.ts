/**
 * Trace heating: wires round a tank, pipe, pump or valve that holds something
 * which freezes, with a thermostat of their own. They hold the liquid a little above
 * freezing, as far as their power goes, and do nothing while it is hotter.
 */
import { coolantById, WATER } from './coolant';
import type { PlantComponent } from '../types';
import type { FlowNode } from './types';

/** K above freezing that it holds. */
export const TRACE_MARGIN = 30;
/** K over which it comes on, so that it does not chatter. */
const BAND = 5;

/** Most it can give, W; 0 where there is none, or nothing to freeze. */
export function traceRating(component: Pick<PlantComponent, 'fluid' | 'traceHeating'>): number {
  return coolantById(component.fluid?.coolant) === WATER ? 0 : Math.max(0, component.traceHeating ?? 0) * 1e3;
}

/** What it asks for now, W. */
export function traceDemand(node: FlowNode): number {
  if (!node.traceHeating) return 0;
  const hold = coolantById(node.fluid.coolant).freezes + TRACE_MARGIN;
  return node.traceHeating * Math.min(1, Math.max(0, (hold - node.fluid.temperature) / BAND));
}
