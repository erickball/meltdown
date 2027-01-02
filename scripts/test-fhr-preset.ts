/**
 * The pebble bed cooled by FLiBe: it holds power through its two salts, and
 * after a trip with its pumps stopped the salt neither breaks a pipe nor boils
 * nor freezes in the first minutes.
 *
 *   npx tsx scripts/test-fhr-preset.ts   (also part of `npm test`)
 */
import { test, assert, report, buildSimFromFile, flowRate } from './lib/sim-harness';
import { getTurbineCondenserState } from '../src/simulation';
import { shellDrawTemperature } from '../src/simulation/operators/connection-hydraulics';

test('full power through FLiBe and nitrate, then a trip with the FLiBe pump stopped', () => {
  const sim = buildSimFromFile('src/presets/fhr.json');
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
  const salt = (): number => [...sim.state.flowNodes.values()]
    .filter(n => n.fluid.coolant === 'flibe').reduce((sum, n) => sum + n.fluid.mass, 0);
  const start = salt();
  to(300);
  const MW = sim.state.neutronics.power / 1e6, MWe = getTurbineCondenserState().turbinePower / 1e6;
  assert(MW > 220 && MW < 260, `core at ${MW.toFixed(0)} MW of 236`);
  assert(Math.abs(celsius('cb-1') - 700) < 8 && Math.abs(celsius('rv-1') - 605) < 12, `FLiBe ${celsius('rv-1').toFixed(0)} to ${celsius('cb-1').toFixed(0)} C`);
  assert(Math.abs(celsius('pipe-hot-salt') - 550) < 12, `nitrate leaves at ${celsius('pipe-hot-salt').toFixed(0)} C`);
  // (Cooler, and FLiBe would freeze on the tubes it comes in by)
  const back = shellDrawTemperature(sim.state.flowNodes.get('boiler-1-shell')!, 0.5) - 273.15;
  assert(back > 325 && back < 365, `nitrate comes back at ${back.toFixed(0)} C`);
  assert(celsius('pipe-ms-1') > 510 && celsius('pipe-ms-1') < 545, `steam at ${celsius('pipe-ms-1').toFixed(0)} C`);
  assert(MWe > 90 && MWe < 105, `${MWe.toFixed(0)} MWe`);

  sim.state.neutronics.scrammed = true;
  sim.state.neutronics.controlRodPosition = 0;
  for (const id of ['pump-1', 'cold-salt-pump']) sim.state.components.pumps.get(id)!.running = false;
  // The loop coasts down. (With steps too long for so stiff a liquid the core fell
  // to no pressure at all, and the next step drove 3800 kg/s into it)
  const loop = (): number => flowRate(sim.state, 'rv-1', 'cb-1');
  for (let last = loop(); sim.state.time < 303;) {
    to(sim.state.time + 0.5);
    assert(loop() < last + 5 && loop() > 0.6 * last, `FLiBe went from ${last.toFixed(0)} to ${loop().toFixed(0)} kg/s in half a second`);
    last = loop();
  }
  const steps = to(600);
  assert(sim.state.neutronics.power < 12e6, `${(sim.state.neutronics.power / 1e6).toFixed(0)} MW after the trip`);
  assert(flowRate(sim.state, 'rv-1', 'cb-1') > 5, `${flowRate(sim.state, 'rv-1', 'cb-1').toFixed(1)} kg/s goes round by itself`);
  assert(celsius('cb-1') > 470 && celsius('cb-1') < 800, `core salt at ${celsius('cb-1').toFixed(0)} C`);
  assert(steps < 2500, `${steps} steps for the five minutes`);
  assert(Math.abs(salt() / start - 1) < 1e-9, `FLiBe went from ${start} to ${salt()} kg`);
});

report('FLiBe pebble bed');
