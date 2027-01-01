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
import { requireWater } from '../coolant';
import type { FlowConnection, FlowNode, SimulationState } from '../types';
import type { StateRates } from '../rk45-solver';
import { upperRates, WATER_MASS_ROUNDOFF } from '../rk45-solver';
import { addStuff, advance, covers, crossing, fold, phasesOf, regionState, settle, type Leg, type Region, type Stuff, type Vessel } from '../two-region';
import { ALL_GAS_SPECIES, GAS_PROPERTIES, totalMass as ncgTotalMass, type GasSpecies } from '../gas-properties';
import { drawAtEnd, drawGasMassFraction, zoneDrawEnthalpy, type DrawComposition } from './connection-hydraulics';
import { surfaceFlux } from './water-surface';
import { levelOf, openingAboveLevel } from './phase-profile';

const g = 9.81;

/** How fast `s` coming into a region at `perSecond` raises its pressure while
 *  its room stays, Pa/s: steam into air is moles and hardly any heat, by the
 *  tables, which no one number per J and per kg would know. */
export function raises(r: Region, P: number, s: Leg['s'], perSecond: number): number {
  const kg = (x: Stuff): number => x.m + (x.gas ? ncgTotalMass(x.gas) : 0), H = s.U + P * s.V;
  if (perSecond === 0 || (kg(s) === 0 && H === 0)) return 0;
  // A thousandth of what is there, of whichever it is the more of
  const part = 1e-3 / Math.max(Math.abs(kg(s)) / kg(r), Math.abs(H / r.U)), more: Stuff = { m: r.m, U: r.U, gas: r.gas && { ...r.gas } };
  addStuff(more, { m: s.m, U: H, gas: s.gas }, part);
  const T = r.state!.temperature;
  return (regionState(more, r.V, T).pressure - regionState(r, r.V, T).pressure) / part * perSecond;
}

/** Make `node`, solved as one, a vessel of two regions: its phases, parted. */
export function startLayers(node: FlowNode): void {
  requireWater(node, 'a vessel of two regions');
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
  requireWater(node, 'a vessel of two regions');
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

/** What a stream brings into a vessel through one opening. */
export interface Inlet {
  /** kg/s in all; its density at the opening. */
  W: number; rho: number;
  /** Bore of the opening, m, and how much of its momentum points at the surface. */
  d: number; up: number;
  /** m of water over it. */
  depth: number;
}

/** What a jet draws in: Q = 0.32 Q0 x/d (Ricou & Spalding), by its momentum.
 *  A plume's comes out within a tenth of it (Fischer et al. 1979). */
const DRAWN = 0.32 * Math.sqrt(Math.PI) / 2;

/**
 * How fast one stream coming in under the surface swaps steam for water
 * there, m3/s; `room` is the m3/s it takes up once in the water over what
 * so much water would, for the water it has mixed with (kg/s are the same).
 *
 * All in terms of the water: momentum M = W u / rho_water, m4/s2, and buoyancy
 * B = g room, m4/s3. On its way up a stream keeps what momentum it had that
 * way and gains by its buoyancy, or loses by its weight:
 *   M_s^(3/2) = M_up^(3/2) + B x^2 / 1.85^2
 * where a heavy jet stops at the height of Turner (1966), and one with no
 * momentum of its own is a plume. What comes up throws a hump u^2/2g high,
 * which falls back in and carries steam under like any plunging jet (Bin
 * 1993):
 *   Q_g / Q_s = 0.04 Fr^0.28 (L/d_s)^0.4,   Fr = u^2/(g d_s),   L = u^2/2g
 */
export function jetStirring(s: Inlet, rhoWater: number, roomFor: (drawn: number) => number): number {
  if (!(s.W > 0) || !(s.depth > 0)) return 0;
  const M = s.W * s.W / (s.rho * Math.PI * s.d * s.d / 4 * rhoWater), x2 = s.depth * s.depth / (1.85 * 1.85);
  // It mixes with what it would draw in unmixed, which steam does most
  const drawn = DRAWN * s.depth * Math.cbrt(Math.pow(M, 1.5) + g * Math.abs(roomFor(0)) * x2);
  const up = Math.pow(s.up * M, 1.5) + g * roomFor(drawn) * x2;
  if (!(up > 0)) return 0;
  const Ms = Math.cbrt(up * up), Qs = Math.max(s.W / rhoWater, DRAWN * Math.sqrt(Ms) * s.depth);
  const u = Ms / Qs, ds = Math.sqrt(4 * Qs / (Math.PI * u)), Fr = u * u / (g * ds);
  return Qs * 0.04 * Math.pow(Fr, 0.28) * Math.pow(Fr / 2, 0.4);
}

/** m3 that `s`, its U being its enthalpy, takes up at `P`, somewhere near `V`. */
function roomAt(s: Stuff, P: number, V: number, T: number): number {
  // Per kg, for the tables' tolerances to mean the same whatever the flow.
  const kg = s.m + (s.gas ? ncgTotalMass(s.gas) : 0), one: Stuff = { m: 0, U: 0 };
  addStuff(one, s, 1 / kg);
  // Its pressure only falls with its room. Too tight for the tables is a
  // pressure higher than any.
  const over = (x: number): number => {
    const v = Math.exp(x);
    let state;
    try { state = regionState({ ...one, U: one.U - P * v }, v, T); } catch { return Infinity; }
    return Math.log(state.pressure / P);
  };
  let lo = Math.log(V / kg), flo = over(lo), hi = lo, fhi = flo;
  // (Strides short enough that a gas is not asked to cool itself off the cold
  // end of the tables, which would read as too tight)
  for (let w = 1e-4, n = 0; flo * fhi > 0; w = Math.min(4 * w, 0.25), n++) {
    if (n > 100) throw new Error(`[Layers] no room at ${P} Pa for ${JSON.stringify(one)}, from ${V / kg} m3/kg`);
    if (flo > 0) { lo = hi; flo = fhi; hi += w; fhi = over(hi); }
    else { hi = lo; fhi = flo; lo -= w; flo = over(lo); }
  }
  // (As in settle: the tables' pressure moves in steps of about 1e-7)
  let x = lo;
  for (let i = 0, f = flo; i < 100 && Math.abs(f) > 2e-7 && hi - lo > 1e-14; i++) {
    x = i % 3 < 2 && Number.isFinite(flo) && Number.isFinite(fhi) && flo !== fhi ? (lo * fhi - hi * flo) / (fhi - flo) : (lo + hi) / 2;
    f = over(x);
    if (f > 0) { lo = x; flo = f; } else { hi = x; fhi = f; }
  }
  return kg * Math.exp(x);
}

/** The swap at the level made by the streams that come in under it. */
export function stirringOf(state: SimulationState, node: FlowNode): number {
  if (!node.layers!.both) return 0;
  const { lower, P } = node.layers!.at, level = levelOf(node, lower.V);
  const v = lower.V / (lower.m + (lower.gas ? ncgTotalMass(lower.gas) : 0));
  let stirring = 0;
  for (const c of state.flowConnections) {
    if (c.massFlowRate === 0) continue;
    const atFrom = c.massFlowRate < 0;
    if ((atFrom ? c.fromNodeId : c.toNodeId) !== node.id) continue;
    const below = 1 - arrivesAbove(node, c, atFrom);
    if (!(below > 0)) continue;
    const holes = atFrom ? c.fromHoleDiameter : c.toHoleDiameter;
    const z = Math.max(0, (atFrom ? c.fromElevation : c.toElevation) ?? node.height! / 2), d = holes ?? c.hydraulicDiameter;
    // A bore less than its own radius off the floor points up, as in
    // pullThroughVoid. One in the side points across, and so do a sparger's
    // holes: of those only what they let in rises.
    const up = holes ? 0 : 1 - Math.min(1, z / (d / 2));
    const donor = state.flowNodes.get(atFrom ? c.toNodeId : c.fromNodeId)!;
    const all = Math.abs(c.massFlowRate), draw = drawAtEnd(donor, c, !atFrom, all);
    const n = c.flowArea / (Math.PI * d * d / 4), W = all * below / n;
    const what = streamOf(donor, draw, W);
    stirring += n * jetStirring({ W, rho: draw.rho, d, up, depth: level - z }, 1 / v, drawn => {
      const mix: Stuff = { m: what.m, U: what.U, gas: what.gas && { ...what.gas } };
      addStuff(mix, { m: lower.m, U: lower.U + P * lower.V, gas: lower.gas }, drawn / lower.V);
      const plain = drawn + W * v;
      // (Unmixed, near what it took up where it came from)
      const near = drawn > 0 ? plain : W / draw.rho * donor.fluid.pressure / P;
      return roomAt(mix, P, near, drawn > 0 ? lower.state!.temperature : donor.fluid.temperature) - plain;
    });
  }
  return stirring;
}

/** `W` kg/s of what a line draws from `donor`, its U being its enthalpy. */
function streamOf(donor: FlowNode, draw: DrawComposition, W: number): Stuff {
  let H = 0;
  for (const [zone, w] of [['liquid', draw.wLiquid], ['mixture', draw.wMixture], ['vapor', draw.wVapor]] as const) {
    if (w > 0) H += w * zoneDrawEnthalpy(donor, zone, draw);
  }
  const y = drawGasMassFraction(donor, draw), ncg = donor.fluid.ncg;
  if (!(y > 0) || !ncg) return { m: W, U: W * H };
  const gas = { ...ncg }, perKg = W * y / ncgTotalMass(ncg);
  for (const x of ALL_GAS_SPECIES) gas[x] *= perKg;
  return { m: W * (1 - y), U: W * H, gas };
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
  const area = node.volume / node.height!, legs = crossing(at, area, stirringOf(state, node)), both = node.layers!.both;
  const f = both && surfaceFlux(both.lower, both.upper, area);
  if (f) {
    // (Where either is thinner than the waves, over what it covers)
    const wet = area * covers(at.lower.V, area) * covers(at.upper.V, area);
    legs.push({ up: true, s: { m: f.m, U: f.H, V: 0 }, perSecond: wet });
  }
  return { legs, at };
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

