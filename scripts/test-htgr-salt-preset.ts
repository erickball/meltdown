/**
 * The pebble bed with nitrate between its helium and its steam: it holds power
 * by itself, and the turbine runs on from the hot tank when the reactor trips.
 *
 *   npx tsx scripts/test-htgr-salt-preset.ts   (also part of `npm test`)
 */
import { test, assert, report, buildSimFromFile } from './lib/sim-harness';
import { getTurbineCondenserState } from '../src/simulation';

const PRESET = 'src/presets/htgr-salt.json';
const MWe = (): number => getTurbineCondenserState().turbinePower / 1e6;

await test('full power through the salt, then on the hot tank after a trip', () => {
  const sim = buildSimFromFile(PRESET);
  const to = (time: number): number => {
    const before = sim.solver.getMetrics().totalSteps;
    while (sim.state.time < time) {
      sim.state = sim.solver.advance(sim.state, 0.5).state;
      const burst = (sim.state.pendingEvents ?? []).find(e => /burst|rupture/.test(e.type));
      assert(!burst, `${burst?.message}`);
      sim.state.pendingEvents = [];
    }
    return sim.solver.getMetrics().totalSteps - before;
  };
  const celsius = (id: string): number => sim.state.flowNodes.get(id)!.fluid.temperature - 273.15;
  const into = (id: string): number => sim.state.flowConnections
    .filter(c => c.toNodeId === id).reduce((sum, c) => sum + c.massFlowRate, 0);
  const salt = (): number => [...sim.state.flowNodes.values()]
    .filter(n => n.fluid.coolant === 'nitrate').reduce((sum, n) => sum + n.fluid.mass, 0);

  const start = salt();
  to(300);
  const core = sim.state.neutronics.power / 1e6;
  assert(core > 225 && core < 260, `core at ${core.toFixed(0)} MW of 250`);
  assert(Math.abs(celsius('ihx-1-shell') - 550) < 8, `salt leaves the exchangers at ${celsius('ihx-1-shell').toFixed(0)} C`);
  assert(Math.abs(into('cold-salt-pump') / into('hot-salt-pump') - 1) < 0.1,
    `${into('cold-salt-pump').toFixed(0)} kg/s of salt heated, ${into('hot-salt-pump').toFixed(0)} used`);
  assert(celsius('pipe-ms-1') > 515 && celsius('pipe-ms-1') < 545, `steam at ${celsius('pipe-ms-1').toFixed(0)} C`);
  assert(MWe() > 93 && MWe() < 108, `${MWe().toFixed(0)} MWe`);

  sim.state.neutronics.scrammed = true;
  sim.state.neutronics.controlRodPosition = 0;
  const circulator = sim.state.components.pumps.get('pump-1')!;
  circulator.running = false;
  circulator.speed = 0;
  // (The salt's check valve shuts on the way, and its pump is left turning
  // against it: that took steps of milliseconds)
  const steps = to(600);
  assert(sim.state.neutronics.power < 10e6, `${(sim.state.neutronics.power / 1e6).toFixed(0)} MW after the trip`);
  assert(MWe() > 90, `${MWe().toFixed(0)} MWe five minutes after the trip`);
  assert(into('cold-salt-pump') > -1, `${into('cold-salt-pump').toFixed(0)} kg/s back through the cold pump`);
  assert(steps < 1200, `${steps} steps for the five minutes`);
  assert(Math.abs(salt() / start - 1) < 1e-9, `salt went from ${start} to ${salt()} kg`);
});

report('HTGR with salt storage');
