/**
 * Two corners of a core that has boiled dry and is full of hot hydrogen.
 *
 * Gas moves with the enthalpy it holds, U(T) + n*R*T. The transport used to
 * bill n*Cp(T)*T, which is more wherever Cp rises with temperature, so hot
 * hydrogen took heat out of a core that nothing had put in.
 *
 * And a trace of steam too thin even for ice at the water model's lowest
 * temperature is a state the pressure solve has to accept: it used to look up
 * where that steam would saturate, and stopped the meltdown demo at 640 s.
 *
 *   npx tsx scripts/test-hot-gas-and-traces.ts   (also part of `npm test`)
 */
import { test, assert, report, buildSimFromFile } from './lib/sim-harness';
import { FlowRateOperator } from '../src/simulation/operators/rate-operators';
import { nodeGasEnthalpy } from '../src/simulation/operators/connection-hydraulics';
import { withInventory } from '../src/simulation/operators/flushed-node';
import { emptyGasComposition, mixtureEnergy, totalMass } from '../src/simulation/gas-properties';
import { modelMinPressure } from '../src/simulation/water-properties';
import type { SimulationState } from '../src/simulation/types';

const PRESET = 'src/presets/meltdown-demo.json', CORE = 'cb-1';

/** Fill the core and the vessel round it with hydrogen at T, 1 bar, and `water` kg of steam. */
function fill(state: SimulationState, T: number, water: number): void {
  for (const id of [CORE, 'rv-1']) {
    const node = state.flowNodes.get(id)!;
    node.fluid.temperature = T;
    const gas = { ...emptyGasComposition(), H2: 1e5 * node.volume / (8.314 * T) };
    // (Steam at 3 MJ/kg and up: far too little of it for its energy to show)
    const filled = withInventory(node, water, mixtureEnergy(gas, T) + water * 4e6, gas);
    state.flowNodes.set(id, filled);
  }
}

await test('hot hydrogen leaves a node with the enthalpy it holds', () => {
  const { state } = buildSimFromFile(PRESET);
  fill(state, 1500, 0);
  for (const c of state.flowConnections) c.massFlowRate = 0;
  const line = state.flowConnections.find(c => c.fromNodeId === CORE)!;
  line.massFlowRate = 0.05;
  const node = state.flowNodes.get(CORE)!;
  const taken = -new FlowRateOperator().computeRates(state).flowNodes.get(CORE)!.dEnergy;
  const held = 0.05 * nodeGasEnthalpy(node) / totalMass(node.fluid.ncg!);
  console.log(`      took ${(taken / 1e3).toFixed(1)} kW of the ${(held / 1e3).toFixed(1)} kW it held`);
  assert(Math.abs(taken / held - 1) < 1e-9, 'the draw is not billed at the gas enthalpy');
});

await test('a trace of steam thinner than the coldest ice does not stop the run', () => {
  const sim = buildSimFromFile(PRESET, { minDt: 1e-6, relTol: 1e-3 });
  const water = 1e-11;
  fill(sim.state, 1500, water);
  const node = sim.state.flowNodes.get(CORE)!;
  const steam = water / 0.018015 * 8.314 * 1500 / node.volume;
  assert(steam < modelMinPressure(), `the steam is at ${steam} Pa, above the floor this is about`);
  sim.state = sim.solver.advance(sim.state, 0.01).state;
  assert(sim.state.flowNodes.get(CORE)!.fluid.pressure > 0, 'no pressure');
});

report("hot gas and traces");
