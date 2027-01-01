/**
 * Burst Check Operator
 *
 * Checks all pressurized components for overpressure conditions and initiates/updates bursts.
 * Components burst when gauge pressure (relative to container) exceeds their burst threshold.
 *
 * Key mechanics:
 * - Burst pressure = design rating + random 0-40% margin (calculated at sim start)
 * - Where the wall's geometry is known the break is a tear that runs and opens
 *   against the live pressure (openTear); otherwise its size scales with
 *   overpressure: 1% at burst, ~20% at 1.5x burst, cap at 100%
 * - Breaks can only grow, not shrink
 * - Break connections are bidirectional to container (or atmosphere if no container)
 * - HX tubes burst based on pressure differential vs shell side
 */

import {
  SimulationState,
  FlowNode,
  BurstState,
  BurstConfig,
  DEFAULT_BURST_CONFIG,
} from '../types';
import { ConstraintOperator } from '../rk45-solver';
import { cloneSimulationState } from '../solver';
import { meltFraction } from './rate-operators';
import { basematErodedDepth } from './mcci';
import { fuelToHole } from '../core-cells';
import { failPenetrations, holeStepHint, lowerHeadHole, lowerHeadLoad } from './lower-head';
import {
  MATERIALS, DEFAULT_MATERIAL, hotStrengthFactor, rebarHotStrengthFactor,
  modulusRetentionFactor, yieldRetentionFactor, type StructuralMaterial,
} from '../materials';
import { dropPoolCover } from '../pool-structure';
import { tubeStrengthFactor, tubesWeakerThan } from '../tube-strength';

/**
 * How many accepted steps a pressure-threshold crossing may stay on probation
 * before it commits anyway.
 *
 * It exists so that a criterion the solver CANNOT refine - already at minimum
 * dt, or a fixed-step caller - still ruptures instead of being withheld
 * forever. In the ordinary case the crossing commits on the first genuinely
 * smaller step, well before this. It is a bound on waiting, not a tuned
 * number: raising it only delays an unrefinable rupture by more sub-steps.
 */
const RUPTURE_REFINE_TRIES = 3;

/**
 * Deterministic pseudo-random number generator.
 * Returns a value between 0 and 1 based on the seed.
 */
function seededRandom(seed: number): number {
  const x = Math.sin(seed * 12.9898) * 43758.5453;
  return x - Math.floor(x);
}

/**
 * The external pressure (Pa) a wall's load is measured against: the shell
 * around a nested boundary, else its container's, else atmosphere for
 * something standing outdoors.
 *
 * Every pressure RATING in this plant is a gauge figure - wall-sizing.ts sizes
 * each wall from the differential it carries, not from an absolute - so this
 * is what has to be subtracted before a rating means anything. It matters
 * little for a vessel standing in air and decisively for the two cases that
 * have a real pressure on the outside:
 *
 *   A BUILDING, where the rating itself is of the order of the atmosphere. A
 *   cavity rated 0.88 bar gauge reads as already over its design at ambient
 *   if the comparison is made against the absolute pressure.
 *
 *   A NESTED BOUNDARY - an HX tube inside its shell, a duct liner inside its
 *   annulus - where the outside is not the atmosphere at all. The Xe-100 SG's
 *   tubes run at 165 bar inside a 60 bar helium shell: the wall carries 105
 *   bar of a 200 bar rating, and measuring the same tube against the air
 *   outside the building calls it 82% of design instead of 53%.
 *
 * `burstState` is what names the shell, so a caller that has one (the burst
 * check, and any readout that can find the node's) gets the nested rule and a
 * caller without one gets the container rule. Omitting it where a shell exists
 * does not fail loudly - there is nothing to fail on, the container answer is
 * a perfectly good number - which is exactly why the dials drifted off this
 * rule once already. Pass it.
 *
 * Exported so the gauges and the component panel measure a rating the same way
 * the burst check does, rather than each keeping its own convention.
 */
export function externalPressureFor(
  node: FlowNode,
  state: SimulationState,
  burstState?: Pick<BurstState, 'isTubeSide' | 'isNestedBoundary' | 'shellNodeId'>
): number {
  // Nested boundary (HX tube inside its shell, duct liner inside its
  // annulus): the load is the differential, not the pressure vs containment
  if (burstState && (burstState.isTubeSide || burstState.isNestedBoundary) && burstState.shellNodeId) {
    const shell = state.flowNodes.get(burstState.shellNodeId);
    if (shell) return shell.fluid.pressure;
  }
  if (node.containerId) {
    const container = state.flowNodes.get(node.containerId);
    if (container) return container.fluid.pressure;
  }
  return 101325;
}

/**
 * The same, for a caller that has the node but not its wall: the boundary a
 * node is keyed under in `burstStates` is normally the node itself (BurstState
 * boundaryId), so this finds the shell for an HX tube without the caller
 * having to know how walls are registered.
 *
 * Where a node carries TWO walls - a folded-in valve body beside its host
 * (collapse-valves.ts) - this finds whichever is keyed under the node id.
 * Neither of those is ever a nested boundary, so they agree about the
 * external pressure and which one is found does not matter.
 */
export function externalPressureForNode(node: FlowNode, state: SimulationState): number {
  return externalPressureFor(node, state, state.burstStates?.get(node.id));
}

/**
 * Calculate break fraction based on overpressure ratio.
 *
 * Uses quadratic interpolation from minBreak at burst pressure
 * to maxBreak at (1 + fullBreakOverpressure) * burstPressure.
 * Includes deterministic random variation based on seed.
 *
 * The quadratic curve gives:
 * - Slow initial growth right at burst pressure
 * - Accelerating growth as overpressure increases
 */
function calculateBreakFraction(
  currentPressure: number,
  burstPressure: number,
  config: BurstConfig,
  randomSeed: number
): number {
  if (currentPressure <= burstPressure) return 0;

  // Overpressure ratio: 0 at burst, fullBreakOverpressure at design max
  const ratio = (currentPressure - burstPressure) / burstPressure;
  const t = Math.min(1, ratio / config.fullBreakOverpressure);

  // Quadratic growth: slow start, accelerates with overpressure
  const baseFraction = config.minBreakFraction +
    (config.maxBreakFraction - config.minBreakFraction) * t * t;

  // Apply deterministic random variation
  // The seed varies slightly with ratio to give different random factors at different pressures
  const randomFactor = 1 + (seededRandom(randomSeed + ratio * 1000) - 0.5) * 2 * config.breakSizeRandomness;

  return Math.min(config.maxBreakFraction, Math.max(0, baseFraction * randomFactor));
}

// ============================================================================
// How a rupture opens: a running tear, and the flap of wall it frees
// ============================================================================
// A burst wall splits along its length. Two things then happen at once, each
// driven by the LIVE pressure difference across the wall, and between them
// they decide the hole.
//
// 1. THE TEAR RUNS. The edges of an axial through-wall crack bulge outward,
//    which loads its tips beyond the hoop stress by the Folias factor M, so a
//    crack needs far less pressure to keep going than the wall needed to fail.
//    Battelle's strip-yield condition for a crack of half-length a:
//
//      P_run = (2 sigma_flow t / (pi R M(a))) acos(exp(-pi K^2 / (8 a sigma_flow^2)))
//      M(a)  = sqrt(1 + 1.255 a^2/(R t) - 0.0135 a^4/(R t)^2)
//      K^2   = E * CVN / A
//
//    with a held at 3 sqrt(R t) once the crack is longer than that - the
//    effective length Battelle measured for a RUNNING crack, giving M = 3.33.
//    (Maxey 1974, Kiefner et al. 1973, as given in Skarsvag et al. 2023,
//    "Towards an engineering tool for the prediction of running ductile
//    fractures in CO2 pipelines", eqs. 1-4.) A tough wall therefore bursts at
//    about its full strength and goes on tearing down to about 30% of it, and
//    a large or less tough one tears lower still.
//
//    Its speed is the HLP Committee's fit to full-scale pipe bursts (with
//    their conversion from Charpy to drop-weight energy, D_p):
//
//      v   = 0.67 sigma_flow / sqrt(D_p / A_p) * (P / P_run - 1)^0.393
//      D_p = 3.29 t^1.5 CVN^0.544,  A_p = 71.12 t      (mm, MPa, J, m/s)
//
//    HLP's own arrest pressure is the same expression as the one above.
//    Typically 100-300 m/s.
//
// 2. THE TORN WALL SWINGS OPEN as a strip of steel hinged at its root, pushed
//    by the pressure and resisted by the plastic hinge it bends about. Per
//    unit length of tear:
//
//      M_drive = dP * l^2 / 2         pressure on the flap, about the hinge
//      M_p     = sigma_flow * t^2 / 4 fully plastic hinge moment
//      I       = rho_s * t * l^3 / 3  flap inertia about the hinge
//
//    l = sqrt(R t) is the distance over which a cylinder's bending dies out,
//    so it is where the hinge forms. It makes M_drive/M_p = 2 x hoop stress /
//    flow stress, whatever the wall's proportions: any wall that has reached
//    its strength can work its own hinge. (l used to be 5 thicknesses, which
//    made the ratio depend on dP alone. A flap then needed ~80 bar to move,
//    and a 16 bar tank "burst" without opening any hole.)
//
// What stops both is the venting. A liquid-full node relieves on well under 1%
// expansion, so its pressure falls through P_run as soon as the flap has swung
// far enough to pass that: a tear a few diameters long, which is most of the
// way up a squat thin tank and a short split in a long pipe. Gas has to lose
// much of its mass, and flashing water holds saturation pressure, so those
// tear on, usually to the end of the wall.
//
// NOT modelled: the pressure is the node's single value, so a tip cannot be
// outrun by the decompression travelling along a long pipe and tears there
// run somewhat too far; steel is always on its upper shelf, so nothing is
// brittle from cold or irradiation; tears run lengthwise only.

const STEEL_DENSITY = 7850;        // kg/m3
/** Flap rotation per step the solver is asked to resolve the opening to.
 *  Not a physical constant - an integration accuracy target, which is why it
 *  sets a STEP length rather than a rate. */
const FLAP_STEP_RADIANS = 0.05;
/** The same kind of target for the tear: the distance each tip may run per
 *  step, as a fraction of sqrt(R t), the length its tip loading varies over. */
const TEAR_STEP_FRACTION = 0.1;
/** Battelle's effective half-length of a running crack, in sqrt(R t). */
const RUNNING_CRACK_LENGTH = 3;
/** Cross-section of a Charpy V-notch specimen under its notch (m2). */
const CHARPY_AREA = 80e-6;

/** The wall as the tear sees it: its geometry, and the strength it has now. */
interface TornWall {
  t: number;          // m - thickness
  /** m - sqrt(R t), the wall's bending length */
  bendingLength: number;
  flowStress: number; // Pa
  /** Pa - pressure that puts the hoop stress at the flow stress */
  flowPressure: number;
}

/**
 * Flow stress is the usual limit-analysis mean of yield and ultimate, taken
 * as a fraction of the strength the wall actually FAILED at. Going through
 * the failure pressure rather than the material table is what carries the
 * wall's own strength draw, the strength it has lost to heat, and - for a
 * creep rupture, whose failure pressure is by definition the load it had
 * crept down to - the strength it has lost to creep.
 */
function tornWall(burstState: BurstState, section?: number): TornWall {
  const t = burstState.wallThickness!;
  const D = burstState.wallInnerDiameter!;
  const m = MATERIALS[burstState.material ?? DEFAULT_MATERIAL];
  // A creep rupture's failure pressure was measured on the hot wall already
  const sections = burstState.wallSections;
  const failurePressure = sections && section !== undefined && !(burstState.isCreepRupture && section === burstState.failedSection)
    ? (burstState.coldBurstPressure ?? burstState.burstPressure) * (sections[section].strength ?? 1)
    : burstState.isCreepRupture
    ? burstState.burstPressure
    : effectiveThreshold(burstState, false);
  const flowPressure = failurePressure * (m.yieldMPa + m.ultimateMPa) / (2 * m.ultimateMPa);
  return {
    t,
    bendingLength: Math.sqrt((D + t) / 2 * t),
    flowPressure,
    // Hoop stress on the outside diameter, as the factory's burst pressure is
    flowStress: flowPressure * (D + 2 * t) / (2 * t),
  };
}

/** The gauge pressure (Pa) above which a tear of this half-length runs, its tip
 *  in this section of the wall if it has any. */
export function tearRunningPressure(burstState: BurstState, halfLength: number, section?: number): number {
  const w = tornWall(burstState, section);
  const m = MATERIALS[burstState.material ?? DEFAULT_MATERIAL];
  const a = Math.min(halfLength, RUNNING_CRACK_LENGTH * w.bendingLength);
  const x = (a / w.bendingLength) ** 2;
  const folias = Math.sqrt(1 + 1.255 * x - 0.0135 * x * x);
  const kSquared = m.elasticModulus * m.charpyJ / CHARPY_AREA;
  const toughness = (2 / Math.PI) *
    Math.acos(Math.exp(-Math.PI * kSquared / (8 * a * w.flowStress * w.flowStress)));
  return w.flowPressure * toughness / folias;
}

/** How fast each end of the tear is running (m/s); 0 below P_run. */
export function tearSpeed(
  burstState: BurstState, halfLength: number, gaugePressure: number, section?: number
): number {
  const w = tornWall(burstState, section);
  // Steel with no strength left (1200 C) does not tear, it flows. The formula
  // tends to zero there too, but as 0 * infinity.
  if (!(w.flowStress > 0)) return 0;
  const running = tearRunningPressure(burstState, halfLength, section);
  if (!(gaugePressure > running)) return 0;
  const tMm = w.t * 1000;
  const charpy = MATERIALS[burstState.material ?? DEFAULT_MATERIAL].charpyJ;
  const dropWeightEnergy = 3.29 * Math.pow(tMm, 1.5) * Math.pow(charpy, 0.544);
  return 0.67 * (w.flowStress / 1e6) / Math.sqrt(dropWeightEnergy / (71.12 * tMm)) *
    Math.pow(gaugePressure / running - 1, 0.393);
}

/**
 * Advance the tear and its flap one step and return the break area (m2).
 *
 * `gaugePressure` must be the live pressure difference across the wall: it is
 * the only thing coupling this to the flow solve, and so the only reason the
 * answer knows anything about venting.
 */
function openTear(
  burstState: BurstState, node: FlowNode, gaugePressure: number, dt: number
): number {
  const { t, bendingLength } = tornWall(burstState);
  const wallLength = burstState.wallLength!;

  // The failure starts as a crack through the wall about as long as the wall
  // is thick on each side of where it began - the smallest thing that is a
  // through-wall crack at all. Which end of the wall it reaches first depends
  // on where that was.
  if (burstState.tearStart === undefined || burstState.tearEnd === undefined) {
    const origin = wallLength * (burstState.wallIsVertical && node.height
      ? ((burstState.breakElevation ?? node.elevation) - node.elevation) / node.height
      : burstState.breakLocation ?? 0.5);
    burstState.tearStart = Math.max(0, origin - t);
    burstState.tearEnd = Math.min(wallLength, origin + t);
  }

  const from = burstState.tearStart, to = burstState.tearEnd;
  // How fast each tip runs, in the steel it is in
  const tipSpeeds = (): [number, number] => {
    const half = (burstState.tearEnd! - burstState.tearStart!) / 2;
    return [
      burstState.tearStart! > 0 ? tearSpeed(burstState, half, gaugePressure, sectionAt(burstState, node, burstState.tearStart!, false)) : 0,
      burstState.tearEnd! < wallLength ? tearSpeed(burstState, half, gaugePressure, sectionAt(burstState, node, burstState.tearEnd!, true)) : 0,
    ];
  };
  if (dt > 0) {
    // Each tip runs until it meets the end of the wall
    const [down, up] = tipSpeeds();
    burstState.tearStart = Math.max(0, from - down * dt);
    burstState.tearEnd = Math.min(wallLength, to + up * dt);
  }

  // A flap cannot reach further than half way round the bore. That only binds
  // on a wall thicker than its own bore, where there is no shell to speak of.
  const l = Math.min(bendingLength, Math.PI * burstState.wallInnerDiameter! / 2);
  const mDrive = Math.max(0, gaugePressure) * l * l / 2;
  const inertia = STEEL_DENSITY * t * l * l * l / 3;
  // A wall in sections has a flap in each, hinged on steel as strong as that
  // section is: hot steel folds back while the cold over it stays a slit. (They
  // do not pull on each other.)
  let hint = Infinity, area = 0;
  const swing = (i: number | undefined, bottom: number, top: number, angle: number, speed: number): [number, number] => {
    const torn = (a: number, b: number): number => Math.max(0, Math.min(b, top) - Math.max(a, bottom));
    const length = torn(burstState.tearStart!, burstState.tearEnd!);
    if (!(length > 0)) return [0, 0];
    // The wall just freed has not moved yet. One angle stands for the whole
    // flap, so it is the length-weighted mean, and the new wall takes its
    // share of the momentum the flap already had.
    const share = torn(from, to) / length;
    let theta = angle * share, rate = speed * share;
    const accel = (mDrive - tornWall(burstState, i).flowStress * t * t / 4) / inertia;
    if (dt > 0) {
      // A plastic hinge dissipates: it can slow the flap but not reverse it.
      rate = Math.max(0, rate + accel * dt);
      theta += rate * dt;
      // At pi the flap lies folded back flat against the outside of its own
      // wall, and the wall stops it. Without the stop it kept turning (13 rad
      // on a relief tank) and accelerating for as long as the node held
      // pressure, and the step it asked for below shrank with it - a LOCA sat
      // at tens of microseconds resolving a hole that had finished opening.
      // The hinge is plastic, so there is no rebound: it stays where it lands.
      if (theta >= Math.PI) {
        theta = Math.PI;
        rate = 0;
      }
    }

    // Ask for a step that resolves whichever is moving. For the flap that is
    // the rate over the target rotation, or before it has started, the time to
    // reach that rotation from rest. Neither asks for anything once it has
    // stopped: arrested, folded right back, or at both ends of the wall.
    if (theta < Math.PI) {
      if (rate > 0) hint = Math.min(hint, FLAP_STEP_RADIANS / rate);
      else if (accel > 0) hint = Math.min(hint, Math.sqrt(2 * FLAP_STEP_RADIANS / accel));
    }
    // The gap the flap's tip has swept away from where it started: the chord,
    // so it stays geometric all the way round to a fully folded-back flap.
    area += length * 2 * l * Math.sin(theta / 2);
    return [theta, rate];
  };
  if (burstState.wallSections) {
    const perMetre = wallLength / node.height!;
    burstState.wallSections = burstState.wallSections.map((s, i) => {
      const [flapAngle, flapRate] = swing(i, s.bottom * perMetre, s.top * perMetre, s.flapAngle ?? 0, s.flapRate ?? 0);
      return { ...s, flapAngle, flapRate };
    });
    burstState.flapAngle = Math.max(...burstState.wallSections.map(s => s.flapAngle!)); // (the widest, for readouts)
  } else {
    [burstState.flapAngle, burstState.flapRate] = swing(undefined, 0, wallLength, burstState.flapAngle ?? 0, burstState.flapRate ?? 0);
  }
  const next = Math.max(...tipSpeeds());
  if (next > 0) hint = Math.min(hint, TEAR_STEP_FRACTION * bendingLength / next);
  burstState.flapStepHint = Number.isFinite(hint) ? hint : undefined;
  return area;
}

/** The section a tear's tip is running into, `along` m up a wall that has any. */
function sectionAt(burstState: BurstState, node: FlowNode, along: number, upward: boolean): number | undefined {
  const sections = burstState.wallSections;
  if (!sections) return undefined;
  const z = along * node.height! / burstState.wallLength!;
  const i = sections.findIndex(s => upward ? z < s.top : z <= s.top);
  return i < 0 ? sections.length - 1 : i;
}

// ============================================================================
// Creep rupture (Larson-Miller, time-fraction damage)
// ============================================================================
// Membrane stress relative to ultimate is the pressure ratio s = P/P_burst
// (P_burst is where the wall reaches ultimate strength by construction).
// Larson-Miller: LMP = T·(C + log10(t_r[h])), with the required LMP at a given
// stress ratio LMP_req(s) = A - B·log10(s). (C, A, B) are per-MATERIAL and live
// in materials.ts - a low-alloy-steel duct and an Alloy 800H duct at the same
// temperature and stress differ by a factor of thousands in rupture life, which
// is precisely why gas reactors use 800H for hot ducts and SG tubing.
// Cold components get astronomically long rupture times - no thresholds.

/**
 * Creep rupture time (seconds) at stress ratio s = P/P_burst and wall T (K),
 * for the given structural material (default: low-alloy steel, the original
 * behaviour for every component that does not declare one).
 */
/**
 * The pressure this wall actually fails at right now (Pa): its cold threshold
 * knocked down by the strength it has lost to temperature.
 *
 * Every failure decision and every break-size calculation goes through here,
 * so a wall that is too hot to hold its rating fails on the strength it has
 * rather than the strength it was built with.
 *
 * The ONE thing that deliberately does not use this is the creep stress ratio
 * (see creepRuptureTime below). Larson-Miller's (A, B) constants are fitted to
 * published rupture stresses normalised by the room-temperature ultimate, and
 * the correlation's own T term already carries all of the temperature
 * dependence. Feeding it a derated ratio would count temperature twice and
 * shorten every creep life in the model - the hot duct most of all.
 */
export function effectiveThreshold(burstState: BurstState, isCollapse: boolean): number {
  // BURST (internal pressure) is defined in this model as the wall reaching
  // its ULTIMATE strength, so the ultimate-strength ratio is exactly the right
  // curve for it, and this is unchanged.
  if (!isCollapse) return burstState.burstPressure * (burstState.hotStrengthFactor ?? 1);
  // COLLAPSE (external pressure) is not one failure mode but two, and neither
  // of them scales with ultimate strength - see hotCollapseThreshold. The
  // operator writes the derated value every accepted step; a state that has
  // not been stepped yet (or an old saved one) falls back to the cold value,
  // which is the pre-existing behaviour and is never used for a decision
  // because BurstCheckOperator sets it before it reads it.
  return burstState.hotCollapsePressure ?? burstState.collapsePressure;
}

/**
 * The external pressure this wall collapses at right now (Pa).
 *
 * Collapse is min(elastic buckling, hoop yield), and the two branches lose
 * strength along DIFFERENT curves:
 *
 *   elastic buckling  ~ E       ->  k_E,theta   (EN 1993-1-2 modulus ratio)
 *   hoop yield        ~ S_y     ->  k_y,theta   (EN 1993-1-2 yield ratio)
 *
 * so the minimum has to be taken after derating, not before. For carbon steel
 * at 700 C k_E is 0.13 and k_y is 0.23: applying either to the combined cold
 * minimum is wrong for one of the two modes, and applying the ULTIMATE ratio
 * (which is what used to happen) is wrong for both. Taking the minimum at
 * temperature also lets the governing mode SWITCH as a wall heats, which is
 * real - stiffness goes before strength, so a shell that was yield-governed
 * cold can become buckling-governed hot.
 *
 * A wall whose branches were never recorded (the no-geometry stand-in in
 * factory.ts, which warns there) has both set to the same guessed value, so
 * this returns that guess times the smaller of the two factors.
 */
export function hotCollapseThreshold(burstState: BurstState, wallTempK: number): number {
  const material = burstState.material ?? DEFAULT_MATERIAL;
  const kE = modulusRetentionFactor(material, wallTempK);
  const kY = yieldRetentionFactor(material, wallTempK);
  // Pre-split saved states carry only the combined cold minimum. There is no
  // way to tell which branch it came from, so derate it by the smaller factor
  // rather than inventing a split - conservative, and it cannot silently
  // credit a hot shell with stiffness it has lost.
  if (burstState.collapseElasticPressure === undefined ||
      burstState.collapseYieldPressure === undefined) {
    return burstState.collapsePressure * Math.min(kE, kY);
  }
  return Math.min(
    burstState.collapseElasticPressure * kE,
    burstState.collapseYieldPressure * kY,
  );
}

export function creepRuptureTime(
  stressRatio: number,
  wallTempK: number,
  material: StructuralMaterial = DEFAULT_MATERIAL
): number {
  if (stressRatio <= 0) return Infinity;
  if (stressRatio >= 1) return 0;
  const m = MATERIALS[material];
  const lmpRequired = m.lmA - m.lmB * Math.log10(stressRatio);
  const log10Hours = lmpRequired / wallTempK - m.lmC;
  return Math.pow(10, log10Hours) * 3600;
}

/**
 * Checks all pressurized components for burst conditions.
 * Creates/updates break connections when components burst.
 */
export class BurstCheckOperator implements ConstraintOperator {
  name = 'BurstCheck';

  // Bursting is irreversible - it must only be decided from ACCEPTED states.
  // finalOnly was not enough: end-of-step candidates still run finalOnly
  // constraints BEFORE the accept/reject decision, so transient garbage
  // pressures (which the sanity check then rejects) were announcing - and in
  // the worst case committing - phantom bursts. postAcceptOnly runs strictly
  // after acceptance.
  postAcceptOnly = true;

  applyConstraints(state: SimulationState, dt?: number): SimulationState {
    // If no burst states are configured, nothing to do
    if (!state.burstStates || state.burstStates.size === 0) {
      return state;
    }

    const newState = cloneSimulationState(state);
    const config = newState.burstConfig ?? DEFAULT_BURST_CONFIG;

    // Safety check after clone (burstStates should be preserved)
    if (!newState.burstStates) {
      return newState;
    }

    for (const [, burstState] of newState.burstStates) {
      // Through nodeId, not the map key: a folded valve body's wall is keyed
      // under the valve but encloses its host's fluid (collapse-valves.ts).
      const node = newState.flowNodes.get(burstState.nodeId);
      if (!node) continue;

      if (burstState.isLowerHead) {
        if (dt !== undefined && dt > 0) openLowerHead(burstState, node, newState, config, dt);
        continue;
      }

      const wasBurst = burstState.isBurst;
      // Calculate gauge pressure relative to container (can be positive or negative)
      const gaugePressure = this.getGaugePressure(node, burstState, newState);

      // How hot the wall is, and so how much of its strength it still has.
      // Once per accepted step, before anything reads a threshold: the
      // no-metal-node path integrates a first-order lag, so calling it twice
      // would advance that lag twice.
      const wallT = (dt !== undefined && dt > 0)
        ? this.updateWallTemperature(node, burstState, newState, dt)
        : (burstState.wallTemperature ?? node.fluid.temperature);
      burstState.hotStrengthFactor = burstState.wallIsRebar
        ? rebarHotStrengthFactor(wallT)
        : hotStrengthFactor(burstState.material ?? DEFAULT_MATERIAL, wallT);
      // (wallT is the hottest section's, so those thresholds are the weakest's)
      if (burstState.wallSections) burstState.wallSections = burstState.wallSections.map(s =>
        ({ ...s, strength: hotStrengthFactor(burstState.material ?? DEFAULT_MATERIAL, s.temperature ?? wallT) }));
      // Collapse gets its own derating, because its two branches follow the
      // modulus and the yield curves rather than the ultimate one. Written
      // here next to hotStrengthFactor so both are on the same wall
      // temperature from the same accepted step.
      burstState.hotCollapsePressure = hotCollapseThreshold(burstState, wallT);

      // Check for new failure (burst from internal overpressure or collapse from external)
      if (!burstState.isBurst) {
        const overBurst = gaugePressure > effectiveThreshold(burstState, false);
        const overCollapse = -gaugePressure > effectiveThreshold(burstState, true);
        if (overBurst || overCollapse) {
          this.considerRupture(
            burstState, node, newState, config, dt,
            overBurst ? gaugePressure : -gaugePressure, overBurst ? false : true);
        } else if (burstState.ruptureCandidate) {
          // It did not survive. This is worth saying out loud: the state that
          // tripped the threshold was accepted by the error controller and the
          // sanity check, and then the condition vanished - so either a real
          // overpressure relieved itself within one step, or the pressure was
          // never physical. Either way a post-mortem wants to know it happened,
          // because nothing else in the record will show it.
          const c = burstState.ruptureCandidate;
          console.warn(
            `[BurstCheck] ${burstState.componentLabel}: a ${c.isCollapse ? 'collapse' : 'burst'} ` +
            `threshold crossing at t=${c.time.toFixed(3)} s ` +
            `(${(c.pressure / 1e5).toFixed(1)} bar vs ${(c.threshold / 1e5).toFixed(1)} bar, ` +
            `dt=${c.dt.toExponential(3)} s) did NOT survive refinement - now ` +
            `${(gaugePressure / 1e5).toFixed(2)} bar. Not rupturing. If this repeats, the ` +
            `node's pressure is responding to a mass-balance residual, not to physics.`);
          if (!newState.pendingEvents) newState.pendingEvents = [];
          newState.pendingEvents.push({
            type: 'burst-candidate-cleared',
            message: `${burstState.componentLabel} crossed its ` +
              `${c.isCollapse ? 'collapse' : 'burst'} threshold for one step ` +
              `(${(c.pressure / 1e5).toFixed(1)} bar vs ${(c.threshold / 1e5).toFixed(1)} bar) ` +
              `and did not survive a refined step - no rupture`,
            data: this.ruptureEvidence(node, burstState, newState, dt, gaugePressure, false),
          });
          burstState.ruptureCandidate = undefined;
        } else if (dt !== undefined && dt > 0 && gaugePressure > 0) {
          // Creep damage: a hot pressurized wall fails below its burst
          // pressure given time (SG tube rupture, vessel lower head). The
          // stress ratio is against the COLD burst pressure on purpose - see
          // effectiveThreshold() on why derating it would double-count
          // temperature.
          const sections = burstState.wallSections;
          const used = (T: number): number => {
            const life = creepRuptureTime(gaugePressure / burstState.burstPressure, T, burstState.material);
            return isFinite(life) && life > 0 ? dt / life : 0;
          };
          const step = sections ? 0 : used(wallT);
          if (sections) {
            burstState.wallSections = sections.map(s => ({ ...s, creepDamage: (s.creepDamage ?? 0) + used(s.temperature ?? wallT) }));
            burstState.creepDamage = Math.max(...burstState.wallSections.map(s => s.creepDamage!));
          }
          if (sections || step > 0) {
            if (!sections) burstState.creepDamage = (burstState.creepDamage ?? 0) + step;
            if (burstState.creepDamage! >= 1) {
              // The creeping wall has weakened to the current load: rupture
              // now, with the failure threshold at today's pressure so the
              // break starts small and can grow if pressure rises.
              burstState.isCreepRupture = true;
              burstState.coldBurstPressure = burstState.burstPressure;
              burstState.failedSection = burstState.wallSections?.findIndex(s => s.creepDamage === burstState.creepDamage);
              burstState.burstPressure = gaugePressure;
              this.initiateBurst(burstState, gaugePressure, newState, config, false);
            }
          }
        }
      }

      if (burstState.isBurst && burstState.tubeCount !== undefined &&
          dt !== undefined && dt > 0) {
        failMoreTubes(burstState, gaugePressure, wallT, dt, newState);
      }

      // Faces that border another modelled volume - the slab between two
      // rooms - judged on the difference across themselves rather than
      // against the container, and opening between the two when they go.
      // See BurstState.neighbourFaces for why they cannot use burstPressure.
      for (const face of burstState.neighbourFaces ?? []) {
        if (face.failed) continue;
        const other = newState.flowNodes.get(face.neighbourNodeId);
        if (!other) continue;
        // Positive pushes the slab up, toward the neighbour. Its own weight
        // pushes it down, so the slab bends under the two together.
        const differential = node.fluid.pressure - other.fluid.pressure;
        const netLoad = differential - face.ownWeight;
        const across = Math.abs(differential);
        const towardNeighbour = netLoad > 0;
        const barsK = face.bars && slabBarTemperature(newState, face.bars);
        const strength = barsK !== undefined ? rebarHotStrengthFactor(barsK) : burstState.hotStrengthFactor ?? 1;
        const threshold = face.threshold * strength;
        // Hot steel also stretches until it parts under a load it can carry
        // for a while (against its cold strength, as for a wall above)
        const damage = (face.creepDamage ?? 0) + (barsK !== undefined && dt !== undefined && dt > 0
          ? dt / creepRuptureTime(Math.abs(netLoad) / face.threshold, barsK) : 0);
        if (Math.abs(netLoad) <= threshold && damage < 1) {
          if (barsK !== undefined) burstState.neighbourFaces = burstState.neighbourFaces!.map(f => f === face ? { ...f, creepDamage: damage } : f);
          continue;
        }

        // A new list, not a mark on the old one: cloning a state copies the
        // burst state but shares this array, so writing into it would break
        // the slab in every earlier state of the rewind history as well
        burstState.neighbourFaces = burstState.neighbourFaces!.map(f => f === face
          ? { ...f, failed: true, failure: { time: newState.time, towardNeighbour, differential: across } }
          : f);
        const connId = slabConnectionId(burstState.nodeId, face.neighbourNodeId);
        if (!newState.flowConnections.find(c => c.id === connId)) {
          // A failed slab is a hole between two rooms that were sealed from
          // each other. Both ends sit at the slab, which is this node's
          // ceiling and the other's floor, so neither end invents a column.
          const here = node.elevation + (node.height ?? 0);
          newState.flowConnections.push({
            id: connId,
            fromNodeId: burstState.nodeId,
            toNodeId: face.neighbourNodeId,
            flowArea: face.area,
            hydraulicDiameter: Math.sqrt(4 * face.area / Math.PI),
            length: 0.1,
            elevation: 0,
            fromElevation: here - node.elevation,
            toElevation: here - other.elevation,
            resistanceCoeff: 2.0,
            massFlowRate: 0,
            isBreakConnection: true,
            burstSourceNodeId: burstState.nodeId,
            // A break connection is priced as an orifice and the flow solve
            // requires the coefficient - without it ExchangeFlow refuses the
            // stage rather than guessing one, which is how this was found.
            breakDischargeCoeff: config.breakDischargeCoeff,
            breakFraction: 1,
            fromOpeningHeight: floorHoleHeight(face.area, config.breakDischargeCoeff),
            toOpeningHeight: floorHoleHeight(face.area, config.breakDischargeCoeff),
          });
        }
        if (face.poolCover) dropPoolCover(newState, burstState.componentId);
        if (!newState.pendingEvents) newState.pendingEvents = [];
        newState.pendingEvents.push({
          type: 'component-burst',
          message: face.poolCover && barsK !== undefined && !towardNeighbour
            ? `COVER FELL IN: ${burstState.componentLabel}'s concrete cover gave way under its own weight. The steel in it, ` +
              `${(face.bars!.depth * 1000).toFixed(0)} mm above the underside, had reached ${(barsK - 273.15).toFixed(0)} C` +
              `${damage >= 1 ? ', and stretched until it parted' : `, which leaves it ${(100 * strength).toFixed(0)}% of its strength`}. The pool is open to the air, and the pieces lie on the fuel racks. ` +
              `NOTE: what they break is NOT modelled`
            : `SLAB FAILURE: ${burstState.componentLabel} ${face.name} gave way ` +
            `${towardNeighbour ? 'upward' : 'downward'} at ${(across / 1e5).toFixed(2)} bar across it, ` +
            `pushing ${differential > 0 ? 'up' : 'down'} (it weighs ` +
            `${(face.ownWeight / 1e5).toFixed(2)} bar, and carries ` +
            `${(threshold / 1e5).toFixed(2)} bar net) and blew ` +
            `${towardNeighbour ? `out into ${face.neighbourNodeId}` : `in on ${burstState.nodeId}`}, ` +
            `opening ${face.area.toFixed(0)} m2 ` +
            `between ${burstState.nodeId} and ${face.neighbourNodeId}. NOTE: the debris ` +
            `and the damage it does to anything below are NOT modelled`,
          data: {
            nodeId: burstState.nodeId, neighbourNodeId: face.neighbourNodeId,
            face: face.name, differential: across, ownWeight: face.ownWeight, netLoad, threshold,
            area: face.area, towardNeighbour,
          },
        });
        console.log(`[BurstCheck] SLAB FAILURE: ${burstState.nodeId} ${face.name} at ` +
          `t=${newState.time.toFixed(2)}s, dP=${(across / 1e5).toFixed(2)} bar`);
      }

      // Basemat melt-through (buildings with an MCCI debris attack): the
      // ablation front has passed the structural basemat thickness. No gas
      // break opens - the hole is plugged with melt - but this is the
      // ground-contamination consequence, reported once.
      if (!burstState.basematMeltThrough) {
        const basemat = newState.thermalNodes.get(`${burstState.nodeId}-basemat`);
        if (basemat && basematErodedDepth(newState, burstState.nodeId) > basemat.characteristicLength) {
          burstState.basematMeltThrough = true;
          if (!newState.pendingEvents) newState.pendingEvents = [];
          newState.pendingEvents.push({
            type: 'component-burst',
            message: `BASEMAT MELT-THROUGH: corium has eroded through the ` +
              `${burstState.componentLabel} basemat (${basemat.characteristicLength.toFixed(1)} m) - ` +
              `melt entering the ground`,
            data: { nodeId: burstState.nodeId, componentId: burstState.componentId },
          });
          console.log(`[BurstCheck] BASEMAT MELT-THROUGH: ${burstState.componentLabel} at t=${newState.time.toFixed(1)}s`);
        }
      }

      // Update break size for existing failures (can grow with increasing pressure differential).
      // Not one that has only just begun: this step was not made short enough to
      // follow a tear, which would run its length in it, cold steel and all.
      if (wasBurst) {
        // Use absolute gauge pressure for break growth
        const effectivePressure = burstState.isCollapse ? -gaugePressure : gaugePressure;
        updateBreakSize(burstState, effectivePressure, newState, config, dt);
      }
    }

    return newState;
  }

  /**
   * Wall temperature for creep. Components with a real metal thermal node
   * read it directly: HX tubes, and the vessel lower head once a corium
   * pool can heat it (a dry head under corium runs far above the steam
   * temperature). Everything else gets a first-order lag of the fluid
   * temperature: tau = (wall areal mass * cp) / h_film, ~1-2 minutes under
   * liquid contact (h ~ 2000 W/m2K on ~5 cm of steel) but HOURS under gas
   * contact (h ~ 30) - so a seconds-scale deflagration's 2000 K flame gas
   * does not instantly "creep-rupture" a cold steel shell (it did, before
   * the lag: the fluid-T-as-wall-T proxy held only for liquid contact).
   */
  private updateWallTemperature(
    node: FlowNode,
    burstState: BurstState,
    state: SimulationState,
    dt: number
  ): number {
    if (burstState.wallSections) {
      const T = (id: string): number => {
        const metal = state.thermalNodes.get(id);
        if (!metal) throw new Error(`[BurstCheck] ${burstState.componentLabel}: its wall section '${id}' does not exist.`);
        return metal.temperature;
      };
      burstState.wallSections = burstState.wallSections.map(s =>
        ({ ...s, temperature: Math.max(T(s.nodeId), s.alsoNodeId ? T(s.alsoNodeId) : 0) }));
      return burstState.wallTemperature = Math.max(...burstState.wallSections.map(s => s.temperature!));
    }
    // Explicit metal node for this boundary (a component with more than one
    // pressure boundary names its own, e.g. a coaxial duct's inner liner and
    // outer shell, which run hundreds of K apart)
    if (burstState.wallNodeIds) {
      const hottest = Math.max(...burstState.wallNodeIds.map(id => state.thermalNodes.get(id)?.temperature ?? -Infinity));
      if (hottest > -Infinity) return burstState.wallTemperature = hottest;
    }
    if (burstState.wallNodeId) {
      const metal = state.thermalNodes.get(burstState.wallNodeId);
      if (metal) {
        burstState.wallTemperature = metal.temperature;
        return metal.temperature;
      }
    }
    if (burstState.isTubeSide) {
      const tubeMetal = state.thermalNodes.get(`${burstState.componentId}-tubes`);
      if (tubeMetal) {
        burstState.wallTemperature = tubeMetal.temperature;
        return tubeMetal.temperature;
      }
    }
    // Real wall node (wall thermal-node pass): read the metal directly
    const wallMetal = state.thermalNodes.get(`${burstState.componentId}-wall`);
    if (wallMetal) {
      const lowerHeadNode = state.thermalNodes.get(`${burstState.componentId}-lowerhead`);
      const wallT = lowerHeadNode
        ? Math.max(wallMetal.temperature, lowerHeadNode.temperature)
        : wallMetal.temperature;
      burstState.wallTemperature = wallT;
      return wallT;
    }
    const lowerHead = state.thermalNodes.get(`${burstState.componentId}-lowerhead`);

    const prev = burstState.wallTemperature ?? node.fluid.temperature;
    const gasContact = node.fluid.phase === 'vapor';
    const tau = gasContact ? 6000 : 90; // s - steel areal mass over film h
    const alpha = Math.min(1, dt / tau);
    let wallT = prev + alpha * (node.fluid.temperature - prev);

    // Creep is governed by the hottest part of the wall
    if (lowerHead) wallT = Math.max(wallT, lowerHead.temperature);

    burstState.wallTemperature = wallT;
    return wallT;
  }

  /**
   * A pressure threshold has been crossed on an accepted step. Decide whether
   * to commit the rupture or put it on probation.
   *
   * Rupture is irreversible and a single accepted step is not evidence enough.
   * A liquid-full node has no vapour space, so its pressure answers a mass
   * residual at bar-per-kilogram - an excursion that passes the error
   * controller and the sanity check and is gone by the next step. A real
   * overpressure, by contrast, does not care what dt the solver chose: it is
   * still there when the step shrinks.
   *
   * So the first crossing records a candidate and ruptures nothing; the solver
   * sees the fresh candidate and refines its next step (see
   * RK45Solver.refineForRuptureCandidates). The crossing commits when it is
   * still there on a genuinely smaller step. `tries` bounds the wait so a
   * criterion the solver cannot refine any further still commits rather than
   * hanging a real failure forever.
   */
  private considerRupture(
    burstState: BurstState,
    node: FlowNode,
    state: SimulationState,
    config: BurstConfig,
    dt: number | undefined,
    pressure: number,
    isCollapse: boolean
  ): void {
    const threshold = effectiveThreshold(burstState, isCollapse);
    const candidate = burstState.ruptureCandidate;

    // No dt means a caller that does not step time (a one-shot constraint
    // pass); there is nothing to refine against, so decide as before.
    if (dt === undefined || !(dt > 0)) {
      this.commitRupture(burstState, node, state, config, dt, pressure, isCollapse);
      return;
    }

    if (!candidate || candidate.isCollapse !== isCollapse) {
      burstState.ruptureCandidate = {
        pressure, threshold, isCollapse, dt, time: state.time, tries: 0,
      };
      return;
    }

    candidate.tries++;
    // Refined and still over: this is real. Or: the step did not get smaller
    // after RUPTURE_REFINE_TRIES attempts, so refinement is not available
    // (minimum dt, a fixed-step caller) and withholding would be worse.
    if (dt < candidate.dt || candidate.tries >= RUPTURE_REFINE_TRIES) {
      this.commitRupture(burstState, node, state, config, dt, pressure, isCollapse);
    }
  }

  /** Commit the rupture: open the break and announce it, with its evidence. */
  private commitRupture(
    burstState: BurstState,
    node: FlowNode,
    state: SimulationState,
    config: BurstConfig,
    dt: number | undefined,
    pressure: number,
    isCollapse: boolean
  ): void {
    const evidence = this.ruptureEvidence(node, burstState, state, dt, pressure, isCollapse);
    burstState.ruptureCandidate = undefined;
    this.initiateBurst(burstState, pressure, state, config, isCollapse, evidence);
  }

  /**
   * Everything a post-mortem needs about the step that ruptured a component,
   * gathered at the only moment it exists.
   *
   * A rupture is often the sole trace of a transient: snapshots get thinned,
   * the accepted-timestep log is finite, and the excursion that caused it can
   * be shorter than the gap between two retained states. Reproducing it after
   * the fact may simply be impossible - so the event carries its own evidence
   * instead. `netMassRate` is the number that usually settles it: a node at
   * many times its burst pressure that is still GAINING mass through an open
   * relief path is answering a mass-balance residual, not physics.
   *
   * Plain JSON only: this travels into IndexedDB and an exported bundle.
   */
  private ruptureEvidence(
    node: FlowNode,
    burstState: BurstState,
    state: SimulationState,
    dt: number | undefined,
    gaugePressure: number,
    isCollapse: boolean
  ): Record<string, unknown> {
    const container = burstState.shellNodeId
      ? state.flowNodes.get(burstState.shellNodeId)
      : node.containerId ? state.flowNodes.get(node.containerId) : undefined;

    const flows: Array<Record<string, unknown>> = [];
    let netMassRate = 0;
    for (const c of state.flowConnections) {
      const into = c.toNodeId === node.id;
      const outOf = c.fromNodeId === node.id;
      if (!into && !outOf) continue;
      // massFlowRate is positive from -> to, so a connection INTO this node
      // contributes +mdot and one out of it contributes -mdot.
      const signed = into ? c.massFlowRate : -c.massFlowRate;
      netMassRate += signed;
      flows.push({
        id: c.id,
        other: into ? c.fromNodeId : c.toNodeId,
        massFlowRate: c.massFlowRate,
        intoThisNode: signed,
      });
    }

    return {
      nodeId: node.id,
      componentId: burstState.componentId,
      time: state.time,
      dt: dt ?? null,
      isCollapse,
      gaugePressure,
      threshold: effectiveThreshold(burstState, isCollapse),
      node: {
        mass: node.fluid.mass,
        pressure: node.fluid.pressure,
        temperature: node.fluid.temperature,
        quality: node.fluid.quality,
        phase: node.fluid.phase,
        volume: node.volume,
        elevation: node.elevation,
        height: node.height ?? null,
      },
      container: container
        ? { id: container.id, pressure: container.fluid.pressure }
        : { id: null, pressure: 101325 },
      // The decisive pair: where the node sits thermodynamically, and whether
      // mass was still arriving while it was over its threshold.
      netMassRate,
      flows,
      wallTemperature: burstState.wallTemperature ?? null,
      creepDamage: burstState.creepDamage ?? null,
      candidate: burstState.ruptureCandidate
        ? { ...burstState.ruptureCandidate }
        : null,
    };
  }

  /**
   * Calculate gauge pressure (internal minus external).
   * Positive = internal overpressure (can burst)
   * Negative = external overpressure (can collapse)
   *
   * Which external that is - shell, container or atmosphere - is
   * externalPressureFor's business, shared with the readouts.
   */
  private getGaugePressure(
    node: FlowNode,
    burstState: BurstState,
    state: SimulationState
  ): number {
    return node.fluid.pressure - externalPressureFor(node, state, burstState);
  }

  /**
   * Initiate a new burst or collapse event.
   * @param isCollapse - true if failure is due to external overpressure (collapse), false for internal (burst)
   */
  private initiateBurst(
    burstState: BurstState,
    pressure: number,
    state: SimulationState,
    config: BurstConfig,
    isCollapse: boolean,
    evidence?: Record<string, unknown>
  ): void {
    burstState.isBurst = true;
    burstState.isCollapse = isCollapse;
    burstState.burstTime = state.time;
    if (burstState.tubeCount !== undefined) countFailedTubes(burstState, 1, burstState.wallTemperature);

    // For pipes, assign break location along the length using the seed for determinism
    if (burstState.breakLocation === undefined) {
      burstState.breakLocation = seededRandom(burstState.breakSizeSeed + 12345);
    }

    // Calculate break elevation along component height using the seed
    // Uses a different seed offset to get independent randomness from breakLocation
    const node = state.flowNodes.get(burstState.nodeId);
    if (burstState.fixedBreakElevation !== undefined) {
      burstState.breakElevation = burstState.fixedBreakElevation;
    } else if (node && burstState.wallSections) {
      // In the section that gave way: the hottest, unless creep has said which
      const sections = burstState.wallSections;
      const i = burstState.failedSection ??= sections.findIndex(s => s.temperature === burstState.wallTemperature);
      if (i < 0) throw new Error(`[BurstCheck] ${burstState.componentLabel} failed in none of its wall's sections.`);
      const { bottom, top } = sections[i];
      // A buckled section folds in over its height; a tear starts somewhere on it
      const along = isCollapse ? 0.5 : seededRandom(burstState.breakSizeSeed + 67890);
      burstState.breakElevation = node.elevation + bottom + along * (top - bottom);
      if (isCollapse) burstState.breakOpeningHeight = top - bottom;
    } else if (node && node.height !== undefined && node.height > 0) {
      const elevationFraction = seededRandom(burstState.breakSizeSeed + 67890);
      burstState.breakElevation = node.elevation + elevationFraction * node.height;
    } else if (node) {
      // If node has no height defined, use node's elevation as break point
      burstState.breakElevation = node.elevation;
    }

    // Initial break: the tear has not opened yet, so dt = 0. It opens over
    // the following steps, against whatever pressure the venting leaves.
    const thresholdPressure = effectiveThreshold(burstState, isCollapse);
    burstState.currentBreakFraction = breakFractionFor(
      burstState, pressure, thresholdPressure, state, config, 0);

    // Create break flow connection
    createBreakConnection(burstState, state, config);

    // Queue event for GameLoop to emit
    if (!state.pendingEvents) state.pendingEvents = [];
    const elevationStr = burstState.breakElevation !== undefined
      ? ` at ${burstState.breakElevation.toFixed(1)}m elevation`
      : '';
    const failureType = burstState.isCreepRupture ? 'creep-ruptured'
      : isCollapse ? 'collapsed' : 'ruptured';
    const thresholdLabel = burstState.isCreepRupture ? 'creep-weakened'
      : isCollapse ? 'collapse' : 'burst';
    // A building face failing is not a pipe break: a ceiling slab coming down
    // lands on whatever is under it. None of that is modelled - no debris, no
    // impact on the vessel, the cooling panels or the rod drives, and no
    // severing of the lines that cross the face. Say so where it happens,
    // because the run will otherwise carry on looking orderly and a reader
    // would be entitled to assume the consequences were in there.
    const faceNote = burstState.burstFace
      ? ` - its ${burstState.burstFace} gave way. NOTE: structural debris and ` +
        `damage to anything behind that face (vessel, cooling panels, rod drives, ` +
        `lines crossing it) are NOT modelled`
      : burstState.tubeCount !== undefined ? ` - one tube of ${burstState.tubeCount}` : '';
    state.pendingEvents.push({
      type: 'component-burst',
      message: `LOCA: ${burstState.componentLabel} ${failureType}${elevationStr} at ${(pressure / 1e5).toFixed(1)} bar differential (${thresholdLabel} threshold: ${(thresholdPressure / 1e5).toFixed(1)} bar)${faceNote}`,
      data: {
        nodeId: burstState.nodeId,
        componentId: burstState.componentId,
        pressure: pressure,
        burstPressure: burstState.burstPressure,
        collapsePressure: burstState.collapsePressure,
        // Which collapse branch was governing, and what the heat had left of
        // it. On a hot shell these two can be several bar apart and the
        // smaller one is not always the one that was smaller cold, so a
        // post-mortem cannot work out "it buckled" from the minimum alone.
        collapseElasticPressure: burstState.collapseElasticPressure,
        collapseYieldPressure: burstState.collapseYieldPressure,
        hotCollapsePressure: burstState.hotCollapsePressure,
        // Both the cold threshold above and what the heat left of it, so a
        // post-mortem can tell "overpressured" from "went soft"
        hotStrengthFactor: burstState.hotStrengthFactor,
        wallTemperature: burstState.wallTemperature,
        isCollapse,
        breakFraction: burstState.currentBreakFraction,
        breakElevation: burstState.breakElevation,
        // The step that did it, in full - see ruptureEvidence. Survives into
        // the rewind history and an exported bundle, because the transient
        // that caused the rupture often does not.
        ...(evidence ? { evidence } : {}),
      },
    });

    console.log(
      `[BurstCheck] ${isCollapse ? 'COLLAPSE' : 'BURST'}: ${burstState.componentLabel} at t=${state.time.toFixed(2)}s, ` +
      `ΔP=${(pressure / 1e5).toFixed(1)} bar, break=${(burstState.currentBreakFraction * 100).toFixed(1)}%`
    );
  }
}

/**
 * The id of the break connection this pressure boundary opens when it fails.
 *
 * Named for the BOUNDARY, not the node. For every boundary the factory builds
 * those are the same string, so no existing id or saved run changes. They part
 * company when an in-line valve is folded into its neighbour
 * (collapse-valves.ts): the host's own wall and the valve body's wall then sit
 * on one node, and naming both breaks after the node would give two different
 * holes - possibly open at once, at different sizes - the same id.
 *
 * The ONE place the id is built, so the create path and the three lookup paths
 * cannot drift apart about what it is called.
 */
export function breakConnectionId(burstState: BurstState): string {
  return `break-${burstState.boundaryId}`;
}

/**
 * A vessel's lower head (lower-head.ts): let go of the penetrations whose welds
 * have gone, say when the head melts through, and give the vessel's fluid what
 * the melt leaves it of the hole.
 */
function openLowerHead(
  wall: BurstState, node: FlowNode, state: SimulationState, config: BurstConfig, dt: number
): void {
  const say = (message: string, data: Record<string, unknown>): void => {
    (state.pendingEvents ??= []).push({
      type: 'component-burst', message, data: { nodeId: wall.nodeId, componentId: wall.componentId, ...data },
    });
    console.log(`[BurstCheck] ${message} (t=${state.time.toFixed(1)}s)`);
  };
  const before = wall.tubesFailed ?? 0, gone = failPenetrations(wall, state, dt);
  // Said each time the number doubles, as for a tube bundle
  if (gone > before && (before === 0 || Math.floor(Math.log2(gone)) > Math.floor(Math.log2(before)))) {
    const load = lowerHeadLoad(state, wall.componentId).gas, T = state.thermalNodes.get(`${wall.componentId}-penetrations`)!.temperature;
    say(`PENETRATION FAILURE: ${wall.componentLabel} has lost ${gone} of its ${wall.tubeCount} penetrations ` +
      `(${(wall.penetrationDiameter! * 1000).toFixed(0)} mm across). The welds holding them were at ${(T - 273.15).toFixed(0)} C ` +
      `with ${(load / 1e5).toFixed(1)} bar across the head`, { penetrationsFailed: gone, pressure: load, weldTemperature: T });
  }
  const head = state.thermalNodes.get(`${wall.componentId}-lowerhead`)!;
  if (!wall.isMeltThrough && meltFraction(head) > 0.1) {
    wall.isMeltThrough = true;
    say(`VESSEL BREACH: ${wall.componentLabel} melted through`, {});
  }

  const hole = lowerHeadHole(state, wall.componentId);
  if (!hole) return;
  if (!wall.isBurst) {
    wall.isBurst = true;
    wall.burstTime = state.time;
    wall.breakElevation = node.elevation;
  }
  wall.currentBreakFraction = hole.area / node.flowArea;
  createBreakConnection(wall, state, config);
  const conn = state.flowConnections.find(c => c.id === breakConnectionId(wall))!;
  conn.flowArea = hole.area * (1 - hole.meltShare);
  conn.hydraulicDiameter = Math.sqrt(4 * conn.flowArea / (Math.PI * hole.count));
  conn.breakFraction = wall.currentBreakFraction;
  wall.flapStepHint = holeStepHint(state, node);
}

/** How hot the steel is that a slab hangs on (K), between two of its layers. */
function slabBarTemperature(state: SimulationState, bars: NonNullable<NonNullable<BurstState['neighbourFaces']>[number]['bars']>): number {
  const [a, b] = bars.layers.map(id => {
    const n = state.thermalNodes.get(id);
    if (!n) throw new Error(`[BurstCheck] a slab's steel is in layer '${id}', which does not exist.`);
    return n.temperature;
  });
  return a + (b - a) * bars.share;
}

/**
 * The opening height (m) that makes the exchange law of a hole in a wall,
 * Cd A sqrt(g' H) / 3 each way (exchange-flow.ts), give what a hole in a floor
 * or ceiling does: 0.055 sqrt(g' D^5) for one much wider than it is deep
 * (Epstein 1988), D its diameter. Without it the two streams would be stacked
 * over the hole's whole width, and trade several times too fast.
 */
function floorHoleHeight(area: number, dischargeCoeff: number): number {
  const D = Math.sqrt(4 * area / Math.PI);
  return (3 * 0.055 / dischargeCoeff) ** 2 * D ** 5 / area ** 2;
}

/** The flow path a failed slab opens between the room that declares it and its neighbour. */
export function slabConnectionId(nodeId: string, neighbourNodeId: string): string {
  return `slab-${nodeId}-${neighbourNodeId}`;
}

/**
 * Create a break flow connection from the burst node to its container.
 *
 * Module level (not a method) because a scenario can open a break too - see
 * `applyScriptedBurst` - and both routes must produce the SAME flow path.
 */
function createBreakConnection(
  burstState: BurstState,
  state: SimulationState,
  config: BurstConfig
): void {
  const node = state.flowNodes.get(burstState.nodeId);
  if (!node) return;

  // Determine discharge target - always the container
  let targetNodeId: string;
  if ((burstState.isTubeSide || burstState.isNestedBoundary) && burstState.shellNodeId) {
    // A nested boundary discharges into the volume around it, not to
    // containment: tubes into the shell, a duct liner into its annulus
    targetNodeId = burstState.shellNodeId;
  } else if (node.containerId) {
    // Contained component breaks to container
    targetNodeId = node.containerId;
  } else {
    // Uncontained component breaks to atmosphere
    targetNodeId = 'atmosphere';
  }

  const breakConnId = breakConnectionId(burstState);

  // Check if break connection already exists (shouldn't happen on first burst)
  let breakConn = state.flowConnections.find(c => c.id === breakConnId);

  if (!breakConn) {
    // Calculate break area based on node's flow area
    const breakArea = node.flowArea * burstState.currentBreakFraction;

    // Calculate fromElevation relative to node bottom
    // Use the pseudorandom break elevation if set, otherwise fall back to node midpoint
    const fromElev = burstState.breakElevation !== undefined
      ? burstState.breakElevation - node.elevation
      : (node.height ?? 0) / 2;

    // Where the break opens on the OTHER side. A hole has no length, so both
    // ends are the same physical point (hence elevation: 0 below); the target
    // must be told where that point is in ITS own reference, or it answers at
    // its mid-height and invents a column that is not there. For a break to
    // the atmosphere, whose reference is the terrain datum, that is the
    // absolute elevation of the tear - which is what puts the outside air's
    // hydrostatic column against the node's own gas column and lets a hot
    // drained vessel draw air IN through a low tear while it vents high up.
    const targetElevation = state.flowNodes.get(targetNodeId)?.elevation ?? 0;
    const toElev = node.elevation + fromElev - targetElevation;

    // Which way the break faces (a plan bearing, see FlowConnection.
    // breakDirection): seeded, independent of the break size's seed
    const breakDirection = seededRandom(burstState.breakSizeSeed + 7777) * Math.PI * 2;

    breakConn = {
      id: breakConnId,
      fromNodeId: burstState.nodeId,
      toNodeId: targetNodeId,
      flowArea: breakArea,
      hydraulicDiameter: Math.sqrt(4 * breakArea / Math.PI),
      length: 0.1,                         // Short path for break
      elevation: 0,                        // Net elevation change (break to target)
      fromElevation: fromElev,             // Elevation of break relative to node bottom
      toElevation: toElev,                 // The same point, in the target's reference
      resistanceCoeff: 2.0,                // Sharp-edged orifice
      massFlowRate: 0,
      isBreakConnection: true,
      burstSourceNodeId: burstState.nodeId,
      breakFraction: burstState.currentBreakFraction,
      breakDischargeCoeff: config.breakDischargeCoeff,
      breakDirection,
      // A hole has no length, so its two faces are the same opening: both
      // ends average over the same span (drawCompositionAt, pressureAtConnection)
      fromOpeningHeight: burstState.breakOpeningHeight,
      toOpeningHeight: burstState.breakOpeningHeight,
      frictionPassages: fuelToHole(node, fromElev),
    };
    state.flowConnections.push(breakConn);
  }
}

/**
 * Record that `failed` tubes of a bundle have now gone, and hand the creep
 * account over to the next weakest one.
 *
 * Every tube has carried the same load at the same temperature, so their
 * damage differs only through their strength: a Larson-Miller life goes as
 * strength^(B/T), and the next tube's damage is the last one's scaled by
 * that. Exact at constant temperature; for a changing one it uses today's,
 * and neighbouring tubes are close enough in strength for that not to matter.
 */
function countFailedTubes(
  burstState: BurstState, failed: number, wallT: number | undefined
): void {
  const count = burstState.tubeCount!, offset = burstState.tubeStrengthOffset!;
  const before = burstState.tubesFailed ?? 0;
  burstState.tubesFailed = failed;
  if (failed >= count || !burstState.creepDamage || wallT === undefined) return;
  const m = MATERIALS[burstState.material ?? DEFAULT_MATERIAL];
  burstState.creepDamage *= Math.pow(
    tubeStrengthFactor(before + 1, count, offset) / tubeStrengthFactor(failed + 1, count, offset),
    m.lmB / wallT);
}

/**
 * After a bundle's first rupture, see whether the load has reached any more of
 * its tubes. One leaking tube barely changes the pressure across the others,
 * so nothing else follows from the first failure by itself: the next goes when
 * the pressure rises to its strength, or creep reaches it.
 */
function failMoreTubes(
  burstState: BurstState, gaugePressure: number, wallT: number, dt: number,
  state: SimulationState
): void {
  const count = burstState.tubeCount!, offset = burstState.tubeStrengthOffset!;
  const before = burstState.tubesFailed ?? 0;
  if (before >= count) return;
  const weakest = tubeStrengthFactor(1, count, offset);
  // The thresholds a tube of median strength would have, hot. burstPressure
  // cannot be used for this: a rupture overwrites it (creep, a planted flaw).
  const t = burstState.wallThickness!;
  const m = MATERIALS[burstState.material ?? DEFAULT_MATERIAL];
  const medianCold = 2 * t * m.ultimateMPa * 1e6 / (burstState.wallInnerDiameter! + 2 * t);

  const reached = burstState.isCollapse
    ? weakest * -gaugePressure / effectiveThreshold(burstState, true)
    : gaugePressure / (medianCold * (burstState.hotStrengthFactor ?? 1));
  // Over on two accepted steps running, for the reason a first rupture is
  // retested (considerRupture): one accepted step can be a residual.
  const over = tubesWeakerThan(reached, count, offset);
  let failed = Math.max(before, Math.min(over, burstState.tubesOverloaded ?? 0));
  burstState.tubesOverloaded = over;
  if (failed > before && !burstState.isCollapse) {
    burstState.burstPressure = medianCold * tubeStrengthFactor(failed, count, offset);
    burstState.isCreepRupture = false;
  }

  if (failed === before && !burstState.isCollapse && gaugePressure > 0) {
    const next = tubeStrengthFactor(before + 1, count, offset);
    const life = creepRuptureTime(gaugePressure / (medianCold * next), wallT, burstState.material);
    if (Number.isFinite(life) && life > 0) {
      burstState.creepDamage = (burstState.creepDamage ?? 0) + dt / life;
      if (burstState.creepDamage >= 1) {
        // Everything weak enough to have used up its life by now goes with it
        const spent = next * Math.pow(burstState.creepDamage, wallT / m.lmB);
        failed = Math.max(before + 1, tubesWeakerThan(spent, count, offset));
        burstState.burstPressure = gaugePressure;
        burstState.isCreepRupture = true;
      }
    }
  }
  if (failed === before) return;
  countFailedTubes(burstState, failed, wallT);

  // Said each time the number doubles: a bundle going in a severe accident
  // would otherwise fill the log with thousands of single tubes.
  if (before === 0 || Math.floor(Math.log2(failed)) > Math.floor(Math.log2(before))) {
    if (!state.pendingEvents) state.pendingEvents = [];
    state.pendingEvents.push({
      type: 'component-burst',
      message: `TUBE RUPTURES: ${burstState.componentLabel} now has ${failed} of ${count} tubes ` +
        `${burstState.isCollapse ? 'collapsed' : burstState.isCreepRupture ? 'creep-ruptured' : 'ruptured'} ` +
        `at ${(Math.abs(gaugePressure) / 1e5).toFixed(1)} bar across them`,
      data: {
        nodeId: burstState.nodeId, componentId: burstState.componentId,
        tubesFailed: failed, tubeCount: count, pressure: gaugePressure, wallTemperature: wallT,
      },
    });
  }
}

/**
 * Break area as a fraction of the node's flow area.
 *
 * The tear model where the factory sized a wall for this boundary, the old
 * overpressure interpolation where it did not, so a component with no
 * geometry still opens a hole rather than silently never failing.
 *
 * A COLLAPSE keeps the interpolation: the wall buckles inward and folds, which
 * is not a flap swinging out, and modelling buckling is its own job.
 *
 * A SCRIPTED break is the size the scenario or the operator asked for, and
 * stays that size unless the wall is also taken past its own strength - the
 * same condition the interpolation has always applied to it.
 *
 * A TUBE BUNDLE's hole is one tube's times the tubes that have gone. A tube
 * discharges through its bore, so however far it has split it passes no more
 * than two bores' worth, one from each side: a tube broken in two. Later tubes
 * open as the first one did - a tube tears that far in a few tenths of a
 * millisecond, which is not worth following again each time.
 */
function breakFractionFor(
  burstState: BurstState,
  pressure: number,
  thresholdPressure: number,
  state: SimulationState,
  config: BurstConfig,
  dt?: number
): number {
  const node = state.flowNodes.get(burstState.nodeId);
  const tears = burstState.wallThickness !== undefined &&
    burstState.wallInnerDiameter !== undefined &&
    burstState.wallLength !== undefined &&
    burstState.wallLength > 0 &&
    !burstState.isCollapse &&
    node !== undefined && node.flowArea > 0;
  const tubes = burstState.tubeCount;
  const tubesFailed = burstState.tubesFailed ?? 0;
  if (!tears) {
    return calculateBreakFraction(pressure, thresholdPressure, config, burstState.breakSizeSeed) *
      (tubes !== undefined ? tubesFailed / tubes : 1);
  }
  if (tubes !== undefined) {
    if (tubesFailed === 0) return 0; // scripted, and nothing has failed by itself
    const bothEnds = Math.PI / 2 * burstState.wallInnerDiameter! ** 2;
    let perTube = openTear(burstState, node!, pressure, dt ?? 0);
    if (perTube >= bothEnds) {
      perTube = bothEnds;
      burstState.flapStepHint = undefined;
    }
    return Math.min(config.maxBreakFraction, tubesFailed * perTube / node!.flowArea);
  }
  if (burstState.isScripted && burstState.tearStart === undefined &&
      !(pressure > thresholdPressure)) {
    return 0;
  }
  const fraction = openTear(burstState, node!, pressure, dt ?? 0) / node!.flowArea;
  if (fraction >= config.maxBreakFraction) {
    // The hole is already as wide as the flow behind it: the rest of the
    // opening changes nothing the flow solve can see.
    burstState.flapStepHint = undefined;
    return config.maxBreakFraction;
  }
  return fraction;
}

/**
 * Move the break's opening with the tear, on a wall that stands upright.
 *
 * A tear running up and down a tank is a slot, not a hole at one level: it
 * drains the liquid down to its lower tip while gas leaves above. The break
 * connection already averages over an opening height for scripted tears, so
 * this only has to say where the slot is. A pipe's tear runs along the pipe,
 * and a pipe node is a single well-mixed point, so there is nothing to move.
 */
function placeTearOpening(burstState: BurstState, state: SimulationState): void {
  const node = state.flowNodes.get(burstState.nodeId);
  if (!burstState.wallIsVertical || !node?.height ||
      burstState.tearStart === undefined || burstState.tearEnd === undefined) return;
  const perMetre = node.height / burstState.wallLength!;
  let height = (burstState.tearEnd - burstState.tearStart) * perMetre;
  let centre = (burstState.tearStart + burstState.tearEnd) / 2 * perMetre;
  const sections = burstState.wallSections;
  if (sections && !burstState.isScripted) {
    // The slot that has the same area and the same middle, as wide as the torn
    // wall gapes at its widest
    const strips = sections.map(s => {
      const lo = Math.max(s.bottom, burstState.tearStart! * perMetre), hi = Math.min(s.top, burstState.tearEnd! * perMetre);
      return { length: Math.max(0, hi - lo), middle: (lo + hi) / 2, gape: Math.sin((s.flapAngle ?? 0) / 2) };
    });
    const widest = Math.max(...strips.map(s => s.gape));
    if (widest > 0) {
      height = strips.reduce((sum, s) => sum + s.length * s.gape, 0) / widest;
      centre = strips.reduce((sum, s) => sum + s.length * s.gape * s.middle, 0) / (widest * height);
    }
  } else if (height <= (burstState.breakOpeningHeight ?? 0)) return;
  burstState.breakOpeningHeight = height;
  burstState.breakElevation = node.elevation + centre;
  const conn = state.flowConnections.find(c => c.id === breakConnectionId(burstState));
  if (!conn) return;
  const targetElevation = state.flowNodes.get(conn.toNodeId)?.elevation ?? 0;
  conn.fromElevation = centre;
  conn.frictionPassages = fuelToHole(node, centre);
  conn.toElevation = node.elevation + centre - targetElevation;
  conn.fromOpeningHeight = height;
  conn.toOpeningHeight = height;
}

/**
 * Update break size for an already-burst/collapsed component.
 * Breaks can grow if pressure continues to increase, but cannot shrink.
 */
function updateBreakSize(
  burstState: BurstState,
  pressure: number,
  state: SimulationState,
  config: BurstConfig,
  dt?: number
): void {
  // Use appropriate threshold based on failure mode, at the strength the
  // wall has now: a tear in a wall that keeps heating keeps opening, because
  // the overpressure ratio driving it is measured against a falling threshold.
  const thresholdPressure = effectiveThreshold(burstState, burstState.isCollapse ?? false);
  let newBreakFraction = breakFractionFor(
    burstState, pressure, thresholdPressure, state, config, dt);
  placeTearOpening(burstState, state);

  // Break can only grow, not shrink
  if (newBreakFraction > burstState.currentBreakFraction) {
    const oldFraction = burstState.currentBreakFraction;
    burstState.currentBreakFraction = newBreakFraction;

    // Update break connection flow area
    const breakConnId = breakConnectionId(burstState);
    const breakConn = state.flowConnections.find(c => c.id === breakConnId);
    if (breakConn) {
      const node = state.flowNodes.get(burstState.nodeId);
      if (node) {
        const breakArea = node.flowArea * burstState.currentBreakFraction;
        breakConn.flowArea = breakArea;
        breakConn.hydraulicDiameter = Math.sqrt(4 * breakArea / Math.PI);
        breakConn.breakFraction = burstState.currentBreakFraction;
      }
    }

    // Log significant break growth
    if (newBreakFraction - oldFraction > 0.05) {
      console.log(
        `[BurstCheck] Break grew: ${burstState.componentLabel} ` +
        `${(oldFraction * 100).toFixed(1)}% → ${(newBreakFraction * 100).toFixed(1)}%`
      );
    }
  }
}

// ============================================================================
// Scripted bursts
// ============================================================================

/**
 * What a scenario asks for when it opens a break by hand.
 *
 * A pressure burst and an earthquake tearing a liner are the same hole: the
 * only thing a script supplies that the pressure check works out for itself
 * is the SIZE and the PLACE. Everything after that - the break connection,
 * the discharge target (the containing building, else the open air), the
 * flow, the drawing, and liquid landing in the terrain basin under the
 * component - is the machinery that was already there.
 */
export interface ScriptedBurstSpec {
  /** Break area (m2). Exactly one of `area` or `fraction`. */
  area?: number;
  /** Break area as a fraction of the node's own flow area. */
  fraction?: number;
  /**
   * Height of the break above the component's own base (m) - the CENTRE of
   * the opening when it has a height. Default: the base.
   */
  elevation?: number;
  /**
   * Vertical extent of the opening (m), centred on `elevation`; the draw is
   * averaged over [elevation - h/2, elevation + h/2].
   */
  openingHeight?: number;
  /**
   * Which way the break faces, as a compass bearing in degrees (0 = north,
   * 90 = east, 180 = south, 270 = west). Unset: the burst state's own seeded
   * direction, as a pressure rupture gets. A scenario names it when the side
   * matters - the side a torn liner sprays to is the side the water runs to.
   */
  bearing?: number;
  /** Reported in the event banner instead of the generic burst wording. */
  message?: string;
}

/**
 * Open a break on a named component, whatever its pressure is doing.
 *
 * The component must have a burst state (every pressure-bearing component
 * gets one at build time), and it is addressed by component id or by node
 * id - a scenario names components, the way a valve or pump action does.
 */
export function applyScriptedBurst(
  state: SimulationState,
  id: string,
  spec: ScriptedBurstSpec
): void {
  if (!state.burstStates || state.burstStates.size === 0) {
    throw new Error(
      `[Scenario] burst '${id}': this plant has no burst states at all, so ` +
      `there is nothing to tear. Only pressure-bearing components get one.`);
  }
  let burstState = state.burstStates.get(id);
  if (!burstState) {
    for (const [, bs] of state.burstStates) {
      if (bs.componentId === id) { burstState = bs; break; }
    }
  }
  if (!burstState) {
    const known = Array.from(state.burstStates.values())
      .map(b => b.componentId).join(', ');
    throw new Error(
      `[Scenario] burst '${id}': no such component. Components that can be ` +
      `burst here: ${known}`);
  }
  const node = state.flowNodes.get(burstState.nodeId);
  if (!node) {
    throw new Error(
      `[Scenario] burst '${id}': burst state names flow node ` +
      `'${burstState.nodeId}', which does not exist.`);
  }
  if ((spec.area === undefined) === (spec.fraction === undefined)) {
    throw new Error(
      `[Scenario] burst '${id}': give exactly one of area (m2) or fraction ` +
      `(of the node's ${node.flowArea.toFixed(3)} m2 flow area), not both and ` +
      `not neither.`);
  }
  const fraction = spec.fraction !== undefined
    ? spec.fraction
    : (spec.area as number) / node.flowArea;
  if (!(fraction > 0)) {
    throw new Error(`[Scenario] burst '${id}': break size ${fraction} is not positive.`);
  }
  if (spec.bearing !== undefined && !Number.isFinite(spec.bearing)) {
    throw new Error(`[Scenario] burst '${id}': bearing ${spec.bearing} is not a number of degrees.`);
  }
  // Compass degrees (clockwise from north) -> the plan angle breakDirection
  // is stored as (counter-clockwise from east)
  const direction = spec.bearing !== undefined
    ? (90 - spec.bearing) * Math.PI / 180
    : undefined;

  const config = state.burstConfig ?? DEFAULT_BURST_CONFIG;
  const elevation = spec.elevation ?? 0;
  burstState.breakElevation = node.elevation + elevation;
  burstState.breakOpeningHeight = spec.openingHeight;
  burstState.isScripted = true;
  burstState.currentBreakFraction = Math.max(burstState.currentBreakFraction, fraction);
  const wasBurst = burstState.isBurst;
  burstState.isBurst = true;
  if (!wasBurst) burstState.burstTime = state.time;

  if (wasBurst) {
    // Already open: move/resize the hole that exists rather than adding a
    // second one (the connection id is per pressure boundary).
    const conn = state.flowConnections.find(c => c.id === breakConnectionId(burstState));
    if (conn) {
      const area = node.flowArea * burstState.currentBreakFraction;
      conn.flowArea = area;
      conn.hydraulicDiameter = Math.sqrt(4 * area / Math.PI);
      conn.breakFraction = burstState.currentBreakFraction;
      // The target's end moves with it: the same point, in its own reference
      const targetElevation = state.flowNodes.get(conn.toNodeId)?.elevation ?? 0;
      conn.fromElevation = elevation;
      conn.frictionPassages = fuelToHole(node, elevation);
      conn.toElevation = node.elevation + elevation - targetElevation;
      conn.fromOpeningHeight = spec.openingHeight;
      conn.toOpeningHeight = spec.openingHeight;
      if (direction !== undefined) conn.breakDirection = direction;
    }
  } else {
    createBreakConnection(burstState, state, config);
    const conn = state.flowConnections.find(c => c.id === breakConnectionId(burstState));
    // A tear has a height; a hole does not. Either way the connection reads
    // it the same way every other offtake does.
    if (conn) {
      conn.fromOpeningHeight = spec.openingHeight;
      conn.toOpeningHeight = spec.openingHeight;
      if (direction !== undefined) conn.breakDirection = direction;
    }
  }

  const area = node.flowArea * burstState.currentBreakFraction;
  if (!state.pendingEvents) state.pendingEvents = [];
  state.pendingEvents.push({
    type: 'component-burst',
    message: spec.message ??
      `BREACH: ${burstState.componentLabel} is open to the outside - ` +
      `${area.toFixed(3)} m2 at ${elevation.toFixed(1)} m above its base`,
    data: {
      nodeId: burstState.nodeId,
      componentId: burstState.componentId,
      breakFraction: burstState.currentBreakFraction,
      breakElevation: burstState.breakElevation,
      scripted: true,
    },
  });
  console.log(
    `[Scenario] SCRIPTED BURST: ${burstState.componentLabel} at t=${state.time.toFixed(1)}s, ` +
    `${area.toFixed(4)} m2 (${(burstState.currentBreakFraction * 100).toFixed(2)}% of the node's ` +
    `flow area) at +${elevation.toFixed(2)} m` +
    (spec.openingHeight ? `, ${spec.openingHeight.toFixed(2)} m tall` : ''));
}
