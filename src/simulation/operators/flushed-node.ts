/**
 * What leaves a node DURING a step.
 *
 * The pressure-flow solve fixes the flows for a whole step, but what those
 * flows carry goes on changing as the node they leave fills, empties or is
 * replaced. Two cases:
 *
 * - A node that keeps most of its contents drifts, nearly linearly. The solve
 *   prices its outlets at the state halfway through the step
 *   (pressure-solver.ts); the integrator's stages follow the drift itself.
 *
 * - A node REPLACED more than once in a step (a steam exhaust line holds 40 ms
 *   of flow) is past following: it has forgotten where it started, and an
 *   explicit method blows up a little over three replacements per step. What
 *   it sends out for the whole step is what it holds at the END of it - the
 *   backward-Euler solution, stable at any step and exact in steady state. The
 *   stages book that same draw at both ends of the line, so nothing is lost:
 *   only the detail within the step is, inside that one node.
 */
import type { FlowConnection, FlowNode, SimulationState } from '../types';
import { drawAtEnd, drawGasMassFraction, zoneDrawEnthalpy } from './connection-hydraulics';
import { solveMixtureState } from '../mixture-properties';
import { ALL_GAS_SPECIES, totalMass, type GasComposition } from '../gas-properties';

/** A line taking fluid out of a node. */
export interface OutLine { conn: FlowConnection; fromEnd: boolean; flow: number }

const inventory = (node: FlowNode): number =>
  node.fluid.mass + (node.fluid.ncg ? totalMass(node.fluid.ncg) : 0);

/** How many times over a step's outflow replaces what the node holds. */
export function turnover(node: FlowNode, out: OutLine[], dt: number): number {
  let flow = 0;
  for (const l of out) flow += l.flow;
  return dt * flow / inventory(node);
}

/** Every node's out-lines at the flows the state carries. */
export function outLines(state: SimulationState): Map<string, OutLine[]> {
  const lines = new Map<string, OutLine[]>();
  for (const conn of state.flowConnections) {
    if (conn.massFlowRate === 0) continue;
    const fromEnd = conn.massFlowRate > 0, id = fromEnd ? conn.fromNodeId : conn.toNodeId;
    const line = { conn, fromEnd, flow: Math.abs(conn.massFlowRate) };
    const have = lines.get(id);
    if (have) have.push(line); else lines.set(id, [line]);
  }
  return lines;
}

/** Enthalpy per kg of everything a line takes, as the transport prices it. */
export function outEnthalpy(node: FlowNode, line: OutLine): number {
  const d = drawAtEnd(node, line.conn, line.fromEnd, line.flow);
  return (d.wLiquid > 0 ? d.wLiquid * zoneDrawEnthalpy(node, 'liquid', d) : 0)
    + (d.wMixture > 0 ? d.wMixture * zoneDrawEnthalpy(node, 'mixture', d) : 0)
    + (d.wVapor > 0 ? d.wVapor * zoneDrawEnthalpy(node, 'vapor', d) : 0);
}

/** The node holding `mass` kg of water, `energy` J and `ncg` instead. */
export function withInventory(node: FlowNode, mass: number, energy: number, ncg: GasComposition | undefined): FlowNode {
  const s = solveMixtureState(mass, energy, node.volume, ncg, node.fluid.temperature);
  return {
    ...node, fluid: {
      ...node.fluid, ncg, mass, internalEnergy: energy, temperature: s.temperature, pressure: s.pressure,
      quality: s.quality, phase: s.phase, gasVolume: s.gasVolume, iceFraction: s.iceFraction,
    },
  };
}

/** How a node's inventory is changing: kg/s of water, mol/s of each gas, W. */
export interface NetRates { dMass: number; dEnergy: number; dNcg?: Partial<GasComposition> }

/** Moles after `dt` at the given rates. */
export function gasAfter(node: FlowNode, dNcg: Partial<GasComposition> | undefined, dt: number): GasComposition | undefined {
  const ncg = node.fluid.ncg;
  if (!ncg || !dNcg) return ncg;
  const after = { ...ncg };
  for (const s of ALL_GAS_SPECIES) after[s] += dt * (dNcg[s] ?? 0);
  return after;
}

// The end state only sets the PRICE of what leaves; the books are kept by the
// transport. A ten-thousandth of the node's energy is ~0.2 kJ/kg, and asking
// for much less runs into the grain of the steam tables.
const PRICE_TOLERANCE = 1e-4;

/**
 * The state a flushed node ends the step in: U1 = U0 + dt (in - W h(U1)), and
 * the same for its gas. `net` are its rates with everything leaving at the
 * node's present state.
 */
export function flushedState(node: FlowNode, dt: number, net: NetRates, out: OutLine[]): FlowNode {
  const mass = node.fluid.mass + dt * net.dMass;
  if (!(mass >= 0)) throw new Error(`[FlushedNode] ${node.id}: ${mass} kg of water left after ${dt} s`);

  let entering = net.dEnergy, gasFlow = 0;
  for (const l of out) {
    entering += l.flow * outEnthalpy(node, l);
    if (node.fluid.ncg) gasFlow += l.flow * drawGasMassFraction(node, drawAtEnd(node, l.conn, l.fromEnd, l.flow));
  }
  let ncg = node.fluid.ncg;
  if (ncg && net.dNcg) {
    const held = totalMass(ncg), replaced = held > 0 ? dt * gasFlow / held : 0;
    ncg = gasAfter(node, net.dNcg, dt / (1 + replaced));
  }

  const at = (energy: number): { state: FlowNode; short: number } => {
    const state = withInventory(node, mass, energy, ncg);
    let leaving = 0;
    for (const l of out) leaving += l.flow * outEnthalpy(state, l);
    return { state, short: energy - node.fluid.internalEnergy - dt * (entering - leaving) };
  };
  // Secant, from the present energy per kilogram
  let Ua = node.fluid.internalEnergy * (inventory(node) + dt * net.dMass) / inventory(node), a = at(Ua);
  if (Math.abs(a.short) <= PRICE_TOLERANCE * Math.abs(Ua)) return a.state;
  let Ub = Ua - a.short / (1 + turnover(node, out, dt)), b = at(Ub);
  for (let i = 0; i < 30; i++) {
    if (Math.abs(b.short) <= PRICE_TOLERANCE * Math.abs(Ub)) return b.state;
    const Uc = Ub - b.short * (Ub - Ua) / (b.short - a.short);
    Ua = Ub; a = b; Ub = Uc; b = at(Ub);
  }
  throw new Error(`[FlushedNode] ${node.id}: no end-of-step state found (replaced ${turnover(node, out, dt).toFixed(1)} times, ` +
    `${b.short} J short of ${Ub} J, ${mass} kg, ${node.fluid.phase})`);
}
