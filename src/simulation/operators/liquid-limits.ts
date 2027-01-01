/**
 * Says so, once, when a liquid is hotter than it lasts (Coolant.breaksDown).
 * What it turns into is not modelled: the run goes on as if it held.
 */
import { coolantOf } from '../coolant';
import type { ConstraintOperator } from '../rk45-solver';
import { cloneSimulationState } from '../solver';
import type { SimulationState } from '../types';

export class LiquidLimitsOperator implements ConstraintOperator {
  name = 'LiquidLimits';
  postAcceptOnly = true;

  applyConstraints(state: SimulationState, dt?: number): SimulationState {
    if (dt === undefined || !(dt > 0)) return state;
    for (const node of state.flowNodes.values()) {
      if (node.fluid.coolant === undefined || node.saidBreaksDown) continue;
      const liquid = coolantOf(node), limit = liquid.breaksDown;
      if (!limit || !(node.fluid.temperature > limit.above)) continue;
      const next = cloneSimulationState(state);
      (next.pendingEvents ??= []).push({
        type: 'liquid-limit',
        message: `${node.label ?? node.id}: ${liquid.name} at ${(node.fluid.temperature - 273.15).toFixed(0)} °C. ` +
          `Above about ${(limit.above - 273.15).toFixed(0)} °C ${limit.how}. That is not modelled: the run carries on as if it held.`,
      });
      for (const other of next.flowNodes.values()) if (other.fluid.coolant === liquid.id) other.saidBreaksDown = true;
      return next;
    }
    return state;
  }
}
