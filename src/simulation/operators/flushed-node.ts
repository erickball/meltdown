/**
 * What leaves a node DURING a step.
 *
 * The pressure-flow solve fixes the flows for a whole step, but what those
 * flows carry goes on changing as the node they leave fills, empties or is
 * replaced. What they carry over the step is what the node holds ON AVERAGE.
 *
 * A mixed volume flushed z times over in a step goes from its start to its end
 * exponentially, and its average lies a share
 *
 *   phi(z) = 1/(1 - exp(-z)) - 1/z
 *
 * of the way along: halfway where little of it is replaced, all the way where
 * it has long forgotten the start (a steam exhaust line holds 40 ms of flow).
 * Drawing at that state gives the exact end state for constant inflow, and is
 * stable at any step.
 *
 * The solve prices every node's outlets there (pressure-solver.ts). The
 * integrator's stages follow the change themselves, except in a node replaced
 * more than once: an explicit method blows up a little over three replacements
 * per step, so there they book the average too - the same draw at both ends of
 * the line, so nothing is lost but the detail within the step.
 *
 * Replaced means the water as well as the whole. A fan casing holds 28 kg of
 * air and a puddle of half a kilogram, which the air sweeps out in 20 ms and
 * the spray brings back: on steps of 50 ms the stages had it at -0.8 kg, and
 * the casing settled at a depth that was no balance of the two (`flushes`).
 */
import { coolantOf } from '../coolant';
import type { FlowConnection, FlowNode, SimulationState } from '../types';
import { drawAtEnd, drawGasMassFraction, zoneDrawEnthalpy } from './connection-hydraulics';
import { solveMixtureState } from '../mixture-properties';
import { ALL_GAS_SPECIES, gasMass, totalMass, type GasComposition } from '../gas-properties';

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

/** Water the lines take out of a node, kg/s. */
function waterLeaving(node: FlowNode, out: OutLine[]): number {
  let water = 0;
  for (const l of out) water += l.flow * (1 - outGasShare(node, l));
  return water;
}

/**
 * How many times over a step replaces what the node holds, or the water in it if
 * that is more often. Water shares the node with gas, and what the lines take of
 * it can rise many times faster than the water does (a puddle coming up to a
 * nozzle), so that is measured: by how much more they take for a little more
 * water, and between here and the step's average, whichever is the steeper.
 */
export function flushes(node: FlowNode, out: OutLine[], dt: number, average?: FlowNode): number {
  const coolant = coolantOf(node);
  const whole = turnover(node, out, dt), f = node.fluid;
  if (whole > 1 || f.phase === 'liquid' || !(f.mass > 0) || !f.ncg || !(totalMass(f.ncg) > 0)) return whole;
  const now = waterLeaving(node, out);
  let steepest = now / f.mass;
  if (f.phase === 'two-phase') {
    const less = 0.01 * f.mass;
    const drier = withInventory(node, f.mass - less, f.internalEnergy - less * coolant.saturatedLiquidEnergy(f.temperature), f.ncg);
    steepest = Math.max(steepest, (now - waterLeaving(drier, out)) / less);
  }
  const moved = average ? average.fluid.mass - f.mass : 0;
  if (Math.abs(moved) > 1e-3 * f.mass) steepest = Math.max(steepest, (waterLeaving(average!, out) - now) / moved);
  return Math.max(whole, steepest * dt);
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

/** Mass fraction of what a line takes that is gas. */
export function outGasShare(node: FlowNode, line: OutLine): number {
  return node.fluid.ncg ? drawGasMassFraction(node, drawAtEnd(node, line.conn, line.fromEnd, line.flow)) : 0;
}

/** The node holding `mass` kg of water, `energy` J and `ncg` instead. */
export function withInventory(node: FlowNode, mass: number, energy: number, ncg: GasComposition | undefined): FlowNode {
  const s = solveMixtureState(mass, energy, node.volume, ncg, node.fluid.temperature, coolantOf(node));
  return {
    ...node, fluid: {
      ...node.fluid, ncg, mass, internalEnergy: energy, temperature: s.temperature, pressure: s.pressure,
      quality: s.quality, phase: s.phase, gasVolume: s.gasVolume, iceFraction: s.iceFraction,
    },
  };
}

/** How a node's inventory is changing: kg/s of water, mol/s of each gas, W. */
export interface NetRates {
  dMass: number; dEnergy: number; dNcg?: Partial<GasComposition>;
  /** What arrives may change too, as the node it leaves does: from `ramp` below
   *  the dEnergy given to as much above it, W. */
  ramp?: number;
}

/**
 * Add `flow` kg/s of the gas `from` to those rates.
 *
 * Per kg of GAS, not per kg of the composition: the fission product aerosol
 * rides in the same object and is not gas, and the flow handed in was sized
 * as gas (drawGasMassFraction, which asks zoneWaterShare, which counts gas
 * only). Dividing kilograms of gas by a total that the aerosol dominates
 * would deliver a ton of aerosol for a gram of gas - and a space whose only
 * "gas" is a trace of aerosol would turn the whole flow into aerosol, which
 * is how a prompt-criticality preset reached 2e11 mol of caesium iodide in a
 * pipe. With no gas at all there is nothing for the aerosol to ride on.
 */
export function addGasFlow(rates: Partial<GasComposition>, from: GasComposition | undefined, flow: number): void {
  if (flow === 0 || !from) return;
  const gas = gasMass(from);
  if (!(gas > 0)) return;
  const perKg = flow / gas;
  for (const s of ALL_GAS_SPECIES) rates[s] = (rates[s] ?? 0) + perKg * from[s];
}

/** How far from its start to its end a node's average over a step lies, when the
 *  step replaces it z times. */
export function averageShare(z: number): number {
  // (The series, where the two terms cancel)
  return z < 1e-2 ? 0.5 + z / 12 : 1 / -Math.expm1(-z) - 1 / z;
}

/** How far below its course a node lies on average over a step, in units of
 *  ramp x dt, when what arrives ramps up from below its mean to above it. The
 *  node dips and comes back; replaced not at all, its average is a sixth down.
 *  From y' = (2t - 1) - z y, y(0) = 0 over a step of length 1. */
export function rampShare(z: number): number {
  // (The series, where the terms cancel)
  if (z < 0.05) return 1 / 6 - z / 12 + z * z / 40;
  const left = Math.exp(-z);
  return ((1 + left) / z - 2 * (1 - left) / (z * z)) / z;
}

// The average state only sets the PRICE of what leaves; the books are kept by the
// transport. A ten-thousandth of the node's energy is ~0.2 kJ/kg, and asking
// for much less runs into the grain of the steam tables. The answer is taken one
// step beyond it (`closed`): a ten-thousandth of a steam separator is 100 kJ, and
// left there, the same way every step, it put the separator's pressure out by
// 1400 Pa and held the step to 0.17 s.
const PRICE_TOLERANCE = 1e-4;
// The same for the water a gas-bearing node holds, as a share of all it holds.
const WATER_TOLERANCE = 1e-6;

/**
 * A node's average state over a step of dt: U = U0 + phi dt (in - W h(U)), and
 * the same for its water and gas. `net` are its rates with everything leaving
 * at the node's present state.
 */
export function averageState(node: FlowNode, dt: number, net: NetRates, out: OutLine[]): FlowNode {
  const z = turnover(node, out, dt), span = averageShare(z) * dt;
  // A node full of liquid holds what it holds: any mass the solve still has it
  // gaining is an imbalance not yet settled, and 5% more water in the same room
  // is 100 MPa. What it sends out depends on its energy per kilogram alone.
  const full = node.fluid.phase === 'liquid';
  let entering = net.dEnergy - (full ? net.dMass * outEnthalpy(node, out[0]) : 0), waterFlow = 0, gasFlow = 0;
  for (const l of out) {
    entering += l.flow * outEnthalpy(node, l);
    const gasShare = outGasShare(node, l);
    gasFlow += l.flow * gasShare;
    waterFlow += l.flow * (1 - gasShare);
  }

  // (The energy short of `at` counts what leaves at the average, z phi of it, so
  // the dip goes in as large as leaves the right one after that)
  const dip = net.ramp ? net.ramp * dt * rampShare(z) * (1 + averageShare(z) * z) : 0;

  // The flows are fixed for the step, so the node's TOTAL mass runs straight.
  // What they carry of water and of gas is not: each leaves in proportion to
  // its share of that total, so it decays toward what is arriving. Half a gram
  // of steam in a duct of helium replaced every 28 ms, run straight on for
  // 60 ms, came out at -0.6 g. Water and gas have to follow the same law, or
  // the two averages do not add up to the total.
  const ncg = node.fluid.ncg, gas = ncg ? totalMass(ncg) : 0;
  let gasGain = 0;
  if (ncg && net.dNcg) {
    const gains = { ...ncg };
    for (const s of ALL_GAS_SPECIES) gains[s] = net.dNcg[s] ?? 0;
    gasGain = totalMass(gains);
  }
  const held = inventory(node), total = full ? held : held + span * (net.dMass + gasGain);
  if (!(total > 0)) throw new Error(`[FlushedNode] ${node.id}: ${total} kg left after ${span} s`);
  // The average of `m`, changing at `rate` now, when the lines take it
  // `replaced` times over
  const average = (m: number, rate: number, replaced: number): number =>
    (m * (1 + replaced) + span * rate) / (1 + replaced * held / total);
  const water = node.fluid.mass;
  const mass = full ? water : average(water, net.dMass, water > 0 ? span * waterFlow / water : 0);
  if (!(mass >= 0)) throw new Error(`[FlushedNode] ${node.id}: ${mass} kg of water left after ${span} s`);
  let gasAverage = ncg;
  if (ncg && net.dNcg) {
    const replaced = gas > 0 ? span * gasFlow / gas : 0;
    gasAverage = { ...ncg };
    for (const s of ALL_GAS_SPECIES) gasAverage[s] = average(ncg[s], net.dNcg[s] ?? 0, replaced);
  }

  // That is what an evenly mixed node sends out. Where the lines draw the water
  // otherwise, the average is the one that what they draw AT it leads to.
  const gasLeft = gasAverage ? totalMass(gasAverage) : 0;
  const mixed = !full && gasLeft > WATER_TOLERANCE * total && total > mass && (water > 0 || mass > 0);
  /** The gas there is beside `kg` of water. */
  const gasBeside = (kg: number): GasComposition => {
    const rest = { ...gasAverage! };
    for (const s of ALL_GAS_SPECIES) rest[s] *= (total - kg) / gasLeft;
    return rest;
  };
  const first = averageEnergy(node, mass, mixed ? gasBeside(mass) : gasAverage, entering, dip, z, span, out);
  if (!mixed) return first;
  const waterIn = net.dMass + waterFlow;
  // Kilograms `state` has too many for what it sends out. Its water is replaced
  // as often as the outflow's change between start and average says, and no less
  // than the node is: what is not water is gas, and the two make up the total.
  let often = z;
  const over = (state: FlowNode): number => {
    const leaving = waterLeaving(state, out), moved = state.fluid.mass - water;
    often = Math.abs(moved) > 1e-9 * total ? Math.max(z, dt * (leaving - waterFlow) / moved) : z;
    return moved - averageShare(often) * dt * (waterIn - leaving);
  };
  const enough = WATER_TOLERANCE * total;
  let b = first, fb = over(b);
  if (Math.abs(fb) <= enough) return b;
  // More water sends more out, so the answer lies between none and all that
  // arrives (or a node with no gas left in it)
  let lo = 0, hi = Math.min(total, water + dt * Math.max(0, waterIn)), flo = NaN, fhi = NaN;
  for (let i = 0; i < 60 && Math.abs(fb) > enough && hi - lo > enough; i++) {
    const m = b.fluid.mass;
    if (fb < 0) { lo = m; flo = fb; } else { hi = m; fhi = fb; }
    let next = isNaN(flo + fhi) ? m - fb / (1 + averageShare(often) * often) : lo + (hi - lo) * flo / (flo - fhi);
    if (!(next > lo && next < hi) || i % 3 === 2) next = 0.5 * (lo + hi);
    b = averageEnergy(node, next, gasBeside(next), entering, dip, z, span, out);
    fb = over(b);
  }
  return b;
}

/** A node's average state given the water and gas it holds on average. */
function averageEnergy(
  node: FlowNode, mass: number, gasAverage: GasComposition | undefined,
  entering: number, dip: number, z: number, span: number, out: OutLine[],
): FlowNode {
  const at = (energy: number): { state: FlowNode; short: number } => {
    const state = withInventory(node, mass, energy, gasAverage);
    let leaving = 0;
    for (const l of out) leaving += l.flow * outEnthalpy(state, l);
    return { state, short: energy - node.fluid.internalEnergy - span * (entering - leaving) + dip };
  };
  // Secant, from the present energy per kilogram
  let Ua = node.fluid.internalEnergy * (inventory(node) + mass - node.fluid.mass) / inventory(node), a = at(Ua);
  const closed = (U: number, short: number): FlowNode => at(U - short / (1 + averageShare(z) * z)).state;
  if (Math.abs(a.short) <= PRICE_TOLERANCE * Math.abs(Ua)) return closed(Ua, a.short);
  let Ub = Ua - a.short / (1 + averageShare(z) * z), b = at(Ub);
  // (The energy short rises with the energy, but not evenly: what an opening
  // draws turns sharply where the water uncovers it, and a secant drawn across
  // the turn lands on the wrong side of it for ever. So once the answer lies
  // between two energies it is kept there, by halving if the secant will not.)
  let lo = -Infinity, hi = Infinity;
  const bound = (U: number, short: number): void => { if (short < 0) lo = Math.max(lo, U); else hi = Math.min(hi, U); };
  bound(Ua, a.short);
  for (let i = 0; i < 60; i++) {
    if (Math.abs(b.short) <= PRICE_TOLERANCE * Math.abs(Ub)) return closed(Ub, b.short);
    bound(Ub, b.short);
    let Uc = Ub - b.short * (Ub - Ua) / (b.short - a.short);
    if (hi - lo < Infinity && (!(Uc > lo && Uc < hi) || i % 3 === 2)) Uc = 0.5 * (lo + hi);
    Ua = Ub; a = b; Ub = Uc; b = at(Ub);
  }
  throw new Error(`[FlushedNode] ${node.id}: no average state found (replaced ${z.toFixed(1)} times, ` +
    `${b.short} J short of ${Ub} J, ${mass} kg, ${node.fluid.phase})`);
}
