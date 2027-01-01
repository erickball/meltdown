/**
 * A plant loaded from a save goes on exactly as the one that was saved: every
 * node to the last bit, five seconds on. Anything the save leaves out, or a
 * solver keeps to itself between steps, shows here.
 *
 *   npx tsx scripts/test-save-continues.ts   (also part of `npm test`)
 */
import { test, assert, report, buildSimFromFile } from './lib/sim-harness';
import { deserializeSimulationState, serializeSimulationState } from '../src/simulation/serialization';
import type { SimulationState } from '../src/simulation/types';

const written = (s: SimulationState): string => JSON.stringify(serializeSimulationState(s));

for (const name of ['pwr', 'bwr', 'xe100', 'w4loop']) {
  test(name, () => {
    const file = `src/presets/${name}.json`, sim = buildSimFromFile(file);
    while (sim.state.time < 10 - 1e-6) sim.state = sim.solver.advance(sim.state, 1).state;
    const save = written(sim.state);
    /** On from `state`, in a solver that has never seen it. */
    const on = (state: SimulationState): SimulationState => {
      const { solver } = buildSimFromFile(file);
      for (let i = 0; i < 5; i++) state = solver.advance(state, 1).state;
      return state;
    };
    const kept = on(structuredClone(sim.state));
    assert(written(sim.state) === save, 'running on from a state changed it');
    const loaded = on(deserializeSimulationState(JSON.parse(save)));
    assert(loaded.time === kept.time && kept.time > 14, `one got to ${loaded.time} s, the other to ${kept.time}`);
    for (const [id, n] of kept.flowNodes) {
      const l = loaded.flowNodes.get(id)!;
      for (const key of ['pressure', 'temperature', 'mass', 'internalEnergy'] as const) {
        assert(n.fluid[key] === l.fluid[key], `${id}: ${key} is ${l.fluid[key]} loaded and ${n.fluid[key]} not`);
      }
    }
    for (const [id, n] of kept.thermalNodes) assert(n.temperature === loaded.thermalNodes.get(id)!.temperature, `${id} is not as hot loaded`);
    kept.flowConnections.forEach((c, i) => assert(c.massFlowRate === loaded.flowConnections[i].massFlowRate, `${c.id} does not flow the same loaded`));
    assert(kept.neutronics.power === loaded.neutronics.power, 'the reactor is not at the same power loaded');
  });
}

report('save and continue');
