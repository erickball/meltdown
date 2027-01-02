/**
 * Semi-Implicit Pressure-Flow Solver
 *
 * For compressed liquid, the bulk modulus K is extremely high (~2200 MPa at low T),
 * meaning tiny density changes cause huge pressure swings. Explicitly integrating
 * the resulting acoustic (water-hammer) mode forces timesteps near the acoustic
 * period, sqrt(rho*V*L / (K*A)) ~ milliseconds for small liquid nodes.
 *
 * This solver removes that mode by solving, once per constraint application, the
 * linearized implicit coupling between node pressure response and connection flow
 * response:
 *
 *   Node compliance:      c_i = rho_i * V_i / (K_i * dt)
 *     (net inflow in kg/s that raises node pressure by 1 Pa over this timestep)
 *
 *   Flow conductance:     D_j = dt * A_j / (rho_j * L_j) / (1 + friction damping)
 *     (flow change in kg/s produced by 1 Pa of extra driving pressure over dt,
 *      from the same momentum equation FlowMomentumRateOperator integrates)
 *
 *   Mass balance:  for each node, net inflow after correction equals c_i * dP_i:
 *
 *     (diag(c) + L(D)) * dP = dm_net
 *
 *   where L(D) is the weighted graph Laplacian of the flow network. The system is
 *   symmetric positive definite, so a direct solve always succeeds - no iteration,
 *   no relaxation factor, no convergence failure.
 *
 * In implicit-momentum mode the closure is additionally ENERGY-COUPLED (the
 * energy leg of RELAP's full semi-implicit scheme). A node's pressure
 * response to a flow LEAVING it is dP = (dP/dm + (h_drawn - h_node)·dP/dU)·dm:
 * the mass compliance captures same-fluid advection, and the enthalpy
 * anomaly of the drawn phase (vapor draw = boil-off cooling, liquid drain =
 * flashing enrichment) rides on dP/dU. For nodes whose pressure is
 * temperature-dominated (near-empty two-phase remnants, gas spaces:
 * P ~ P_sat(T) riding on grams of water) that anomaly is the dominant
 * feedback; without it the implicit solve is blind to the pressure swing its
 * own flows produce and post-dryout nodes flip flow direction every accepted
 * step (a discrete relaxation oscillation that pinned dt to milliseconds).
 * ARRIVING flows are billed at the receiver's own enthalpy, and everything
 * the transport model cannot see - wall heat, work, and the excess enthalpy
 * arriving fluid actually deposits - enters as a measured per-node source
 * rate taken from the last accepted step's total dU/dt, so the closure has
 * zero bias at steady state by construction (see solveImplicit).
 *
 * The virtual pressure corrections dP are never written to node state; they only
 * adjust conn.massFlowRate via dm_j = D_j * (dP_from - dP_to). Node pressures stay
 * thermodynamically consistent, computed from (m, U, V) by the constraint operators.
 *
 * This formulation is continuously stiffness-adaptive with no thresholds:
 * - Vapor / two-phase / large nodes have large compliance c, so dP and the flow
 *   corrections are negligible - their physics stays fully explicit.
 * - Small liquid nodes have tiny compliance, so mass balance is enforced and the
 *   acoustic timescale is collapsed to its quasi-steady limit.
 * - Real pressure still evolves: the residual net inflow c_i*dP_i deposits exactly
 *   the mass that raises the true pressure by dP_i over the step, so deadheaded
 *   pumps, overfilled tanks, etc. still pressurize (and can still burst) - just
 *   monotonically at the timestep scale instead of oscillating at the acoustic one.
 */

import { bookRelease } from '../release-log';
import { pumpDischargePaths } from './pump-curve';
import { type JetPumpState, type JetStream, jetPumpDrop, jetPumpFlows, jetPumpLines } from './jet-pump';
import {
  SimulationState,
  FlowNode,
  FlowConnection,
  PressureSolverConfig,
  DEFAULT_PRESSURE_SOLVER_CONFIG,
  SANITY_PRESSURE_SCALE_FLOOR,
  NodeRateRecord,
} from '../types';
import { softenedStiffness } from '../water-properties';
import { COOLANTS, coolantOf, requireSameCoolant, requireWater } from '../coolant';
import { arrival, crossing, type Arrival } from '../crossing';
import {
  type GasComposition,
  totalMass as ncgTotalMass,
  totalMoles as ncgTotalMoles,
  mixtureCv as ncgMixtureCv,
  R_GAS,
  GAS_PROPERTIES,
  ALL_GAS_SPECIES,
  emptyGasComposition,
  isFissionProductClass,
  scaleComposition,
} from '../gas-properties';
import { answerOf, arrivesAbove, levelLegs, raises } from './vessel-layers';
import type { Leg, Region } from '../two-region';
import { addGasFlow, averageState, flushes, outEnthalpy, outGasShare, type NetRates, type OutLine } from './flushed-node';
import { nodeGasVolume, gasPressureBesideLiquid, solveMixtureState, vapourSpace } from '../mixture-properties';
import {
  analyzeSpdPattern, factorizeSpdFromDense, solveSpdFactor,
  factorizeLuInto, solveLuFactor, createLuWorkspace,
} from '../sparse-spd';
import type { SpdSymbolic, LuFactor } from '../sparse-spd';

/**
 * Reads a debug env flag. This module is imported by the browser bundle as well
 * as by the node test harness, and in the browser there is no `process` at all -
 * touching it bare throws a ReferenceError while the module is still
 * evaluating, which takes main.ts down with it and leaves the page a black
 * canvas behind a loaded HUD. So the existence of `process` is checked, not
 * assumed. Env flags are therefore always off in the browser, which is correct:
 * they exist to be set on a node test run's command line.
 */
function envFlag(name: string): boolean {
  return typeof process !== 'undefined' && process.env?.[name] === '1';
}

/**
 * SOLVE_PROFILE=1 times the linear solve itself,
 * separately from the rest of the step.
 *
 * Whole-run wall clock cannot answer "is the sparse solve slower": a plant
 * suite varies by tens of percent run to run, and a single measurement of each
 * configuration cannot distinguish a real 19% from noise. This counts the
 * microseconds actually spent inside the solve, and how many solves, so the
 * per-solve cost is directly comparable between paths.
 *
 * Delete once the question is settled.
 */
const SOLVE_PROFILE = envFlag('SOLVE_PROFILE');
/** TEMPORARY - DENSE_SOLVE=1 takes the old dense path, for A/B in one build. */
const USE_DENSE_SOLVE = envFlag('DENSE_SOLVE');

/**
 * How often each solver was chosen, and why - reported by SOLVE_PROFILE.
 *
 * The implicit matrix is diagonally dominant only while every arrival weight
 * is positive, so the choice is per solve rather than per plant: a boiler's
 * feedwater connection can lose dominance for a while and regain it.
 */
const solverChoice = { sparseSteps: 0, denseSteps: 0, lastNonDominant: '' };
const solveProfile = {
  solves: 0, nodes: 0,
  analysisCheck: 0, factorize: 0, triangular: 0, copy: 0, dense: 0,
};
if (SOLVE_PROFILE) {
  process.on('exit', () => {
    const p = solveProfile;
    const per = (t: number) => p.solves > 0 ? (t * 1000 / p.solves).toFixed(2) : '0';
    console.log(
      `[SolveProfile] ${p.solves} solves, mean n=${(p.nodes / Math.max(1, p.solves)).toFixed(1)}\n` +
      `[SolveProfile]   dense elimination   ${p.dense.toFixed(1)} ms total, ${per(p.dense)} us/solve\n` +
      `[SolveProfile]   analysis cache check ${p.analysisCheck.toFixed(1)} ms total, ${per(p.analysisCheck)} us/solve\n` +
      `[SolveProfile]   numeric factorize   ${p.factorize.toFixed(1)} ms total, ${per(p.factorize)} us/solve\n` +
      `[SolveProfile]   triangular solves   ${p.triangular.toFixed(1)} ms total, ${per(p.triangular)} us/solve\n` +
      `[SolveProfile]   output copy         ${p.copy.toFixed(1)} ms total, ${per(p.copy)} us/solve\n` +
      `[SolveProfile]   chose sparse ${solverChoice.sparseSteps}, dense ${solverChoice.denseSteps}` +
      (solverChoice.lastNonDominant
        ? ` (last non-dominant: '${solverChoice.lastNonDominant}')` : '')
    );
  });
}
import { exchangeLegs } from './exchange-flow';
import { otsgDutyFlowSlopes } from './otsg-operator';
import { convectionFlowSlopes, expandTurbines } from './rate-operators';
import {
  computeConnectionHydraulics,
  nodeBulkDensity,
  computeChokeLimit,
  ConnectionHydraulics,
  DrawComposition,
  ChokeLimit,
  CLOSED_FLOW_DECAY_TAU, governorPositionFor, drawGasMassFraction, drawAtEnd, zoneDrawEnthalpy, zoneWaterShare, zoneWaterEnthalpy, jetLineDensity,
  nodeWaterSpecificEnergy, zoneSteamFraction, connectionInertiaLength } from './connection-hydraulics';

/** The gas share of a flow: NCG mass fraction, moles per kg of that gas, and
 *  the gas's molar heat capacity at constant volume (J/mol-K). */
interface FlowGas { y: number; molPerKg: number; cv: number;
  /** Specific enthalpy of the water in the flow (J/kg), where gas shares it;
   *  unset for a flow that is all water, whose own enthalpy it is. */
  hWater?: number }

/** Specific enthalpy (J/kg) of the water in a draw off `node`: each zone's
 *  water at that zone's price, as the transport books it. */
function drawnWaterEnthalpy(node: FlowNode, comp: DrawComposition): number | undefined {
  let water = 0, flux = 0;
  const zone = (z: 'liquid' | 'mixture' | 'vapor', w: number): void => {
    if (!(w > 0)) return;
    const share = w * zoneWaterShare(node, z);
    if (!(share > 0)) return;
    water += share;
    flux += share * zoneWaterEnthalpy(node, z, comp);
  };
  zone('liquid', comp.wLiquid);
  zone('mixture', comp.wMixture);
  zone('vapor', comp.wVapor);
  return water > 0 ? flux / water : undefined;
}

/** Specific enthalpy (J/kg) of saturated steam at the pressure of the steam in
 *  a node of dry steam; NaN above the critical pressure, where there is none.
 *  Saturation at a trace of steam too thin even for ice at the water model's
 *  lowest temperature is colder than the model goes: it is read there. */
function drySteamLimit(node: FlowNode): number {
  const coolant = coolantOf(node);
  const f = node.fluid;
  const pGas = f.ncg ? ncgTotalMoles(f.ncg) * R_GAS * f.temperature / node.volume : 0;
  const pSteam = f.pressure - pGas;
  if (!(pSteam > 0) || pSteam >= coolant.criticalPressure) return NaN;
  const pFrost = Math.max(pSteam, coolant.modelMinPressure());
  const T = coolant.saturationTemperature(pFrost);
  return coolant.saturatedVaporEnergy(T) + pFrost / coolant.saturatedVaporDensity(T);
}

/**
 * Tangent pressure response of a saturated (liquid + vapour, with or without
 * non-condensable gas) node at fixed volume - see PressureSolver.twoPhaseTangent.
 */
interface TwoPhaseTangent {
  /** (dP/dU) at constant water mass, gas moles and volume, Pa/J. */
  beta: number;
  /** Steam's share of the pressure rise per kg of water arriving at the
   *  node's own bulk enthalpy, Pa/kg. With no gas this is the whole response. */
  steamPerKg: number;
  /** The gas partial pressure's share of that same response, Pa/kg (0 with no gas). */
  cushionPerKg: number;
  /** The gas's share of the heat capacity this tangent is built on,
   *  C_gas / C (0 with no gas). */
  gasShare: number;
  // Inputs the entry was computed for (the cache key)
  m: number; U: number; T: number; x: number; n: number; P: number; V: number;
}

/**
 * The row of a vessel with two regions (operators/vessel-layers.ts), from the
 * rows each would have if its room were fixed. They share one pressure and
 * their rooms add up to the vessel, so what counts is how much room a stream
 * takes, and each region's row is turned into that by V/m of what it holds:
 * a kilogram drawn off the bottom makes the room of a kilogram of water, one
 * off the top that of a kilogram of steam.
 */
interface LayeredRow {
  /** Where the regions stand in the solver's lists. */
  lower: number; upper: number;
  /** Room per kg above the level over that below it, at one pressure. */
  ratio: number;
  /** What crosses the level, and heat over it, as kg/s into the lower. */
  source: number;
}

/** What PressureSolver.fillingCurve says of a node that water fills up. */
interface FillingCurve {
  /** The rise (Pa) for `dm` kg of water and `dn` mol of gas taken in, and its
   *  slopes there (Pa/kg, Pa/mol). */
  at(dm: number, dn?: number): { rise: number; slope: number; perMole: number };
  /** That slope to begin with, and once it is solid with liquid. */
  start: number; full: number;
  /** The mass whose room a joule takes by swelling the water, kg/J. */
  swelling: number;
  /** What a joule raises the pressure by besides, Pa/J: the steam's own answer. */
  steamBeta: number;
}

/** Passes of the donor re-pick (see solveImplicit): each one re-solves the
 *  network after re-pricing connections whose solved flow reversed. */
const DONOR_REPICK_PASSES = 3;
/** How much more flow a draw is priced at a second time, as a share of it, to see
 *  how it changes with the flow (ImplicitEntry.steeper). */
const DRAW_SLOPE_STEP = 0.01;
/** Newton passes over lines the solve turns round (repickResistance) and the
 *  rows of nodes that fill solid within the step (fillingCurve). */
const SETTLE_PASSES = 12;
/** The row of a node that fills is settled when it is within this share of the
 *  node's pressure of what the node answers. */
const FILLING_SETTLED = 1e-3;
// Share of a node's contents a line's flow may be off by when its resistance is
// taken as settled: a tenth of what the step is allowed (closureTol).
const TANGENT_TOLERANCE = 1e-4;
/** Outlets are re-priced until it moves less than this share of a node's energy in the step. */
const PRICE_SETTLED = 1e-5;

/** Status of the last pressure solve */
export interface PressureSolverStatus {
  /** Whether the solver ran this timestep */
  ran: boolean;
  /** Number of iterations performed (always 1 - direct solve) */
  iterations: number;
  /** Whether the solver converged (always true - direct solve) */
  converged: boolean;
  /** Whether the solver stagnated (always false - direct solve) */
  stagnated: boolean;
  /** Maximum residual mass imbalance after correction (kg/s) */
  maxImbalance: number;
  /** Current K_max setting (Pa), or undefined if using physical K */
  K_max: number | undefined;
}

interface ConnEntry {
  conn: FlowConnection;
  D: number;      // conductance (kg/s per Pa)
  iFrom: number;  // matrix index of from-node, -1 if boundary/absent
  iTo: number;    // matrix index of to-node, -1 if boundary/absent
}

/**
 * End-of-step flow of one line's backward-Euler momentum equation, and its
 * conductance there. Closed form of ṁ* = b − G0·(C_lin·ṁ* + C_quad·ṁ*|ṁ*|);
 * see the predictor in the implicit solve for the derivation.
 */
function backwardEulerFlow(
  h: ConnectionHydraulics, G0: number, b: number, pumpQuad: number, pumpLin: number,
): { mStar: number; D: number; C: number } {
  const C = b >= 0
    ? h.frictionQuadForward + pumpQuad
    : h.frictionQuadReverse;
  const CLin = (b >= 0 ? h.frictionLinForward : h.frictionLinReverse) + pumpLin;
  const gC = G0 * C;
  const a = 1 + G0 * CLin;
  const disc = Math.sqrt(a * a + 4 * gC * Math.abs(b));
  let mStar: number;
  if (a > 0 && gC * Math.abs(b) < 1e-9 * a * a) {
    // Quadratic resistance negligible over this step - linear limit (also
    // avoids 0/0 and floating-point cancellation in the closed form).
    // Only taken for a > 0: at a ≤ 0 this ratio would carry the wrong
    // sign, and the quadratic branch below is the honest answer there.
    mStar = b / a;
  } else if (a >= 0) {
    // Rationalized root, which is the stable form when a > 0: the other
    // one differences two nearly equal numbers as g|b| → 0.
    mStar = Math.sign(b) * (2 * Math.abs(b)) / (disc + a);
  } else {
    // a < 0 only where the wall friction's tangent has a negative linear
    // part (the transition region) AND the step is long enough for
    // G0·|C_lin| to exceed 1. Here it is the rationalized form that
    // cancels, so take the direct one. Both give a positive |ṁ*|, since
    // disc ≥ |a| = −a.
    mStar = Math.sign(b) * (disc - a) / (2 * gC);
  }

  // Conductance for the δP coupling, linearized at the END-of-step flow -
  // consistent with the predictor instead of the stale start-of-step flow.
  // The tangent's slope there is C_lin + 2·C_quad·|ṁ*|, and the closed
  // form above makes a + 2·g·|ṁ*| exactly the discriminant, so this is
  // positive whatever a's sign.
  return { mStar, D: G0 / disc, C };
}

/** Liquid with less than this share of its node's energy has none to be told by. */
const TRACE_ENERGY = 1e-9;

/** The worst node of measureClosureError: pressures in Pa, then what its flows misplaced. */
export interface ClosureErrorDetail {
  predicted: number; mismatch: number; response: number;
  c: number;           // compliance (kg/s per Pa, of the node's own fluid)
  mass: number;        // kg it holds
  massError: number;   // kg it should have gained and did not
  energyError: number; // J likewise
}

/** What a node's flows should have brought it over a step and did not: kg of
 *  water, kg of gas, J. */
export interface Misplaced { water: number; gas: number; energy: number }

/**
 * Semi-Implicit Pressure-Flow Solver
 */
export class PressureSolver {
  public config: PressureSolverConfig;

  /** Network re-solves because a line's resistance was priced at the wrong flow. */
  public tangentResolves = 0;

  private lastStatus: PressureSolverStatus = {
    ran: false,
    iterations: 0,
    converged: false,
    stagnated: false,
    maxImbalance: 0,
    K_max: undefined,
  };

  constructor(config?: Partial<PressureSolverConfig>) {
    this.config = { ...DEFAULT_PRESSURE_SOLVER_CONFIG, ...config };
  }

  /** Get the status of the last pressure solve */
  getLastStatus(): PressureSolverStatus {
    return { ...this.lastStatus, K_max: this.config.K_max };
  }

  // Predicted max relative pressure swing of the most recent predictor
  // solve (guard-scaled; see the recording site in solveImplicit).
  private lastPredictedSwing = 0;
  getLastPredictedSwing(): number {
    return this.lastPredictedSwing;
  }
  // Per-node predicted δP (Pa) of the most recent predictor solve (probes).
  readonly lastPredictedDP = new Map<string, number>();
  // Per-node compliance c_i (kg/s per Pa) the most recent predictor solve
  // actually used, i.e. AFTER the secant pass (probes).
  readonly lastComplianceUsed = new Map<string, number>();
  // Nodes whose compliance the secant pass replaced on the most recent
  // predictor solve, keyed by node id with the branch that fired (probes).
  readonly lastSecantNodes = new Map<string, string>();
  /** Total number of network re-solves the secant-compliance pass caused. */
  public secantResolveSteps = 0;
  /** Network re-solves caused by re-picking the donor of reversed flows. */
  public donorRepickResolves = 0;
  // The most recent predictor solve's system, kept for measureClosureError:
  // node order, compliances c_i (kg/s per Pa), heat slopes β_i (Pa/J), the assembled matrix M (a
  // copy - the solve consumes its own), the solved δP, and what every node
  // would gain (kg/s, W) by the flows' answer to given pressure changes.
  private lastClosure: {
    ids: string[]; c: Float64Array; beta: Float64Array; M: Float64Array; dP: Float64Array;
    gains: (dp: Float64Array) => { mass: Float64Array; water: Float64Array; energy: Float64Array };
  } | null = null;

  /**
   * Cached fill-reducing ordering and symbolic factorization for the pressure
   * matrix, with the topology it was computed for.
   *
   * This is where the sparse solver's economy lives: the ordering and the
   * factor's pattern depend only on which nodes are connected to which, never
   * on conductances or compliances, so one analysis serves every step until
   * the network itself is rebuilt. Checked structurally rather than by a hash
   * - a hash collision here would silently factor against the wrong pattern,
   * and comparing the arrays is O(nodes + connections), far below the solve it
   * guards.
   */
  private spdCache: {
    edgeFrom: number[];
    edgeTo: number[];
    symbolic: SpdSymbolic;
    /** Factor buffers, sized by the pattern and reused across every step.
     *  Allocated lazily because only the implicit path needs them. */
    luWorkspace: LuFactor | null;
  } | null = null;

  /** The reusable LU workspace for this topology, allocated on first use. */
  private luWorkspaceFor(symbolic: SpdSymbolic): LuFactor {
    const cache = this.spdCache;
    if (cache && cache.symbolic === symbolic) {
      if (!cache.luWorkspace) cache.luWorkspace = createLuWorkspace(symbolic);
      return cache.luWorkspace;
    }
    // A symbolic that is not the cached one (a caller holding an older
    // analysis) gets its own buffers rather than quietly sharing.
    return createLuWorkspace(symbolic);
  }

  /** Analysis for this topology, reusing the cached one when it still fits. */
  private spdSymbolicFor(
    edgeFrom: number[],
    edgeTo: number[],
    n: number
  ): SpdSymbolic {
    const cached = this.spdCache;
    // Validity depends ONLY on (n, edge index pairs). The analysis maps matrix
    // indices to an elimination order, and the matrix is indexed the same way,
    // so which physical node an index denotes is immaterial - an earlier
    // version also compared the node id strings, which guarded nothing and
    // cost 16 string comparisons per solve (0.86 us at n=16, a third of the
    // sparse path's whole cost).
    let same = cached !== null &&
      cached.symbolic.n === n &&
      cached.edgeFrom.length === edgeFrom.length;
    if (same && cached) {
      for (let e = 0; e < edgeFrom.length; e++) {
        if (cached.edgeFrom[e] !== edgeFrom[e] || cached.edgeTo[e] !== edgeTo[e]) {
          same = false;
          break;
        }
      }
    }
    if (same && cached) return cached.symbolic;

    const symbolic = analyzeSpdPattern(n, edgeFrom, edgeTo);
    this.spdCache = {
      edgeFrom: edgeFrom.slice(),
      edgeTo: edgeTo.slice(),
      symbolic,
      luWorkspace: null,
    };
    return symbolic;
  }

  /** Each node as the last solve has it on average over the step, which is
   *  where it priced what leaves (flushed-node.ts). */
  readonly averageStates = new Map<string, FlowNode>();

  /**
   * Closure-consistency error of the most recent predictor solve, measured
   * against the realized end-of-step pressures: the inventory this step's
   * flows were wrong by because the solve balanced them against pressures
   * the EOS did not produce.
   *
   * With r_i = ΔP_realized,i − δP_predicted,i, the solve's mass closure
   * c·δP = Σ±ṁ¹ is violated by c∘r. Not all of that is a flow error: a
   * pressure error the network cannot act on - uniform across a loop, or
   * on a node whose open connections carry almost no conductance (a
   * feedwater tube behind a long thin pipe, an OTSG partition whose
   * pressure its own closure owns) - would have moved nothing. The flows
   * that WOULD have changed are the network's linear response, one solve
   * of the same system: M·δq = c∘r, δṁ_j = D_j·(δq_from − δq_to). What
   * those flows would have brought each node, in kg against the mass it
   * holds and in J against its energy, has the form of the two flow-node
   * terms in the RK45 error norm; the larger is the node's error. RMS over
   * the solved nodes, like that norm; the worst node is reported.
   *
   * (Not c_i·(r_i − δq_i)·dt. The rows weigh each flow by what its enthalpy
   * does to the pressure, so that is in kilograms of the node's OWN fluid. A
   * kilogram of steam reaching a cold hotwell counted as 19,000 of them, and
   * cold water reaching a small steamy node as a fortieth of itself: a step
   * that misplaced 7% of such a node's mass was rated 0.05%.)
   *
   * Full of salt or metal a node is stiffer than that can see: FLiBe given 1%
   * less heat than the solve reckoned with, as a reactor trips, misplaced next
   * to nothing and lost 2 bar, which was all it had. It tore open, and the next
   * solve drove four times the loop's flow into the gap. So `strain` is how far
   * such a node fell short of its predicted pressure, as a share of what it had.
   * (Water has the same hole. It is left alone: its loops run far above their
   * vapour line, and every water plant would move. Its boiling curve is what
   * tells it, whatever it is called.)
   *
   * Cost: one dense elimination of the stored matrix per accepted attempt.
   */
  measureClosureError(
    fromState: SimulationState,
    toState: SimulationState,
    dt: number
  ): {
    rms: number; maxRel: number; maxNode: string;
    strain: { node: string; share: number };
    detail?: ClosureErrorDetail;
    /** The same for every node, for whatever else reads what the nodes hold. */
    misplaced: Map<string, Misplaced>;
  } | null {
    const lc = this.lastClosure;
    if (!lc) return null;
    const n = lc.ids.length;
    const r = new Float64Array(n);
    const rhs = new Float64Array(n);
    const mass = new Float64Array(n), energy = new Float64Array(n);
    const strain = { node: '', share: 0 };
    for (let i = 0; i < n; i++) {
      const from = fromState.flowNodes.get(lc.ids[i]);
      const to = toState.flowNodes.get(lc.ids[i]);
      if (!from || !to) continue;
      r[i] = (to.fluid.pressure - from.fluid.pressure) - lc.dP[i];
      rhs[i] = lc.c[i] * r[i];
      const short = -r[i] / from.fluid.pressure;
      if (short > strain.share && from.fluid.phase === 'liquid' && !coolantOf(from).boilingCurve) {
        strain.node = lc.ids[i];
        strain.share = short;
      }
      mass[i] = from.fluid.mass + (from.fluid.ncg ? ncgTotalMass(from.fluid.ncg) : 0);
      energy[i] = Math.abs(from.fluid.internalEnergy);
    }
    const dq = solveLinearSystem(lc.M.slice(), rhs, n);
    const gains = lc.gains(dq);
    const misplaced = new Map<string, Misplaced>();
    let sumSq = 0, count = 0, maxRel = 0, maxNode = '', maxI = -1;
    for (let i = 0; i < n; i++) {
      if (!(mass[i] > 0)) continue;
      misplaced.set(lc.ids[i], {
        water: gains.water[i] * dt, gas: (gains.mass[i] - gains.water[i]) * dt, energy: gains.energy[i] * dt,
      });
      const rel = dt * Math.max(Math.abs(gains.mass[i]) / mass[i],
        energy[i] > 0 ? Math.abs(gains.energy[i]) / energy[i] : 0);
      sumSq += rel * rel;
      count++;
      if (rel > maxRel) { maxRel = rel; maxNode = lc.ids[i]; maxI = i; }
    }
    const detail = maxI >= 0
      ? { predicted: lc.dP[maxI], mismatch: r[maxI], response: dq[maxI], c: lc.c[maxI], mass: mass[maxI],
          massError: gains.mass[maxI] * dt, energyError: gains.energy[maxI] * dt }
      : undefined;
    return { rms: count > 0 ? Math.sqrt(sumSq / count) : 0, maxRel, maxNode, strain, detail, misplaced };
  }

  /**
   * Correct connection flow rates toward mass balance, weighted by node stiffness.
   *
   * Modifies conn.massFlowRate in place. Does NOT modify node pressures.
   *
   * @param state - Simulation state (flow rates modified in place)
   * @param dt - Timestep in seconds
   * @param lastEnergyRates - Per-flow-node TOTAL dEnergy rates (W) from the
   *   last accepted step, used by the energy-coupled closure to estimate each
   *   node's non-flow heat source (wall heat, direct heating, turbine work).
   *   Without it a heated node looks like it is losing the enthalpy its
   *   through-flow exports - a spurious steady-state depressurization signal
   *   that biases the solved loop flow.
   */
  solve(
    state: SimulationState,
    dt: number,
    lastEnergyRates?: Map<string, NodeRateRecord>,
    // Corrector mode (outerResolve): the state IS the predictor's end state
    // (transport applied, pressures re-derived), and the solve is one Picard
    // sweep of the fully-coupled backward-Euler step around it. startFlows
    // supplies the step-START flows as the momentum initial condition for
    // stamped connections; the connections themselves still carry the
    // PREDICTOR's flows, which the closure needs as the banked reference -
    // the probe's pressures already contain their transport, so the
    // compliance equation must price only the CHANGE in flows, and δP then
    // reads P_end − P_probe. Unstamped connections are skipped outright:
    // their stage-explicit transport is banked in the state and their flows
    // are settled fact, so their banked and fixed contributions cancel.
    corrector?: { startFlows: Map<string, number> }
  ): void {
    if (state.flowNodes.size === 0 || !(dt > 0)) return;

    // Index the non-boundary nodes. Boundary nodes are fixed-state reservoirs:
    // their virtual pressure correction is 0 by definition, but their connections
    // still appear in neighbors' equations (they anchor the system).
    const index = new Map<string, number>();
    const nodeList: FlowNode[] = [];
    for (const [id, node] of state.flowNodes) {
      if (node.isBoundary) continue;
      index.set(id, nodeList.length);
      nodeList.push(node);
    }
    const n = nodeList.length;
    if (n === 0) return;
    // Behind the nodes, the regions of each vessel that has two: they get
    // compliances and heat slopes like any node, and the vessel's own row is
    // put together from theirs (LayeredRow)
    const layered = new Map<number, LayeredRow>();
    for (let i = 0; i < n; i++) {
      const both = nodeList[i].layers?.both;
      if (!both) continue;
      layered.set(i, { lower: nodeList.push(both.lower) - 1, upper: nodeList.push(both.upper) - 1, ratio: 1, source: 0 });
    }
    const all = nodeList.length;

    // Node compliances c_i = rho*V/(K*dt): net inflow (kg/s) per Pa of pressure
    // rise over this timestep. Total mass includes NCG - for gas-filled nodes the
    // whole inventory responds to pressure, not just the steam fraction.
    const c = new Float64Array(all);
    // Gas-cushion response per node (see gasCushion): its dome-edge blend and
    // the pressure rise per mole of gas arriving, for the species weights
    // the implicit closure gives gas-carrying flows.
    const cushionBlend = new Float64Array(all);
    const cushionPerMole = new Float64Array(all);
    const cushionBetaT = new Float64Array(all);
    const cushionHBeta = new Float64Array(all);
    for (let i = 0; i < all; i++) {
      if (layered.has(i)) continue;
      const node = nodeList[i];
      const ncgMass = node.fluid.ncg ? ncgTotalMass(node.fluid.ncg) : 0;
      const totalMass = node.fluid.mass + ncgMass;
      const rho = totalMass / node.volume;
      const K = this.getEffectiveBulkModulus(node, rho);
      // K is only HALF the same-fluid response for a node with a gas cushion
      // over it: the cushion's share is added just below, and the two add as
      // stiffnesses (Dalton). So K on its own is not required to be positive
      // - what must be positive is the combined compliance, which is checked
      // after the cushion goes in. A node whose vapour space is mostly
      // non-condensable can have a NEGATIVE steam response (water arriving at
      // the node's bulk enthalpy is cold relative to its saturated water, so
      // it condenses steam and drops P_sat) while the cushion it displaces
      // more than makes up for it. See docs/otsg-dryout-tangent-failure.md.
      if (!isFinite(K) || !isFinite(rho) || rho <= 0) {
        throw new Error(
          `[PressureSolver] Invalid compliance inputs for '${node.id}': ` +
          `K=${K} Pa, rho=${rho} kg/m³ (m=${totalMass} kg, V=${node.volume} m³, ` +
          `phase=${node.fluid.phase}, P=${node.fluid.pressure} Pa)`
        );
      }
      c[i] = (rho * node.volume) / (K * dt);
      // A condensed-phase node with a gas cushion over it: water arriving
      // squeezes the cushion, and the cushion's partial pressure rises on
      // top of whatever the water's own response is (Dalton - the pressures
      // add, so the stiffnesses add). Zero with no gas, so a pure steam-water
      // node keeps the buffered response above exactly.
      const cushion = this.gasCushion(node);
      if (cushion) {
        c[i] = 1 / (1 / c[i] + cushion.perKgWater * dt);
        cushionBlend[i] = cushion.blend;
        cushionPerMole[i] = cushion.perMoleGas;
        cushionBetaT[i] = cushion.betaT;
        cushionHBeta[i] = cushion.hBeta;
      }
      // NOW the physical requirement: a kilogram of the node's own fluid,
      // arriving at the node's own enthalpy, must raise its pressure. That is
      // 1/(c*dt) = steamPerKg + cushionPerKg, so c must be finite and
      // positive. A node with no gas cushion reaches here with c = K-only, so
      // for it this is still the statement that K itself must be positive.
      if (!isFinite(c[i]) || c[i] <= 0) {
        throw new Error(
          `[PressureSolver] Node '${node.id}' answers mass with a pressure DROP: ` +
          `compliance ${c[i]} kg/Pa from K=${K} Pa` +
          (cushion ? ` and gas cushion ${cushion.perKgWater} Pa/kg` : ' with no gas cushion') +
          ` (same-fluid dP/dm=${1 / (c[i] * dt)} Pa/kg, m=${totalMass} kg, ` +
          `V=${node.volume} m³, phase=${node.fluid.phase}, P=${node.fluid.pressure} Pa, ` +
          `quality=${node.fluid.quality}) - adding a fluid its own pressure ` +
          `must raise it. The steam and cushion shares are allowed to have ` +
          `opposite signs; their SUM is not.`
        );
      }
      // Moving-boundary boiler tubes publish their own dP/dm - the pressure
      // there is the partition's volume-packing solution, and a tube being
      // stuffed full stiffens LONG before the uniform mush read would (the
      // generic linearization admitted 150 kg of feed into a tube whose
      // honest pressure was answering with +40 bar). Take the stiffer of
      // the two: the partition can also be SOFTER than the mush read in
      // vapor-rich states, and softening the solve is never what a
      // compliance correction is for.
      const otsgDPdm = node.otsg?.lastEval?.dPdm;
      if (otsgDPdm && otsgDPdm > 0) {
        const cPart = 1 / (otsgDPdm * dt);
        if (cPart < c[i]) c[i] = cPart;
      }
    }

    if (layered.size > 0 && !this.config.implicitMomentum) {
      throw new Error('[PressureSolver] A vessel of two regions needs the implicit momentum solve');
    }

    if (this.config.implicitMomentum) {
      this.solveImplicit(state, dt, index, nodeList, c, n, lastEnergyRates, corrector,
        cushionBlend, cushionPerMole, cushionBetaT, cushionHBeta, layered);
      return;
    }

    // Build the linear system M * dP = b where
    //   M = diag(c) + weighted graph Laplacian of connection conductances
    //   b = current net mass inflow per node (kg/s)
    const M = new Float64Array(n * n);
    const b = new Float64Array(n);
    for (let i = 0; i < n; i++) M[i * n + i] = c[i];

    const entries: ConnEntry[] = [];
    // Off-diagonal pattern for the sparse factorization, collected over EVERY
    // connection rather than only the conducting ones. A shut valve drops its
    // conductance to zero, and keeping its entry in the pattern as a
    // structural zero costs one multiply by nothing while keeping the pattern
    // - and so the cached analysis - stable across every valve movement. Only
    // a rebuild of the network changes it.
    const edgeFrom: number[] = [];
    const edgeTo: number[] = [];
    for (const conn of state.flowConnections) {
      const fromNode = state.flowNodes.get(conn.fromNodeId);
      const toNode = state.flowNodes.get(conn.toNodeId);
      if (!fromNode || !toNode) continue;

      const iFrom = index.get(conn.fromNodeId) ?? -1;
      const iTo = index.get(conn.toNodeId) ?? -1;
      if (iFrom < 0 && iTo < 0) continue;
      // A connection to a boundary writes only a diagonal, so it is not an
      // edge of the matrix graph
      if (iFrom >= 0 && iTo >= 0) { edgeFrom.push(iFrom); edgeTo.push(iTo); }

      // Current imbalance contributions
      if (iFrom >= 0) b[iFrom] -= conn.massFlowRate;
      if (iTo >= 0) b[iTo] += conn.massFlowRate;

      const D = this.flowConductance(state, conn, fromNode, toNode, dt);
      if (!isFinite(D)) {
        throw new Error(`[PressureSolver] Non-finite conductance for connection '${conn.id}'`);
      }
      if (D <= 0) continue; // closed valve / held check valve - no flow response

      if (iFrom >= 0) {
        M[iFrom * n + iFrom] += D;
        if (iTo >= 0) M[iFrom * n + iTo] -= D;
      }
      if (iTo >= 0) {
        M[iTo * n + iTo] += D;
        if (iFrom >= 0) M[iTo * n + iFrom] -= D;
      }
      entries.push({ conn, D, iFrom, iTo });
    }

    // Direct solve. The matrix is SPD - every connection above added D to both
    // diagonals and -D to both off-diagonals, so it is a graph Laplacian plus
    // the strictly positive compliance diagonal - which means no pivoting is
    // needed and the elimination order is free to be chosen for sparsity
    // instead. See sparse-spd.ts; the analysis is cached against the network
    // topology, so a step pays only the numeric factorization.
    //
    // If it fails, the state itself is broken - fail loudly.
    const dP = solveSpdFactor(
      factorizeSpdFromDense(this.spdSymbolicFor(edgeFrom, edgeTo, n), M, 'PressureSolver'),
      b
    );

    // Apply flow corrections: dm_j = D_j * (dP_from - dP_to)
    for (const { conn, D, iFrom, iTo } of entries) {
      const pFrom = iFrom >= 0 ? dP[iFrom] : 0;
      const pTo = iTo >= 0 ? dP[iTo] : 0;
      conn.massFlowRate += D * (pFrom - pTo);
    }

    // Residual imbalance is c_i * dP_i by construction - this is the (intended)
    // remaining net inflow that produces the real pressure change dP_i over dt.
    let maxResidual = 0;
    for (let i = 0; i < n; i++) {
      maxResidual = Math.max(maxResidual, Math.abs(c[i] * dP[i]));
    }

    this.lastStatus = {
      ran: true,
      iterations: 1,
      converged: true,
      stagnated: false,
      maxImbalance: maxResidual,
      K_max: this.config.K_max,
    };
  }

  /**
   * Fully implicit (backward-Euler) pressure-flow solve, RELAP-style.
   *
   * Replaces explicit momentum integration entirely: connection flows are set
   * to their end-of-step values ṁ¹, solved simultaneously with the virtual
   * node pressure corrections δP.
   *
   * Momentum per connection (friction/pump-curve linearized at ṁ⁰; note
   * dṁ/dt = (A/L)·ΔP since ṁ = ρAv and dv/dt = ΔP/(ρL) - density cancels):
   *
   *   ṁ¹ = ṁ⁰ + dt·(A/L)·[ ΔP⁰_net + (δP_from − δP_to) − R'·(ṁ¹ − ṁ⁰) ]
   *
   * which with D = (dt·A/L) / (1 + dt·A·R'/L) rearranges to
   *
   *   ṁ¹ = ṁ* + D·(δP_from − δP_to),   ṁ* = ṁ⁰ + D·ΔP⁰_net
   *
   * where ΔP⁰_net = ΔP_driving(ṁ⁰) + ΔP_friction(ṁ⁰) is the full explicit
   * driving pressure from the SAME model the explicit momentum operator uses
   * (connection-hydraulics.ts). Substituting into the node mass/compliance
   * closure Σ±ṁ¹ = c_i·δP_i gives the same SPD compliance+Laplacian system as
   * the correction-only path, just with ṁ* on the right-hand side instead of
   * ṁ⁰.
   *
   * With energyCompliance (default), the closure is
   * Σ±φ_ij·ṁ¹_j + c_i·β_i·q_i·dt = c_i·δP_i, where φ_ij =
   * 1 + (h_j − h_i)·β_i·c_i·dt on the DONOR node's row (1 on the receiver's),
   * β_i = ∂P/∂U|_{m,V}, and q_i is the measured unmodeled energy source rate
   * (see solveNetwork below and the file header).
   *
   * Backward Euler damps every acoustic mode unconditionally (|amplification|
   * < 1 at all dt) yet D → dt·A/L as dt → 0, recovering explicit physics
   * (water hammer) when the user caps the timestep.
   *
   * Choked flow is a post-solve cap: capped connections become fixed-flow
   * sources (conductance dropped from the Laplacian) and the system is
   * re-solved once so neighbors see the capped flow (one RELAP-style outer
   * iteration). The cap itself follows the upstream node's pressure through
   * the step: a small node behind a choked opening empties many times over in
   * one, and drained at its start-of-step pressure throughout it over- and
   * undershot on alternate steps.
   */
  /**
   * Nearly-implicit advection (docs/implicit-energy-advection-design.md).
   * Called once per step attempt, AFTER solve() has set the end-of-step
   * connection flows. Applies the full step's advective transport for the
   * eligible connection set by a donor-cell backward-Euler solve, and stamps
   * every connection's `implicitAdvection` so the explicit advection
   * operator, the throughput guard, and the material-Courant ceiling all
   * read one consistent partition for this attempt.
   *
   * Eligibility: both endpoints single-phase, non-OTSG (bulk draws). For a
   * bulk draw the explicit operator's water/gas/enthalpy split sums EXACTLY
   * to total-mixture transport at the donor's bulk enthalpy
   * hB = (U + P·V)/M_total: the water leg carries m_w·h_w = U_w + P_steam·V,
   * the gas leg carries n·Cp·T = U_g + n·R·T = U_g + P_gas·V, and the
   * partial pressures sum. So transporting (mass, species, energy) as bulk
   * concentrations is the same physics, made implicit.
   *
   * The solve: with end-of-step masses M' known exactly from the flows
   * (M'_i = M_i + dt·Σ signed W), every transported concentration obeys
   *
   *   (M'_i + dt·ΣW_out,i)·x'_i − dt·Σ_in W·x'_donor = Q_i(0) [+ boundary]
   *
   * one matrix A (diagonally dominant, non-positive off-diagonals - an
   * M-matrix, unconditionally stable), factored once and back-solved per
   * quantity: each gas species as kg-per-kg-total, and the energy as
   * hB' = (U' + P(0)·V)/M' (same matrix; RHS U_i + P_i·V_i, then
   * U' = M'·hB' − P·V). Water mass is the closure remainder
   * m_w' = M' − Σ m_species': A·1 reproduces the mass update identically,
   * so concentrations sum to one and the books close to machine precision.
   *
   * P is frozen at step start (the pressure-work part of h is first-order
   * in dt and P is re-derived from (m,U,V) immediately after by the fluid
   * state constraint). Failure of any invariant throws - the solver treats
   * it like a failed pressure solve and rejects the step.
   *
   * Returns per-node advective rates {dMass (water, kg/s), dEnergy (W)} so
   * the caller can fold them into the accepted-step rate history that the
   * energy-coupled closure's measured-q term reads - q's convention is
   * "total observed dU/dt minus modeled transport at current flows", and
   * the transport this pass applies must stay inside "total observed".
   */
  /**
   * Classify and stamp the implicit-advection partition from the step-START
   * state. Run BEFORE the RK stages: the stamps tell the explicit advection
   * operator, the throughput guard, and the Courant ceiling which
   * connections this attempt's once-per-step transport solve owns. The
   * transport itself is applied AFTER the stages (physics-then-advection
   * splitting: applying it first fed each step's whole transport to the
   * stages as an initial jolt, and the jolted feedback showed up as
   * rk45-error and pressure-sanity rejections on the very nodes the scheme
   * liberates).
   */
  stampImplicitAdvection(
    state: SimulationState
  ): Map<string, { dMass: number; dEnergy: number; dNcg?: GasComposition }> {
    const eligibleNode = (node: FlowNode): boolean =>
      !node.otsg && !node.layers && !node.shellGasProfile && !node.streamProfile && node.fluid.phase !== 'two-phase';
    for (const conn of state.flowConnections) {
      const fromNode = state.flowNodes.get(conn.fromNodeId);
      const toNode = state.flowNodes.get(conn.toNodeId);
      // (Filters keep part of what goes through them, which this solve has no term for)
      conn.implicitAdvection = !!fromNode && !!toNode && !conn.exhaust?.filter &&
        crossing(fromNode, toNode) === 'none' &&
        (fromNode.isBoundary || eligibleNode(fromNode)) &&
        (toNode.isBoundary || eligibleNode(toNode)) &&
        !(fromNode.isBoundary && toNode.isBoundary);
    }

    // Frozen transport tendency T0: the per-node advective rates the solved
    // flows imply at the step-START donor states, in the transport matrix's
    // own bulk-donor convention (whole-node concentrations, hB = (U+PV)/M).
    // The integrator adds c_i·dt·T0 to each intermediate stage STATE - never
    // to the stage rates - so every other operator evaluates against
    // realistically-drifting states while the books still flow exclusively
    // through the operator rates and the exact post-stage transport solve.
    // At a steady state T0 cancels the stages' non-advective drift, removing
    // the O(dt) time-average bias that the plant's controllers amplified
    // into a different operating point (stage-2 finding 3 in the design doc).
    const tendency = new Map<string, { dMass: number; dEnergy: number; dNcg?: GasComposition }>();
    const book = (node: FlowNode, sign: number, wWater: number, wEnergy: number,
                  gas: GasComposition | undefined, gasPerTotal: number): void => {
      if (node.isBoundary) return;
      let e = tendency.get(node.id);
      if (!e) {
        e = { dMass: 0, dEnergy: 0 };
        tendency.set(node.id, e);
      }
      e.dMass += sign * wWater;
      e.dEnergy += sign * wEnergy;
      if (gas) {
        for (const species of ALL_GAS_SPECIES) {
          const moles = gas[species] ?? 0;
          if (moles === 0) continue;
          if (!e.dNcg) e.dNcg = emptyGasComposition();
          e.dNcg[species] += sign * moles * gasPerTotal;
        }
      }
    };
    for (const conn of state.flowConnections) {
      if (!conn.implicitAdvection || conn.massFlowRate === 0) continue;
      const donorIsFrom = conn.massFlowRate >= 0;
      const absW = Math.abs(conn.massFlowRate);
      const donor = state.flowNodes.get(donorIsFrom ? conn.fromNodeId : conn.toNodeId)!;
      const rcvr = state.flowNodes.get(donorIsFrom ? conn.toNodeId : conn.fromNodeId)!;
      const gas = donor.fluid.ncg;
      const M = donor.fluid.mass + (gas ? ncgTotalMass(gas) : 0);
      if (!(M > 0)) continue; // an empty donor transports nothing at first order
      if (donor.fluid.mass > 0 && absW > 0) requireSameCoolant(donor, rcvr, `Flow through '${conn.id}'`);
      const hB = (donor.fluid.internalEnergy + donor.fluid.pressure * donor.volume) / M;
      const wWater = absW * donor.fluid.mass / M;
      const gasPerTotal = absW / M; // mol/s transported per mol held, scaled below by moles
      book(donor, -1, wWater, absW * hB, gas, gasPerTotal);
      book(rcvr, +1, wWater, absW * hB, gas, gasPerTotal);
    }
    return tendency;
  }

  applyImplicitAdvection(
    state: SimulationState,
    dt: number
  ): Map<string, { dMass: number; dEnergy: number }> {
    // The partition was stamped from the step-start state; read it, never
    // re-derive (a phase flip during the stages must not split one step's
    // booking between the two schemes).
    const eligible: FlowConnection[] = [];
    for (const conn of state.flowConnections) {
      if (conn.implicitAdvection && conn.massFlowRate !== 0) eligible.push(conn);
    }
    const advRates = new Map<string, { dMass: number; dEnergy: number }>();
    if (eligible.length === 0) return advRates;

    // Index the interior nodes touched by eligible connections.
    const index = new Map<string, number>();
    const nodes: FlowNode[] = [];
    for (const conn of eligible) {
      for (const id of [conn.fromNodeId, conn.toNodeId]) {
        if (index.has(id)) continue;
        const node = state.flowNodes.get(id)!;
        if (node.isBoundary) continue;
        index.set(id, nodes.length);
        nodes.push(node);
      }
    }
    const n = nodes.length;
    if (n === 0) return advRates;

    // Start-of-step totals and the exact end-of-step mass update.
    const M0 = new Float64Array(n);      // total inventory (water + gas), kg
    const PV = new Float64Array(n);      // frozen pressure-volume term, J
    const M1 = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const node = nodes[i];
      const gasMass = node.fluid.ncg ? ncgTotalMass(node.fluid.ncg) : 0;
      M0[i] = node.fluid.mass + gasMass;
      PV[i] = node.fluid.pressure * node.volume;
      M1[i] = M0[i];
    }
    for (const conn of eligible) {
      const W = conn.massFlowRate;
      const iFrom = index.get(conn.fromNodeId) ?? -1;
      const iTo = index.get(conn.toNodeId) ?? -1;
      if (iFrom >= 0) M1[iFrom] -= W * dt;
      if (iTo >= 0) M1[iTo] += W * dt;
    }
    for (let i = 0; i < n; i++) {
      if (!(M1[i] > 0) || !isFinite(M1[i])) {
        throw new Error(
          `[ImplicitAdvection] Node '${nodes[i].id}' inventory would go to ` +
          `${M1[i]?.toFixed(3)} kg over dt=${(dt * 1e3).toFixed(1)}ms ` +
          `(started at ${M0[i].toFixed(3)} kg). The solved flows drain it dry ` +
          `within one step - the step must shrink.`
        );
      }
    }

    // Assemble A: diag M1_i + dt·ΣW_out,i; off-diagonal −dt·W for inflows.
    // Boundary donors contribute fixed-concentration RHS terms instead.
    const A = new Float64Array(n * n);
    for (let i = 0; i < n; i++) A[i * n + i] = M1[i];
    interface BoundaryIn { i: number; W: number; donor: FlowNode }
    const boundaryIn: BoundaryIn[] = [];
    const boundaryOutRelease: Array<{ donorIdx: number; W: number; path: string }> = [];
    for (const conn of eligible) {
      const W = conn.massFlowRate;
      const donorIsFrom = W >= 0;
      const absW = Math.abs(W);
      const donorId = donorIsFrom ? conn.fromNodeId : conn.toNodeId;
      const rcvrId = donorIsFrom ? conn.toNodeId : conn.fromNodeId;
      const iDonor = index.get(donorId) ?? -1;
      const iRcvr = index.get(rcvrId) ?? -1;
      const donorNode = state.flowNodes.get(donorId)!;
      conn.currentFlowPhase = donorNode.fluid.phase === 'liquid' ? 'liquid' : 'vapor';
      if (iDonor >= 0) {
        A[iDonor * n + iDonor] += absW * dt;           // donor loses at its own x'
        if (iRcvr >= 0) A[iRcvr * n + iDonor] -= absW * dt; // receiver gains at donor x'
        else boundaryOutRelease.push({ donorIdx: iDonor, W: absW, path: conn.id });
      } else if (iRcvr >= 0) {
        boundaryIn.push({ i: iRcvr, W: absW, donor: donorNode });
      }
    }

    // Factor once (plain Gaussian elimination with partial pivoting via the
    // shared helper), solve per quantity. Build all RHS columns first.
    const speciesList = ALL_GAS_SPECIES;
    const rhs: Float64Array[] = []; // one column per species + one for energy
    for (let s = 0; s < speciesList.length; s++) {
      const b = new Float64Array(n);
      const mw = GAS_PROPERTIES[speciesList[s]].molecularWeight;
      for (let i = 0; i < n; i++) {
        b[i] = (nodes[i].fluid.ncg?.[speciesList[s]] ?? 0) * mw; // kg of species
      }
      for (const bin of boundaryIn) {
        const dGas = bin.donor.fluid.ncg;
        const dTotal = bin.donor.fluid.mass + (dGas ? ncgTotalMass(dGas) : 0);
        if (dTotal > 0 && dGas) {
          b[bin.i] += dt * bin.W * ((dGas[speciesList[s]] ?? 0) * mw) / dTotal;
        }
      }
      rhs.push(b);
    }
    {
      const b = new Float64Array(n);
      for (let i = 0; i < n; i++) b[i] = nodes[i].fluid.internalEnergy + PV[i];
      for (const bin of boundaryIn) {
        const dGas = bin.donor.fluid.ncg;
        const dTotal = bin.donor.fluid.mass + (dGas ? ncgTotalMass(dGas) : 0);
        if (dTotal > 0) {
          const hB = (bin.donor.fluid.internalEnergy +
            bin.donor.fluid.pressure * bin.donor.volume) / dTotal;
          b[bin.i] += dt * bin.W * hB;
        }
      }
      rhs.push(b);
    }
    const solutions = solveLinearSystemMulti(A, rhs, n);

    // Write back: species from their solved concentrations, water as the
    // exact remainder, energy from hB'. Then report the applied rates.
    for (let i = 0; i < n; i++) {
      const node = nodes[i];
      const waterBefore = node.fluid.mass;
      const energyBefore = node.fluid.internalEnergy;
      let gasMass1 = 0;
      const hadNcg = !!node.fluid.ncg;
      let anyGas = false;
      const ncg1 = emptyGasComposition();
      for (let s = 0; s < speciesList.length; s++) {
        const kg = solutions[s][i] * M1[i];   // solutions are concentrations, kg/kg
        if (!isFinite(kg) || kg < -1e-9) {
          throw new Error(
            `[ImplicitAdvection] Species ${speciesList[s]} on '${node.id}' ` +
            `solved to ${kg} kg - transport matrix produced a non-physical ` +
            `composition.`
          );
        }
        const kgClean = kg > 0 ? kg : 0; // -1e-9..0 is roundoff of a zero
        gasMass1 += kgClean;
        if (kgClean > 0) anyGas = true;
        ncg1[speciesList[s]] = kgClean / GAS_PROPERTIES[speciesList[s]].molecularWeight;
      }
      const water1 = M1[i] - gasMass1;
      if (!isFinite(water1) || water1 < -1e-9) {
        throw new Error(
          `[ImplicitAdvection] Water on '${node.id}' solved to ${water1} kg ` +
          `(M'=${M1[i].toFixed(3)}, gas=${gasMass1.toFixed(3)}).`
        );
      }
      const hB1 = solutions[speciesList.length][i];
      const U1 = M1[i] * hB1 - PV[i];
      if (!isFinite(U1)) {
        throw new Error(`[ImplicitAdvection] Energy on '${node.id}' solved non-finite.`);
      }
      node.fluid.mass = water1 > 0 ? water1 : 0;
      node.fluid.internalEnergy = U1;
      if (anyGas || hadNcg) node.fluid.ncg = ncg1;
      advRates.set(node.id, {
        dMass: (node.fluid.mass - waterBefore) / dt,
        dEnergy: (U1 - energyBefore) / dt,
      });
    }

    // Gas leaving through a boundary connection exits the modeled system:
    // book it as environmental release at the donor's SOLVED composition,
    // matching the explicit operator's convention.
    for (const out of boundaryOutRelease) {
      if (!state.environmentalRelease) state.environmentalRelease = emptyGasComposition();
      let gasShare = 0; // kg of gas per kg of the flow, summed over species
      let gasMoles = 0, xe = 0, fp = 0; // mol out over the step, for the release log
      for (let s = 0; s < speciesList.length; s++) {
        const xs = solutions[s][out.donorIdx]; // concentration, kg species / kg total
        if (xs <= 0) continue;
        gasShare += xs;
        const mw = GAS_PROPERTIES[speciesList[s]].molecularWeight;
        const moles = (out.W * dt * xs) / mw;
        state.environmentalRelease[speciesList[s]] += moles;
        gasMoles += moles;
        if (speciesList[s] === 'Xe') xe = moles;
        if (isFissionProductClass(speciesList[s])) fp += moles;
      }

      // ...and the water and enthalpy that went with it, same convention as
      // the explicit operator: water-only mass, whole-flow enthalpy. Priced
      // at the donor's SOLVED bulk enthalpy hB', which is precisely the rate
      // its own diagonal drained it at, so the node's loss and this book are
      // the same number. This scheme transports bulk enthalpy with no zone
      // separation, so the steam/liquid split is the donor's bulk quality -
      // there is no separated draw here to price either phase on its own.
      // (Still the step-start quality: the writeback above moves m, U and the
      // gas, and the constraint pass re-derives phase afterwards.)
      if (!state.atmosphereRelease) {
        state.atmosphereRelease = { totalMass: 0, totalEnergy: 0, steamMass: 0, liquidMass: 0 };
      }
      const totalOut = out.W * dt;
      const waterOut = totalOut * (1 - gasShare);
      const steamOut = waterOut * zoneSteamFraction(nodes[out.donorIdx], 'mixture');
      state.atmosphereRelease.totalMass += waterOut;
      state.atmosphereRelease.steamMass += steamOut;
      state.atmosphereRelease.liquidMass += waterOut - steamOut;
      state.atmosphereRelease.totalEnergy += totalOut * solutions[speciesList.length][out.donorIdx];
      if (state.releaseLog) {
        bookRelease(state.releaseLog.open, out.path, [
          xe, fp, totalOut * gasShare, steamOut, waterOut - steamOut,
          (gasMoles + steamOut / coolantOf(nodes[out.donorIdx]).molarMass) * nodes[out.donorIdx].fluid.temperature,
        ]);
      }
    }

    return advRates;
  }

  private solveImplicit(
    state: SimulationState,
    dt: number,
    index: Map<string, number>,
    nodeList: FlowNode[],
    c: Float64Array,
    n: number,
    lastEnergyRates: Map<string, NodeRateRecord> | undefined,
    corrector: { startFlows: Map<string, number> } | undefined,
    cushionBlend: Float64Array,
    cushionPerMole: Float64Array,
    cushionBetaT: Float64Array,
    cushionHBeta: Float64Array,
    layered: Map<number, LayeredRow>,
  ): void {
    interface ImplicitEntry {
      conn: FlowConnection;
      h: ConnectionHydraulics;
      D: number;       // conductance (kg/s per Pa)
      m0: number;      // start-of-step flow (kg/s)
      mStar: number;   // BE-predicted flow before pressure correction (kg/s)
      G0: number;      // dt*A/L - the flow one Pa produces over this step
      hDonor: number;  // specific enthalpy the flow transports (J/kg)
      donorIsFrom: boolean; // donor side of the connection (by current flow direction)
      iFrom: number;
      iTo: number;
      choke: ChokeLimit;
      capped: boolean;
      cappedFlow: number;
      // Choked: the node it draws from (-1 for a boundary) and what the capped
      // flow gains per Pa of that node's pressure change over the step.
      choked: boolean;
      capNode: number;
      capSlope: number;
      // No flow this step and no conductance: a check valve seated, or a line
      // with water standing part-way up it (`hung`, below).
      // Decided on the disc's DRIVING pressure (cracking preload included)
      // confirmed by a reversed solved flow - never on the predictor's
      // extrapolation alone. See the seating pass after the solve.
      seated: boolean;
      // Water stands part-way up the line (computeConnectionHydraulics: hanging),
      // and the solve has not pushed it out of either end. What the pressures do
      // then moves the water in the line, which goes nowhere. Passed on into the
      // node at the other end, a suppression pool followed the drywell's least
      // fall in pressure up 13 m of vent pipe, boiled off there, and by cooling
      // the drywell drew up more.
      hung: boolean;
      gas: FlowGas;    // what share of the flow is gas (species weights)
      pricedAt: number; // flow the draw (hDonor, gas) was priced at (kg/s)
      // The same draw at a little more flow, where it can change with the flow.
      steeper?: { at: number; more: number; hDonor: number; gas: FlowGas };
      dPnf: number;    // driving pressure outside the resistance law (Pa)
      mPredicted: number; // mStar as first predicted, before any re-pricing (kg/s)
      forward: boolean;   // which way's resistance mStar and D are priced on
        // Set when this line shares its pump with other discharge lines.
      header: PumpHeader | null;
      headCoupling: number; // kg/s lost here per kg/s the shared head answers with
      jet: JetThroat | null; // the jet pump whose throat this line runs into
    }

    // A JET PUMP. What its drive and suction lines meet in its throat depends on
    // the flows of them all (jet-pump.ts), so their momentum rows are solved
    // together: with F the pressure each is short of for its flow,
    //   w = at - J^-1 (F(at) - dp),   J = 1/G0 + dF/dw
    // a full matrix D = J^-1 of conductances where one line has a number. `at`
    // is the flows it is taken at, moved to the solved ones by repickResistance
    // like any other line's tangent. Held at the start-of-step flow instead, the
    // jet would drag along this step what it blew in the last.
    interface JetThroat {
      pump: JetPumpState;
      body: number;                // kg/m3, what it holds
      lines: Array<{ entry: ImplicitEntry | null; conn: FlowConnection; stream: JetStream; sign: 1 | -1; rho: number }>;
      free: ImplicitEntry[];       // of them, those the network may still move
      D: number[][];               // kg/s per Pa, of the free ones
    }

    // A PUMP WITH SEVERAL DISCHARGE LINES. The head falls with the flow
    // through the impeller, Q = Σṁ_j over its lines, so the lines are coupled:
    // each one's momentum row carries −k·Q², not −k·ṁ_i². Electrically it is a
    // star - one shared (pump) resistance in series with each line's own -
    // and it is eliminated the same way, leaving only the node pressures as
    // unknowns:
    //   ṁ_i = ṁ*_i + D_i·(δp_i − g_i·δQ),   g_i = 2·k_i·Q*
    //   δQ  = Σ_j D_j·δp_j / (1 + Σ_j D_j·g_j)
    // with δp_i the pressure correction across line i. Pricing each line on
    // its own flow instead would hand N lines N pumps' worth of delivery, and
    // holding the others at their start-of-step flow would be an explicit
    // coupling between stiff lines. A pump with ONE line never comes here: its
    // quadratic folds into that line's own resistance below.
    interface PumpHeader {
      paths: string[];
      lines: ImplicitEntry[];
      idleFlow: number;    // its lines outside this solve (shut, or already banked)
    }

    // The gas a flow carries: its NCG mass fraction, split exactly as the
    // advection will move it (zoneWaterShare for the explicit operator,
    // whole-node concentrations for the implicit transport partition), and
    // moles per kg of that gas.
    const NO_GAS: FlowGas = { y: 0, molPerKg: 0, cv: 0 };
    const flowGas = (conn: FlowConnection, h: ConnectionHydraulics): FlowGas => {
      return gasDrawn(h.upstreamNode, h.drawComp, conn.implicitAdvection);
    };
    const gasDrawn = (up: FlowNode, comp: DrawComposition, whole = false): FlowGas => {
      const ncg = up.fluid.ncg;
      const gasMass = ncg ? ncgTotalMass(ncg) : 0;
      if (!(gasMass > 0)) return NO_GAS;
      const y = whole ? gasMass / (gasMass + up.fluid.mass) : drawGasMassFraction(up, comp);
      return { y, molPerKg: ncgTotalMoles(ncg!) / gasMass, cv: ncgMixtureCv(ncg!, up.fluid.temperature),
        hWater: drawnWaterEnthalpy(up, comp) };
    };

    // Energy-coupled compliance: beta_i = dP/dU at constant (m, V) and the
    // node's bulk specific enthalpy. A flow LEAVING a node changes its
    // pressure by (dP/dm + (h_donor - h_node)·beta)·ṁ·dt - the mass
    // compliance c_i handles the same-fluid part, beta_i the enthalpy
    // anomaly the drawn phase carries on top of it (boil-off cooling when
    // vapor leaves a near-dry remnant is the canonical case).
    //
    // Flows ARRIVING at a node: how much of the energy they deposit beyond
    // the receiver's bulk enthalpy the closure sees IN the step is set by
    // what the node's pressure is made of.
    //
    // A GAS's pressure answers arriving energy linearly - helium is ideal to
    // the joule - so for the gas's share of the node the excess is billed in
    // the step, on the receiving row's own β. Leaving it to the lagged source
    // term instead (below) is a flaw in a stagnant loop between large
    // temperature contrasts: when a flow reverses every step the one-step
    // lag lands out of phase, and a tripped helium primary between a 740 C
    // core and a 440 C steam-generator shell flip-flopped ±50 kg/s, period 2,
    // at any dt >= ~50 ms (2026-11-14) - "natural circulation" carrying core
    // heat into a bottled SG that, physically, would have stratified and
    // stopped.
    //
    // WATER's pressure does not: fluid at a foreign enthalpy can carry the
    // node across the dome within the step, and the tangent then
    // over-extrapolates wildly - subcooled feedwater entering a 14 kg
    // steam-filled check-valve body reads, on the vapour tangent, as a
    // -510 bar collapse, and the solve pours 100 kg into it in one step. The
    // homogeneous node really would condense instantly, but that is the
    // lumped node's artifact (condensation on a real stratified interface is
    // rate-limited), it makes the step size collapse, and neither Newton on
    // the true EOS at the predicted end state (end-state partials flip sign
    // pass to pass across the dome edge - no convergence in 16 passes) nor
    // an end-state check that lags only the nodes the tables contradict
    // (the verdict depends on dt, so the node's model flips with the step
    // size) recovered it (both tried 2026-11-14). For the water's share the
    // arrival is billed at the RECEIVER's bulk enthalpy ("equilibrated
    // arrival") and the excess reaches the closure one step late, through
    // the measured source q.
    //
    // The split is the node's heat capacity, the same one β is built on:
    // θ_i = C_gas / C_total (a two-phase node's latent buffer counts as
    // water). θ = 1 for a helium space, 0 for pure water or steam - exactly
    // the equilibrated-arrival closure - and continuous in between, so a
    // steam-air space slides from one to the other as it dries or floods.
    //
    // None of that is in the way of an arrival that is itself made of
    // saturated water and steam, going into a node that is: mixed into it at
    // its own temperature it changes how much there is of each, and cannot
    // take the node out of the dome. So for a two-phase node the part of the
    // excess that lies between its own h_f and h_g is billed in the step too,
    // and only what is colder than the one or hotter than the other lags.
    // It matters where a node is flushed quickly by a stream of another steam
    // content: a steam separator (half a second's worth of flow, 8% steam in
    // and 13% held) swung +-0.2 bar from step to step on the lag alone.
    //
    // Nor is it in the way of steam arriving in a node of dry steam: hotter
    // or cooler, as long as the water in it is no colder than saturated steam
    // at the node's own steam pressure, the mixture stays dry and its
    // pressure answers the energy as a gas's does. That arrival is billed in
    // full, and a colder one down to saturated steam, with the rest lagging as
    // before (the check-valve body above is that case). This has to go
    // together with the heat the flow picks up on its way through
    // (sourceSlope): a core passes on as wall heat about what it receives
    // short of its outlet enthalpy, so with only one of the two in the step
    // the closure sees a large imbalance that is not there. After a tube
    // rupture, with a third of the Xe-100 core's heat capacity in steam,
    // billing either alone made the steps no longer or shorter, and the wall
    // heat alone swung the loop by 25 kg/s every step.
    //
    // Nor, last, is it in the way of anything arriving in a node full of
    // LIQUID. β there is thermal expansion against the bulk stiffness, a line
    // that holds for as long as the node stays full, so the arrival is billed
    // in full. Left to lag, steam entering a full pipe was billed as more of
    // the pipe's own water: the pressure rose twice as far as the solve said,
    // the flow was turned back, and the pipe rang between 5 and 34 bar at
    // 50 ms steps where fine ones hold 22. As the node comes to the dome this
    // gives way to the two-phase rule in the proportion β itself does
    // (liquidShare): switched on the phase instead, a pipe sitting at the
    // boiling line changed rule 21 times in its first 0.12 s.
    // With implicitArrivalEnergy off, θ = 0 everywhere.
    //
    // Either way q is computed against this SAME transport model, so the
    // closure reproduces the true dU/dt exactly whenever flows are
    // unchanged - zero steady-state bias for every node type by construction.
    const useEnergy = this.config.energyCompliance !== false;
    const arrivalInStep = useEnergy && this.config.implicitArrivalEnergy !== false;
    const all = nodeList.length;
    const beta = new Float64Array(all);
    const hNode = new Float64Array(all);
    // θ_i: share of an arrival's enthalpy excess billed in the step
    const theta = new Float64Array(all);
    // Share of the node's β that is a full liquid's, which bills arrivals in
    // full
    const asLiquid = new Float64Array(all);
    // What water can arrive at and be billed in the step: h_f to h_g of a
    // two-phase node, its own bulk enthalpy alone for any other (asLiquid and
    // hDryAbove are what lets those be billed for more).
    const hSatLiquid = new Float64Array(all), hSatVapor = new Float64Array(all);
    // A node of dry steam: the enthalpy of saturated steam at its own steam
    // pressure, NaN for any other
    const hDryAbove = new Float64Array(all).fill(NaN);
    if (useEnergy) {
      for (let i = 0; i < all; i++) {
        if (layered.has(i)) continue;
        const node = nodeList[i];
        const slope = this.energyComplianceSlope(node);
        beta[i] = slope.beta;
        if (arrivalInStep) theta[i] = slope.gasShare;
        if (arrivalInStep && !node.otsg) asLiquid[i] = slope.liquidShare;
        hNode[i] = this.referenceEnthalpy(node);
        // (A once-through boiler's tube is not one saturated node: it has
        // sections, and a pressure response of its own)
        if (arrivalInStep && beta[i] > 0 && node.fluid.phase === 'two-phase' && !node.otsg) {
          const coolant = coolantOf(node), T = node.fluid.temperature, Psat = coolant.saturationPressure(T);
          hSatLiquid[i] = coolant.saturatedLiquidEnergy(T) + Psat / coolant.saturatedLiquidDensity(T);
          hSatVapor[i] = coolant.saturatedVaporEnergy(T) + Psat / coolant.saturatedVaporDensity(T);
        } else {
          hSatLiquid[i] = hSatVapor[i] = hNode[i];
        }
        if (arrivalInStep && beta[i] > 0 && node.fluid.phase === 'vapor' && node.fluid.mass > 0
          && !(node.fluid.iceFraction ?? 0) && !node.otsg) {
          hDryAbove[i] = drySteamLimit(node);
        }
        if (!isFinite(beta[i]) || !isFinite(hNode[i]) || !(theta[i] >= 0 && theta[i] <= 1)) {
          throw new Error(
            `[PressureSolver] Invalid energy compliance for '${node.id}': ` +
            `dP/dU=${beta[i]} Pa/J, h=${hNode[i]} J/kg, gas heat-capacity share=${theta[i]} (m=${node.fluid.mass} kg, ` +
            `T=${node.fluid.temperature} K, P=${node.fluid.pressure} Pa, ` +
            `phase=${node.fluid.phase}, quality=${node.fluid.quality})`
          );
        }
      }
    }

    // Enthalpy an arrival at node i is billed at in the step: the donor's for
    // the gas share theta of the node; for the rest, as much of the donor's as
    // water and steam at saturation can bring. Gas brought into a mixture of
    // water and steam is billed at its own: what it warms or cools boils or
    // condenses a little of the water. (Billed at the node's, which for a puddle
    // in 24 m3 of air is 5 MJ/kg of water, a change of 1 kg/s in the air through
    // a fan casing put its pressure out by kPa.)
    // Through an opening between unlike liquids something else arrives than
    // what left (crossing.ts): none of the salt that runs out into a room, and
    // all of the water that runs into salt, as gas.
    const unlike = new Set<FlowConnection>();
    for (const conn of state.flowConnections) {
      const a = state.flowNodes.get(conn.fromNodeId), b = state.flowNodes.get(conn.toNodeId);
      if (a && b && crossing(a, b) !== 'none') unlike.add(conn);
    }
    const arrives = (f: { hDonor: number; donorIsFrom: boolean; gas: FlowGas; conn?: FlowConnection; line?: FlowConnection }): Arrival<FlowGas> => {
      const conn = f.conn ?? f.line;
      if (!conn || !unlike.has(conn)) return { share: 1, h: f.hDonor, gas: f.gas };
      const from = state.flowNodes.get(conn.fromNodeId)!, to = state.flowNodes.get(conn.toNodeId)!;
      return f.donorIsFrom ? arrival(from, to, f.hDonor, f.gas, `Flow through '${conn.id}'`)
        : arrival(to, from, f.hDonor, f.gas, `Flow through '${conn.id}'`);
    };

    const hArrive = (i: number, hDonor: number, g: FlowGas): number => {
      const dry = hDryAbove[i];
      if (dry === dry) {
        const hWater = g.hWater ?? hDonor;
        return hWater >= dry ? hDonor : hDonor + (1 - g.y) * (1 - theta[i]) * (dry - hWater);
      }
      if (g.y > 0 && hSatVapor[i] > hSatLiquid[i]) {
        const hWater = g.hWater ?? hDonor, saturated = Math.max(hSatLiquid[i], Math.min(hSatVapor[i], hWater));
        return hDonor + (1 - g.y) * (1 - theta[i]) * (1 - asLiquid[i]) * (saturated - hWater);
      }
      const saturated = Math.max(hSatLiquid[i], Math.min(hSatVapor[i], hDonor));
      const billed = saturated + asLiquid[i] * (hDonor - saturated);
      const water = hNode[i] + (1 - g.y) * (billed - hNode[i]);
      return theta[i] * hDonor + (1 - theta[i]) * water;
    };

    // HEAT THAT FOLLOWS THE FLOW. q (below) carries every node's heat source
    // from the last step at that step's flows, which is right for a source the
    // flow does not move. Some are nearly proportional to it: a once-through
    // boiler takes 0.7 MJ out of every kilogram of helium that passes. With
    // that left to q, a solve that raises the flow expects no more cooling
    // than before, overshoots the pressure, and corrects the other way next
    // step - after a tube rupture the Xe-100's shell flow alternated between
    // 34 and 137 kg/s, period 2, on every step above ~40 ms, and the step
    // size sat where that used up the tolerance.
    //
    // So each kilogram is billed for the heat it brings with it: the slope of
    // the source with this connection's flow (J per kg of from->to flow), in
    // the row of the node whose source it is. q is measured against the same
    // transport model, so with the flows unchanged nothing is counted twice.
    //
    // Three sources move with the flow like this: the boiler's duty, the heat
    // a wall film gives any stream passing it (the core above all), and the
    // work a turbine stage takes out of each kilogram.
    const sourceSlope = new Map<string, [number, number]>();
    if (useEnergy && !corrector && this.config.flowSourceSlopes !== false) {
      const add = (nodeId: string, conn: FlowConnection, slope: number): void => {
        const s = sourceSlope.get(conn.id) ?? [0, 0];
        s[conn.fromNodeId === nodeId ? 0 : 1] += slope;
        sourceSlope.set(conn.id, s);
      };
      otsgDutyFlowSlopes(state, add);
      convectionFlowSlopes(state, add);
      for (const machine of expandTurbines(state)) {
        for (const [nodeId, conn, work] of machine.workSlopes) add(nodeId, conn, -work);
      }
    }
    const NO_SLOPE: [number, number] = [0, 0];
    const slopeOf = (conn?: FlowConnection): [number, number] => (conn && sourceSlope.get(conn.id)) ?? NO_SLOPE;

    // Fixed flow contributions from connections that don't participate in
    // the solve (closed valves / held check valves, whose flows decay to
    // zero) - folded into the RHS with the same donor-enthalpy weighting as
    // live connections.
    const fixedFlows: Array<{
      flow: number; hDonor: number; donorIsFrom: boolean; iFrom: number; iTo: number; gas: FlowGas;
      /** Of a leg of an exchange: its line and what it draws. */
      line?: FlowConnection; draw?: DrawComposition;
      conn?: FlowConnection; donor?: FlowNode;
    }> = [];
    // Corrector mode: each participating connection's PREDICTOR flow, whose
    // transport the probe state already banked. Subtracted from the closure
    // RHS with the same φ weighting its replacement enters with, so the
    // solve prices only the flow CHANGE (see the corrector param on solve).
    const banked: typeof fixedFlows = [];
    const entries: ImplicitEntry[] = [];

    // Two-way flow through breaks (exchange-flow.ts): each counter-current
    // leg is a fixed flow, so the closure sees the mass and enthalpy it moves
    // and the measured heat source q - which subtracts this same transport -
    // does not mistake a liquid-for-gas swap for heating or cooling. The
    // stages integrate the legs explicitly; in corrector mode that transport
    // is already in the probe state, like every non-implicit connection's.
    if (!corrector) {
      for (const leg of exchangeLegs(state)) {
        const c = leg.conn;
        const iFrom = index.get(c.fromNodeId) ?? -1;
        const iTo = index.get(c.toNodeId) ?? -1;
        if (iFrom < 0 && iTo < 0) continue;
        const donor = state.flowNodes.get(leg.fromIsDonor ? c.fromNodeId : c.toNodeId)!;
        const comp = leg.draw;
        const hDonor = useEnergy ? this.blendedDonorEnthalpy(donor, comp) : 0;
        const ncg = donor.fluid.ncg;
        const gasMass = ncg ? ncgTotalMass(ncg) : 0;
        const gas: FlowGas = gasMass > 0
          ? { y: drawGasMassFraction(donor, comp), molPerKg: ncgTotalMoles(ncg!) / gasMass, cv: ncgMixtureCv(ncg!, donor.fluid.temperature),
            hWater: drawnWaterEnthalpy(donor, comp) }
          : NO_GAS;
        fixedFlows.push({
          flow: leg.fromIsDonor ? leg.massFlow : -leg.massFlow,
          hDonor, donorIsFrom: leg.fromIsDonor, iFrom, iTo, gas, donor, line: c, draw: comp,
        });
      }
    }

    const headers: PumpHeader[] = [];
    for (const [, pump] of state.components.pumps) {
      if (!pump.branchFlowPaths?.length) continue;
      headers.push({ paths: pumpDischargePaths(pump), lines: [], idleFlow: 0 });
    }

    for (const conn of state.flowConnections) {
      const fromNode = state.flowNodes.get(conn.fromNodeId);
      const toNode = state.flowNodes.get(conn.toNodeId);
      if (!fromNode || !toNode) continue;

      const iFrom = index.get(conn.fromNodeId) ?? -1;
      const iTo = index.get(conn.toNodeId) ?? -1;

      // Corrector mode: connections outside the implicit-advection partition
      // had their transport integrated explicitly through the stages at the
      // predictor's flows - settled fact, already in the probe's pressures.
      // Their banked and fixed-flow RHS contributions would cancel exactly,
      // so they are skipped outright (flows untouched, no row entries).
      if (corrector && !conn.implicitAdvection) continue;

      const h = computeConnectionHydraulics(state, conn, fromNode, toNode);

      // Closed valve or closed governor: no conductance, and the flow decays
      // to zero (implicit form of the explicit operator's dṁ/dt = -ṁ/τ).
      // Check valves are NOT in this list: they are solved below as an
      // asymmetric resistance (reverse branch blocked, cracking pressure as
      // a forward preload), so the disc position is an outcome of the
      // end-of-step balance instead of a start-of-step switch - the switch
      // limit-cycled against stiff liquid nodes (see connection-hydraulics).
      const closed = h.valveClosed || h.governorClosed;
      if (closed) {
        const w1 = conn.massFlowRate;
        // Corrector mode: decay from the step's TRUE initial flow, exactly
        // as the predictor did (bit-identical when the valve state held).
        const mPrev = corrector?.startFlows.get(conn.id) ?? w1;
        const mNew = mPrev / (1 + dt / CLOSED_FLOW_DECAY_TAU);
        conn.massFlowRate = mNew;
        conn.isChoked = false;
        conn.machNumber = 0;
        // Stamp the verdict here too - ChokedFlowDisplayOperator adopts
        // conn.debug when present, so leaving the previous step's record in
        // place would keep a shut valve flagged choked from before it closed.
        conn.debug = {
          flowPhase: h.flowPhase,
          rho_flow: h.rho_flow,
          dP_driving: h.dP_driving,
          dP_friction: h.dP_friction,
          dP_net: h.dP_driving + h.dP_friction,
          dMassFlowRate: (mNew - mPrev) / dt,
          isChoked: false,
          machNumber: 0,
        };
        if (iFrom >= 0 || iTo >= 0) {
          const hDonor = useEnergy ? this.blendedDonorEnthalpy(h.upstreamNode, h.drawComp) : 0;
          const donorIsFrom = h.upstreamNode === fromNode;
          const gas = flowGas(conn, h);
          fixedFlows.push({ flow: mNew, hDonor, donorIsFrom, iFrom, iTo, gas, conn, donor: h.upstreamNode });
          if (corrector) banked.push({ flow: w1, hDonor, donorIsFrom, iFrom, iTo, gas, line: conn });
        }
        continue;
      }

      const m0 = corrector?.startFlows.get(conn.id) ?? conn.massFlowRate;
      // Momentum in mass-flow form: dṁ/dt = (A/L)·ΔP (ṁ = ρAv, the density
      // cancels), so the flow produced by 1 Pa over dt is G0 = dt·A/L.
      const G0 = (dt * h.A) / h.L;

      // Backward-Euler predictor with the FULL resistance law (pipe friction
      // plus the pump curve's quadratic falloff). Linearizing friction at ṁ⁰
      // is catastrophically wrong when |ṁ| grows in one step (friction ≈ 0 at
      // low flow lets the prediction overshoot the friction equilibrium by
      // multiples, then slam back - divergence in small nodes). The resistance
      // is published as a two-term tangent C_lin·ṁ + C_quad·ṁ|ṁ| (see
      // FrictionTangent in pipe-friction.ts: wall friction is linear in ṁ at
      // low Reynolds number and quadratic at high, and ONE quadratic
      // coefficient cannot be both - it would have to be infinite at rest,
      // which predicts zero flow out of rest and freezes the line). Backward
      // Euler over the two-term law is still a quadratic with a closed form,
      // still monotone in dt, and still bounded by the friction-equilibrium
      // flow as dt → ∞:
      //
      //   ṁ* = ṁ⁰ + G0·(ΔP_nf − C_lin·ṁ* − C_quad·ṁ*|ṁ*|)
      //   ⇒ sign(ṁ*) = sign(b),  b = ṁ⁰ + G0·ΔP_nf
      //   ⇒ |ṁ*| = (√(a² + 4·g·|b|) − a) / (2·g),  a = 1 + G0·C_lin,
      //                                            g = G0·C_quad
      //
      // which collapses to the old (√(1 + 4g|b|) − 1)/(2g) at C_lin = 0, i.e.
      // for a pure form loss or a fully-rough pipe.
      //
      // ΔP_nf collects the driving terms that are not part of the resistance
      // law (node pressures, gravity, pump shutoff head); the coefficients are
      // branch-dependent: forward flow sees pipe friction + pump-curve
      // quadratic, reverse flow sees pipe friction plus the reverse-flow
      // resistance of running pumps.
      // A check valve's cracking pressure is the spring preload the forward
      // flow must overcome: an offset against the driving pressure, like a
      // pump's shutoff head with the opposite sign. Below it (and for any
      // reverse driving pressure) b < 0 selects the reverse branch, whose
      // resistance carries the check valve's block, so the predicted flow
      // is ~zero without ever switching the connection out of the solve.
      const dP_nf = h.dP_pressure + h.dP_gravity + h.pumpShutoff - h.crackingPressure;
      const b = m0 + G0 * dP_nf;
      // A check valve is NOT seated on the predictor's sign here. That test
      // (b = m0 + G0*(dP_nf - cracking) < 0) is an explicit extrapolation of
      // the start-of-step pressures over the whole step, and on a short, fat
      // line between two stiff liquid nodes (feed pump -> discharge check ->
      // heater, G0 ~ 1e-3 kg/s/Pa) a 0.4 bar adverse difference at step start
      // "reverses" 70 kg/s that the implicit solve would have carried forward
      // - the valve seated, the node behind it overpressurized, and the step
      // was rejected 1400 times a minute at 11 ms. The disc position is an
      // outcome of the solved end-of-step balance: see the seating pass after
      // the solve. The preload stays in dP_nf so the predictor is consistent
      // with the physics when the valve IS open.
      const header = headers.find(p => p.paths.includes(conn.id)) ?? null;
      // A line on a shared pump gets its predictor from solveHeaders, which
      // needs all of them; what is computed here is its flow at shutoff head.
      const { mStar, D, C } = backwardEulerFlow(h, G0, b, header ? 0 : h.pumpQuad, header ? 0 : h.pumpLin);
      if (!isFinite(D) || D < 0 || !isFinite(mStar)) {
        throw new Error(
          `[PressureSolver] Invalid implicit momentum for connection '${conn.id}': ` +
          `D=${D} kg/s/Pa, mStar=${mStar} kg/s (m0=${m0}, rho_flow=${h.rho_flow}, ` +
          `C=${C}, dP_nf=${dP_nf})`
        );
      }

      // Donor-cell enthalpy for the energy-coupled closure: the flowing
      // phase's specific enthalpy at the hydraulics upstream node (same
      // donor convention the advection operator applies to the solved flow).
      const hDonor = useEnergy ? this.blendedDonorEnthalpy(h.upstreamNode, h.drawComp) : 0;
      if (!isFinite(hDonor)) {
        throw new Error(
          `[PressureSolver] Non-finite donor enthalpy for connection '${conn.id}': ` +
          `donor='${h.upstreamNode.id}', flowPhase=${h.flowPhase}, ` +
          `m=${h.upstreamNode.fluid.mass} kg, P=${h.upstreamNode.fluid.pressure} Pa`
        );
      }

      const choke = computeChokeLimit(conn, h);
      const gas = flowGas(conn, h);
      const entry: ImplicitEntry = {
        conn, h, D, m0, mStar, hDonor, G0,
        donorIsFrom: h.upstreamNode === fromNode,
        iFrom, iTo, choke, capped: false, cappedFlow: 0, choked: false, capNode: -1, capSlope: 0, seated: h.hanging !== null, hung: h.hanging !== null, gas,
        pricedAt: conn.massFlowRate, dPnf: dP_nf, mPredicted: mStar, forward: b >= 0, header, headCoupling: 0,
        jet: null,
      };
      entries.push(entry);
      header?.lines.push(entry);
      if (corrector && (iFrom >= 0 || iTo >= 0)) {
        banked.push({
          line: conn, flow: conn.massFlowRate, hDonor,
          donorIsFrom: h.upstreamNode === fromNode, iFrom, iTo, gas,
        });
      }
    }

    for (const p of headers) {
      const solved = new Set(p.lines.map(e => e.conn.id));
      for (const conn of state.flowConnections) {
        if (p.paths.includes(conn.id) && !solved.has(conn.id)) p.idleFlow += conn.massFlowRate;
      }
    }

    const throats: JetThroat[] = [];
    for (const [, node] of state.flowNodes) {
      if (!node.jetPump) continue;
      const lines = jetPumpLines(state, node).map(l => ({
        ...l, entry: entries.find(e => e.conn === l.conn) ?? null, rho: jetLineDensity(state, l.conn),
      }));
      const throat: JetThroat = { pump: node.jetPump, body: nodeBulkDensity(node), lines, free: [], D: [] };
      throats.push(throat);
      for (const l of lines) {
        if (!l.entry) continue;
        if (l.entry.header) {
          throw new Error(`[PressureSolver] '${l.conn.id}' runs into a jet pump straight from a pump with several ` +
            `discharge lines; the two cannot be solved together. Put a pipe between them.`);
        }
        l.entry.jet = throat;
      }
    }
    /** What a line into a jet pump meets in the throat at flow `w`, with the other lines at `others`
     *  (Pa against its flow), and how that changes with the flow of each of `by`. */
    const throatDrop = (
      e: ImplicitEntry, w: number, others: (o: ImplicitEntry) => number, by: ImplicitEntry[] = [e],
    ): { dP: number; slopes: number[] } => {
      const t = e.jet!, own = t.lines.find(l => l.entry === e)!;
      const at = jetPumpDrop(t.pump, jetPumpFlows(t.body, t.lines.map(l => ({
        stream: l.stream, rho: l.rho, flow: l.sign * (l.entry === e ? w : l.entry ? others(l.entry) : l.conn.massFlowRate),
      }))));
      return {
        dP: own.sign * at[own.stream],
        slopes: by.map(o => {
          const l = t.lines.find(x => x.entry === o)!;
          return own.sign * l.sign * at.slope[own.stream][l.stream];
        }),
      };
    };
    /** Resistance of a line by itself at `w`: pipe and pump. */
    const lineDrop = (e: ImplicitEntry, w: number): { dP: number; slope: number } => {
      const ahead = w > 0 || (w === 0 && e.forward);
      const quad = ahead ? e.h.frictionQuadForward + e.h.pumpQuad : e.h.frictionQuadReverse;
      const lin = (ahead ? e.h.frictionLinForward : e.h.frictionLinReverse) + e.h.pumpLin;
      return { dP: (lin + quad * Math.abs(w)) * w, slope: lin + 2 * quad * Math.abs(w) };
    };
    /** How far the free lines of a throat are from balance at flows `w`, and the
     *  flows that would balance them by the tangent there (`rise`: what the
     *  network adds across each line). */
    const throatTangent = (t: JetThroat, w: (e: ImplicitEntry) => number, rise: (e: ImplicitEntry) => number): { short: number[]; D: number[][]; move: number[] } => {
      const short: number[] = [], J: number[][] = [];
      t.free.forEach((e, i) => {
        const at = w(e), line = lineDrop(e, at), throat = throatDrop(e, at, w, t.free);
        short.push(e.dPnf + rise(e) - (at - e.m0) / e.G0 - line.dP - throat.dP);
        J.push(throat.slopes.map((s, k) => s + (k === i ? 1 / e.G0 + line.slope : 0)));
      });
      const D = invertSmall(J, () => t.free.map(e => e.conn.id).join(', '));
      return { short, D, move: D.map(row => row.reduce((v, d, k) => v + d * short[k], 0)) };
    };
    /** Each free line's flow with no change of pressure at its ends, by the tangent at `taken`. */
    const taken = new Map<ImplicitEntry, number>();
    const solveThroats = (): void => {
      for (const t of throats) {
        t.free = t.lines.flatMap(l => l.entry && !l.entry.capped && !l.entry.seated ? [l.entry] : []);
        if (t.free.length === 0) continue;
        const at = (e: ImplicitEntry): number => e.capped || e.seated ? e.cappedFlow : taken.get(e)!;
        const { D, move } = throatTangent(t, at, () => 0);
        t.D = D;
        t.free.forEach((e, i) => { e.D = D[i][i]; e.mStar = at(e) + move[i]; });
      }
    };
    // To begin with it is taken where the pressures at the start of the step
    // would bring the flows
    for (const t of throats) {
      t.free = t.lines.flatMap(l => l.entry ? [l.entry] : []);
      for (const e of t.free) taken.set(e, e.conn.massFlowRate);
      for (let pass = 0; t.free.length > 0; pass++) {
        const { move } = throatTangent(t, e => taken.get(e)!, () => 0);
        const size = Math.max(...t.free.map(e => Math.abs(taken.get(e)!)));
        t.free.forEach((e, i) => taken.set(e, taken.get(e)! + move[i]));
        if (Math.max(...move.map(Math.abs)) <= 1e-6 * size) break;
        if (pass > 60) {
          throw new Error(`[PressureSolver] No flows found that balance the throat of the jet pump fed by ` +
            `${t.free.map(e => `${e.conn.id} (${taken.get(e)!.toPrecision(4)} kg/s)`).join(', ')}`);
        }
      }
      for (const e of t.free) { e.mPredicted = taken.get(e)!; e.forward = e.mPredicted >= 0; }
    }

    // The backward-Euler predictor of every shared pump's lines: the one Q for
    // which the lines' flows, each at the head left by k·Q², add up to Q. The
    // sum falls monotonically as Q rises, so the root is unique and lies
    // between zero and the delivery at shutoff head. Lines the later passes
    // fix (seated, choked) enter at that flow, so shutting one moves the
    // others up the curve in the re-solve.
    const solveHeaders = (): void => {
      for (const p of headers) {
        let fixed = p.idleFlow;
        const free: ImplicitEntry[] = [];
        for (const e of p.lines) {
          if (e.capped || e.seated) fixed += e.cappedFlow;
          else free.push(e);
        }
        const delivered = (Q: number): { sum: number; slope: number } => {
          const q = Math.max(0, Q); // reverse flow sees shutoff head (pump-curve.ts)
          let sum = fixed;
          let slope = 0;
          for (const e of free) {
            const k = e.h.pumpQuad, l = e.h.pumpLin;
            const r = backwardEulerFlow(e.h, e.G0, e.m0 + e.G0 * (e.dPnf - l * Q - k * q * q), 0, 0);
            e.mStar = r.mStar;
            e.D = r.D;
            sum += r.mStar;
            slope += r.D * (l + 2 * k * q);
          }
          return { sum, slope };
        };
        let Q = delivered(0).sum;
        if (Q !== 0) {
          let lo = Math.min(0, Q);
          let hi = Math.max(0, Q);
          for (let iter = 0; ; iter++) {
            const { sum, slope } = delivered(Q);
            const excess = sum - Q;
            if (excess > 0) lo = Q; else hi = Q;
            const small = 1e-12 * Math.max(hi, -lo);
            if (Math.abs(excess) <= small || hi - lo <= small) break;
            if (iter > 200) {
              throw new Error(
                `[PressureSolver] No common flow found for the discharge lines ` +
                `${p.paths.join(', ')}: Q in [${lo}, ${hi}] kg/s, imbalance ${excess} kg/s`);
            }
            const newton = Q + excess / (1 + slope);
            Q = newton > lo && newton < hi && iter < 50 ? newton : 0.5 * (lo + hi);
          }
        }
        const q = Math.max(0, Q);
        let damping = 1;
        for (const e of free) damping += e.D * (e.h.pumpLin + 2 * e.h.pumpQuad * q);
        for (const e of p.lines) {
          e.headCoupling = e.capped || e.seated ? 0 : e.D * (e.h.pumpLin + 2 * e.h.pumpQuad * q) / damping;
        }
      }
    };

    const arrivalWeight = (i: number, g: FlowGas): number =>
      i < 0 || !(g.y > 0) || !(cushionBlend[i] > 0) ? 1
        : 1 + g.y * cushionBlend[i] * (
          (g.molPerKg * (cushionPerMole[i] - cushionBetaT[i] * g.cv) + cushionHBeta[i]) * c[i] * dt - 1);
    const donorWeight = (i: number, hDonor: number, g: FlowGas): number =>
      i < 0 ? 1 : arrivalWeight(i, g) + (useEnergy ? (hDonor - hNode[i]) * beta[i] * c[i] * dt : 0);
    const rowWeight = (i: number, hFlow: number, g: FlowGas, isDonor: boolean): number =>
      i < 0 ? 1
        : isDonor ? donorWeight(i, hFlow, g)
        : arrivalWeight(i, g) + (useEnergy ? (hArrive(i, hFlow, g) - hNode[i]) * beta[i] * c[i] * dt : 0);

    // Two regions under one pressure (LayeredRow)
    const ownWeight = (i: number): number => {
      const f = nodeList[i].fluid, kg = f.ncg ? ncgTotalMass(f.ncg) : 0;
      return kg > 0 ? donorWeight(i, hNode[i], {
        y: kg / (kg + f.mass), molPerKg: ncgTotalMoles(f.ncg!) / kg, cv: ncgMixtureCv(f.ncg!, f.temperature),
      }) : 1;
    };
    interface Line {
      hDonor: number; donorIsFrom: boolean; gas: FlowGas; flow?: number; pricedAt?: number;
      conn?: FlowConnection; line?: FlowConnection; draw?: DrawComposition;
    }
    /** What a kilogram a second through one end of a line does to the row of
     *  a vessel of two regions; `late` is the part of an arrival's heat
     *  hArrive leaves to the next step. */
    const layeredWeight = (i: number, f: Line, atFrom: boolean): { weight: number; late: number } => {
      const { lower, upper, ratio } = layered.get(i)!, node = nodeList[i], conn = (f.conn ?? f.line)!;
      if (atFrom === f.donorIsFrom) {
        const { wVapor } = f.draw ?? drawAtEnd(node, conn, atFrom, Math.abs(f.pricedAt ?? f.flow!), undefined, false);
        return { weight: (1 - wVapor) * ownWeight(lower) + wVapor * ratio * ownWeight(upper), late: 0 };
      }
      const above = arrivesAbove(node, conn, atFrom), a = arrives(f);
      let weight = 0, late = 0;
      for (const [j, share] of [[lower, 1 - above], [upper, above * ratio]]) {
        if (!(share > 0)) continue;
        weight += a.share * share * rowWeight(j, a.h, a.gas, false);
        if (useEnergy) late += a.share * share * (a.h - hArrive(j, a.h, a.gas)) * beta[j] * c[j] * dt;
      }
      return { weight, late };
    };
    for (const [i, row] of layered) {
      const { lower, upper } = row, at = nodeList[i].layers!.at;
      for (const [j, r] of [[lower, at.lower], [upper, at.upper]] as const) {
        const answer = answerOf(r, at.P);
        if (!answer) continue;
        c[j] = (r.m + (r.gas ? ncgTotalMass(r.gas) : 0)) / (answer.K * dt);
        if (useEnergy) beta[j] = answer.beta;
      }
      const roomPerKg = (j: number): number => 1 / (nodeBulkDensity(nodeList[j]) * ownWeight(j));
      row.ratio = roomPerKg(upper) / roomPerKg(lower);
      c[i] = c[lower] + row.ratio * c[upper];
      // Heat goes to the water unless it is said to go elsewhere
      beta[i] = beta[lower] * c[lower] / c[i];
      hNode[i] = hSatLiquid[i] = hSatVapor[i] = hNode[lower];
      if (!(c[i] > 0) || !(row.ratio > 0) || !isFinite(c[i] * row.ratio)) {
        throw new Error(`[PressureSolver] '${nodeList[i].id}': its two regions answer mass with ${c[i]} kg/Pa (ratio ${row.ratio})`);
      }
      if (corrector) continue;
      const { legs } = levelLegs(state, nodeList[i]);
      // (c dP is kg/s; what leaves a region is less than nothing coming in)
      const does = (j: number, r: Region, s: Leg['s'], perSecond: number): number => c[j] * dt * raises(r, at.P, s, perSecond);
      for (const { up, s, perSecond } of legs) {
        const rise = up ? perSecond : -perSecond;
        row.source += row.ratio * does(upper, at.upper, s, rise) + does(lower, at.lower, s, -rise);
      }
    }

    // Unmodeled energy source rate per node (W): wall heat, direct heating,
    // turbine work, plus whatever arriving fluid deposits beyond the
    // receiver's bulk enthalpy. Without it, a node in thermal steady state
    // (heat in = net enthalpy exported by through-flow) reads as steadily
    // depressurizing and the solve biases flows to "compensate"; a degrading
    // core's fluid node is the extreme case (fuel reheats the vapor as fast
    // as outflow removes it). It is what the operators that do not move fluid
    // gave the node over the last accepted step, plus the difference between
    // what the current flows bring at their donors' enthalpy and what this
    // closure bills them at (hArrive and the slopes, see above) -
    // so the closure's dU matches reality exactly whenever flows are
    // unchanged. One step stale during transients; zero (behave like the
    // mass-only closure) when no history exists yet.
    //
    // Taken from the operators and not as (total dEnergy - transport): the
    // last step's transport was priced at last step's draws, and those move
    // with the step and with the void profile after it. The difference of two
    // ~3 GW enthalpy flows priced a thousandth apart read as 3-5 MW of heat in
    // a steam separator that has none.
    const q = new Float64Array(n);
    // Corrector mode: no q term - the step's unmodeled heat is already
    // integrated into the probe state the solve linearizes around, and
    // pricing it again would double-count it (the same disease as pricing
    // the banked transport twice).
    if (useEnergy && lastEnergyRates && !corrector) {
      const transport = new Float64Array(n);
      const moved = new Float64Array(n);
      const addTransport = (
        flow: number, hDonor: number, donorIsFrom: boolean, iFrom: number, iTo: number,
        [slopeFrom, slopeTo]: [number, number], line: Line,
      ): void => {
        // (A vessel of two regions: each region's own, see below)
        for (const [i, atFrom, into, slope] of [[iFrom, true, -flow, -slopeFrom], [iTo, false, flow, slopeTo]] as const) {
          const row = i >= 0 ? layered.get(i) : undefined;
          if (!row) continue;
          transport[i] += into * slope;
          row.source += into * layeredWeight(i, line, atFrom).late;
        }
        if (layered.has(iFrom)) iFrom = -1;
        if (layered.has(iTo)) iTo = -1;
        // Signed flow: positive = from->to. The donor side loses fluid at
        // the donor enthalpy; the receiving side gains at hArrive.
        const a = arrives(line);
        if (iFrom >= 0) moved[iFrom] -= donorIsFrom ? flow * hDonor : flow * a.share * a.h;
        if (iTo >= 0) moved[iTo] += donorIsFrom ? flow * a.share * a.h : flow * hDonor;
        if (iFrom >= 0) {
          transport[iFrom] -= flow * ((donorIsFrom ? hDonor : a.share * hArrive(iFrom, a.h, a.gas)) - slopeFrom);
        }
        if (iTo >= 0) {
          transport[iTo] += flow * ((donorIsFrom ? a.share * hArrive(iTo, a.h, a.gas) : hDonor) + slopeTo);
        }
      };
      for (const f of fixedFlows) addTransport(f.flow, f.hDonor, f.donorIsFrom, f.iFrom, f.iTo, slopeOf(f.conn), f);
      for (const e of entries) addTransport(e.m0, e.hDonor, e.donorIsFrom, e.iFrom, e.iTo, slopeOf(e.conn), e);
      for (let i = 0; i < n; i++) {
        const last = lastEnergyRates.get(nodeList[i].id);
        if (last === undefined) continue;
        const row = layered.get(i);
        if (row) {
          const above = last.upperSource ?? 0;
          q[i] = (last.source ?? 0) - above - transport[i];
          row.source += row.ratio * c[row.upper] * beta[row.upper] * above * dt;
          continue;
        }
        // (No `source`: a rate record from a save made before 2026-12-28)
        q[i] = (last.source !== undefined ? last.source + moved[i] : last.dEnergy) - transport[i];
      }
    }

    // Assemble and solve (diag(c) + weighted Laplacian(D)) δP = net predicted
    // inflow. Capped connections contribute as fixed flows with zero
    // conductance. A connection's contribution to its DONOR node's row is
    // weighted by φ = 1 + (h_donor - h_i)·β_i·c_i·dt, folding the enthalpy
    // anomaly of the drawn phase into the same c-normalized closure (φ = 1
    // recovers the pure mass-compliance system; the weight reads the LIVE
    // c_i so the secant-compliance pass stays consistent on the re-solve).
    // The receiving node's row takes 1 + (h_arrive - h_i)·β_i·c_i·dt: the
    // in-step share of the arrival excess (see the transport-model comment
    // above; h_arrive = h_i is the equilibrated arrival, weight 1).
    // The heat-source rate enters the
    // RHS as the equivalent inflow c_i·β_i·q_i·dt. The weighted system is
    // mildly non-symmetric; partial pivoting handles it, and a genuinely
    // singular assembly still fails loudly in solveLinearSystem.
    //
    // SPECIES WEIGHT. c_i prices a kilogram of WATER. At a node with a gas
    // cushion (gasCushion) a kilogram of gas moves the pressure by a
    // different amount - dP/dn per mole, 60,000x the water's in an
    // air-blanketed pool - and that holds whichever way it crosses, so the
    // gas share y of a flow is re-weighted in BOTH rows by the ratio of the
    // two responses (blended across the dome edge exactly as the cushion
    // is). y = 0, or a node without a cushion, gives weight 1: the closure
    // above, unchanged.
    //
    // The gas's response is, like the water's, the one for a kilogram
    // arriving at the node's own bulk enthalpy h (the transport model bills
    // every arriving kilogram at h, whatever it is made of): per mole at
    // fixed U the gas adds R·T/room of partial pressure and takes Cv·T of
    // the node's energy into its own heat capacity (cooling the saturated
    // water, -β·Cv·T), and the h it brings raises the pressure by h·β.
    const weightsOf = (f: {
      hDonor: number; donorIsFrom: boolean; iFrom: number; iTo: number; gas: FlowGas; conn?: FlowConnection;
    } & Line): [number, number] => {
      const [slopeFrom, slopeTo] = slopeOf(f.conn), a = arrives(f);
      const row = (i: number, isDonor: boolean): number =>
        isDonor ? rowWeight(i, f.hDonor, f.gas, true) : a.share * rowWeight(i, a.h, a.gas, false);
      return [
        (layered.has(f.iFrom) ? layeredWeight(f.iFrom, f, true).weight : row(f.iFrom, f.donorIsFrom))
          - (slopeFrom === 0 || f.iFrom < 0 ? 0 : slopeFrom * beta[f.iFrom] * c[f.iFrom] * dt),
        (layered.has(f.iTo) ? layeredWeight(f.iTo, f, false).weight : row(f.iTo, !f.donorIsFrom))
          + (slopeTo === 0 || f.iTo < 0 ? 0 : slopeTo * beta[f.iTo] * c[f.iTo] * dt),
      ];
    };
    // WHAT A NOZZLE DRAWS CHANGES WITH ITS FLOW, and the rows have to know how
    // fast. Water pulled harder from a half-drained pump casing brings more gas
    // with it: 1.9% at 80 kg/s and 4.4% at 112, so the next kilogram a second is
    // a tenth gas. With the weights w held at the last flow solved for, each
    // solve answered the one before by more than it was wrong, and the flow went
    // -77, -69, -84 kg/s from pass to pass and was left wherever they stopped.
    // So a row takes the tangent of w(m) m at the flow W it was priced at,
    //     w m  ->  (w + W w') m - W^2 w'
    // which is the same once the two flows agree.
    interface RowTangent { perFlow: [number, number]; less: [number, number] }
    const tangentOf = (e: ImplicitEntry): RowTangent => {
      const w = weightsOf(e);
      if (!e.steeper || ((e.capped || e.seated) && e.capSlope === 0)) return { perFlow: w, less: [0, 0] };
      const { at, more, hDonor, gas } = e.steeper;
      const then = weightsOf({ ...e, hDonor, gas, pricedAt: at + more });
      const k0 = at * (then[0] - w[0]) / more, k1 = at * (then[1] - w[1]) / more;
      return { perFlow: [w[0] + k0, w[1] + k1], less: [at * k0, at * k1] };
    };
    /** Price a line's draw at the flow `w` the solve gave it, and at a little more. */
    const priceDraw = (e: ImplicitEntry, donor: FlowNode, w: number, price: (flow: number) => { hDonor: number; gas: FlowGas }): void => {
      Object.assign(e, price(w));
      e.steeper = donor.fluid.phase === 'two-phase' && !e.conn.implicitAdvection && w !== 0
        ? { at: w, more: DRAW_SLOPE_STEP * w, ...price(w * (1 + DRAW_SLOPE_STEP)) } : undefined;
    };
    // Off-diagonal pattern for the sparse factorization, over EVERY entry
    // rather than only the ones currently carrying a flow response. A capped
    // or seated connection contributes no conductance this pass, and the
    // seating pass re-solves with a different set of them seated, so keeping
    // them all in the pattern as structural zeros is what lets one analysis
    // serve every re-solve within a step as well as every step until the
    // network is rebuilt. Boundary-facing connections write only a diagonal
    // and so are not edges.
    const implicitEdgeFrom: number[] = [];
    const implicitEdgeTo: number[] = [];
    for (const e of entries) {
      if (e.iFrom >= 0 && e.iTo >= 0) {
        implicitEdgeFrom.push(e.iFrom);
        implicitEdgeTo.push(e.iTo);
      }
    }
    // Lines off one pump also couple the nodes they discharge into.
    for (const p of headers) {
      for (const a of p.lines) {
        for (const b of p.lines) {
          if (a.iTo >= 0 && b.iTo > a.iTo) {
            implicitEdgeFrom.push(a.iTo);
            implicitEdgeTo.push(b.iTo);
          }
        }
      }
    }

    // Mass a node takes in before its pressure answers, kg/s: the part of its
    // vapour space this step fills up (see fillingCurve). Zero for every node
    // that does not fill solid within the step.
    const room = new Float64Array(n);

    let lastMatrix: Float64Array | null = null;
    const solveNetwork = (): Float64Array => {
      solveHeaders();
      solveThroats();
      const M = new Float64Array(n * n);
      const b = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        M[i * n + i] = c[i];
        b[i] = -room[i] + (layered.get(i)?.source ?? 0);
        if (useEnergy) b[i] += c[i] * beta[i] * q[i] * dt;
      }
      for (const f of fixedFlows) {
        const [wFrom, wTo] = weightsOf(f);
        if (f.iFrom >= 0) b[f.iFrom] -= wFrom * f.flow;
        if (f.iTo >= 0) b[f.iTo] += wTo * f.flow;
      }
      // Corrector mode: subtract each banked (predictor) flow with the same
      // weighting its replacement enters with. The closure then reads
      // Σφ·(ṁ¹ − ṁ_predictor) = c·δP, so δP is the pressure change BEYOND
      // the probe state - which already contains the predictor's transport.
      for (const f of banked) {
        const [wFrom, wTo] = weightsOf(f);
        if (f.iFrom >= 0) b[f.iFrom] += wFrom * f.flow;
        if (f.iTo >= 0) b[f.iTo] -= wTo * f.flow;
      }
      // The sparse factorization below runs without pivoting, which is sound
      // only while this matrix is strictly row-diagonally dominant. Each
      // connection puts w*D on a row's diagonal and -w*D on its off-diagonal,
      // so they cancel and the compliance c_i is the margin - PROVIDED w > 0.
      // A weight carries (h_donor - h_node)*beta*c*dt and goes negative when a
      // strongly subcooled stream arrives at a hotter node, so the premise is
      // asserted here, where the weights are in hand and the offending
      // connection can be named. Checking it from the assembled matrix instead
      // costs about as much as the factorization.
      let worstWeight = Infinity;
      let worstWeightConn = '';
      // What a choked line puts in the RECEIVING row depends on the upstream
      // pressure alone, so there it has no share on the diagonal to cancel it
      // and eats into the row's margin, which starts as the compliance.
      const rowMargin = c.slice(0, n);
      for (const e of entries) {
        const flowFixed = e.capped || e.seated;
        const flow = flowFixed ? e.cappedFlow : e.mStar;
        const { perFlow: [wFrom, wTo], less } = tangentOf(e);
        if (e.iFrom >= 0) b[e.iFrom] -= wFrom * flow - less[0];
        if (e.iTo >= 0) b[e.iTo] += wTo * flow - less[1];
        if (e.capSlope !== 0) {
          const j = e.capNode;
          if (e.iFrom >= 0) {
            M[e.iFrom * n + j] += wFrom * e.capSlope;
            rowMargin[e.iFrom] += wFrom * e.capSlope;
          }
          if (e.iTo >= 0) {
            M[e.iTo * n + j] -= wTo * e.capSlope;
            rowMargin[e.iTo] -= wTo * e.capSlope;
          }
          const margin = Math.min(e.iFrom >= 0 ? wFrom : Infinity, e.iTo >= 0 ? wTo : Infinity);
          if (margin < worstWeight) { worstWeight = margin; worstWeightConn = e.conn.id; }
        }
        if (flowFixed || e.jet) continue;
        if (e.iFrom >= 0) {
          if (wFrom < worstWeight) { worstWeight = wFrom; worstWeightConn = e.conn.id; }
          M[e.iFrom * n + e.iFrom] += wFrom * e.D;
          if (e.iTo >= 0) M[e.iFrom * n + e.iTo] -= wFrom * e.D;
        }
        if (e.iTo >= 0) {
          if (wTo < worstWeight) { worstWeight = wTo; worstWeightConn = e.conn.id; }
          M[e.iTo * n + e.iTo] += wTo * e.D;
          if (e.iFrom >= 0) M[e.iTo * n + e.iFrom] -= wTo * e.D;
        }
      }
      // The shared head's answer, −headCoupling_i·Σ_j D_j·δp_j on each line.
      // It leaves every row sum alone, so the dominance argument below holds
      // as long as no off-diagonal turns positive. With one weight and one
      // density per pump none can (Σ headCoupling < 1); lines drawing
      // different fluids from the casing are checked like any other weight.
      for (const p of headers) {
        const free = p.lines.filter(e => !e.capped && !e.seated);
        if (free.length === 0) continue;
        let sumD = 0;
        let casingAnswer = 0;
        for (const e of free) {
          sumD += e.D;
          casingAnswer += tangentOf(e).perFlow[0] * e.headCoupling;
        }
        for (const e of free) {
          const [wFrom, wTo] = tangentOf(e).perFlow;
          const margin = Math.min(
            e.iFrom >= 0 ? wFrom - casingAnswer : Infinity,
            e.iTo >= 0 ? wTo * (1 - e.headCoupling * sumD / e.D) : Infinity);
          if (margin < worstWeight) { worstWeight = margin; worstWeightConn = e.conn.id; }
          for (const o of free) {
            const r = e.headCoupling * o.D;
            if (e.iFrom >= 0) {
              if (o.iFrom >= 0) M[e.iFrom * n + o.iFrom] -= wFrom * r;
              if (o.iTo >= 0) M[e.iFrom * n + o.iTo] += wFrom * r;
            }
            if (e.iTo >= 0) {
              if (o.iFrom >= 0) M[e.iTo * n + o.iFrom] += wTo * r;
              if (o.iTo >= 0) M[e.iTo * n + o.iTo] -= wTo * r;
            }
          }
        }
      }
      // A jet pump's lines answer each other's pressures, and the suction flows
      // the more the harder the drive is pushed: an off-diagonal of the wrong
      // sign for elimination without pivoting
      for (const t of throats) {
        t.free.forEach((e, i) => {
          const [wFrom, wTo] = tangentOf(e).perFlow;
          t.free.forEach((o, k) => {
            const d = t.D[i][k];
            for (const [row, w] of [[e.iFrom, wFrom], [e.iTo, -wTo]]) {
              if (row < 0) continue;
              if (o.iFrom >= 0) M[row * n + o.iFrom] += w * d;
              if (o.iTo >= 0) M[row * n + o.iTo] -= w * d;
            }
          });
        });
        if (t.free.length > 0) { worstWeight = -1; worstWeightConn = t.free[0].conn.id; }
      }
      // WHICH SOLVER, decided by the premise rather than by size.
      //
      // A negative weight means this row's diagonal no longer covers its
      // off-diagonals, the matrix is not diagonally dominant, and
      // factorizing it without pivoting is unsound - so that step takes the
      // dense pivoting elimination instead. It is not a fallback to an
      // approximation: both paths solve the same system and agree to
      // roundoff, so the only thing that changes is how long it takes.
      //
      // And it happens: an OTSG's feedwater connection produces one, because
      // a strongly subcooled stream arriving at a much hotter node makes
      // (h_donor - h_node)*beta*c*dt outweigh the arrival weight. Measuring
      // only the flow-physics fixtures missed this, as none of them has a
      // boiler - which is why the premise is tested every step rather than
      // once in a benchmark.
      for (const e of entries) {
        if (e.capSlope === 0) continue;
        const receiver = e.capNode === e.iFrom ? e.iTo : e.iFrom;
        if (receiver >= 0 && !(rowMargin[receiver] > 0) && worstWeight >= 0) {
          worstWeight = -1;
          worstWeightConn = e.conn.id;
        }
      }
      const dominant = worstWeight >= 0;
      if (!dominant) {
        solverChoice.denseSteps++;
        solverChoice.lastNonDominant = worstWeightConn;
      } else {
        solverChoice.sparseSteps++;
      }
      // Sparse direct solve. The values are unsymmetric - the two rows of a
      // connection price a kilogram differently - but the PATTERN is
      // symmetric, so the same ordering and symbolic factorization the SPD
      // path uses serves here too, and only the numeric phase differs. No
      // pivoting, because each connection's w*D cancels between a row's
      // diagonal and its off-diagonal and leaves the compliance over, making
      // every row strictly diagonally dominant; factorizeLuFromDense checks
      // that on the way past rather than trusting it. See sparse-spd.ts.
      //
      // Unlike the dense elimination this does not consume M, but the closure
      // check still wants its own copy - it is read after the step, by which
      // time the caller has moved on.
      lastMatrix = M.slice();
      if (SOLVE_PROFILE) {
        solveProfile.solves++;
        solveProfile.nodes += n;
        if (USE_DENSE_SOLVE || !dominant) {
          const t0 = performance.now();
          const r = solveLinearSystem(M, b, n);
          solveProfile.dense += performance.now() - t0;
          return r;
        }
        const t0 = performance.now();
        const symbolic = this.spdSymbolicFor(implicitEdgeFrom, implicitEdgeTo, n);
        const ws = this.luWorkspaceFor(symbolic);
        const t1 = performance.now();
        factorizeLuInto(ws, M, 'PressureSolver', false);
        const t2 = performance.now();
        const solved = solveLuFactor(ws, b);
        const t3 = performance.now();
        solveProfile.analysisCheck += t1 - t0;
        solveProfile.factorize += t2 - t1;
        solveProfile.triangular += t3 - t2;
        return solved;
      }
      if (USE_DENSE_SOLVE || !dominant) return solveLinearSystem(M, b, n);
      const symbolic = this.spdSymbolicFor(implicitEdgeFrom, implicitEdgeTo, n);
      // solveLuFactor returns a fresh array, as the dense elimination does, so
      // there is nothing to copy defensively here.
      return solveLuFactor(
        // requireDominance false: the premise is asserted on the weights
        // above, which is cheaper and names the connection
        factorizeLuInto(this.luWorkspaceFor(symbolic), M, 'PressureSolver', false),
        b
      );
    };

    let dP = solveNetwork();
    /** What a connection's flow answers to these pressure changes. */
    const flowResponse = (e: ImplicitEntry, dp: Float64Array): number => {
      if (e.capped || e.seated) return e.capSlope !== 0 ? e.capSlope * dp[e.capNode] : 0;
      const rise = (o: ImplicitEntry): number => (o.iFrom >= 0 ? dp[o.iFrom] : 0) - (o.iTo >= 0 ? dp[o.iTo] : 0);
      const across = (o: ImplicitEntry): number => o.D * rise(o);
      // (A stream just found not to be choked answers by itself until the next
      // solve takes its throat again)
      if (e.jet && e.jet.free.includes(e)) {
        const { free, D } = e.jet, row = D[free.indexOf(e)];
        return free.reduce((v, o, k) => v + row[k] * rise(o), 0);
      }
      if (!e.header) return across(e);
      let headerResponse = 0;
      for (const o of e.header.lines) {
        if (!o.capped && !o.seated) headerResponse += across(o);
      }
      return across(e) - e.headCoupling * headerResponse;
    };
    const flowOf = (e: ImplicitEntry): number =>
      (e.capped || e.seated ? e.cappedFlow : e.mStar) + flowResponse(e, dP);

    // Resistance re-pick. mStar and D are the tangent to the line's resistance
    // law at the flow its START-of-step pressures would drive, and the law is a
    // square: where the solve moves those pressures far enough, the tangent is
    // taken at the wrong flow. A steam separator that starts a step 10 kPa under
    // its vessel had its steam line priced as backflow and its drain near
    // standstill; pulled back up, the two answered with 580 and 1930 kg/s where
    // their law says 1000 and 1480, and the drain emptied the separator. It
    // matters most where the two ways differ: backflow through an impeller or a
    // check disc meets thousands of times the forward resistance, and a pump
    // casing starting a step a little above its suction line had that line 60x
    // too stiff to refill it - a period-2 flip of every running pump whose
    // casing held a trace of gas (2026-12-24).
    //
    // So each line's tangent is taken again at its solved flow until the two
    // agree. At the solved FLOW the law is a quadratic, on which Newton
    // converges from anywhere (the global gradient method of pipe-network
    // solvers); at the solved pressure it is a square root, on which Newton
    // steps from x to -x for ever. They agree when what is left moves less than
    // TANGENT_TOLERANCE of what the smaller of the two nodes holds - the
    // measure the step itself is judged by (measureClosureError).
    // (Lines on a shared pump are priced together, in solveHeaders.)
    const holds = (i: number): number => {
      if (i < 0) return Infinity;
      const f = nodeList[i].fluid;
      return f.mass + (f.ncg ? ncgTotalMass(f.ncg) : 0);
    };
    // What a choked line passes with its donor's pressure where the solve has
    // put it, squared: G is rho sqrt(2 (h0 - h)) at the throat, and h0 rises by
    // v dP (computeChokeLimit). For water about to boil that is a square root
    // starting from almost nothing, so a line choked at the start-of-step
    // pressure can carry fifty times as much with 3 kPa more behind it.
    const donorIndex = (e: ImplicitEntry): number => e.donorIsFrom ? e.iFrom : e.iTo;
    const chokedSquare = (e: ImplicitEntry): number => {
      const i = donorIndex(e), m = e.choke.m_dot_choked;
      return m * m * (1 + (i < 0 ? 0 : 2 * e.choke.pressureExponent * dP[i] / nodeList[i].fluid.pressure));
    };
    /** Take that law's tangent at `w` kg/s: a quadratic in the flow, as below. */
    const choke = (e: ImplicitEntry, w: number, sign: number): void => {
      const m = e.choke.m_dot_choked;
      e.capped = e.choked = true;
      e.capNode = donorIndex(e);
      e.cappedFlow = sign * 0.5 * (w + m * m / w);
      e.capSlope = e.capNode < 0 ? 0
        : sign * m * m * e.choke.pressureExponent / (w * nodeList[e.capNode].fluid.pressure);
    };
    // A line passes the smaller of what its resistance and what the speed of
    // sound allow. Which one that is, is asked again on every pass: a cap put
    // on by one solve and kept through the rest held four main steam lines at
    // their sonic 454 kg/s when the pressures they ended up with drove 433,
    // on every step above 0.26 s and on none below.
    let capsOn = false;
    const repickResistance = (): boolean => {
      let moved = false;
      for (const e of entries) {
        if (e.choked) {
          const w = flowOf(e), sign = Math.sign(e.cappedFlow), size = Math.abs(w);
          if (size === 0) throw new Error(`[PressureSolver] Choked line '${e.conn.id}' solved to no flow at all`);
          if (!e.header && w * sign > 0) {
            const line = lineDrop(e, w), throat = e.jet ? throatDrop(e, w, flowOf) : { dP: 0, slopes: [0] };
            const rise = (e.iFrom >= 0 ? dP[e.iFrom] : 0) - (e.iTo >= 0 ? dP[e.iTo] : 0);
            const short = e.dPnf + rise - (w - e.m0) / e.G0 - line.dP - throat.dP;
            const slope = 1 / e.G0 + line.slope + throat.slopes[0];
            // (short of pressure for the flow it is given: its resistance is the limit)
            if (slope > 0 && -sign * short / slope * dt > TANGENT_TOLERANCE * Math.min(holds(e.iFrom), holds(e.iTo))) {
              e.capped = e.choked = false;
              e.capNode = -1;
              e.capSlope = 0;
              e.D = 1 / slope;
              e.mStar = w + e.D * (short - rise);
              if (e.jet) taken.set(e, w);
              e.forward = w > 0;
              moved = true;
              continue;
            }
          }
          const short = (chokedSquare(e) - w * sign * size) / (2 * size);
          if (Math.abs(short) * dt <= TANGENT_TOLERANCE * Math.min(holds(e.iFrom), holds(e.iTo))) continue;
          choke(e, size, sign);
          moved = true;
          continue;
        }
        if (e.hung) {
          // Out of an end, and what the pressures do beyond that drives it
          const { forward, reverse } = e.h.hanging!;
          const rise = (e.iFrom >= 0 ? dP[e.iFrom] : 0) - (e.iTo >= 0 ? dP[e.iTo] : 0);
          if (forward + rise <= 0 && reverse + rise >= 0) continue;
          e.seated = e.hung = false;
          e.dPnf += forward + rise > 0 ? forward : reverse;
          const b = e.m0 + e.G0 * (e.dPnf + rise);
          const r = backwardEulerFlow(e.h, e.G0, b, e.header ? 0 : e.h.pumpQuad, e.header ? 0 : e.h.pumpLin);
          e.D = r.D;
          e.mStar = r.mStar - r.D * rise;
          e.forward = b >= 0;
          moved = true;
          continue;
        }
        if (e.capped || e.seated || e.header) continue;
        const w = flowOf(e);
        if (capsOn) {
          const square = chokedSquare(e), over = Math.abs(w) - Math.sqrt(Math.max(0, square));
          if (over * dt > TANGENT_TOLERANCE * Math.min(holds(e.iFrom), holds(e.iTo))) {
            choke(e, square > 0 ? Math.sqrt(square) : e.choke.m_dot_choked, w > 0 ? 1 : -1);
            moved = true;
            continue;
          }
        }
        if (e.jet) continue;   // (below, with the others of its throat)
        const forward = w === 0 ? e.forward : w > 0;
        // Pressure the line needs for this flow, against what it is given
        const quad = forward ? e.h.frictionQuadForward + e.h.pumpQuad : e.h.frictionQuadReverse;
        const lin = (forward ? e.h.frictionLinForward : e.h.frictionLinReverse) + e.h.pumpLin;
        const rise = (e.iFrom >= 0 ? dP[e.iFrom] : 0) - (e.iTo >= 0 ? dP[e.iTo] : 0);
        const short = e.dPnf + rise - (w - e.m0) / e.G0 - (lin + quad * Math.abs(w)) * w;
        const slope = 1 / e.G0 + lin + 2 * quad * Math.abs(w);
        if (!isFinite(short) || !isFinite(slope)) {
          throw new Error(
            `[PressureSolver] Cannot re-price connection '${e.conn.id}' at ${w} kg/s: ` +
            `slope=${slope} Pa/(kg/s), shortfall=${short} Pa (G0=${e.G0}, lin=${lin}, quad=${quad})`);
        }
        if (slope > 0) {
          if (Math.abs(short) / slope * dt <= TANGENT_TOLERANCE * Math.min(holds(e.iFrom), holds(e.iTo))) continue;
          e.D = 1 / slope;
          e.mStar = w + e.D * (short - rise);
        } else {
          // In the laminar-turbulent transition a line can meet LESS resistance
          // the faster it flows, and at this flow it would not stay: take the
          // tangent where this pressure would hold it.
          const r = backwardEulerFlow(e.h, e.G0, e.m0 + e.G0 * (e.dPnf + rise), e.h.pumpQuad, e.h.pumpLin);
          e.D = r.D;
          e.mStar = r.mStar - r.D * rise;
        }
        e.forward = forward;
        moved = true;
      }
      for (const t of throats) {
        if (t.free.length === 0 || t.free.some(e => e.capped || e.seated)) continue;   // (taken again by solveThroats)
        const now = new Map(t.lines.flatMap(l => l.entry ? [[l.entry, flowOf(l.entry)] as const] : []));
        const { move } = throatTangent(t, e => now.get(e)!, e => (e.iFrom >= 0 ? dP[e.iFrom] : 0) - (e.iTo >= 0 ? dP[e.iTo] : 0));
        if (t.free.every((e, i) => Math.abs(move[i]) * dt <= TANGENT_TOLERANCE * Math.min(holds(e.iFrom), holds(e.iTo)))) continue;
        for (const e of t.free) { taken.set(e, now.get(e)!); e.forward = now.get(e)! > 0; }
        moved = true;
      }
      if (moved) this.tangentResolves++;
      return moved;
    };
    const settleResistance = (): void => {
      for (let pass = 0; pass < SETTLE_PASSES && repickResistance(); pass++) dP = solveNetwork();
    };
    settleResistance();

    // Check-valve seating pass: an open check valve whose SOLVED end-of-step
    // flow came out reversed seats - flow exactly zero, conductance dropped -
    // and the network is re-solved once so its neighbours see the seated
    // valve (the same one-outer-iteration treatment as choked flow below).
    // This makes the disc position an outcome of the end-of-step balance
    // (a valve that was seated last step enters the solve open, and is
    // seated again here if its solved flow is still reversed - one re-solve
    // per step while it holds). The old start-of-step test
    // (driving pressure below cracking -> hold shut, decay the flow with
    // τ=0.1 s) limit-cycled against stiff liquid nodes: the open step
    // overfilled the node past the upstream pressure, the "closed" step
    // still passed 56 kg/s while the node drained, the valve reopened
    // against a 12 bar head, repeat - ±3-6 bar and ±15 kg/s every step on
    // the Xe-100 feedwater train at every dt, predicted exactly by the
    // solve and invisible to every error control. A seated valve does not
    // reopen within the step; it reopens next step when the predictor's
    // momentum says so.
    let anySeated = false;
    let anyCapped = false;
    // `adverseOnly` leaves the valves with a forward head for later.
    const seatCheckValves = (adverseOnly = false): boolean => {
      let changed = false;
      for (const e of entries) {
        // (Capped at its sonic flow is no reason to stay open: with 151 bar
        // behind it, a shut valve's backflow is sonic while it runs as if open,
        // and an idle LPI pump was handed 1080 kg/s out of the reactor.)
        if (!e.h.checkValve || e.seated || (e.capped && !e.choked)) continue;
        const w = flowOf(e);
        if (w < 0) {
          // WHY THE SOLVED FLOW ALONE CANNOT DECIDE THE DISC. The driving
          // pressure the disc actually responds to is dP_nf - the port
          // pressures, gravity and the pump's shutoff head, less the spring
          // preload the component already carries. When that is ADVERSE the
          // predictor has already taken the reverse branch, and a reversed
          // solved flow is the end-of-step balance agreeing: the valve seats
          // and passes exactly zero.
          //
          // When it is FORWARD, a reversed solved flow is arithmetic, not
          // physics. A short liquid line's conductance dwarfs its nodes'
          // compliances (D/c = 146 on the Xe-100 feed train), so the solve has
          // to null essentially all of a predictor that ran the full head
          // across bare pipe, and the returned flow is mStar + D·δP - two
          // numbers agreeing to a fraction of a percent. Any linearization
          // error in δP flips its sign. Measured: a dead-headed feedwater
          // heater at 271 bar against a 115 bar valve body (156 bar forward,
          // cracking 0.1 bar) predicted mStar = +3945 kg/s and the solve
          // returned -107 kg/s. Seating on that is self-confirming - zero flow
          // preserves the head - so the valve stayed shut for 140 consecutive
          // ticks while the trapped heater heated on to 289 bar, then
          // equalized in ONE step: 253 kg/s and 317 bar in the valve body,
          // which burst it.
          //
          // So a forward-headed disc stays OPEN, and the flow it carries is
          // the one physical quantity the cancellation cannot corrupt: the
          // flow that equalizes the two nodes over this step. Moving w·dt
          // kilograms lowers the source by w/c_from Pa and raises the receiver
          // by w/c_to, so equalization is at w = dP_nf/(1/c_from + 1/c_to) -
          // the same limit the two-node solve tends to when D >> c, built from
          // the compliances the solver already has. It is a bound, applied
          // like the choked-flow cap above (fix the flow, re-solve
          // once), and it only ever reduces a flow the solve already wanted:
          // min(mStar, w_eq). A boundary node absorbs without limit, so its
          // 1/c term is zero; with both ends boundaries there is nothing to
          // equalize and the predictor stands.
          // (A jet pump's suction is drawn on by the jet)
          const dPnf = e.h.dP_pressure + e.h.dP_gravity + e.h.pumpShutoff + e.h.jetHead - e.h.crackingPressure;
          const forward = dPnf > 0 && e.mPredicted > 0;
          if (forward && adverseOnly) continue;
          e.choked = false;
          e.capNode = -1;
          e.capSlope = 0;
          if (forward) {
            const invC = (e.iFrom >= 0 ? 1 / c[e.iFrom] : 0) + (e.iTo >= 0 ? 1 / c[e.iTo] : 0);
            e.capped = true;
            e.cappedFlow = invC > 0 ? Math.min(e.mPredicted, dPnf / invC) : e.mPredicted;
            anyCapped = changed = true;
          } else {
            e.seated = true;
            e.cappedFlow = 0;
            anySeated = changed = true;
          }
        }
      }
      return changed;
    };
    // First the valves with the head against them, which are shut whatever the
    // sonic lines do. (Left open until those were decided, an Xe-100's stopped
    // feed pumps drained its feedwater heater to -168 bar, and the sonic flow
    // from there on to the feed line came out at 254 kg/s for a head of 0.4 bar:
    // 734 bar in the line, and a burst valve.)
    if (seatCheckValves(true)) {
      dP = solveNetwork();
      settleResistance();
    }

    // Choked-flow capping: no line passes more than its critical flow.
    //
    // The caps go on BEFORE the check valves with a forward head are looked at.
    // Until they are on,
    // a sonic line runs as if it had no bound and draws its surroundings after
    // it: the nozzles of a 4-loop PWR's turbine took 2330 kg/s instead of 1280
    // out of its first stage, 5 bar with it, the bleed beside them solved to
    // backflow, and its check valve's flow was fixed at 155 kg/s instead of
    // 250, on every step above ~0.3 s. The donors would go wrong the same way:
    // with a 0.2 m hole in the Xe-100's defuelling chute the line above the
    // core reversed, was priced at the core's 1040 K and stayed so, 2.3 MW too
    // much on every step. (The caps once had to wait for the valves, because a
    // cap was for good and a valve seating afterwards leaves it stale; now
    // repickResistance takes it off again.)
    capsOn = true;
    let anyChoked = false;
    for (const e of entries) {
      const m1 = flowOf(e), square = chokedSquare(e);
      if (m1 * m1 > square) {
        choke(e, square > 0 ? Math.sqrt(square) : e.choke.m_dot_choked, m1 >= 0 ? 1 : -1);
        anyChoked = true;
      }
    }
    if (anyChoked) {
      dP = solveNetwork();
      settleResistance();
    }

    // Donor re-pick. The hydraulics name the upstream node from the
    // START-of-step flow sign, and every connection entered the solve with
    // that node's drawn enthalpy (and gas share). Where the SOLVED flow came
    // out the other way, the stages will advect it from the other end, so
    // the closure priced it at the wrong node: in a stagnant helium loop
    // between a 740 C core and a 440 C SG shell the solve reverses
    // flows every few steps, and core gas billed at the downcomer's
    // temperature mispredicted both nodes by 20-30 kPa on exactly those
    // steps - a period-2/3 slosh at any dt >= ~50 ms (2026-11-14). Re-price
    // the reversed connections from their real donor and re-solve. The
    // upwind flux ṁ·h_up(ṁ) is continuous through ṁ = 0, so where a flow
    // sits near zero the choice barely moves the solve and the iteration
    // settles; a flow still flipping after the last pass is near zero by
    // the same argument and stays as solved.
    // `turnedOnly` leaves alone the lines that kept their direction.
    const repickDonors = (turnedOnly = false): void => {
      if (!useEnergy || this.config.donorRepick === false) return;
      for (let pass = 0; pass < DONOR_REPICK_PASSES; pass++) {
        let flipped = false;
        for (const e of entries) {
          if (e.capped || e.seated) continue;
          const w = flowOf(e);
          if (w === 0) continue;
          const fromSide = w > 0;
          const conn = e.conn;
          const donor = state.flowNodes.get(fromSide ? conn.fromNodeId : conn.toNodeId)!;
          // A nozzle near a water surface pulls the other phase through in
          // proportion to its flow, so WHAT leaves changes with how much does:
          // a pump casing with a little gas at its top gives gas alone at
          // rest and water at 10 kg/s. Priced at the start-of-step flow, a
          // line starting from rest was booked as 10 kg/s of gas.
          const sameWay = fromSide === e.donorIsFrom;
          if (sameWay && (turnedOnly || donor.fluid.phase === 'vapor' || conn.implicitAdvection
            || Math.abs(Math.abs(w) - Math.abs(e.pricedAt)) <= 0.01 * Math.abs(w)
            || !(nodeGasVolume(donor) > 0))) continue;
          const comp = drawAtEnd(donor, conn, fromSide, w);
          priceDraw(e, donor, w, flow => {
            const drawn = flow === w ? comp : drawAtEnd(donor, conn, fromSide, flow);
            return { hDonor: this.blendedDonorEnthalpy(donor, drawn), gas: gasDrawn(donor, drawn, conn.implicitAdvection) };
          });
          if (!isFinite(e.hDonor)) {
            throw new Error(
              `[PressureSolver] Non-finite donor enthalpy re-picking connection '${conn.id}': ` +
              `donor='${donor.id}', m=${donor.fluid.mass} kg, P=${donor.fluid.pressure} Pa`
            );
          }
          e.pricedAt = w;
          if (!sameWay) {
            e.choke = computeChokeLimit(conn, {
              ...e.h, upstreamNode: donor, downstreamNode: e.donorIsFrom ? e.h.upstreamNode : e.h.downstreamNode,
              drawComp: comp,
            });
          }
          e.donorIsFrom = fromSide;
          flipped = true;
        }
        if (!flipped) break;
        dP = solveNetwork();
        this.donorRepickResolves++;
      }
    };
    repickDonors();
    settleResistance();

    const seatedLater = seatCheckValves();

    // The network is re-solved here once a valve seats, with the caps looked at
    // again: one decided against flows the seated valve no longer carries is
    // stale. (The first solve ran the RCCS tank's 0.4 bar adverse head
    // backwards through its vacuum breaker at 3.9 kg/s, the breaker body passed
    // it on to the building past that line's sonic bound, the line was capped
    // at 3.7 kg/s - and then the breaker seated, leaving the capped line
    // draining a body that nothing fed: a -5.5 bar correction and a rejected
    // step, every step above ~100 ms.)
    //
    // Nor do the resistances and donors of the solve before it hold: that one
    // ran every check valve open, and a hot deaerator blowing back into an
    // evacuated turbine raised its stages by thousands of Pa. Left at those
    // tangents, the re-solve still carried enough of it to cap the lines
    // between the stages as choked, with a few Pa across them.
    if (seatedLater) {
      dP = solveNetwork();
      settleResistance();
      repickDonors();
    }

    // What the flows carry changes while they run: a steam separator holds a
    // third of a second's flow, and as it fills its drain goes from 1320 to
    // 1350 kJ/kg within one step. Billed at the start-of-step mix throughout,
    // the solve was wrong by 2 MJ, 0.35 bar, on every step above ~90 ms. So
    // the flows just solved say where each node is going, its outlets are
    // priced at its average state on the way (see flushed-node.ts) and the
    // network is solved again.
    // Again until the prices hold: the first pass has a separator gaining 1 MJ
    // in the step, and prices its outlets for it, where the solve that follows
    // leaves it gaining 0.07.
    // (A once-through boiler's tube has sections, and outlets of its own)
    const followed = (i: number): boolean => i < n && !nodeList[i].otsg && !layered.has(i);
    const followDraws = (): boolean => {
      const net: NetRates[] = nodeList.map((_, i) => ({ dMass: 0, dEnergy: q[i] ?? 0 }));
      const out: OutLine[][] = nodeList.map(() => []);
      const arrivals: { from: number; to: number; more: number }[] = [];
      const book = (
        flow: number, f: { hDonor: number; donorIsFrom: boolean; iFrom: number; iTo: number; gas: FlowGas; conn?: FlowConnection; line?: FlowConnection },
        donor: FlowNode | undefined,
      ): void => {
        const [slopeFrom, slopeTo] = slopeOf(f.conn);
        const a = arrives(f), came = f.conn ?? f.line;
        const hFrom = (f.donorIsFrom ? f.hDonor : hArrive(f.iFrom, a.h, a.gas)) - slopeFrom;
        const hTo = (f.donorIsFrom ? hArrive(f.iTo, a.h, a.gas) : f.hDonor) + slopeTo;
        for (const [i, into, h, isDonor] of [[f.iFrom, -flow, hFrom, f.donorIsFrom], [f.iTo, flow, hTo, !f.donorIsFrom]] as const) {
          if (i < 0) continue;
          const kg = isDonor ? into : into * a.share, y = isDonor ? f.gas.y : a.gas.y;
          net[i].dMass += kg * (1 - y);
          net[i].dEnergy += kg * h;
          const ncg = !isDonor && came && unlike.has(came) ? a.of : donor?.fluid.ncg;
          if (!(y > 0) || !ncg) continue;
          addGasFlow(net[i].dNcg ??= {}, ncg, kg * y);
        }
      };
      for (const f of fixedFlows) book(f.flow, f, f.donor);
      for (const e of entries) {
        const flow = flowOf(e), conn = e.conn;
        book(flow, e, state.flowNodes.get(e.donorIsFrom ? conn.fromNodeId : conn.toNodeId));
        const i = e.donorIsFrom ? e.iFrom : e.iTo;
        if (i < 0 || flow === 0 || flow > 0 !== e.donorIsFrom) continue;
        const line: OutLine = { conn, fromEnd: flow > 0, flow: Math.abs(flow) };
        out[i].push(line);
        // (averageState wants what leaves booked at the node's present state,
        // and works out the rest; the last pass may have priced it otherwise)
        if (!followed(i)) continue;
        const present = outEnthalpy(nodeList[i], line), to = e.donorIsFrom ? e.iTo : e.iFrom;
        net[i].dEnergy += line.flow * (e.hDonor - present);
        const more = line.flow * (e.gas.y - outGasShare(nodeList[i], line));
        net[i].dMass -= more;
        addGasFlow(net[i].dNcg ??= {}, nodeList[i].fluid.ncg, more);
        if (to >= 0 && !unlike.has(conn)) arrivals.push({ from: i, to, more: line.flow * (hArrive(to, e.hDonor, e.gas) - hArrive(to, present, e.gas)) });
      }
      // Priced halfway, it arrives as much below that at the start of the step as
      // above it at the end - unless the donor is flushed: the integrator has
      // that one send the same all through (rk45-solver.ts, stampFlushedNodes)
      for (const { from, to, more } of arrivals) {
        if (!(flushes(nodeList[from], out[from], dt, this.averageStates.get(nodeList[from].id)) > 1)) net[to].ramp = (net[to].ramp ?? 0) + more;
      }
      const during = nodeList.map((node, i): FlowNode | null => {
        if (!followed(i) || out[i].length === 0) return null;
        const average = averageState(node, dt, net[i], out[i]);
        this.averageStates.set(node.id, average);
        return average;
      });
      let repriced = false;
      for (const e of entries) {
        const flow = flowOf(e), i = e.donorIsFrom ? e.iFrom : e.iTo;
        const donor = i >= 0 ? during[i] : null;
        if (!donor || flow === 0 || flow > 0 !== e.donorIsFrom) continue;
        const { hDonor, gas } = e;
        // (How much of it is gas, too: a puddle swept off a casing's floor is
        // gone long before the step is)
        priceDraw(e, donor, flow, w => ({
          hDonor: outEnthalpy(donor, { conn: e.conn, fromEnd: w > 0, flow: Math.abs(w) }),
          gas: gasDrawn(donor, drawAtEnd(donor, e.conn, w > 0, w)),
        }));
        if (Math.abs((e.hDonor - hDonor) * flow) * dt > PRICE_SETTLED * Math.abs(donor.fluid.internalEnergy)) repriced = true;
        if (Math.abs((e.gas.y - gas.y) * flow) * dt > PRICE_SETTLED * holds(i)) repriced = true;
      }
      if (!repriced) return false;
      dP = solveNetwork();
      settleResistance();
      return true;
    };
    if (!corrector) this.averageStates.clear();
    if (useEnergy && !corrector && this.config.drawsFollowStep !== false && !this.config.implicitAdvection) {
      for (let pass = 0; pass < SETTLE_PASSES && followDraws(); pass++);
    }

    // WHERE THE SLOPE CHANGES WITHIN THE STEP.
    //
    // The compliance c_i is the slope at the start of the step. A node that the
    // solved inflow carries onto or across the liquid line (a hotwell pump's
    // body full of saturated condensate) answers orders of magnitude harder
    // than that before the step is over, and the solve would let in what the
    // water then answers with a pressure spike. So each node is asked what it
    // does with what the flows just solved bring it, and the network is solved
    // again with that: first the nodes that fill, along the curve they fill by
    // (priceFilling), then the rest, by the secant of the tables between here
    // and the end of the step where that is materially stiffer
    // (config.eosSecantCompliance).
    //
    // (The energy transport needs bulk enthalpies whether or not the
    // energy-coupled closure is on: it bills arrivals at the receiver's h,
    // exactly as the advection operator does.)
    const hB = useEnergy ? hNode : Float64Array.from(nodeList, (node, i) => layered.has(i) ? 0 : this.referenceEnthalpy(node));
    /** What the flows as solved bring each node: kg/s in all, kg/s of that gas,
     *  mol/s of it, the heat beyond hB a kilogram, W, and the heat that gas
     *  takes to be as warm as the node, W per K of the node's temperature. */
    const netGains = (): { mass: Float64Array; gas: Float64Array; moles: Float64Array; heat: Float64Array; gasCv: Float64Array } => {
      const mass = new Float64Array(n), gas = new Float64Array(n), moles = new Float64Array(n), heat = Float64Array.from(q);
      const gasCv = new Float64Array(n);
      const arriving = (i: number, hDon: number, g: FlowGas): number => useEnergy ? hArrive(i, hDon, g) : hB[i];
      const add = (
        flow: number, { hDonor, donorIsFrom, iFrom, iTo, gas: g, conn, line }: {
          hDonor: number; donorIsFrom: boolean; iFrom: number; iTo: number; gas: FlowGas; conn?: FlowConnection; line?: FlowConnection;
        },
      ): void => {
        const way = conn ?? line;
        if (way && unlike.has(way)) {
          const a = arrives({ hDonor, donorIsFrom, gas: g, conn: way });
          for (const [i, into, came] of [[iFrom, -flow, !donorIsFrom], [iTo, flow, donorIsFrom]] as const) {
            if (i < 0) continue;
            const kg = came ? into * a.share : into, of = came ? a.gas : g;
            mass[i] += kg;
            gas[i] += kg * of.y;
            moles[i] += kg * of.y * of.molPerKg;
            gasCv[i] += kg * of.y * of.molPerKg * of.cv;
            heat[i] += kg * ((came ? arriving(i, a.h, of) : hDonor) - hB[i]);
          }
          return;
        }
        const [slopeFrom, slopeTo] = slopeOf(conn);
        if (iFrom >= 0) {
          mass[iFrom] -= flow;
          gas[iFrom] -= flow * g.y;
          moles[iFrom] -= flow * g.y * g.molPerKg;
          gasCv[iFrom] -= flow * g.y * g.molPerKg * g.cv;
          heat[iFrom] -= flow * ((donorIsFrom ? hDonor : arriving(iFrom, hDonor, g)) - hB[iFrom] - slopeFrom);
        }
        if (iTo >= 0) {
          mass[iTo] += flow;
          gas[iTo] += flow * g.y;
          moles[iTo] += flow * g.y * g.molPerKg;
          gasCv[iTo] += flow * g.y * g.molPerKg * g.cv;
          heat[iTo] += flow * ((donorIsFrom ? arriving(iTo, hDonor, g) : hDonor) - hB[iTo] + slopeTo);
        }
      };
      for (const f of fixedFlows) add(f.flow, f);
      for (const e of entries) add(flowOf(e), e);
      return { mass, gas, moles, heat, gasCv };
    };
    /** The part of that which a node's compliance prices, kg/s: the rest is gas
     *  that has a weight of its own (arrivalWeight). */
    const pricedMass = (i: number, g: { mass: Float64Array; gas: Float64Array }): number => g.mass[i] - cushionBlend[i] * g.gas[i];

    // NODES THAT FILL. One with water and a vapour space in it answers more
    // water with the steam's pressure until the space is gone, and then as hard
    // as water; gas in the space rounds that corner off. fillingCurve has the
    // whole of it, for any amount of gas and for none, and a node's row is the
    // tangent to the stiffer of that and of the row it starts with.
    //
    // (It was two rules, one for a space with gas in it and one for a space
    // without, and they did not agree: with 1e-20 mol of hydrogen in it a pump
    // casing a gram short of full passed tens of kg/s otherwise than with none.)
    //
    // Both answers are convex in what the node takes in, so taking the tangent
    // again at the flows it gave (Newton) settles in a pass or two. What is
    // within FILLING_SETTLED of the node's pressure is left.
    //
    // Gas arriving takes its room the same way, so it is in the same curve.
    // That one bends the other way: a first bubble in a full node has to push
    // the water aside, and the more there is the more readily it gives.
    const soft = { c: c.slice(0, n), beta: beta.slice(0, n) };
    const curves = new Map<number, FillingCurve>();
    const filling = new Set<number>(), priced = new Set<number>();
    if (!corrector) this.lastSecantNodes.clear();
    const priceFilling = (): boolean => {
      let moved = false;
      const gains = netGains();
      for (let i = 0; i < n; i++) {
        const node = nodeList[i], phase = node.fluid.phase;
        // (Two regions: each is priced as stiff as it is to begin with)
        if (layered.has(i) || (phase !== 'liquid' && phase !== 'two-phase')) continue;
        const dm = pricedMass(i, gains) * dt, heat = useEnergy ? gains.heat[i] * dt : 0;
        // (the part of it that is priced as gas: see arrivalWeight)
        const dn = gains.moles[i] * dt, blend = cushionBlend[i];
        if (!priced.has(i)) {
          if (!(dm > 0) && !(heat > 0) && !(dn > 0)) continue;
          // (Full, with nothing in it to squeeze: its curve is the line it has)
          if (phase === 'liquid' && !(dn > 0) && !(nodeGasVolume(node) > 0)) continue;
        }
        let curve = curves.get(i);
        if (!curve) curves.set(i, curve = this.fillingCurve(node, useEnergy, soft.beta[i]));
        // Heat swells the water, which fills the space as more of it does
        const taken = dm + curve.swelling * heat, water = Math.max(0, taken);
        const softSlope = 1 / (soft.c[i] * dt), softRise = dm * softSlope + soft.beta[i] * heat;
        const bare = curve.at(water), at = dn > 0 ? curve.at(water, dn) : bare;
        // The steam's answer to heat gives way to a full liquid's as the space
        // does
        const share = curve.full > curve.start ? (curve.full - bare.slope) / (curve.full - curve.start) : 1;
        const rise = bare.rise + share * curve.steamBeta * heat;
        const settled = FILLING_SETTLED * node.fluid.pressure;
        const fills = taken > 0 && bare.rise > taken * softSlope && (filling.has(i) || rise - softRise > settled);

        const now = (fills ? rise : softRise) + blend * (dn > 0 ? at.rise - bare.rise : at.perMole * dn);
        const said = (dm - room[i] * dt) / (c[i] * dt) + beta[i] * heat + blend * cushionPerMole[i] * dn;
        if (fills === filling.has(i) && Math.abs(now - said) <= settled) continue;
        const slope = fills ? at.slope : softSlope;
        c[i] = 1 / (slope * dt);
        if (useEnergy) beta[i] = fills ? at.slope * curve.swelling + share * curve.steamBeta : soft.beta[i];
        cushionPerMole[i] = at.perMole;
        room[i] = (dm - (now - beta[i] * heat - blend * at.perMole * dn) / slope) / dt;
        priced.add(i);
        if (fills) filling.add(i); else filling.delete(i);
        if (!corrector) {
          if (fills) this.lastSecantNodes.set(node.id, 'filling'); else this.lastSecantNodes.delete(node.id);
        }
        moved = true;
      }
      return moved;
    };
    let anyStiffened = priceFilling();

    if (this.config.eosSecantCompliance) {
      const gains = netGains();
      for (let i = 0; i < n; i++) {
        const node = nodeList[i], f = node.fluid;
        // (A full node's row is the slope of the same water properties)
        if (layered.has(i) || filling.has(i) || f.phase === 'liquid') continue;
        // (Gas that is priced by itself brings nothing to the water here but
        // what it has beyond its own warmth, as arrivalWeight has it. Its hB a
        // kilogram is in gains.heat with a minus: left there, 0.02 g of nitrogen
        // out of a line with 1e-10 kg of salt dew in it was -3e10 J)
        const dm = pricedMass(i, gains) * dt;
        // For water it is still left there: a puddle's hB is some MJ/kg, so it
        // is small, but two presets do not run quite the same without it.
        const ofGas = coolantOf(node) === COOLANTS.water ? 0
          : cushionBlend[i] * (hB[i] * gains.gas[i] - f.temperature * gains.gasCv[i]);
        const heat = (gains.heat[i] + ofGas) * dt;
        // What the compliance prices is water arriving in a node with water in
        // it, and more of the same mixture in one that is all gas and steam
        const gasMass = f.ncg ? ncgTotalMass(f.ncg) : 0;
        const more = f.phase === 'vapor' ? dm / (f.mass + gasMass) : 0;
        const mEnd = f.phase === 'vapor' ? f.mass * (1 + more) : f.mass + dm;
        const UEnd = f.internalEnergy + hB[i] * dm + heat;
        if (!(mEnd > 0 || (gasMass > 0 && more > -1)) || !isFinite(UEnd)) continue;
        // Both ends of the secant come from the SAME function. Taking the
        // start pressure from node.fluid instead would fold in whatever
        // offset another model holds against the uniform read - a
        // moving-boundary boiler tube publishes its partition's pressure,
        // 18-55 bar off its own mush read - and a compliance built on that
        // offset pins the node's mass balance for a reason that has
        // nothing to do with its stiffness.
        const pressure = (mass: number, U: number, ncg: GasComposition | undefined): number =>
          solveMixtureState(mass, U, node.volume, ncg, f.temperature, coolantOf(node)).pressure;
        const dP_eos = pressure(mEnd, UEnd, f.ncg && more !== 0 ? scaleComposition(f.ncg, 1 + more) : f.ncg)
          - pressure(f.mass, f.internalEnergy, f.ncg);
        // The row says δP = dm/(c·dt) + β·(energy beyond h per kg), so what
        // c has to answer for is the part the energy leg does not. Charged
        // with all of it, a separator taking in 2 kg while its steam mix
        // warmed was priced ten times too stiff, on some steps and not on
        // others, and its flows went up and down with it.
        //
        // A compliance is a mass/pressure ratio: it exists only where that
        // part moves WITH the predicted mass. Where the two disagree in
        // sign no diagonal entry can represent it (a negative c would also
        // break the assembly).
        const dP_mass = dP_eos - (useEnergy ? beta[i] * heat : 0);
        if (!(dm * dP_mass > 0)) continue;
        const cSecant = dm / (dP_mass * dt);
        // Only intervene when the true response is materially stiffer than the
        // linearization (avoid churn from tiny corrections)
        if (cSecant < 0.5 * c[i]) {
          if (!corrector) this.lastSecantNodes.set(node.id, 'eos');
          room[i] *= cSecant / c[i];   // (what it says of gas is a pressure)
          c[i] = soft.c[i] = cSecant;
          anyStiffened = true;
        }
      }
    }

    if (anyChoked || anyStiffened) {
      dP = solveNetwork();
      if (anyStiffened && !corrector) this.secantResolveSteps++;
      // The rows of the nodes that fill are tangents taken at the inflow the soft
      // row predicted: take them again at the inflow they gave. The stiffer rows
      // can turn a line round as well, but the lines wait until the rows hold:
      // taken again together, a pump casing filling behind a sonic line went
      // from full to drained and back for as long as it was let.
      for (let pass = 0; pass < SETTLE_PASSES && (priceFilling() || repickResistance()); pass++) dP = solveNetwork();
      // And a line that these solves turned round draws from its other end. The
      // soft row of a full pipe can turn back the steam entering it, which has
      // the line re-priced as draining the pipe's own water; the stiff row
      // lets the steam in after all. Left there, 12 MW entering the pipe were
      // missing on every step, and it sat at 35 bar instead of 22.
      repickDonors(true);
    }

    // The solves since the seating pass can have turned a check valve's flow
    // round: a heater that the first solve let 8 kg/s into turns out, on the
    // stiffer row, to push back. Left as solved, the reverse flow is one the
    // step will not make (FlowDynamicsConstraintOperator stops it at the
    // disc), and the nodes on either side are mispredicted by all it carries
    // on every step the valve stays shut. A valve seated here stays seated, so
    // this ends.
    while (seatCheckValves()) dP = solveNetwork();

    // A sonic flow follows the pressure it comes from, along its tangent, and
    // where the solve takes that node below nothing there is no such flow: the
    // passes above then chase a root that does not exist and stop anywhere. The
    // step was too long for the answer to mean anything, so it is refused.
    for (const e of entries) {
      if (!e.choked || e.header) continue;
      const square = chokedSquare(e), flow = flowOf(e);
      if (square <= 0 && Math.abs(flow) * dt > TANGENT_TOLERANCE * Math.min(holds(e.iFrom), holds(e.iTo))) {
        throw new Error(`[PressureSolver] '${e.conn.id}' is given ${flow.toFixed(1)} kg/s as its sonic flow ` +
          `over ${dt.toPrecision(3)} s, out of a node the same solve empties (square ${square.toExponential(2)} (kg/s)^2)`);
      }
    }

    // Apply end-of-step flows and refresh per-connection display state.
    for (const e of entries) {
      const m1 = flowOf(e);
      e.conn.massFlowRate = m1;
      // Choked means the sonic bound is what set the flow - which is exactly
      // the cap the solve applied. A subcritical pressure ratio alone is NOT
      // choking: it is necessary but not sufficient, and on its own it would
      // brand every turbine inlet (downstream node floats at condenser
      // pressure) permanently choked at Mach 0.05.
      const isChoked = e.capped;
      e.conn.isChoked = isChoked;
      // Throat Mach as the fraction of critical flow. Dividing ṁ by
      // rho_STAGNATION*A instead would report ~0.5 on a line that is genuinely
      // sonic, because the gas at the throat has expanded: the correct
      // normalization is the critical flux itself, and ṁ/ṁ_choked is exactly
      // the throat Mach number at the sonic limit.
      e.conn.machNumber = e.choke.m_dot_choked > 0
        ? Math.abs(m1) / e.choke.m_dot_choked
        : 0;
      e.conn.debug = {
        flowPhase: e.h.flowPhase,
        rho_flow: e.h.rho_flow,
        dP_driving: e.h.dP_driving,
        dP_friction: e.h.dP_friction,
        dP_net: e.h.dP_driving + e.h.dP_friction,
        dMassFlowRate: (m1 - e.m0) / dt,
        isChoked,
        machNumber: e.conn.machNumber,
      };
    }

    // Residual imbalance c_i * dP_i is the intended remaining net inflow that
    // produces the real pressure change dP_i over dt (identical closure to the
    // correction-only path).
    let maxResidual = 0;
    for (let i = 0; i < n; i++) {
      maxResidual = Math.max(maxResidual, Math.abs(c[i] * dP[i]));
    }

    // Predicted per-step pressure swing, on the sanity guard's own scale:
    // the solve's linear estimate of what checkStateSanity will measure
    // after the step. The scheme governor in rk45 reads it BEFORE the
    // stages run - a step the solve itself expects to swing past the
    // guard's tolerance costs one LU to turn away instead of a full
    // six-stage attempt. Not recorded for corrector-mode solves (their δP
    // is relative to a probe state, not the step start).
    if (!corrector) {
      let maxSwing = 0;
      for (let i = 0; i < n; i++) {
        const scale = Math.max(nodeList[i].fluid.pressure, SANITY_PRESSURE_SCALE_FLOOR);
        const s = Math.abs(dP[i]) / scale;
        if (s > maxSwing) maxSwing = s;
      }
      this.lastPredictedSwing = maxSwing;
      // Diagnostic: the solve's predicted end-of-step pressure change per
      // node, so a probe can compare it with what the EOS actually produced.
      this.lastPredictedDP.clear();
      this.lastComplianceUsed.clear();
      for (let i = 0; i < n; i++) {
        this.lastPredictedDP.set(nodeList[i].id, dP[i]);
        this.lastComplianceUsed.set(nodeList[i].id, c[i]);
      }
      this.lastClosure = lastMatrix
        ? {
          ids: nodeList.slice(0, n).map(nd => nd.id), c: c.slice(0, n), beta: beta.slice(0, n), M: lastMatrix, dP: Float64Array.from(dP),
          gains: dp => {
            const mass = new Float64Array(n), water = new Float64Array(n), energy = new Float64Array(n);
            for (const e of entries) {
              const flow = flowResponse(e, dp);
              // (Water and gas in the shares the donor holds them)
              const donor = state.flowNodes.get(e.donorIsFrom ? e.conn.fromNodeId : e.conn.toNodeId)!.fluid;
              const held = donor.mass + (donor.ncg ? ncgTotalMass(donor.ncg) : 0);
              const wet = held > 0 ? flow * donor.mass / held : 0;
              if (unlike.has(e.conn)) {
                const a = arrives(e), came = a.share * flow;
                for (const [i, sign, isDonor] of [[e.iFrom, -1, e.donorIsFrom], [e.iTo, 1, !e.donorIsFrom]] as const) {
                  if (i < 0) continue;
                  mass[i] += sign * (isDonor ? flow : came);
                  water[i] += sign * (isDonor ? wet : came * (1 - a.gas.y));
                  energy[i] += sign * (isDonor ? flow * e.hDonor : came * a.h);
                }
                continue;
              }
              if (e.iFrom >= 0) { mass[e.iFrom] -= flow; water[e.iFrom] -= wet; energy[e.iFrom] -= flow * e.hDonor; }
              if (e.iTo >= 0) { mass[e.iTo] += flow; water[e.iTo] += wet; energy[e.iTo] += flow * e.hDonor; }
            }
            return { mass, water, energy };
          },
        }
        : null;
    }

    this.lastStatus = {
      ran: true,
      iterations: 1 + (anySeated || anyCapped ? 1 : 0) + (anyChoked || anyStiffened ? 1 : 0),
      converged: true,
      stagnated: false,
      maxImbalance: maxResidual,
      K_max: this.config.K_max,
    };
  }

  /**
   * rho c² of the water in a node, Pa: what a full volume's pressure rises by
   * per unit of its mass added at its own enthalpy. Of saturated water in a
   * node with vapour in it.
   */
  private liquidRhoC2(node: FlowNode): number {
    const coolant = coolantOf(node);
    const f = node.fluid;
    const slopes = f.phase === 'liquid'
      ? coolant.liquidSlopes(nodeWaterSpecificEnergy(node), (node.volume - (f.ncg ? nodeGasVolume(node) : 0)) / f.mass)
      : coolant.liquidSlopes(coolant.saturatedLiquidEnergy(f.temperature), 1 / coolant.saturatedLiquidDensity(f.temperature));
    return softenedStiffness(slopes.rhoC2, this.config.K_max);
  }

  /** How the node's water gives way to the gas pressing on it at P_gas: its
   *  stiffness at its own energy, -v·dP/dv, Pa (see vapourSpace). */
  private liquidGive(node: FlowNode, P_gas: number): number {
    const coolant = coolantOf(node);
    const f = node.fluid;
    if (f.phase === 'liquid') {
      return softenedStiffness(
        coolant.liquidSlopes(nodeWaterSpecificEnergy(node), (node.volume - nodeGasVolume(node)) / f.mass).stiffness, this.config.K_max);
    }
    const v = 1 / (coolant.saturatedLiquidDensity(f.temperature) * (1 + coolant.liquidSqueeze(f.temperature, P_gas)));
    return softenedStiffness(coolant.liquidSlopes(coolant.saturatedLiquidEnergy(f.temperature), v).stiffness, this.config.K_max);
  }

  /**
   * Get phase-appropriate effective bulk modulus for a node.
   *
   * The bulk modulus K = rho * (dP/drho) determines how pressure responds to
   * density changes.
   *
   * For liquid: rho c² at its own energy and density (liquidRhoC2)
   * For two-phase: the exact tangent of the saturated state, K = m·dP/dm for
   *   water arriving at the node's own enthalpy (see twoPhaseTangent)
   * For vapor: gamma*P (ideal gas; also correct for NCG-dominated nodes since
   *   node pressure includes NCG partial pressure)
   *
   * Transitions near the saturation dome blend smoothly to avoid discontinuities.
   */
  private getEffectiveBulkModulus(node: FlowNode, _rho: number): number {
    const coolant = coolantOf(node);
    const phase = node.fluid.phase;
    const T_K = node.fluid.temperature;
    const P = node.fluid.pressure;

    if (phase !== 'liquid' && phase !== 'two-phase') {
      // Vapor / gas space: isentropic ideal-gas bulk modulus K = γ·P of the
      // ACTUAL mixture (steam + NCG), not a fixed steam γ. With the total
      // constant-volume heat capacity C_th = m_w·cv_w + Σn·Cv (the same
      // quantity energyComplianceSlope's β = P/(T·C_th) is built on) and
      // P·V = (m_w·R_w + n·R)·T, the mixture's γ = C_p/C_v = 1 + P·V/(T·C_th),
      // so K = P·(1 + P·V/(T·C_th)) - one expression for pure steam
      // (γ ≈ 1.3), helium (5/3), air (1.4) and any blend, consistent with β.
      // Measured with a hard-coded 1.3 on the Xe-100 helium loop: the solve
      // under-predicted every node's pressure change by the ratio
      // (5/3)/1.3 ≈ 1.28, and at 50 ms steps that mismatch fed a step-scale
      // flip-flop of the whole loop (±100 kg/s, ±3 bar) that the backward-
      // Euler solve would damp if its closure matched the EOS.
      const V = node.volume;
      const m_w = node.fluid.mass;
      const ncg = node.fluid.ncg;
      const nMoles = ncg ? ncgTotalMoles(ncg) : 0;
      const C_th = m_w * coolant.vaporCv(T_K) + (nMoles > 0 ? nMoles * ncgMixtureCv(ncg!, T_K) : 0);
      if (!(C_th > 0) || !(T_K > 0)) {
        throw new Error(
          `[PressureSolver] Cannot form a gas bulk modulus for '${node.id}': ` +
          `C_th=${C_th} J/K (m_w=${m_w} kg, n_ncg=${nMoles} mol), T=${T_K} K, P=${P} Pa`
        );
      }
      return P * (1 + (P * V) / (T_K * C_th));
    }

    // Liquid and two-phase share one continuous treatment across the liquid
    // saturation line. K spans 6-8 orders of magnitude between compressed liquid
    // (~2.2 GPa) and low-pressure, low-quality two-phase (~100 Pa), so the
    // transition must be:
    // - wide enough that a node can't cross it in one timestep's worth of mass
    //   flow (a hair-thin blend lets mass flood into a "soft" barely-two-phase
    //   node, which then punches out into stiff liquid with an MPa-scale jump)
    // - geometric (log-space): a linear blend of values 6 decades apart stays
    //   pinned at the large value for almost the whole zone.
    //
    // BLEND_DISTANCE = 10 mL/kg is ~1% of v_f. In quality terms it covers only
    // x < ~0.001 at typical pressures, so genuinely two-phase nodes (condensers,
    // pressurizers, boiling SG shells) are untouched.
    const K_liquid = this.liquidRhoC2(node);
    // A pipe full of water is as stiff as water however near boiling it is. The
    // blend below is for a node with vapour in it. (Softened by it, a BWR's
    // recirculation lines answered mass and heat with half the pressure.)
    // Gas in it sits in a pocket it squeezes open against the water, and the two
    // give way one behind the other.
    if (phase === 'liquid') {
      const n = node.fluid.ncg ? ncgTotalMoles(node.fluid.ncg) : 0, V_gas = n > 0 ? nodeGasVolume(node) : 0;
      if (!(V_gas > 0)) return K_liquid;
      const P_gas = n * R_GAS * T_K / V_gas;
      return K_liquid / (1 + K_liquid * V_gas / ((node.volume - V_gas) * P_gas));
    }

    // The WATER's (u, v): a pressurizer under nitrogen or a pool under an air
    // blanket carries the gas's n·Cv·T in its internalEnergy, and the dome
    // edge is a property of the water alone.
    const u = nodeWaterSpecificEnergy(node);
    const v = node.volume / node.fluid.mass;
    // distance > 0: liquid side (v < v_f); distance < 0: inside the dome
    const satDist = coolant.distanceToSaturationLine(u, v);

    const BLEND_DISTANCE = 1e4 / coolant.densest; // mL/kg, a hundredth of the liquid
    // blend = 0 -> pure liquid K, blend = 1 -> pure two-phase K
    const blend = Math.min(1, Math.max(0, (BLEND_DISTANCE - satDist.distance) / (2 * BLEND_DISTANCE)));
    if (blend <= 0) return K_liquid;
    // Two-phase: K such that c = rho·V/(K·dt) is exactly the mass (kg) that
    // raises the steam's pressure by 1 Pa when it arrives at the node's own
    // enthalpy. (It was K = P_sat: 3-30x too stiff below 10% quality, where
    // the saturated liquid's heat capacity soaks up the compression, and
    // ~10% too soft above 50%.) The gas's share of the response, if there is
    // gas, is added by gasCushion (Dalton).
    const K_twoPhase = _rho * node.volume * this.twoPhaseTangent(node).steamPerKg;
    // May be NEGATIVE when the vapour space is mostly non-condensable: the
    // caller adds the cushion's share and checks the sum (see the compliance
    // loop). Returned as-is in that case.
    if (blend >= 1) return K_twoPhase;
    // Inside the dome-edge blend zone the geometric mean needs both sides
    // positive. That zone is only ~1% of v_f from the liquid line, i.e.
    // x < ~0.001, where the saturated liquid dominates the response and the
    // steam term is strongly positive - so a non-positive K here is a real
    // anomaly rather than the gas-cushion case above, and is not blended away.
    if (!(K_twoPhase > 0)) {
      throw new Error(
        `[PressureSolver] Node '${node.id}' is ${(100 * blend).toFixed(1)}% of the way ` +
        `across the dome-edge blend (${satDist.distance.toFixed(3)} mL/kg from the ` +
        `saturated-liquid line) and its two-phase bulk modulus is ${K_twoPhase} Pa. ` +
        `Within the blend zone the liquid carries the response and this must be ` +
        `positive; a geometric blend with a non-positive end is undefined. ` +
        `(m=${node.fluid.mass} kg, V=${node.volume} m³, P=${P} Pa, ` +
        `quality=${node.fluid.quality}, K_liquid=${K_liquid} Pa)`
      );
    }
    return Math.exp((1 - blend) * Math.log(K_liquid) + blend * Math.log(K_twoPhase));
  }

  /**
   * How the pressure of a node answers water that fills up its vapour space
   * within the step, whatever gas shares that space and if none does.
   *
   * Filled, the steam in it has condensed: there is water at the node's own
   * energy, which would take up m·v_f, and the n moles of gas have what is left,
   * V_0 (vapourSpace), at P_0 = n·R·T/V_0. dm more takes up its own volume v;
   * the pocket and the water share what is left of that:
   *   n·R·T/(P_0 + x) = V_0 - v·dm + V_liq·x/K
   * a quadratic in the rise x. Its slope is the pocket's stiffness for small
   * dm and the liquid's own once the pocket is gone. With no gas in it the same
   * quadratic is a corner: nothing until the room V_0/v is full, then
   * liquid compression.
   *
   * THE ROW IS A TANGENT, NOT A CHORD (2026-12-24). c = dm/rise, a chord from
   * the origin, was used here once. It has the right pressure at the dm it was
   * drawn for, but that dm came from the soft row, and the re-solve lands far
   * short of it - where the chord says the node is as hard as liquid from the
   * first gram. A pump casing holding half a litre of vapour, 1.5 bar behind
   * it, was let 0.04 kg a step whatever the step's length: seconds to swallow
   * half a kilogram, its pump starved in the meantime, then a surge, over and
   * over. The tangent keeps the room as a mass the node takes for nothing:
   * c·δP = inflow - room.
   */
  private fillingCurve(node: FlowNode, heated: boolean, softBeta = 0): FillingCurve {
    const coolant = coolantOf(node), f = node.fluid, T = f.temperature, moles = f.ncg ? ncgTotalMoles(f.ncg) : 0;
    // A trace of liquid - picograms of salt in a pipe of nitrogen - has no energy of
    // its own beside the gas's, only what rounding left it (it came to 5300 K, and no
    // volume): it is as warm as the gas.
    const warm = coolant.saturatedLiquidEnergy(T);
    const trace = moles > 0 && f.mass * Math.abs(warm) < TRACE_ENERGY * Math.abs(f.internalEnergy);
    const u = trace ? warm : nodeWaterSpecificEnergy(node);
    const v_f = coolant.distanceToSaturationLine(u, node.volume / f.mass).v_f_closest * 1e-6; // m³/kg
    const V_0 = vapourSpace(f.mass * v_f, node.volume, moles, T, coolant, coolant.liquidSaturationTemperature(u));
    const V_liq = node.volume > V_0 ? node.volume - V_0 : f.mass * v_f, v = V_liq / f.mass;
    // (Liquid a hair past its boiling line, with room beside it, is squeezed by nothing)
    const nRT = moles * R_GAS * T, P_0 = nRT > 0 ? nRT / V_0 : Math.max(0, gasPressureBesideLiquid(node));
    const K = this.liquidRhoC2(node), B = V_liq / K;
    const full = v / B;
    const at = (dm: number, dn = 0): { rise: number; slope: number; perMole: number } => {
      const b = V_0 - v * dm + B * P_0, more = P_0 * v * dm + dn * R_GAS * T;
      const disc = Math.sqrt(b * b + 4 * B * more);
      // Two forms of the same root, each free of cancellation on its side
      const rise = b > 0
        ? (2 * more) / (b + disc)
        : (disc - b) / (2 * B);
      // slope = v / (B + nRT/squeezed²), written without the square:
      // gas thins geometrically as it is carried from node to node, and at
      // 1e-280 mol the square underflows to zero and takes the slope with it.
      // (Nothing to squeeze, and not full yet: no slope)
      const squeezed = P_0 + rise;
      const give = squeezed > 0 ? B * squeezed + (P_0 / squeezed) * V_0 + (dn * R_GAS * T) / squeezed : V_0;
      const slope = squeezed > 0 ? (v * squeezed) / give : V_0 > 0 ? 0 : full;
      const perMole = (R_GAS * T) / give;
      if (!(rise >= 0) || !isFinite(rise) || !(slope >= 0) || !isFinite(slope)) {
        throw new Error(
          `[PressureSolver] Invalid response of '${node.id}' to filling: rise=${rise} Pa, slope=${slope} Pa/kg for ` +
          `${dm} kg and ${dn} mol (${moles} mol of gas in ${V_0} m³ at ${P_0} Pa, ${V_liq} m³ of liquid, K=${K} Pa)`
        );
      }
      return { rise, slope, perMole };
    };
    const start = at(0).slope;
    if (!heated) return { at, start, full, swelling: 0, steamBeta: 0 };
    const swelling = this.liquidEnergySlope(node, K) / full;
    // Two-phase, the whole answer to heat is the unblended tangent's. The soft
    // row's is blended with a liquid's at the saturation line, and what the gas
    // adds taken from that left the steam answering heat with a pressure DROP:
    // a pump with 0.1 mol in it rang by a quarter of a bar every step.
    const whole = f.phase === 'two-phase' ? this.twoPhaseTangent(node).beta : softBeta;
    return { at, start, full, swelling, steamBeta: whole - start * swelling };
  }

  private tangentCache = new WeakMap<FlowNode, TwoPhaseTangent>();

  /**
   * Exact tangent pressure response of a saturated node at fixed volume: the
   * partial derivatives of the state function the fluid-state constraint
   * evaluates (solveMixtureState), in closed form.
   *
   * Inside the dome P_steam = P_sat(T), and the water obeys
   *   V = m·(v_f + x·v_fg),   U_w = m·(u_f + x·u_fg),   U = U_w + n·Cv·T
   * (the gas shares the vapour space and the temperature; Dalton). With
   * primes for d/dT along saturation, v' = v_f' + x·v_fg', u' = u_f' + x·u_fg',
   * eliminating dx between the two water equations gives
   *   C·dT = dU + N·dm - Cv·T·dn
   *   C = m·cv2 + n·Cv,   cv2 = u' - u_fg·v'/v_fg,   N = v_f·u_fg/v_fg - u_f
   * cv2 is the two-phase constant-volume heat capacity: sensible heat plus
   * the latent heat of whatever must evaporate to keep the volume filled.
   * N is what a kilogram of water costs at fixed U and V: it condenses
   * v_f/v_fg kg of steam to make room for itself (+u_fg each) and has to be
   * supplied with its own u_f.
   *
   * The gas's partial pressure P_gas = n·R·T/V_gas rides on the vapour space
   * V_gas = V - m·(1-x)·v_f plus what the liquid gives under P_gas (bulk
   * modulus K): R·T·dn + n·R·dT = room·dP_gas + P_gas·dV_free, with
   *   room = V_gas + P_gas·V_liq/K
   *   dV_free = -(v_f·v_g/v_fg)·dm - m·(v'·v_f/v_fg + (1-x)·v_f')·dT
   * (a kilogram arriving at fixed T ends up as v_g/v_fg kg more liquid;
   * heating expands the liquid and moves mass across the phases).
   *
   * So, with a_T = dV_free/dT:
   *   β = (dP/dU)_{m,n}     = (P_sat' + (n·R - P_gas·a_T)/room) / C
   *   (dP/dm)_{U,n}         = β·N + P_gas·v_f·v_g/(v_fg·room)
   *   (dP/dn)_{U,m}         = R·T/room - β·Cv·T
   *
   * WHAT THE CLOSURE NEEDS. The solve's row for a node reads
   *   c·δP = Σ(arrivals) - Σ φ·(departures) + c·β·q·dt,
   *   φ = 1 + (h_drawn - h)·β·c·dt
   * and its energy book bills every arriving kilogram at the node's own
   * bulk enthalpy h. Expanding δP = (dP/dm)·Δm + β·ΔU with that book gives
   * 1/(c·dt) = (dP/dm)_U + h·β: the response to SAME-FLUID injection, which
   * is the isentropic one (for pure water it reduces to K = v·T·P_sat'²/cv2,
   * the homogeneous-equilibrium ρ·c²; the vapour branch's γ·P is the same
   * derivative for a gas). β is the plain constant-(m,V) slope. Returned
   * split by who carries the pressure: steamPerKg = P_sat'·(N + h)/C and
   * cushionPerKg = the P_gas terms, so the liquid-edge blend and the gas
   * cushion keep their separate roles.
   *
   * Saturation derivatives are centred differences of the table accessors
   * over 1 K, as dP_sat/dT always was here; the window stops at the table's
   * ends (the triple point and its top row) the same way.
   *
   * Checked against centred finite differences of solveMixtureState over
   * 0.05-150 bar, x = 0.001-0.99, with and without air: K and β agree to
   * ~0.3% wherever the difference stencil stays inside the dome.
   */
  private twoPhaseTangent(node: FlowNode): TwoPhaseTangent {
    const coolant = coolantOf(node);
    const f = node.fluid;
    const m = f.mass;
    const T = f.temperature;
    const x = f.quality ?? 0;
    const ncg = f.ncg;
    const n = ncg ? ncgTotalMoles(ncg) : 0;
    const hit = this.tangentCache.get(node);
    if (hit && hit.m === m && hit.U === f.internalEnergy && hit.T === T && hit.x === x && hit.n === n
        && hit.P === f.pressure && hit.V === node.volume) {
      return hit;
    }
    const V = node.volume;

    const T_s = Math.min(T, coolant.slopeTop);
    let T_hi = Math.min(T_s + 0.5, coolant.slopeTop);
    let T_lo = T_hi - 1;
    if (T_lo < coolant.triplePoint) { T_lo = coolant.triplePoint; T_hi = coolant.triplePoint + 1; }
    const span = T_hi - T_lo;
    const dPsat = (coolant.saturationPressure(T_hi) - coolant.saturationPressure(T_lo)) / span;
    const vf_hi = 1 / coolant.saturatedLiquidDensity(T_hi), vf_lo = 1 / coolant.saturatedLiquidDensity(T_lo);
    const vg_hi = 1 / coolant.saturatedVaporDensity(T_hi), vg_lo = 1 / coolant.saturatedVaporDensity(T_lo);
    const uf_hi = coolant.saturatedLiquidEnergy(T_hi), uf_lo = coolant.saturatedLiquidEnergy(T_lo);
    const ug_hi = coolant.saturatedVaporEnergy(T_hi), ug_lo = coolant.saturatedVaporEnergy(T_lo);
    const dvf = (vf_hi - vf_lo) / span, dvg = (vg_hi - vg_lo) / span;
    const duf = (uf_hi - uf_lo) / span, dug = (ug_hi - ug_lo) / span;
    const v_f = 1 / coolant.saturatedLiquidDensity(T_s), v_g = 1 / coolant.saturatedVaporDensity(T_s);
    const u_f = coolant.saturatedLiquidEnergy(T_s), u_g = coolant.saturatedVaporEnergy(T_s);
    const v_fg = v_g - v_f, u_fg = u_g - u_f;

    const dv = dvf + x * (dvg - dvf);
    const du = duf + x * (dug - duf);
    const cv2 = du - u_fg * dv / v_fg;
    const N = v_f * u_fg / v_fg - u_f;
    const mGas = ncg ? ncgTotalMass(ncg) : 0;
    const mTot = m + mGas;
    const CvGas = n > 0 ? n * ncgMixtureCv(ncg!, T_s) : 0;
    const C = m * cv2 + CvGas;
    const h = this.referenceEnthalpy(node);

    let gasPerK = 0;   // d(P_gas)/dT at fixed m, n
    let gasPerKg = 0;  // d(P_gas)/dm at fixed T, n
    if (n > 0) {
      const V_gas = nodeGasVolume(node);
      const P_gas = (n * R_GAS * T) / V_gas;
      const K_liq = this.liquidGive(node, P_gas);
      const room = V_gas + (P_gas * (V - V_gas)) / K_liq;
      const a_T = -m * (dv * v_f / v_fg + (1 - x) * dvf);
      gasPerK = (n * R_GAS - P_gas * a_T) / room;
      gasPerKg = (P_gas * v_f * v_g) / (v_fg * room);
    }
    // h is the WATER's enthalpy (referenceEnthalpy, which every consumer of
    // this linearisation shares), so the u_f in N cancels ALGEBRAICALLY:
    //
    //   N + h = (v_f*u_fg/v_fg - u_f) + (u_f + x*u_fg + P*V/m)
    //         =  v_f*u_fg/v_fg + x*u_fg + P*V/m
    //
    // Every term is positive, so the tangent's sign is structural. Written
    // this way rather than as the literal sum because the literal sum
    // subtracts two numbers of order u_f (5.7e5 J/kg) whose difference can be
    // tens of J/kg, throwing away four significant figures for nothing.
    //
    // x*u_fg is the saturation-table reconstruction of the water's energy
    // above saturated liquid, which is the same quantity referenceEnthalpy
    // returns up to table round-off - x was itself derived from the water's
    // (u, v), so the two are consistent by construction.
    const NplusH = v_f * u_fg / v_fg + x * u_fg + (f.pressure * V) / m;

    const beta = (dPsat + gasPerK) / C;
    const steamPerKg = (dPsat * NplusH) / C;
    const cushionPerKg = (gasPerK * NplusH) / C + gasPerKg;
    // WHAT MUST BE POSITIVE, AND WHAT NEED NOT BE. The physical requirements
    // are that heating a saturated node raises its pressure (beta > 0) and
    // that adding its own fluid raises its pressure. The second is the
    // SAME-FLUID injection response of the comment above,
    // (dP/dm)_U + h*beta = steamPerKg + cushionPerKg - the two returned
    // pieces are a split of one quantity by which phase carries the
    // pressure, and only their SUM has to be positive.
    //
    // steamPerKg alone can legitimately be negative, and this is not an
    // edge case to be tolerated but the correct answer. The closure bills
    // every arriving kilogram at the node's BULK enthalpy h (it must, or the
    // pressure response and the energy book would disagree). In a node whose
    // mass is mostly non-condensable, h is far below the water's own
    // enthalpy, so a kilogram arriving "at bulk enthalpy" is COLD relative to
    // the saturated water: it condenses steam and lowers P_sat. Meanwhile it
    // displaces vapour volume and raises the gas partial pressure by more.
    // Net positive, steam part negative.
    //
    // Requiring steamPerKg > 0 rejected exactly that state and killed every
    // Xe-100 DLOFC at ~66 h, in an OTSG tube bundle that had dried to 0.31 kg
    // of water against 199 mol of gas: steam -22.9 Pa/kg, gas +33.8, sum
    // +10.8 - physically fine. See docs/otsg-dryout-tangent-failure.md.
    const samePerKg = steamPerKg + cushionPerKg;
    if (!(C > 0) || !(beta > 0) || !(samePerKg > 0) ||
        !isFinite(steamPerKg) || !isFinite(beta) || !isFinite(cushionPerKg)) {
      throw new Error(
        `[PressureSolver] Invalid two-phase tangent for '${node.id}': dP/dU=${beta} Pa/J, ` +
        `steam dP/dm=${steamPerKg} Pa/kg, gas dP/dm=${cushionPerKg} Pa/kg, ` +
        `same-fluid dP/dm=${samePerKg} Pa/kg ` +
        `(C=${C} J/K, cv2=${cv2} J/kg-K, N=${N} J/kg, h=${h} J/kg, N+h=${N + h} J/kg, ` +
        `dPsat/dT=${dPsat} Pa/K, v_fg=${v_fg} m³/kg, m=${m} kg, n=${n} mol, ` +
        `gas mass fraction=${(1 - m / Math.max(mTot, 1e-300)).toPrecision(4)}, ` +
        `T=${T} K, x=${x}, phase=${f.phase}) - ` +
        `heating a saturated node (dP/dU), or adding its own fluid to it ` +
        `(same-fluid dP/dm), must raise its pressure. Note the steam and gas ` +
        `pieces are a split of the latter and need not each be positive.`
      );
    }
    const out: TwoPhaseTangent = {
      beta, steamPerKg, cushionPerKg, gasShare: CvGas / C, m, U: f.internalEnergy, T, x, n, P: f.pressure, V,
    };
    this.tangentCache.set(node, out);
    return out;
  }

  /**
   * The gas cushion over a condensed phase, as the implicit closure sees it.
   *
   * getEffectiveBulkModulus prices a two-phase node at the STEAM's response:
   * water arriving compresses the vapour space, the steam there condenses,
   * and the pressure is held by the evaporation buffer. Gas does not condense. With
   * n moles of it sharing the vapour space, the gas's partial pressure
   * P_gas = n·R·T/V_gas rises as the space shrinks, on top of the steam's
   * response (Dalton: the pressures add). A spent-fuel pool under a 278 m³
   * air blanket answers 0.34 Pa per kg of water, 70x stiffer than the steam
   * buffer's 0.005, and 318 Pa per kg of air, 60,000x stiffer. Priced at the
   * buffer, its vent flow overshot every step at dt = 1 s and flipped sign
   * the next - a period-2 flip of the pool (±7 kPa, ±44 kg/s) that a
   * consistent backward-Euler closure damps at any step.
   *
   * With the liquid giving way at its bulk modulus K:
   *   R·T·dn + n·R·dT = D·dP_gas + P_gas·dV_free,   D = V_gas + P_gas·V_liq/K
   * so both the water and the gas act on the same room D. The water's
   * response (perKgWater) is the gas share of the exact same-fluid tangent
   * (twoPhaseTangent.cushionPerKg: the squeeze v_f·v_g/v_fg·P_gas/D plus
   * what the temperature rise does to P_gas). It vanishes with the gas, so
   * a pure steam-water node is untouched. The gas's response at fixed
   * temperature is dP/dn = R·T/D, which stays finite (the first moles of
   * air into a steam space raise its pressure by their partial pressure);
   * betaT and hBeta carry the two temperature terms a mole of gas brings
   * (it takes Cv·T into its own heat capacity, and arrives with the bulk
   * enthalpy) for the species weight in solveImplicit. Everything fades
   * across the same dome-edge zone as the bulk modulus while there is vapour.
   *
   * Null for a vapour node (γ·P is already the mixture's own response) and
   * for a node with no vapour space.
   */
  private gasCushion(node: FlowNode): {
    blend: number; perKgWater: number; perMoleGas: number; betaT: number; hBeta: number;
  } | null {
    const coolant = coolantOf(node), phase = node.fluid.phase;
    if (phase !== 'liquid' && phase !== 'two-phase') return null;
    const V_gas = nodeGasVolume(node);
    if (phase === 'liquid') {
      // The pocket's give is in the bulk modulus (getEffectiveBulkModulus);
      // what is left to say is how it answers gas. With none in it yet it
      // answers the first as it does the next (taken for water until there was
      // some, 1e-20 mol halved the flow into a pump from a pipe with gas in it).
      const T = node.fluid.temperature, P_gas = gasPressureBesideLiquid(node);
      const room = V_gas + P_gas * (node.volume - V_gas) / this.liquidGive(node, P_gas);
      const { beta } = this.energyComplianceSlope(node);
      return { blend: 1, perKgWater: 0, perMoleGas: R_GAS * T / room, betaT: beta * T, hBeta: beta * this.referenceEnthalpy(node) };
    }
    if (!(V_gas > 0)) return null;
    const m_w = node.fluid.mass;
    const satDist = coolant.distanceToSaturationLine(node.fluid.internalEnergy / m_w, node.volume / m_w);
    const BLEND_DISTANCE = 1e4 / coolant.densest; // mL/kg - the bulk modulus's dome-edge zone, a hundredth of the liquid
    const blend = Math.min(1, Math.max(0, (BLEND_DISTANCE - satDist.distance) / (2 * BLEND_DISTANCE)));
    if (!(blend > 0)) return null;
    const T = node.fluid.temperature;
    const n = node.fluid.ncg ? ncgTotalMoles(node.fluid.ncg) : 0;
    const P_gas = (n * R_GAS * T) / V_gas;
    const V_liq = node.volume - V_gas;
    const K_liq = this.liquidGive(node, P_gas);
    const room = V_gas + (P_gas * V_liq) / K_liq;
    const tangent = this.twoPhaseTangent(node);
    const perKgWater = blend * tangent.cushionPerKg;
    const perMoleGas = (R_GAS * T) / room;
    // perKgWater is the GAS SHARE of the same-fluid injection response, not a
    // response in its own right, so it is not required to be positive - only
    // finite. The physical requirement is on the sum, steamPerKg +
    // cushionPerKg, which the compliance loop checks on the combined c[i]
    // after this cushion goes in (see the throw next to `answers mass with a
    // pressure DROP`). This is the same mistake docs/otsg-dryout-tangent-
    // failure.md §9.3 found in twoPhaseTangent, left standing here.
    //
    // The share is negative whenever heating the node GROWS its free volume,
    // i.e. a_T = dV_free/dT > 0, because the gas partial pressure then falls
    // with temperature. That is the ordinary state of a nearly-dry node: at
    // high quality the vapour's specific volume contracts with temperature
    // much faster than the liquid's expands (at 624 K, dv_g/dT = -1.9e-4
    // against dv_f/dT = +1.3e-5 m³/kg-K), so dv/dT is negative and a_T
    // positive. Requiring perKgWater >= 0 rejected exactly that and killed an
    // Xe-100 SGTR in an MSIV body holding 29.7 kg of water at x = 0.9989 with
    // a picomole of gas over it: cushion -1.8e-11 Pa/kg against steam
    // +4.96e5, sum +4.96e5 - a node whose pressure response is as healthy as
    // it gets, refused over a term 16 orders of magnitude below the answer.
    if (!isFinite(perKgWater) || !(perMoleGas > 0) || !isFinite(perMoleGas)) {
      throw new Error(
        `[PressureSolver] Invalid gas cushion for '${node.id}': dP/dm_w=${perKgWater} Pa/kg, ` +
        `dP/dn=${perMoleGas} Pa/mol (V_gas=${V_gas} m³, V_liq=${V_liq} m³, n=${n} mol, T=${T} K) - ` +
        `these must be finite and the gas stiffness positive. Note dP/dm_w is the gas ` +
        `share of the same-fluid response and MAY be negative; only its sum with the ` +
        `steam share must be positive, and the compliance loop checks that.`
      );
    }
    return {
      blend, perKgWater, perMoleGas,
      betaT: tangent.beta * T, hBeta: tangent.beta * this.referenceEnthalpy(node),
    };
  }

  /**
   * dP/dU of a node full of liquid, Pa/J: heated, it expands against its own
   * stiffness K. K is the one the node's row is written with, so that the mass
   * the heat drives out, c·β·q, is the same however soft the dome-edge blend
   * has that row.
   *
   * For liquid it is read off the water properties, over the hundredth of a
   * degree on the side where water expands (warmer, or cooler below 4 °C), so
   * that a full pipe stays full. A node with vapour in it that is priced as full
   * (one that fills within the step) has no such slope to read, and gets the
   * one its liquid will have on the saturation line. There P follows P_sat(T)
   * while u and v follow u_f and v_f, and K = -v·(∂P/∂v)_u + P·v·(∂P/∂u)_v, so
   *   (∂P/∂u)_v = (K·α + dP_sat/dT) / (c_sat + P·v·α),
   * with α and c_sat along the line. The two meet there.
   *
   * (It was K·α/4186: a third too steep at 290 °C, so a PWR's loop was expected
   * to rise tens of kPa further than it did each step it warmed, was drained to
   * match, and ran up to half a percent off in power.)
   *
   * It is small beside the flows, but a full casing has no other give: a
   * condensate pump warming by half a degree a second gains 4 bar a second, and
   * with that left out it ended every step high by as much as the step was
   * long - 0.33 bar at 10 ms steps, 1.2 bar at 500. (Left out until 2026-12-28
   * because q then carried several MW that were not there, which through this
   * slope became bars of jitter; q now comes from the heat sources themselves.)
   */
  private liquidEnergySlope(node: FlowNode, K: number): number {
    const coolant = coolantOf(node);
    const T = node.fluid.temperature, m = node.fluid.mass;
    const K_liq = this.liquidRhoC2(node);
    if (node.fluid.phase === 'liquid') {
      const U = nodeWaterSpecificEnergy(node) * m, dU = Math.sign(coolant.liquidThermalExpansivity(T)) * m * 40;
      const V = node.volume - (node.fluid.ncg ? nodeGasVolume(node) : 0);
      const slope = (coolant.calculateState(m, U + dU, V).pressure - coolant.calculateState(m, U, V).pressure) / dU;
      return slope * K / K_liq;
    }
    const T_s = Math.min(T, coolant.slopeCentreTop), v = 1 / coolant.saturatedLiquidDensity(T_s), alpha = coolant.liquidThermalExpansivity(T_s);
    const slope = (K_liq * alpha + (coolant.saturationPressure(T_s + 0.5) - coolant.saturationPressure(T_s - 0.5)))
      / (m * (coolant.liquidHeatPerDegree(T_s) + coolant.saturationPressure(T_s) * v * alpha));
    return slope * K / K_liq;
  }

  /**
   * Energy compliance β = ∂P/∂U at constant (m, V), in Pa per J.
   *
   * This is the pressure response to energy deposited WITHOUT mass change -
   * the lever arm the energy-coupled closure multiplies by each flow's
   * enthalpy anomaly. Same regime structure (and dome-edge blending) as
   * getEffectiveBulkModulus:
   *
   * - Vapor / gas space: about P/(T·C_th), with C_th the total
   *   constant-volume heat capacity (steam + NCG), which is what it is for an
   *   ideal gas; read off the properties, since steam at pressure is not one. Tiny inventory → tiny
   *   C_th → large β: exactly the near-empty nodes whose P rides on T.
   * - Two-phase: the exact tangent of the saturated state (twoPhaseTangent):
   *   P = P_sat(T) + P_gas, and dT/dU is set by the two-phase constant-volume
   *   heat capacity m·cv2 + n·Cv, which INCLUDES the evaporation buffer -
   *   raising T at fixed volume means evaporating into the vapour space at
   *   u_fg a kilogram. A node with plenty of liquid and vapor space is
   *   strongly buffered (β small); once dried past the dome it lands in the
   *   vapor branch above.
   * - Ice + vapour (below the triple point): the same idea with an ideal-gas
   *   vapour space, dm_v = d(P_sat·V_vap/(R_w·T))/dT - the tables' dome
   *   stops at the triple point, so there is no exact tangent to take.
   * - Liquid: thermal expansion against the bulk stiffness. Negative
   *   below the ~4 °C density maximum - physical, so no floor. See liquidEnergySlope.
   *
   * gasShare is the share of the heat capacity that is gas, liquidShare the
   * share of β that is a full liquid's: both say how much of an arrival's
   * enthalpy the pressure answers in proportion.
   */
  private energyComplianceSlope(node: FlowNode): { beta: number; gasShare: number; liquidShare: number } {
    const coolant = coolantOf(node);
    const T = node.fluid.temperature;
    const V = node.volume;
    const m_w = node.fluid.mass;
    const ncg = node.fluid.ncg;
    const nMoles = ncg ? ncgTotalMoles(ncg) : 0;
    const CvGas = nMoles > 0 ? nMoles * ncgMixtureCv(ncg!, node.fluid.temperature) : 0; // J/K
    const phase = node.fluid.phase;

    // A node with ICE in it is a condensed/vapour EQUILIBRIUM just as much as
    // a two-phase node is - heating it sublimes frost at nearly constant
    // temperature, so its dP/dU is set by dP_sub/dT and the latent heat, not
    // by the gas heat capacity. It reports phase 'vapor' (the aerosol
    // convention), so test the ice fraction as well as the phase, and let the
    // one saturated formula below cover both.
    const iceFrac = node.fluid.iceFraction ?? 0;
    if (phase !== 'liquid' && phase !== 'two-phase' && !(iceFrac > 0)) {
      // The steam's part off the water properties: at 70 bar it takes 2.6
      // kJ/kg-K to warm, not the 1.5 of thin steam, and its pressure rises
      // more than in proportion to T.
      const more = 0.1 * (m_w * coolant.vaporCv(T) + CvGas);   // J, about 0.1 K
      const warmer = solveMixtureState(m_w, node.fluid.internalEnergy + more, V, ncg, T, coolant);
      const cooler = solveMixtureState(m_w, node.fluid.internalEnergy, V, ncg, T, coolant);
      const C_th = more / (warmer.temperature - cooler.temperature);
      // (The share of a gas with a trace of steam in it can round past one)
      return { beta: (warmer.pressure - cooler.pressure) / more, gasShare: Math.min(1, CvGas / C_th), liquidShare: 0 };
    }

    if (!(iceFrac > 0)) {
      // Liquid or liquid + vapour. The liquid's slope gives
      // way to the two-phase one linearly across the bulk modulus's dome-edge
      // zone.
      if (phase === 'liquid') {   // see getEffectiveBulkModulus
        const K = this.liquidRhoC2(node), full = this.liquidEnergySlope(node, K);
        if (!(nMoles > 0)) return { beta: full, gasShare: 0, liquidShare: 1 };
        // The water, and the pocket, expand against what the two give together;
        // the vapour pressure, which follows the saturated water of the same
        // energy, comes on top whatever they give.
        const V_gas = nodeGasVolume(node), V_l = V - V_gas, P_gas = nMoles * R_GAS * T / V_gas;
        const u = nodeWaterSpecificEnergy(node), T_s = Math.min(coolant.liquidSaturationTemperature(u), coolant.slopeCentreTop);
        const Ku = this.liquidGive(node, P_gas), together = 1 / (1 + Ku * V_gas / (V_l * P_gas));
        const C_w = m_w * coolant.liquidSlopes(u, V / m_w).cv, C = C_w + CvGas;
        const vapour = (coolant.saturationPressure(T_s + 0.5) - coolant.saturationPressure(T_s - 0.5)) / (m_w * coolant.liquidHeatPerDegree(T_s));
        const beta = (C_w * (full * together + vapour * (1 - together)) + Ku * together * V_gas / (V_l * T)) / C;
        return { beta, gasShare: CvGas / C, liquidShare: 1 };
      }
      const sd = coolant.distanceToSaturationLine(node.fluid.internalEnergy / m_w, V / m_w);
      const BLEND = 1e4 / coolant.densest; // mL/kg, a hundredth of the liquid
      const bl = Math.min(1, Math.max(0, (BLEND - sd.distance) / (2 * BLEND)));
      const liquid = bl < 1 ? (1 - bl) * this.liquidEnergySlope(node, this.getEffectiveBulkModulus(node, m_w / V)) : 0;
      if (!(bl > 0)) return { beta: liquid, gasShare: 0, liquidShare: 1 };
      const tangent = this.twoPhaseTangent(node);
      return { beta: bl * tangent.beta + liquid, gasShare: tangent.gasShare, liquidShare: 1 - bl };
    }

    // ICE-BEARING NODE from here on.
    // Saturation-table evaluations stay inside the TABLE's top (a two-phase
    // node cannot exist above it anyway - it is a whisker below the critical
    // point). There is no lower bound any more: the equilibrium line continues
    // onto the SUBLIMATION curve below the triple point, and every accessor
    // used here (saturationPressure, saturatedLiquidDensity, latentInternalEnergy)
    // follows it. The old floor `Math.max(T, 273.16)` made a frost node's
    // compliance be evaluated at the triple point, which reports a pressure
    // slope 340x too small at 217 K and 611 Pa of phantom vapour pressure.
    const T_s = Math.min(T, coolant.slopeTop);
    const T_hi = Math.min(T_s + 0.5, coolant.slopeTop);
    const T_lo = T_hi - 1;

    // Condensed + vapour branch (liquid-vapour above the triple point,
    // ice-vapour below it; on the triple line itself, both at once).
    const dPsat_dT = (coolant.saturationPressure(T_hi) - coolant.saturationPressure(T_lo)) / (T_hi - T_lo);
    // quality is the NON-liquid fraction, so the vapour is what is left after
    // the ice comes out of it. Above the triple point iceFrac is 0 and this is
    // the old expression exactly.
    const x = node.fluid.quality ?? 0;
    const m_v = m_w * Math.max(0, x - iceFrac);
    const m_ice = m_w * iceFrac;
    const m_l = m_w - m_v - m_ice;
    requireWater(node, 'frost in a gas space');
    const R_WATER = 461.5; // J/(kg·K)
    // Volume the vapour actually has: whatever the condensed phases - liquid
    // at rho_f, ice at rho_ice - are not occupying. saturatedLiquidDensity
    // returns the ICE density below the triple point, which is why the two
    // terms can share one accessor.
    const rho_condensed = coolant.saturatedLiquidDensity(T_s);
    const V_vap = Math.max(0, V - (m_l + m_ice) / rho_condensed);
    const dmv_dT = (dPsat_dT * V_vap) / (R_WATER * T_s) - m_v / T_s;
    const C_eff =
      m_l * coolant.liquidCv(T_s) + m_v * coolant.vaporCv(T_s) + m_ice * coolant.solidCv(T_s)
      + dmv_dT * coolant.latentInternalEnergy(T_s) + CvGas;
    if (!(C_eff > 0)) {
      throw new Error(
        `[PressureSolver] Non-positive two-phase heat capacity for '${node.id}': ` +
        `C_eff=${C_eff} J/K (m_l=${m_l}, m_v=${m_v}, m_ice=${m_ice}, dmv_dT=${dmv_dT}, ` +
        `V_vap=${V_vap}, T=${T} K, x=${x}) - heating a two-phase node must raise its pressure`
      );
    }
    // The gas's dP/dT is over the room it has (the vapour space, including
    // any pocket it has squeezed open), not the node
    const b_twoPhase = (dPsat_dT + (nMoles * R_GAS) / (nMoles > 0 ? nodeGasVolume(node) : V)) / C_eff;

    // Blended from zero across the same dome-edge zone as the bulk modulus.
    const u = node.fluid.internalEnergy / m_w;
    const v = V / m_w;
    const satDist = coolant.distanceToSaturationLine(u, v);
    const BLEND_DISTANCE = 1e4 / coolant.densest; // mL/kg, a hundredth of the liquid
    const blend = Math.min(1, Math.max(0, (BLEND_DISTANCE - satDist.distance) / (2 * BLEND_DISTANCE)));
    return { beta: blend * b_twoPhase, gasShare: CvGas / C_eff, liquidShare: 0 };
  }

  /**
   * Bulk specific enthalpy of a node's whole inventory (water + NCG),
   * h = (U + P·V) / m_total. The reference against which the energy-coupled
   * closure measures each flow's enthalpy anomaly: transporting fluid at
   * exactly this enthalpy is the same-fluid advection the mass compliance
   * already models, so its anomaly weight is zero.
   */
  private bulkEnthalpy(node: FlowNode): number {
    const m_tot = node.fluid.mass + (node.fluid.ncg ? ncgTotalMass(node.fluid.ncg) : 0);
    return (node.fluid.internalEnergy + node.fluid.pressure * node.volume) / m_tot;
  }

  /**
   * The enthalpy the closure prices a node's own arrivals at - the single
   * linearisation reference that the compliance diagonal, the `φ` departure
   * weights and the EOS-secant energy transport must all share.
   *
   * WHY THIS IS A CHOICE AND NOT A CONSTANT. The solve's row reads
   * `c·δP = Σ(arrivals) - Σ φ·(departures)` with
   * `φ = 1 + (h_drawn - h_ref)·β·c·dt`, so `c` is built as if every arrival
   * came at `h_ref` and `φ` corrects whatever difference the real donor has.
   * To first order the total is independent of `h_ref`; what it changes is
   * how the response is SPLIT between the diagonal and the correction. Any
   * reference is admissible provided every consumer uses the same one.
   *
   * WHY IT IS THE WATER'S, NOT THE MIXTURE'S. The diagonal of a liquid or
   * two-phase node prices WATER arriving (gas arrivals are priced separately
   * through `cushionPerMole`, and the gas heat-capacity share `θ` already
   * routes the gas part of an arrival to the donor's enthalpy). Pricing water
   * arrivals at a water+gas mixture average is a basis mismatch, and in a
   * node whose mass is mostly non-condensable it is a severe one: an OTSG
   * bundle dried to 0.31 kg of water under 199 mol of gas read a reference of
   * 5.70e5 J/kg where its own saturated steam was at 2.73e6. The diagonal
   * then prices arriving water as if it were COLD water, which condenses
   * steam and drops the pressure - a negative self-response, which cannot go
   * on the diagonal of `diag(c) + L(D)` without destroying the positive
   * definiteness that makes the direct solve unconditionally succeed. Every
   * Xe-100 DLOFC died on it at ~66 h, and the `φ` correction needed to undo
   * it was large enough to show up as a 350x ramp in step rejections long
   * before the throw. See docs/otsg-dryout-tangent-failure.md.
   *
   * With the water's own enthalpy the group the tangent needs collapses to
   *   N + h = v_f·u_fg/v_fg + x·u_fg + P·V/m
   * every term positive, no large cancellation, and the diagonal's sign is
   * structural rather than something to check afterwards.
   *
   * A node with no water, or one whose compliance is the gas mixture's own
   * γ·P response (vapour phase), is priced at the mixture enthalpy as before:
   * there the diagonal really is pricing the mixture.
   */
  private referenceEnthalpy(node: FlowNode): number {
    const f = node.fluid;
    const pricesWater = (f.phase === 'liquid' || f.phase === 'two-phase') && f.mass > 0;
    if (!pricesWater) return this.bulkEnthalpy(node);
    // v is the node volume over the WATER mass, the same convention
    // getEffectiveBulkModulus uses for the dome test.
    return nodeWaterSpecificEnergy(node) + (f.pressure * node.volume) / f.mass;
  }

  /**
   * Specific enthalpy a connection transports per kg of mixture flow, from
   * the donor node's flowing phase - the closure-weight counterpart of the
   * advection operator's donor-cell upwinding. Separated draws from a
   * two-phase donor matter: a vapor draw removes h_g (boil-off cooling of
   * the remnant), a liquid draw removes h_f and leaves the NCG behind.
   */
  /** Donor enthalpy blended over the draw composition's mass weights -
   *  a finite opening crossfades between zone prices instead of stepping. */
  private blendedDonorEnthalpy(node: FlowNode, comp: DrawComposition): number {
    return (comp.wLiquid > 0 ? comp.wLiquid * this.donorEnthalpy(node, 'liquid', comp) : 0)
      + (comp.wMixture > 0 ? comp.wMixture * this.donorEnthalpy(node, 'mixture', comp) : 0)
      + (comp.wVapor > 0 ? comp.wVapor * this.donorEnthalpy(node, 'vapor', comp) : 0);
  }

  private donorEnthalpy(
    node: FlowNode, flowPhase: 'liquid' | 'vapor' | 'mixture', comp: DrawComposition,
  ): number {
    // The transport operator's own pricing (zoneDrawEnthalpy), per kg of
    // everything the zone delivers - so the closure weighs each flow at
    // exactly the enthalpy the advection will move. For a whole-inventory
    // draw this IS bulkEnthalpy, (U + P*V) / m_total, by construction.
    return zoneDrawEnthalpy(node, flowPhase, comp);
  }

  /**
   * Flow response of a connection to virtual pressure corrections (kg/s per Pa),
   * from the same momentum equation FlowMomentumRateOperator integrates:
   *
   *   d(mdot)/dt = (A / (rho*L)) * (dP_driving + dP_friction(mdot))
   *
   * Implicit over dt with the resistance linearized around the current flow:
   *
   *   D = G0 / (1 + G0 * d(resisting pressure)/d(mdot)),  G0 = dt*A/(rho*L)
   *
   * Returns 0 for connections that cannot respond (closed valves, held check
   * valves) so they drop out of the correction network entirely.
   */
  private flowConductance(
    state: SimulationState,
    conn: FlowConnection,
    fromNode: FlowNode,
    toNode: FlowNode,
    dt: number
  ): number {
    // Closed valve: no flow response
    const valve = this.findValveOnConnection(state, conn.id);
    if (valve && valve.position < 0.01) return 0;

    // Check valve currently holding (no forward flow): treat as closed.
    // FlowDynamicsConstraintOperator zeroes reverse flow through check valves,
    // so a non-positive flow means the valve is shut.
    // Check valves are keyed by component id with connectedFlowPath naming the
    // guarded connection (matching findCheckValveForConnection in rate-operators).
    let checkValve: { crackingPressure: number } | undefined;
    if (state.components.checkValves) {
      for (const [, cv] of state.components.checkValves) {
        if (cv.connectedFlowPath === conn.id) { checkValve = cv; break; }
      }
      checkValve = checkValve ?? state.components.checkValves.get(conn.id);
    }
    if (checkValve && conn.massFlowRate <= 0) return 0;

    // Governor valve on turbine inlet (mirrors FlowMomentumRateOperator)
    const governorValve = governorPositionFor(state, conn, toNode);
    if (governorValve !== undefined && governorValve < 0.01) return 0;

    const A = conn.flowArea || 0.1;
    const L = connectionInertiaLength(conn);

    // Upstream density by current flow direction (total mass including NCG)
    const upstream = conn.massFlowRate >= 0 ? fromNode : toNode;
    const ncgMass = upstream.fluid.ncg ? ncgTotalMass(upstream.fluid.ncg) : 0;
    const rho = (upstream.fluid.mass + ncgMass) / upstream.volume;
    if (!isFinite(rho) || rho <= 0) return 0;

    // The resistance slope comes from the SHARED hydraulics model rather than
    // being re-derived here. This routine used to carry its own copy of the
    // K-factor assembly - the missing-K default, the throttling, the pumps'
    // reverse block - which is exactly the kind of duplicate that drifts:
    // with wall friction now Reynolds-dependent there is no constant K to
    // copy, and a second opinion about the resistance would mean the
    // correction network damped flows the momentum equation does not.
    const resistanceSlope = computeConnectionHydraulics(
      state, conn, fromNode, toNode).resistanceSlope;

    // NOTE: this legacy (non-implicitMomentum) path normalizes G0 as
    // dt*A/(rho*L) where the momentum equation in mass-flow form gives
    // dt*A/L. The extra 1/rho is left alone here: it cancels out of the
    // damping ratio below, and this branch is only reached when the implicit
    // momentum solve is switched off.
    const G0 = (dt * A) / (rho * L);
    const damping = 1 + G0 * resistanceSlope;

    return G0 / damping;
  }

  /**
   * Find a valve connected to the given flow path.
   */
  private findValveOnConnection(
    state: SimulationState,
    connId: string
  ): { position: number } | undefined {
    for (const [, valve] of state.components.valves) {
      if (valve.connectedFlowPath === connId) {
        return valve;
      }
    }
    return undefined;
  }

}

/**
 * Solve M*x = b via Gaussian elimination with partial pivoting.
 * M is n x n row-major and is destroyed in the process; b is destroyed too.
 */
/** Inverse of a matrix of a few rows (Gauss-Jordan, pivoting). */
function invertSmall(M: number[][], what: () => string): number[][] {
  const n = M.length, A = M.map((row, i) => [...row, ...row.map((_, k) => (k === i ? 1 : 0))]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    if (!(Math.abs(A[p][c]) > 0) || !isFinite(A[p][c])) {
      throw new Error(`[PressureSolver] The momentum of ${what()} cannot be solved together: pivot ${A[p][c]} in row ${c}`);
    }
    [A[c], A[p]] = [A[p], A[c]];
    const pivot = A[c][c];
    A[c] = A[c].map(v => v / pivot);
    for (let r = 0; r < n; r++) if (r !== c) { const f = A[r][c]; A[r] = A[r].map((v, k) => v - f * A[c][k]); }
  }
  return A.map(row => row.slice(n));
}

/**
 * Multi-RHS variant of solveLinearSystem: one elimination, every column
 * back-solved. The implicit advection pass solves the same transport matrix
 * for each gas species plus the energy, and factoring per quantity would
 * pay the O(n^3) cost k+1 times for identical arithmetic.
 */
function solveLinearSystemMulti(A: Float64Array, rhs: Float64Array[], n: number): Float64Array[] {
  const M = A; // consumed - callers build A fresh
  const bs = rhs;
  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let pivotMag = Math.abs(M[col * n + col]);
    for (let row = col + 1; row < n; row++) {
      const mag = Math.abs(M[row * n + col]);
      if (mag > pivotMag) { pivotMag = mag; pivotRow = row; }
    }
    if (pivotMag === 0 || !isFinite(pivotMag)) {
      throw new Error(
        `[ImplicitAdvection] Singular or non-finite transport matrix at column ${col}`
      );
    }
    if (pivotRow !== col) {
      for (let k = col; k < n; k++) {
        const tmp = M[col * n + k];
        M[col * n + k] = M[pivotRow * n + k];
        M[pivotRow * n + k] = tmp;
      }
      for (const b of bs) {
        const tmpB = b[col];
        b[col] = b[pivotRow];
        b[pivotRow] = tmpB;
      }
    }
    const pivot = M[col * n + col];
    for (let row = col + 1; row < n; row++) {
      const factor = M[row * n + col] / pivot;
      if (factor === 0) continue;
      M[row * n + col] = 0;
      for (let k = col + 1; k < n; k++) {
        M[row * n + k] -= factor * M[col * n + k];
      }
      for (const b of bs) b[row] -= factor * b[col];
    }
  }
  const out: Float64Array[] = [];
  for (const b of bs) {
    const x = new Float64Array(n);
    for (let row = n - 1; row >= 0; row--) {
      let sum = b[row];
      for (let k = row + 1; k < n; k++) sum -= M[row * n + k] * x[k];
      x[row] = sum / M[row * n + row];
    }
    out.push(x);
  }
  return out;
}

function solveLinearSystem(M: Float64Array, b: Float64Array, n: number): Float64Array {
  for (let col = 0; col < n; col++) {
    // Partial pivot
    let pivotRow = col;
    let pivotMag = Math.abs(M[col * n + col]);
    for (let row = col + 1; row < n; row++) {
      const mag = Math.abs(M[row * n + col]);
      if (mag > pivotMag) {
        pivotMag = mag;
        pivotRow = row;
      }
    }
    if (pivotMag === 0 || !isFinite(pivotMag)) {
      throw new Error(
        `[PressureSolver] Singular or non-finite system at column ${col} - ` +
        `flow network state is inconsistent`
      );
    }
    if (pivotRow !== col) {
      for (let k = col; k < n; k++) {
        const tmp = M[col * n + k];
        M[col * n + k] = M[pivotRow * n + k];
        M[pivotRow * n + k] = tmp;
      }
      const tmpB = b[col];
      b[col] = b[pivotRow];
      b[pivotRow] = tmpB;
    }

    // Eliminate below
    const pivot = M[col * n + col];
    for (let row = col + 1; row < n; row++) {
      const factor = M[row * n + col] / pivot;
      if (factor === 0) continue;
      M[row * n + col] = 0;
      for (let k = col + 1; k < n; k++) {
        M[row * n + k] -= factor * M[col * n + k];
      }
      b[row] -= factor * b[col];
    }
  }

  // Back substitution
  const x = new Float64Array(n);
  for (let row = n - 1; row >= 0; row--) {
    let sum = b[row];
    for (let k = row + 1; k < n; k++) {
      sum -= M[row * n + k] * x[k];
    }
    x[row] = sum / M[row * n + row];
  }
  return x;
}
