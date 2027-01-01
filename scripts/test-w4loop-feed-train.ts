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

  // What the lines carry is a matter of the plant, not of the step. The solve
  // used to decide which valves were shut before it knew which lines were
  // sonic: above 0.3 s the turbine's nozzles pulled its first stage down, the
  // HP bleed "reversed", and it flipped between 190 and 330 kg/s.
  const valves = [...sim.state.components.checkValves!.values()].map(v => v.connectedFlowPath);
  const at = (from: string, to: string, s: typeof sim.state) =>
    s.flowConnections.find(c => c.fromNodeId === from && c.toNodeId === to)!.massFlowRate;
  const start = structuredClone(sim.state), seen: { dt: number; bleed: number; inlet: number }[] = [];
  // (The rods are stepping, and their controller may ask for less than a second)
  const refused: string[] = [];
  sim.solver.onStepRejected = (_from, _to, dt, reason) => { if (!/controller error/.test(reason)) refused.push(`${dt} s: ${reason}`); };
  sim.solver.onSubstepComplete = (s, _wall, dt) => {
    if (dt < 0.05) return;
    seen.push({ dt, bleed: at('turbine-1-extraction-1', 'fwh-1-shell', s), inlet: at('sg-1', 'turbine-1-extraction-1', s) });
    for (const c of s.flowConnections) {
      if (valves.includes(c.id)) assert(c.massFlowRate >= 0, `${c.massFlowRate} kg/s back through ${c.id} at dt ${dt}`);
    }
  };
  for (const dt of [0.1, 0.3, 0.5, 1]) {
    let s = structuredClone(start);
    for (let i = 0; i < 4; i++) s = sim.solver.advance(s, dt).state;
  }
  sim.solver.onSubstepComplete = sim.solver.onStepRejected = undefined;
  for (const [what, tolerance] of [['bleed', 0.05], ['inlet', 0.01]] as const) {
    const flows = seen.map(x => x[what]), low = Math.min(...flows), high = Math.max(...flows);
    assert(high / low - 1 < tolerance, `${what} between ${low.toFixed(1)} and ${high.toFixed(1)} kg/s with the step`);
  }
  const longest = Math.max(...seen.map(x => x.dt));
  assert(longest > 0.45, `the longest step was ${longest} s`);
  assert(refused.length === 0, `steps refused at steady power: ${refused.join('; ')}`);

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
