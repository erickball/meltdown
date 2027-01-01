/**
 * A vessel as two regions, one over the other, that need not be in
 * equilibrium: below the mixture level water with whatever bubbles are in it,
 * above it steam and gas with whatever drops are in it. Each is well mixed
 * and in equilibrium with itself; they share the pressure. A plant vessel
 * built with `twoRegions` is one (operators/vessel-layers.ts).
 *
 * Each region integrates its own mass, energy and gas. The level is not a
 * state: it stands where the two pressures are equal (settle). As it moves,
 * the region that grows does P dV of work on the other (advance).
 *
 * What crosses the level, each in proportion to what there is of it:
 *  - bubbles rising out and drops falling in, at their drift speed;
 *  - stirring: equal volumes of the two swapped at `stirring` m3/s.
 * In a plant so do heat and vapour, through the surface itself
 * (operators/water-surface.ts).
 * With no stirring the phases part; with stirring much faster than the drift
 * the regions become the same mixture, which is the single equilibrium node.
 */
import { WATER } from './coolant';
import type { FlowNode } from './types';
import { solveMixtureState, type MixtureState } from './mixture-properties';
import { ALL_GAS_SPECIES, emptyGasComposition, mixtureEnergy, totalMoles, type GasComposition } from './gas-properties';
import { saturatedLiquidDensity, saturatedLiquidEnergy, saturatedVaporEnergy, saturatedVaporDensity } from './water-properties';
import { driftScales, driftSpeed, WAVES } from './operators/phase-profile';

/** kg of water, J, and mol of each gas. */
export interface Stuff { m: number; U: number; gas?: GasComposition }
export interface Region extends Stuff { V: number; state: MixtureState | undefined }
export interface Vessel { volume: number; P: number; lower: Region; upper: Region }

export const moles = (s: Stuff): number => s.gas ? totalMoles(s.gas) : 0;
const NONE: Stuff = { m: 0, U: 0 };

/** to += what * factor, in place. */
export function addStuff(to: Stuff, what: Stuff, factor: number): void {
  to.m += what.m * factor; to.U += what.U * factor;
  if (!what.gas) return;
  to.gas ??= emptyGasComposition();
  for (const s of ALL_GAS_SPECIES) to.gas[s] += what.gas[s] * factor;
}

export function regionState(s: Stuff, V: number, Tguess: number): MixtureState {
  return solveMixtureState(s.m, s.U, V, s.gas, Tguess, WATER);
}

/** Where the level stands: the split of `volume` that gives both regions one
 *  pressure. The pressure of each only falls with its room, so there is one.
 *  With `work`, the regions get there from `from` and the one that grows
 *  pays the other `P` for every m3. */
export function settle(lower: Stuff, upper: Stuff, volume: number, guess?: Vessel,
  work?: { from: Vessel; P: number }): Vessel {
  const Tl = guess?.lower.state?.temperature ?? 400, Tu = guess?.upper.state?.temperature ?? 400;
  const empty = (s: Stuff): boolean => s.m === 0 && moles(s) === 0;
  if (empty(upper) || empty(lower)) {
    const all = empty(upper) ? lower : upper, state = regionState(all, volume, empty(upper) ? Tl : Tu);
    const full = { ...all, V: volume, state }, none = { ...NONE, V: 0, state: undefined };
    return { volume, P: state.pressure, lower: empty(upper) ? full : none, upper: empty(upper) ? none : full };
  }
  // Too little room for what is in it is past the end of the tables: a
  // pressure higher than any
  const at = (s: Stuff, V: number, T: number): MixtureState | undefined => {
    try { return regionState(s, V, T); } catch { return undefined; }
  };
  let best: Vessel | undefined;
  /** ln of lower pressure over upper pressure, falling as the lower grows. In
   *  terms of the smaller region's room, or it could not be told from none. */
  const mismatch = (Vl: number, Vu: number): number => {
    const W = work ? work.P * (Vl <= Vu ? Vl - work.from.lower.V : work.from.upper.V - Vu) : 0;
    const l = { ...lower, U: lower.U - W }, u = { ...upper, U: upper.U + W };
    const a = at(l, Vl, Tl), b = at(u, Vu, Tu);
    if (!a && !b) throw new Error(`[TwoRegion] ${lower.m} + ${upper.m} kg do not fit in ${volume} m3`);
    if (!a) return Infinity;
    if (!b) return -Infinity;
    best = { volume, P: 0, lower: { ...l, V: Vl, state: a }, upper: { ...u, V: Vu, state: b } };
    return Math.log(a.pressure / b.pressure);
  };
  // x = ln(Vl / Vu)
  const split = (x: number): number => mismatch(volume / (1 + Math.exp(-x)), volume / (1 + Math.exp(x)));
  // A region that starts this step has no room to look near. P V is of the
  // order of a tenth of what steam carries, and less of what water does.
  const room = (r: Region | undefined, s: Stuff): number => r && r.V > 0 ? r.V : guess ? 0.1 * s.U / guess.P : volume / 2;
  let x = Math.log(room(guess?.lower, lower) / room(guess?.upper, upper));
  let f = split(x), lo = x, hi = x, flo = f, fhi = f;
  for (let w = 1e-4; f !== 0 && flo * fhi > 0; w *= 4) {
    if (w > 1e3) throw new Error(`[TwoRegion] no level: ${JSON.stringify({ lower, upper, volume })}`);
    if (f > 0) { lo = hi; flo = fhi; hi = x + w; fhi = split(hi); } else { hi = lo; fhi = flo; lo = x - w; flo = split(lo); }
  }
  // (The tables' pressure moves in steps of about 1e-7 of itself)
  for (let i = 0; i < 200 && Math.abs(f) > 2e-7 && hi - lo > 1e-15 * Math.max(1, Math.abs(lo)); i++) {
    // Illinois, and halving while either end is off the tables
    x = i % 3 < 2 && Number.isFinite(flo) && Number.isFinite(fhi) && flo !== fhi ? (lo * fhi - hi * flo) / (fhi - flo) : (lo + hi) / 2;
    f = split(x);
    if (f > 0) { lo = x; flo = f; fhi /= 2; } else { hi = x; fhi = f; flo /= 2; }
    if (i % 3 === 2) { flo = split(lo); fhi = split(hi); }
  }
  split(x);
  // The tables meet at the edges of the dome only to within their own error, so
  // the pressure of a region standing on one steps there. The saturated-steam
  // line, where a cooling steam space spends its life, steps by 3e-4 on the
  // median and 8e-3 at worst (measured 0.02-215 bar). When the two pressures
  // cross within such a step, no room makes them equal: the level is where they
  // cross, found to the last digit.
  const crossed = hi - lo <= 4e-15 * Math.max(1, Math.abs(lo));
  if (!best || !(Math.abs(f) < (crossed ? 1e-2 : 2e-5))) {
    throw new Error(`[TwoRegion] no level: pressures still e^${f} apart, ${JSON.stringify({ lower, upper, volume })}`);
  }
  // The softer region's, as the stiffer one's is all rounding
  best.P = best.lower.state!.phase === 'liquid' ? best.upper.state!.pressure : best.lower.state!.pressure;
  return best;
}

/**
 * Where a step leaves the vessel that was `from`, its regions holding what
 * came in and went out (`lower`, `upper`: the energy as enthalpy carried).
 *
 * The work the level does is part of the solve, over the whole way from
 * `from`. As a rate it is hopeless for a layer about to vanish: it moves many
 * times what is left in it. Solved for, a layer that lost half of what it held
 * has half the room and the same energy per kg, however thin it is.
 */
export function advance(from: Vessel, lower: Stuff, upper: Stuff): Vessel {
  const { volume } = from;
  const first = settle(lower, upper, volume, from, { from, P: from.P });
  return settle(lower, upper, volume, first, { from, P: (from.P + first.P) / 2 });
}

/**
 * The vessel, with a region that is none any more put in with the other. That
 * is one that has run down to nothing, where the two volumes add up to the
 * larger one alone in double precision; and one with nothing left in it of
 * what makes it a region: with no water below, or no gas above, there is no
 * level between them. It can start again from what next comes into it.
 */
export function fold(v: Vessel): Vessel {
  const { lower: l, upper: u, volume } = v;
  const gone = !(l.V > 0 && u.V > 0) ? undefined
    : l.V + u.V === l.V || u.state!.phase === 'liquid' ? u
    : l.V + u.V === u.V || l.state!.phase === 'vapor' ? l : undefined;
  if (!gone) return v;
  const all: Stuff = { m: l.m, U: l.U, gas: l.gas && { ...l.gas } };
  addStuff(all, u, 1);
  return gone === u ? settle(all, NONE, volume, v) : settle(NONE, all, volume, v);
}

/** The gas in a region (with its steam) and the water, each with its volume. */
export function phasesOf(r: Region): { gas: Stuff & { V: number }; water: Stuff & { V: number } } {
  const none = { ...NONE, V: 0 }, s = r.state;
  if (!s) return { gas: none, water: none };
  if (s.phase === 'vapor') return { gas: { m: r.m, U: r.U, gas: r.gas, V: r.V }, water: none };
  if (s.phase === 'liquid' && !(s.gasVolume > 0)) return { gas: none, water: { m: r.m, U: r.U, gas: r.gas, V: r.V } };
  const steam = s.phase === 'liquid' ? s.gasVolume * saturatedVaporDensity(s.temperature) : r.m * s.quality;
  const gasU = steam * saturatedVaporEnergy(s.temperature) + (moles(r) > 0 ? mixtureEnergy(r.gas!, s.temperature) : 0);
  const gas = { m: steam, U: gasU, gas: r.gas, V: s.gasVolume };
  return { gas, water: { m: r.m - steam, U: r.U - gasU, V: r.V - s.gasVolume } };
}

/** One of the streams across the level: `per second` of what `s` is. */
export interface Leg { up: boolean; s: Stuff & { V: number }; perSecond: number }

/** What the drift and the stirring move across the level. A layer thinner than
 *  the waves is in patches, and trades over those only. */
export function crossing(v: Vessel, area: number, stirring: number): Leg[] {
  const legs: Leg[] = [];
  stirring *= covers(v.lower.V, area) * covers(v.upper.V, area);
  const speed = (r: Region, V: number): number => {
    const T = r.state!.temperature;
    if (T >= 647) return 0;
    return driftSpeed(driftScales({ fluid: { temperature: T, ncg: r.gas, gasVolume: V } } as FlowNode), V / r.V);
  };
  if (v.lower.V > 0) {
    const { gas } = phasesOf(v.lower);
    if (gas.V > 0) legs.push({ up: true, s: gas, perSecond: area * covers(v.lower.V, area) * speed(v.lower, gas.V) / v.lower.V });
    if (stirring > 0) legs.push({ up: true, s: v.lower, perSecond: stirring / v.lower.V });
  }
  if (v.upper.V > 0) {
    const { gas, water } = phasesOf(v.upper);
    if (water.V > 0) legs.push({ up: false, s: water, perSecond: area * covers(v.upper.V, area) * speed(v.upper, gas.V) / v.upper.V });
    if (stirring > 0) legs.push({ up: false, s: v.upper, perSecond: stirring / v.upper.V });
  }
  return legs;
}

/** How much of an opening in the vessel's end a layer of `V` m3 there covers:
 *  all of it once it is deeper than the waves on it. */
export const covers = (V: number, area: number): number => -Math.expm1(-V / area / WAVES);

/** Water at saturation, for filling a vessel: m3 of it. */
export const saturatedWater = (V: number, T: number): Stuff => {
  const m = V * saturatedLiquidDensity(T); return { m, U: m * saturatedLiquidEnergy(T) };
};
export const saturatedSteam = (V: number, T: number): Stuff => {
  const m = V * saturatedVaporDensity(T); return { m, U: m * saturatedVaporEnergy(T) };
};
