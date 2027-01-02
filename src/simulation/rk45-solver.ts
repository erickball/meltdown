import { pumpDriven } from './operators/pump-curve';
import { BOOTH_GAP, FP_SPECIES, type FpMoles } from './fission-products';
import { addGasFlow, averageState, flushes, outEnthalpy, outGasShare, outLines } from './operators/flushed-node';
import { fireDueScenarioEvents } from './scenario';
import { applyStiffConvection, clearStiffConvection, withBoilingNow } from './operators/stiff-convection';
import { clearStarvedOxidant, feedStarvedMetal, planStarvedOxidant } from './operators/starved-oxidant';
/**
 * RK45 Solver with Embedded Error Estimation
 *
 * Implements the Dormand-Prince method (DOPRI5) which is a 5th order
 * Runge-Kutta method with embedded 4th order error estimation.
 *
 * Key advantages over forward Euler:
 * - Automatic timestep control based on local error
 * - Higher order accuracy (5th vs 1st)
 * - No need for heuristic stability limits
 *
 * Architecture:
 * - RateOperators compute derivatives (dm/dt, dU/dt, dT/dt, etc.)
 * - ConstraintOperators enforce algebraic constraints (thermodynamic consistency)
 * - Solver combines rates using RK45 and adjusts timestep based on error
 */

import { SimulationState, type FlowNode, type SpillBed, SolverMetrics, ErrorContributor, PressureSolverConfig, DEFAULT_PRESSURE_SOLVER_CONFIG, SANITY_PRESSURE_TOLERANCE, SANITY_PRESSURE_SCALE_FLOOR, AtmosphereRelease, NodeRateRecord, BoilingDuty } from './types';
import { cloneSimulationState } from './solver';
import { PressureSolver, type ClosureErrorDetail, type Misplaced } from './operators/pressure-solver';
import { stampStiffOtsgTubes, completeStiffOtsgTubes } from './operators/otsg-operator';
import { type GasComposition, ALL_GAS_SPECIES, emptyGasComposition, totalMass as ncgTotalMass, totalMoles as ncgTotalMoles, mixtureEnergy as ncgMixtureEnergy } from './gas-properties';
import { coolantOf, LiquidsMeet, type Coolant } from './coolant';
import { nodeWaterSpecificEnergy, updateLineColumns } from './operators/connection-hydraulics';
import { exchangeLegs } from './operators/exchange-flow';
import { addSpill } from './operators/spill-bed';
import { updatePhaseTraffic } from './operators/phase-traffic';
import { addStuff, type Stuff } from './two-region';
import { addReleaseBooks, type ReleaseBooks } from './release-log';
import { shareWithUpper } from './operators/vessel-layers';

/** An error a constraint finds in a step. `allowance` is how many times
 *  closureTol it may be (one if not given). */
export interface StepError { id: string; relative: number; allowance?: number }

/** How far short of its predicted pressure a step may leave a node full of salt
 *  or metal, as a share of what it had (measureClosureError's strain). */
const STRAIN_ALLOWED = 0.5;

/** What the kinetics' stepError answers under. */
export const REACTOR_POWER = 'reactor power';

/**
 * Internal energy (J) of a node's non-condensible gas at the coldest
 * temperature the liquid's model admits: the gas's share of the node's energy floor.
 */
function gasEnergyFloor(ncg: GasComposition | undefined, coolant: Coolant): number {
  if (!ncg) return 0;
  const n = ncgTotalMoles(ncg);
  return n > 0 ? ncgMixtureEnergy(ncg, coolant.coldest) : 0;
}

// ============================================================================
// State Rates - Derivatives for all state variables
// ============================================================================

export interface FlowNodeRates {
  dMass: number;      // kg/s - rate of mass change
  dEnergy: number;    // W - rate of internal energy change
  dNcg?: GasComposition;  // mol/s - rate of NCG moles change (optional, only if NCG present)
  dOtsgM1?: number;       // kg/s - OTSG subcooled-section mass rate (its partition state)
  dOtsgU1?: number;       // W    - and its energy rate: the slug carries its own
  dOtsgSteam?: number;    // kg/s - OTSG steam beyond the developed boiling section's (OtsgSlug.steamExcess)
  dDeposited?: GasComposition; // mol/s per class - aerosol plating out onto this node's surfaces
  /** What a reaction over a node's water does to the gas there: kg/s of steam it
   *  makes (less what it uses up), and W of heat it leaves in the gas. Part of
   *  dMass and dEnergy, not on top of them: they say how much of the node's
   *  evaporation raises no bubbles (phase-traffic.ts). */
  dGasSteam?: number;
  dGasHeat?: number;
  /** Heat the water takes from hot debris lying on the floor, W. Part of
   *  dEnergy: it says where that steam is made (phase-traffic.ts). */
  dFloorHeat?: number;
  /** What of it goes to the upper of two regions (VesselLayers): part of
   *  dMass, dEnergy and dNcg, not on top of them. */
  dUpper?: Stuff;
}

/** What the rates say goes to the upper region, to add to. */
export function upperRates(rates: FlowNodeRates): Stuff {
  return rates.dUpper ??= { m: 0, U: 0 };
}

export interface FlowConnectionRates {
  dMassFlowRate: number;  // kg/s² - rate of change of mass flow rate (momentum equation)
}

export interface ThermalNodeRates {
  dTemperature: number;  // K/s - rate of temperature change (for solids)
  dMass?: number;        // kg/s - mass relocation between solid nodes (corium)
  dIceFilm?: number;     // kg/s - meltwater on an ice bed's baskets (ice-bed.ts)
  dOxidizedFraction?: number;  // 1/s - rate of cladding oxidation (for cladding nodes only)
  dSteelOxidized?: Record<string, number>; // kg/s - steel turning to oxide, per face (steel-oxidation.ts)
  dGraphiteBurnoff?: number;   // 1/s - rate of graphite consumption by oxidation
  /** mol/s per class leaving the fuel (negative), the noble gas included
   *  (fission-products.ts, FP_SPECIES). */
  dFp?: FpMoles;
  /** 1/s - how fast grain diffusion is progressing (FissionProducts.booth). */
  dBooth?: number;
  dTrisoDamage?: number;  // 1/s - TRISO particle life consumed (1/t_med(T))
  dLayerBurnoff?: number[]; // 1/s per bed layer - where in a pebble bed the burning is
  dMetalZr?: number;      // kg/s - unoxidized Zr inventory change (corium/debris nodes)
  dMetalFe?: number;      // kg/s - unoxidized Fe inventory change (corium/debris nodes)
  dSlag?: number;         // kg/s - concrete-slag inventory change (MCCI debris)
  dPoolArea?: number;     // m2/s - a fuel pool spreading over its floor
}

export interface NeutronicsRates {
  dPower: number;                    // W/s - rate of power change
  dPrecursorConcentration: number;   // 1/s - rate of precursor change
  dDecayHeatPools?: number[];        // W/s - rate of change per decay-heat group
  dControlRodPosition?: number;      // 1/s - rods being driven
  /** By point of a core in regions, adding to dPrecursorConcentration. */
  dPrecursors?: number[];
}

export interface PumpRates {
  dEffectiveSpeed: number;  // 1/s - rate of change of effective speed
}

export interface StateRates {
  flowNodes: Map<string, FlowNodeRates>;
  flowConnections: Map<string, FlowConnectionRates>;  // flow momentum
  thermalNodes: Map<string, ThermalNodeRates>;
  neutronics: NeutronicsRates;
  pumps: Map<string, PumpRates>;  // pump speed dynamics
  // mol/s of NCG leaving the modeled system through boundary nodes
  // (accumulates into state.environmentalRelease - the radiological source term)
  environmentalRelease?: GasComposition;
  // kg/s of water and W of enthalpy leaving the modeled system through
  // boundary nodes (accumulates into state.atmosphereRelease - the other
  // side of the mass/energy conservation book)
  atmosphereRelease?: AtmosphereRelease;
  // The same per opening, 1/s of what release-log.ts books; only with the log on
  releaseBooks?: ReleaseBooks;
  // m³/s of water arriving on (or soaking into) the ground, per terrain basin
  surfaceWater?: Map<number, number>;
  /** kg/s and W arriving on beds of spilled salt or metal (spill-bed.ts). */
  spills?: Map<string, SpillBed>;
}

// ============================================================================
// Operator Interfaces
// ============================================================================

/**
 * How far (dt x fastestRate) an operator may relax within a step and still be
 * held at its first-stage rates. Holding costs a relative error of half this
 * in the operator's own contribution to the step.
 */
const HOLD_MAX_CHANGE = 1e-3;

export interface RateOperator {
  /** Human-readable name for profiling */
  name: string;

  /**
   * Marks the operator that produces explicit flow-momentum rates (dṁ/dt).
   * When the semi-implicit pressure solver owns the momentum update
   * (implicitMomentum mode), the solver skips operators with this flag -
   * connection flows are then set by the implicit solve during constraint
   * application instead of being integrated by RK45.
   */
  providesFlowMomentum?: boolean;

  /** Marks an operator that says itself what goes to the upper of a vessel's
   *  two regions; any other's is shared out by shareWithUpper. */
  knowsRegions?: boolean;

  /** Marks the operator that carries fluid from node to node. The pressure
   *  solve prices that transport itself, and wants every other source of a
   *  node's energy apart from it. */
  movesFluid?: boolean;

  /**
   * Present on an operator that may be evaluated once per step: a bound on how
   * fast (1/s) it relaxes anything, for the state computeRates last saw. Where
   * a step moves it by less than HOLD_MAX_CHANGE the first stage's rates are
   * held through the other six; otherwise every stage evaluates it, as for any
   * other operator. Held, it is first-order in dt and the error estimate
   * cannot see it, which is why the change has to be negligible.
   */
  readonly fastestRate?: number;

  /**
   * Compute the rates of change for this physics domain.
   * Does NOT modify the input state.
   */
  computeRates(state: SimulationState): StateRates;

  /**
   * Optional hard stability ceiling on the integration step for this
   * operator's stiffest mode. RK45's error controller catches modes whose
   * per-step error grows, but a mode sitting just outside the explicit
   * stability region (dt*lambda below about -3.3 on the real axis) diverges
   * slowly with SMALL per-step error - the controller accepts every step
   * while the mode drifts to nonsense (observed: the neutronics prompt-jump
   * relaxation, tau 50 ms, oscillating fission power negative at dt=0.2 s
   * and draining the decay-heat pools). Operators with such a mode must
   * declare it.
   */
  getMaxStableDt?(state: SimulationState): number;
}

export interface ConstraintOperator {
  /** Human-readable name for profiling */
  name: string;

  /**
   * Only apply this operator to end-of-step candidate states, not to
   * intermediate RK stages. NOTE: a "final" application still happens BEFORE
   * the accept/reject decision - the candidate can be discarded afterward.
   *
   * That makes this the wrong home for anything that CARRIES STATE ACROSS
   * STEPS. A controller here is stepped on candidates that are then thrown
   * away, so its integral is repeatedly rewound and its velocity-form
   * increment is measured against a lastError from a discarded branch: in a
   * plant rejecting most of its steps, the loop cannot accumulate at all.
   * Stateful samplers and anything with irreversible side effects belong in
   * postAcceptOnly. What is left for this flag is stateless per-step
   * derivation (display fields, steady-state bookkeeping).
   */
  finalOnly?: boolean;

  /**
   * Only apply this operator to states that have been ACCEPTED (passed the
   * error controller and the sanity check). Use for irreversible outcomes
   * (bursting a component): candidate states routinely overshoot into
   * transient garbage pressures before being rejected, and permanent
   * decisions must never be made from a state that is then discarded.
   */
  postAcceptOnly?: boolean;

  /**
   * Called on the working copy of the state before a step of dt is worked out,
   * to put what this operator moves where the step should see it. Its
   * application to the accepted state settles where that really got to.
   */
  beginStep?(state: SimulationState, dt: number): void;

  /**
   * What a step went wrong by for expecting, in beginStep, something other than
   * the state it led to calls for: a share of whatever that acts on, which the
   * step is held to as it is to the flow solve's own error. `misplaced` is that
   * error node by node, for an operator whose answer hangs on what a node holds.
   */
  stepError?(to: SimulationState, dt: number, misplaced?: ReadonlyMap<string, Misplaced>): StepError;

  /**
   * Seconds until this operator expects something to change state by itself (a
   * relief valve lifting), and what. It acts when a step ends, so the step ends
   * there. An estimate: stepError answers for what it misses.
   */
  nextEvent?(state: SimulationState): { id: string; dt: number };

  /**
   * Apply algebraic constraints to the state (e.g., thermodynamic consistency).
   * Returns a new state with constraints satisfied.
   *
   * @param dt - The timestep of the step this application belongs to.
   *   Provided by applyAllConstraints; sampled-control operators (the
   *   control system) use it, purely algebraic operators ignore it.
   */
  applyConstraints(state: SimulationState, dt?: number): SimulationState;

  /**
   * OPTIONAL in-place variant: the caller guarantees exclusive ownership of
   * `state` (a solver-private stage or candidate that nothing else holds a
   * reference to); the operator may mutate it and return it, skipping the
   * defensive clone that applyConstraints performs. Semantics MUST be
   * identical to applyConstraints - implement by extracting the body into a
   * shared impl and giving applyConstraints a clone-then-impl wrapper.
   *
   * Every state the RK45 solver passes into a constraint chain is the fresh
   * output of applyRatesToState (or the once-per-step pressure-solve clone),
   * so cloning again inside each chained constraint was pure overhead - it
   * was ~25% of total wall time on preset plants (full-state clones ran ~24x
   * per step: 3 per stage x 7 stages plus once-per-step users).
   */
  applyConstraintsMutating?(state: SimulationState, dt?: number): SimulationState;
}

// ============================================================================
// Rate Utilities
// ============================================================================

export function createZeroRates(): StateRates {
  return {
    flowNodes: new Map(),
    flowConnections: new Map(),
    thermalNodes: new Map(),
    neutronics: { dPower: 0, dPrecursorConcentration: 0 },
    pumps: new Map(),
  };
}

/** a + f*b, elementwise, for per-layer rate arrays (either side may be absent). */
function addLayerRates(a: number[] | undefined, b: number[] | undefined, f: number): number[] {
  const n = Math.max(a?.length ?? 0, b?.length ?? 0);
  const out = new Array<number>(n);
  for (let i = 0; i < n; i++) out[i] = (a?.[i] ?? 0) + (b?.[i] ?? 0) * f;
  return out;
}

/** Add f*b to `into`, face by face. */
function addFaceRates(into: Record<string, number>, b: Record<string, number> | undefined, f: number): Record<string, number> {
  for (const face in b) into[face] = (into[face] ?? 0) + b[face] * f;
  return into;
}

export function addRates(a: StateRates, b: StateRates): StateRates {
  const result = createZeroRates();

  // Combine flow node rates
  const allFlowNodeIds = new Set([...a.flowNodes.keys(), ...b.flowNodes.keys()]);
  for (const id of allFlowNodeIds) {
    const aRates = a.flowNodes.get(id) || { dMass: 0, dEnergy: 0 };
    const bRates = b.flowNodes.get(id) || { dMass: 0, dEnergy: 0 };
    const combined: FlowNodeRates = {
      dMass: aRates.dMass + bRates.dMass,
      dEnergy: aRates.dEnergy + bRates.dEnergy,
    };
    // Combine NCG rates if either has them
    if (aRates.dOtsgM1 !== undefined || bRates.dOtsgM1 !== undefined) {
      combined.dOtsgM1 = (aRates.dOtsgM1 ?? 0) + (bRates.dOtsgM1 ?? 0);
    }
    if (aRates.dOtsgU1 !== undefined || bRates.dOtsgU1 !== undefined) {
      combined.dOtsgU1 = (aRates.dOtsgU1 ?? 0) + (bRates.dOtsgU1 ?? 0);
    }
    if (aRates.dOtsgSteam !== undefined || bRates.dOtsgSteam !== undefined) {
      combined.dOtsgSteam = (aRates.dOtsgSteam ?? 0) + (bRates.dOtsgSteam ?? 0);
    }
    if (aRates.dNcg || bRates.dNcg) {
      combined.dNcg = emptyGasComposition();
      for (const species of ALL_GAS_SPECIES) {
        combined.dNcg[species] = (aRates.dNcg?.[species] ?? 0) + (bRates.dNcg?.[species] ?? 0);
      }
    }
    if (aRates.dDeposited || bRates.dDeposited) {
      combined.dDeposited = emptyGasComposition();
      for (const species of ALL_GAS_SPECIES) {
        combined.dDeposited[species] =
          (aRates.dDeposited?.[species] ?? 0) + (bRates.dDeposited?.[species] ?? 0);
      }
    }
    if (aRates.dGasSteam !== undefined || bRates.dGasSteam !== undefined) {
      combined.dGasSteam = (aRates.dGasSteam ?? 0) + (bRates.dGasSteam ?? 0);
    }
    if (aRates.dGasHeat !== undefined || bRates.dGasHeat !== undefined) {
      combined.dGasHeat = (aRates.dGasHeat ?? 0) + (bRates.dGasHeat ?? 0);
    }
    if (aRates.dFloorHeat !== undefined || bRates.dFloorHeat !== undefined) {
      combined.dFloorHeat = (aRates.dFloorHeat ?? 0) + (bRates.dFloorHeat ?? 0);
    }
    for (const r of [aRates.dUpper, bRates.dUpper]) if (r) addStuff(upperRates(combined), r, 1);
    result.flowNodes.set(id, combined);
  }

  // Combine flow connection rates (momentum)
  const allConnIds = new Set([...a.flowConnections.keys(), ...b.flowConnections.keys()]);
  for (const id of allConnIds) {
    const aRates = a.flowConnections.get(id) || { dMassFlowRate: 0 };
    const bRates = b.flowConnections.get(id) || { dMassFlowRate: 0 };
    result.flowConnections.set(id, {
      dMassFlowRate: aRates.dMassFlowRate + bRates.dMassFlowRate,
    });
  }

  // Combine thermal node rates
  const allThermalNodeIds = new Set([...a.thermalNodes.keys(), ...b.thermalNodes.keys()]);
  for (const id of allThermalNodeIds) {
    const aRates = a.thermalNodes.get(id) || { dTemperature: 0 };
    const bRates = b.thermalNodes.get(id) || { dTemperature: 0 };
    const combined: ThermalNodeRates = {
      dTemperature: aRates.dTemperature + bRates.dTemperature,
    };
    if (aRates.dMass !== undefined || bRates.dMass !== undefined) {
      combined.dMass = (aRates.dMass ?? 0) + (bRates.dMass ?? 0);
    }
    if (aRates.dIceFilm !== undefined || bRates.dIceFilm !== undefined) {
      combined.dIceFilm = (aRates.dIceFilm ?? 0) + (bRates.dIceFilm ?? 0);
    }
    // Combine oxidation rates if either has them
    if (aRates.dOxidizedFraction !== undefined || bRates.dOxidizedFraction !== undefined) {
      combined.dOxidizedFraction = (aRates.dOxidizedFraction ?? 0) + (bRates.dOxidizedFraction ?? 0);
    }
    if (aRates.dSteelOxidized || bRates.dSteelOxidized) {
      combined.dSteelOxidized = addFaceRates({ ...aRates.dSteelOxidized }, bRates.dSteelOxidized, 1);
    }
    if (aRates.dGraphiteBurnoff !== undefined || bRates.dGraphiteBurnoff !== undefined) {
      combined.dGraphiteBurnoff = (aRates.dGraphiteBurnoff ?? 0) + (bRates.dGraphiteBurnoff ?? 0);
    }
    // Combine fission-product release rates if either has them
    if (aRates.dFp || bRates.dFp) {
      combined.dFp = {};
      for (const s of FP_SPECIES) {
        combined.dFp[s] = (aRates.dFp?.[s] ?? 0) + (bRates.dFp?.[s] ?? 0);
      }
    }
    if (aRates.dBooth !== undefined || bRates.dBooth !== undefined) {
      combined.dBooth = (aRates.dBooth ?? 0) + (bRates.dBooth ?? 0);
    }
    if (aRates.dTrisoDamage !== undefined || bRates.dTrisoDamage !== undefined) {
      combined.dTrisoDamage = (aRates.dTrisoDamage ?? 0) + (bRates.dTrisoDamage ?? 0);
    }
    if (aRates.dLayerBurnoff !== undefined || bRates.dLayerBurnoff !== undefined) {
      combined.dLayerBurnoff = addLayerRates(aRates.dLayerBurnoff, bRates.dLayerBurnoff, 1);
    }
    if (aRates.dMetalZr !== undefined || bRates.dMetalZr !== undefined) {
      combined.dMetalZr = (aRates.dMetalZr ?? 0) + (bRates.dMetalZr ?? 0);
    }
    if (aRates.dMetalFe !== undefined || bRates.dMetalFe !== undefined) {
      combined.dMetalFe = (aRates.dMetalFe ?? 0) + (bRates.dMetalFe ?? 0);
    }
    if (aRates.dSlag !== undefined || bRates.dSlag !== undefined) {
      combined.dSlag = (aRates.dSlag ?? 0) + (bRates.dSlag ?? 0);
    }
    if (aRates.dPoolArea !== undefined || bRates.dPoolArea !== undefined) {
      combined.dPoolArea = (aRates.dPoolArea ?? 0) + (bRates.dPoolArea ?? 0);
    }
    result.thermalNodes.set(id, combined);
  }

  // Combine neutronics rates
  result.neutronics = {
    dPower: a.neutronics.dPower + b.neutronics.dPower,
    dPrecursorConcentration: a.neutronics.dPrecursorConcentration + b.neutronics.dPrecursorConcentration,
  };
  if (a.neutronics.dControlRodPosition || b.neutronics.dControlRodPosition) {
    result.neutronics.dControlRodPosition = (a.neutronics.dControlRodPosition ?? 0) + (b.neutronics.dControlRodPosition ?? 0);
  }
  if (a.neutronics.dDecayHeatPools || b.neutronics.dDecayHeatPools) {
    const aPools = a.neutronics.dDecayHeatPools ?? [];
    const bPools = b.neutronics.dDecayHeatPools ?? [];
    const n = Math.max(aPools.length, bPools.length);
    result.neutronics.dDecayHeatPools = Array.from(
      { length: n },
      (_, i) => (aPools[i] ?? 0) + (bPools[i] ?? 0)
    );
  }
  const aHeld = a.neutronics.dPrecursors, bHeld = b.neutronics.dPrecursors;
  if (aHeld || bHeld) result.neutronics.dPrecursors = (aHeld ?? bHeld!).map((x, i) => x + (aHeld ? bHeld?.[i] ?? 0 : 0));

  // Combine pump rates
  const allPumpIds = new Set([...a.pumps.keys(), ...b.pumps.keys()]);
  for (const id of allPumpIds) {
    const aRates = a.pumps.get(id) || { dEffectiveSpeed: 0 };
    const bRates = b.pumps.get(id) || { dEffectiveSpeed: 0 };
    result.pumps.set(id, {
      dEffectiveSpeed: aRates.dEffectiveSpeed + bRates.dEffectiveSpeed,
    });
  }

  for (const from of [a, b]) for (const [id, s] of from.spills ?? []) addSpill(result, id, s);
  if (a.surfaceWater || b.surfaceWater) {
    result.surfaceWater = new Map(a.surfaceWater ?? []);
    for (const [basin, dV] of b.surfaceWater ?? []) {
      result.surfaceWater.set(basin, (result.surfaceWater.get(basin) ?? 0) + dV);
    }
  }

  // Combine environmental release rates
  if (a.environmentalRelease || b.environmentalRelease) {
    result.environmentalRelease = emptyGasComposition();
    for (const species of ALL_GAS_SPECIES) {
      result.environmentalRelease[species] =
        (a.environmentalRelease?.[species] ?? 0) + (b.environmentalRelease?.[species] ?? 0);
    }
  }

  if (a.atmosphereRelease || b.atmosphereRelease) {
    result.atmosphereRelease = {
      totalMass: (a.atmosphereRelease?.totalMass ?? 0) + (b.atmosphereRelease?.totalMass ?? 0),
      totalEnergy: (a.atmosphereRelease?.totalEnergy ?? 0) + (b.atmosphereRelease?.totalEnergy ?? 0),
      steamMass: (a.atmosphereRelease?.steamMass ?? 0) + (b.atmosphereRelease?.steamMass ?? 0),
      liquidMass: (a.atmosphereRelease?.liquidMass ?? 0) + (b.atmosphereRelease?.liquidMass ?? 0),
    };
  }

  if (a.releaseBooks || b.releaseBooks) {
    result.releaseBooks = new Map();
    if (a.releaseBooks) addReleaseBooks(result.releaseBooks, a.releaseBooks);
    if (b.releaseBooks) addReleaseBooks(result.releaseBooks, b.releaseBooks);
  }

  return result;
}

/**
 * target += source * factor, IN PLACE.
 *
 * Arithmetically identical to `addRates(target, scaleRates(source, factor))`,
 * which is what every accumulation site used to call. That pair allocated two
 * complete StateRates - four Maps, an object per node, per connection and per
 * pump - plus three Sets for the key unions, and it did so ~140 times per
 * step (once per rate operator per stage, plus the Butcher-tableau sums). The
 * i-th entry was rebuilt (N-i) times on the way to the total. Accumulating in
 * place allocates each entry once and then adds into it: on the Xe-100 that
 * was ~9% of wall in addRates itself plus the GC it fed.
 *
 * The addition ORDER is unchanged - ((0 + k0*a) + k1*b) + ... - so results
 * stay bit-identical, which the replay-seek suite checks directly.
 *
 * `source` is only ever read, and nothing it owns is aliased into `target`:
 * the Butcher sums accumulate over the stage derivatives k[], which later
 * stages read again.
 */
export function accumulateRates(target: StateRates, source: StateRates, factor = 1): void {
  for (const [id, r] of source.flowNodes) {
    let t = target.flowNodes.get(id);
    if (!t) {
      t = { dMass: 0, dEnergy: 0 };
      target.flowNodes.set(id, t);
    }
    t.dMass += r.dMass * factor;
    t.dEnergy += r.dEnergy * factor;
    if (r.dOtsgM1 !== undefined) t.dOtsgM1 = (t.dOtsgM1 ?? 0) + r.dOtsgM1 * factor;
    if (r.dOtsgU1 !== undefined) t.dOtsgU1 = (t.dOtsgU1 ?? 0) + r.dOtsgU1 * factor;
    if (r.dOtsgSteam !== undefined) t.dOtsgSteam = (t.dOtsgSteam ?? 0) + r.dOtsgSteam * factor;
    if (r.dDeposited) {
      if (!t.dDeposited) t.dDeposited = emptyGasComposition();
      for (const species of ALL_GAS_SPECIES) t.dDeposited[species] += r.dDeposited[species] * factor;
    }
    if (r.dGasSteam !== undefined) t.dGasSteam = (t.dGasSteam ?? 0) + r.dGasSteam * factor;
    if (r.dGasHeat !== undefined) t.dGasHeat = (t.dGasHeat ?? 0) + r.dGasHeat * factor;
    if (r.dFloorHeat !== undefined) t.dFloorHeat = (t.dFloorHeat ?? 0) + r.dFloorHeat * factor;
    if (r.dUpper) addStuff(upperRates(t), r.dUpper, factor);
    if (r.dNcg) {
      if (!t.dNcg) t.dNcg = emptyGasComposition();
      for (const species of ALL_GAS_SPECIES) {
        t.dNcg[species] += r.dNcg[species] * factor;
      }
    }
  }

  for (const [id, r] of source.flowConnections) {
    const t = target.flowConnections.get(id);
    if (t) t.dMassFlowRate += r.dMassFlowRate * factor;
    else target.flowConnections.set(id, { dMassFlowRate: r.dMassFlowRate * factor });
  }

  for (const [id, r] of source.thermalNodes) {
    let t = target.thermalNodes.get(id);
    if (!t) {
      t = { dTemperature: 0 };
      target.thermalNodes.set(id, t);
    }
    t.dTemperature += r.dTemperature * factor;
    if (r.dMass !== undefined) t.dMass = (t.dMass ?? 0) + r.dMass * factor;
    if (r.dIceFilm !== undefined) t.dIceFilm = (t.dIceFilm ?? 0) + r.dIceFilm * factor;
    if (r.dOxidizedFraction !== undefined) {
      t.dOxidizedFraction = (t.dOxidizedFraction ?? 0) + r.dOxidizedFraction * factor;
    }
    if (r.dSteelOxidized) t.dSteelOxidized = addFaceRates(t.dSteelOxidized ?? {}, r.dSteelOxidized, factor);
    if (r.dGraphiteBurnoff !== undefined) {
      t.dGraphiteBurnoff = (t.dGraphiteBurnoff ?? 0) + r.dGraphiteBurnoff * factor;
    }
    if (r.dFp) {
      const into = t.dFp ??= {};
      for (const sp of FP_SPECIES) into[sp] = (into[sp] ?? 0) + (r.dFp[sp] ?? 0) * factor;
    }
    if (r.dBooth !== undefined) t.dBooth = (t.dBooth ?? 0) + r.dBooth * factor;
    if (r.dTrisoDamage !== undefined) t.dTrisoDamage = (t.dTrisoDamage ?? 0) + r.dTrisoDamage * factor;
    if (r.dLayerBurnoff !== undefined) t.dLayerBurnoff = addLayerRates(t.dLayerBurnoff, r.dLayerBurnoff, factor);
    if (r.dMetalZr !== undefined) t.dMetalZr = (t.dMetalZr ?? 0) + r.dMetalZr * factor;
    if (r.dMetalFe !== undefined) t.dMetalFe = (t.dMetalFe ?? 0) + r.dMetalFe * factor;
    if (r.dSlag !== undefined) t.dSlag = (t.dSlag ?? 0) + r.dSlag * factor;
    if (r.dPoolArea !== undefined) t.dPoolArea = (t.dPoolArea ?? 0) + r.dPoolArea * factor;
  }

  target.neutronics.dPower += source.neutronics.dPower * factor;
  target.neutronics.dPrecursorConcentration +=
    source.neutronics.dPrecursorConcentration * factor;
  if (source.neutronics.dControlRodPosition) {
    target.neutronics.dControlRodPosition = (target.neutronics.dControlRodPosition ?? 0) + source.neutronics.dControlRodPosition * factor;
  }
  if (source.neutronics.dDecayHeatPools) {
    const src = source.neutronics.dDecayHeatPools;
    let pools = target.neutronics.dDecayHeatPools;
    if (!pools) {
      pools = [];
      target.neutronics.dDecayHeatPools = pools;
    }
    for (let i = 0; i < src.length; i++) pools[i] = (pools[i] ?? 0) + src[i] * factor;
  }
  if (source.neutronics.dPrecursors) {
    const to = target.neutronics.dPrecursors ??= source.neutronics.dPrecursors.map(() => 0);
    source.neutronics.dPrecursors.forEach((r, i) => { to[i] += r * factor; });
  }

  for (const [id, r] of source.pumps) {
    const t = target.pumps.get(id);
    if (t) t.dEffectiveSpeed += r.dEffectiveSpeed * factor;
    else target.pumps.set(id, { dEffectiveSpeed: r.dEffectiveSpeed * factor });
  }

  for (const [id, s] of source.spills ?? []) addSpill(target, id, s, factor);
  if (source.surfaceWater) {
    if (!target.surfaceWater) target.surfaceWater = new Map();
    for (const [basin, dV] of source.surfaceWater) {
      target.surfaceWater.set(basin, (target.surfaceWater.get(basin) ?? 0) + dV * factor);
    }
  }

  if (source.environmentalRelease) {
    if (!target.environmentalRelease) target.environmentalRelease = emptyGasComposition();
    for (const species of ALL_GAS_SPECIES) {
      target.environmentalRelease[species] +=
        (source.environmentalRelease[species] ?? 0) * factor;
    }
  }

  if (source.atmosphereRelease) {
    if (!target.atmosphereRelease) {
      target.atmosphereRelease = { totalMass: 0, totalEnergy: 0, steamMass: 0, liquidMass: 0 };
    }
    target.atmosphereRelease.totalMass += source.atmosphereRelease.totalMass * factor;
    target.atmosphereRelease.totalEnergy += source.atmosphereRelease.totalEnergy * factor;
    target.atmosphereRelease.steamMass += source.atmosphereRelease.steamMass * factor;
    target.atmosphereRelease.liquidMass += source.atmosphereRelease.liquidMass * factor;
  }

  if (source.releaseBooks) {
    if (!target.releaseBooks) target.releaseBooks = new Map();
    addReleaseBooks(target.releaseBooks, source.releaseBooks, factor);
  }
}

export function scaleRates(rates: StateRates, factor: number): StateRates {
  const result = createZeroRates();

  for (const [id, r] of rates.flowNodes) {
    const scaled: FlowNodeRates = {
      dMass: r.dMass * factor,
      dEnergy: r.dEnergy * factor,
    };
    // Scale NCG rates if present
    if (r.dOtsgM1 !== undefined) scaled.dOtsgM1 = r.dOtsgM1 * factor;
    if (r.dOtsgU1 !== undefined) scaled.dOtsgU1 = r.dOtsgU1 * factor;
    if (r.dOtsgSteam !== undefined) scaled.dOtsgSteam = r.dOtsgSteam * factor;
    if (r.dNcg) {
      scaled.dNcg = emptyGasComposition();
      for (const species of ALL_GAS_SPECIES) {
        scaled.dNcg[species] = r.dNcg[species] * factor;
      }
    }
    if (r.dDeposited) {
      scaled.dDeposited = emptyGasComposition();
      for (const species of ALL_GAS_SPECIES) scaled.dDeposited[species] = r.dDeposited[species] * factor;
    }
    if (r.dGasSteam !== undefined) scaled.dGasSteam = r.dGasSteam * factor;
    if (r.dGasHeat !== undefined) scaled.dGasHeat = r.dGasHeat * factor;
    if (r.dFloorHeat !== undefined) scaled.dFloorHeat = r.dFloorHeat * factor;
    if (r.dUpper) addStuff(upperRates(scaled), r.dUpper, factor);
    result.flowNodes.set(id, scaled);
  }

  for (const [id, r] of rates.flowConnections) {
    result.flowConnections.set(id, {
      dMassFlowRate: r.dMassFlowRate * factor,
    });
  }

  for (const [id, r] of rates.thermalNodes) {
    const scaled: ThermalNodeRates = {
      dTemperature: r.dTemperature * factor,
    };
    if (r.dMass !== undefined) {
      scaled.dMass = r.dMass * factor;
    }
    if (r.dIceFilm !== undefined) scaled.dIceFilm = r.dIceFilm * factor;
    // Scale oxidation rate if present
    if (r.dOxidizedFraction !== undefined) {
      scaled.dOxidizedFraction = r.dOxidizedFraction * factor;
    }
    if (r.dSteelOxidized) scaled.dSteelOxidized = addFaceRates({}, r.dSteelOxidized, factor);
    if (r.dGraphiteBurnoff !== undefined) {
      scaled.dGraphiteBurnoff = r.dGraphiteBurnoff * factor;
    }
    if (r.dFp) {
      scaled.dFp = {};
      for (const sp of FP_SPECIES) scaled.dFp[sp] = (r.dFp[sp] ?? 0) * factor;
    }
    if (r.dBooth !== undefined) {
      scaled.dBooth = r.dBooth * factor;
    }
    if (r.dTrisoDamage !== undefined) {
      scaled.dTrisoDamage = r.dTrisoDamage * factor;
    }
    if (r.dLayerBurnoff !== undefined) {
      scaled.dLayerBurnoff = r.dLayerBurnoff.map(v => v * factor);
    }
    if (r.dMetalZr !== undefined) {
      scaled.dMetalZr = r.dMetalZr * factor;
    }
    if (r.dMetalFe !== undefined) {
      scaled.dMetalFe = r.dMetalFe * factor;
    }
    if (r.dSlag !== undefined) {
      scaled.dSlag = r.dSlag * factor;
    }
    if (r.dPoolArea !== undefined) {
      scaled.dPoolArea = r.dPoolArea * factor;
    }
    result.thermalNodes.set(id, scaled);
  }

  result.neutronics = {
    dPower: rates.neutronics.dPower * factor,
    dPrecursorConcentration: rates.neutronics.dPrecursorConcentration * factor,
  };
  if (rates.neutronics.dControlRodPosition) {
    result.neutronics.dControlRodPosition = rates.neutronics.dControlRodPosition * factor;
  }
  if (rates.neutronics.dDecayHeatPools) {
    result.neutronics.dDecayHeatPools = rates.neutronics.dDecayHeatPools.map(r => r * factor);
  }
  if (rates.neutronics.dPrecursors) result.neutronics.dPrecursors = rates.neutronics.dPrecursors.map(r => r * factor);

  for (const [id, r] of rates.pumps) {
    result.pumps.set(id, {
      dEffectiveSpeed: r.dEffectiveSpeed * factor,
    });
  }

  for (const [id, s] of rates.spills ?? []) addSpill(result, id, s, factor);
  if (rates.surfaceWater) {
    result.surfaceWater = new Map();
    for (const [basin, dV] of rates.surfaceWater) result.surfaceWater.set(basin, dV * factor);
  }

  if (rates.environmentalRelease) {
    result.environmentalRelease = emptyGasComposition();
    for (const species of ALL_GAS_SPECIES) {
      result.environmentalRelease[species] = (rates.environmentalRelease[species] ?? 0) * factor;
    }
  }

  if (rates.atmosphereRelease) {
    result.atmosphereRelease = {
      totalMass: rates.atmosphereRelease.totalMass * factor,
      totalEnergy: rates.atmosphereRelease.totalEnergy * factor,
      steamMass: rates.atmosphereRelease.steamMass * factor,
      liquidMass: rates.atmosphereRelease.liquidMass * factor,
    };
  }

  if (rates.releaseBooks) {
    result.releaseBooks = new Map();
    addReleaseBooks(result.releaseBooks, rates.releaseBooks, factor);
  }

  return result;
}

/**
 * Apply rates to state to get new state: state + rates * dt
 */
export function applyRatesToState(state: SimulationState, rates: StateRates, dt: number): SimulationState {
  const newState = cloneSimulationState(state);

  // Apply flow node rates
  for (const [id, nodeRates] of rates.flowNodes) {
    const node = newState.flowNodes.get(id);
    if (node) {
      // Skip boundary nodes - their state is fixed
      if (node.isBoundary) continue;

      node.fluid.mass += nodeRates.dMass * dt;
      // Water export is proportional to the donor's water content, so the
      // true solution decays exponentially and never crosses zero - but the
      // stage arithmetic of an explicit method can land a hair below.
      // Rounding-scale negatives snap to exactly zero (approved: this is
      // integration noise, not physics - the microgram bound is far below
      // any node's meaningful inventory). Larger negatives are left in
      // place: FluidState evaluates them as a dry gas node so the ERROR
      // CONTROLLER can judge the step, and checkStateSanity rejects any
      // CANDIDATE still owing more than rounding scale - loudly.
      if (node.fluid.mass < 0 && node.fluid.mass > -WATER_MASS_ROUNDOFF) {
        node.fluid.mass = 0;
      }
      node.fluid.internalEnergy += nodeRates.dEnergy * dt;
      if (nodeRates.dUpper) {
        if (!node.layers) throw new Error(`[RK45] '${id}' has rates for an upper region and no regions`);
        addStuff(node.layers.upper, nodeRates.dUpper, dt);
      }

      // OTSG partition: the subcooled section's mass AND energy live inside
      // the node's ordinary conserved totals, so moving them can never
      // create or lose anything - they only move the internal boundary. The
      // floors absorb float residue (the rates are constructed to vanish as
      // the section empties); the ceiling is the physical statement that one
      // section cannot hold more water than the whole node does.
      if (node.otsg && node.otsg.steamExcess !== undefined && nodeRates.dOtsgSteam !== undefined) {
        node.otsg.steamExcess += nodeRates.dOtsgSteam * dt;
      }
      if (node.otsg && nodeRates.dOtsgM1 !== undefined) {
        const m1Raw = node.otsg.m1 + nodeRates.dOtsgM1 * dt;
        const U1Raw = node.otsg.U1 + (nodeRates.dOtsgU1 ?? 0) * dt;
        // The section empties as a PAIR: an empty section holds no energy,
        // and a section whose energy is gone holds no water. A slug boiling
        // away takes both to zero together, and whichever residue the RK
        // combination leaves on the wrong side of zero first, the other is
        // float residue too. Flooring only the energy once left 6.8 ug at
        // u = 0 - a profile reaching down to -894 kJ/kg, which reconcileSlug
        // then re-based to a negative energy (xe100-plofc, t = 2390 s).
        const empty = !(m1Raw > 0) || !(U1Raw > 0);
        const m1 = empty ? 0 : Math.min(node.fluid.mass, m1Raw);
        // The leash on the mass takes the energy with it, at the section's
        // own mean, so the profile keeps its shape: a section pegged at the
        // tube's whole inventory while its energy kept climbing would read
        // back a mean above saturation, which is not a state the model has
        // room for.
        node.otsg.m1 = Math.max(0, m1);
        node.otsg.U1 = node.otsg.m1 > 0 ? U1Raw * (node.otsg.m1 / m1Raw) : 0;
      }

      if (nodeRates.dNcg) {
        // Initialize NCG on node if not present
        if (!node.fluid.ncg) {
          node.fluid.ncg = emptyGasComposition();
        }

        // Get original NCG to enforce conservation
        const originalNode = state.flowNodes.get(id);
        const originalNcg = originalNode?.fluid.ncg;

        // Apply rate for each gas species
        for (const species of ALL_GAS_SPECIES) {
          // Clamp removal rate to not exceed what's in the ORIGINAL state
          // This prevents RK45 intermediate stages from computing removal rates
          // based on NCG that was only temporarily deposited during the step
          let effectiveRate = nodeRates.dNcg[species];
          // What plates out is on both books. Where either side has less to
          // give than the rates ask, both move by what there is.
          let plated = nodeRates.dDeposited?.[species] ?? 0;
          if (plated < 0) {
            const there = Math.max(plated, -(node.deposited?.[species] ?? 0) / dt);
            effectiveRate += plated - there;
            plated = there;
          }
          const asked = effectiveRate;
          if (effectiveRate < 0 && originalNcg) {
            const originalAmount = originalNcg[species] ?? 0;
            const maxRemovalRate = originalAmount / dt;
            effectiveRate = Math.max(effectiveRate, -maxRemovalRate);
          }
          if (plated > 0) plated = Math.max(0, plated - (effectiveRate - asked));
          if (plated !== 0) {
            if (!node.deposited) node.deposited = emptyGasComposition();
            node.deposited[species] = Math.max(0, node.deposited[species] + plated * dt);
          }

          node.fluid.ncg[species] += effectiveRate * dt;

          // Clamp tiny negative values from floating point error
          if (node.fluid.ncg[species] < 0) {
            node.fluid.ncg[species] = 0;
          }
        }
      }

      // (Plating out is a removal from the gas, so there is none without it)
      if (nodeRates.dDeposited && !nodeRates.dNcg) {
        throw new Error(`[RK45] '${id}' plates out aerosol that no gas gives up`);
      }
    }
  }

  // Apply flow connection rates (momentum - integrate mass flow rate)
  for (const [id, connRates] of rates.flowConnections) {
    const conn = newState.flowConnections.find(c => c.id === id);
    if (conn) {
      conn.massFlowRate += connRates.dMassFlowRate * dt;
    }
  }

  // Apply thermal node rates
  for (const [id, nodeRates] of rates.thermalNodes) {
    const node = newState.thermalNodes.get(id);
    if (node) {
      node.temperature += nodeRates.dTemperature * dt;
      // Mass relocation between solid nodes (corium): rates are proportional
      // to remaining mass, so this stays positive at any stable dt
      if (nodeRates.dMass !== undefined) {
        node.mass += nodeRates.dMass * dt;
      }
      // Apply oxidation rate if present
      if (nodeRates.dIceFilm !== undefined) node.ice!.film += nodeRates.dIceFilm * dt;
      if (nodeRates.dOxidizedFraction !== undefined && node.oxidation) {
        node.oxidation.oxidizedFraction += nodeRates.dOxidizedFraction * dt;
        // Clamp to [0, 1]
        node.oxidation.oxidizedFraction = Math.max(0, Math.min(1, node.oxidation.oxidizedFraction));
      }
      if (nodeRates.dSteelOxidized) {
        node.steelOxidized = addFaceRates({ ...node.steelOxidized }, nodeRates.dSteelOxidized, dt);
      }
      // Graphite burn-off. The rate is proportional to the remaining
      // internal surface, which goes to zero as burnoff -> 1, so 1 is an
      // asymptotically approached fixed point rather than a wall the
      // integrator can hit. The bound below only absorbs the float residue
      // of a step that lands exactly on it - without it, log(1 - burnoff)
      // in the random pore model would go to -Infinity.
      if (nodeRates.dGraphiteBurnoff !== undefined && node.graphiteOxidation) {
        const g = node.graphiteOxidation;
        g.burnoff = Math.max(0, Math.min(1, g.burnoff + nodeRates.dGraphiteBurnoff * dt));
        // Node mass follows burn-off exactly - carbon that left as CO/CO2
        // is no longer there to hold heat. A node of loose pieces (fullMass)
        // also gains and loses whole pieces, so its mass is integrated
        // instead: the oxidation operator books the burned carbon as dMass.
        if (g.fullMass === undefined) node.mass = g.initialCarbonMass * (1 - g.burnoff);
      }
      // Where in a pebble bed the burning is (same bound, same reason)
      if (nodeRates.dLayerBurnoff !== undefined && node.graphiteOxidation?.layers) {
        const b = node.graphiteOxidation.layers.burnoff;
        for (let i = 0; i < b.length; i++) {
          b[i] = Math.max(0, Math.min(1, b[i] + (nodeRates.dLayerBurnoff[i] ?? 0) * dt));
        }
      }
      // Apply fission-product release (inventory can only fall, floor at 0)
      if (node.fissionProducts) {
        if (nodeRates.dFp) {
          const inv = node.fissionProducts.inventory;
          for (const sp of FP_SPECIES) {
            const d = nodeRates.dFp[sp];
            if (d !== undefined && d !== 0) inv[sp] = Math.max(0, (inv[sp] ?? 0) + d * dt);
          }
        }
        // Grain diffusion only ever goes forward (Arrhenius in T).
        if (nodeRates.dBooth !== undefined) {
          node.fissionProducts.booth = (node.fissionProducts.booth ?? BOOTH_GAP) + nodeRates.dBooth * dt;
        }
        // TRISO particle life consumed. The rate is a positive Arrhenius
        // term, so the integral only grows - no floor needed.
        if (nodeRates.dTrisoDamage !== undefined) {
          node.fissionProducts.trisoDamage =
            (node.fissionProducts.trisoDamage ?? 0) + nodeRates.dTrisoDamage * dt;
        }
      }
      // Corium composition inventories: sources are relocation flows
      // (proportional to remaining source mass) and MCCI consumption
      // (proportional to remaining inventory), so like node.mass these
      // stay non-negative at any stable dt; the floor only absorbs
      // floating-point residue.
      if (nodeRates.dMetalZr !== undefined || nodeRates.dMetalFe !== undefined) {
        if (!node.metal) node.metal = { zr: 0, fe: 0 };
        node.metal.zr = Math.max(0, node.metal.zr + (nodeRates.dMetalZr ?? 0) * dt);
        node.metal.fe = Math.max(0, node.metal.fe + (nodeRates.dMetalFe ?? 0) * dt);
      }
      if (nodeRates.dSlag !== undefined) {
        node.slagMass = Math.max(0, (node.slagMass ?? 0) + nodeRates.dSlag * dt);
      }
      if (nodeRates.dPoolArea !== undefined) {
        if (!node.fuelPool) {
          throw new Error(
            `[RK45] Node '${id}' was given a pool-area rate but has no fuelPool ` +
            `record to apply it to. An operator is spreading a pool that does not exist.`
          );
        }
        // A footprint cannot go negative, and the spreading law never asks it
        // to - a pool thins rather than retracting. The floor is here for the
        // same reason the inventories above have one.
        node.fuelPool.area = Math.max(0, node.fuelPool.area + nodeRates.dPoolArea * dt);
      }
    }
  }

  // Salt and metal on floors: the bed is there from the first of it that lands
  for (const [id, r] of rates.spills ?? []) {
    const beds = newState.spills ??= new Map(), bed = beds.get(id);
    if (bed) { bed.mass += r.mass * dt; bed.energy += r.energy * dt; }
    else beds.set(id, { ...r, mass: r.mass * dt, energy: r.energy * dt });
  }

  // Accumulate NCG vented through boundary nodes (radiological source term)
  if (rates.surfaceWater && newState.surfaceWater) {
    for (const [basin, dV] of rates.surfaceWater) {
      newState.surfaceWater.volumes.set(basin, (newState.surfaceWater.volumes.get(basin) ?? 0) + dV * dt);
    }
  }

  if (rates.environmentalRelease) {
    if (!newState.environmentalRelease) {
      newState.environmentalRelease = emptyGasComposition();
    }
    for (const species of ALL_GAS_SPECIES) {
      newState.environmentalRelease[species] = (newState.environmentalRelease[species] ?? 0) +
        (rates.environmentalRelease[species] ?? 0) * dt;
    }
  }

  // Water and enthalpy vented through boundary nodes (the conservation book)
  if (rates.atmosphereRelease) {
    if (!newState.atmosphereRelease) {
      newState.atmosphereRelease = { totalMass: 0, totalEnergy: 0, steamMass: 0, liquidMass: 0 };
    }
    newState.atmosphereRelease.totalMass += rates.atmosphereRelease.totalMass * dt;
    newState.atmosphereRelease.totalEnergy += rates.atmosphereRelease.totalEnergy * dt;
    newState.atmosphereRelease.steamMass += rates.atmosphereRelease.steamMass * dt;
    newState.atmosphereRelease.liquidMass += rates.atmosphereRelease.liquidMass * dt;
  }
  if (rates.releaseBooks && newState.releaseLog) addReleaseBooks(newState.releaseLog.open, rates.releaseBooks, dt);

  // Apply neutronics rates
  newState.neutronics.power += rates.neutronics.dPower * dt;
  newState.neutronics.precursorConcentration += rates.neutronics.dPrecursorConcentration * dt;
  if (rates.neutronics.dControlRodPosition) newState.neutronics.controlRodPosition += rates.neutronics.dControlRodPosition * dt;
  if (rates.neutronics.dDecayHeatPools) {
    const pools = newState.neutronics.decayHeatPools ?? [];
    rates.neutronics.dDecayHeatPools.forEach((r, i) => {
      pools[i] = (pools[i] ?? 0) + r * dt;
    });
    newState.neutronics.decayHeatPools = pools;
  }
  const held = newState.neutronics.regions?.precursors;
  if (held && rates.neutronics.dPrecursors) rates.neutronics.dPrecursors.forEach((r, i) => { held[i] += r * dt; });

  // Apply pump rates
  for (const [id, pumpRates] of rates.pumps) {
    const pump = newState.components.pumps.get(id);
    if (pump) {
      // A drive stops at its setpoint, from whichever side it comes; a rotor
      // off its drive stops only at rest.
      const from = pump.effectiveSpeed;
      let to = from + pumpRates.dEffectiveSpeed * dt;
      if (pumpDriven(pump)) to = from <= pump.speed ? Math.min(pump.speed, to) : Math.max(pump.speed, to);
      pump.effectiveSpeed = Math.max(0, to);
    }
  }

  return newState;
}

/**
 * Locate the first non-finite entry in a rates structure, for diagnosis when
 * the error norm comes out NaN/Inf. Fail-loudly support: a NaN rate always
 * has a specific physical source and should be named, not swallowed.
 */
export function findNonFiniteRate(rates: StateRates): string {
  for (const [id, r] of rates.flowNodes) {
    if (!isFinite(r.dMass)) return `${id}.dMass=${r.dMass}`;
    if (!isFinite(r.dEnergy)) return `${id}.dEnergy=${r.dEnergy}`;
    if (r.dNcg) {
      for (const species of ALL_GAS_SPECIES) {
        if (!isFinite(r.dNcg[species])) return `${id}.dNcg.${species}=${r.dNcg[species]}`;
      }
    }
  }
  for (const [id, r] of rates.flowConnections) {
    if (!isFinite(r.dMassFlowRate)) return `${id}.dMassFlowRate=${r.dMassFlowRate}`;
  }
  for (const [id, r] of rates.thermalNodes) {
    if (!isFinite(r.dTemperature)) return `${id}.dTemperature=${r.dTemperature}`;
  }
  for (const [id, r] of rates.spills ?? []) {
    if (!isFinite(r.mass) || !isFinite(r.energy)) return `spill ${id}: ${r.mass} kg/s, ${r.energy} W`;
  }
  if (!isFinite(rates.neutronics.dPower)) return `neutronics.dPower=${rates.neutronics.dPower}`;
  if (!isFinite(rates.neutronics.dPrecursorConcentration)) return 'neutronics.dPrecursorConcentration';
  if (rates.neutronics.dDecayHeatPools) {
    for (let i = 0; i < rates.neutronics.dDecayHeatPools.length; i++) {
      if (!isFinite(rates.neutronics.dDecayHeatPools[i])) {
        return `neutronics.dDecayHeatPools[${i}]=${rates.neutronics.dDecayHeatPools[i]}`;
      }
    }
  }
  for (const [id, r] of rates.pumps) {
    if (!isFinite(r.dEffectiveSpeed)) return `pump ${id}.dEffectiveSpeed=${r.dEffectiveSpeed}`;
  }
  return 'no non-finite rate found (check state normalization denominators)';
}

// Rate limiter for the NaN-rate diagnostic log (wall-clock ms)
let lastRatesNormNaNLog = 0;
let lastStageRefusalLog = 0;

// Rounding-scale bound for water inventory: stage arithmetic on a
// proportionally-decaying export can land a hair below zero; a microgram is
// integration noise on any node this simulation models, while anything
// beyond it in an ACCEPTED candidate is genuine overdraw (rejected loudly
// in checkStateSanity).
export const WATER_MASS_ROUNDOFF = 1e-6; // kg

/**
 * How much smaller the step gets when a rupture threshold crossing is on
 * probation (see refineForRuptureCandidates). Big enough that a pressure
 * excursion produced by one step's mass-balance residual cannot survive it,
 * since the residual scales with dt while a real overpressure does not.
 */
const RUPTURE_REFINE_FACTOR = 8;

/** How fast precursors change, or are wrong: at every point of a core in regions, whichever way, or of the core as one. */
function precursorRate(rates: StateRates): number {
  const by = rates.neutronics.dPrecursors;
  return by ? by.reduce((s, r) => s + Math.abs(r), 0) : Math.abs(rates.neutronics.dPrecursorConcentration);
}

/**
 * Compute the L2 norm of rates for error estimation.
 * Also considers flow magnitude relative to node mass (throughput ratio)
 * to handle stiffness from high flow through small volumes.
 */
export function computeRatesNorm(rates: StateRates, state: SimulationState): number {
  let sumSq = 0;
  let count = 0;

  // Flow nodes - normalize by current values to get relative error
  for (const [id, r] of rates.flowNodes) {
    const node = state.flowNodes.get(id);
    if (node) {
      // Relative mass rate (from net flow)
      // This is what matters for accuracy - if flows are unbalanced, mass changes.
      // Balanced high-throughput is fine because the net dMass will be small.
      //
      // Measured against the node's WHOLE fluid inventory, water plus the
      // non-condensables, not against the water alone. The rate being judged
      // is the water's, but the question the error norm asks is "how much of
      // what this node holds moved in one step", and the answer must not
      // blow up because the water half of a gas-filled node has run out: a
      // pool that has boiled dry under a blanket of its own hydrogen keeps
      // 8000 mol of gas and a vanishing trace of steam, and dividing by the
      // trace alone sent the error estimate to infinity at minimum dt.
      const fluidInventory = node.fluid.mass +
        (node.fluid.ncg ? ncgTotalMass(node.fluid.ncg) : 0);
      if (fluidInventory > 0) {
        const relMassRate = r.dMass / fluidInventory;
        sumSq += relMassRate * relMassRate;
        count++;
      }
      // Relative energy rate
      if (Math.abs(node.fluid.internalEnergy) > 0) {
        const relEnergyRate = r.dEnergy / Math.abs(node.fluid.internalEnergy);
        sumSq += relEnergyRate * relEnergyRate;
        count++;
      }
      // What stands over the level sets the pressure for its own share of the
      // vessel, so an error in it is measured against itself, and counts for
      // that share.
      const over = node.layers?.at.upper;
      if (r.dUpper && over && over.V > 0) {
        const share = over.V / node.volume;
        const holds = over.m + (over.gas ? ncgTotalMass(over.gas) : 0);
        sumSq += (share * r.dUpper.m / holds) ** 2;
        count++;
        if (over.U !== 0) { sumSq += (share * r.dUpper.U / over.U) ** 2; count++; }
      }
      // OTSG partition: the economizer's mass is integrated state like any
      // other, and until it was in here the step size was chosen without ever
      // asking how fast the phase boundary was moving. Measured against the
      // NODE's mass: a kilogram misplaced matters the same wherever it
      // lands, and the denominator cannot vanish as the section dies.
      if (r.dOtsgM1 !== undefined && node.fluid.mass > 0) {
        const relM1Rate = r.dOtsgM1 / node.fluid.mass;
        sumSq += relM1Rate * relM1Rate;
        count++;
      }
      if (r.dOtsgSteam !== undefined && node.fluid.mass > 0) {
        const relSteamRate = r.dOtsgSteam / node.fluid.mass;
        sumSq += relSteamRate * relSteamRate;
        count++;
      }
      // The slug's ENERGY is integrated state too, and it is measured
      // against the node's own energy for the same reason the mass is
      // measured against the node's mass: a joule misplaced matters the
      // same wherever it lands, and the denominator cannot vanish as the
      // section dies.
      if (r.dOtsgU1 !== undefined && Math.abs(node.fluid.internalEnergy) > 0) {
        const relU1Rate = r.dOtsgU1 / Math.abs(node.fluid.internalEnergy);
        sumSq += relU1Rate * relU1Rate;
        count++;
      }
    }
  }

  // Flow connections - track momentum (flow rate) changes
  for (const [id, r] of rates.flowConnections) {
    const conn = state.flowConnections.find(c => c.id === id);
    if (conn) {
      // Normalize by a reference flow rate (100 kg/s) to get relative scale
      // This captures how quickly flow is accelerating/decelerating
      const refFlowRate = Math.max(100, Math.abs(conn.massFlowRate));
      const relFlowRateChange = r.dMassFlowRate / refFlowRate;
      sumSq += relFlowRateChange * relFlowRateChange;
      count++;
    }
  }

  // Thermal nodes - use absolute temperature scale (relative to 1000K)
  for (const [id, r] of rates.thermalNodes) {
    const node = state.thermalNodes.get(id);
    if (node) {
      const relTempRate = r.dTemperature / 1000; // Normalize to 1000K scale
      sumSq += relTempRate * relTempRate;
      count++;
    }
  }

  // Neutronics - use nominal power as reference to avoid tiny timesteps at low power.
  // Point kinetics at low power with residual precursors can produce large error estimates
  // because the equations are stiff (positive eigenvalue from precursor source term).
  // Use 5% of nominal as minimum reference - errors below this level don't matter much.
  if (state.neutronics.nominalPower > 0) {
    const refPower = Math.max(state.neutronics.power, state.neutronics.nominalPower * 0.05);
    const relPowerRate = rates.neutronics.dPower / refPower;
    sumSq += relPowerRate * relPowerRate;
    count++;
  }
  if (state.neutronics.precursorConcentration > 0) {
    const relPrecRate = precursorRate(rates) / state.neutronics.precursorConcentration;
    sumSq += relPrecRate * relPrecRate;
    count++;
  }

  if (!isFinite(sumSq)) {
    const now = performance.now();
    if (now - lastRatesNormNaNLog > 1000) {
      console.warn(`[RK45] Non-finite rate in error norm: ${findNonFiniteRate(rates)}`);
      lastRatesNormNaNLog = now;
    }
  }

  return count > 0 ? Math.sqrt(sumSq / count) : 0;
}

/**
 * Compute per-component error contributions for debugging.
 * Returns the top N contributors to the total RK45 error.
 */
export function computeErrorContributors(rates: StateRates, state: SimulationState, topN: number = 3): ErrorContributor[] {
  const contributions: ErrorContributor[] = [];

  // Flow nodes - mass rate, energy rate, and density warnings
  // Note: Throughput (total flow through a node) is NOT included because balanced
  // high-throughput doesn't cause accuracy problems - only net mass imbalance does.
  for (const [id, r] of rates.flowNodes) {
    const node = state.flowNodes.get(id);
    if (node) {
      // Mass rate contribution (net flow imbalance)
      if (node.fluid.mass > 0) {
        const relMassRate = Math.abs(r.dMass / node.fluid.mass);
        // Use very low threshold - we want to show what's contributing even if small
        if (relMassRate > 1e-8) {
          const direction = r.dMass > 0 ? 'gaining' : 'losing';
          contributions.push({
            nodeId: id,
            type: 'mass',
            contribution: relMassRate,
            description: `${direction} ${Math.abs(r.dMass).toFixed(1)} kg/s`
          });
        }

        // Also check for dangerous density accumulation
        // This isn't an RK45 error term, but it's a critical warning
        // Water density should never exceed ~1100 kg/m³ (high pressure compressed liquid)
        const density = node.fluid.mass / node.volume;
        const densest = coolantOf(node).densest;
        if (density > 0.95 * densest) {
          // How far from there (for water, 950 kg/m³) to where the run stops (1500)
          const dangerFactor = (density - 0.95 * densest) / (0.55 * densest);
          if (dangerFactor > 0.1) {
            contributions.push({
              nodeId: id,
              type: 'mass',
              contribution: dangerFactor, // Will be normalized with others
              description: `⚠️ ρ=${density.toFixed(0)} kg/m³`
            });
          }
        }
      }

      // Energy rate contribution
      if (Math.abs(node.fluid.internalEnergy) > 0) {
        const relEnergyRate = Math.abs(r.dEnergy / node.fluid.internalEnergy);
        if (relEnergyRate > 1e-8) {
          const powerMW = r.dEnergy / 1e6;
          contributions.push({
            nodeId: id,
            type: 'energy',
            contribution: relEnergyRate,
            description: `${powerMW > 0 ? '+' : ''}${powerMW.toFixed(2)} MW`
          });
        }
      }

      // OTSG phase boundary (see computeRatesNorm) - named separately so a
      // step limited by a sprinting economizer says so
      if (r.dOtsgM1 !== undefined && node.fluid.mass > 0) {
        const relM1Rate = Math.abs(r.dOtsgM1 / node.fluid.mass);
        if (relM1Rate > 1e-8) {
          contributions.push({
            nodeId: id,
            type: 'mass',
            contribution: relM1Rate,
            description: `economizer ${r.dOtsgM1 > 0 ? '+' : ''}${r.dOtsgM1.toFixed(2)} kg/s`
          });
        }
      }
      if (r.dOtsgU1 !== undefined && Math.abs(node.fluid.internalEnergy) > 0) {
        const relU1Rate = Math.abs(r.dOtsgU1 / Math.abs(node.fluid.internalEnergy));
        if (relU1Rate > 1e-8) {
          contributions.push({
            nodeId: id,
            type: 'energy',
            contribution: relU1Rate,
            description: `economizer ${r.dOtsgU1 > 0 ? '+' : ''}${(r.dOtsgU1 / 1e6).toFixed(2)} MW`
          });
        }
      }
    }
  }

  // Flow connections - momentum (flow rate changes)
  for (const [id, r] of rates.flowConnections) {
    const conn = state.flowConnections.find(c => c.id === id);
    if (conn) {
      const refFlowRate = Math.max(100, Math.abs(conn.massFlowRate));
      const relFlowRateChange = Math.abs(r.dMassFlowRate / refFlowRate);
      if (relFlowRateChange > 1e-8) {
        // Extract node IDs from connection ID (format: "flow-fromId-toId")
        const fromNode = conn.fromNodeId;
        const toNode = conn.toNodeId;
        contributions.push({
          nodeId: `${fromNode}→${toNode}`,
          type: 'momentum',
          contribution: relFlowRateChange,
          description: `dṁ/dt=${r.dMassFlowRate.toFixed(1)} kg/s²`
        });
      }
    }
  }

  // Thermal nodes
  for (const [id, r] of rates.thermalNodes) {
    const relTempRate = Math.abs(r.dTemperature / 1000);
    if (relTempRate > 1e-8) {
      contributions.push({
        nodeId: id,
        type: 'temperature',
        contribution: relTempRate,
        description: `dT/dt=${r.dTemperature.toFixed(1)} K/s`
      });
    }
  }

  // Neutronics - use same reference power as computeRatesNorm for consistency
  if (state.neutronics.nominalPower > 0) {
    const refPower = Math.max(state.neutronics.power, state.neutronics.nominalPower * 0.05);
    const relPowerRate = Math.abs(rates.neutronics.dPower / refPower);
    if (relPowerRate > 1e-8) {
      // Note: rates.neutronics.dPower is the error in power RATE (W), not power itself.
      // It represents how much the 4th and 5th order solutions disagree on dP/dt.
      // The actual error in power per step is approximately dPower * dt.
      contributions.push({
        nodeId: 'neutronics',
        type: 'power',
        contribution: relPowerRate,
        description: `Δ(dP/dt)=${(rates.neutronics.dPower / 1e6).toFixed(1)} MW`
      });
    }
  }
  if (state.neutronics.precursorConcentration > 0) {
    const relPrecRate = precursorRate(rates) / state.neutronics.precursorConcentration;
    if (relPrecRate > 1e-8) {
      contributions.push({
        nodeId: 'neutronics',
        type: 'precursor',
        contribution: relPrecRate,
        description: `precursor decay`
      });
    }
  }

  // Sort by contribution (highest first) and return top N
  contributions.sort((a, b) => b.contribution - a.contribution);

  // Normalize contributions to show relative importance
  const totalContribution = contributions.reduce((sum, c) => sum + c.contribution * c.contribution, 0);
  const totalNorm = Math.sqrt(totalContribution);

  return contributions.slice(0, topN).map(c => ({
    ...c,
    contribution: totalNorm > 0 ? (c.contribution * c.contribution) / totalContribution : 0
  }));
}

/**
 * Quick pre-constraint check for catastrophically bad states.
 * This runs BEFORE constraint operators to avoid crashing water properties.
 * Returns true if the state is safe enough to pass to constraint operators.
 */
export function checkPreConstraintSanity(state: SimulationState): { safe: boolean; reason?: string } {
  // Neutronics overflow (e.g. an unquenched prompt-critical excursion) must
  // be rejected before it poisons the state - a NaN/Inf power propagates into
  // heat generation and every error norm afterwards.
  if (!isFinite(state.neutronics.power) || !isFinite(state.neutronics.precursorConcentration)) {
    return {
      safe: false,
      reason: `neutronics: non-finite power (${state.neutronics.power}) or precursors (${state.neutronics.precursorConcentration})`,
    };
  }

  for (const [id, node] of state.flowNodes) {
    // Skip boundary nodes - their state is fixed and may not follow normal physics
    if (node.isBoundary) continue;

    // A node with no inventory at all cannot be evaluated (specific volume
    // undefined). A node with LITTLE inventory is not a fault: the physical
    // limit is the EOS domain, checked as a specific-volume ceiling below.
    // This used to be an absolute 0.1 kg floor, which is unphysical for
    // vapor at low pressure - saturated steam at condenser vacuum is
    // ~0.035 kg/m3, so a 3 m3 feed line that has blown down to the
    // condenser holds ~0.1 kg and a 0.1 m3 valve node holds grams; the
    // floor declared exactly the correct drained state invalid and stopped
    // the Xe-100 station-blackout run there. A helium-filled node
    // legitimately carries ~zero water; its gas mass is what matters.
    const gasMass = node.fluid.ncg ? ncgTotalMass(node.fluid.ncg) : 0;
    if (!(node.fluid.mass + gasMass > 0)) {
      return { safe: false, reason: `${id}: No inventory (${node.fluid.mass.toFixed(4)} kg water + ${gasMass.toFixed(4)} kg gas)` };
    }

    // Check for non-finite values that would crash calculations
    if (!isFinite(node.fluid.mass) || !isFinite(node.fluid.internalEnergy)) {
      return { safe: false, reason: `${id}: Non-finite mass or energy` };
    }

    // Energy below what the water model can hold at this density.
    //
    // This used to read `internalEnergy < 0`, which is only "impossible" in a
    // reference where u = 0 at absolute zero. IAPWS puts u = 0 at SATURATED
    // LIQUID AT THE TRIPLE POINT, so ice is at -334 kJ/kg and colder frost
    // lower still: a gas space carrying frozen moisture legitimately has
    // negative water energy, and this test rejected every such step. The real
    // floor is the coldest state the tables admit at this specific volume.
    //
    // internalEnergy is the node TOTAL - water plus the non-condensible gas's
    // n·Cv·T - so the floor it is held against is the total at that same
    // coldest state: the water's floor plus the gas at the coldest the model goes.
    // (Dividing the total by the water mass and comparing with the water's
    // floor alone let the gas's energy hide a water deficit. Subtracting
    // n·Cv·T is not available here: the node's temperature has not been
    // re-solved for this energy yet.)
    if (node.fluid.mass > 0) {
      const coolant = coolantOf(node), u_floor = coolant.minimumSpecificEnergy(node.volume / node.fluid.mass);
      const gasFloor = gasEnergyFloor(node.fluid.ncg, coolant);
      const U_floor = node.fluid.mass * u_floor + gasFloor;
      if (node.fluid.internalEnergy < U_floor) {
        return { safe: false, reason: `${id}: internal energy ` +
          `${(node.fluid.internalEnergy / 1e3).toFixed(1)} kJ is below the model floor ` +
          `${(U_floor / 1e3).toFixed(1)} kJ (${node.fluid.mass.toExponential(3)} kg of ${coolant.name} at ` +
          `${(u_floor / 1e3).toFixed(1)} kJ/kg, v=${(node.volume / node.fluid.mass).toExponential(3)} m³/kg` +
          (gasFloor > 0 ? `, plus ${(gasFloor / 1e3).toFixed(1)} kJ of gas at ${coolant.coldest} K` : '') + `)` };
      }
    } else if (node.fluid.internalEnergy < 0) {
      return { safe: false, reason: `${id}: Negative internal energy with no water mass` };
    }

    // Check specific volume isn't astronomically high (indicates near-vacuum
    // divergence). The threshold must sit well ABOVE physically reachable
    // states: saturated vapor at the triple point is 206 m³/kg (2.06e8 mL/kg)
    // and a steam node blowing down to condenser vacuum routinely passes
    // 10-40 m³/kg - the low-density ideal-gas path resolves those fine.
    // For nodes with NCG (like buildings with air), use total mass (steam + NCG)
    const ncgMass = node.fluid.ncg ? ncgTotalMass(node.fluid.ncg) : 0;
    const totalMass = node.fluid.mass + ncgMass;
    const v_mLkg = (node.volume / totalMass) * 1e6; // m³/kg to mL/kg
    if (v_mLkg > 1e9) { // 1000 m³/kg - far beyond the triple-point vapor line
      return { safe: false, reason: `${id}: Specific volume too high (${v_mLkg.toExponential(2)} mL/kg) - near vacuum` };
    }

    // Check specific volume isn't impossibly low (indicates mass accumulation bug)
    // Water at room temp: ~1000 mL/kg, compressed liquid minimum ~900 mL/kg
    // A quarter denser than a liquid ever is (800 mL/kg of water) is physically impossible
    // Skip this check for vapor-dominated nodes with NCG (gas density is much lower than liquid)
    if (v_mLkg < 1e6 / (1.25 * coolantOf(node).densest) && node.fluid.phase !== 'vapor') {
      const density = totalMass / node.volume;
      return { safe: false, reason: `${id}: Specific volume too low (${v_mLkg.toFixed(1)} mL/kg, ρ=${density.toFixed(0)} kg/m³) - mass accumulation` };
    }
  }
  return { safe: true };
}

/**
 * Check if a state has obviously bad physics that should cause step rejection.
 * Returns a score > 1 if the state is bad (larger = worse).
 */
// Tracks which node/check drove the most recent checkStateSanity() rejection,
// for diagnostics - the aggregate score alone doesn't say what actually happened.
export let lastSanityFailureReason = '';
// Why the most recent step attempt returned its stage-failure error (1e10):
// the operator that refused, the constraint that threw, the sanity check that
// failed. A run that dies at minimum dt dies on one of these, and the final
// error has to say which - the number 1e10 alone says nothing.
export let lastStageFailureReason = '';

export function checkStateSanity(
  oldState: SimulationState,
  newState: SimulationState,
  dt: number,
  implicitFlows = false,
  quietPressureToleranceScale = 1,
  // A/B knobs (see RK45Config.throughputGuard / netMassGuard)
  throughputGuard = true,
  netMassGuard = true,
  // EXPERIMENT knob (RK45Config.pressureGuard): the 20% pressure-change guard.
  pressureGuard = true
): number {
  let maxBadness = 0;

  // Build throughput map for new state. Connections whose transport the
  // nearly-implicit advection pass applied are exempt - their donor-cell
  // update is unconditionally stable, so their throughput is not a per-step
  // accuracy hazard and must not bind dt (that exemption is the entire
  // payoff of the implicit scheme).
  const nodeThroughput = new Map<string, number>();
  for (const conn of newState.flowConnections) {
    if (conn.implicitAdvection) continue;
    const absFlow = Math.abs(conn.massFlowRate);
    nodeThroughput.set(conn.fromNodeId, (nodeThroughput.get(conn.fromNodeId) || 0) + absFlow);
    nodeThroughput.set(conn.toNodeId, (nodeThroughput.get(conn.toNodeId) || 0) + absFlow);
  }

  // A solid at or below absolute zero (or not a number) is not a state any
  // rate can be evaluated from. Nothing downstream would refuse it - metal
  // temperatures are integrated, not solved - so it is refused here.
  for (const [id, tn] of newState.thermalNodes) {
    if (!isFinite(tn.temperature) || !(tn.temperature > 0)) {
      console.warn(`[RK45 Sanity] ${id}: non-physical solid temperature ${tn.temperature} K`);
      lastSanityFailureReason = `${id}: non-physical solid temperature ${tn.temperature} K`;
      return 1000;
    }
  }

  // Check each flow node for bad physics
  for (const [id, newNode] of newState.flowNodes) {
    // Skip boundary nodes - their state is fixed
    if (newNode.isBoundary) continue;

    const oldNode = oldState.flowNodes.get(id);
    if (!oldNode) continue;

    // Check for invalid pressure. The floor is the water model's own lowest
    // equilibrium pressure - ice at MODEL_MIN_TEMPERATURE, ~6e-6 Pa - not the
    // triple point. 611 Pa is only a floor for vapour in equilibrium with
    // LIQUID; frost at 217 K sits at 1.8 Pa, and a trace of steam in a gas
    // loop can be far below even that. With the old value every step that
    // took a node's water below the triple point was rejected, which is
    // exactly the "pinned at 273.16 K" symptom.
    if (!isFinite(newNode.fluid.pressure) || newNode.fluid.pressure < coolantOf(newNode).modelMinPressure()) {
      console.warn(`[RK45 Sanity] ${id}: Invalid pressure ${newNode.fluid.pressure}`);
      return 1000; // Definitely reject
    }

    // Negative water inventory beyond rounding scale: the step genuinely
    // overdrew the node (rounding-scale negatives were already snapped to
    // zero in applyRatesToState). Reject loudly - this must stay visible.
    if (newNode.fluid.mass < -WATER_MASS_ROUNDOFF) {
      console.warn(`[RK45 Sanity] ${id}: negative water mass ${newNode.fluid.mass.toExponential(2)} kg (overdraw)`);
      return 1000;
    }

    // Check for large pressure change (more than 20% in one step).
    // The change is measured against max(P_old, 2 bar): what destabilizes the
    // flow network is a pressure jump comparable to the driving pressures (~bar
    // scale), not relative noise at near-vacuum. Without the floor, a node
    // sitting at condenser vacuum (~7 kPa) rejects steps over ~1.5 kPa of
    // saturation-line jitter and grinds the whole simulation to sub-ms steps.
    // The floor must also admit the ~0.5 bar/step swings of small liquid nodes
    // ringing at the saturation boundary (cavitation surge): the semi-implicit
    // pressure solver damps that mode with strength ~(w*dt)^2, so rejecting the
    // larger steps traps the simulation on the wrong side of the stiffness
    // crossover and the ringing never decays. Sub-bar accuracy at low pressure
    // is still protected by the RK45 embedded error estimate.
    //
    // This guard stays active under the implicit momentum solve too: the
    // implicit scheme is unconditionally stable for the LINEARIZED
    // pressure-flow pair, but the linearization itself (compliance from the
    // local bulk modulus, conductance at the predicted flow) is only valid for
    // moderate pressure excursions. Steps that cross the saturation-dome edge
    // or swing a stiff liquid node by more than the driving-pressure scale
    // must still be resolved by shrinking dt, or the step-scale cavitation
    // slosh diverges.
    // Check for very low TOTAL inventory (water + NCG - a helium-filled
    // node legitimately carries ~zero water). Computed before the pressure
    // guard because the quiet-node relaxation below needs the inventory.
    const newGasMass = newNode.fluid.ncg ? ncgTotalMass(newNode.fluid.ncg) : 0;
    const newTotalMass = newNode.fluid.mass + newGasMass;
    // Only NO inventory is a fault (see checkPreConstraintSanity for why
    // the former 0.1 kg floor was unphysical); little inventory is a state.
    if (!(newTotalMass > 0)) {
      console.warn(`[RK45 Sanity] ${id}: No inventory ${newNode.fluid.mass} water + ${newGasMass} gas`);
      return 1000;
    }

    {
      const pScale = Math.max(oldNode.fluid.pressure, SANITY_PRESSURE_SCALE_FLOOR);
      const pChange = Math.abs(newNode.fluid.pressure - oldNode.fluid.pressure) / pScale;

      // QUIET-NODE RELAXATION: what makes a large per-step pressure swing
      // dangerous is its transport consequence - advection integrated against
      // a badly wrong pressure moves the wrong mass into neighbors. A node
      // whose throughput moves almost none of its inventory this step (a
      // stagnant dead leg ringing acoustically: huge dP, tiny flows against
      // tiny compliance) has no such consequence, and the semi-implicit
      // pressure solve damps that mode with strength ~(w*dt)^2 - it needs the
      // LARGE steps this guard would otherwise reject. Rejecting them traps
      // dt on the wrong side of the stiffness crossover and the ringing never
      // decays (observed: 2/3 of all steps rejected on tripped-feedtrain
      // valve/pump bodies). Bounded relaxation, never across a phase change:
      // the implicit solve's linearization is only trusted for excursions
      // that stay on one side of the dome.
      const throughputHere = nodeThroughput.get(id) || 0;
      const inventoryFractionMoved = (throughputHere * 0.5 * dt) / newTotalMass;
      const quiet = inventoryFractionMoved < 0.01 &&
        oldNode.fluid.phase === newNode.fluid.phase;
      const pTol = SANITY_PRESSURE_TOLERANCE * (quiet ? Math.max(1, quietPressureToleranceScale) : 1);

      if (pressureGuard && pChange > pTol) {
        // Scale badness: tolerance = badness 1, 2x tolerance = 2, etc.
        const badness = pChange / pTol;
        if (badness > maxBadness) lastSanityFailureReason = `${id}: pressure change ${(pChange * 100).toFixed(0)}% of scale (${oldNode.fluid.pressure.toFixed(0)}->${newNode.fluid.pressure.toFixed(0)} Pa)${quiet ? ' [quiet]' : ''}`;
        maxBadness = Math.max(maxBadness, badness);
      }
    }

    // Check for physically impossible density (mass accumulation bug)
    // Water density is ~1000 kg/m³, max ~1100 at high pressure
    // A fifth over a liquid's densest indicates runaway mass accumulation
    const density = newNode.fluid.mass / newNode.volume, coolant = coolantOf(newNode);
    if (density > 1.2 * coolant.densest) {
      console.warn(`[RK45 Sanity] ${id}: Density ${density.toFixed(0)} kg/m³ exceeds physical limit`);
      return 1000; // Definitely reject
    }

    // Check for large mass change relative to node inventory (water + NCG)
    // If flow * dt > 20% of node mass, the timestep is probably too large
    // Nodes under 0.1 kg are exempt, as they are from the materialCourantDt
    // ceiling: a valve or a drained line passing a large flow through a
    // small inventory is a pass-through, not a step-size hazard (its state
    // simply tracks its donor), and it must not drag the plant's dt down.
    // The net-depletion guard below still applies.
    const throughput = nodeThroughput.get(id) || 0;
    if (throughputGuard && throughput > 0 && newTotalMass >= 0.1) {
      const massMovedThisStep = throughput * 0.5 * dt; // 0.5 because we counted both ends
      const massFraction = massMovedThisStep / newTotalMass;
      if (massFraction > 0.2) {
        // More than 20% of mass moved in one step - too aggressive
        const badness = massFraction / 0.2; // 20% = 1, 40% = 2, etc.
        if (badness > maxBadness) lastSanityFailureReason = `${id}: massFraction=${(massFraction*100).toFixed(1)}% throughput=${throughput.toFixed(2)}kg/s mass=${newTotalMass.toFixed(2)}kg`;
        maxBadness = Math.max(maxBadness, badness);
      }
    }

    // Check for large net mass change (accumulation or depletion)
    // This catches cases where inflow >> outflow or vice versa
    const massChange = newNode.fluid.mass - oldNode.fluid.mass;
    const relMassChange = Math.abs(massChange) / Math.max(1, oldNode.fluid.mass);
    if (netMassGuard && relMassChange > 0.5) {
      // More than 50% mass change in one step - suspicious
      const badness = relMassChange / 0.5;
      if (badness > maxBadness) lastSanityFailureReason = `${id}: relMassChange=${(relMassChange*100).toFixed(1)}% (${oldNode.fluid.mass.toFixed(2)}->${newNode.fluid.mass.toFixed(2)}kg)`;
      maxBadness = Math.max(maxBadness, badness);
    }

    // Check for specific energy below physically possible minimum
    // This catches energy depletion faster than mass depletion (enthalpy mismatch)
    // For water: minimum u at any specific volume is on the saturation dome boundary
    // At the triple point (v_g = 206 m³/kg): u ranges from 0 (liquid) to ~2375 kJ/kg (vapor)
    // For v > v_f, estimate quality x = (v - v_f) / (v_g - v_f), then u_min = x * u_g_triple
    const v_specific = newNode.volume / newNode.fluid.mass; // m³/kg

    // Only check for vapor-like densities (ten times the liquid's volume: for water v > 0.01 m³/kg = 10 L/kg)
    // Liquid water has v ≈ 0.001 m³/kg, so anything > 0.01 should have significant vapor energy
    if (v_specific > 10 / coolant.densest) {
      // The floor is the water model's own: the ice-vapour tie line at
      // MODEL_MIN_TEMPERATURE. It used to be built by hand from the triple
      // point (u_min = x*u_g_triple, with a 10% margin), which put the floor
      // at +1150 kJ/kg for a node at 100 m³/kg when the true floor there is
      // -584 kJ/kg - so every step that cooled a gas space's moisture past the
      // triple point was penalised, and the node could not be stepped below
      // it. Sub-triple states are REAL states now; only genuinely
      // unrepresentable energy is a fault.
      //
      // Held against the node's TOTAL energy, so the gas's share of the floor
      // (n·Cv·T at that same temperature) goes on the other side - see
      // checkPreConstraintSanity.
      const u_min = coolant.minimumSpecificEnergy(v_specific);
      const gasFloor = gasEnergyFloor(newNode.fluid.ncg, coolant);
      const U_floor = newNode.fluid.mass * u_min + gasFloor;
      if (newNode.fluid.internalEnergy < U_floor) {
        const scale = Math.max(1e3, Math.abs(u_min));
        // Shortfall per kg of water, in units of the water's own floor
        const deficit = (U_floor - newNode.fluid.internalEnergy) / newNode.fluid.mass / scale;
        console.warn(`[RK45 Sanity] ${id}: Energy below the model's floor. ` +
          `U=${(newNode.fluid.internalEnergy/1e3).toFixed(1)} kJ < U_min=${(U_floor/1e3).toFixed(1)} kJ ` +
          `(water floor ${(u_min/1e3).toFixed(1)} kJ/kg at v=${v_specific.toExponential(3)} m³/kg, ` +
          `gas floor ${(gasFloor/1e3).toFixed(1)} kJ)`);
        const badness = 1 + deficit * 10;
        maxBadness = Math.max(maxBadness, badness);
      }
    }

    // Check for invalid temperature. The ceiling must admit severe-accident
    // states (steam in contact with molten fuel can approach fuel temperature,
    // ~3400K) - it exists to catch NaN/divergence, not physical extremes.
    if (!isFinite(newNode.fluid.temperature) ||
        newNode.fluid.temperature < coolant.coldest ||
        newNode.fluid.temperature > 5000) {
      console.warn(`[RK45 Sanity] ${id}: Invalid temperature ${newNode.fluid.temperature}`);
      lastSanityFailureReason = `${id}: temperature ${newNode.fluid.temperature} K is outside ` +
        `the model's ${coolant.coldest}-5000 K range`;
      return 1000;
    }
  }

  // Check flow connections for extreme accelerations. Skipped when the
  // implicit pressure-flow solve owns momentum: a backward-Euler solve
  // legitimately jumps flows straight to their new equilibrium in one step
  // (valve opening, pump start) - that is the point of the implicit scheme,
  // not an integration overshoot. Mass/pressure consequences of those jumps
  // are still guarded by the node checks above.
  if (!implicitFlows) {
    for (const newConn of newState.flowConnections) {
      const oldConn = oldState.flowConnections.find(c => c.id === newConn.id);
      if (!oldConn) continue;

      // Check for flow reversal or huge change
      const flowChange = Math.abs(newConn.massFlowRate - oldConn.massFlowRate);
      const refFlow = Math.max(100, Math.abs(oldConn.massFlowRate), Math.abs(newConn.massFlowRate));
      const relChange = flowChange / refFlow;

      if (relChange > 1.0) {
        // Flow changed by more than 100% - suspicious
        maxBadness = Math.max(maxBadness, relChange);
      }
    }
  }

  return maxBadness;
}

// ============================================================================
// RK45 Solver Configuration
// ============================================================================

export interface RK45Config {
  // Timestep bounds
  minDt: number;              // s - absolute minimum timestep
  maxDt: number;              // s - maximum timestep. No limit unless one is asked for: what
                              // bounds a step is its error
  initialDt: number;          // s - initial timestep guess

  // Error tolerances
  relTol: number;             // Relative error tolerance (e.g., 1e-3)
  absTol: number;             // Absolute error tolerance (e.g., 1e-6)

  // Timestep control
  safetyFactor: number;       // Safety factor for dt adjustment (e.g., 0.9)
  minShrinkFactor: number;    // Never shrink dt by more than this (e.g., 0.1)
  maxGrowthFactor: number;    // Never grow dt by more than this (e.g., 5)

  // Performance limits
  maxStepsPerFrame: number;   // Maximum integration steps per frame
  maxWallTimeMs: number;      // Maximum wall time per advance() call

  // Deterministic mode: disable wall time and step limits for reproducible results
  // When true, the solver will complete all steps regardless of wall time
  deterministicMode?: boolean;

  // Semi-implicit pressure solver configuration
  // Set to false to disable (use pure explicit RK45 for all physics)
  pressureSolver?: Partial<PressureSolverConfig> | false;

  // Quiet-node relaxation of the sanity check's per-step pressure-change
  // guard (see checkStateSanity): nodes moving <1% of their inventory this
  // step get their 20% tolerance scaled by this factor. 1 disables (strict
  // guard everywhere - the DEFAULT).
  //
  // EXPERIMENT RESULT (2026-07-07, the third falsified guard relaxation):
  // scale 4 looked excellent short-term (+30% speed, trajectories matching
  // strict to ~0.005% at 60 s) but over 1200 s the admitted 20-80%
  // same-phase swings on dead-leg nodes whose ringing path runs through a
  // BLOCKED connection (closed break valve, held check valves) compounded
  // instead of damping - the implicit solve cannot damp a node with no open
  // flow path - ending in negative node water masses and a 4000 K
  // divergence. Like the momentum-error de-weighting attempts before it,
  // the strict guard is load-bearing: rejecting those steps is what keeps
  // the marginally-damped modes small. Do not raise the default; re-test
  // only with a mechanism that excludes blocked-path nodes.
  quietPressureToleranceScale?: number;

  // Let constraint operators that provide applyConstraintsMutating run
  // without their defensive clone (the solver only hands them solver-private
  // states). Semantically identical by contract - bit-identical results
  // verified by scripts/bitcheck.ts - this exists as a config knob purely
  // for A/B verification (INPLACE_CONSTRAINTS=0 in the script harnesses).
  inPlaceConstraints?: boolean;

  // STEP CONTROL FOR THE FLOW SOLVE (2026-11-15).
  //
  // The embedded RK45 estimate cannot see the once-per-step implicit
  // pressure-flow solve, so that solve carries its own local error estimate:
  // the mass and energy each node's flows misplaced, relative to what the
  // node holds, RMS over the network (closureErrorNorm). It is compared with
  // closureTol and takes part in step control exactly like the RK45 error.
  //
  // closureTol is the accuracy/speed setting of the flow solve, and the one
  // the user sees (Solver panel, "Flow error tolerance"). Measured on eight
  // 65 s transients against a 2 ms reference: see DEFAULT_RK45_CONFIG.
  //
  // closureErrorControl: false takes the estimate out of step control (it
  // is still computed and reported). The three fixed-fraction guards below
  // then come back on, because nothing else bounds the flow solve's error.
  closureTol: number;
  closureErrorControl?: boolean;

  // Fixed-fraction limits that predate the error estimate above:
  //   materialCourantCeiling - never attempt a step that moves more than
  //     ~36% of a node's inventory through it;
  //   throughputGuard - reject a step that moved more than 20%;
  //   pressureGuard - reject a step that changed a node's pressure by more
  //     than 20% of max(P, 2 bar).
  // Each is a guess at "too big a step" with no error behind it. Left
  // undefined (the default) they apply only where the flow-solve error is
  // not in control: explicit momentum, or closureErrorControl off. Measured
  // 2026-11-15 with the error in control: dropping the ceiling and the
  // throughput guard is 3-6x fewer steps on the PWR/BWR at the same error
  // against the reference; dropping the pressure guard as well changes no
  // error and removes ~90% of the remaining rejections. true/false forces
  // one on or off (THROUGHPUT_GUARD / PRESSURE_GUARD / COURANT_CEILING in the
  // script harnesses).
  materialCourantCeiling?: boolean;
  throughputGuard?: boolean;
  pressureGuard?: boolean;

  /** Cut a step to land ON a saturated-liquid-line crossing instead of
   *  spanning it, so no single linearisation prices a node across the six-to-
   *  eight orders of magnitude between two-phase and liquid stiffness. Unlike
   *  the three above this is NOT a fixed fraction and not a guess: the knee's
   *  location is exact (v = v_f(u)) and the ceiling is the time to reach it at
   *  the solved mass rate. See domeCrossingDt.
   *
   *  ON by default (2026-11-19). Measured on the Xe-100 DLOFC window that
   *  manufactures a feedwater LOCA, with the EOS secant on in both cases:
   *
   *                        peak val-fwiv-1 P   bursts   rejections  speed
   *    secant only              841 bar          2       0.18%      17.5x
   *    + dome ceiling            49 bar          0       0.035%      6.2x
   *
   *  and the whole test suite 34 s -> 78 s, all 36 passing. It costs ~2.3x in
   *  wall time and buys the removal of a phantom accident: the burst, the
   *  drain of both SG tube bundles and the air ingress that followed are all
   *  gone, and the tubes hold their 3026 kg. Correctness over speed - a
   *  spurious LOCA invalidates a whole transient, where a slower one is just
   *  slower.
   *
   *  REFINEMENTS NOT TAKEN. The ceiling fires on every crossing, and most are
   *  benign (a boiling SG shell or a condenser crosses in a well-conditioned
   *  regime); capping only where the stiffness ratio across the knee is large
   *  would recover most of the 2.3x, but needs a defensible measure of
   *  "large" rather than a tuned threshold. And the residual 49 bar, against a
   *  ~5 bar baseline, says the step is not landing exactly ON the crossing -
   *  v_f(u) moves as u changes along the filling path, so the crossing mass is
   *  a first estimate. A second pass on it would likely tighten the pressure
   *  and relax the dt at the same time. */
  domeCrossingCeiling?: boolean;

  // Net-change guard (50% of a node's water per step, 1 kg floor). Default
  // on; NETMASS_GUARD=0 in the script harnesses.
  netMassGuard?: boolean;
}

const DEFAULT_RK45_CONFIG: RK45Config = {
  minDt: 1e-6,
  maxDt: Infinity,
  initialDt: 0.001,

  // relTol was tuned empirically (2026-07, RELTOL sweeps on the PWR/BWR/
  // tankburst scenarios): total step attempts form a shallow bowl with the
  // minimum near 1e-4..2e-4. Counterintuitively, LOOSER tolerance is slower -
  // it lets the marginally-damped acoustic modes of liquid loops go
  // under-resolved, they amplify, and the sanity guard thrashes the timestep.
  // Tighter tolerance keeps those modes small: 2e-4 does ~16-21% less work
  // than 1e-3 on the reactor presets with 5x better accuracy, and is neutral
  // on scenarios without liquid loops.
  relTol: 2e-4,
  absTol: 1e-6,
  // Flow-solve error tolerance, measured 2026-11-15 on eight 65 s transients
  // against a 2 ms reference (steps at 2e-4 / 6e-4 / 1e-3 / 2e-3; the old
  // fixed-fraction stepping in brackets):
  //   PWR trip            1,493 / 1,032 /   770 /   720   [8,233]
  //   BWR trip            1,404 /   949 /   863 /   740   [4,207]
  //   BWR recirc break   17,745 / 13,722 / 12,304 / 10,331 [41,495]
  //   Xe-100 circ. trip   3,706 / 2,520 / 2,043 / 1,679   [775]
  //   Xe-100 tube rupture 3,103 / 1,985 / 1,778 / 1,041   [2,750]
  // PWR/BWR wall temperatures stay within ~2 K of the reference up to 1e-3
  // (0.8 K with the old stepping, 5 K at 2e-3 on the trip). On the Xe-100
  // circulator trip only 2e-4 reproduces the reference's tube-quench time;
  // 6e-4 and looser all put it ~5 s early in 50 s, as the old stepping did,
  // so nothing between buys that back - but at 1e-3 the main-steam
  // temperature tracks the reference for 20 s where the old stepping was
  // 30 K low within 5 s. 1e-3 is the default: qualitatively right
  // everywhere, and the setting is the user's to tighten (Solver panel).
  // (Those runs counted the error in kilograms of each node's own fluid. In
  // mass and energy, 2026-12-30, 24 random plants and 4 presets give the same
  // accuracy for the same number of solves; 1e-3 is a little looser.)
  closureTol: 1e-3,

  safetyFactor: 0.9,
  minShrinkFactor: 0.1,
  maxGrowthFactor: 5.0,

  maxStepsPerFrame: 1000,
  // Per-frame compute budget for the LIVE (non-deterministic) game loop.
  // This blocks the main thread, so it has to leave room in each ~16.7 ms
  // animation frame for rendering and queued input events - at the old
  // 100 ms, typing and slider drags starved whenever the plant ran heavy.
  // Falling behind the requested sim speed is handled honestly downstream
  // (auto-slowdown, the [LAGGING] marker); input latency is not.
  maxWallTimeMs: 30,

  // Default to deterministic mode for reproducibility
  // The game loop can override this if needed for UI responsiveness
  deterministicMode: true,

  quietPressureToleranceScale: 1,

  inPlaceConstraints: true,
};

// ============================================================================
// Dormand-Prince (DOPRI5) Butcher Tableau
// ============================================================================

// DOPRI5 coefficients
const A = [
  [],
  [1/5],
  [3/40, 9/40],
  [44/45, -56/15, 32/9],
  [19372/6561, -25360/2187, 64448/6561, -212/729],
  [9017/3168, -355/33, 46732/5247, 49/176, -5103/18656],
  [35/384, 0, 500/1113, 125/192, -2187/6784, 11/84],
];

// 5th order solution weights
const B5 = [35/384, 0, 500/1113, 125/192, -2187/6784, 11/84, 0];

// 4th order solution weights (for error estimation)
const B4 = [5179/57600, 0, 7571/16695, 393/640, -92097/339200, 187/2100, 1/40];

// Error weights (B5 - B4)
const E = B5.map((b5, i) => b5 - B4[i]);

// Stage times c_i (row sums of A). Used to place the frozen advection
// tendency into each stage STATE at the drift the stage's time implies.
const C = [0, 1/5, 3/10, 4/5, 8/9, 1, 1];

// ============================================================================
// RK45 Solver Class
// ============================================================================

export class RK45Solver {
  private rateOperators: RateOperator[] = [];
  /** First-stage rates of the operators being held through this step (fastestRate). */
  private heldRates: Map<RateOperator, StateRates> = new Map();
  // What the fluid-moving operator returned for the stage evaluated last
  private stageTransport: StateRates = createZeroRates();
  private constraintOperators: ConstraintOperator[] = [];
  private operatorPairingChecked = false;
  private config: RK45Config;
  private currentDt: number;
  // Consecutive step rejections at minimum dt, ACROSS advance() calls. It
  // used to be a local of advance(), so it restarted every frame: in the
  // interactive path, where a frame ends on its wall-clock budget, a state
  // that cannot be integrated at all got a couple of attempts per frame,
  // never reached the limit, and froze the clock silently instead of
  // throwing 'Simulation stuck'. Only an accepted step (or reset()) clears it.
  private consecutiveRejectsAtMinDt = 0;

  // ACCEPTED steps taken at the step floor, consecutively, across advance()
  // calls - the sibling of consecutiveRejectsAtMinDt for the case where
  // nothing is being rejected at all. See the floor-pinning warning in the
  // accept path. Cleared by any step longer than the floor, or by reset().
  private consecutiveStepsAtFloor = 0;
  private floorPinningWarned = false;

  // Semi-implicit pressure solver - runs BEFORE constraints to pre-condition flow rates
  private pressureSolver: PressureSolver | null = null;

  // Per-flow-node total rates from the most recent step ATTEMPT (candidate)
  // and the most recent ACCEPTED step. The accepted rates feed the implicit
  // pressure solve's heat-source estimate: total dU/dt minus flow transport
  // is the wall-heat/work the closure cannot otherwise see.
  private candidateFlowRates?: Map<string, NodeRateRecord>;
  // The implicit advection pass's per-node applied rates for the CURRENT
  // step attempt (see step()); merged into candidateFlowRates.
  private candidateAdvectionRates?: Map<string, NodeRateRecord>;
  // Frozen advection tendency T0 for the CURRENT step attempt (mitigation B):
  // the solved flows' donor-cell rates at the step-start state, injected into
  // intermediate stage STATES (weight c_i) but never into the stage rates -
  // the final solution and the transport solve's books never see it.
  private candidateAdvectionTendency?: StateRates;
  // Step-start connection flows for the CURRENT attempt (outerResolve): the
  // corrector's backward-Euler momentum re-solve must integrate stamped
  // connections from the flows the step actually started with, not from the
  // predictor's output.
  private candidateStartFlows?: Map<string, number>;
  private lastOuterResolveLog = 0;
  // Scheme-governor introspection (stage 5): steps turned away before the
  // stages because the solve predicted an out-of-tolerance swing, and steps
  // run with explicit stage advection because the swing was too big but the
  // dt was inside the explicit Courant ceiling.
  public predictiveSwingRejections = 0;
  public explicitFallbackSteps = 0;
  private lastSwingRejectLog = 0;

  private lastAcceptedFlowRates?: Map<string, NodeRateRecord>;

  // Flag to dynamically enable/disable pressure solver at runtime
  public pressureSolverEnabled: boolean = true;

  // Metrics
  private totalSteps = 0;
  private rejectedSteps = 0;
  private lastStageSanityWarn = 0;
  private operatorTimes = new Map<string, number>();

  // Rejection cause histogram (for performance diagnosis): maps a coarse
  // cause key ("rk45-error", "pre-sanity", "constraint-throw", or the
  // node+check that tripped the sanity guard) to a count.
  public rejectionStats = new Map<string, number>();

  /**
   * Largest dt the throughput guard in checkStateSanity would accept, with
   * margin. The guard rejects a completed step when a node's transit flow
   * moved more than 20% of its inventory (throughput/2 * dt > 0.2 * m) -
   * the material Courant limit that the semi-implicit pressure solve does
   * NOT remove (it collapses the acoustic mode; the fluid still physically
   * transits a node in m/W seconds, and the donor-based advection is only
   * accurate well inside that). This computes the same quantity from the
   * step-START state so the limit is anticipated instead of discovered.
   *
   * Counting mirrors the guard exactly: |flow| summed over both endpoints
   * (so a transit node's W counts once after the *0.5), inventory is water
   * plus NCG, boundary nodes are exempt. Nodes below the guard's own 0.1 kg
   * floor are skipped here too - the guard handles them its own way, and a
   * dying sliver must not drag the whole plant's dt to zero through this
   * ceiling. The 0.9 margin absorbs flow growth within the step; the guard
   * stays as the backstop for fast transients that outrun it.
   */
  /**
   * Largest dt that does not carry a DRAINING node across the saturated-liquid
   * line.
   *
   * WHY. A node's pressure response to mass has a KNEE there, and it is not a
   * gentle one: the bulk modulus is ~100 Pa for low-quality two-phase and
   * ~2.2 GPa for compressed liquid, six to eight orders of magnitude apart.
   * The pressure solve is linear in each step, so it prices the node with ONE
   * slope - the one at the step's start. See
   * docs/otsg-dryout-tangent-failure.md 10.3.
   *
   * A node that FILLS is not stopped at the line, with gas in it or without:
   * the solve prices the whole way from vapour space to solid liquid
   * (PressureSolver.fillingCurve). Stopping there does harm. A pump casing
   * passing 150 kg/s with a thimble of air in it sits a gram short of full, its
   * inflow falling as the pocket stiffens; each cut took it part of the way at
   * the rate it started with, and the steps shrank towards nothing.
   *
   * WHY NOT SMOOTH IT. getEffectiveBulkModulus blends across the line over
   * 10 mL/kg for exactly this reason, and widening that blend is the wrong
   * answer: the knee is real physics, and smearing it to keep a linearisation
   * alive makes every node near the line answer mass with a stiffness that is
   * neither phase's.
   *
   * WHAT THIS DOES INSTEAD. The knee's location is a property of the node's
   * CURRENT state alone, not of the solve: the line is at v = v_f(u), so the
   * mass that reaches it is m_edge = V/v_f, computable directly. So the step
   * is cut to land ON the crossing, and the step after it starts on the other
   * side with that side's stiffness. Two steps, each linear and each priced
   * correctly, instead of one step spanning a 10^7 change in slope - the same
   * predict-don't-discover trick as materialCourantDt, applied to a state
   * event rather than a throughput limit.
   *
   * A node already AT the line is not capped (its crossing time is zero and
   * there is nothing to anticipate): it takes the step with whichever side it
   * is now on, which is what the tables report.
   */
  private domeCrossingDt(state: SimulationState): number {
    // Signed net mass rate per node, from the solved flows.
    const dmdt = new Map<string, number>();
    for (const conn of state.flowConnections) {
      const w = conn.massFlowRate;
      if (w === 0) continue;
      dmdt.set(conn.fromNodeId, (dmdt.get(conn.fromNodeId) ?? 0) - w);
      dmdt.set(conn.toNodeId, (dmdt.get(conn.toNodeId) ?? 0) + w);
    }
    let ceiling = Infinity;
    this.lastDomeCrossingNode = '';
    for (const [id, rate] of dmdt) {
      if (rate === 0) continue;
      const node = state.flowNodes.get(id);
      if (!node || node.isBoundary) continue;
      const f = node.fluid;
      // Only water-bearing condensed nodes have this knee. A vapour node's
      // response is its own gamma*P and has no line to cross from above.
      if (f.phase !== 'liquid' && f.phase !== 'two-phase') continue;
      // Same floor as materialCourantDt: a dying sliver must not drag the
      // whole plant's dt down through this ceiling.
      if (!(f.mass >= 0.1)) continue;
      if (rate > 0) continue;   // (filling: see above)
      const V = node.volume;
      const u0 = nodeWaterSpecificEnergy(node);
      const m0 = f.mass;
      // The crossing is where v = v_f(u). Both v = V/m and u = U_water/m move
      // as the node fills, so this is solved in TWO PASSES rather than one:
      // pass 1 locates the line at the node's current u, pass 2 corrects it
      // for the way the line itself moves as the node's u changes. v_f varies
      // ~1 mL/kg per 2 K along the saturated-liquid line, and the FEEDWATER
      // ISOLATION VALVE that motivated all this fills with condensate some
      // 85 K colder than itself - enough that the one-pass estimate lands
      // past the crossing and still produced a ~10x pressure spike.
      //
      // The energy rate comes from the last ACCEPTED step's per-node totals,
      // the same source the implicit pressure solve uses for its measured-q
      // heat source. If there is none yet (the very first step), pass 2 is
      // skipped and the one-pass estimate stands.
      const dEnergy = this.lastAcceptedFlowRates?.get(id)?.dEnergy;
      const v0 = V / m0;
      const crossingTime = (uAt: number): number | undefined => {
        const satDist = coolantOf(node).distanceToSaturationLine(uAt, v0);
        // distance (mL/kg) is v_f - v: positive on the liquid side of the
        // line, negative inside the dome.
        const dv = satDist.distance * 1e-6;
        const v_f = v0 + dv;
        if (!(v_f > 0)) return undefined;
        // The mass that reaches the line, as a DIFFERENCE from the mass the
        // node has: m_edge - m0 = V/(v0+dv) - V/v0 = -m0*dv/(v0+dv).
        //
        // WRITTEN THIS WAY ON PURPOSE - the algebraically equivalent
        // `V / v_f - m0` SUBTRACTS TWO NEARLY EQUAL NUMBERS and livelocked the
        // solver. For a node sitting exactly ON the line, distanceToSaturationLine
        // returns 0, so v_f is bit-identical to v0 and the difference is
        // mathematically zero - which is the case the doc comment above calls
        // out as not worth capping. But V/(V/m0) does not round-trip to m0:
        // for the 14 m suction-lift intake (V=0.4712 m3, m0=470.37 kg) it came
        // back 5.68e-14 kg high, a phantom distance to a line the node is
        // already on. Divided by the 4.9 kg/s filling it, that proposed a
        // 1.15e-14 s step - eleven orders of magnitude below minDt - which was
        // force-accepted (stepDt <= minDt accepts regardless of error),
        // advanced remainingTime by nothing, and then had currentDt restored
        // to full length by the accept path below, so the identical cut
        // recurred forever. 31000 steps in 100 s of wall clock with
        // remainingTime unchanged at three decimal places of a millisecond.
        // This form is exactly zero when dv is zero, and is better conditioned
        // for small real distances besides.
        const dmToEdge = -m0 * dv / v_f;
        // Only a crossing counts: the node must be moving TOWARD the line.
        if (dmToEdge === 0 || Math.sign(dmToEdge) !== Math.sign(rate)) return undefined;
        const t = dmToEdge / rate;
        return t > 0 ? t : undefined;
      };
      const t1 = crossingTime(u0);
      if (t1 === undefined) continue;
      let tCross = t1;
      if (dEnergy !== undefined) {
        // Pass 1 held u fixed, and the line does not hold still: it moves
        // with u. So ask how far from it the node really is at t1, with its
        // mass AND energy both advanced, and take the crossing from the rate
        // at which that gap is closing.
        //
        // The gap can fail to close at all. A core losing mass while the fuel
        // heats what is left has its line recede as fast as it approaches,
        // and it rides just off the line indefinitely. Pass 1 alone promises
        // such a node a crossing a microsecond away on every step, so the
        // earlier version, which took the nearer of the two passes, pinned
        // the whole plant at minDt with nothing being rejected. A gap that is
        // not closing is not a crossing, and is not capped.
        const mAt = m0 + rate * t1;
        if (mAt > 0) {
          const uAt = (u0 * m0 + dEnergy * t1) / mAt;
          const gap0 = coolantOf(node).distanceToSaturationLine(u0, v0).distance;
          const gap1 = coolantOf(node).distanceToSaturationLine(uAt, V / mAt).distance;
          const closed = 1 - gap1 / gap0; // fraction of the gap gone by t1
          if (!(closed > 0)) continue;
          tCross = t1 / closed;
        }
      }
      // A NODE PARKED ON THE LINE IS NOT CROSSING IT.
      //
      // The saturation boundary is an ATTRACTOR, not an event: a subcooled
      // node that starts to flash gains vapour, the vapour raises pressure at
      // fixed volume, the higher pressure raises T_sat, and that re-subcools
      // it. Both sides push back toward the line, so the state slides ALONG
      // it instead of crossing. Measured on the Xe-100 turbine trip,
      // fw-pump-1 sat there for 40+ s of sim time, alternating between
      // +3e-2 mL/kg on the liquid side and -6e-1 inside the dome at a quality
      // of 1.3e-6 - excursions of 5e-5 of v, physically indistinguishable
      // from saturated liquid - and pinned dt at minDt the whole time with
      // ZERO rejected steps. Accurate microsecond steps, a million per
      // simulated second, and the tick never retires its request.
      //
      // Such a node must not set this ceiling. Capping cannot help it, and the
      // doc above already says so: a crossing nearer than the smallest step
      // the controller will take is one "this ceiling cannot help with". The
      // asymmetry that makes abstaining safe rather than reckless is that a
      // crossing faster than minDt gets SPANNED either way - the step still
      // jumps the knee, because minDt is the floor - so the cap buys no
      // protection in this regime at all. All it buys is the livelock.
      //
      // This is not a threshold: minDt is the solver's own declared step
      // floor, and is already the floor this function returns. Crossings the
      // controller CAN resolve are untouched, which is what keeps the
      // feedwater-isolation-valve case above (a node filling 85 K colder,
      // with a real crossing a real distance away) capped as it needs to be.
      //
      // This is now a BACKSTOP, not the main guard. The second-pass estimate
      // above independently stopped promising a crossing to a node whose gap
      // is not closing at all, which was the larger half of the same problem
      // (a core losing mass as it heats, riding just off a receding line).
      // The two are independent: that one fixes a WRONG estimate, this one
      // declines to act on a RIGHT estimate that is too near to act on.
      if (tCross < this.config.minDt) continue;
      if (tCross < ceiling) { ceiling = tCross; this.lastDomeCrossingNode = id; }
    }
    // Floored at minDt, the same way materialCourantDt ends. A crossing that
    // is genuinely nearer than the smallest step the controller will take is
    // one this ceiling cannot help with: proposing a shorter step than that
    // does not avoid spanning the knee, it just hands the loop a step the
    // acceptance test force-accepts and that advances the request by nothing.
    // minDt is the solver's declared step floor and every other ceiling
    // respects it.
    return Math.max(ceiling, this.config.minDt);
  }

  // Node whose crossing set the last domeCrossingDt ceiling, for diagnostics
  // (the stuck-tick guard in advance() names it).
  public lastDomeCrossingNode = '';

  private materialCourantDt(state: SimulationState): number {
    // Implicitly-advected connections (stamped by the once-per-step pass)
    // are unconditionally STABLE at any turnover, but not unconditionally
    // trustworthy: the flows they carry were solved against step-start
    // pressures, and a step that turns a node's contents over many times
    // swings its pressure far outside that linearization's trust region -
    // measured as cv-1-inner:pressure rejections replacing the throughput
    // rejections when this ceiling exempted them entirely (discover-by-
    // rejection all over again, one guard downstream). They contribute at
    // a relaxed weight instead: 1/K of their throughput, i.e. a ceiling K
    // times the explicit one - enough turnovers per step to bury the
    // material Courant limit, few enough to keep the pressure solve inside
    // its own trust region.
    const IMPLICIT_ADVECTION_CEILING_RELAXATION = 8;
    const throughput = new Map<string, number>();
    for (const conn of state.flowConnections) {
      let absFlow = Math.abs(conn.massFlowRate);
      if (absFlow === 0) continue;
      if (conn.implicitAdvection) absFlow /= IMPLICIT_ADVECTION_CEILING_RELAXATION;
      throughput.set(conn.fromNodeId, (throughput.get(conn.fromNodeId) || 0) + absFlow);
      throughput.set(conn.toNodeId, (throughput.get(conn.toNodeId) || 0) + absFlow);
    }
    // Counter-current exchange legs (exchange-flow.ts) are transport this
    // ceiling has to see, and the net flow does not stand in for them: the
    // legs move equal VOLUMES, so on a dead-end path the net flow is zero
    // while the legs turn the node over. Watching conn.massFlowRate alone
    // left such a path looking idle and let the step run to maxDt while two
    // volumes traded their whole contents inside it. Both legs land on both
    // nodes - each end is donor to one of them.
    for (const leg of exchangeLegs(state)) {
      const absFlow = Math.abs(leg.massFlow);
      if (absFlow === 0) continue;
      const { fromNodeId, toNodeId } = leg.conn;
      throughput.set(fromNodeId, (throughput.get(fromNodeId) || 0) + absFlow);
      throughput.set(toNodeId, (throughput.get(toNodeId) || 0) + absFlow);
    }
    let ceiling = Infinity;
    for (const [id, w] of throughput) {
      const node = state.flowNodes.get(id);
      if (!node || node.isBoundary) continue;
      const gasMass = node.fluid.ncg ? ncgTotalMass(node.fluid.ncg) : 0;
      const totalMass = node.fluid.mass + gasMass;
      if (totalMass < 0.1) continue;
      // guard threshold: w * 0.5 * dt / m = 0.2  ->  dt = 0.4 m / w
      const dtNode = 0.9 * 0.4 * totalMass / w;
      if (dtNode < ceiling) ceiling = dtNode;
    }
    return Math.max(ceiling, this.config.minDt);
  }

  // Closure-consistency error of the most recent step attempt (same units
  // as the RK45 error norm), the node that dominated it and its relative
  // mispredicted inventory. Diagnostics for probes; see closureErrorNorm.
  public lastClosureError = 0;
  public lastClosureNode = '';
  public lastClosureNodeRel = 0;

  /**
   * Local error estimate for the once-per-step implicit pressure-flow solve.
   *
   * The solve linearizes each node's pressure response (compliance c_i,
   * energy slope β_i) at the step-start state, predicts the end-of-step
   * pressures, and freezes the flows it balanced against them. Nothing in
   * the RK45 error estimate sees that solve: flow momentum has no rates in
   * implicit mode, and balanced throughput cancels in the mass terms. So a
   * solve whose closure disagrees with the EOS - a wrong bulk modulus, a
   * dome edge crossed mid-step, an excursion outside the linearization's
   * trust region - was invisible to the controller and discovered only if
   * the sanity guard's 20% pressure change tripped, or not at all: the
   * helium-loop flip-flop this was built against (a fixed steam γ in the
   * gas compliance) swung ±3 bar on 60 bar and passed the guard every
   * step, with nothing able to shrink dt out of it.
   *
   * The measure (PressureSolver.measureClosureError): the mass and energy
   * each node's flows misplaced, from the network's own linear response to
   * the pressure misprediction - the part of the error that would actually
   * have moved mass, not the raw c·ΔP mismatch (which over-charges soft
   * nodes whose pressure the mass compliance does not own: OTSG partitions,
   * sliver-inventory valve nodes - measured at 100x relTol on the Xe-100 at
   * steady state, dt driven to the floor, with that naive measure).
   * Relative to what the node holds it has the form of the relative mass and
   * energy terms in computeRatesNorm, so it joins the error controller at the same
   * relTol with no tolerance of its own. A consistent closure leaves an
   * O(dt²) remainder (EOS curvature over the step) that shrinks with dt
   * like any local error, so dt adapts to it exactly as it does to the
   * explicit physics - declared where the solve can predict
   * (materialCourantDt), measured where it cannot (here).
   */
  private closureErrorNorm(fromState: SimulationState, toState: SimulationState, dt: number): number {
    const ps = this.pressureSolver;
    const m = ps && this.implicitMomentumActive() ? ps.measureClosureError(fromState, toState, dt) : null;
    if (!m) {
      this.lastClosureError = 0;
      this.lastClosureNode = '';
      this.lastClosureNodeRel = 0;
      this.lastMisplaced = undefined;
      return 0;
    }
    this.lastClosureNode = m.maxNode;
    this.lastClosureNodeRel = m.maxRel;
    this.lastClosureDetail = m.detail;
    this.lastMisplaced = m.misplaced;
    this.lastClosureError = m.rms;
    // (Not a matter of closureTol: short by all its pressure, it is a void)
    const strained = this.config.closureTol * m.strain.share / STRAIN_ALLOWED;
    if (strained > m.rms) {
      this.lastClosureError = strained;
      this.lastClosureNode = m.strain.node;
    }
    return this.lastClosureError;
  }

  /** The soonest nextEvent, no nearer than the shortest step there is. */
  private nextEvent(state: SimulationState): { id: string; dt: number } {
    let next = { id: '', dt: Infinity };
    for (const op of this.constraintOperators) {
      const e = op.nextEvent?.(state);
      if (e && e.dt < next.dt) next = e;
    }
    return { id: next.id, dt: Math.max(next.dt, this.config.minDt) };
  }

  /** The worst stepError of this attempt. Reads what closureErrorNorm found. */
  private actuatorError(to: SimulationState, dt: number): number {
    this.lastActuatorError = { id: '', relative: 0, share: 0, allowance: 1 };
    for (const op of this.constraintOperators) {
      const e = op.stepError?.(to, dt, this.lastMisplaced);
      if (!e) continue;
      const allowance = e.allowance ?? 1, share = e.relative / allowance;
      if (share > this.lastActuatorError.share) this.lastActuatorError = { id: e.id, relative: e.relative, share, allowance };
    }
    return this.lastActuatorError.share;
  }
  /** `share` is the error over its allowance: what is held to closureTol. */
  public lastActuatorError = { id: '', relative: 0, share: 0, allowance: 1 };
  public lastClosureDetail?: ClosureErrorDetail;
  private lastMisplaced?: ReadonlyMap<string, Misplaced>;

  // Nodes priced at their average state, summed over all attempts.
  public flushedNodeSteps = 0;

  /**
   * Find the nodes this step's flow replaces more than once, stamp them with
   * their average state over the step, and re-book the first stage's transport at
   * those prices (the later stages read the stamp). Only while the flows are
   * fixed for the step, i.e. with implicit momentum. See flushed-node.ts.
   *
   * What reaches such a node changes during the step as well. The first stage
   * has it at the start's price; the solve had the donor's average, and the
   * node goes where that takes it.
   */
  private stampFlushedNodes(state: SimulationState, k0: StateRates, dt: number): number {
    const config = this.pressureSolver?.config;
    if (!config || !this.implicitMomentumActive() || config.drawsFollowStep === false || config.implicitAdvection) return 0;
    const averages = this.pressureSolver!.averageStates, outgoing = outLines(state);
    const flushed: [FlowNode, FlowNode][] = [];
    for (const [id, out] of outgoing) {
      const node = state.flowNodes.get(id);
      if (!node || node.isBoundary || node.otsg || node.layers || !(flushes(node, out, dt, averages.get(id)) > 1)) continue;
      const rates = k0.flowNodes.get(id)!, net = { dMass: rates.dMass, dEnergy: rates.dEnergy, dNcg: { ...rates.dNcg }, ramp: 0 };
      for (const [donorId, lines] of outgoing) {
        const average = averages.get(donorId), donor = state.flowNodes.get(donorId)!;
        if (!average) continue;
        // (A donor flushed itself sends the same all through the step)
        const steady = flushes(donor, lines, dt, average) > 1;
        for (const l of lines) {
          if ((l.fromEnd ? l.conn.toNodeId : l.conn.fromNodeId) !== id) continue;
          const more = l.flow * (outEnthalpy(average, l) - outEnthalpy(donor, l));
          net.dEnergy += more;
          if (!steady) net.ramp += more;
          const gas = outGasShare(donor, l), gasThen = outGasShare(average, l);
          net.dMass += l.flow * (gas - gasThen);
          addGasFlow(net.dNcg, average.fluid.ncg, l.flow * gasThen);
          addGasFlow(net.dNcg, donor.fluid.ncg, -l.flow * gas);
        }
      }
      flushed.push([node, averageState(node, dt, net, out)]);
    }
    for (const [node, average] of flushed) node.outflowState = average;
    if (flushed.length > 0) {
      const live = this.stageTransport;
      this.stageTransport = this.rateOperators.find(op => op.movesFluid)!.computeRates(state);
      accumulateRates(k0, live, -1);
      accumulateRates(k0, this.stageTransport);
    }
    return flushed.length;
  }

  // Stiff wall-fluid pairs exchanged implicitly on the last attempt, and the
  // running total over all attempts (diagnostics).
  public lastStiffConvectionPairs = 0;
  public stiffConvectionPairSteps = 0;
  // Oxidant pools used up within a step and followed exactly (starved-oxidant.ts)
  public starvedOxidantSteps = 0;
  // Boiler tubes whose wall exchange was applied implicitly on the last
  // attempt, and the running total (diagnostics).
  public lastStiffOtsgTubes = 0;
  public stiffOtsgTubeSteps = 0;

  /** Attempts on which the secant-compliance pass re-solved the network
   *  because a node's dome-edge stiffness differed from its linearization
   *  (diagnostics, same reporting role as stiffConvectionPairSteps). */
  get secantResolveSteps(): number {
    return this.pressureSolver?.secantResolveSteps ?? 0;
  }

  private countRejection(cause: string): void {
    this.rejectionStats.set(cause, (this.rejectionStats.get(cause) || 0) + 1);
  }

  // Rate limiting for log messages (wall time in ms)
  private lastWallTimeLimitLog = 0;
  private lastSanityFailLog = 0;

  // Optional callback invoked after each accepted substep (for state history
  // recording). acceptedDt is the step size actually taken: recording the dt
  // sequence is what makes thinned history REPLAYABLE - the operators are
  // deterministic, so re-integrating from an earlier snapshot with the same
  // dt values reproduces the trajectory bit-for-bit (the adaptive controller
  // is the only wall-clock-influenced input, and the log pins it down).
  public onSubstepComplete?: (state: SimulationState, stepNumber: number, acceptedDt: number) => void;

  // Optional callback invoked on each REJECTED step attempt, with the state
  // the attempt started from, the candidate it produced, the dt it tried and
  // the reason it was refused. Diagnostic only - the solver's own behaviour
  // does not depend on it. This is what lets a probe see the pressure swings
  // the sanity guard refuses, which never reach onSubstepComplete.
  public onStepRejected?: (fromState: SimulationState, candidate: SimulationState, attemptedDt: number, reason: string) => void;

  constructor(config: Partial<RK45Config> = {}) {
    this.config = { ...DEFAULT_RK45_CONFIG, ...config };
    this.currentDt = this.config.initialDt;

    // Semi-implicit pressure solver for liquid compressibility
    // Runs BEFORE constraint operators to pre-condition flow rates
    if (config.pressureSolver !== false) {
      const pressureSolverConfig = typeof config.pressureSolver === 'object'
        ? { ...DEFAULT_PRESSURE_SOLVER_CONFIG, ...config.pressureSolver }
        : DEFAULT_PRESSURE_SOLVER_CONFIG;
      this.pressureSolver = new PressureSolver(pressureSolverConfig);
      this.operatorTimes.set('PressureSolver', 0);
    }
  }

  addRateOperator(op: RateOperator): void {
    this.rateOperators.push(op);
    this.operatorTimes.set(op.name, 0);
    this.operatorPairingChecked = false;
  }

  /**
   * An operator that is BOTH halves of a differential-algebraic pair (rates for
   * the integrated variables, an algebraic constraint pinning the rest) is
   * useless with only one half registered, and useless SILENTLY: the rate half
   * deliberately returns zero for the pinned variable, so a stack that forgot
   * the constraint half simply freezes that variable at its initial value with
   * no error anywhere. Six separate places in this repo build an operator
   * stack by hand, so that mistake is a question of when, not whether.
   *
   * Called once per advance() - the lists do not change mid-run, so the check
   * short-circuits on a flag after the first pass.
   */
  private checkOperatorPairing(): void {
    if (this.operatorPairingChecked) return;
    this.operatorPairingChecked = true;
    for (const op of this.rateOperators) {
      const asConstraint = op as unknown as Partial<ConstraintOperator>;
      if (typeof asConstraint.applyConstraints !== 'function') continue;
      if (this.constraintOperators.includes(asConstraint as ConstraintOperator)) continue;
      throw new Error(
        `[RK45] Operator '${op.name}' implements both RateOperator and ConstraintOperator ` +
        `but was registered only as a rate operator. Its algebraic half would never run, ` +
        `leaving the variables it pins frozen with no other symptom. ` +
        `Register the SAME instance with addConstraintOperator() too ` +
        `(after FluidStateConstraintOperator, so it reads consistent node properties).`
      );
    }
  }

  addConstraintOperator(op: ConstraintOperator): void {
    this.constraintOperators.push(op);
    this.operatorTimes.set(op.name, 0);
    this.operatorPairingChecked = false;
  }

  /**
   * Reset solver state (call when simulation is reset)
   */
  reset(): void {
    this.currentDt = this.config.initialDt;
    this.consecutiveRejectsAtMinDt = 0;
    this.consecutiveStepsAtFloor = 0;
    this.floorPinningWarned = false;
    this.totalSteps = 0;
    this.rejectedSteps = 0;
    this.rejectionStats.clear();
    // A fresh simulation must not inherit the previous plant's cross-step
    // flow-rates context (it feeds the implicit pressure solve)
    this.lastAcceptedFlowRates = undefined;
    this.candidateFlowRates = undefined;
    this.candidateAdvectionRates = undefined;
    this.candidateAdvectionTendency = undefined;
    this.candidateStartFlows = undefined;
    this.predictiveSwingRejections = 0;
    this.explicitFallbackSteps = 0;
    for (const name of this.operatorTimes.keys()) {
      this.operatorTimes.set(name, 0);
    }
  }

  /**
   * Get the status of the pressure solver
   */
  getPressureSolverStatus(): { enabled: boolean; status: ReturnType<PressureSolver['getLastStatus']> | null } {
    if (!this.pressureSolver) {
      return { enabled: false, status: null };
    }
    return {
      enabled: this.pressureSolverEnabled,
      status: this.pressureSolverEnabled ? this.pressureSolver.getLastStatus() : null,
    };
  }

  /**
   * Enable or disable deterministic mode.
   * When enabled, the solver will complete all steps regardless of wall time.
   */
  setDeterministicMode(enabled: boolean): void {
    this.config.deterministicMode = enabled;
  }

  /** The step the solver would try next (s). */
  getCurrentDt(): number {
    return this.currentDt;
  }

  /**
   * Check if deterministic mode is enabled.
   */
  getDeterministicMode(): boolean {
    return this.config.deterministicMode ?? false;
  }

  /**
   * Wall-clock budget one advance() call allows itself before yielding, in ms.
   * Deterministic mode ignores it (that is the whole difference), but callers
   * still need the number: it is this solver's definition of "one frame's
   * worth of work", and the game loop sizes its deterministic-mode request
   * from it so the two cannot drift apart.
   */
  getMaxWallTimeMs(): number {
    return this.config.maxWallTimeMs;
  }

  /**
   * Compute total rates from all rate operators
   *
   * IMPORTANT: We must apply constraints BEFORE computing rates to ensure
   * algebraic variables (flow rates, pressures) are consistent with the
   * current state. Otherwise intermediate RK stages use stale values.
   *
   * Returns null if the state is too bad to process (pre-constraint sanity failure).
   *
   * Pass alreadyConstrained=true when the caller just ran applyAllConstraints on
   * this state - constraint operators are algebraic, so re-applying them would
   * only burn time (water-property lookups dominate the step cost).
   *
   * stepDt is the step's length on its first stage, which decides there which
   * operators to hold (fastestRate), and undefined on stages 2-7, which reuse
   * what it held.
   */
  private computeTotalRates(state: SimulationState, alreadyConstrained = false, stepDt?: number): StateRates | null {
    // Quick sanity check before constraints to avoid crashing water properties
    const preCheck = checkPreConstraintSanity(state);
    if (!preCheck.safe) {
      console.warn(`[RK45 computeRates] Pre-constraint sanity failed: ${preCheck.reason}`);
      return null;
    }

    // First, ensure algebraic constraints are satisfied for this state
    // This updates flow rates based on current pressures, which is critical
    // for the DAE nature of this system
    //
    // A state can pass checkPreConstraintSanity (finite, non-negative, plausible
    // specific volume) yet still be a (mass, energy, volume) combination that has
    // no valid pressure solution - e.g. an RK intermediate stage that overshoots
    // into a density/energy pair no real fluid state reaches at any pressure.
    // Water-properties throws loudly in that case (by design - see CLAUDE.md).
    // Treat that the same as a pre-constraint sanity failure: reject this stage
    // so the adaptive step controller can shrink dt and retry, instead of letting
    // the exception crash the whole simulation before BurstCheckOperator or the
    // error-based step rejection ever get a chance to run.
    let constrainedState = state;
    if (!alreadyConstrained) {
      try {
        for (const op of this.constraintOperators) {
          if (op.finalOnly) continue; // side-effecting ops run only on accepted states
          constrainedState = op.applyConstraints(constrainedState);
        }
      } catch (e) {
        if (e instanceof LiquidsMeet) throw e;
        const message = e instanceof Error ? e.message : String(e);
        console.warn(`[RK45 computeRates] Constraint operator threw, rejecting stage: ${message}`);
        lastStageFailureReason = `a constraint operator threw on a stage: ${message}`;
        return null;
      }
    }

    // Now compute rates using the constrained state
    let totalRates = createZeroRates();

    // The neutronics rate operator stores live diagnostics (reactivity and
    // its breakdown) on the state it evaluates. That is `constrainedState`,
    // a throwaway clone - copy the diagnostics back to the caller's state so
    // accepted states (and everything cloned from them) display live values.
    const carryNeutronicsDiagnostics = constrainedState !== state;

    const implicitMomentum = this.implicitMomentumActive();
    // A rate operator handed a TRIAL state may legitimately refuse it. RK
    // stages routinely reach out into states the plant never occupies -
    // that is what the error controller is for - and a model that checks its
    // own domain (the OTSG closure asking the steam tables about a sliver of
    // vapour carrying a whole node's energy) will say so. Refusing a trial
    // state means "this step was too big", not "the physics is broken", and
    // it is the same thing the constraint operators above are already allowed
    // to say: reject the stage, let dt shrink, try again. If the state is
    // genuinely broken rather than merely overshot, shrinking will not help
    // and the solver's stuck-at-minimum-dt check still fails the run - after
    // it has established that, rather than on the first trial evaluation.
    let failingOp = '';
    try {
      for (const op of this.rateOperators) {
        // The implicit pressure-flow solve owns connection momentum: skip the
        // explicit momentum operator entirely. Its absence also removes flow
        // momentum from the RK45 error estimate (no rates -> no contribution).
        if (op.providesFlowMomentum && implicitMomentum) continue;
        failingOp = op.name;
        const t0 = performance.now();
        const held = stepDt === undefined ? this.heldRates.get(op) : undefined;
        const opRates = held ?? op.computeRates(constrainedState);
        if (!held && !op.knowsRegions) shareWithUpper(constrainedState, opRates);
        if (stepDt !== undefined && op.fastestRate !== undefined
          && stepDt * op.fastestRate < HOLD_MAX_CHANGE) {
          this.heldRates.set(op, opRates);
        }
        this.operatorTimes.set(op.name, (this.operatorTimes.get(op.name) || 0) + (performance.now() - t0));
        accumulateRates(totalRates, opRates);
        if (op.movesFluid) this.stageTransport = opRates;
      }
      failingOp = 'starved oxidant';
      feedStarvedMetal(constrainedState, totalRates);
    } catch (e) {
      if (e instanceof LiquidsMeet) throw e;
      const message = e instanceof Error ? e.message : String(e);
      // Throttled: a stage refusal is a normal part of finding the step size,
      // and a plant that hits one usually hits it on every retry until dt is
      // small enough. The first is the informative one.
      const now = performance.now();
      if (now - lastStageRefusalLog > 1000) {
        console.warn(`[RK45 computeRates] Rate operator '${failingOp}' refused this stage, ` +
          `rejecting it: ${message}`);
        lastStageRefusalLog = now;
      }
      lastStageFailureReason = `rate operator '${failingOp}' refused the stage: ${message}`;
      return null;
    }

    if (carryNeutronicsDiagnostics) {
      state.neutronics.reactivity = constrainedState.neutronics.reactivity;
      state.neutronics.reactivityBreakdown = constrainedState.neutronics.reactivityBreakdown;
      state.neutronics.diagnostics = constrainedState.neutronics.diagnostics;
    }

    return totalRates;
  }

  /**
   * True when the semi-implicit pressure solver is active AND configured to
   * own the full momentum update (backward-Euler flows replace explicit RK45
   * momentum integration).
   */
  /**
   * True when the flow solve's own error estimate (closureErrorNorm) takes
   * part in step control: the implicit momentum solve is running and the
   * estimate has not been switched out. Where it is false the fixed-fraction
   * guards stand in for it (see RK45Config.materialCourantCeiling).
   */
  flowErrorInControl(): boolean {
    return this.config.closureErrorControl !== false && this.implicitMomentumActive();
  }

  /** Flow-solve error tolerance (RK45Config.closureTol). */
  setClosureTol(tol: number): void {
    if (!(tol > 0) || !isFinite(tol)) throw new Error(`[RK45] closureTol must be a positive number, got ${tol}`);
    this.config.closureTol = tol;
  }
  getClosureTol(): number { return this.config.closureTol; }

  implicitMomentumActive(): boolean {
    return !!(
      this.pressureSolver &&
      this.pressureSolverEnabled &&
      this.pressureSolver.config.implicitMomentum
    );
  }

  /**
   * Apply all constraint operators
   *
   * @param dt - The timestep this constraint application belongs to. Used by the
   *   semi-implicit pressure solver to scale its flow corrections.
   * @param isFinal - True when this state is a step-acceptance candidate rather
   *   than an intermediate RK stage. Operators marked finalOnly (irreversible
   *   side effects like bursting components) run only when this is true.
   */
  private applyAllConstraints(state: SimulationState, dt: number, isFinal = false): SimulationState {
    let result = state;

    // FIRST: Run semi-implicit pressure solver to pre-condition flow rates
    // This adjusts massFlowRate on connections to approximately satisfy mass
    // conservation at liquid nodes, BEFORE we compute pressures from steam tables.
    // This removes the acoustic timescale stiffness from compressed liquid.
    //
    // Note: The pressure solver does NOT modify node pressures - it only adjusts
    // flow rates. The actual pressures remain thermodynamically consistent as
    // computed by FluidStateConstraintOperator from (m, U, V).
    //
    // In implicit momentum mode this is NOT done here: the backward-Euler
    // momentum solve runs exactly ONCE per step attempt (see step()), and the
    // resulting end-of-step flows are frozen through all RK stages so the
    // advected mass exactly matches the solve's mass-balance closure. Re-
    // solving per stage would give each stage slightly different flows, and
    // the 5th-order combination of those would deposit stage-averaged mass
    // that matches NO balance - a ppm-scale mass error that stiff liquid
    // nodes amplify into bar-scale pressure flicker.
    if (this.pressureSolver && this.pressureSolverEnabled && !this.implicitMomentumActive()) {
      const t0 = performance.now();
      this.pressureSolver.solve(result, dt);
      this.operatorTimes.set('PressureSolver', (this.operatorTimes.get('PressureSolver') || 0) + (performance.now() - t0));
    }

    // THEN: Apply standard constraint operators (thermodynamic consistency, etc.)
    // The incoming state is always solver-private here (fresh from
    // applyRatesToState or the implicit-momentum clone), so operators that
    // provide the in-place variant run without their defensive clone.
    for (const op of this.constraintOperators) {
      if (op.finalOnly && !isFinal) continue;
      if (op.postAcceptOnly) continue; // deferred until the step is ACCEPTED
      const t0 = performance.now();
      result = this.config.inPlaceConstraints && op.applyConstraintsMutating
        ? op.applyConstraintsMutating(result, dt)
        : op.applyConstraints(result, dt);
      this.operatorTimes.set(op.name, (this.operatorTimes.get(op.name) || 0) + (performance.now() - t0));
    }

    return result;
  }

  /**
   * Constraint operators that commit irreversible outcomes (bursting) run
   * only here, on a state that has already passed the error controller AND
   * the sanity check. Candidate states routinely overshoot into transient
   * garbage pressures before being rejected; deciding a burst there either
   * spams phantom events (state discarded) or, if the garbage slips past
   * the checks, permanently ruptures a component off a state that never
   * physically existed.
   */
  /**
   * A component crossed a rupture threshold on the step just accepted and is
   * on probation (see BurstCheckOperator.considerRupture): shrink the next
   * step so the criterion is retested at a smaller dt.
   *
   * This is what makes the probation mean something. A real overpressure is
   * dt-independent and survives; a pressure excursion that a stiff liquid-full
   * node produced from a mass-balance residual does not. Refining the NEXT step
   * rather than redoing this one is deliberate: redoing it would need a clone
   * of every pre-step state against the chance of a rupture, and in-place
   * constraint application means the pre-step state is not intact to return to.
   * The cost is that the rupture commits one short step late, which is far
   * below any timescale the plant cares about.
   */
  private refineForRuptureCandidates(state: SimulationState, dt: number): void {
    if (!state.burstStates) return;
    // Only ever SHRINK. On the accept path error <= tol, so the controller's
    // own factor is at least safetyFactor and dt/8 is always the smaller of
    // the two - but minShrinkFactor (0.1) is below 1/8, so that invariant
    // rests on the accept condition rather than on the clamp. Taking the min
    // makes "refine, never coarsen" true locally instead of by argument.
    const shrinkTo = (want: number): void => {
      this.currentDt = Math.max(this.config.minDt, Math.min(this.currentDt, want));
    };
    for (const b of state.burstStates.values()) {
      // A rupture on probation: retest the crossing at a smaller step.
      const c = b.ruptureCandidate;
      if (c && !b.isBurst && c.time === state.time) {
        shrinkTo(dt / RUPTURE_REFINE_FACTOR);
      }
      // A break still swinging open: step small enough to integrate the flap
      // rather than jumping past it. This is what lets the break size depend
      // on how fast the node vents - at a step longer than the opening, the
      // hole is simply fully open before the solver looks again. Sub-
      // millisecond for a thin wall at high pressure, and it lapses as soon
      // as the flap arrests, so the cost is a handful of steps per rupture.
      if (b.isBurst && b.flapStepHint !== undefined && b.flapStepHint > 0) {
        shrinkTo(b.flapStepHint);
      }
    }
  }

  private applyPostAcceptConstraints(state: SimulationState, dt: number): SimulationState {
    let result = state;
    // The accepted step's own flows and rates set where the phases stand for
    // the next one. Runs on every path that accepts a step, replay included.
    updatePhaseTraffic(result, this.lastAcceptedFlowRates, dt);
    updateLineColumns(result, dt);
    for (const op of this.constraintOperators) {
      if (!op.postAcceptOnly) continue;
      const t0 = performance.now();
      result = op.applyConstraints(result, dt);
      this.operatorTimes.set(op.name, (this.operatorTimes.get(op.name) || 0) + (performance.now() - t0));
    }
    return result;
  }

  /**
   * Outer re-solve (stage-3 corrector, docs/implicit-energy-advection-design.md).
   *
   * The predictor's flows were linearized at the step-START state; on stiff
   * small nodes (relief valves, near-empty pump inlets) the pressure the step
   * actually produces sits far outside that linearization, and the
   * inconsistent flows destabilize the plant at large dt. So: run the
   * predictor's transport once on a throwaway clone to SEE the end state,
   * then re-solve the pressure-flow system against it -
   *
   *  1. probe = clone of the post-stage state; apply the implicit transport
   *     and re-derive (T, P, phase). This is the end state the predictor's
   *     flows imply, including the valve/choke response to it.
   *  2. Re-solve in corrector mode: end-state compliances, conductances,
   *     and donor enthalpies; the step-start flows as the momentum initial
   *     condition; and the predictor's flows as the BANKED closure reference
   *     (the probe's pressures already contain their transport, so the
   *     compliance equation prices only the flow change - without that, the
   *     corrector double-books the step's pressure response and
   *     anti-damps the loops it is meant to steady). Unstamped connections
   *     are skipped: their stage-explicit transport is settled fact, and the
   *     corrector must not disturb the flow/transport identity it rests on.
   *  3. Adopt the corrected flows for stamped connections only. The caller
   *     then applies the implicit transport with THEM, so the books, the
   *     measured-q merge, and the momentum state all follow the flows that
   *     actually move the mass.
   *
   * One Picard sweep of the fully-coupled implicit step. The stages keep the
   * predictor-flow drift (an O(dt²) splitting residual - they are not
   * re-run). Throws propagate to the caller's try, rejecting the attempt.
   */
  private correctSolvedFlows(newState: SimulationState, dt: number): void {
    const solver = this.pressureSolver!;
    let probe = cloneSimulationState(newState);
    solver.applyImplicitAdvection(probe, dt);
    // Full constraint pass, not FluidState alone: nodes whose pressure is
    // co-determined by other constraint operators (condenser hotwell, flow
    // dynamics) otherwise show the corrector a phantom end pressure, and it
    // "corrects" against it with the same sign every step - measured as a
    // persistent +2 kg/s on the condensate train and a slow power drift
    // even at dt=20ms. Post-accept operators (relief latching, bursting)
    // are excluded by applyAllConstraints itself; the pressure solver is
    // skipped in implicit-momentum mode. The probe is throwaway either way.
    probe = this.applyAllConstraints(probe, dt, true);
    // The probe's connections still carry the PREDICTOR's flows - the solve
    // needs them as the banked reference for its closure; the step-start
    // flows go in as the momentum initial condition only.
    solver.solve(probe, dt, this.lastAcceptedFlowRates,
      { startFlows: this.candidateStartFlows! });

    const corrected = new Map<string, number>();
    for (const conn of probe.flowConnections) corrected.set(conn.id, conn.massFlowRate);
    const diag = solver.config.outerResolveDiag
      ? [] as Array<{ id: string; w1: number; w2: number }>
      : null;
    for (const conn of newState.flowConnections) {
      if (!conn.implicitAdvection) continue;
      const w2 = corrected.get(conn.id);
      if (w2 === undefined) continue;
      if (diag) diag.push({ id: conn.id, w1: conn.massFlowRate, w2 });
      conn.massFlowRate = w2;
    }

    if (diag) {
      const now = performance.now();
      if (now - this.lastOuterResolveLog > 1000) {
        this.lastOuterResolveLog = now;
        diag.sort((a, b) => Math.abs(b.w2 - b.w1) - Math.abs(a.w2 - a.w1));
        const lines = diag.slice(0, 3).map(d => {
          const c = newState.flowConnections.find(x => x.id === d.id)!;
          const p0f = newState.flowNodes.get(c.fromNodeId)?.fluid.pressure ?? NaN;
          const p1f = probe.flowNodes.get(c.fromNodeId)?.fluid.pressure ?? NaN;
          const p0t = newState.flowNodes.get(c.toNodeId)?.fluid.pressure ?? NaN;
          const p1t = probe.flowNodes.get(c.toNodeId)?.fluid.pressure ?? NaN;
          return `${d.id}: ${d.w1.toFixed(2)}->${d.w2.toFixed(2)} kg/s ` +
            `(from P ${(p0f / 1e5).toFixed(2)}->${(p1f / 1e5).toFixed(2)} bar, ` +
            `to P ${(p0t / 1e5).toFixed(2)}->${(p1t / 1e5).toFixed(2)} bar)`;
        });
        console.log(`[OuterResolve] t=${newState.time.toFixed(1)}s dt=${(dt * 1e3).toFixed(1)}ms ` +
          `largest corrections:\n  ${lines.join('\n  ')}`);
      }
    }
  }

  /**
   * Take a single RK45 step
   * Returns the new state, error estimate, and whether step was accepted
   */
  private step(state: SimulationState, dt: number): {
    newState: SimulationState;
    error: number;
    k: StateRates[];
    errorRates: StateRates;
  } {
    // Implicit momentum: perform the backward-Euler pressure-flow solve ONCE
    // per step attempt, on a clone (the attempt may be rejected and retried
    // with a smaller dt, and the solve is dt-dependent). The solved end-of-
    // step flows ṁ¹ are frozen through all RK stages - transport integrates
    // against constant flows, so the mass each node receives is exactly the
    // net flow the solve balanced. applyAllConstraints() skips the solver in
    // this mode.
    this.candidateAdvectionRates = undefined;
    this.candidateAdvectionTendency = undefined;
    this.candidateStartFlows = undefined;
    // The step works on its own copy, never the caller's state.
    state = cloneSimulationState(state);
    for (const op of this.constraintOperators) op.beginStep?.(state, dt);
    if (this.implicitMomentumActive() && this.pressureSolver) {
      const t0 = performance.now();
      const solvedState = state;
      if (this.pressureSolver.config.implicitAdvection && this.pressureSolver.config.outerResolve) {
        const w0 = new Map<string, number>();
        for (const conn of state.flowConnections) w0.set(conn.id, conn.massFlowRate);
        this.candidateStartFlows = w0;
      }
      try {
        this.pressureSolver.solve(solvedState, dt, withBoilingNow(solvedState, dt, this.lastAcceptedFlowRates));
        // Nearly-implicit advection, part 1 of 2: stamp the partition from
        // the step-start state so the stages' explicit advection operator,
        // the throughput guard, and the Courant ceiling all read one
        // consistent booking. The transport itself is applied after the
        // stages (physics-then-advection splitting - see
        // stampImplicitAdvection for why not before).
        //
        // SCHEME GOVERNOR (stage 5): the implicit split is only trustworthy
        // while the solve's linearization is - and the solve just PREDICTED
        // this step's pressure swing, before any stage work is spent. Three
        // deterministic outcomes of (state, dt), so the choice cannot
        // flip-flop:
        //   swing within the guard's tolerance -> implicit advection (stamp
        //     + frozen tendency), dt free to ride the relaxed ceiling;
        //   swing too big, dt within the explicit Courant ceiling -> run
        //     THIS step with explicit stage advection (the proven scheme is
        //     trusted exactly where its own ceiling says so);
        //   swing too big and dt beyond the explicit ceiling -> reject now,
        //     for the cost of one LU instead of a doomed six-stage attempt
        //     (the same predict-don't-discover trick as materialCourantDt).
        if (this.pressureSolver.config.implicitAdvection) {
          const swing = this.pressureSolver.getLastPredictedSwing();
          // 0.9: same headroom convention as the materialCourantDt ceiling -
          // the prediction is linear, the realized swing can grow a little.
          if (swing <= 0.9 * SANITY_PRESSURE_TOLERANCE) {
            const tendency = this.pressureSolver.stampImplicitAdvection(solvedState);
            if (tendency.size > 0) {
              const tendencyRates = createZeroRates();
              for (const [id, t] of tendency) tendencyRates.flowNodes.set(id, t);
              this.candidateAdvectionTendency = tendencyRates;
            }
          } else {
            // Stale stamps from the previous accepted step must not leak
            // into an explicit attempt (the advection operator and the
            // guards read them).
            for (const conn of solvedState.flowConnections) conn.implicitAdvection = false;
            const explicitCeiling = this.materialCourantDt(solvedState);
            if (dt > explicitCeiling) {
              this.predictiveSwingRejections++;
              const now = performance.now();
              if (now - this.lastSwingRejectLog > 1000) {
                this.lastSwingRejectLog = now;
                console.warn(`[RK45] Predicted pressure swing ${(swing * 100).toFixed(0)}% of scale ` +
                  `at dt=${(dt * 1e3).toFixed(1)}ms (explicit ceiling ${(explicitCeiling * 1e3).toFixed(1)}ms) - ` +
                  `rejecting before the stages`);
              }
              lastStageFailureReason = `predicted pressure swing ${(swing * 100).toFixed(0)}% of scale ` +
                `at dt=${(dt * 1e3).toFixed(3)} ms, beyond the explicit ceiling of ${(explicitCeiling * 1e3).toFixed(3)} ms`;
              return { newState: state, error: 1e10, k: [], errorRates: createZeroRates() };
            }
            this.explicitFallbackSteps++;
          }
        }
      } catch (e) {
        if (e instanceof LiquidsMeet) throw e;
        const message = e instanceof Error ? e.message : String(e);
        console.warn(`[RK45] Implicit momentum solve failed, rejecting step: ${message}`);
        lastStageFailureReason = `the implicit momentum solve failed: ${message}`;
        return { newState: state, error: 1e10, k: [], errorRates: createZeroRates() };
      }
      this.operatorTimes.set('PressureSolver', (this.operatorTimes.get('PressureSolver') || 0) + (performance.now() - t0));
    }

    // Every wall-fluid pair live for the first stage; the ones this step
    // cannot resolve are found from its rates (see stiff-convection.ts).
    clearStiffConvection(state);
    clearStarvedOxidant(state);
    // Boiler tubes whose wall exchange relaxes faster than the step: stamped
    // now, their exact duties set from the first stage's rates below (see
    // stampStiffOtsgTubes).
    // (Solving a tube's partition can fail, which rejects the step like every
    // other solve in it.)
    try {
      this.lastStiffOtsgTubes = stampStiffOtsgTubes(state, dt);
    } catch (e) {
      if (e instanceof LiquidsMeet) throw e;
      const message = e instanceof Error ? e.message : String(e);
      console.warn(`[RK45] Boiler tube partition failed, rejecting step: ${message}`);
      lastStageFailureReason = `a boiler tube's partition failed: ${message}`;
      return { newState: state, error: 1e10, k: [], errorRates: createZeroRates() };
    }
    this.stiffOtsgTubeSteps += this.lastStiffOtsgTubes;

    // Decay heat groups faster than the step: their exact solution over it
    // (DECAY POOLS OVER A STEP, operators/neutronics.ts).
    const pools = state.neutronics.decayHeatPools;
    state.neutronics.decayHeatStep = pools && { from: pools, dt };

    // Compute the 7 stages of DOPRI5
    const k: StateRates[] = [];

    // k1 = f(t, y)
    this.heldRates.clear();
    const k0 = this.computeTotalRates(state, false, dt);
    if (k0 === null) {
      // Initial state is catastrophically bad - return failure
      return {
        newState: state,
        error: 1e10,
        k: [],
        errorRates: createZeroRates(),
      };
    }
    try {
      this.flushedNodeSteps += this.stampFlushedNodes(state, k0, dt);
    } catch (e) {
      if (e instanceof LiquidsMeet) throw e;
      const message = e instanceof Error ? e.message : String(e);
      console.warn(`[RK45] Flushed-node end state failed, rejecting step: ${message}`);
      lastStageFailureReason = `the end state of a flushed node failed: ${message}`;
      return { newState: state, error: 1e10, k: [], errorRates: createZeroRates() };
    }
    // Both of these PROJECT the state forward by dt to decide what is stiff,
    // and a projection is not a state the model has agreed to: at too long a
    // dt it can land somewhere water-properties cannot resolve and throw from
    // inside the tables. That has to reject the step like any other stage
    // failure - the retry at a shorter dt projects somewhere sane - rather
    // than ending the run. (A pump casing filling at 20 kg/s from the tank
    // above it, 8 g of water in it at the first instant, projected to a 150 K
    // gas and took the sublimation floor out with it.)
    const boiling = new Map<string, BoilingDuty>();
    try {
      if (this.lastStiffOtsgTubes > 0) completeStiffOtsgTubes(state, k0, dt);
      this.starvedOxidantSteps += planStarvedOxidant(state, k0, dt);
      this.lastStiffConvectionPairs = applyStiffConvection(state, k0, dt, this.candidateAdvectionTendency, boiling);
    } catch (e) {
      if (e instanceof LiquidsMeet) throw e;
      const message = e instanceof Error ? e.message : String(e);
      console.warn(`[RK45] Stiff wall-exchange projection threw, rejecting step: ${message}`);
      lastStageFailureReason = `the stiff wall-exchange projection threw: ${message}`;
      return { newState: state, error: 1e10, k: [], errorRates: createZeroRates() };
    }
    this.stiffConvectionPairSteps += this.lastStiffConvectionPairs;
    k[0] = k0;
    const transports = [this.stageTransport];

    // k2 through k7
    for (let i = 1; i <= 6; i++) {
      // y_stage = y + dt * sum(A[i][j] * k[j])
      const stageRates = createZeroRates();
      for (let j = 0; j < i; j++) {
        accumulateRates(stageRates, k[j], A[i][j]);
      }
      // Frozen advection tendency, weight c_i: the stage EVALUATES against a
      // state that has received its share of the step's transport, but the
      // tendency never enters k[] - the 5th-order solution and the error
      // estimate stay physics-only, and the post-stage transport solve keeps
      // sole ownership of the advection books.
      if (this.candidateAdvectionTendency) {
        accumulateRates(stageRates, this.candidateAdvectionTendency, C[i]);
      }
      const stageState = applyRatesToState(state, stageRates, dt);

      // Quick sanity check before constraints to avoid crashing water properties
      const preCheck = checkPreConstraintSanity(stageState);
      if (!preCheck.safe) {
        // Intermediate stage is catastrophically bad - return failure.
        // Log (rate-limited) - this is the only stage-rejection path that
        // would otherwise be silent, and a simulation dying "at minimum dt"
        // with no message is undiagnosable.
        const now = performance.now();
        if (now - this.lastStageSanityWarn > 1000) {
          this.lastStageSanityWarn = now;
          console.warn(`[RK45] Intermediate stage failed pre-constraint sanity, rejecting: ${preCheck.reason}`);
        }
        lastStageFailureReason = `an intermediate stage failed pre-constraint sanity: ${preCheck.reason}`;
        return {
          newState: state,
          error: 1e10,
          k,
          errorRates: createZeroRates(),
        };
      }

      // Apply constraints at intermediate stages for stability.
      // Like the computeTotalRates() call below, this can throw if the stage
      // overshot into a state water-properties can't resolve - reject the
      // stage in that case rather than letting the exception propagate.
      let constrainedStage: SimulationState;
      try {
        constrainedStage = this.applyAllConstraints(stageState, dt);
      } catch (e) {
        if (e instanceof LiquidsMeet) throw e;
        const message = e instanceof Error ? e.message : String(e);
        console.warn(`[RK45] Constraint operator threw on intermediate stage, rejecting: ${message}`);
        lastStageFailureReason = `a constraint operator threw on an intermediate stage: ${message}`;
        return {
          newState: state,
          error: 1e10,
          k,
          errorRates: createZeroRates(),
        };
      }

      // Stage was just constrained above - skip the redundant constraint pass
      const ki = this.computeTotalRates(constrainedStage, true);
      if (ki === null) {
        // Constraint operators made state worse somehow - return failure
        return {
          newState: state,
          error: 1e10,
          k,
          errorRates: createZeroRates(),
        };
      }
      k[i] = ki;
      transports.push(this.stageTransport);
    }

    // Compute 5th order solution: y5 = y + dt * sum(B5[i] * k[i])
    const solution5Rates = createZeroRates();
    for (let i = 0; i < 7; i++) {
      accumulateRates(solution5Rates, k[i], B5[i]);
    }
    const newState = applyRatesToState(state, solution5Rates, dt);
    // The stiff-tube stamps belong to this step's stages; an evaluation of
    // the candidate (constraints, displays, the next attempt) sees the live
    // duties again.
    // Its partition is solved in full, too. The tangent the stages ride knows
    // nothing of the metal having moved and is trusted to 0.4% (0.7 bar on a
    // 165 bar boiler): good enough for a stage's rates, but this is the
    // pressure the plant reads and the next step starts from. Published off
    // the tangent it stood 0.4 bar out and jumped each time the anchor was
    // renewed. The next attempt asks for this same solve and finds it cached.
    for (const node of newState.flowNodes.values()) {
      node.outflowState = undefined;
      if (!node.otsg) continue;
      node.otsg.wallImplicit = undefined;
      node.otsg.partitionLin = undefined;
    }
    if (this.lastStiffConvectionPairs > 0) clearStiffConvection(newState);
    clearStarvedOxidant(newState);
    state.neutronics.decayHeatStep = newState.neutronics.decayHeatStep = undefined;

    // Nearly-implicit advection, part 2 of 2: apply the step's transport for
    // the stamped connection set against the solved (frozen) flows, using
    // the post-stage states as donors. The final constraint application
    // re-derives (T, P) from the mutated (m, U, ncg). A failed invariant
    // (a node drained dry, a non-physical composition) rejects the step the
    // same way a failed pressure solve does.
    if (this.implicitMomentumActive() && this.pressureSolver?.config.implicitAdvection) {
      try {
        if (this.pressureSolver.config.outerResolve && this.candidateStartFlows) {
          this.correctSolvedFlows(newState, dt);
        }
        this.candidateAdvectionRates =
          this.pressureSolver.applyImplicitAdvection(newState, dt);
      } catch (e) {
        if (e instanceof LiquidsMeet) throw e;
        const message = e instanceof Error ? e.message : String(e);
        console.warn(`[RK45] Implicit advection failed, rejecting step: ${message}`);
        lastStageFailureReason = `implicit advection failed: ${message}`;
        return { newState: state, error: 1e10, k, errorRates: solution5Rates };
      }
    }

    // Stash this attempt's per-flow-node total rates; promoted to
    // lastAcceptedFlowRates only if the step is ACCEPTED. The implicit
    // pressure solve uses them to estimate each node's non-flow heat source.
    // The measured-q convention is "total observed dU/dt minus modeled
    // transport at current flows", so transport the implicit advection pass
    // applied OUTSIDE the rates must be folded back in here - otherwise q
    // double-subtracts it for every implicitly-advected node.
    if (this.candidateAdvectionRates) {
      const merged = new Map<string, NodeRateRecord>();
      for (const [id, r] of solution5Rates.flowNodes) {
        const adv = this.candidateAdvectionRates.get(id);
        merged.set(id, adv
          ? { ...r, dMass: r.dMass + adv.dMass, dEnergy: r.dEnergy + adv.dEnergy }
          : r);
      }
      this.candidateFlowRates = merged;
    } else {
      this.candidateFlowRates = solution5Rates.flowNodes;
    }
    // What no flow carried, apart: the same weighting over the stages
    const record = new Map<string, NodeRateRecord>();
    for (const [id, r] of this.candidateFlowRates) {
      let source = 0, upperSource = 0;
      for (let i = 0; i < 7; i++) {
        if (B5[i] === 0) continue;
        source += B5[i] * ((k[i].flowNodes.get(id)?.dEnergy ?? 0) - (transports[i].flowNodes.get(id)?.dEnergy ?? 0));
        upperSource += B5[i] * ((k[i].flowNodes.get(id)?.dUpper?.U ?? 0) - (transports[i].flowNodes.get(id)?.dUpper?.U ?? 0));
      }
      record.set(id, r.dUpper ? { ...r, source, upperSource } : { ...r, source });
    }
    for (const conn of boiling.size > 0 ? state.convectionConnections : []) {
      const gave = boiling.get(conn.id), into = record.get(conn.flowNodeId);
      if (gave && into) (into.boiling ??= {})[conn.id] = gave;
    }
    this.candidateFlowRates = record;

    // Sanity check final state before returning
    const finalCheck = checkPreConstraintSanity(newState);
    if (!finalCheck.safe) {
      // Final state is catastrophically bad
      console.warn(`[RK45] Final state sanity failed: ${finalCheck.reason}`);
      lastStageFailureReason = `the step's final state failed sanity: ${finalCheck.reason}`;
      console.warn(`  dt=${(dt*1000).toFixed(4)}ms, state.time=${state.time.toFixed(4)}s`);
      // Log the rates that caused this
      for (const [id, r] of solution5Rates.flowNodes) {
        if (Math.abs(r.dMass) > 100) {
          console.warn(`  ${id}: dMass=${r.dMass.toFixed(1)} kg/s`);
        }
      }
      return {
        newState: state,
        error: 1e10,
        k,
        errorRates: solution5Rates,
      };
    }

    // Compute error estimate: err = dt * sum(E[i] * k[i])
    const errorRates = createZeroRates();
    for (let i = 0; i < 7; i++) {
      accumulateRates(errorRates, k[i], E[i]);
    }

    // Compute error norm
    const error = computeRatesNorm(errorRates, state) * dt;

    return { newState, error, k, errorRates };
  }

  /**
   * The step at which the larger of the two error estimates would just meet
   * its tolerance (with the safety factor). Both are on the relTol scale.
   *
   * Each estimate gets the exponent of its OWN order, because they measure
   * two different integrators:
   *  - `error` is the embedded RK45 difference over the stage rates, whose
   *    local error is O(dt^5).
   *  - `closureError` is the pressure-flow solve, which is not part of the
   *    Runge-Kutta stages at all: it is one linearized backward-Euler solve
   *    per step with the flows held constant across it, a first-order method
   *    whose LOCAL error is O(dt^2).
   * scripts/probe-error-order.ts measures both orders on any plant.
   *
   * Over tolerance, the flow solve's true exponent of 1/2 says how far to
   * shrink. (Sizing it with 1/5 under-corrected: an error ten times over
   * tolerance shrank the step by 0.57 where it needs 0.28, so one kick cost
   * three or four rejected attempts in a row.) Within tolerance the step
   * grows by the damped gain of 1/5 instead. The order-2 slope only holds for
   * a smooth step; at working step sizes the measured slope wanders between 0
   * and 3 as valves and phase edges move, so growing by the full 1/2
   * overshoots and gets rejected. Measured 2026-12-26 against a 5 ms
   * reference (PWR, BWR, Xe-100): 1/2 both ways saves no attempts on calm
   * transients and has up to twice the error; this form halves the rejections
   * where the plant is being kicked, at unchanged error. The two meet at the
   * tolerance, so the step is a continuous function of the error.
   */
  private computeOptimalDt(error: number, closureError: number, dt: number): number {
    const tol = this.config.relTol; // Use relative tolerance

    // A non-finite error means some rate went NaN/Inf (a broken stage state).
    // Treat it like a maximal rejection: shrink hard. Letting NaN through
    // poisons currentDt permanently - Math.max(NaN, minDt) is NaN, every
    // subsequent comparison is false, and the solver spins forever without
    // even tripping the stuck-detector.
    if (!isFinite(error) || !isFinite(closureError) || !isFinite(dt)) {
      return Math.max((isFinite(dt) ? dt : this.config.initialDt) * this.config.minShrinkFactor, this.config.minDt);
    }

    // A zero error gives an infinite factor, which the growth limit bounds.
    const closureExponent = closureError > tol ? 1 / 2 : 1 / 5;
    const factor = this.config.safetyFactor *
      Math.min(Math.pow(tol / error, 1 / 5), Math.pow(tol / closureError, closureExponent));

    // Clamp the factor
    const clampedFactor = Math.max(
      this.config.minShrinkFactor,
      Math.min(this.config.maxGrowthFactor, factor)
    );

    return Math.max(this.config.minDt, Math.min(this.config.maxDt, dt * clampedFactor));
  }

  /**
   * Advance the simulation by the requested time
   *
   * @param wallFrameTimeMs - actual wall-clock time between frames (ms). Used
   *   for the real-time ratio so it reflects achieved speed, not solver
   *   throughput capacity; without it the ratio divides by compute time only.
   */
  advance(state: SimulationState, requestedDt: number, wallFrameTimeMs?: number): {
    state: SimulationState;
    metrics: SolverMetrics;
  } {
    // The preset's timed scenario acts on the plant between ticks, here so
    // every harness (game loop, headless scripts) sees the same sequence.
    fireDueScenarioEvents(state);
    this.checkOperatorPairing();
    const frameStart = performance.now();

    // Reset operator times for this frame
    for (const name of this.operatorTimes.keys()) {
      this.operatorTimes.set(name, 0);
    }

    let currentState = state;
    let remainingTime = requestedDt;
    let stepsThisFrame = 0;
    let rejectsThisFrame = 0;
    let minDtUsed = this.currentDt;
    // Which ceiling produced minDtUsed - reported as metrics.dtLimitedBy.
    // The readout used to say 'RK45-error' unconditionally, so every other
    // limiter (an operator's getMaxStableDt, the material-Courant ceiling, a
    // dome crossing, the request-end cut) masqueraded as the error
    // controller, and the "top error contributors" lines in the debug panel
    // were attributed to a controller that was not binding at all.
    let minDtCeiling = 'error-controller';
    let flowSolveError: SolverMetrics['flowSolveError'];
    const MAX_REJECTS_AT_MIN_DT = 50;
    // PROGRESS GUARD (sibling of MAX_REJECTS_AT_MIN_DT, for accepted steps).
    //
    // Every accepted step is at least minDt long - that is the contract the
    // ceilings keep and the check below the ceilings enforces - so any window
    // of N accepted steps must retire at least N * minDt of the request. The
    // bound is derived from minDt, not invented: the only free choice here is
    // the window length, which is a reporting granularity (how many wasted
    // steps to tolerate before saying so), not a physics threshold.
    //
    // The one step that may legitimately fall below minDt is the final sliver
    // the request-end cut makes, and it needs no slack here because it ends
    // the loop - a window opened before it never closes. That same exemption
    // is the only route left into this guard now that the ceilings are checked
    // against the floor directly: if remainingTime ever stopped being fully
    // consumed by its own subtraction, the loop would accept slivers forever
    // and nothing else would notice. That is what a backstop is for.
    const PROGRESS_WINDOW = 1000;
    let windowStartRemaining = remainingTime;
    let stepsInWindow = 0;
    let lastErrorRates: StateRates = createZeroRates();
    let lastAcceptedState: SimulationState = state;

    // DETERMINISTIC MODE TAKES NO WALL-CLOCK BREAK.
    //
    // It used to yield at 500 ms like the interactive path, and that quietly
    // made the mode a lie: a tick that could not be finished inside the budget
    // returned having advanced LESS than the dt it was asked for, so the
    // trajectory depended on how fast the machine was. Two runs of the same
    // headless preset on the same commit landed at t=29.92 s and t=30.00 s
    // with different states, and any optimization looked like a physics change
    // because it let more substeps fit in the budget. Reproducibility is the
    // entire point of the mode - replay, regression baselines and A/B
    // measurement all rest on it - so here the loop runs until the requested
    // time is covered, however long that takes.
    //
    // TWO THINGS STOP THIS SPINNING FOREVER, because there are two ways to
    // fail to finish and the first guard only sees one of them.
    //
    //  - A state that genuinely will not integrate drives dt DOWN to minDt,
    //    and the consecutive-rejection guard below throws after
    //    MAX_REJECTS_AT_MIN_DT. That covers every livelock made of rejections.
    //  - A livelock can also run entirely on ACCEPTED steps, with dt never
    //    moving at all. Every ceiling applied below can cut a step without
    //    touching this.currentDt, and the accept path restores currentDt past
    //    the cut; if the cut then recurs from an unchanged state, the loop
    //    accepts an endless run of near-zero steps at a pinned dt. The
    //    rejection guard structurally cannot see this - there are no
    //    rejections and dt never reaches minDt - so the progress guard below
    //    watches what actually matters, which is whether remainingTime is
    //    going down. (This is not hypothetical: it is the dome-crossing
    //    roundoff bug, 31000 accepted steps in 100 s of wall clock at a dt
    //    pinned 28000x above minDt with remainingTime unchanged.)
    //
    // What the loop CAN still legitimately do is take a long time on a
    // genuinely stiff tick, which is the honest outcome and is reported.
    const deterministic = this.config.deterministicMode;
    while (remainingTime > 1e-10) {
      // Interactive mode still yields, so the UI keeps its frame rate: there,
      // falling behind real time is the intended behavior.
      const maxSteps = deterministic ? Infinity : this.config.maxStepsPerFrame;

      if (stepsThisFrame >= maxSteps) {
        console.warn(`[RK45] Hit max steps per frame (${this.config.maxStepsPerFrame})`);
        break;
      }
      const now = performance.now();
      if (!deterministic && now - frameStart > this.config.maxWallTimeMs) {
        // Rate limit this warning to once per second
        if (now - this.lastWallTimeLimitLog > 1000) {
          console.warn(`[RK45] Hit wall time limit (${this.config.maxWallTimeMs}ms)`);
          this.lastWallTimeLimitLog = now;
        }
        break;
      }
      if (deterministic && now - frameStart > 10000 &&
          now - this.lastWallTimeLimitLog > 10000) {
        // Not a limit - just proof of life, so a stiff tick is visible rather
        // than looking like a hang.
        console.warn(`[RK45] Deterministic tick still running after ` +
          `${((now - frameStart) / 1000).toFixed(0)}s: ${stepsThisFrame} steps, ` +
          `${(remainingTime * 1e3).toFixed(3)}ms of ${(requestedDt * 1e3).toFixed(1)}ms left, ` +
          `dt=${(this.currentDt * 1e6).toFixed(2)}us`);
        this.lastWallTimeLimitLog = now;
      }

      // Don't overshoot remaining time, and honor any operator's declared
      // stability ceiling (see RateOperator.getMaxStableDt)
      let stepDt = this.currentDt;
      // Which ceiling is currently binding. Carried so the stuck-tick guard
      // below can name the cause without an instrumented re-run.
      let bindingCeiling = 'error-controller';
      for (const op of this.rateOperators) {
        if (op.getMaxStableDt) {
          const opDt = op.getMaxStableDt(currentState);
          if (opDt < stepDt) { stepDt = opDt; bindingCeiling = `operator:${op.name}`; }
        }
      }
      // Material-Courant ceiling: never ATTEMPT a step the throughput guard
      // in checkStateSanity would reject. The RK45 error norm is deliberately
      // blind to balanced throughput (net rates are ~zero for a transit node
      // in steady flow), so without this the controller grows dt straight
      // past a small node's turnover time and discovers the limit by
      // slamming into the guard - a full six-stage attempt wasted per
      // discovery, in a reject/regrow cycle (measured: 1353 cv-1-inner
      // throughput rejections per 60 s of Xe-100, ~half of all rejections).
      // Same idea as an operator's getMaxStableDt: a mode the error
      // controller cannot see must be declared, not discovered.
      if (this.config.materialCourantCeiling ?? !this.flowErrorInControl()) {
        const courantDt = this.materialCourantDt(currentState);
        if (courantDt < stepDt) { stepDt = courantDt; bindingCeiling = 'material-courant'; }
      }
      // The step length before any phase-crossing cut. A crossing is a ONE-OFF
      // event, not a standing limit like the Courant ceiling above it: once
      // the node is across, the reason for the cut is gone. So the next step
      // resumes at full length instead of climbing back geometrically from
      // the cut - the same argument the request-end cut already makes below,
      // and it matters more here because a crossing can be orders of
      // magnitude shorter than the step the controller wanted.
      const preCrossingDt = stepDt;
      // Land ON a saturated-liquid-line crossing rather than spanning it, so
      // no single linearisation prices a node across a 10^7 change in its
      // bulk modulus (see domeCrossingDt).
      let crossingNode = '';
      if (this.config.domeCrossingCeiling ?? true) {
        const crossingDt = this.domeCrossingDt(currentState);
        if (crossingDt < stepDt) {
          stepDt = crossingDt;
          crossingNode = this.lastDomeCrossingNode;
          bindingCeiling = `dome-crossing:${crossingNode}`;
        }
      }
      const event = this.nextEvent(currentState);
      if (event.dt < stepDt) {
        stepDt = event.dt;
        crossingNode = event.id;
        bindingCeiling = `event:${event.id}`;
      }
      // THE STEP FLOOR IS A CONTRACT, AND A CEILING THAT BREAKS IT IS A BUG.
      //
      // Everything above this line is a ceiling computed from the state, and
      // every one of them promises not to go below minDt - the Courant ceiling
      // and the crossing ceiling both end in Math.max(..., minDt), and an
      // operator's getMaxStableDt is held to the same promise. The acceptance
      // test below force-accepts any step at or under minDt REGARDLESS of its
      // error, so a ceiling that breaks the promise does not get a careful
      // short step: it gets an unconditionally accepted one that advances the
      // request by next to nothing, and the loop cannot tell the difference
      // from progress. That is exactly how the dome-crossing roundoff bug
      // livelocked this loop (see domeCrossingDt), and it is cheaper to catch
      // the broken ceiling here than to diagnose the spin it causes.
      //
      // Checked BEFORE the request-end cut, because that cut legitimately
      // produces a final sliver shorter than minDt - it ends the loop rather
      // than recurring.
      if (stepDt < this.config.minDt) {
        throw new Error(
          `[RK45] Step ceiling '${bindingCeiling}' proposed dt=${stepDt.toExponential(3)}s, ` +
          `below the solver's minimum step ${this.config.minDt.toExponential(2)}s. ` +
          `A ceiling must never propose a step shorter than minDt: such a step is ` +
          `force-accepted regardless of error and advances the request by nothing. ` +
          `Tick state: ${stepsThisFrame} steps taken, ${(remainingTime * 1e3).toFixed(6)}ms of ` +
          `${(requestedDt * 1e3).toFixed(3)}ms remaining, controller dt=${(this.currentDt * 1e6).toFixed(2)}us.`
        );
      }
      // Cut to land on the end of the request. preCrossingDt above is the
      // step the controller wanted before EITHER this or the phase-crossing
      // cut, and is what an accepted step restores currentDt to.
      if (remainingTime < stepDt) {
        stepDt = remainingTime;
        // Not a physics limit: the step was shortened only to land on the end
        // of the caller's request. Named distinctly so a frame whose shortest
        // step is just its final sliver does not read as a solver limit.
        bindingCeiling = 'request-end';
      }

      // Take a step
      const { newState, error, errorRates } = this.step(currentState, stepDt);

      // Quick sanity check BEFORE constraints to avoid crashing water properties
      const preCheck = checkPreConstraintSanity(newState);
      if (!preCheck.safe) {
        // Catastrophically bad state - reject immediately and shrink dt aggressively
        console.warn(`[RK45] Pre-constraint sanity failed: ${preCheck.reason}`);
        rejectsThisFrame++;
        this.rejectedSteps++;
        this.countRejection(`pre-sanity:${(preCheck.reason ?? 'unknown').split(':')[0]}`);
        this.currentDt = Math.max(stepDt * 0.1, this.config.minDt);

        // Track consecutive rejects at minimum dt
        if (this.currentDt <= this.config.minDt * 1.01) {
          this.consecutiveRejectsAtMinDt++;
          if (this.consecutiveRejectsAtMinDt >= MAX_REJECTS_AT_MIN_DT) {
            throw new Error(
              `[RK45] Simulation stuck: ${this.consecutiveRejectsAtMinDt} consecutive step rejections at minimum dt. ` +
              `Pre-constraint sanity failed: ${preCheck.reason}. ` +
              `The physics is unstable and cannot be resolved by shrinking the timestep.`
            );
          }
        }
        continue;
      }

      // Apply constraints to get final state.
      // This can throw if the accepted step overshot into a (mass, energy, volume)
      // combination water-properties can't resolve to a valid pressure. Treat that
      // exactly like the pre-constraint sanity failure above: reject the step and
      // shrink dt, rather than letting the exception crash the simulation before
      // BurstCheckOperator (which runs after acceptance, see
      // applyPostAcceptConstraints) ever gets a chance to open a relief path.
      let constrainedState: SimulationState;
      try {
        constrainedState = this.applyAllConstraints(newState, stepDt, true);
      } catch (e) {
        if (e instanceof LiquidsMeet) throw e;
        const message = e instanceof Error ? e.message : String(e);
        console.warn(`[RK45] Constraint operator threw on accepted step, rejecting: ${message}`);
        rejectsThisFrame++;
        this.rejectedSteps++;
        this.countRejection('constraint-throw');
        this.currentDt = Math.max(stepDt * 0.1, this.config.minDt);

        if (this.currentDt <= this.config.minDt * 1.01) {
          this.consecutiveRejectsAtMinDt++;
          if (this.consecutiveRejectsAtMinDt >= MAX_REJECTS_AT_MIN_DT) {
            throw new Error(
              `[RK45] Simulation stuck: ${this.consecutiveRejectsAtMinDt} consecutive step rejections at minimum dt. ` +
              `Constraint operator threw: ${message}. ` +
              `The physics is unstable and cannot be resolved by shrinking the timestep.`
            );
          }
        }
        continue;
      }

      // Check for obviously bad physics (in addition to RK45 error estimate)
      const sanityScore = checkStateSanity(currentState, constrainedState, stepDt, this.implicitMomentumActive(),
        this.config.quietPressureToleranceScale ?? 1,
        this.config.throughputGuard ?? !this.flowErrorInControl(), this.config.netMassGuard !== false,
        this.config.pressureGuard ?? !this.flowErrorInControl());

      // Closure-consistency error of the implicit pressure-flow solve: what
      // the solve predicted for this step's pressures against what the EOS
      // produced, as mispredicted inventory (see closureErrorNorm).
      const closureNorm = Math.max(this.closureErrorNorm(currentState, constrainedState, stepDt),
        this.actuatorError(constrainedState, stepDt));
      // Scaled so that closureTol reads on the same scale as relTol below.
      const closureError = this.flowErrorInControl() ? closureNorm * (this.config.relTol / this.config.closureTol) : 0;

      // Combine RK45 error with sanity check and closure error
      // Sanity score > 1 means something suspicious happened
      const explicitError = Math.max(error, sanityScore * this.config.relTol);
      const effectiveError = Math.max(explicitError, closureError);

      // Accept or reject based on combined error. A non-finite error is never
      // acceptable - not even at minimum dt - because it means some rate went
      // NaN/Inf and the candidate state cannot be trusted.
      const tol = this.config.relTol;

      if (isFinite(effectiveError) && (effectiveError <= tol || stepDt <= this.config.minDt)) {
        // Accept step (possibly forced at minimum dt)
        if (stepDt <= this.config.minDt && effectiveError > tol) {
          // Forced acceptance at minimum dt with high error
          // This means we can't make the timestep small enough to get accurate results

          // Catastrophically high error means physics is completely broken
          // Don't continue with garbage - throw an error instead
          const CATASTROPHIC_ERROR = 1e6;
          if (effectiveError > CATASTROPHIC_ERROR) {
            throw new Error(
              `[RK45] Simulation unstable: error ${effectiveError.toExponential(2)} at minimum dt ` +
              `(${(stepDt * 1000).toFixed(3)}ms). The physics has diverged and cannot be recovered. ` +
              `This typically indicates a configuration problem or numerical instability. ` +
              (error >= 1e10
                ? `Last stage failure: ${lastStageFailureReason || '(none recorded)'}`
                : `Last sanity rejection: ${lastSanityFailureReason || '(none recorded)'}`)
            );
          }

          // Log a warning but continue - the simulation may be unstable
          if (stepsThisFrame % 100 === 0) {
            console.warn(
              `[RK45] Force-accepting step at minimum dt (${(stepDt * 1000).toFixed(3)}ms) ` +
              `with high error (${effectiveError.toFixed(4)} > tol ${tol.toFixed(4)}). ` +
              `Simulation may be inaccurate.`
            );
          }
        }

        flowSolveError = closureError > error
          ? (this.lastActuatorError.share > this.lastClosureError
            ? { nodeId: this.lastActuatorError.id, relative: this.lastActuatorError.relative, of: this.lastActuatorError.id === REACTOR_POWER ? 'power' : 'controller' }
            : { nodeId: this.lastClosureNode, relative: this.lastClosureNodeRel }) : undefined;
        currentState = constrainedState;
        currentState.time += stepDt;
        this.lastAcceptedFlowRates = this.candidateFlowRates;
        // Irreversible-outcome operators (bursting) see only ACCEPTED states
        currentState = this.applyPostAcceptConstraints(currentState, stepDt);
        remainingTime -= stepDt;
        stepsThisFrame++;
        this.totalSteps++;

        if (++stepsInWindow >= PROGRESS_WINDOW) {
          const advanced = windowStartRemaining - remainingTime;
          const owed = PROGRESS_WINDOW * this.config.minDt;
          if (advanced < owed) {
            throw new Error(
              `[RK45] Tick is not making progress: ${PROGRESS_WINDOW} accepted steps advanced the ` +
              `request by only ${advanced.toExponential(3)}s, less than the ${owed.toExponential(3)}s ` +
              `that ${PROGRESS_WINDOW} steps of the minimum step size (${this.config.minDt.toExponential(2)}s) ` +
              `would cover. The step is being cut to near-nothing and re-cut identically rather than ` +
              `advancing. Binding ceiling: '${bindingCeiling}'; last step dt=${stepDt.toExponential(3)}s; ` +
              `controller dt=${(this.currentDt * 1e6).toFixed(2)}us (unchanged dt here means a ceiling, ` +
              `not the error controller, is doing the cutting). ` +
              `${(remainingTime * 1e3).toFixed(6)}ms of ${(requestedDt * 1e3).toFixed(3)}ms still remaining ` +
              `after ${stepsThisFrame} steps.`
            );
          }
          windowStartRemaining = remainingTime;
          stepsInWindow = 0;
        }

        // THROTTLED BY A CEILING, BUT STILL ADVANCING - NO GUARD SEES THIS.
        //
        // The progress guard above throws when PROGRESS_WINDOW steps advance
        // the request by less than the FLOOR would cover, so it catches a
        // plant pinned AT minDt (floating-point accumulation in
        // `remainingTime -= stepDt` puts `advanced` a hair under `owed`, so
        // even exactly-minDt stepping trips it). What nothing catches is a
        // plant pinned somewhere ABOVE the floor: a ceiling holding dt at
        // 1e-5 s advances 1e-2 s per thousand steps, far more than owed, so
        // the guard is satisfied - and nothing is rejected, and the error
        // controller is content because the step is well inside tolerance.
        // The plant just integrates thousands of times slower than its
        // error requires, silently, for as long as the condition holds.
        //
        // That is invisible to every rejection-based diagnostic in the repo,
        // which is why the Xe-100 dome-parking case took a session to find:
        // rejections stayed at ZERO throughout.
        //
        // Two conditions, because either alone cries wolf. A CEILING must be
        // binding rather than the error controller - the controller cutting dt
        // is it doing its job - and dt must be small. The error controller and the request-end sliver
        // are both excluded by name: the first is not a ceiling, the second is
        // the legitimate short step that ends every tick.
        //
        // THE ONE CHOSEN NUMBER is how small, and it reuses PROGRESS_WINDOW
        // rather than inventing a value: more than PROGRESS_WINDOW steps to
        // cover one second of plant time. It only decides when to warn.
        const ceilingIsThrottling =
          bindingCeiling !== 'error-controller' && bindingCeiling !== 'request-end' &&
          stepDt < 1 / PROGRESS_WINDOW;
        if (ceilingIsThrottling) {
          this.consecutiveStepsAtFloor++;
          if (this.consecutiveStepsAtFloor >= PROGRESS_WINDOW && !this.floorPinningWarned) {
            this.floorPinningWarned = true;
            console.warn(
              `[RK45] THROTTLED BY A STEP CEILING: ${this.consecutiveStepsAtFloor} consecutive accepted ` +
              `steps held to ${stepDt.toExponential(2)}s by '${bindingCeiling}', ` +
              `${Math.round(1 / stepDt)} steps for each second of plant time. Nothing is being rejected ` +
              `and the error is inside tolerance, so this will NOT throw and will NOT appear in any rejection count. Something is holding ` +
              `'${bindingCeiling}' down continuously - a node sitting on a constraint it cannot leave, ` +
              `rather than a transient being resolved - and it will stay that way while the condition ` +
              `lasts.`
            );
          }
        } else if (this.consecutiveStepsAtFloor !== 0) {
          this.consecutiveStepsAtFloor = 0;
          this.floorPinningWarned = false;
        }

        if (stepDt <= minDtUsed) {
          minDtUsed = stepDt;
          minDtCeiling = bindingCeiling;
        }

        // Notify listener of accepted substep (for state history recording)
        this.onSubstepComplete?.(currentState, this.totalSteps, stepDt);

        // Track error rates for contributor analysis (use the one that limited dt the most)
        lastErrorRates = errorRates;
        lastAcceptedState = constrainedState;

        // Reset consecutive reject counter on successful step
        this.consecutiveRejectsAtMinDt = 0;

        // Grow timestep for next step. A step that was cut short only to
        // land on the end of the request says nothing against the step the
        // controller wanted: growing from the cut length instead made every
        // advance() that ended on a sliver (a caller's output grid a rounding
        // error off the solver's) restart from that sliver and climb back.
        this.currentDt = this.computeOptimalDt(explicitError, closureError, stepDt);
        // RESTORE THE CONTROLLER'S STEP PAST A CUT ONLY IF THE CUT'S REASON IS
        // ACTUALLY GONE. Both cuts above shorten the step for a reason that
        // says nothing against the step the controller wanted, so growing from
        // the cut length would make the controller climb back geometrically
        // from it - the thing this restore exists to prevent. But the two cuts
        // differ in whether the reason survives the step:
        //
        //  - The request-end cut cannot recur. remainingTime is now zero (or
        //    the sliver the caller's output grid left), the loop is about to
        //    exit, and the next advance() starts with a full request. Restore
        //    unconditionally.
        //  - A crossing cut was ASSUMED not to recur, on the argument that the
        //    node is across afterwards and the reason is gone. That assumption
        //    is the one that failed: a step cut to land ON the line can leave
        //    the node still on the near side, and then the identical cut is
        //    computed again from an identical state while this restore keeps
        //    telling the controller to resume at full length. Nothing shrinks,
        //    nothing adapts, and the tick spins. So ASK instead of assuming:
        //    re-evaluate the ceiling on the state the step actually produced,
        //    and restore only if it no longer binds. When it does still bind,
        //    the crossing is behaving as a standing limit rather than a
        //    one-off, and a standing limit must not be restored past at all -
        //    leaving currentDt at the error controller's value lets it adapt.
        const requestCutOnly = crossingNode === '';
        if (stepDt < preCrossingDt &&
            (requestCutOnly || (this.domeCrossingDt(currentState) >= preCrossingDt &&
              this.nextEvent(currentState).dt >= preCrossingDt))) {
          this.currentDt = Math.max(this.currentDt, preCrossingDt);
        }
        // LAST word on the next step - after the step restoration above, which
        // would otherwise undo it: a rupture on probation has to be retested at
        // a smaller dt, and neither the error controller nor the crossing logic
        // knows about it (the excursion that tripped it passed the error test).
        this.refineForRuptureCandidates(currentState, stepDt);
      } else {
        // Reject step - shrink timestep and retry
        rejectsThisFrame++;
        this.rejectedSteps++;
        const closureBound = sanityScore <= 1 && isFinite(effectiveError) && closureError > error;
        this.onStepRejected?.(currentState, constrainedState, stepDt,
          sanityScore > 1 ? lastSanityFailureReason
            : closureBound && this.lastActuatorError.share > this.lastClosureError ? `${this.lastActuatorError.id}: ${this.lastActuatorError.id === REACTOR_POWER ? '' : 'controller '}error ${this.lastActuatorError.relative.toExponential(2)} vs tol ${(this.config.closureTol * this.lastActuatorError.allowance).toExponential(1)}`
            : closureBound ? `${this.lastClosureNode}: closure error ${this.lastClosureError.toExponential(2)} vs tol ${this.config.closureTol.toExponential(1)} (node rel ${this.lastClosureNodeRel.toExponential(2)})`
            : (isFinite(effectiveError) ? `rk45-error ${effectiveError.toExponential(2)}` : 'nan-error'));

        if (sanityScore > 1) {
          const reason = lastSanityFailureReason;
          const kind = reason.includes('pressure change') ? 'pressure'
            : reason.includes('massFraction') ? 'throughput'
            : reason.includes('relMassChange') ? 'massChange'
            : 'other';
          this.countRejection(`sanity:${reason.split(':')[0]}:${kind}`);
        } else if (!isFinite(effectiveError)) {
          // Broken stage produced NaN/Inf rates - reject loudly; the dt
          // controller shrinks hard (see computeOptimalDt).
          this.countRejection('nan-error');
          if (now - this.lastSanityFailLog > 1000) {
            console.warn(`[RK45] Non-finite error estimate at dt=${(stepDt * 1000).toFixed(3)}ms - rejecting step and shrinking`);
            this.lastSanityFailLog = now;
          }
          if (stepDt <= this.config.minDt * 1.01) {
            this.consecutiveRejectsAtMinDt++;
            if (this.consecutiveRejectsAtMinDt >= MAX_REJECTS_AT_MIN_DT) {
              throw new Error(
                `[RK45] Simulation stuck: ${this.consecutiveRejectsAtMinDt} consecutive non-finite error estimates at minimum dt. ` +
                `Some physics rate is producing NaN/Inf and cannot be resolved by shrinking the timestep.`
              );
            }
          }
        } else {
          this.countRejection(error >= 1e10 ? 'stage-failure' : closureBound ? `closure:${this.lastClosureNode}` : 'rk45-error');
        }

        if (sanityScore > 1) {
          // Sanity check failed - be more aggressive about shrinking.
          // Rate-limit the log: transients can reject hundreds of steps per
          // second and per-rejection logging floods the console.
          this.currentDt = stepDt * 0.25;
          if (now - this.lastSanityFailLog > 1000) {
            console.log(`[RK45] Sanity check failed (score=${sanityScore.toFixed(2)}), shrinking dt to ${(this.currentDt*1000).toFixed(3)}ms - ${lastSanityFailureReason}`);
            this.lastSanityFailLog = now;
          }
        } else {
          this.currentDt = this.computeOptimalDt(explicitError, closureError, stepDt);
        }

        // Don't let dt shrink below minimum
        this.currentDt = Math.max(this.currentDt, this.config.minDt);
      }
    }

    const frameTime = performance.now() - frameStart;

    // Compute top error contributors from the last accepted step
    const topErrorContributors = computeErrorContributors(lastErrorRates, lastAcceptedState, 3);

    // Build metrics
    const metrics: SolverMetrics = {
      currentDt: this.currentDt,
      actualDt: minDtUsed,
      maxStableDt: this.config.maxDt, // RK45 doesn't have stability limit in same way
      dtLimitedBy: minDtCeiling,
      stabilityLimitedBy: minDtCeiling.startsWith('operator:')
        ? minDtCeiling.slice('operator:'.length)
        : 'none',
      minDtUsed,
      subcycleCount: stepsThisFrame,
      totalSteps: this.totalSteps,
      lastStepWallTime: frameTime,
      avgStepWallTime: frameTime / Math.max(1, stepsThisFrame),
      retriesThisFrame: rejectsThisFrame,
      maxPressureChange: 0, // TODO: compute if needed
      maxFlowChange: 0,
      maxMassChange: 0,
      consecutiveSuccesses: stepsThisFrame - rejectsThisFrame,
      topErrorContributors,
      flowSolveError,
      realTimeRatio: (requestedDt - remainingTime) / ((wallFrameTimeMs ?? frameTime) / 1000),
      isFallingBehind: remainingTime > requestedDt * 0.1,
      fallingBehindSince: 0,
      operatorTimes: new Map(this.operatorTimes),
      lastSimTime: currentState.time,
    };

    return { state: currentState, metrics };
  }

  /**
   * Take exactly one integration step (for debugging)
   */
  singleStep(state: SimulationState): {
    state: SimulationState;
    dt: number;
    error: number;
    metrics: SolverMetrics;
  } {
    fireDueScenarioEvents(state);
    const { newState, error, errorRates } = this.step(state, this.currentDt);

    // Quick sanity check BEFORE constraints to avoid crashing water properties
    const preCheck = checkPreConstraintSanity(newState);
    if (!preCheck.safe) {
      console.warn(`[RK45 singleStep] Pre-constraint sanity failed: ${preCheck.reason}`);
      // Return original state with error indicator
      this.rejectedSteps++;
      return {
        state,
        dt: this.currentDt,
        error: 1000, // Indicate failure
        metrics: {
          currentDt: this.currentDt,
          actualDt: 0,
          maxStableDt: this.config.maxDt,
          dtLimitedBy: 'pre-sanity-fail',
          stabilityLimitedBy: 'none',
          minDtUsed: this.currentDt,
          subcycleCount: 0,
          totalSteps: this.totalSteps,
          lastStepWallTime: 0,
          avgStepWallTime: 0,
          retriesThisFrame: 1,
          maxPressureChange: 0,
          maxFlowChange: 0,
          maxMassChange: 0,
          consecutiveSuccesses: 0,
          topErrorContributors: computeErrorContributors(errorRates, state, 3),
          realTimeRatio: 0,
          isFallingBehind: true,
          fallingBehindSince: 0,
          operatorTimes: new Map(),
          lastSimTime: state.time,
        },
      };
    }

    let constrainedState: SimulationState;
    try {
      constrainedState = this.applyAllConstraints(newState, this.currentDt, true);
    } catch (e) {
      if (e instanceof LiquidsMeet) throw e;
      const message = e instanceof Error ? e.message : String(e);
      console.warn(`[RK45 singleStep] Constraint operator threw, rejecting: ${message}`);
      this.rejectedSteps++;
      return {
        state,
        dt: this.currentDt,
        error: 1000, // Indicate failure
        metrics: {
          currentDt: this.currentDt,
          actualDt: 0,
          maxStableDt: this.config.maxDt,
          dtLimitedBy: 'pre-sanity-fail',
          stabilityLimitedBy: 'none',
          minDtUsed: this.currentDt,
          subcycleCount: 0,
          totalSteps: this.totalSteps,
          lastStepWallTime: 0,
          avgStepWallTime: 0,
          retriesThisFrame: 1,
          maxPressureChange: 0,
          maxFlowChange: 0,
          maxMassChange: 0,
          consecutiveSuccesses: 0,
          topErrorContributors: computeErrorContributors(errorRates, state, 3),
          realTimeRatio: 0,
          isFallingBehind: true,
          fallingBehindSince: 0,
          operatorTimes: new Map(),
          lastSimTime: state.time,
        },
      };
    }

    // Check sanity and log warning if needed
    const sanityScore = checkStateSanity(state, constrainedState, this.currentDt, this.implicitMomentumActive(),
      this.config.quietPressureToleranceScale ?? 1,
      this.config.throughputGuard ?? !this.flowErrorInControl(), this.config.netMassGuard !== false,
      this.config.pressureGuard ?? !this.flowErrorInControl());
    if (sanityScore > 1) {
      console.warn(`[RK45 singleStep] Sanity check warning: score=${sanityScore.toFixed(2)}`);
    }

    const closureNorm = Math.max(this.closureErrorNorm(state, constrainedState, this.currentDt),
      this.actuatorError(constrainedState, this.currentDt));
    constrainedState.time += this.currentDt;
    this.lastAcceptedFlowRates = this.candidateFlowRates;
    // singleStep always accepts - run the irreversible-outcome operators too
    constrainedState = this.applyPostAcceptConstraints(constrainedState, this.currentDt);

    const closureError = this.flowErrorInControl() ? closureNorm * (this.config.relTol / this.config.closureTol) : 0;
    const explicitError = Math.max(error, sanityScore * this.config.relTol);
    const effectiveError = Math.max(explicitError, closureError);

    const metrics: SolverMetrics = {
      currentDt: this.currentDt,
      actualDt: this.currentDt,
      maxStableDt: this.config.maxDt,
      // singleStep applies no ceilings and always accepts, so nothing limited
      // this dt - say so rather than crediting the error controller.
      dtLimitedBy: 'single-step',
      stabilityLimitedBy: 'none',
      minDtUsed: this.currentDt,
      subcycleCount: 1,
      totalSteps: ++this.totalSteps,
      lastStepWallTime: 0,
      avgStepWallTime: 0,
      retriesThisFrame: 0,
      maxPressureChange: 0,
      maxFlowChange: 0,
      maxMassChange: 0,
      consecutiveSuccesses: 1,
      topErrorContributors: computeErrorContributors(errorRates, constrainedState, 3),
      realTimeRatio: 1,
      isFallingBehind: false,
      fallingBehindSince: 0,
      operatorTimes: new Map(this.operatorTimes),
      lastSimTime: constrainedState.time,
    };

    // Adjust dt for next step based on combined error
    const takenDt = this.currentDt; // the dt this step was actually taken with
    this.currentDt = this.computeOptimalDt(explicitError, closureError, this.currentDt);

    // Notify listener of accepted substep (for state history recording)
    this.onSubstepComplete?.(constrainedState, this.totalSteps, takenDt);

    return {
      state: constrainedState,
      dt: this.currentDt,
      error: effectiveError,
      metrics,
    };
  }

  // ==========================================================================
  // Replay support (history seek)
  //
  // The dt log in StateHistory pins down the adaptive controller's choices;
  // everything else in a step is a deterministic function of (state, dt) -
  // EXCEPT lastAcceptedFlowRates, which feeds the next step's implicit
  // pressure solve from solver-instance memory. Snapshots therefore carry a
  // copy of it, and a seek restores it before replaying.
  // ==========================================================================

  /**
   * Fast-forward the step counter to at least `n`. Used after importing a
   * saved history whose step numbers must stay ahead of new live steps -
   * step numbers are the history's ordering key and must never repeat.
   */
  resumeStepCounter(n: number): void {
    this.totalSteps = Math.max(this.totalSteps, n);
  }

  /** Copy of the cross-step flow-rates context, for storing in a snapshot. */
  getFlowRatesContext(): Map<string, NodeRateRecord> | undefined {
    if (!this.lastAcceptedFlowRates) return undefined;
    const copy = new Map<string, NodeRateRecord>();
    for (const [k, v] of this.lastAcceptedFlowRates) copy.set(k, { ...v });
    return copy;
  }

  /** Restore the cross-step flow-rates context from a snapshot. */
  setFlowRatesContext(ctx: Map<string, NodeRateRecord> | undefined): void {
    if (!ctx) {
      this.lastAcceptedFlowRates = undefined;
      return;
    }
    const copy = new Map<string, NodeRateRecord>();
    for (const [k, v] of ctx) copy.set(k, { ...v });
    this.lastAcceptedFlowRates = copy;
  }

  /**
   * Re-integrate exactly one previously-accepted step with its logged dt.
   * Mirrors the accepted branch of advance() - stages, constraints, time
   * advance, flow-rates handoff, post-accept (burst) operators - but skips
   * everything adaptive: no error control, no dt update, no totalSteps, no
   * onSubstepComplete. The step was accepted live, so it is accepted here
   * unconditionally; a sanity failure means the replay diverged from the
   * recorded trajectory, which is a determinism bug we must not paper over.
   */
  replayStep(state: SimulationState, dt: number): SimulationState {
    const { newState } = this.step(state, dt);

    const preCheck = checkPreConstraintSanity(newState);
    if (!preCheck.safe) {
      throw new Error(
        `[RK45 replay] Pre-constraint sanity failed replaying an accepted step ` +
        `(t=${state.time.toFixed(6)}s, dt=${(dt * 1000).toFixed(3)}ms): ${preCheck.reason}. ` +
        `Replay diverged from the recorded trajectory - the physics is not ` +
        `deterministic in (state, dt) and this must be fixed, not tolerated.`
      );
    }

    let constrainedState = this.applyAllConstraints(newState, dt, true);
    constrainedState.time += dt;
    this.lastAcceptedFlowRates = this.candidateFlowRates;
    constrainedState = this.applyPostAcceptConstraints(constrainedState, dt);
    return constrainedState;
  }

  getMetrics(): { totalSteps: number; rejectedSteps: number; currentDt: number } {
    return {
      totalSteps: this.totalSteps,
      rejectedSteps: this.rejectedSteps,
      currentDt: this.currentDt,
    };
  }
}
