/**
 * Says so, once, when a liquid is hotter than it lasts (Coolant.breaksDown;
 * what it turns into is not modelled, and the run goes on as if it held), and
 * as it freezes: when some of it has, and when there is too much for it to run.
 * And once, when it first lies on a floor, and when water first runs into it.
 */
import { coolantById, coolantOf } from '../coolant';
import { crossing } from '../crossing';
import { M_H2O_KG_PER_MOL } from '../gas-properties';
import { spillState } from './spill-bed';
import type { ConstraintOperator } from '../rk45-solver';
import { filledShare } from './connection-hydraulics';
import { cloneSimulationState } from '../solver';
import type { FlowNode, SimulationState } from '../types';

/** Shares of it solid at which it has begun to freeze, no longer runs
 *  (plain-liquid.ts), and has melted again. */
const BEGUN = 0.05, SET = 0.5, MELTED = 0.01;

/** What is to be said of this node's freezing now; null for nothing new. */
function freezing(node: FlowNode): { said: FlowNode['saidFreezing']; message?: string } | null {
  // (Not a trace of it in a pipe of gas)
  if (filledShare(node) < 0.3 && !node.saidFreezing) return null;
  const liquid = coolantOf(node), solid = liquid.solidFraction(node.fluid.temperature), who = node.label ?? node.id;
  if (solid >= SET && node.saidFreezing !== 'set') {
    return { said: 'set', message: `${who}: the ${liquid.name} has frozen. Nothing flows through it until it is melted.` };
  }
  if (solid >= BEGUN && !node.saidFreezing) {
    return { said: 'begun', message: `${who}: ${liquid.name} is freezing, at ${(node.fluid.temperature - 273.15).toFixed(0)} °C.` };
  }
  if (solid <= MELTED && node.saidFreezing) {
    return { said: undefined, ...(node.saidFreezing === 'set' ? { message: `${who}: the ${liquid.name} has melted again.` } : {}) };
  }
  return null;
}

export class LiquidLimitsOperator implements ConstraintOperator {
  name = 'LiquidLimits';
  postAcceptOnly = true;

  applyConstraints(state: SimulationState, dt?: number): SimulationState {
    if (dt === undefined || !(dt > 0)) return state;
    let next: SimulationState | undefined;
    const say = (message: string): void => { (next!.pendingEvents ??= []).push({ type: 'liquid-limit', message }); };
    for (const [id, was] of state.flowNodes) {
      if (was.fluid.coolant === undefined) continue;
      const node = next?.flowNodes.get(id) ?? was, liquid = coolantOf(node), limit = liquid.breaksDown, froze = freezing(node);
      if (froze) {
        next ??= cloneSimulationState(state);
        next.flowNodes.get(id)!.saidFreezing = froze.said;
        if (froze.message) say(froze.message);
      }
      if (limit && !node.saidBreaksDown && node.fluid.temperature > limit.above) {
        next ??= cloneSimulationState(state);
        say(`${node.label ?? id}: ${liquid.name} at ${(node.fluid.temperature - 273.15).toFixed(0)} °C. ` +
          `Above about ${(limit.above - 273.15).toFixed(0)} °C ${limit.how}. That is not modelled: the run carries on as if it held.`);
        for (const other of next.flowNodes.values()) if (other.fluid.coolant === liquid.id) other.saidBreaksDown = true;
      }
    }
    for (const c of state.flowConnections) {
      if (!(Math.abs(c.massFlowRate) > 0.01)) continue;
      const [from, into] = c.massFlowRate > 0 ? [c.fromNodeId, c.toNodeId] : [c.toNodeId, c.fromNodeId];
      const a = state.flowNodes.get(from)!, b = state.flowNodes.get(into)!;
      // (Not the damp of a room's air)
      if (b.saidWaterIn || crossing(a, b) !== 'water-in' || !((b.fluid.ncg?.H2O ?? 0) * M_H2O_KG_PER_MOL > 0.5)) continue;
      next ??= cloneSimulationState(state);
      next.flowNodes.get(into)!.saidWaterIn = true;
      say(`${b.label ?? into}: water from ${a.label ?? from} is running into the ${coolantOf(b).name}, and boils there at once.`);
    }
    for (const [id, bed] of state.spills ?? []) {
      if (bed.said || !(bed.mass > 1)) continue;
      next ??= cloneSimulationState(state);
      next.spills!.get(id)!.said = true;
      const room = state.flowNodes.get(bed.nodeId)!, name = coolantById(bed.coolant).name, { temperature } = spillState(state, bed);
      say(`${name[0].toUpperCase()}${name.slice(1)} at ${(temperature - 273.15).toFixed(0)} °C is running out ` +
        `${room.isBoundary ? 'onto the ground' : `into ${room.label ?? room.id}`}.`);
    }
    return next ?? state;
  }
}
