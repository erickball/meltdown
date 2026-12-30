/**
 * The pebble-bed preset runs at power by itself: feedwater matched to what it
 * boils, dry steam to the turbine, and helium enough to carry the core's heat.
 *
 *   npx tsx scripts/test-htgr-preset.ts   (also part of `npm test`)
 */
import { test, assert, report, buildSimFromFile } from './lib/sim-harness';
import { getTurbineCondenserState, nodeLiquidLevel } from '../src/simulation';

await test('the HTGR holds full power on dry steam', () => {
  const sim = buildSimFromFile('src/presets/htgr.json');
  while (sim.state.time < 400) {
    sim.state = sim.solver.advance(sim.state, 1).state;
    sim.state.pendingEvents = [];
  }
  const { neutronics, flowNodes, flowConnections } = sim.state;
  const shell = flowNodes.get('hx-1-shell')!;
  const flow = (id: string) => flowConnections.find(c => c.toNodeId === id)!.massFlowRate;
  const core = neutronics.power / 1e6, gen = getTurbineCondenserState().turbinePower / 1e6;
  assert(!neutronics.scrammed && core > 235 && core < 255, `core at ${core.toFixed(0)} MW of 250`);
  assert(gen > 45, `${gen.toFixed(0)} MWe`);
  assert(flowNodes.get('turbine-1')!.fluid.quality! > 0.75, `turbine exhaust quality ${flowNodes.get('turbine-1')!.fluid.quality}`);
  assert(Math.abs(shell.fluid.pressure / 60e5 - 1) < 0.02, `steam at ${shell.fluid.pressure / 1e5} bar`);
  assert(Math.abs(nodeLiquidLevel(shell) - 5.5) < 0.5, `steam generator level ${nodeLiquidLevel(shell)} m`);
  assert(Math.abs(flow('hx-1-shell') / flow('turbine-1') - 1) < 0.15, `feed ${flow('hx-1-shell')}, steam ${flow('turbine-1')} kg/s`);
});

report('HTGR preset');
