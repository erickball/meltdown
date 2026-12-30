/**
 * The 4-loop PWR's feedwater train: LP heater, deaerator and HP heater on
 * three turbine bleeds. It holds its levels and heats the feed at power, and
 * when every pump trips the hot water in it stays where it is.
 *
 * The second half is what the feed pumps' discharge checks are for. Without
 * them the 205 °C water in the HP heater's tubes flashed back through the
 * stopped pumps into the deaerator, 5 t/s, and burst it.
 *
 *   npx tsx scripts/test-w4loop-feed-train.ts   (also part of `npm test`)
 */
import { test, assert, report, buildSimFromFile } from './lib/sim-harness';
import { getTurbineCondenserState, nodeLiquidLevel, triggerScram } from '../src/simulation';

await test('three heaters feed the 4-loop PWR at power, and stay full when the pumps trip', () => {
  const sim = buildSimFromFile('src/presets/w4loop.json');
  const run = (until: number) => {
    while (sim.state.time < until) {
      sim.state = sim.solver.advance(sim.state, 1).state;
      sim.state.pendingEvents = [];
    }
  };
  const node = (id: string) => sim.state.flowNodes.get(id)!;
  const level = (id: string) => nodeLiquidLevel(node(id));

  run(480);
  const core = sim.state.neutronics.power / 1e6, gen = getTurbineCondenserState().turbinePower / 1e6;
  assert(!sim.state.neutronics.scrammed && Math.abs(core / 3411 - 1) < 0.02, `core at ${core.toFixed(0)} MW`);
  assert(gen > 980, `${gen.toFixed(0)} MWe`);
  const feed = node('fwh-1-tube').fluid.temperature - 273.15;
  assert(feed > 200 && feed < 215, `feedwater at ${feed.toFixed(0)} °C`);
  for (const [id, want] of [['fwh-1-shell', 2], ['fwh-lp-1-shell', 2], ['deaerator-1', 5.4]] as const) {
    assert(Math.abs(level(id) - want) < 0.6, `${id} level ${level(id).toFixed(2)} m, wanted ${want}`);
  }

  const before = node('deaerator-1').fluid.mass;
  sim.state = triggerScram(sim.state, 'Loss of offsite power');
  for (const pump of sim.state.components.pumps.values()) pump.running = false;
  run(520);
  const gained = (node('deaerator-1').fluid.mass - before) / 1e3;
  assert(Math.abs(gained) < 30, `the deaerator gained ${gained.toFixed(0)} t after the pumps tripped`);
  assert(level('fwh-1-tube') > 10, `HP heater tubes drained to ${level('fwh-1-tube').toFixed(1)} m`);
  assert(![...(sim.state.burstStates?.values() ?? [])].some(b => b.isBurst), 'something burst');
});

report('4-loop PWR feed train');
