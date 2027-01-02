/**
 * Simulation Module Index
 *
 * This is the main entry point for the physics simulation.
 */

// Core types
export * from './types';
export { coolantById, coolantOf } from './coolant';
export { spillState, type SpillState } from './operators/spill-bed';

// Solver (Euler)
export {
  Solver,
  cloneSimulationState,
  getSolverProfile,
  resetSolverProfile,
} from './solver';
export type { PhysicsOperator, SolverConfig, SolverProfile } from './solver';

// RK45 Solver
export {
  RK45Solver,
  createZeroRates,
  addRates,
  accumulateRates,
  scaleRates,
  applyRatesToState,
  checkPreConstraintSanity,
} from './rk45-solver';
export type {
  RateOperator,
  ConstraintOperator,
  StateRates,
  FlowNodeRates,
  FlowConnectionRates,
  ThermalNodeRates,
  NeutronicsRates,
  PumpRates,
  RK45Config,
} from './rk45-solver';

// Rate-based operators for RK45
export {
  ConductionRateOperator,
  ConvectionRateOperator,
  HeatGenerationRateOperator,
  NeutronicsRateOperator,
  FlowRateOperator,
  FlowMomentumRateOperator,
  TurbineCondenserRateOperator,
  FluidStateConstraintOperator,
  FlowDynamicsConstraintOperator,
  PumpSpeedRateOperator,
  PumpSpeedConstraintOperator,  // deprecated, kept for compatibility
  CladdingOxidationRateOperator,  // Zr + 2H₂O → ZrO₂ + 2H₂ (generates H₂)
  FissionProductReleaseOperator,  // Overheated fuel releases noble gas and aerosol to coolant
  meltFraction,                   // Derived melt fraction for display
  nodeHeatCapacity,               // Effective heat capacity incl. latent heat
  ChokedFlowDisplayOperator,  // Sets conn.isChoked for debug display
} from './operators/rate-operators';
export {
} from './operators/rate-operators';
export {
  HydrogenCombustionRateOperator,  // 2H₂ + O₂ → 2H₂O deflagration (continuous rate)
} from './operators/combustion';
export {
  PathDiffusionRateOperator,       // molecular diffusion + conduction along a path
} from './operators/path-diffusion';
export {
  pathExchange,                    // buoyant counter-current exchange along one path
  exchangeLegs,                    // every path's exchange in the state, as legs
} from './operators/exchange-flow';
export type { PathExchange, ExchangeLeg } from './operators/exchange-flow';
export {
  CoriumRelocationRateOperator,    // molten fuel/clad slumps to the lower head
  relocatedFuelFraction,           // relocated fraction for displays/neutronics
} from './operators/corium';
export {
  McciRateOperator,                // molten core-concrete interaction (ex-vessel)
  basematErodedDepth,              // eroded basemat depth for displays/melt-through
  CONCRETE_DENSITY,
  CONCRETE_ABLATION_T,
} from './operators/mcci';
export {
  PebbleSpillRateOperator,         // pebbles drain out of a broken pebble bed onto a heap
  pebbleSpillSummary,              // spilled fraction and heaps, for displays/reports
  pebbleSpillFlows,                // the discharges themselves, for drawing the stream
  pebbleHeapStates,                // each heap and its cone, for drawing it
  PEBBLE_REPOSE_ANGLE,
} from './operators/pebble-spill';
export type { PebbleSpillFlow, PebbleHeapState } from './operators/pebble-spill';

// Semi-implicit pressure solver
export { PressureSolver } from './operators/pressure-solver';
export type { PressureSolverStatus } from './operators/pressure-solver';

// Auto-tuned process controllers (see docs/controllers-steady-state-plan.md)
export { addStandardOperators } from './operators/standard';
export { ControlSystemOperator, nodeLiquidLevel, nodeLiquidLevelFraction, nodePhaseLayers } from './operators/control-system';
export { ENVIRONMENT_NODE_ID } from './factory';

// Steady-state detection
export { SteadyStateDetector, DEFAULT_STEADY_STATE_CONFIG } from './steady-state';
export type { SteadyStateConfig } from './steady-state';

// Lattice-derived reactivity physics
export { deriveNeutronics, latticeKeff } from './lattice';
export type { LatticeParams, DerivedNeutronics } from './lattice';
export type { FuelMakeup, FuelMaterial } from './fuel-makeup';

// Operators
export * from './operators';

// Factory for creating simulation state
export { createSimulationState, createDemoReactor, createSimulationFromPlant, setSimulationRandomSeed } from './factory';
// Note: createDemoReactor is OBSOLETE - throws error if used

// Flow-connection naming (shared by the factory and the renderer's reverse map)
export { baseFlowConnectionId, assignFlowConnectionIds } from './connection-ids';

// Mode-switch resume: write-back of live state into initial conditions,
// edit-detection snapshots, and state transplant on re-entry
export {
  writeSimulationStateToPlant, captureResumeSnapshot, transplantSimulationState,
  steamPartialPressurePa,
} from './resume';
export type { ResumeSnapshot } from './resume';

// Live plant edits: the same write-back/snapshot/transplant sequence applied
// without leaving simulation mode (build while the plant runs)
export {
  beginLivePlantEdit, commitLivePlantEdit, revertLivePlantEdit, applyLivePlantEdit,
} from './live-edit';
export type { LiveEditSnapshot, LiveEditResult } from './live-edit';

// Heat-exchanger tube-bundle naming (shared by the factory, renderer and UI)
export {
  hxBundleCount,
  hxBundleSuffix,
  hxTubeNodeId,
  hxTubeMetalId,
  hxTubeNodeIds,
  isHxTubeNodeId,
  hxBundleIndexFromPortId,
} from './hx-bundles';

// Running-simulation snapshots (save/load a sim in progress)
export {
  serializeSimulationState,
  deserializeSimulationState,
  serializePlantDesign,
  deserializePlantDesign,
} from './serialization';

// Water properties (including debug and profiling functions)
export {
  setWaterPropsDebug,
  getWaterPropsDebugLog,
  calculateState as calculateWaterState,
  saturationPressure,
  saturationTemperature,
  enableCalculationDebug,
  getCalculationDebugLog,
  lookupCompressedLiquidDensity,
  distanceToSaturationLine,
  getWaterPropsProfile,
  resetWaterPropsProfile,
  clearStateCache,
  preloadWaterProperties,
  isWaterPropertiesLoaded,
  setDebugNodeId,
  clearPressureHistory,
  bulkModulus,
  type WaterPropsProfile,
} from './water-properties';

// Gas properties (non-condensible gases)
export {
  // Types
  type GasSpecies,
  type GasComposition,
  type GasPropertyData,
  type FlammabilityStatus,

  // Constants
  ALL_GAS_SPECIES,
  GAS_PROPERTIES,
  R_GAS,
  H2_FLAMMABILITY,
  DRY_AIR_COMPOSITION,

  // Composition creation
  emptyGasComposition,
  createGasComposition,
  cloneGasComposition,
  createAirComposition,

  // Composition calculations
  totalMoles,
  moleFraction,
  allMoleFractions,
  totalMass,
  averageMolecularWeight,
  mixtureCp,
  mixtureCv,

  // Ideal gas law
  ncgPartialPressure,
  speciesPartialPressure,
  ncgDensity,
  molesFromPVT,

  // Composition arithmetic
  addCompositions,
  subtractCompositions,
  scaleComposition,
  isCompositionEmpty,

  // Flammability
  evaluateFlammability,
  hydrogenPercentage,

  // Display
  mixedGasColor,
  compositionSummary,
} from './gas-properties';
export { SurfaceWaterRateOperator, SurfaceWaterConstraintOperator, isFlooded, surfaceUnder, basinSurface } from './operators/surface-water';
export { terrainHeightAt, buildTerrainModel, surfaceAtVolume, volumeAtSurface, cellAt } from './terrain';
