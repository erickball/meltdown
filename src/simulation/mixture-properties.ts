/**
 * Water + non-condensible-gas equilibrium state.
 *
 * A flow node holds m_w kg of water and n mol of NCG sharing one volume V at
 * one temperature. Dalton's law says the steam behaves as if the gas were not
 * there, so the WATER sub-problem is EXACTLY the pure-water problem:
 *
 *     coolant.calculateState(m_w, U_w, V)
 *
 * Same steam tables, same (u,v) dome test, no special cases for "how much
 * water is there". The gas just rides along at its own partial pressure and
 * adds it on top. The only coupling between the two is a single scalar - how
 * the node's internal energy U splits into water energy U_w and gas energy -
 * because they share a temperature:
 *
 *     f(U_w) = U_w + n·Cv·T(U_w) − U_total = 0
 *
 * f is strictly increasing (dT/dU_w > 0), so the root is unique and a
 * bracketed secant finds it in a couple of iterations from the previous
 * step's temperature.
 *
 * WHY THIS SHAPE MATTERS. The obvious alternative - and what this replaced -
 * is to model the mixture directly with a cheap caloric fit
 * (u_f = 4186·(T−273), u_g = 2.375e6 + 1900·(T−273)) and switch to the steam
 * tables once there is "enough" water to trust them. That fit is 19% high on
 * u_g at 600 K and 35% high at 640 K, so the two models disagree badly, and
 * the switch put a step discontinuity into the state function right where a
 * gas node slowly accumulates water - e.g. steam bleeding into a helium loop
 * through an SG tube leak, which crossed the seam with a 110 K / 10 bar jump.
 * A discontinuous state function is poison for both the RK45 error controller
 * (which sees an un-shrinkable error) and the pressure solver (whose dP/dm
 * compliance is meaningless across the step). One code path for every water
 * fraction is what keeps it smooth.
 *
 * THE GAS LIVES IN THE VAPOUR SPACE (2026-09-10). The gas partial pressure
 * is n R T over the room the liquid leaves it, not over the whole node. The
 * steam and the gas share that room (Dalton), so the water sub-problem is
 * still the pure-water problem in the full volume - its own vapour occupies
 * V − V_liquid, and so does the gas. Before this the gas was priced over V:
 * a casing filling with water never compressed its air and never had to
 * vent it, an accumulator never depressurised as it discharged, and a
 * liquid-full node carried its gas as a phantom partial pressure for ever.
 *
 * The liquid-full case is what used to make this "divide by zero": a node
 * whose water fills it at saturation density leaves the gas no room at all.
 * What happens physically is that the gas compresses the liquid - by its
 * own pressure, through the liquid's bulk modulus - until the room it has
 * made holds it at that pressure. The steam tables' compressed-liquid model
 * is exactly that linear compression (P = P_sat + K (v_f − v)/v_f, see
 * water-properties-v4), so the balance closes in one quadratic
 * (`vapourSpace` below) that is exact against the tables in the liquid
 * regime, reduces to V − V_liquid when the liquid's compression does not
 * matter, and is continuous through the dome edge between the two.
 */

import { coolantOf, type Coolant } from './coolant';
import type { WaterState } from './water-properties';
import {
  mixtureCv, mixtureEnergy, temperatureFromEnergy, totalMoles, type GasComposition,
} from './gas-properties';
import type { FlowNode } from './types';

const R_GAS = 8.31446;  // J/(mol·K) - must match gas-properties

/** Bracket for the water's specific internal energy, J/kg.
 *  Low end: ICE at the water model's lowest temperature (150 K), which is
 *    -586 kJ/kg - NEGATIVE, because IAPWS puts u = 0 at saturated liquid at
 *    the triple point and everything colder is below that. This used to read
 *    +1 kJ/kg ("saturated liquid at the triple point"), and that single number
 *    is most of why a gas node whose moisture had frozen could not be solved:
 *    the root the secant was looking for lay outside its own bracket, so the
 *    search ran into the floor and threw "No physical water state anywhere in
 *    u = 1.0..9500.0 kJ/kg". A helium loop blowing down from 70 to 2 bar cools
 *    to ~217 K, where the frost sits near -250 kJ/kg.
 *  High end: steam hot enough that calculateState itself rejects it (5000 K).
 *  These bound the PHYSICS, not the numerics - the solve never needs to be
 *  told how much water there is. */
const U_SPECIFIC_MAX = 9.5e6;

export interface MixtureState {
  temperature: number;      // K - common to water and gas
  pressure: number;         // Pa - total (Dalton)
  steamPressure: number;    // Pa - water's partial pressure
  gasPressure: number;      // Pa - NCG partial pressure
  /** The vapour space, m³: the room the liquid leaves the steam and the gas
   *  to share. The whole node for a gas-only node; V − V_liquid for a
   *  two-phase one; a pocket the gas has opened by compressing the liquid
   *  for a liquid-full one (0 with no gas). See vapourSpace(). */
  gasVolume: number;
  phase: 'liquid' | 'vapor' | 'two-phase';
  /** NON-LIQUID mass fraction of the WATER (vapour + ice). Identical to the
   *  vapour quality above the triple point; see FluidState.quality. */
  quality: number;
  /** Solid (ice) mass fraction of the WATER, 0 at or above the triple point. */
  iceFraction: number;
  waterEnergy: number;      // J
  gasEnergy: number;        // J
  iterations: number;       // secant iterations used (0 = no gas present)
}

/**
 * The room the liquid leaves the gas, and what the gas's pressure does to it.
 *
 * `liquidVolume0` is the liquid at saturation density, m_liquid · v_f(Ts),
 * and Ts the temperature of saturated liquid with its energy (a two-phase
 * node's own temperature). With no gas the vapour space is V − liquidVolume0
 * (zero, not negative, for a compressed liquid). With n moles of gas at
 * temperature T the gas presses on the liquid at P_gas = n R T / V_gas, which
 * squeezes it by y (its density over saturated, less one):
 *
 *     V_gas = V − liquidVolume0 / (1 + y),   P_gas = the pressure water takes
 *                                            to be squeezed by y (liquidOverpressure)
 *
 * For a liquid-full node (V ≤ liquidVolume0) the gas sits in a pocket it has
 * squeezed open: 316 mol of air in an 8 m³ water-full casing gets 0.05 m³
 * at 146 bar, which is what it takes - and why a casing vents its air up
 * the discharge long before that. A node with no liquid has the whole
 * volume. Everything here is continuous through the dome edge (both
 * branches give V − liquidVolume0 → 0 there).
 */
export function vapourSpace(
  liquidVolume0: number, volume: number, gasMoles: number, temperature: number, coolant: Coolant, Ts: number = temperature
): number {
  if (!(liquidVolume0 > 0)) return volume;
  const free = volume - liquidVolume0;
  if (!(gasMoles > 0)) return Math.max(0, free);
  const nRT = gasMoles * R_GAS * temperature, K = coolant.liquidOverpressureSlope(Ts, 0);
  // Water of constant stiffness K makes it a quadratic, which starts the solve
  const give = liquidVolume0 * nRT / K, disc = Math.sqrt(free * free + 4 * give);
  // Two forms of the unknown, so that no step takes a small volume from the
  // difference of two large ones: the squeeze where there is room beside the
  // liquid, the pocket itself where there is none. P·V_gas rises with either.
  if (free >= 0) {
    let y = nRT / (0.5 * (free + disc)) / K;
    for (let i = 0; i < 50; i++) {
      const P = coolant.liquidOverpressure(Ts, y), room = free + liquidVolume0 * y / (1 + y);
      const step = (P * room - nRT)
        / (coolant.liquidOverpressureSlope(Ts, y) * room + P * liquidVolume0 / (1 + y) ** 2);
      y -= step;
      if (Math.abs(step) <= 1e-12 * y) return free + liquidVolume0 * y / (1 + y);
    }
  } else {
    let pocket = 2 * give / (disc - free);
    for (let i = 0; i < 50; i++) {
      const y = (pocket - free) / (volume - pocket), P = coolant.liquidOverpressure(Ts, y);
      const step = (P * pocket - nRT)
        / (P + pocket * coolant.liquidOverpressureSlope(Ts, y) * liquidVolume0 / (volume - pocket) ** 2);
      pocket -= step;
      if (Math.abs(step) <= 1e-12 * pocket) return pocket;
    }
  }
  throw new Error(
    `[Mixture] no vapour space found for ${gasMoles} mol of gas at ${temperature} K beside ${liquidVolume0} m3 ` +
    `of liquid (saturated at ${Ts} K) in ${volume} m3`);
}

/**
 * Density of the liquid in a two-phase node, kg/m³: saturated liquid at the
 * node's temperature, compressed by the gas sharing the vapour space.
 *
 * Saturated density is the liquid at P_sat(T). Under a gas blanket the
 * liquid sits at P_sat + P_gas, and vapourSpace() already squeezes it to make
 * room for the gas - so the liquid really occupies V − V_gas, at ρ_f (1 + y).
 * This is that same statement
 * read back as a density (the two agree to rounding: m_l / (V − V_gas)),
 * written in a form that stays finite when there is no liquid to divide by.
 * No gas gives ρ_f exactly.
 *
 * Without it the hydraulics priced an air-blanketed pool's liquid at
 * 0.017 bar while a liquid-full node beside it was priced at its real
 * 1.2 bar: two columns of the same water at the same temperature with
 * different densities, which is a loop head that drives a phantom
 * circulation through anything connecting them (12.6 g/s through a stopped
 * pump in the sea).
 */
export function twoPhaseLiquidDensity(node: FlowNode): number {
  const f = node.fluid, coolant = coolantOf(node);
  const rho_f = coolant.saturatedLiquidDensity(f.temperature);
  const moles = f.ncg ? totalMoles(f.ncg) : 0;
  if (!(moles > 0)) return rho_f;
  const P_gas = moles * R_GAS * f.temperature / nodeGasVolume(node);
  return rho_f * (1 + coolant.liquidSqueeze(f.temperature, P_gas));
}

/** Liquid volume at saturation density for a water state (the aerosol
 *  convention puts sub-triple ice in the gas: it is not liquid). */
function liquidVolumeAtSaturation(coolant: Coolant, waterMass: number, quality: number, phase: string, temperature: number): number {
  if (phase === 'vapor') return 0;
  const liquidMass = waterMass * (1 - Math.max(0, Math.min(1, quality)));
  if (!(liquidMass > 0)) return 0;
  return liquidMass / coolant.saturatedLiquidDensity(temperature);
}

/** The Ts of vapourSpace: a full liquid's is in its energy, not its temperature. */
function saturationTemperatureOf(coolant: Coolant, phase: string, temperature: number, waterSpecificEnergy: number): number {
  return phase === 'liquid' ? coolant.liquidSaturationTemperature(waterSpecificEnergy) : temperature;
}

/**
 * A node's vapour space, m³. The fluid-state constraint stores the solved
 * value on the fluid (`gasVolume`); a node that has not been through the
 * solve since it was built or loaded gets the same quadratic from its fields.
 */
export function nodeGasVolume(node: FlowNode): number {
  const f = node.fluid;
  const moles = f.ncg ? totalMoles(f.ncg) : 0;
  // A stored value is the solve's answer for the inventory it was solved
  // with. Between a transport step and the next solve a liquid-full node
  // can hold its FIRST moles of gas against a stored 0 (the pocket they
  // open has not been solved yet) - recompute rather than divide by it.
  if (f.gasVolume !== undefined && Number.isFinite(f.gasVolume) && (f.gasVolume > 0 || !(moles > 0))) {
    return f.gasVolume;
  }
  if (f.phase === 'liquid' && !(moles > 0)) return 0;
  const coolant = coolantOf(node);
  const waterEnergy = f.internalEnergy - (f.ncg ? mixtureEnergy(f.ncg, f.temperature) : 0);
  const Ts = saturationTemperatureOf(coolant, f.phase, f.temperature, waterEnergy / f.mass);
  return vapourSpace(
    liquidVolumeAtSaturation(coolant, f.mass, f.quality ?? 0, f.phase, Ts), node.volume, moles, f.temperature, coolant, Ts);
}

/**
 * The pressure of the gas beside a node's liquid, Pa: n R T over the room it
 * has. In a node full of water with none, what a first bubble would be at -
 * what the water is squeezed by - which is where the other ends as n goes to 0.
 */
export function gasPressureBesideLiquid(node: FlowNode): number {
  const f = node.fluid, moles = f.ncg ? totalMoles(f.ncg) : 0;
  if (moles > 0) return moles * R_GAS * f.temperature / nodeGasVolume(node);
  if (f.phase !== 'liquid') return 0;
  const coolant = coolantOf(node), Ts = saturationTemperatureOf(coolant, f.phase, f.temperature, f.internalEnergy / f.mass);
  return coolant.liquidOverpressure(Ts, liquidVolumeAtSaturation(coolant, f.mass, 0, f.phase, Ts) / node.volume - 1);
}

/**
 * Equilibrium (T, P, phase) for `waterMass` kg of water and `ncg` moles of
 * non-condensible gas sharing `volume` m³ with total internal energy
 * `totalEnergy` J.
 *
 * `temperatureGuess` seeds the solve - pass the node's previous temperature.
 * Throws (via calculateState) on states outside the steam tables'
 * physical range, the same as the pure-water path.
 */
export function solveMixtureState(
  waterMass: number,
  totalEnergy: number,
  volume: number,
  ncg: GasComposition | undefined,
  temperatureGuess: number,
  coolant: Coolant
): MixtureState {
  const gasMoles = ncg ? totalMoles(ncg) : 0;

  // -- No gas: the pure-water problem, untouched ---------------------------
  if (gasMoles <= 0) {
    const ws = coolant.calculateState(waterMass, totalEnergy, volume);
    return {
      temperature: ws.temperature,
      pressure: ws.pressure,
      steamPressure: ws.pressure,
      gasPressure: 0,
      gasVolume: ws.phase === 'liquid' ? 0 : vapourSpace(
        liquidVolumeAtSaturation(coolant, waterMass, ws.quality, ws.phase, ws.temperature), volume, 0, ws.temperature, coolant),
      phase: ws.phase,
      quality: ws.quality,
      iceFraction: ws.iceFraction,
      waterEnergy: totalEnergy,
      gasEnergy: 0,
      iterations: 0,
    };
  }

  // -- No water: the pure-gas limit ----------------------------------------
  // A dried-out gas space is a VALID state, not an error.
  //
  // "No water" also covers a water mass so small that, even at the very top
  // of its physical energy range, it cannot change the node's total energy
  // by one representable unit. There the split equation
  //     f(u) = m*u + n*Cv*T(u) - U_total
  // has lost its dependence on u in floating point, so there is no root to
  // find; and V/m has overflowed, so there is no (u, v) state to look up
  // either. This is a statement about double precision, not a physical
  // threshold - it is the exact point at which the mixture and the pure gas
  // stop being distinguishable numbers. It is reached by a node that has
  // boiled dry and is then having its last traces of steam eaten by
  // cladding oxidation, which consumes steam first order in the steam
  // present: an exponential run-down that never crosses zero and used to
  // take the run apart at m ~ 1e-306 kg.
  const waterEnergyResolution = waterMass * U_SPECIFIC_MAX;
  if (waterMass <= 0 ||
      !Number.isFinite(volume / waterMass) ||
      waterEnergyResolution <= Number.EPSILON * Math.abs(totalEnergy)) {
    // Cv depends on temperature, so this is a root find rather than a
    // division - but the energy is monotonic in T and the previous
    // temperature seeds it, so it is one or two Newton steps, and none at
    // all for a monatomic fill like a helium loop (see
    // temperatureFromEnergy).
    const T = temperatureFromEnergy(ncg!, totalEnergy, temperatureGuess);
    const P = (gasMoles * R_GAS * T) / volume;
    return {
      temperature: T,
      pressure: P,
      steamPressure: 0,
      gasPressure: P,
      gasVolume: volume,
      phase: 'vapor',
      quality: 1,
      iceFraction: 0,
      waterEnergy: 0,
      gasEnergy: totalEnergy,
      iterations: 0,
    };
  }

  // -- Both present: solve the energy split --------------------------------
  // Work in the water's SPECIFIC energy so the search range is bounded by
  // physics and independent of how much water there is (grams of humidity in
  // a helium loop search the same interval as a flooded vessel).
  //
  // Not every u in that interval is a real state at THIS specific volume: at
  // liquid-like densities the sub-triple states are bulk ice, which the model
  // does not carry, so calculateState throws below the triple line there. The
  // throw is INFORMATION - it says the trial u is off the cold end of the
  // physical band - so the search uses it to tighten the bracket rather than
  // swallowing it.
  //
  // At DILUTE densities (a gas space with trace moisture, which is the case
  // that matters here) the band is now continuous all the way down: below the
  // triple line the water is an ice-vapour aerosol on the sublimation curve,
  // and the only floor is the model's lowest temperature. That is what makes
  // a blown-down helium loop solvable - the root really is inside the bracket.
  let lo = coolant.modelMinSpecificEnergy();
  let hi = U_SPECIFIC_MAX;

  let water: WaterState | null = null;   // state at the current iterate
  let uAt = NaN;                               // u that produced `water`

  /** f(u) = m·u + U_gas(T(u)) − U_total, strictly increasing in u.
   *  U_gas is the caloric model's own integral rather than n·Cv·T, because
   *  Cv depends on temperature (see THE CALORIC MODEL in gas-properties);
   *  it is still strictly increasing in T, so the bracket still works.
   *  Returns null when (u, v) is not a physical water state. */
  const probe = (u: number): number | null => {
    let ws: WaterState;
    try {
      ws = coolant.calculateState(waterMass, waterMass * u, volume);
    } catch {
      return null;
    }
    water = ws;
    uAt = u;
    return waterMass * u + mixtureEnergy(ncg!, ws.temperature) - totalEnergy;
  };

  /** Evaluate at `u`, walking back toward the known-feasible `anchor` if the
   *  trial state is not physical. Deliberately does NOT touch lo/hi: an
   *  infeasible probe carries no sign information, so letting it move the
   *  bracket can collapse the interval onto nothing. A shortened step toward
   *  the anchor is exactly what a safeguarded method should do here. */
  const probeFeasible = (u: number, anchor: number): { u: number; f: number } | null => {
    let trial = u;
    for (let i = 0; i < 40; i++) {
      const f = probe(trial);
      if (f !== null) return { u: trial, f };
      trial = 0.5 * (trial + anchor);
      if (Math.abs(trial - anchor) < 1e-9 * Math.max(1, Math.abs(anchor))) break;
    }
    return null;
  };

  // Seed the water's specific energy from the previous temperature. Which
  // estimator is well-conditioned depends on who holds the energy:
  //
  //  - Water-dominated: u ~ (U_total − n·Cv·T_prev)/m. Exact bookkeeping.
  //  - Gas-dominated: that SAME subtraction is two nearly-equal numbers over
  //    a tiny mass. For grams of steam in a helium loop the difference is
  //    pure round-off and the "seed" comes out anywhere from negative to
  //    1e11 J/kg. Estimate the water's own energy from T instead - it does
  //    not reference the gas at all, so nothing can cancel. A dilute node is
  //    superheated vapour by construction (v = V/m is enormous), so the
  //    low-density caloric form is the right one.
  const gasEnergyAtGuess = mixtureEnergy(ncg!, temperatureGuess);
  const seedRaw = gasEnergyAtGuess > 0.5 * Math.abs(totalEnergy)
    ? 2.375e6 + 1500 * (temperatureGuess - 273.16)
    : (totalEnergy - gasEnergyAtGuess) / waterMass;
  const seed = clampToRange(seedRaw, lo, hi);

  let first = probeFeasible(seed, 0.5 * (lo + hi));
  if (!first) {
    // Seed unusable (stale temperature, or a node far from equilibrium).
    // Sweep the physical band for any feasible point before giving up.
    for (let e = 3; e <= 6.98 && !first; e += 0.1) {
      const u = Math.pow(10, e);
      const f = probe(u);
      if (f !== null) first = { u, f };
    }
    // Cold tail: the decade ladder above starts at +1 kJ/kg and so cannot see
    // the sub-triple half of the band at all, where u is negative. Walk it
    // linearly from the ice floor up to zero. (Runs only when the warm sweep
    // found nothing, so it costs nothing in normal operation.)
    for (let s = 0; s <= 1.0001 && !first; s += 0.02) {
      const u = lo + s * (0 - lo);
      const f = probe(u);
      if (f !== null) first = { u, f };
    }
  }
  if (!first) {
    throw new Error(
      `[Mixture] No physical water state anywhere in u = ${(lo / 1e3).toFixed(1)}..` +
      `${(hi / 1e3).toFixed(1)} kJ/kg at v=${(volume / waterMass).toExponential(3)} m³/kg. ` +
      `m_water=${waterMass.toExponential(3)} kg, n_gas=${gasMoles.toFixed(1)} mol, ` +
      `U_total=${(totalEnergy / 1e6).toFixed(4)} MJ, V=${volume.toFixed(3)} m³, ` +
      `T_guess=${temperatureGuess.toFixed(1)} K`
    );
  }

  let u0 = first.u;
  let f0 = first.f;
  if (f0 < 0) lo = Math.max(lo, u0); else hi = Math.min(hi, u0);

  // Second point for the secant: a Newton-ish step using an order-of-magnitude
  // water heat capacity. df/du ≈ m·(1 + n·Cv/(m·cv_water)); cv_water ~ 2000
  // J/kg-K is close enough to start, and the secant corrects it immediately.
  const dfdu_seed = waterMass *
    (1 + gasMoles * mixtureCv(ncg!, temperatureGuess) / (waterMass * 2000));
  let u1 = clampToRange(u0 - f0 / dfdu_seed, lo, hi);
  if (Math.abs(u1 - u0) < 1e-9 * Math.max(1, u0)) {
    u1 = clampToRange(u0 + (f0 < 0 ? 1 : -1) * (1e3 + 1e-3 * u0), lo, hi);
  }
  let second = probeFeasible(u1, u0);
  if (!second) {
    throw new Error(
      `[Mixture] Could not find a second feasible point from u=${(u0 / 1e3).toFixed(2)} kJ/kg ` +
      `(v=${(volume / waterMass).toExponential(3)} m³/kg)`
    );
  }
  u1 = second.u;
  let f1 = second.f;
  if (f1 < 0) lo = Math.max(lo, u1); else hi = Math.min(hi, u1);

  // Bracketed secant. Tolerance is on the energy residual relative to the
  // energies it balances, so it means the same thing at every size - the
  // last ug of a film as well as a full vessel - and still means something
  // where the water's and the gas's cancel in the total.
  const tol = (): number => {
    const ofWater = waterMass * u1, ofGas = f1 + totalEnergy - ofWater;
    return 1e-10 * Math.max(Math.abs(totalEnergy), Math.abs(ofWater), Math.abs(ofGas));
  };
  let iterations = 2;
  const MAX_ITER = 40;
  while (iterations < MAX_ITER && Math.abs(f1) > tol()) {
    const denom = f1 - f0;
    let u2 = denom !== 0 ? u1 - f1 * (u1 - u0) / denom : 0.5 * (lo + hi);
    // Safeguard: a secant step that leaves the bracket (or stalls) bisects
    // instead. Guarantees convergence without ever clamping the ANSWER.
    if (!(u2 > lo && u2 < hi)) u2 = 0.5 * (lo + hi);

    const next = probeFeasible(u2, u1);
    if (!next) break;
    u0 = u1; f0 = f1;
    u1 = next.u; f1 = next.f;
    if (f1 < 0) lo = Math.max(lo, u1); else hi = Math.min(hi, u1);
    iterations++;

    if (hi - lo < 1e-9 * Math.max(1, Math.abs(u1))) break;
  }

  // The root is past the TOP of the water model: every water state the
  // tables can price still leaves energy over (f < 0), and nothing above
  // the last one could be priced at all (hi never came down from
  // U_SPECIFIC_MAX - calculateState stops at 5000 K). The node is hotter
  // than the model reaches. Handing back the last feasible state would pin
  // the temperature at the ceiling and quietly drop the excess - up to the
  // 1e-3 acceptance below, which is ~5 K of a 5000 K gas: a clamp. Say what
  // happened instead.
  if (Math.abs(f1) > tol() && f1 < 0 && hi === U_SPECIFIC_MAX) {
    const gasT = temperatureFromEnergy(
      ncg!, totalEnergy - waterMass * u1, temperatureGuess);
    throw new Error(
      `[Mixture] Hotter than the water model reaches: with its ${waterMass.toExponential(3)} kg of ` +
      `water at the hottest state the tables can price (u = ${(u1 / 1e3).toFixed(1)} kJ/kg), the node ` +
      `still has ${(-f1 / 1e6).toFixed(4)} MJ left over, which puts its ${gasMoles.toFixed(1)} mol of gas ` +
      `near ${gasT.toFixed(0)} K. The steam tables stop at 5000 K. Something is heating this node ` +
      `with nowhere for the heat to go (U_total=${(totalEnergy / 1e6).toFixed(4)} MJ, V=${volume.toFixed(3)} m³)`
    );
  }

  if (Math.abs(f1) > 1e7 * tol()) {  // (1e-3 of them)
    throw new Error(
      `[Mixture] Energy split failed to converge after ${iterations} iterations: ` +
      `residual=${(f1 / 1e6).toFixed(6)} MJ of U_total=${(totalEnergy / 1e6).toFixed(6)} MJ. ` +
      `m_water=${waterMass.toExponential(3)} kg, n_gas=${gasMoles.toFixed(1)} mol, ` +
      `V=${volume.toFixed(3)} m³, u_water=${(u1 / 1e3).toFixed(2)} kJ/kg, ` +
      `bracket=[${(lo / 1e3).toFixed(2)}, ${(hi / 1e3).toFixed(2)}] kJ/kg`
    );
  }

  // Make sure the returned properties belong to the converged u, not to some
  // later infeasible probe that bailed out of the loop.
  if (uAt !== u1) probe(u1);
  const ws = water as unknown as WaterState;
  if (!ws) {
    throw new Error('[Mixture] internal error: no water state captured');
  }

  const T = ws.temperature;
  const gasEnergy = mixtureEnergy(ncg!, T);
  // The gas's pressure over the room the liquid leaves it. For a liquid-full
  // node the tables' ws.pressure already carries the compression the water
  // has at v = V/m; the gas pocket squeezes it further, so the gas adds what
  // that further squeeze takes (n R T / V_gas is the whole of it from
  // saturation: vapourSpace). Written as that difference, over the pocket's
  // own volume, so that the no-gas limit
  // lands exactly on the tables, not one rounding off them. Where there is
  // room beside the liquid that form is the difference of two nearly equal
  // volumes over the liquid's: for the first drops of a fog, all rounding
  // (humid air at 1.1 bar came out at 0.05 and 1.27). n R T / V_gas is not.
  const Ts = saturationTemperatureOf(coolant, ws.phase, T, ws.specificEnergy);
  const liquidVolume0 = liquidVolumeAtSaturation(coolant, waterMass, ws.quality, ws.phase, Ts);
  const gasVolume = vapourSpace(liquidVolume0, volume, gasMoles, T, coolant, Ts);
  let gasPressure: number;
  if (volume <= liquidVolume0) {
    const alone = liquidVolume0 / volume - 1;
    const further = liquidVolume0 * gasVolume / (volume * (volume - gasVolume));
    gasPressure = coolant.liquidOverpressureRise(Ts, alone, further);
  } else {
    gasPressure = (gasMoles * R_GAS * T) / gasVolume;
  }

  return {
    temperature: T,
    pressure: ws.pressure + gasPressure,
    steamPressure: ws.pressure,
    gasPressure,
    gasVolume,
    phase: ws.phase,
    quality: ws.quality,
    iceFraction: ws.iceFraction,
    waterEnergy: waterMass * u1,
    gasEnergy,
    iterations,
  };
}

function clampToRange(x: number, lo: number, hi: number): number {
  if (!isFinite(x)) return 0.5 * (lo + hi);
  if (x <= lo) return lo + 1e-6 * (hi - lo);
  if (x >= hi) return hi - 1e-6 * (hi - lo);
  return x;
}
