/**
 * HydrogenCombustionRateOperator - continuous-rate hydrogen burning.
 *
 * 2 H2 + O2 -> 2 H2O(g), 240 kJ per mol H2 (constant-volume, vapor product).
 *
 * MODEL: one continuous rate equation per node, no discrete ignition event.
 *
 *   R (mol H2/s) = n_H2 * lambda,   lambda = min(lambda_kin, lambda_mix * g)
 *
 * - lambda_kin: CHAIN-BRANCHING kinetics. Whether hydrogen can ignite at all
 *   is decided by a competition for the chain carrier H:
 *
 *       branching     H + O2      -> OH + O      k1
 *       termination   H + O2 + M  -> HO2 + M     k5   (M = any third body)
 *
 *   Following the cycle through (O + H2 -> OH + H, OH + H2 -> H2O + H) one H
 *   goes in and three come out, so branching nets +2 carriers while
 *   termination nets -1. The radical pool therefore grows at
 *
 *       alpha = (2*k1 - k5*[M]) * [O2]        (1/s)
 *
 *   and its SIGN is the ignition threshold - the classic second explosion
 *   limit. Below it every H atom is quenched in microseconds and the mixture
 *   is inert no matter how long you wait; above it the pool multiplies and
 *   ignition follows after an induction time ~ ln(N)/alpha. At 1 bar the two
 *   terms cross within 0.2% of each other at ~924 K, and alpha swings from
 *   -1.2e5 to +1.5e5 /s across 850-1000 K. That is where the practical
 *   threshold comes from: a sign change, not a steep slope.
 *
 *   This replaced a single global Arrhenius (A0*exp(-Ta/T), A0=1e6, Ta=12000).
 *   That form is smooth by construction and cannot be both inert at 620 K and
 *   prompt at 850 K - it only moves 188x across that span where ~1e6 is
 *   needed - so a 2% H2 mixture at 620 K oxidised 38% in two minutes.
 *
 *   Two things fall out that used to be hand-placed:
 *     * OXYGEN STARVATION: alpha carries [O2] directly.
 *     * STEAM INERTING: water is a ~12x more efficient third body than N2 for
 *       the termination step, so a steam-rich gas space raises k5*[M] and
 *       drives alpha negative on its own.
 *
 *   SCOPE: this is the SECOND explosion limit only. Above a few bar there is a
 *   third limit where HO2 stops being a dead end (HO2 + H2 -> H2O2 + H, then
 *   H2O2 -> 2 OH) and ignition reopens by a different route. Deliberately not
 *   modelled - agreed with Erick that hydrogen ignition inside a pressurised
 *   primary is not a scenario of interest. Containment (1-5 bar) is squarely
 *   second-limit territory. If that ever changes, this is the gap.
 *
 * - The "pilot" contribution evaluates the same criterion at the hottest solid
 *   surface wetted by the node's gas, coupled through a small kernel volume
 *   fraction: a hot wall lights the gas next to it, the released heat raises
 *   the bulk temperature, and once the BULK crosses its own threshold the bulk
 *   term takes over. Ignition still EMERGES as thermal runaway rather than
 *   being a coded event - it just now runs away off a real threshold.
 * - lambda_mix = S / L: once burning, the rate is limited by the flame
 *   crossing the node (L, a pipe's length or a room's width), not by kinetics. S is the flame's speed over the ground
 *   (flame-acceleration.ts): the mixture's own laminar burning velocity
 *   (laminarBurningVelocity below, 0.1 m/s at the lean limit to 3.05 at its
 *   rich-of-stoichiometric peak, less with steam or CO2), times its expansion,
 *   times what stirring and folding among the things in the node make of it.
 *   It used to be the laminar velocity bare, which had rich gas take seconds
 *   to cross a bed of ice baskets, and the ice soak up the heat meanwhile.
 * - g: the flammability envelope, applied to the PROPAGATION term only. A
 *   lower flammability limit is a statement about whether a flame front can
 *   sustain itself against its own heat loss - it is not a statement about
 *   kinetics, and multiplying the kinetic term by it (as this used to) both
 *   double-counted the composition and left a fat tail: the logistic still
 *   passes 8% of the rate at 39% of the LFL.
 *
 *   The steam term in g is NOT a double-count of the third-body effect above.
 *   They are different physics on different questions: third-body efficiency
 *   decides whether the chain can branch (ignition), while steam's thermal
 *   ballast decides whether a front can propagate once lit. The empirical 55%
 *   figure is a propagation limit, so it belongs here. Reassuringly the two
 *   agree in magnitude - 55% steam raises the branching crossover by ~172 K.
 *
 * Ignition sources represented:
 * - Bulk gas temperature (autoignition).
 * - Hot solid surfaces (fuel debris, overheated structures) via the pilot
 *   term over the node's convection connections.
 * - PLACEHOLDER until the electrical system exists: a node that IS a
 *   running pump is treated as containing a ~700 K igniter surface
 *   (brushes/windings arcing). Deterministic-but-weak rather than
 *   stochastic; revisit when electric power is modeled.
 *
 * Bookkeeping (exactly conservative by construction):
 * - dNcg.H2 -= R, dNcg.O2 -= R/2: the removed moles' thermal energy stays
 *   in the node's internalEnergy (the NCG/water split re-attributes it).
 * - dMass += R * 0.018: product steam joins the water inventory.
 * - dEnergy += R * DELTA_U: the reaction energy; what the product steam
 *   holds is paid out of this release.
 *
 * CO COMBUSTION (MCCI generates CO): CO + 1/2 O2 -> CO2, 280 kJ/mol CO
 * (constant volume). CO rides the same rate machinery as H2 - one lambda,
 * shared O2 budget - with two differences grounded in the chemistry:
 * - Flammability: the fuels support each other. The lower-limit gate is a
 *   Le Chatelier sum (xH2/4% + xCO/12.5%), so a mixture lean in both can
 *   still burn if the sum crosses 1, and MCCI's H2 makes its CO ignitable.
 * - Rate: CO oxidation (via OH radicals) is distinctly slower than H2 - its
 *   laminar burning velocity is ~1/5 of hydrogen's - so the CO burn rate
 *   carries that factor (CO_RATE_FACTOR, now the quotient of the two measured
 *   velocities rather than a round 0.3).
 */

import { coolantOf, WATER } from '../coolant';
import { STEAM_OFFSET } from '../crossing';
import type { ConvectionConnection, FlowNode, SimulationState } from '../types';
import { RateOperator, StateRates, createZeroRates } from '../rk45-solver';
import {
  emptyGasComposition, totalMoles, H2_FLAMMABILITY,
  speciesEnergy, gasParticipant, reactionEnergyRelease,
  speciesCv, mixtureCv, steamIdealCv, T_REF,
  type GasComposition,
} from '../gas-properties';
import { waterVaporParticipant } from '../graphite';
import { steamSpecificEnergy } from './connection-hydraulics';
import { nodeGasVolume } from '../mixture-properties';
import { nodeFlame, type NodeFlame } from './flame-acceleration';

/** Smooth logistic gate: ~0 below (x0 - few*width), ~1 above (x0 + few*width) */
function gateAbove(x: number, x0: number, width: number): number {
  return 1 / (1 + Math.exp(-(x - x0) / width));
}

// ---------------------------------------------------------------------------
// Laminar burning velocity
// ---------------------------------------------------------------------------

/**
 * Laminar burning velocity of hydrogen in air (m/s) at 298 K and 1 atm, as a
 * function of equivalence ratio - the measured curve, read off the compilation
 * in Konnov, "Remaining uncertainty in the laminar burning velocity of
 * hydrogen flames", Combust. Flame 152 (2008) 507-528, which reviews the
 * experimental sets, and Lewis & von Elbe, "Combustion, Flames and Explosions
 * of Gases", 3rd ed. The scatter between measurement techniques is 10-15%
 * across most of the range, which is the accuracy claimed for these numbers -
 * no better, and far better than one constant.
 *
 * THE SHAPE IS THE POINT, and it is why this is a table rather than a formula:
 *
 *  - It spans a factor of THIRTY. 0.1 m/s at the 4% lean limit (phi 0.1),
 *    3.05 m/s at the peak. A barely-flammable cloud does not burn at the
 *    stoichiometric rate, which is what a single constant asserted.
 *  - It PEAKS RICH, near phi 1.75-2.0, not at stoichiometric (2.10 m/s) and
 *    not at peak flame temperature (phi ~ 1.05). That is hydrogen's
 *    preferential diffusion: H2 diffuses into the reaction zone faster than
 *    the heat diffuses out, so a mixture with excess fuel enriches its own
 *    flame front. No thermal theory reproduces it - a one-step Arrhenius on
 *    the adiabatic flame temperature puts the peak at phi ~ 1 and
 *    under-predicts the lean branch by three orders of magnitude, because
 *    lean hydrogen flames are held up by chain branching rather than by
 *    thermal runaway (the same reason the ignition criterion in this file is a
 *    branching balance and not an Arrhenius).
 *  - It goes to ZERO at both limits, continuously, so the flammability limits
 *    fall out of the burning velocity itself rather than being asserted on top
 *    of it. The endpoints at phi = 0 and beyond the rich limit are exact: no
 *    fuel and no oxidant are both "no flame".
 */
const H2_AIR_BURNING_VELOCITY: ReadonlyArray<readonly [number, number]> = [
  // phi    S_L (m/s)
  [0.00, 0.00],
  [0.10, 0.10],   // 4.0% H2 - the lean flammability limit
  [0.25, 0.30],
  [0.50, 0.95],
  [0.75, 1.60],
  [1.00, 2.10],   // stoichiometric, 29.6% H2
  [1.25, 2.55],
  [1.50, 2.85],
  [1.75, 3.05],   // the peak sits RICH of stoichiometric
  [2.00, 3.05],
  [2.50, 2.80],
  [3.00, 2.45],
  [4.00, 1.75],
  [5.00, 1.20],
  [7.14, 0.35],   // 75% H2 - the rich flammability limit
  [8.00, 0.00],
];

/** Linear interpolation of the table above; zero outside it, which is what
 *  "beyond the flammability limits" means. */
function h2AirBurningVelocity(phi: number): number {
  const t = H2_AIR_BURNING_VELOCITY;
  if (!(phi > 0) || phi >= t[t.length - 1][0]) return 0;
  let i = 0;
  while (i + 2 < t.length && t[i + 1][0] <= phi) i++;
  const [p0, s0] = t[i], [p1, s1] = t[i + 1];
  return s0 + (s1 - s0) * (phi - p0) / (p1 - p0);
}

/**
 * How sensitive a hydrogen flame's burning velocity is to its own flame
 * temperature, as a logarithmic slope: d ln S_L / d ln T_ad.
 *
 * Thermal flame theory gives S_L^2 ~ alpha * omega with omega carrying
 * exp(-Ea/RT_ad), so S_L ~ exp(-Ea/(2 R T_ad)), whose logarithmic slope in
 * T_ad is Ea/(2 R T_ad) - half the Zel'dovich number. With Ea = 150 kJ/mol
 * (reported overall activation energies for H2-air flames scatter over
 * 120-170 kJ/mol depending on equivalence ratio - Konnov, op. cit., Sec. 5)
 * and a stoichiometric flame near 2400 K, that is 3.8.
 *
 * USED AS A POWER LAW, NOT AS THE EXPONENTIAL ITSELF, and the difference
 * matters: exp(-Ea/2RT) has a 1/T^2 sensitivity that is correct near a hot
 * flame and absurd away from one. A 1% hydrogen cloud has no flame, and its
 * notional T_ad is a few tens of kelvin above ambient; asking the exponential
 * to compare that against a preheated version of itself returns factors of
 * ten thousand, which is how the first version of this correlation had a
 * sub-flammable containment burning at 200 m/s. Linearising the exponential
 * about a real flame - which is what a fixed logarithmic slope is - keeps the
 * physics where the physics applies and stays bounded everywhere else.
 */
const FLAME_TEMPERATURE_SENSITIVITY = 3.8;

/**
 * Measured exponent in S_L ~ T_u^n for the PREHEAT of H2-air flames: n = 1.7,
 * i.e. S_L roughly 2.4x from 298 K to 500 K. Koroll & Mulpuru's H2-air
 * measurements and the compilations give 1.5-1.75; the containment literature
 * uses 1.7.
 *
 * Kept as the measured exponent rather than derived, because the two
 * mechanisms that make it up - the unburnt gas's thermal diffusivity
 * (alpha ~ T^1.75, so sqrt(alpha) ~ T^0.875) and the hotter flame's faster
 * chemistry - are hard to split without double-counting, and the measurement
 * is unambiguous.
 *
 * A CAVEAT WORTH STATING: it is evaluated on the NODE's temperature, which in
 * a well-mixed lump is the mean of burnt and unburnt gas. A real flame front
 * always runs into gas that its own products have not yet heated, so this
 * model's deflagrations accelerate through the burn somewhat more than a real
 * one does. Representing that properly needs a burnt/unburnt split the node
 * does not have.
 */
const FLAME_PREHEAT_EXPONENT = 1.7;

/** The temperature the flame's own heat capacity is evaluated at (K) - a
 *  representative point between the unburnt gas and the burnt, held fixed so
 *  that the actual mixture and the reference mixture are priced the same way
 *  and the ratio means something. */
const FLAME_CV_TEMPERATURE = 2000;

/** Moles of O2 one mole of either fuel burns: H2 + 1/2 O2 -> H2O and
 *  CO + 1/2 O2 -> CO2 take the same half mole, which is why one equivalence
 *  ratio serves both. */
const STOICH_O2_PER_FUEL = 0.5;

/**
 * Laminar burning velocity of a node's gas (m/s) - what replaces the flat
 * `S_FLAME = 3`.
 *
 *     S_L = S_L0(phi) * (T_u/298)^1.7 * (T_ad / T_ad,dry-air-at-T_u)^3.8
 *
 * Three factors, each doing one job, and the second and third are exactly 1
 * for a dry H2-air mixture at 298 K - so the measured table is reproduced by
 * construction and the rest only expresses DEPARTURES from it:
 *
 *  1. S_L0(phi): the measured H2-air curve (H2_AIR_BURNING_VELOCITY), on the
 *     equivalence ratio of both fuels together, since CO burns with the same
 *     half mole of oxygen H2 does. This is the factor of thirty, and the
 *     rich-shifted peak, and both flammability limits.
 *  2. PREHEAT, the measured exponent (FLAME_PREHEAT_EXPONENT).
 *  3. DILUTION, as the flame temperature it costs, raised to the flame's own
 *     logarithmic sensitivity to that temperature
 *     (FLAME_TEMPERATURE_SENSITIVITY). This is what makes STEAM AND CO2
 *     INERT: they take no part in the reaction and they carry heat capacity,
 *     so they lower T_ad and the flame slows. It is the mechanism, not a
 *     diluent gate - and because the caloric model prices every species'
 *     heat capacity properly, CO2 (52 J/mol-K at 2000 K) inerts harder than
 *     steam (42) which inerts harder than nitrogen (28), as an OUTPUT rather
 *     than a table. Oxygen starvation comes in here too, through the burnable
 *     fraction, and so does enrichment: a mixture in pure oxygen rather than
 *     air gets a hotter flame and a faster one.
 *
 *     The reference it is measured against is the SAME equivalence ratio in
 *     dry air at the SAME temperature - not at 298 K - so that preheat lives
 *     entirely in factor 2 and cannot be counted twice here.
 *
 * T_ad is a one-step constant-volume energy balance with no dissociation
 * (T_u plus the release over the mixture's own cv, below), so it reads high
 * for a hot flame - 3250 K
 * against the ~2900 K a stoichiometric constant-volume H2-air flame really
 * reaches. The error is in both the actual and the reference value and largely
 * cancels in their RATIO, which is the only place the number is used. Where it
 * does not cancel is an exotic case like stoichiometric H2 in pure oxygen,
 * where dissociation is most of the answer: the model returns about 32 m/s
 * against a measured 11, i.e. 3x fast. Stated rather than guarded.
 *
 * This is the speed into still gas ahead. The flame's speed over the ground is
 * several times more and up to hundreds (flame-acceleration.ts).
 *
 * Exported for direct testing of the correlation.
 */
export function laminarBurningVelocity(
  ncg: GasComposition,
  steamMoles: number,
  Tu: number,
  deltaUH2: number,     // J/mol H2, the derived reaction release
  deltaUCO: number,     // J/mol CO
): number {
  const nNcg = totalMoles(ncg);
  const total = nNcg + steamMoles;
  if (!(total > 0) || !(Tu > 0)) return 0;
  const xH2 = ncg.H2 / total, xCO = ncg.CO / total, xO2 = ncg.O2 / total;
  const fuel = xH2 + xCO;
  if (!(fuel > 0) || !(xO2 > 0)) return 0;
  const phi = fuel / (xO2 / STOICH_O2_PER_FUEL);
  const S0 = h2AirBurningVelocity(phi);
  if (!(S0 > 0)) return 0;

  // Heat released per mole of MIXTURE, limited by whichever of fuel and oxygen
  // runs out - the same stoichiometric limitation the burn rate itself has.
  const burnable = Math.min(fuel, xO2 / STOICH_O2_PER_FUEL);
  const release = burnable * (xH2 * deltaUH2 + xCO * deltaUCO) / fuel;
  if (!(release > 0)) return 0;

  // Heat capacity per mole of mixture, steam included, at the flame's own
  // scale. Constant volume, because a deflagration inside a closed node is.
  const cvMix = (nNcg * mixtureCv(ncg, FLAME_CV_TEMPERATURE) +
    steamMoles * steamIdealCv(FLAME_CV_TEMPERATURE)) / total;
  if (!(cvMix > 0)) return 0;
  const Tad = Tu + release / cvMix;

  // The dilution reference: the SAME equivalence ratio in dry air at the SAME
  // unburnt temperature, priced by the same recipe so the two estimates are
  // comparable. Dry air at equivalence ratio phi is
  // x_H2 = 0.42 phi / (1 + 0.42 phi) with the rest air in its 21/79 split
  // (0.42 = 2 * 0.21, the hydrogen one mole of air's oxygen burns).
  const xH2r = 0.42 * phi / (1 + 0.42 * phi);
  const xO2r = 0.21 / (1 + 0.42 * phi);
  const xN2r = 0.79 / (1 + 0.42 * phi);
  const releaseRef = Math.min(xH2r, xO2r / STOICH_O2_PER_FUEL) * deltaUH2;
  const cvRef = xH2r * speciesCv('H2', FLAME_CV_TEMPERATURE) +
    xO2r * speciesCv('O2', FLAME_CV_TEMPERATURE) +
    xN2r * speciesCv('N2', FLAME_CV_TEMPERATURE);
  const TadRef = Tu + releaseRef / cvRef;
  if (!(Tad > 0) || !(TadRef > 0)) return 0;

  const dilution = Math.pow(Tad / TadRef, FLAME_TEMPERATURE_SENSITIVITY);
  return S0 * Math.pow(Tu / T_REF, FLAME_PREHEAT_EXPONENT) * dilution;
}

// ---------------------------------------------------------------------------
// Chain-branching rate constants (cm3/mol/s and cm6/mol2/s, T in K)
// ---------------------------------------------------------------------------
/** H + O2 -> OH + O  (branching). Ea ~ 71 kJ/mol. */
function kBranch(T: number): number {
  return 3.52e16 * Math.pow(T, -0.7) * Math.exp(-8590 / T);
}
/** H + O2 + M -> HO2 + M  (termination), for M = N2. Species efficiencies
 *  are applied to the concentration, not here.
 *
 *  The prefactor is calibrated so that 2*kBranch = kTerminate*[M] lands the
 *  second explosion limit at ~855 K in dry air at 1 atm, which is where it is
 *  measured. Published low-pressure-limit values for M = N2 scatter by a
 *  factor of ~2-3 either side of this; the un-calibrated Troe form put the
 *  crossover at 920 K, i.e. the model would have been ~65 K MORE reluctant to
 *  ignite than reality - the wrong direction to err in a safety sandbox. */
function kTerminate(T: number): number {
  return 2.90e19 * Math.pow(T, -1.42);
}

/**
 * Third-body efficiency for H + O2 + M -> HO2 + M, relative to N2 = 1.
 *
 * These are why steam inerting is not a separate rule: water is an order of
 * magnitude better than nitrogen at carrying off the collision energy, so a
 * steam-rich gas space quenches the chain on its own.
 */
const THIRD_BODY_EFFICIENCY: Record<string, number> = {
  H2O: 12,    // steam - the reason steam inerts
  CO2: 3.8,
  H2: 2.5,
  CO: 1.9,
  N2: 1.0,
  O2: 0.78,
  Ar: 0.5,
  He: 0.5,
  Xe: 0.5,
  // The fission product classes are an aerosol trace: their efficiency is
  // immaterial at the concentrations they reach, and 1.0 is the default
  // anything unlisted would get anyway.
  I: 1.0, Cs: 1.0, Te: 1.0, BaSr: 1.0, Ru: 1.0, Ce: 1.0, La: 1.0, Ag: 1.0,
};

/** Where a node's gas is: above the level of one whose water has a temperature of its own. */
const gasOf = (node: FlowNode): FlowNode => node.layers?.both?.upper ?? node;

/** A node's flame as things stand. */
export interface BurningFlame extends NodeFlame {
  /** 1/s: the share of its fuel burnt per second. */
  burnRate: number;
  /** Lit well enough that it goes as fast as the flame does. */
  alight: boolean;
  gas: GasComposition; steamMoles: number;
}

/** What touches the gas of each node. */
export function surfacesByNode(state: SimulationState): Map<string, ConvectionConnection[]> {
  const out = new Map<string, ConvectionConnection[]>();
  for (const c of state.convectionConnections) {
    const list = out.get(c.flowNodeId);
    if (list) list.push(c); else out.set(c.flowNodeId, [c]);
  }
  return out;
}

export class HydrogenCombustionRateOperator implements RateOperator {
  name = 'HydrogenCombustion';

  /**
   * Chemical release per mol H2, H2 + 1/2 O2 -> H2O(g), DERIVED from
   * formation enthalpies, on the scale nodes store their energy on. Near 276
   * kJ/mol: the 242 a table quotes, and 34 more that the new steam holds on
   * the steam tables' scale over what the hydrogen and oxygen held on theirs.
   */
  private static readonly DELTA_U = reactionEnergyRelease(
    [gasParticipant('H2', 1), gasParticipant('O2', 0.5)],
    [waterVaporParticipant(1)]);
  /** Chemical release per mol CO, CO + 1/2 O2 -> CO2. Derived; ~283 kJ/mol
   *  against the 280 this used to carry. */
  private static readonly DELTA_U_CO = reactionEnergyRelease(
    [gasParticipant('CO', 1), gasParticipant('O2', 0.5)],
    [gasParticipant('CO2', 1)]);
  /** CO lower flammability limit in air (dry CO ~12.5%) */
  private static readonly CO_LOWER_LIMIT = 0.125;
  /**
   * CO burns slower than H2, and the factor IS a ratio of burning velocities -
   * the same quantity laminarBurningVelocity now returns for the H2 side, so
   * it is sourced the same way rather than being a round number.
   *
   * Moist CO-air at stoichiometric burns at 0.43 m/s (CO oxidation proceeds
   * through OH, so it needs the water; bone-dry CO is an order of magnitude
   * slower again, which is a known and deliberate gap here - MCCI's CO always
   * arrives with steam). H2-air at stoichiometric is 2.10 m/s from the table
   * above. Sources: Lewis & von Elbe, op. cit., for both; the moist-CO value
   * is the classic ~0.4-0.5 m/s plateau above a per cent of water vapour.
   *
   * 0.43/2.10 = 0.205, where this used to assert 0.3 on the same argument -
   * "CO burns ~3x slower" - without doing the division.
   */
  private static readonly CO_RATE_FACTOR = 0.43 / 2.10;
  /** Radical amplification needed to go from a seed concentration to a burn:
   *  the induction time is ln(N)/alpha, and e^23 ~ 1e10 is the usual order for
   *  the pool growth required. Converts the branching growth rate into a
   *  first-order consumption rate.
   *
   *  Left alone deliberately: this is a LOGARITHM, which is what makes it a
   *  defensible constant rather than a tuned one. Being wrong about the
   *  required amplification by a whole order of magnitude - 1e9 or 1e11
   *  instead of 1e10 - moves it by 2.3, i.e. 10%, and the induction time with
   *  it. There is no correlation to replace a number whose own sensitivity is
   *  that small. */
  private static readonly LN_AMPLIFICATION = 23;
  /** Pilot coupling: kernel volume fraction a hot surface can light directly */
  private static readonly PILOT_COUPLING = 1e-3;
  /** Electric-equipment placeholder igniter temperature (see header) */
  private static readonly ELECTRIC_IGNITER_T = 700; // K
  private static readonly H2O_MOLAR_MASS = 0.018;   // kg/mol

  /**
   * 1/s: the share of its fuel a node burns per second, the lower of what the
   * kinetics light and what the flame sweeps through. 0 where nothing burns.
   */
  private burnRate(state: SimulationState, node: FlowNode, touching: readonly ConvectionConnection[]): number {
    return this.flameOf(state, node, touching)?.burnRate ?? 0;
  }

  /** That, and the flame that does it: undefined where none would go through the gas. */
  flameOf(state: SimulationState, node: FlowNode, touching: readonly ConvectionConnection[]): BurningFlame | undefined {
    const gas = gasOf(node), ncg = gas.fluid.ncg;
    if (!ncg || (ncg.H2 <= 1e-9 && ncg.CO <= 1e-9) || ncg.O2 <= 1e-9) return undefined;
    // Combustion happens in a gas space; a liquid-full node has none
    if (gas.fluid.phase === 'liquid') return undefined;

    // --- Composition envelope -------------------------------------------
    // Steam shares the gas space with the NCG: mole fractions over
    // (vapor water + NCG)
    const vaporWaterMass = gas.fluid.phase === 'vapor'
      ? gas.fluid.mass
      : gas.fluid.mass * (gas.fluid.quality ?? 0);
    const steamMoles = vaporWaterMass / HydrogenCombustionRateOperator.H2O_MOLAR_MASS;
    const gasMoles = totalMoles(ncg) + steamMoles;
    if (gasMoles <= 0) return undefined;
    const xH2 = ncg.H2 / gasMoles;
    const xCO = ncg.CO / gasMoles;
    const xO2 = ncg.O2 / gasMoles;
    const xSteam = steamMoles / gasMoles;

    // Lower limit as a Le Chatelier sum over both fuels (>1 = flammable);
    // the normalized width matches the old per-fuel gate (0.01/0.04)
    const fuelIndex = xH2 / H2_FLAMMABILITY.lowerLimit +
      xCO / HydrogenCombustionRateOperator.CO_LOWER_LIMIT;
    const g =
      gateAbove(fuelIndex, 1, 0.25) *
      gateAbove(xO2, 0.05, 0.01) *
      gateAbove(H2_FLAMMABILITY.steamInertingLimit - xSteam, 0, 0.05);
    if (g < 1e-9) return undefined;

    // --- Ignition kinetics: chain-branching criterion --------------------
    // Concentrations in mol/cm3 (the rate constants' units), in the gas
    // space the reactants actually occupy (nodeGasVolume), not the node.
    const volumeCm3 = nodeGasVolume(gas) * 1e6;
    if (!(volumeCm3 > 0)) return undefined;
    const cO2 = ncg.O2 / volumeCm3;
    // Effective third-body concentration: every species weighted by how
    // well it carries off the termination collision, steam included.
    let cThirdBody = steamMoles * THIRD_BODY_EFFICIENCY.H2O / volumeCm3;
    for (const species of Object.keys(THIRD_BODY_EFFICIENCY)) {
      const n = (ncg as unknown as Record<string, number>)[species];
      if (n && n > 0) cThirdBody += (n * THIRD_BODY_EFFICIENCY[species]) / volumeCm3;
    }

    /** Radical-pool growth rate (1/s) at temperature T, in gas `thin` times
     *  as dense as the node's. Negative means the chain dies out: no
     *  ignition, on any timescale. */
    const growthRate = (T: number, thin = 1): number =>
      (2 * kBranch(T) - kTerminate(T) * cThirdBody * thin) * cO2 * thin;

    // Bulk gas. Below the crossover this is exactly zero - the honest
    // statement that a sub-second-limit mixture does not ignite. (The slow
    // HO2-mediated oxidation that does proceed is negligible at these
    // temperatures, which is the whole content of the second limit.)
    let lambdaKin = Math.max(0, growthRate(gas.fluid.temperature)) /
      HydrogenCombustionRateOperator.LN_AMPLIFICATION;

    // Hot-surface pilot: hottest solid wetted by this node
    let hotSurfaceT = 0;
    for (const conv of touching) {
      const solid = state.thermalNodes.get(conv.thermalNodeId);
      if (solid && solid.temperature > hotSurfaceT) hotSurfaceT = solid.temperature;
    }
    // Electric-equipment placeholder: a running pump is an igniter
    const pump = state.components.pumps.get(node.id);
    if (pump && pump.running && pump.effectiveSpeed > 0.05) {
      hotSurfaceT = Math.max(hotSurfaceT, HydrogenCombustionRateOperator.ELECTRIC_IGNITER_T);
    }
    if (hotSurfaceT > gas.fluid.temperature) {
      // The kernel of gas against the hot surface sits at the surface
      // temperature and can be over the threshold while the bulk is not. It
      // is at the node's pressure, so it is thinner than the bulk by the ratio
      // of the temperatures. (At the bulk's density a wall had to be at 947 K
      // to light 300 K air, not the 855 K this is calibrated to.)
      lambdaKin += HydrogenCombustionRateOperator.PILOT_COUPLING *
        Math.max(0, growthRate(hotSurfaceT, gas.fluid.temperature / hotSurfaceT)) /
        HydrogenCombustionRateOperator.LN_AMPLIFICATION;
    }

    // --- Propagation (mixing) cap ---------------------------------------
    // g gates PROPAGATION, not kinetics: the flammability limits say whether
    // a flame front can sustain itself, which is a different question from
    // whether the chain branches.
    //
    // The front crosses the node at the speed its mixture and what stands in
    // the node give it (flame-acceleration.ts), from the mixture's own laminar
    // burning velocity. Steam and CO2 dilution and the initial temperature
    // come in through both.
    //
    // g's own fuel-index gate is now partly redundant with S_L's lean limit,
    // which is a good thing rather than a double count: both go to zero
    // there, so the product does too, continuously. g is kept because it
    // says something S_L cannot - the Le Chatelier sum over two fuels, and
    // whether a front SUSTAINS itself against its own heat loss rather than
    // how fast it moves if it does.
    const laminar = laminarBurningVelocity(
      ncg, steamMoles, gas.fluid.temperature,
      HydrogenCombustionRateOperator.DELTA_U,
      HydrogenCombustionRateOperator.DELTA_U_CO);
    const flame = nodeFlame(state, node, gas, touching, steamMoles, laminar);
    if (!flame) return undefined;
    const sweep = flame.rate * g;
    return { ...flame, burnRate: Math.min(lambdaKin, sweep), alight: lambdaKin >= sweep, gas: ncg, steamMoles };
  }

  computeRates(state: SimulationState): StateRates {
    const rates = createZeroRates(), surfaces = surfacesByNode(state);

    for (const [id, node] of state.flowNodes) {
      if (node.isBoundary) continue;
      const lambda = this.burnRate(state, node, surfaces.get(id) ?? []);
      if (lambda < 1e-12) continue;
      const gas = gasOf(node), ncg = gas.fluid.ncg!;

      // Both fuels burn at the shared rate (CO slower - see header), then
      // scale back together so O2 consumption stays within its own lambda
      // (the stoichiometric limitation the H2-only version had)
      let rH2 = ncg.H2 * lambda;
      let rCO = ncg.CO * lambda * HydrogenCombustionRateOperator.CO_RATE_FACTOR;
      const o2Demand = (rH2 + rCO) / 2;
      if (o2Demand > ncg.O2 * lambda) {
        const scale = ncg.O2 * lambda / o2Demand;
        rH2 *= scale;
        rCO *= scale;
      }
      if (rH2 <= 0 && rCO <= 0) continue;

      const nodeRates = rates.flowNodes.get(id) || { dMass: 0, dEnergy: 0 };
      if (!nodeRates.dNcg) nodeRates.dNcg = emptyGasComposition();
      nodeRates.dNcg.H2 -= rH2;
      nodeRates.dNcg.CO -= rCO;
      nodeRates.dNcg.CO2 += rCO;
      nodeRates.dNcg.O2 -= (rH2 + rCO) / 2;
      const waterRate = rH2 * HydrogenCombustionRateOperator.H2O_MOLAR_MASS;
      // (Over salt or metal steam is a gas like the others: crossing.ts)
      const asGas = coolantOf(gas) !== WATER;
      if (asGas) nodeRates.dNcg.H2O += rH2; else nodeRates.dMass += waterRate;

      // Everything here happens inside ONE node, so what it holds changes by
      // the chemical release and nothing else: DELTA_U is on the scale nodes
      // store their energy on (reactionEnergyRelease), the difference between
      // what the species destroyed and created hold included. Adding that
      // difference here as well made hydrogen burn 14% too hot.
      const release = rH2 * HydrogenCombustionRateOperator.DELTA_U +
        rCO * HydrogenCombustionRateOperator.DELTA_U_CO - (asGas ? waterRate * STEAM_OFFSET : 0);
      nodeRates.dEnergy += release;
      if (gas.fluid.phase === 'two-phase') {
        // What is left to warm the gas once the new steam and CO2 hold what
        // they do at its temperature
        const T = gas.fluid.temperature;
        const consumed =
          rH2 * speciesEnergy('H2', T) +
          rCO * speciesEnergy('CO', T) +
          (rH2 + rCO) / 2 * speciesEnergy('O2', T);
        const created =
          rCO * speciesEnergy('CO2', T) +
          (asGas ? rH2 * speciesEnergy('H2O', T) : waterRate * steamSpecificEnergy(gas));
        if (!asGas) nodeRates.dGasSteam = (nodeRates.dGasSteam ?? 0) + waterRate;
        nodeRates.dGasHeat = (nodeRates.dGasHeat ?? 0) + release + consumed - created;
      }
      rates.flowNodes.set(id, nodeRates);
    }

    return rates;
  }

  /**
   * The explicit integration of the depletion needs dt well inside 1/lambda, or
   * the step consumes more fuel than the node holds - which does not merely go
   * negative, it BOOKS THE RELEASE for moles that were not there, so the node
   * gains energy out of nothing. Same mechanism as the neutronics prompt-jump cap.
   *
   * The rate is the one the burn goes at now, which for gas that is not alight is
   * nothing: a flammable room waiting for a spark does not hold the plant to a
   * flame's milliseconds. The step that lights it is caught by the solver's own
   * checks (scripts/check-flame-acceleration.ts burns one shut in). (Measured: with a flat
   * 0.1 s, a containment carrying MCCI's hydrogen and carbon monoxide at 900 K
   * over-consumed its fuel in a step and manufactured enough energy to put the
   * node past the top of the steam tables.)
   */
  getMaxStableDt(state: SimulationState): number {
    const surfaces = surfacesByNode(state);
    let fastest = 0;
    for (const [id, node] of state.flowNodes) {
      if (!node.isBoundary) fastest = Math.max(fastest, this.burnRate(state, node, surfaces.get(id) ?? []));
    }
    return 0.3 / fastest;
  }
}
