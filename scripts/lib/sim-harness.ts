/**
 * Shared harness for headless simulation test scripts.
 *
 * Builds simulations with the same operator stack as the game loop, runs them
 * deterministically, and provides a mini test framework with the same console
 * output style as src/simulation/test-suite.ts.
 */

import * as fs from 'fs';
import {
  createSimulationFromPlant,
  setSimulationRandomSeed,
  RK45Solver,
  ConductionRateOperator,
  ConvectionRateOperator,
  CladdingOxidationRateOperator,
  GraphiteOxidationRateOperator,
  OtsgRateOperator,
  OtsgLedgerCheckOperator,
  OtsgPartitionConstraintOperator,
  HydrogenCombustionRateOperator,
  CoriumRelocationRateOperator,
  McciRateOperator,
  PebbleSpillRateOperator,
  FissionProductReleaseOperator,
  HeatGenerationRateOperator,
  NeutronicsRateOperator,
  FlowRateOperator,
  PathDiffusionRateOperator,
  FlowMomentumRateOperator,
  TurbineCondenserRateOperator,
  FluidStateConstraintOperator,
  FlowDynamicsConstraintOperator,
  ChokedFlowDisplayOperator,
  PumpSpeedRateOperator,
  SurfaceWaterRateOperator,
  SurfaceWaterConstraintOperator,
  BurstCheckOperator,
  ControlSystemOperator,
  SteadyStateDetector,
} from '../../src/simulation';
import type { PlantState, PlantComponent, Connection } from '../../src/types';
import type { SimulationState, SolverMetrics } from '../../src/simulation/types';
import type { SlowModeJump } from '../../src/simulation/slow-mode';
import { ElectricalOperator } from '../../src/simulation/electrical';
import { noteProgress } from './stall-watchdog';

// ============================================================================
// Test framework
// ============================================================================

interface TestResult {
  name: string;
  passed: boolean;
  seconds: number;
  error?: string;
}

const results: TestResult[] = [];

/**
 * Words on the command line select tests by name, the same way
 * `run-tests.ts <word>` selects suites by file name. A suite that builds and
 * runs a dozen plants takes minutes, so chasing one failing scenario meant
 * re-running all of them; `npx tsx scripts/test-plant-scenarios.ts deflagration`
 * runs just that one. run-tests.ts spawns these scripts with no arguments, so
 * `npm test` is unaffected and always runs everything.
 */
const SELECT = process.argv.slice(2).filter(a => !a.startsWith('-')).map(w => w.toLowerCase());
let skipped = 0;

export function test(name: string, fn: () => void) {
  if (SELECT.length > 0 && !SELECT.some(w => name.toLowerCase().includes(w))) {
    skipped++;
    return;
  }
  // Arms the stall watchdog on the first test, and marks progress on every one.
  // A test that never returns kills the process instead of orphaning it.
  noteProgress(name);
  const t0 = performance.now();
  const seconds = () => (performance.now() - t0) / 1000;
  try {
    fn();
    results.push({ name, passed: true, seconds: seconds() });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    results.push({ name, passed: false, seconds: seconds(), error: message });
  }
}

/**
 * `asserts condition`, so a test that has already asserted a thing is not null
 * can then use it. Without that, every `assert(x !== null, ...)` had to be
 * followed by a `!` on each later use, which is exactly the cast that hides a
 * genuine null. `unknown` rather than `boolean` so the optional fields of a
 * state (`pump.flooded`, `node.isBoundary`) can be asserted directly.
 */
export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export function assertBetween(actual: number, lo: number, hi: number, label: string) {
  if (!(actual >= lo && actual <= hi)) {
    throw new Error(`${label}: expected ${lo.toPrecision(4)}..${hi.toPrecision(4)}, got ${actual.toPrecision(6)}`);
  }
}

/** Print results and exit with the appropriate code. */
export function report(suiteName: string): never {
  console.log(`\nRunning ${suiteName}...\n`);
  const passed = results.filter(r => r.passed).length;
  const failed = results.filter(r => !r.passed);

  for (const r of results) {
    const symbol = r.passed ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m';
    console.log(`${symbol} ${r.name}${r.seconds >= 1 ? ` (${r.seconds.toFixed(0)} s)` : ''}`);
    if (!r.passed) console.log(`    ${r.error}`);
  }

  console.log('\n' + '='.repeat(60));
  // A filter that matches nothing must not read as success - that is how a
  // mistyped selection gets mistaken for a green suite.
  if (results.length === 0) {
    console.log(`\x1b[31m✗ No ${suiteName} test name matched ${SELECT.join(', ')} (${skipped} skipped)\x1b[0m`);
    process.exit(1);
  }
  if (skipped > 0) console.log(`(${skipped} not selected by ${SELECT.join(', ')})`);
  if (failed.length === 0) {
    console.log(`\x1b[32m✓ All ${passed} ${suiteName} tests passed!\x1b[0m`);
    process.exit(0);
  } else {
    console.log(`\x1b[31m✗ ${failed.length} of ${results.length} ${suiteName} tests failed\x1b[0m`);
    process.exit(1);
  }
}

// ============================================================================
// Simulation construction and execution
// ============================================================================

export interface Sim {
  state: SimulationState;
  solver: RK45Solver;
}

/**
 * What both advance paths return: the plain solver's result, plus the jump
 * slow mode reports when it took one. A probe that runs either path writes
 * `slow ? slow.advance(...) : solver.advance(...)`, and the branch without a
 * `jump` property makes TypeScript synthesize `jump: {}` for the union, so
 * every field of the jump then reads as a non-existent property. Annotating
 * the ternary with this keeps it an optional SlowModeJump.
 */
export type AdvanceResult = {
  state: SimulationState;
  metrics: SolverMetrics;
  jump?: SlowModeJump;
};

export function buildSim(
  components: Array<[string, PlantComponent]>,
  connections: Connection[],
  solverConfig: ConstructorParameters<typeof RK45Solver>[0] = {}
): Sim {
  setSimulationRandomSeed(0);
  const plantState: PlantState = {
    components: new Map<string, PlantComponent>(components),
    connections,
    simTime: 0,
    simSpeed: 1,
    isPaused: false,
  };
  return { state: createSimulationFromPlant(plantState), solver: makeSolver(solverConfig) };
}

export function buildSimFromFile(
  path: string,
  solverConfig: ConstructorParameters<typeof RK45Solver>[0] = {}
): Sim {
  return buildSimFromPlantJson(JSON.parse(fs.readFileSync(path, 'utf-8')), solverConfig);
}

/**
 * Build from an already-parsed preset-format plant, so a test can modify one
 * (add the pump it is about to prove something about) before building.
 * buildSimFromFile is this plus the read.
 */
export function buildSimFromPlantJson(
  data: {
    components?: Array<[string, PlantComponent]>;
    connections?: Connection[];
    scenario?: unknown;
    terrain?: unknown;
    electrical?: unknown;
    ambient?: unknown;
  },
  solverConfig: ConstructorParameters<typeof RK45Solver>[0] = {}
): Sim {
  const plantState: PlantState = {
    components: new Map<string, PlantComponent>(data.components ?? []),
    connections: data.connections ?? [],
    scenario: data.scenario,
    terrain: data.terrain,
    electrical: data.electrical,
    ambient: data.ambient,
  } as PlantState;
  setSimulationRandomSeed(0);
  return { state: createSimulationFromPlant(plantState), solver: makeSolver(solverConfig) };
}

type SolverConfig = NonNullable<ConstructorParameters<typeof RK45Solver>[0]>;

function makeSolver(configIn: ConstructorParameters<typeof RK45Solver>[0]): RK45Solver {
  // The solver's constructor parameter is optional, so its type admits
  // undefined. Every override below reads fields off it, so settle that once.
  let config: SolverConfig = configIn ?? {};
  // A/B override for the implicit momentum solve (semi-implicit-flow-solver
  // plan): IMPLICIT_MOMENTUM=1 forces it on, =0 forces it off, unset uses the
  // shipping default. Lets every suite in scripts/ run against both schemes.
  // A/B override for the quiet-node sanity relaxation: QUIET_TOL=1 restores
  // the strict pre-relaxation guard, QUIET_TOL=N scales the quiet tolerance.
  const quietEnv = process.env.QUIET_TOL;
  if (quietEnv !== undefined) {
    config = { ...config, quietPressureToleranceScale: parseFloat(quietEnv) };
  }
  // Step-size override: MAX_DT=<s> caps the solver's timestep. Lets a probe
  // ask whether a result is physics or step size - run the same state at
  // several step sizes and see whether the answer moves.
  const maxDtEnv = process.env.MAX_DT;
  if (maxDtEnv !== undefined) {
    const maxDt = parseFloat(maxDtEnv);
    if (!(maxDt > 0)) throw new Error(`MAX_DT=${maxDtEnv} is not a positive number of seconds`);
    config = { ...config, maxDt };
  }
  // A/B override for in-place constraint application (clone reduction):
  // INPLACE_CONSTRAINTS=0 restores the clone-per-constraint behavior.
  const inplaceEnv = process.env.INPLACE_CONSTRAINTS;
  if (inplaceEnv !== undefined) {
    config = { ...config, inPlaceConstraints: inplaceEnv === '1' };
  }
  const env = process.env.IMPLICIT_MOMENTUM;
  if (env !== undefined && config.pressureSolver !== false) {
    config = {
      ...config,
      pressureSolver: {
        ...(typeof config.pressureSolver === 'object' ? config.pressureSolver : {}),
        implicitMomentum: env === '1',
      },
    };
  }
  // A/B override for the energy-coupled compliance term in the implicit
  // closure: ENERGY_COMPLIANCE=0 reverts to the mass-only closure.
  // A/B override for nearly-implicit advection (implicit-energy branch):
  // IMPLICIT_ADVECTION=1 turns it on. Default is the shipping default (off).
  const advEnv = process.env.IMPLICIT_ADVECTION;
  if (advEnv !== undefined && config.pressureSolver !== false) {
    config = {
      ...config,
      pressureSolver: {
        ...(typeof config.pressureSolver === 'object' ? config.pressureSolver : {}),
        implicitAdvection: advEnv === '1',
      },
    };
  }
  // A/B override for the stage-3 outer re-solve corrector (implicit-energy
  // branch): OUTER_RESOLVE=1 turns it on (only acts with IMPLICIT_ADVECTION=1);
  // OUTER_RESOLVE_DIAG=1 additionally logs the largest per-step corrections.
  const resolveEnv = process.env.OUTER_RESOLVE;
  if (resolveEnv !== undefined && config.pressureSolver !== false) {
    config = {
      ...config,
      pressureSolver: {
        ...(typeof config.pressureSolver === 'object' ? config.pressureSolver : {}),
        outerResolve: resolveEnv === '1',
        outerResolveDiag: process.env.OUTER_RESOLVE_DIAG === '1',
      },
    };
  }
  // A/B override for the EOS-secant compliance candidate in the dome-crossing
  // pass (dome-resolve experiment): EOS_SECANT=1 turns it on. Default off.
  const eosSecantEnv = process.env.EOS_SECANT;
  if (eosSecantEnv !== undefined && config.pressureSolver !== false) {
    config = {
      ...config,
      pressureSolver: {
        ...(typeof config.pressureSolver === 'object' ? config.pressureSolver : {}),
        eosSecantCompliance: eosSecantEnv === '1',
      },
    };
  }
  // A/B override for in-step arrival energy (Newton closure): ARRIVAL_ENERGY=0
  // bills every arrival at the receiver's h, the excess lagged through q.
  const arrivalEnv = process.env.ARRIVAL_ENERGY;
  if (arrivalEnv !== undefined && config.pressureSolver !== false) {
    config = {
      ...config,
      pressureSolver: {
        ...(typeof config.pressureSolver === 'object' ? config.pressureSolver : {}),
        implicitArrivalEnergy: arrivalEnv === '1',
      },
    };
  }
  // A/B override for heat billed with the flow that brings it: FLOW_SLOPES=0.
  const slopesEnv = process.env.FLOW_SLOPES;
  if (slopesEnv !== undefined && config.pressureSolver !== false) {
    config = {
      ...config,
      pressureSolver: {
        ...(typeof config.pressureSolver === 'object' ? config.pressureSolver : {}),
        flowSourceSlopes: slopesEnv === '1',
      },
    };
  }
  // A/B override for outlets priced where the step takes a node: DRAWS_FOLLOW=0.
  const drawsEnv = process.env.DRAWS_FOLLOW;
  if (drawsEnv !== undefined && config.pressureSolver !== false) {
    config = {
      ...config,
      pressureSolver: {
        ...(typeof config.pressureSolver === 'object' ? config.pressureSolver : {}),
        drawsFollowStep: drawsEnv === '1',
      },
    };
  }
  // A/B override for the donor re-pick of reversed flows: DONOR_REPICK=0.
  const repickEnv = process.env.DONOR_REPICK;
  if (repickEnv !== undefined && config.pressureSolver !== false) {
    config = {
      ...config,
      pressureSolver: {
        ...(typeof config.pressureSolver === 'object' ? config.pressureSolver : {}),
        donorRepick: repickEnv === '1',
      },
    };
  }
  const energyEnv = process.env.ENERGY_COMPLIANCE;
  if (energyEnv !== undefined && config.pressureSolver !== false) {
    config = {
      ...config,
      pressureSolver: {
        ...(typeof config.pressureSolver === 'object' ? config.pressureSolver : {}),
        energyCompliance: energyEnv === '1',
      },
    };
  }
  // A/B override for the closure-consistency error term of the implicit
  // pressure-flow solve in step control: CLOSURE_ERROR=0 takes it out
  // (shipping default is on; the fixed-fraction guards then return).
  // CLOSURE_TOL sets its tolerance.
  const closureEnv = process.env.CLOSURE_ERROR;
  if (closureEnv !== undefined) {
    config = { ...config, closureErrorControl: closureEnv === '1' };
  }
  // A/B overrides for the two inventory guards (THROUGHPUT_GUARD=0 /
  // NETMASS_GUARD=0 disable; defaults on).
  if (process.env.CLOSURE_TOL !== undefined) config = { ...config, closureTol: parseFloat(process.env.CLOSURE_TOL) };
  if (process.env.PRESSURE_GUARD !== undefined) config = { ...config, pressureGuard: process.env.PRESSURE_GUARD === '1' };
  if (process.env.COURANT_CEILING !== undefined) config = { ...config, materialCourantCeiling: process.env.COURANT_CEILING === '1' };
  if (process.env.DOME_CEILING !== undefined) config = { ...config, domeCrossingCeiling: process.env.DOME_CEILING === '1' };
  if (process.env.THROUGHPUT_GUARD !== undefined) config = { ...config, throughputGuard: process.env.THROUGHPUT_GUARD === '1' };
  if (process.env.NETMASS_GUARD !== undefined) config = { ...config, netMassGuard: process.env.NETMASS_GUARD === '1' };
  const solver = new RK45Solver(config);
  // OTSG must run FIRST: it writes each moving-boundary node's sectioned
  // evaluation cache (draw enthalpies), which FlowRateOperator consults in
  // the SAME stage. RK45 stages evaluate on fresh clones of the accepted
  // state, so a cache written by a later operator is never seen by an
  // earlier one - registered after FlowRate, the steam draw would never
  // carry superheat at all.
  solver.addRateOperator(new OtsgRateOperator());
  solver.addRateOperator(new FlowRateOperator());
  solver.addRateOperator(new PathDiffusionRateOperator());
  solver.addRateOperator(new FlowMomentumRateOperator());
  solver.addRateOperator(new ConductionRateOperator());
  solver.addRateOperator(new ConvectionRateOperator());
  solver.addRateOperator(new CladdingOxidationRateOperator());
  solver.addRateOperator(new GraphiteOxidationRateOperator());
  solver.addRateOperator(new HydrogenCombustionRateOperator());
  solver.addRateOperator(new CoriumRelocationRateOperator());
  solver.addRateOperator(new McciRateOperator());
  solver.addRateOperator(new PebbleSpillRateOperator());
  solver.addRateOperator(new FissionProductReleaseOperator());
  solver.addRateOperator(new HeatGenerationRateOperator());
  // Both halves of the kinetics DAE - see NeutronicsRateOperator.applyConstraints
  const neutronics = new NeutronicsRateOperator();
  solver.addRateOperator(neutronics);
  solver.addRateOperator(new TurbineCondenserRateOperator());
  solver.addRateOperator(new PumpSpeedRateOperator());
  solver.addRateOperator(new SurfaceWaterRateOperator());
  solver.addConstraintOperator(new FlowDynamicsConstraintOperator());
  solver.addConstraintOperator(new FluidStateConstraintOperator());
  solver.addConstraintOperator(new OtsgPartitionConstraintOperator());
  solver.addConstraintOperator(neutronics);
  solver.addConstraintOperator(new BurstCheckOperator());
  solver.addConstraintOperator(new ChokedFlowDisplayOperator());
  // Sampled process controllers act last, on the accepted state (finalOnly)
  solver.addConstraintOperator(new ElectricalOperator());
  solver.addConstraintOperator(new ControlSystemOperator());
  solver.addConstraintOperator(new SurfaceWaterConstraintOperator());
  solver.addConstraintOperator(new OtsgLedgerCheckOperator());
  return solver;
}

/** Advance the sim to the given time; optional callback per outer tick. */
export function run(
  sim: Sim,
  seconds: number,
  dt = 0.02,
  onTick?: (state: SimulationState) => void
): SimulationState {
  let state = sim.state;
  const ticks = Math.round(seconds / dt);
  for (let i = 0; i < ticks; i++) {
    state = sim.solver.advance(state, dt).state;
    state.pendingEvents = [];
    onTick?.(state);
  }
  sim.state = state;
  return state;
}

// ============================================================================
// State inspection helpers
// ============================================================================

export function flowRate(state: SimulationState, from: string, to: string): number {
  const conn = state.flowConnections.find(c => c.id === `flow-${from}-${to}`);
  if (!conn) throw new Error(`connection flow-${from}-${to} not found`);
  return conn.massFlowRate;
}

export function nodeMass(state: SimulationState, id: string): number {
  const node = state.flowNodes.get(id);
  if (!node) throw new Error(`node ${id} not found`);
  return node.fluid.mass;
}

export function nodePressure(state: SimulationState, id: string): number {
  const node = state.flowNodes.get(id);
  if (!node) throw new Error(`node ${id} not found`);
  return node.fluid.pressure;
}

/**
 * Run the sim until the SteadyStateDetector declares steady, or maxSeconds
 * elapses. Returns whether steady was reached plus the detector for
 * diagnostics. tickDt is the outer advance() granularity.
 */
export function runUntilSteady(
  sim: Sim,
  maxSeconds: number,
  tickDt = 0.5,
  detectorConfig: ConstructorParameters<typeof SteadyStateDetector>[0] = {}
): { steady: boolean; detector: SteadyStateDetector; elapsed: number } {
  const detector = new SteadyStateDetector(detectorConfig);
  detector.update(sim.state);
  const start = sim.state.time;
  while (sim.state.time - start < maxSeconds) {
    run(sim, tickDt, tickDt);
    detector.update(sim.state);
    if (detector.isSteady()) {
      return { steady: true, detector, elapsed: sim.state.time - start };
    }
  }
  return { steady: false, detector, elapsed: sim.state.time - start };
}

export function totalMassAndEnergy(state: SimulationState): { mass: number; energy: number } {
  let mass = 0, energy = 0;
  for (const [, node] of state.flowNodes) {
    if (node.isBoundary) continue;
    mass += node.fluid.mass;
    energy += node.fluid.internalEnergy;
  }
  return { mass, energy };
}

/**
 * Assert every non-boundary node is in a physically sane state and that no
 * component has burst (unless its id is listed in allowedBursts).
 */
export function assertStateSane(state: SimulationState, allowedBursts: string[] = []): void {
  for (const [id, node] of state.flowNodes) {
    if (node.isBoundary) continue;
    const P = node.fluid.pressure;
    const T = node.fluid.temperature;
    const m = node.fluid.mass;
    assert(isFinite(P) && P > 700 && P < 30e6,
      `${id}: pressure ${(P / 1e5).toFixed(3)} bar outside sane range`);
    assert(isFinite(T) && T > 273 && T < 2500, `${id}: temperature ${T.toFixed(1)} K outside sane range`);
    assert(isFinite(m) && m > 0, `${id}: mass ${m} invalid`);
  }
  if (state.burstStates) {
    for (const [nodeId, burst] of state.burstStates) {
      if (burst.isBurst && !allowedBursts.includes(nodeId)) {
        throw new Error(`unexpected burst: ${burst.componentLabel} (${nodeId}) at t=${burst.burstTime?.toFixed(2)}s`);
      }
    }
  }
}
