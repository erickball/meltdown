/**
 * Two regions in a plant vessel (src/simulation/operators/vessel-layers.ts):
 * the PWR's pressurizer squeezed by an insurge, filled solid and let flash
 * again, drained through its surge line until it is dry, saved and restored.
 *
 * Usage: npx tsx scripts/test-layered-vessel.ts
 */
import { test, assert, assertBetween, report, buildSimFromFile, totalMassAndEnergy, type Sim } from './lib/sim-harness';
import { jetStirring, shareWithUpper, startLayers } from '../src/simulation/operators/vessel-layers';
import { deserializeSimulationState, serializeSimulationState } from '../src/simulation/serialization';
import { emptyGasComposition } from '../src/simulation/gas-properties';
import type { StateRates } from '../src/simulation/rk45-solver';
import type { FlowNode, SimulationState } from '../src/simulation/types';

const PZR = 'pzr-1';
const node = (s: SimulationState): FlowNode => s.flowNodes.get(PZR)!;
const load = (): Sim => buildSimFromFile('src/presets/pwr.json', { minDt: 1e-6, relTol: 1e-3 });
type Inner = {
  totalSteps: number; pressureSolver: { lastPredictedDP: Map<string, number> };
  onSubstepComplete?: (s: SimulationState) => void;
};
function runTo(sim: Sim, t: number, each?: (s: SimulationState) => void): void {
  while (sim.state.time < t - 1e-9) {
    sim.state = sim.solver.advance(sim.state, Math.min(1, t - sim.state.time)).state;
    sim.state.pendingEvents = [];
    each?.(sim.state);
  }
}
/** The turbine valves shut with the reactor held up: the loop heats and swells. */
function loseLoad(sim: Sim): void {
  for (const c of sim.state.components.controllers.values()) {
    if (c.actuator.kind === 'governor-valve' || /sgl|hwl|pzrs/.test(c.id)) { c.mode = 'manual'; c.manualOutput = 0; }
    if (c.actuator.kind === 'control-rods') { c.mode = 'manual'; c.manualOutput = c.actuator.max; }
  }
}
const surgeLine = (s: SimulationState) => s.flowConnections.find(c =>
  [c.fromNodeId, c.toNodeId].includes(PZR) && [c.fromNodeId, c.toNodeId].includes('pipe-cb-1-hx-1'))!;

test('an insurge squeezes the steam and raises the pressure, as the solve says it will', () => {
  const sim = load();
  runTo(sim, 45);
  loseLoad(sim);
  runTo(sim, 55);
  // Not the control room's air, which the wind blows through
  const inPlant = () => totalMassAndEnergy(sim.state).mass - sim.state.flowNodes.get('bui-ctl')!.fluid.mass;
  const mass = inPlant(), P0 = node(sim.state).fluid.pressure;
  const solver = sim.solver as unknown as Inner;
  let was = P0, sum = 0, off = 0;
  solver.onSubstepComplete = s => {
    const dP = node(s).fluid.pressure - was;
    was += dP; sum += Math.abs(dP); off += Math.abs(dP - solver.pressureSolver.lastPredictedDP.get(PZR)!);
  };
  runTo(sim, 75);
  const n = node(sim.state), { lower, upper } = n.layers!.at;
  assert(n.fluid.pressure > P0 + 10e5, `${P0} Pa before, ${n.fluid.pressure} after`);
  assert(upper.state!.temperature > lower.state!.temperature + 15, `steam at ${upper.state!.temperature} K over water at ${lower.state!.temperature}`);
  assertBetween(inPlant() / mass, 1 - 1e-9, 1 + 1e-9, 'water in the plant, over what there was');
  assert(off < 0.03 * sum, `the solve is off by ${(100 * off / sum).toFixed(1)}% of what the pressure moves`);
});

test('filled solid through the surge line, and let flash again', () => {
  const sim = load();
  runTo(sim, 1);
  // The vessel held at a pressure, and a vent in the pressurizer's top
  // (steam above a lower one would stay)
  const rv = sim.state.flowNodes.get('rv-1')!, spray = sim.state.flowConnections.find(c => /spray/.test(c.id) && c.toNodeId === PZR)!;
  rv.isBoundary = true;
  Object.assign(spray, { fromNodeId: PZR, fromElevation: node(sim.state).height, toNodeId: 'atmosphere', toElevation: 0,
    flowArea: 0.006, hydraulicDiameter: 0.087, massFlowRate: 0 });
  rv.fluid.pressure = 165e5;
  let solid = false;
  runTo(sim, 200, s => { solid ||= node(s).layers!.at.upper.V < 1e-3; });
  assert(solid, `not solid: ${node(sim.state).layers!.at.upper.V} m3 of steam left`);
  sim.state.flowConnections.find(c => c.id === spray.id)!.flowArea = 1e-9;
  sim.state.flowNodes.get('rv-1')!.fluid.pressure = 60e5;
  runTo(sim, 230);
  const { lower, upper } = node(sim.state).layers!.at;
  assert(upper.V > 0 && lower.V > 0, `no level after it flashed: ${lower.V} and ${upper.V} m3`);
});

test('drained through the bottom until it is dry', () => {
  const sim = load();
  runTo(sim, 5);
  const line = surgeLine(sim.state);
  if (line.toNodeId === PZR) line.fromNodeId = 'atmosphere'; else line.toNodeId = 'atmosphere';
  // Heaters on dry steam would only make it hot
  const heaters = [...sim.state.components.controllers.values()].find(c => c.actuator.kind === 'heater-power')!;
  heaters.mode = 'manual'; heaters.manualOutput = 0;
  let P = node(sim.state).fluid.pressure;
  runTo(sim, 90, s => {
    const now = node(s).fluid.pressure;
    assert(now < P * 1.01, `pressure rose while draining, from ${P} to ${now} Pa`);
    P = now;
  });
  assert(node(sim.state).fluid.mass < 200, `${node(sim.state).fluid.mass} kg left`);
});

test('a saved vessel goes on as it was', () => {
  const sim = load();
  runTo(sim, 30);
  loseLoad(sim);
  runTo(sim, 60);
  const back = deserializeSimulationState(JSON.parse(JSON.stringify(serializeSimulationState(sim.state))));
  const a = node(sim.state).layers!, b = node(back).layers!;
  assert(b.both && b.upper.U === a.upper.U && b.at.lower.V === a.at.lower.V, 'the regions did not come back');
  runTo(sim, 65);
  const other = load();
  other.state = back;
  runTo(other, 65);
  assertBetween(node(other.state).fluid.pressure / node(sim.state).fluid.pressure, 0.999, 1.001, 'restored over never saved');
});

test('a fire takes its gas from above the level and heats what is there; heaters heat the water', () => {
  const { state } = load(), n = node(state);
  n.fluid.ncg = { ...emptyGasComposition(), H2: 2e3, O2: 1e3 };
  n.fluid.internalEnergy += 3e3 * 20 * 600;
  startLayers(n);
  assert(n.layers!.both, 'one region');
  const share = (dEnergy: number, dNcg?: { H2: number; O2: number }) => {
    const rates = { flowNodes: new Map([[PZR, { dMass: 0, dEnergy, dNcg: dNcg && { ...emptyGasComposition(), ...dNcg } }]]) } as unknown as StateRates;
    shareWithUpper(state, rates);
    return rates.flowNodes.get(PZR)!.dUpper;
  };
  const burnt = share(2.4e5, { H2: -1, O2: -0.5 })!;
  assert(burnt.gas!.H2 < -0.99 && burnt.gas!.O2 < -0.495 && burnt.U > 0.99 * 2.4e5, `${JSON.stringify(burnt)} above the level`);
  assert((share(1e6)?.U ?? 0) < 1, 'heaters under metres of water heat the steam');
});

test('a jet that does not reach the surface does not stir, and one that does stirs more the harder it is', () => {
  // The surge line: 0.25 m; water at 290 C into 340 C, 5 m deep
  const rho = 740, stirs = (Q: number, lighter: number, side = false) => jetStirring(
    { W: rho * Q, rho, d: 0.25, up: side ? 0 : 1, depth: 5 }, rho, () => lighter * Q);
  assert(stirs(0.18, -0.2) === 0, 'a cold insurge breaks the surface');
  let last = 0;
  for (const Q of [0.5, 1, 2, 4]) {
    const s = stirs(Q, -0.2);
    assert(s > last, `${s} m3/s of steam carried under at ${Q} m3/s, ${last} at less`);
    last = s;
  }
  assert(stirs(0.18, 0.2) > stirs(0.18, 0), 'a warm jet stirs no more than one of the same water');
  assert(stirs(0.18, -0.2, true) === 0 && stirs(0.18, 0, true) === 0, 'cold water from the side comes up');
  assert(stirs(0.18, 0.2, true) > 0 && stirs(0.18, 0.2, true) < stirs(0.18, 0.2), 'warm water from the side does not come up, or as hard as if it pointed there');
});

report('Layered Vessel');
