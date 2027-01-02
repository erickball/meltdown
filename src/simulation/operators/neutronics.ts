/**
 * Neutronics Operator
 *
 * Handles reactor power using simplified point kinetics with one
 * delayed neutron group. Also computes reactivity feedback from
 * temperature changes.
 *
 * Physics:
 *   dN/dt = (ρ - β) / Λ * N + λ * C + S
 *   dC/dt = β / Λ * N - λ * C
 *
 * Where:
 *   N = neutron population (proportional to power)
 *   C = delayed neutron precursor concentration
 *   ρ = reactivity (Δk/k)
 *   β = delayed neutron fraction (~0.0065 for U-235)
 *   Λ = prompt neutron lifetime (~1e-4 s for LWRs)
 *   λ = precursor decay constant (~0.08 s⁻¹ effective)
 *   S = neutron source, in the same normalized units as N (see
 *       normalizedNeutronSource below)
 *
 * For stability, this operator subcycles with smaller timesteps
 * since neutronics can be much faster than thermal-hydraulics.
 */

import { coolantOf, requireWater } from '../coolant';
import { coreStretch } from './core-expansion';
import { FlowNode, SimulationState, NeutronicsState } from '../types';
import { PhysicsOperator, cloneSimulationState } from '../solver';
import { latticeReactivity } from '../lattice';

// Differential boron worth at reference moderator density. ~-8 pcm/ppm is
// the textbook PWR value; components may override via boronWorthPerPpm.
export const BORON_WORTH_PER_PPM = -8e-5;

// Water density at which the textbook per-ppm worth is defined (PWR operating
// conditions). The boron term always normalizes by THIS, not by the core's
// anchored reference density: a gas-cooled core anchors its reference at the
// trace-steam density (~0.01 kg/m³), and normalizing by that would hand a
// later-flooded core hundreds of times the physical worth.
export const BORON_REF_WATER_DENSITY = 750; // kg/m³

// ============================================================================
// Fission-product decay heat groups
// ============================================================================

/**
 * Decay heat groups: a 10-group exponential fit to the nominal decay power of
 * ANSI/ANS-5.1-1994 plus U-239 and Np-239, after T_op = 2 years at power (the
 * mean irradiation of an equilibrium core's batches). Each group builds toward
 * fraction*P_fission with time constant 1/lambda and releases its inventory
 * after shutdown. Within 2% of the standard from 1 s to 116 days (% of power):
 *
 *     1 s 5.9    10 s 4.6   100 s 3.1   1000 s 1.9   1 h 1.30   4 h 0.85
 *    10 h 0.66   1 d 0.51   1 wk 0.26   30 d 0.13
 *
 * One mix of fissions stands for every core, as no burnup is tracked: 50%
 * U-235, 8% U-238 (fast), 35% Pu-239, 7% Pu-241, about mid-life in an LWR, and
 * 0.6 captures in U-238 per fission. Shares of 65/7/25/3 or 40/8/42/10 move
 * the fission products' heat by 2% or less. Left out: neutron capture in
 * fission products (a few percent, late), and the curium and plutonium that
 * matter after years. A pebble bed's own standard is DIN 25485.
 *
 * SOURCES of the standard's 23 terms per nuclide:
 *  - U-235, U-238: github.com/bhermanmit/py-pkes (decay_data.py), checked
 *    against the amplitudes in the RELAP5 listing of KAERI/CR-67/99 (one digit
 *    differed, the first of U-238, and was taken from the listing).
 *  - Pu-241, U-239, Np-239: ORNL's TRANSFORM library (decayHeat_94_ANS.mo).
 *  - Pu-239: the 1979 edition's terms, also from TRANSFORM. The 1994 set was
 *    not to be had in full; for U-235 the two editions agree to 0.01% from
 *    10 s on, and the Pu-239 amplitudes that are printed differ in the same way.
 *
 * The long groups are what any accident longer than an afternoon runs on:
 * an HTGR conduction cooldown peaks a day or two after the trip, an LWR
 * boil-off takes hours.
 *
 * Lambdas are log-spaced so a pool's content always means "the group fraction
 * times the power averaged over the last 1/lambda" - which is also what makes
 * a saved state from a different group set migratable (see
 * migrateDecayHeatPools). Fractions: non-negative least squares on relative
 * error over 1 s..116 d.
 *
 * (Lives here rather than with the rate operator that integrates the pools
 * because the neutron source model below reads the pool inventory too.)
 */
export const DECAY_HEAT_GROUPS: ReadonlyArray<{ fraction: number; lambda: number }> = [
  { fraction: 0.00660, lambda: 1 },         // tau 1 s
  { fraction: 0.01285, lambda: 0.1468 },    // tau 7 s
  { fraction: 0.01394, lambda: 0.02154 },   // tau 46 s
  { fraction: 0.00895, lambda: 3.162e-3 },  // tau 5 min
  { fraction: 0.01140, lambda: 4.642e-4 },  // tau 36 min
  { fraction: 0.00462, lambda: 6.813e-5 },  // tau 4.1 h
  { fraction: 0.00324, lambda: 1e-5 },      // tau 1.2 d
  { fraction: 0.00231, lambda: 1.468e-6 },  // tau 7.9 d
  { fraction: 0.00114, lambda: 2.154e-7 },  // tau 54 d
  { fraction: 0.00063, lambda: 3.162e-8 },  // tau 1 yr
];

/**
 * DECAY POOLS OVER A STEP. The groups' time constants run from a second to
 * months, and an explicit step longer than 3.3 of the shortest blows that
 * group up however little it holds: the 1 s group kept every shut-down plant
 * to 3.3 s steps for as long as it ran. Each group's equation is linear and
 * its solution known,
 *   Q(dt) = f P + (Q0 - f P) e^(-lambda dt),
 * so while the solver has stamped the step on the state the pools move at the
 * constant rate that ends there, and the fuel is heated by their mean over the
 * step. The two are one solution: what the pools lose and what they are fed
 * is what they give the fuel, whatever the step. P is each stage's own, so
 * the step sees fission power at its average.
 */
export function decayPoolRates(n: NeutronicsState): number[] {
  const step = n.decayHeatStep;
  return DECAY_HEAT_GROUPS.map((g, i) => step
    ? (g.fraction * n.power - step.from[i]) * -Math.expm1(-g.lambda * step.dt) / step.dt
    : g.lambda * (g.fraction * n.power - n.decayHeatPools![i]));
}

/** The heat the pools give off (W): their mean over the step inside one. */
export function decayPoolHeat(n: NeutronicsState): number {
  const step = n.decayHeatStep;
  if (!step) return (n.decayHeatPools ?? []).reduce((s, q) => s + q, 0);
  return DECAY_HEAT_GROUPS.reduce((s, g, i) => {
    const z = g.lambda * step.dt, fed = g.fraction * n.power;
    return s + fed + (step.from[i] - fed) * -Math.expm1(-z) / z;
  }, 0);
}

/**
 * Re-map decay-heat pools saved under a different group set onto the
 * current one. Each pool divided by its group fraction is the power
 * averaged over that group's time constant, so every current group takes
 * the lagged power of the saved group with the nearest lambda (in log
 * terms). Longer groups than any saved one inherit the slowest saved
 * average - the best estimate of the longer history the save never
 * recorded - which means a core saved shortly after a trip comes back
 * believing it ran at that power for weeks rather than for hours.
 */
export function migrateDecayHeatPools(
  pools: number[],
  savedGroups: ReadonlyArray<{ fraction: number; lambda: number }>,
): number[] {
  if (pools.length !== savedGroups.length) {
    throw new Error(
      `[Neutronics] Cannot migrate ${pools.length} decay-heat pools against a ` +
      `${savedGroups.length}-group table - the saved group set is unknown.`);
  }
  return DECAY_HEAT_GROUPS.map(g => {
    let best = 0;
    for (let i = 1; i < savedGroups.length; i++) {
      if (Math.abs(Math.log(savedGroups[i].lambda / g.lambda)) <
          Math.abs(Math.log(savedGroups[best].lambda / g.lambda))) best = i;
    }
    return g.fraction * pools[best] / savedGroups[best].fraction;
  });
}

/** The 4-group set states were saved with before the long groups existed */
export const LEGACY_DECAY_HEAT_GROUPS_V1: ReadonlyArray<{ fraction: number; lambda: number }> = [
  { fraction: 0.026, lambda: 0.1 },
  { fraction: 0.020, lambda: 0.01 },
  { fraction: 0.012, lambda: 1e-3 },
  { fraction: 0.012, lambda: 1e-4 },
];

/** The 8-group fit to Way-Wigner that came next */
export const LEGACY_DECAY_HEAT_GROUPS_V2: ReadonlyArray<{ fraction: number; lambda: number }> = [
  { fraction: 0.03056, lambda: 1 },
  { fraction: 0.01988, lambda: 0.1 },
  { fraction: 0.01232, lambda: 0.01 },
  { fraction: 0.00795, lambda: 1e-3 },
  { fraction: 0.00477, lambda: 1e-4 },
  { fraction: 0.00339, lambda: 1e-5 },
  { fraction: 0.00155, lambda: 1e-6 },
  { fraction: 0.00191, lambda: 1e-7 },
];

/** Fraction of fission energy that is delayed (deposited via the pools) */
export const DECAY_HEAT_TOTAL_FRACTION = DECAY_HEAT_GROUPS.reduce((s, g) => s + g.fraction, 0);

// ============================================================================
// Neutron source
// ============================================================================
//
// A real core is never a pure multiplier of its own neutrons: it always sits
// on top of a source, so flux and precursors relax to a positive
// source-driven subcritical level instead of decaying toward zero. With the
// source term S in the kinetics,
//
//   dN/dt = (rho - beta)/Lambda * N + lambda * C + S
//   dC/dt = beta/Lambda * N - lambda * C
//
// the subcritical steady state (rho < 0) is
//
//   C_ss = beta * S / (lambda * (-rho)),   N_ss = S * Lambda / (-rho)
//
// which is what keeps a shut-down core at a readable, physical power level
// and makes a restart take the real amount of time instead of climbing out
// of an arbitrary floor (or out of 1e-90).
//
// Source strengths below are physical: neutrons/s emitted in the core. The
// conversion to the normalized units of N (N = P_fission / P_nominal) is
//
//   S = s_n * E_fission / (P_nominal * Lambda)
//
// because the normalized population and the fission power are related by
// P = N * P_nominal = n * E_fission / Lambda for a population n. Note that
// Lambda cancels in the steady state:
//
//   N_ss = s_n * E_fission / (P_nominal * (-rho))
//
// i.e. P_ss = s_n * E_fission * k/(1-k) - source neutrons times the number
// of fissions each one causes by subcritical multiplication. That is the
// number to check this model against, and it has no free parameters.

/**
 * Recoverable energy per fission (J). 200 MeV, the standard LWR value.
 */
export const FISSION_ENERGY = 3.204e-11;

/**
 * Spontaneous-fission neutron yield of U-238: 0.0136 n/(s*g), i.e. 13.6
 * n/(s*kg) (LANL neutron source tables; U-238 SF half-life 8.2e15 y).
 * This is the ONE source term a never-irradiated core cannot be without,
 * so even fresh fuel with no installed source has a positive steady state.
 */
export const U238_SF_YIELD = 13.6; // n/(s*kg of U-238)

/**
 * Neutron emission of an operating core's own irradiated fuel, per kg of
 * heavy metal, when the fission-product inventory is at its full-power
 * equilibrium.
 *
 * Basis: discharged PWR fuel at ~45 GWd/tHM carries ~40 g/tHM of Cm-244
 * whose spontaneous-fission yield is 1.08e7 n/(s*g) - about 4e8 n/s per
 * tonne of heavy metal, and curium dominates the neutron emission of spent
 * LWR fuel. Cm-244 builds up roughly as burnup^3, so a core holding a
 * uniform spread of burnups from fresh to discharge averages ~1/4 of the
 * discharge value: ~1e8 n/s per tonne = 1e5 n/(s*kg HM).
 *
 * ASSUMPTION (stated because the model has no burnup accounting): this term
 * is scaled by the fission-product decay-heat inventory, the only measure of
 * irradiation history the simulation carries. That is exactly right for the
 * photoneutron part of the shutdown source (D(gamma,n) driven by
 * fission-product gammas) but it makes the curium part decay over hours
 * after shutdown, whereas real Cm-244 persists for years (18 y half-life).
 * The consequence is that a core shut down for much longer than the pools'
 * ~3 h memory falls back to the installed source plus U-238 spontaneous
 * fission - roughly an order of magnitude low for an equilibrium core, and
 * three e-foldings of restart ramp, not a qualitative change.
 */
export const IRRADIATED_FUEL_SOURCE_PER_KG_HM = 1e5; // n/(s*kg HM)

/**
 * Default installed startup-source strength (neutrons/s), used when a core
 * does not specify one. Real PWR source assemblies span ~1e8 n/s (a primary
 * Cf-252 capsule) to ~1e9 n/s (a pair of activated Sb-124/Be secondary
 * source assemblies); 1e9 is the strong end of that range and is what a
 * plant that expects to start up from cold, fresh fuel installs.
 *
 * Sanity check on a 1000 MWt core held 5 $ subcritical (rho = -0.0325):
 * P_ss = 1e9 * 3.2e-11 / 0.0325 = 1 W = 1e-9 of nominal - the bottom of the
 * source range on a real startup chart.
 */
export const DEFAULT_STARTUP_SOURCE_RATE = 1e9; // n/s

/**
 * Total neutron source in the core, neutrons/s: the installed startup
 * source, spontaneous fission of the U-238 in the fuel, and the irradiated
 * fuel's own emission scaled by the current fission-product inventory.
 */
export function neutronSourceRate(n: NeutronicsState): number {
  let s = (n.startupSourceRate ?? 0) + (n.spontaneousFissionSource ?? 0);

  const irradiated = n.irradiatedFuelSource ?? 0;
  const pools = n.decayHeatPools;
  if (irradiated > 0 && pools && pools.length > 0 && n.nominalPower > 0) {
    let decayPower = 0;
    for (const q of pools) decayPower += q;
    // Pools sit at DECAY_HEAT_TOTAL_FRACTION * P_nominal after long
    // operation at rated power, which is the state the per-kg figure above
    // is anchored at.
    s += irradiated * decayPower / (DECAY_HEAT_TOTAL_FRACTION * n.nominalPower);
  }

  if (!(s >= 0) || !isFinite(s)) {
    throw new Error(
      `[Neutronics] Non-finite or negative neutron source: startup=${n.startupSourceRate} ` +
      `spontaneous=${n.spontaneousFissionSource} irradiated=${irradiated} ` +
      `pools=${pools} P_nom=${n.nominalPower}. Physics has failed.`
    );
  }
  return s;
}

/**
 * The neutron source in the normalized units of the kinetics equations
 * (fraction of nominal fission power per second):
 *   S = s_n * E_fission / (P_nominal * Lambda)
 */
export function normalizedNeutronSource(n: NeutronicsState): number {
  if (!(n.nominalPower > 0) || !(n.promptNeutronLifetime > 0)) {
    throw new Error(
      `[Neutronics] Cannot normalize the neutron source: nominalPower=${n.nominalPower} W, ` +
      `promptNeutronLifetime=${n.promptNeutronLifetime} s. Physics has failed.`
    );
  }
  return neutronSourceRate(n) * FISSION_ENERGY / (n.nominalPower * n.promptNeutronLifetime);
}

// ============================================================================
// Shared reactivity computation (used by NeutronicsOperator,
// NeutronicsRateOperator, and the factory's t=0 initialization)
// ============================================================================

export interface ReactivityInputs {
  fuelTemp: number;                 // K
  coolantTemp: number;              // K
  coolantDensity: number;           // kg/m³
  relocatedFuelFraction: number;    // 0-1, fuel mass slumped out of the lattice
  /** K - solid moderator temperature (a graphite core's pebble matrix).
   *  Absent where the moderator IS the coolant, as in a water reactor. */
  moderatorTemp?: number;
  /** K - reflector temperature, mass-weighted over its shells. */
  reflectorTemp?: number;
  /** Size, and the coolant round it, of a core that is followed in (coreStretch). */
  fuelStretch?: number;
  widthStretch?: number;
  aroundDensity?: number;
}

export interface ReactivityResult {
  total: number;
  breakdown: NeutronicsState['reactivityBreakdown'];
}

/**
 * Compute total reactivity and its breakdown from the sampled core state.
 *
 * Two feedback models:
 * - Lattice path (n.latticeParams present): the reactivity of the core as it
 *   was built (lattice.ts), at its temperatures and coolant density of this
 *   moment, less the constant burnable-poison worth. The breakdown goes from
 *   the reference conditions to these one step at a time, so that its parts
 *   add up to the total.
 * - Linear path (no latticeParams): classic coefficient * deviation terms
 *   around the reference conditions (presets with validated explicit
 *   coefficients).
 *
 * Added to either: control rods and relocated fuel, and boron and moderator
 * temperature where the design states their worth itself.
 */
export function computeReactivityComponents(
  n: NeutronicsState,
  inp: ReactivityInputs
): ReactivityResult {
  // Control rods: position 0 = inserted = full negative worth
  const rhoRods = -n.controlRodWorth * (1 - n.controlRodPosition);

  // Soluble boron: worth proportional to concentration AND to the water
  // density actually in the core (voiding expels absorber with moderator,
  // so high ppm can flip the net density coefficient positive).
  // A lattice has boron among its coolant's atoms, unless its worth is stated.
  const boronPpm = n.boronPpm ?? 0;
  const boronInLattice = n.latticeParams !== undefined && n.boronWorthPerPpm === undefined;
  let rhoBoron = boronPpm !== 0 && !boronInLattice
    ? (n.boronWorthPerPpm ?? BORON_WORTH_PER_PPM) * boronPpm *
      (inp.coolantDensity / BORON_REF_WATER_DENSITY)
    : 0;

  // Relocated (slumped) fuel has left the moderated critical geometry:
  // shutdown-scale negative worth (recriticality of reflooded debris is
  // out of scope - flagged in operators/corium.ts).
  const rhoRelocation = -0.5 * inp.relocatedFuelFraction;

  let rhoCoolantTemp: number, rhoModeratorTemp: number;

  let rhoExcess: number;
  let rhoDoppler: number;
  let rhoCoolantDensity: number;
  let rhoExpansion: number | undefined;

  if (n.latticeParams) {
    const lp = n.latticeParams;
    const moderatorTemp = n.moderatorTempCoeff === undefined ? inp.moderatorTemp : undefined;
    const { fuelStretch, widthStretch, aroundDensity, ...rest } = inp;
    const at = { fuelTemp: n.refFuelTemp, coolantDensity: n.refCoolantDensity, coolantTemp: n.refCoolantTemp };
    const steps = [
      at, { ...at, fuelTemp: inp.fuelTemp }, { ...at, fuelTemp: inp.fuelTemp, coolantDensity: inp.coolantDensity },
      { ...rest, coolantTemp: n.refCoolantTemp, moderatorTemp }, { ...rest, moderatorTemp },
      { ...rest, moderatorTemp, boronPpm: boronInLattice ? boronPpm : 0 },
    ].map(s => latticeReactivity(lp, s));
    rhoExcess = steps[0] - (n.poisonWorth ?? 0);
    rhoDoppler = steps[1] - steps[0];
    rhoCoolantDensity = steps[2] - steps[1];
    rhoModeratorTemp = steps[3] - steps[2];
    rhoCoolantTemp = steps[4] - steps[3];
    if (boronInLattice) rhoBoron = steps[5] - steps[4];
    if (n.expansion) rhoExpansion = latticeReactivity(lp, { ...inp, moderatorTemp, boronPpm: boronInLattice ? boronPpm : 0 }) - steps[5];
  } else {
    rhoExcess = n.excessReactivity ?? 0;
    rhoDoppler = n.fuelTempCoeff * (inp.fuelTemp - n.refFuelTemp);
    rhoCoolantDensity = n.coolantDensityCoeff * (inp.coolantDensity - n.refCoolantDensity);
    rhoCoolantTemp = n.coolantTempCoeff * (inp.coolantTemp - n.refCoolantTemp);
    rhoModeratorTemp = 0;
  }

  // Graphite, where the design states what warming it does. Both terms are linear slopes about their own reference
  // temperature and read their own thermal node, so each follows the thermal
  // mass it belongs to - the pebble matrix responds promptly, the reflector
  // lags, and that separation comes out of the node temperatures rather than
  // being imposed.
  if (n.moderatorTempCoeff !== undefined && inp.moderatorTemp !== undefined) {
    rhoModeratorTemp = n.moderatorTempCoeff * (inp.moderatorTemp - (n.refModeratorTemp ?? inp.moderatorTemp));
  }
  const rhoReflectorTemp = n.reflectorTempCoeff !== undefined && inp.reflectorTemp !== undefined
    ? n.reflectorTempCoeff * (inp.reflectorTemp - (n.refReflectorTemp ?? inp.reflectorTemp))
    : 0;

  const total = rhoExcess + rhoRods + rhoDoppler + rhoCoolantTemp +
    rhoCoolantDensity + rhoBoron + rhoRelocation +
    rhoModeratorTemp + rhoReflectorTemp + (rhoExpansion ?? 0);

  if (!isFinite(total)) {
    throw new Error(
      `[Neutronics] Non-finite reactivity: excess=${rhoExcess} rods=${rhoRods} ` +
      `doppler=${rhoDoppler} coolantT=${rhoCoolantTemp} density=${rhoCoolantDensity} ` +
      `boron=${rhoBoron} relocation=${rhoRelocation} ` +
      `moderatorT=${rhoModeratorTemp} reflectorT=${rhoReflectorTemp} ` +
      `(T_fuel=${inp.fuelTemp} K, rho_cool=${inp.coolantDensity} kg/m³, ` +
      `T_mod=${inp.moderatorTemp}, T_refl=${inp.reflectorTemp}). Physics has failed.`
    );
  }

  return {
    total,
    breakdown: {
      excess: rhoExcess,
      controlRods: rhoRods,
      doppler: rhoDoppler,
      coolantTemp: rhoCoolantTemp,
      coolantDensity: rhoCoolantDensity,
      boron: rhoBoron,
      moderatorTemp: rhoModeratorTemp,
      reflectorTemp: rhoReflectorTemp,
      ...(rhoExpansion !== undefined ? { expansion: rhoExpansion } : {}),
    },
  };
}

/**
 * Temperatures of the SOLID moderator and reflector a graphite core feeds
 * back on, read off the thermal nodes the factory named.
 *
 * Both are absent for a water reactor, which names no such nodes - its
 * moderator is its coolant and is already carried by the density term.
 *
 * The reflector is mass-weighted across its shells: it is split in two for
 * conduction (an inner shell facing the core, an outer facing the vessel),
 * and reactivity responds to the bulk, not to either face. Weighting by mass
 * rather than averaging keeps a thin inner shell from dominating.
 */
export function getSolidModeratorTemps(
  n: NeutronicsState, state: SimulationState,
): { moderatorTemp?: number; reflectorTemp?: number } {
  const out: { moderatorTemp?: number; reflectorTemp?: number } = {};
  if (n.moderatorNodeIds && n.moderatorNodeIds.length > 0) {
    // A nodalized core: the mass-weighted mean over the matrix cells, which
    // is the basis the design's moderator coefficient was measured on.
    out.moderatorTemp = massWeightedTemp(
      n.moderatorNodeIds, state, 'moderatorNodeIds');
  } else if (n.moderatorNodeId) {
    const node = state.thermalNodes.get(n.moderatorNodeId);
    if (!node) {
      throw new Error(
        `[Neutronics] moderatorNodeId '${n.moderatorNodeId}' names no thermal node, so the ` +
        `solid-moderator feedback has no temperature to act on. A graphite core without its ` +
        `moderator feedback is missing most of its reactivity response.`);
    }
    out.moderatorTemp = node.temperature;
  }
  if (n.reflectorNodeIds && n.reflectorNodeIds.length > 0) {
    out.reflectorTemp = massWeightedTemp(
      n.reflectorNodeIds, state, 'reflectorNodeIds');
  }
  return out;
}

/**
 * Mass-weighted mean temperature of a set of thermal nodes. Weighting by
 * mass rather than averaging keeps a thin cell from counting as much as a
 * thick one - and a nodalized core's cells are deliberately unequal, graded
 * toward the top where the hot ones are.
 */
export function massWeightedTemp(
  ids: string[], state: SimulationState, what: string,
): number {
  let m = 0, mT = 0;
  for (const nodeId of ids) {
    const node = state.thermalNodes.get(nodeId);
    if (!node) {
      throw new Error(
        `[Neutronics] ${what} names '${nodeId}', which is not a thermal node, so the ` +
        `feedback that reads it has no temperature to act on.`);
    }
    m += node.mass;
    mT += node.mass * node.temperature;
  }
  if (!(m > 0)) {
    throw new Error(
      `[Neutronics] the nodes ${ids.join(', ')} named by ${what} have no mass between ` +
      `them, so their mean temperature is undefined.`);
  }
  return mT / m;
}

/**
 * A core's reactivity is that of one liquid: the one its lattice was worked out
 * with, or water where a design states its coefficients. Stops on any other.
 */
export function requireCoreCoolant(n: NeutronicsState, node: FlowNode): void {
  if (!n.latticeParams) return requireWater(node, 'the reactivity of a core with stated coefficients');
  const held = coolantOf(node), expected = n.latticeParams.coolant ?? 'water';
  if (held.id !== expected) {
    throw new Error(`[Neutronics] the reactivity of the core was worked out for ${expected}, and '${node.id}' now holds ${held.name}.`);
  }
}

/**
 * Core-average coolant state for a nodalized core: total water mass over
 * total volume, and the mass-weighted mean temperature. The density is what
 * the steam-ingress worth is a function of, and reading it off one level
 * would be wrong by the ~2x density ratio between core inlet and outlet.
 * `shares` weighs the nodes by something other than their own volume.
 */
export function coreCoolantAggregate(
  ids: string[], state: SimulationState, shares?: number[],
): { temperature: number; density: number } {
  let mass = 0, volume = 0, mT = 0;
  for (const [i, nodeId] of ids.entries()) {
    const node = state.flowNodes.get(nodeId);
    if (!node) {
      throw new Error(
        `[Neutronics] coolantNodeIds names '${nodeId}', which is not a flow node.`);
    }
    const part = shares ? shares[i] / node.volume : 1;
    mass += node.fluid.mass * part;
    volume += node.volume * part;
    mT += node.fluid.mass * part * node.fluid.temperature;
  }
  if (!(volume > 0)) {
    throw new Error(
      `[Neutronics] the coolant nodes ${ids.join(', ')} have no volume between them.`);
  }
  // A dry core has no water to weight a temperature by, so the temperature
  // falls back to the unweighted mean of the levels - which is what the
  // feedback's small spectral term wants anyway.
  const temperature = mass > 0 ? mT / mass
    : ids.reduce((s, i) => s + state.flowNodes.get(i)!.fluid.temperature, 0) / ids.length;
  return { temperature, density: mass / volume };
}

/** The fuel nodes of the core: every cell's, or the one there is. */
export function fuelNodeIdsOf(n: NeutronicsState): string[] {
  return n.fuelNodeIds?.length ? n.fuelNodeIds : n.fuelNodeId ? [n.fuelNodeId] : [];
}

/** The hottest fuel in the core, K; undefined for a plant without one. */
export function peakFuelTemperature(state: SimulationState): number | undefined {
  let peak: number | undefined;
  for (const id of fuelNodeIdsOf(state.neutronics)) {
    const T = state.thermalNodes.get(id)?.temperature;
    if (T !== undefined && !(peak !== undefined && peak >= T)) peak = T;
  }
  return peak;
}

/**
 * Fraction of fuel mass that has relocated (slumped) out of the lattice,
 * from the fuel thermal node's mass vs its initial mass.
 */
export function getRelocatedFuelFraction(n: NeutronicsState, state: SimulationState): number {
  let mass = 0, built = 0;
  for (const id of fuelNodeIdsOf(n)) {
    const node = state.thermalNodes.get(id);
    if (!(node?.initialMass && node.initialMass > 0)) continue;
    mass += node.mass;
    built += node.initialMass;
  }
  return built > 0 ? Math.max(0, Math.min(1, 1 - mass / built)) : 0;
}

// ============================================================================
// Neutronics Operator
// ============================================================================

/**
 * Explicit-Euler point kinetics with internal subcycling. The shipping
 * operator stack uses NeutronicsRateOperator (rate-operators.ts) instead,
 * which hands the same physics to the RK45 error controller.
 *
 * There is no "standby mode" that skips the kinetics after a scram: with a
 * neutron source the subcritical equations have a positive steady state that
 * the integrator walks to on the precursor timescale (~10 s), so the fast
 * mode it was avoiding is gone and nothing has to be floored on the way out.
 */
export class NeutronicsOperator implements PhysicsOperator {
  name = 'Neutronics';

  // Track previous power for rate-of-change detection
  private lastPower: number = 0;
  private lastPowerTime: number = 0;
  private powerRateOfChange: number = 0;  // dP/dt / P (relative rate)

  apply(state: SimulationState, dt: number): SimulationState {
    const n = state.neutronics;

    // If no core is linked, neutronics is disabled - return unchanged
    if (!n.coreId) {
      return state;
    }

    const newState = cloneSimulationState(state);
    const nNew = newState.neutronics;

    const rho = this.computeTotalReactivity(nNew, newState);
    nNew.reactivity = rho;

    // Full point kinetics calculation
    const beta = nNew.delayedNeutronFraction;
    const Lambda = nNew.promptNeutronLifetime;
    const lambda = nNew.precursorDecayConstant;
    const S = normalizedNeutronSource(nNew);

    // Normalized power (N = P / P_nominal)
    let N = nNew.power / nNew.nominalPower;
    let C = nNew.precursorConcentration;

    // Rate equations
    const dN_dt = (rho - beta) / Lambda * N + lambda * C + S;
    const dC_dt = beta / Lambda * N - lambda * C;

    // Update
    N += dN_dt * dt;
    C += dC_dt * dt;

    // No floors: with the source term, N and C relax to the positive
    // subcritical steady state N_ss = S*Lambda/(-rho), C_ss = beta*S/(lambda*(-rho)).
    // A negative value here would be an integration failure, and the solver's
    // state validation (solver.ts) throws on it rather than hiding it.

    // No rate limit on power: a reactivity excursion is quenched by Doppler
    // feedback, which the subcycled kinetics and the thermal operators
    // resolve on their own. (The shipping RK45 path never had one - a
    // prompt-critical prompt-crit.json run peaks at 90x nominal and passes
    // through 90000 %/s, 200 times the 400 %/s this used to allow.)

    // `power` is PROMPT FISSION power, nothing else. Decay heat is carried by
    // the DECAY_HEAT_GROUPS pools, which carry real operating history, and is
    // added to the fuel by HeatGenerationRateOperator - which reads
    // `neutronics.power` as the fission term and nothing more. This path used
    // to blend in its own analytic decay-heat fraction here, so the same field
    // meant two different things depending on which solver was running.
    nNew.power = N * nNew.nominalPower;
    nNew.precursorConcentration = C;

    // Track power rate of change for adaptive timestep
    if (this.lastPowerTime > 0 && state.time > this.lastPowerTime) {
      const dP = nNew.power - this.lastPower;
      const elapsed = state.time - this.lastPowerTime;
      // Relative rate: (dP/dt) / P
      this.powerRateOfChange = Math.abs(dP / elapsed) / Math.max(nNew.power, nNew.nominalPower * 0.01);
    }
    this.lastPower = nNew.power;
    this.lastPowerTime = state.time;

    // Clear SCRAM flag if operator withdraws rods and goes critical
    if (nNew.scrammed && nNew.controlRodPosition > 0.2 && rho > 0) {
      console.log('[Neutronics] Reactor reset from SCRAM - rods withdrawn, now supercritical');
      nNew.scrammed = false;
      nNew.scramTime = -1;
    }

    return newState;
  }

  getMaxStableDt(state: SimulationState): number {
    // If no core, neutronics imposes no constraint
    if (!state.neutronics.coreId) {
      return Infinity;
    }

    // The GLOBAL timestep doesn't need to resolve prompt neutron dynamics -
    // that's handled internally by subcycling. The global timestep needs to
    // capture the feedback coupling: temperatures → reactivity → power → heat.
    //
    // This coupling happens on thermal timescales (seconds), not prompt
    // neutron timescales (milliseconds).

    // If power is very stable (low rate of change), allow larger steps
    // powerRateOfChange is |dP/dt| / P in units of 1/s
    // A rate of 0.01/s means 1% change per second - very stable
    // A rate of 1.0/s means 100% change per second - rapid transient
    if (this.powerRateOfChange < 0.1) {
      // Stable operation - feedback coupling is slow
      // Allow up to 100ms steps
      return 0.1;
    } else if (this.powerRateOfChange < 1.0) {
      // Moderate transient - be more careful
      // Allow up to 20ms steps
      return 0.02;
    } else {
      // Rapid transient - need to track feedback closely
      // Allow up to 5ms steps
      return 0.005;
    }
  }

  /**
   * Get the internal stability timestep for point kinetics.
   * This is used for subcycling within the operator.
   */
  private getInternalMaxDt(state: SimulationState): number {
    const n = state.neutronics;
    const beta = n.delayedNeutronFraction;
    const Lambda = n.promptNeutronLifetime;
    const rho = n.reactivity;

    // Prompt dynamics timescale
    const promptTau = Lambda / Math.abs(rho - beta);

    // Use safety factor for explicit Euler stability
    return Math.min(0.05, promptTau * 0.5);
  }

  getSubcycleCount(state: SimulationState, dt: number): number {
    // If no core, no subcycling needed
    if (!state.neutronics.coreId) {
      return 1;
    }

    // Use internal stability requirement for subcycling
    const maxDt = this.getInternalMaxDt(state);
    if (maxDt >= dt) return 1;

    // Need to subcycle to maintain internal stability
    const count = Math.ceil(dt / maxDt);

    // Cap subcycles to prevent runaway computation
    return Math.min(count, 1000);
  }

  /**
   * Compute total reactivity including all feedback effects
   * Also stores the breakdown in n.reactivityBreakdown for debugging
   */
  private computeTotalReactivity(n: NeutronicsState, state: SimulationState): number {
    const fuelTemp = this.getAverageFuelTemperature(state);
    const coolantTemp = this.getAverageCoolantTemperature(state);
    const coolantDensity = this.getAverageCoolantDensity(state);

    const { total, breakdown } = computeReactivityComponents(n, {
      fuelTemp,
      coolantTemp,
      coolantDensity,
      relocatedFuelFraction: getRelocatedFuelFraction(n, state),
      ...getSolidModeratorTemps(n, state),
      ...coreStretch(n, state, fuelTemp, coolantTemp),
    });

    n.reactivityBreakdown = breakdown;
    n.diagnostics = { fuelTemp, coolantTemp, coolantDensity };

    return total;
  }

  /**
   * Get fuel temperature from the linked fuel thermal node
   */
  private getAverageFuelTemperature(state: SimulationState): number {
    const n = state.neutronics;

    // Use linked fuel node if available
    if (n.fuelNodeId) {
      const fuelNode = state.thermalNodes.get(n.fuelNodeId);
      if (fuelNode) {
        return fuelNode.temperature;
      }
    }

    // No fallback - if fuelNodeId is set but node doesn't exist, that's a configuration error
    if (n.fuelNodeId) {
      throw new Error(`[Neutronics] Fuel node '${n.fuelNodeId}' not found in thermalNodes`);
    }

    // If no fuelNodeId is configured, use reference temperature (no reactor core present)
    return n.refFuelTemp;
  }

  /**
   * Get coolant temperature from the linked coolant flow node
   */
  private getAverageCoolantTemperature(state: SimulationState): number {
    const n = state.neutronics;

    // Use linked coolant node if available
    if (n.coolantNodeId) {
      const coolantNode = state.flowNodes.get(n.coolantNodeId);
      if (coolantNode) {
        return coolantNode.fluid.temperature;
      }
    }

    // No fallback - if coolantNodeId is set but node doesn't exist, that's a configuration error
    if (n.coolantNodeId) {
      throw new Error(`[Neutronics] Coolant node '${n.coolantNodeId}' not found in flowNodes`);
    }

    // If no coolantNodeId is configured, use reference temperature (no reactor core present)
    return n.refCoolantTemp;
  }

  /**
   * Get coolant density from the linked coolant flow node
   */
  private getAverageCoolantDensity(state: SimulationState): number {
    const n = state.neutronics;

    // Use linked coolant node if available
    if (n.coolantNodeId) {
      const coolantNode = state.flowNodes.get(n.coolantNodeId);
      if (coolantNode) {
        requireCoreCoolant(n, coolantNode);
        return coolantNode.fluid.mass / coolantNode.volume;
      }
    }

    // No fallback - if coolantNodeId is set but node doesn't exist, that's a configuration error
    if (n.coolantNodeId) {
      throw new Error(`[Neutronics] Coolant node '${n.coolantNodeId}' not found in flowNodes`);
    }

    // If no coolantNodeId is configured, use reference density (no reactor core present)
    return n.refCoolantDensity;
  }
}

// ============================================================================
// SCRAM Logic (can be triggered by various conditions)
// ============================================================================

export function triggerScram(state: SimulationState, reason: string): SimulationState {
  const newState = cloneSimulationState(state);

  if (!newState.neutronics.scrammed) {
    console.log(`[SCRAM] Reactor scrammed at t=${state.time.toFixed(2)}s - Reason: ${reason}`);
    newState.neutronics.scrammed = true;
    newState.neutronics.scramTime = state.time;
    newState.neutronics.scramReason = reason;
    newState.neutronics.controlRodPosition = 0; // Rods fully inserted
  }

  return newState;
}

/**
 * Reset SCRAM - allows reactor to be restarted after a scram
 * Control rods remain at their current position (typically fully inserted)
 * Operator must manually withdraw rods to restart reactor
 */
export function resetScram(state: SimulationState): SimulationState {
  const newState = cloneSimulationState(state);

  if (newState.neutronics.scrammed) {
    console.log(`[SCRAM] Scram reset at t=${state.time.toFixed(2)}s - Control rods remain at ${(newState.neutronics.controlRodPosition * 100).toFixed(1)}% insertion`);
    newState.neutronics.scrammed = false;
    newState.neutronics.scramTime = 0; // Reset to 0 instead of undefined
    newState.neutronics.scramReason = '';
    // Note: Control rods stay at current position (usually 0 = fully inserted)
    // Operator must manually withdraw them to restart
  }

  return newState;
}

/**
 * Scram setpoint configuration
 */
export interface ScramSetpoints {
  highPower: number;      // % of nominal power (default 125)
  lowPower: number;       // % of nominal power (default 12)
  highFuelTemp: number;   // Fraction of melting point (default 0.95)
  lowCoolantFlow: number; // kg/s (default 10)
}

/**
 * Default scram setpoints (used when no controller is present)
 */
export const DEFAULT_SCRAM_SETPOINTS: ScramSetpoints = {
  highPower: 125,
  lowPower: 12,
  highFuelTemp: 0.95,
  lowCoolantFlow: 10
};

/**
 * Check automatic SCRAM conditions
 * @param state - Current simulation state
 * @param setpoints - Optional scram setpoints (if undefined, returns shouldScram: false for manual-only mode)
 */
export function checkScramConditions(
  state: SimulationState,
  setpoints?: ScramSetpoints
): { shouldScram: boolean; reason: string } {
  // If no setpoints provided, automatic scram is disabled (manual only mode)
  if (!setpoints) {
    return { shouldScram: false, reason: '' };
  }

  const n = state.neutronics;

  // High power SCRAM
  const highPowerFraction = setpoints.highPower / 100;
  if (n.power > n.nominalPower * highPowerFraction) {
    return { shouldScram: true, reason: `High power (>${setpoints.highPower}%)` };
  }

  // Low power SCRAM
  const lowPowerFraction = setpoints.lowPower / 100;
  if (n.power < n.nominalPower * lowPowerFraction) {
    return { shouldScram: true, reason: `Low power (<${setpoints.lowPower}%)` };
  }

  // High fuel temperature
  for (const [, node] of state.thermalNodes) {
    if (node.label.toLowerCase().includes('fuel')) {
      if (node.temperature > node.maxTemperature * setpoints.highFuelTemp) {
        return { shouldScram: true, reason: `High fuel temperature (${node.temperature.toFixed(0)}K)` };
      }
    }
  }

  // Low coolant flow: inflow to the core coolant node (the node neutronics
  // reads its feedback from). Name-based matching ('core' in the node id)
  // silently read zero flow on plants whose core node is named differently.
  if (n.coolantNodeId) {
    let totalCoolantFlow = 0;
    for (const conn of state.flowConnections) {
      if (conn.toNodeId === n.coolantNodeId) totalCoolantFlow += Math.max(0, conn.massFlowRate);
      if (conn.fromNodeId === n.coolantNodeId) totalCoolantFlow += Math.max(0, -conn.massFlowRate);
    }
    // Only scram on low flow if power is significant
    if (totalCoolantFlow < setpoints.lowCoolantFlow && n.power > n.nominalPower * 0.1) {
      return { shouldScram: true, reason: `Low coolant flow (<${setpoints.lowCoolantFlow} kg/s)` };
    }
  }

  return { shouldScram: false, reason: '' };
}
