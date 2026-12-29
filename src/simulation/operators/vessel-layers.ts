/**
 * Two regions in a plant vessel (two-region.ts): the bookkeeping between them
 * and the flow node they make up.
 *
 * The node's own mass, energy and gas stay the totals. What stands above the
 * level is integrated beside them, and what is below it is the difference, so
 * nothing is lost if an operator knows nothing of regions (shareWithUpper).
 * While both are there, a line draws on each as it is, bubbles and drops
 * included, by how much of what it reaches is above the level; streams arrive
 * in the one the nozzle stands in, and each part of a wall trades heat with
 * the one it touches. The node's temperature is the water's.
 *
 * While there is only one region the vessel is an ordinary node.
 */
import type { FlowConnection, FlowNode, SimulationState } from '../types';
import type { StateRates } from '../rk45-solver';
import { upperRates, WATER_MASS_ROUNDOFF } from '../rk45-solver';
import { addStuff, advance, covers, crossing, fold, phasesOf, regionState, settle, type Leg, type Region, type Stuff, type Vessel } from '../two-region';
import { ALL_GAS_SPECIES, GAS_PROPERTIES, totalMass as ncgTotalMass, type GasSpecies } from '../gas-properties';
import { drawAtEnd } from './connection-hydraulics';
import { levelOf, openingAboveLevel } from './phase-profile';

const g = 9.81;

/** Make `node`, solved as one, a vessel of two regions: its phases, parted. */
export function startLayers(node: FlowNode): void {
  if (!(node.height! > 0)) throw new Error(`[Layers] '${node.id}' has no height for a level to stand in`);
  const f = node.fluid;
  const all: Stuff = { m: f.mass, U: f.internalEnergy, gas: f.ncg && { ...f.ncg } };
  const { gas, water } = phasesOf({ ...all, V: node.volume, state: regionState(all, node.volume, f.temperature) });
  const upper: Stuff = { m: gas.m, U: gas.U, gas: gas.gas };
  node.layers = { upper, at: settle({ m: water.m, U: water.U, gas: water.gas }, upper, node.volume) };
  solveLayers(node);
}

/** Work out where the level stands and what each region is, from what they hold. */
export function solveLayers(node: FlowNode): void {
  const L = node.layers!, f = node.fluid;
  const all: Stuff = { m: f.mass, U: f.internalEnergy, gas: f.ncg && { ...f.ncg } };
  let upper: Stuff = { ...L.upper, gas: L.upper.gas && { ...L.upper.gas } };
  let lower: Stuff = { m: all.m, U: all.U, gas: all.gas && { ...all.gas } };
  addStuff(lower, upper, -1);
  // The stages of a step may owe a hair: as for a whole node, what is owed
  // below WATER_MASS_ROUNDOFF is nothing, and the other region pays it. Nor is
  // a region that holds no more than that one: what is in it is the other's.
  const ranOut = (s: Stuff, other: Stuff): boolean => {
    if (s.m < 0 && s.m > -WATER_MASS_ROUNDOFF) { other.m += s.m; s.m = 0; }
    if (s.gas && other.gas) for (const x of ALL_GAS_SPECIES) {
      const n = s.gas[x];
      if (n < 0 && n * GAS_PROPERTIES[x].molecularWeight > -WATER_MASS_ROUNDOFF) { other.gas[x] += n; s.gas[x] = 0; }
    }
    return Math.abs(s.m + (s.gas ? ncgTotalMass(s.gas) : 0)) <= WATER_MASS_ROUNDOFF;
  };
  if (ranOut(upper, lower)) { upper = { m: 0, U: 0 }; lower = all; }
  else if (ranOut(lower, upper)) { lower = { m: 0, U: 0 }; upper = all; }
  for (const [s, name] of [[lower, 'lower'], [upper, 'upper']] as const) {
    if (!(s.m >= 0) || (s.gas && ALL_GAS_SPECIES.some(x => !(s.gas![x] >= 0)))) {
      throw new Error(`[Layers] '${node.id}': the step takes more out of the ${name} region than it holds ` +
        `(${s.m} kg of ${all.m} left; gas ${s.gas && all.gas ? ALL_GAS_SPECIES.filter(x => s.gas![x] !== 0).map(x => `${x} ${s.gas![x]} of ${all.gas![x]}`).join(', ') : 'none'})`);
    }
  }
  const at = fold(advance(L.at, lower, upper));
  L.at = at;
  L.upper = { m: at.upper.m, U: at.upper.U, gas: at.upper.gas && { ...at.upper.gas } };
  const one = at.upper.V > 0 ? at.lower.V > 0 ? undefined : at.upper : at.lower;
  f.pressure = at.P;
  if (one) {
    const s = one.state!;
    L.both = undefined;
    f.temperature = s.temperature; f.phase = s.phase; f.quality = s.quality;
    f.iceFraction = s.iceFraction; f.gasVolume = s.gasVolume;
    return;
  }
  L.both = { lower: asNode(node, 'lower', at.lower, at.P), upper: asNode(node, 'upper', at.upper, at.P) };
  const inWater = phasesOf(at.lower).gas, inSteam = phasesOf(at.upper).gas;
  f.temperature = at.lower.state!.temperature;
  f.phase = 'two-phase';
  f.quality = f.mass > 0 ? (inWater.m + inSteam.m) / f.mass : 0;
  f.iceFraction = 0;
  f.gasVolume = inWater.V + inSteam.V;
}

function asNode(node: FlowNode, which: 'lower' | 'upper', r: Region, P: number): FlowNode {
  const s = r.state!;
  return {
    id: `${node.id}#${which}`, label: node.label, volume: r.V, elevation: node.elevation,
    hydraulicDiameter: node.hydraulicDiameter, flowArea: node.flowArea,
    fluid: {
      temperature: s.temperature, pressure: P, phase: s.phase, quality: s.quality, iceFraction: s.iceFraction,
      gasVolume: s.gasVolume, mass: r.m, internalEnergy: r.U, ncg: r.gas,
    },
  };
}

/**
 * How a region that is all steam or all water answers being squeezed (Pa per
 * part of its room, its energy following by P dV) and heated (Pa/J), by the
 * tables it is solved with; nothing for one that is a mixture. Their
 * differences are taken on the side where it stays what it is.
 */
export function answerOf(r: Region, P: number): { K: number; beta: number } | undefined {
  const { phase, iceFraction, gasVolume, temperature: T } = r.state!;
  if (phase === 'two-phase' || iceFraction > 0 || (phase === 'liquid' && gasVolume > 0)) return undefined;
  const e = 1e-3, dV = e * r.V, dU = 3e-4 * Math.abs(r.U);
  const here = regionState(r, r.V, T).pressure;
  const squeezed = regionState({ ...r, U: r.U + P * dV }, r.V - dV, T).pressure;
  return { K: (squeezed - here) / e, beta: (regionState({ ...r, U: r.U + dU }, r.V, T).pressure - here) / dU };
}

/** How much of what a line brings to its end in `node` comes in above the level. */
export function arrivesAbove(node: FlowNode, conn: FlowConnection, atFrom: boolean): number {
  if (!node.layers!.both) return node.layers!.at.upper.V > 0 ? 1 : 0;
  const opening = (atFrom ? conn.fromOpeningHeight : conn.toOpeningHeight) ?? 0;
  return openingAboveLevel(node, atFrom ? conn.fromElevation : conn.toElevation, opening > 0 ? opening : conn.hydraulicDiameter);
}

/**
 * How fast a jet of `Q` m3/s from a hole `d` wide, `depth` under the surface
 * and pointing at it, swaps steam for water there, m3/s.
 *
 * A round jet draws in the water round it, Q_s = 0.32 Q x/d (Ricou &
 * Spalding), and keeps its momentum M but for its own weight:
 *   M_s^(3/2) = M^(3/2) (1 - (x/z)^2),   z = 1.85 M^(3/4) / (Q |g'|)^(1/2)
 * where z is how high a heavy jet gets (Turner 1966), and a light one gains
 * what a heavy one would lose. What comes up throws a hump u^2/2g high, which
 * falls back in and carries steam under like any plunging jet (Bin 1993):
 *   Q_g / Q_s = 0.04 Fr^0.28 (L/d_s)^0.4,   Fr = u^2/(g d_s),   L = u^2/2g
 */
export function jetStirring(Q: number, d: number, depth: number, buoyancy: number): number {
  if (!(Q > 0) || !(depth > 0)) return 0;
  const M = Q * Q / (Math.PI * d * d / 4);
  const reach2 = 1.85 * 1.85 * Math.pow(M, 1.5) / (Q * Math.abs(buoyancy));
  const left = 1 - Math.sign(-buoyancy) * depth * depth / reach2;
  if (!(left > 0)) return 0;
  const Ms = M * Math.pow(left, 2 / 3), Qs = Q * Math.max(1, 0.32 * depth / d * Math.pow(left, 1 / 3));
  const u = Ms / Qs, ds = Math.sqrt(4 * Qs / (Math.PI * u)), Fr = u * u / (g * ds);
  return Qs * 0.04 * Math.pow(Fr, 0.28) * Math.pow(Fr / 2, 0.4);
}

/** The swap at the level that the lines into the bottom of the vessel make. */
export function stirringOf(state: SimulationState, node: FlowNode): number {
  const both = node.layers!.both;
  if (!both) return 0;
  const rho = both.lower.fluid.mass / both.lower.volume;
  let stirring = 0;
  for (const c of state.flowConnections) {
    if (c.massFlowRate === 0) continue;
    const atFrom = c.massFlowRate < 0;
    if ((atFrom ? c.fromNodeId : c.toNodeId) !== node.id) continue;
    // A bore less than its own radius off the floor points up, as in
    // pullThroughVoid. A jet from the side meets the far wall.
    const z = atFrom ? c.fromElevation : c.toElevation, d = c.hydraulicDiameter;
    const up = z === undefined ? 0 : 1 - Math.min(1, Math.max(0, z) / (d / 2));
    if (!(up > 0)) continue;
    const donor = state.flowNodes.get(atFrom ? c.toNodeId : c.fromNodeId)!;
    const W = Math.abs(c.massFlowRate), stream = drawAtEnd(donor, c, !atFrom, W).rho;
    const holes = c.flowArea / (Math.PI * d * d / 4);
    stirring += up * holes * jetStirring(W / stream / holes, d, levelOf(node, both.lower.volume) - Math.max(0, z!), g * (rho - stream) / rho);
  }
  return stirring;
}

/**
 * Share out what an operator that knows nothing of regions gives a vessel.
 * One that uses up gas (a fire) takes it from where it is, and leaves what
 * comes of it there. Any other (heaters above all) gives to the water as far
 * as that covers what stands in it, and to what is above it for the rest,
 * which is all of it once the water has gone. Water thinner than its waves
 * lies in patches.
 */
export function shareWithUpper(state: SimulationState, rates: StateRates): void {
  for (const [id, r] of rates.flowNodes) {
    const node = state.flowNodes.get(id);
    if (!node?.layers) continue;
    const { lower, upper } = node.layers.at;
    let share = upper.V > 0 ? 1 - covers(lower.V, node.volume / node.height!) : 0;
    const gas = r.dNcg && { ...r.dNcg };
    if (gas) {
      const above = (x: GasSpecies): number => {
        const n = upper.gas?.[x] ?? 0;
        return n > 0 ? n / (n + (lower.gas?.[x] ?? 0)) : 0;
      };
      let used = 0, usedAbove = 0;
      for (const x of ALL_GAS_SPECIES) if (gas[x] < 0) { used -= gas[x]; usedAbove -= gas[x] * above(x); }
      if (used > 0) share = usedAbove / used;
      for (const x of ALL_GAS_SPECIES) gas[x] *= gas[x] < 0 ? above(x) : share;
    }
    if (share > 0 || gas) addStuff(upperRates(r), { m: r.dMass * share, U: r.dEnergy * share, gas }, 1);
  }
}

/** What crosses the level of `node` as things stand. */
export function levelLegs(state: SimulationState, node: FlowNode): { legs: Leg[]; at: Vessel } {
  const at = node.layers!.at;
  return { legs: crossing(at, node.volume / node.height!, stirringOf(state, node)), at };
}

/** Book it: the totals do not change, only what is above the level. */
export function addLevelRates(state: SimulationState, rates: StateRates): void {
  for (const [id, node] of state.flowNodes) {
    if (!node.layers) continue;
    const { legs, at } = levelLegs(state, node);
    for (const { up, s, perSecond } of legs) {
      addStuff(upperRates(rates.flowNodes.get(id)!), { m: s.m, U: s.U + at.P * s.V, gas: s.gas }, up ? perSecond : -perSecond);
    }
  }
}

