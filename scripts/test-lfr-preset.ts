/**
 * The lead-cooled fast reactor: it holds power, and when its lead pump stops and
 * nothing trips it, its own feedbacks bring the power down to what lead going round
 * by itself carries away, with no pin split and no lead set.
 *
 *   npx tsx scripts/test-lfr-preset.ts   (also part of `npm test`)
 */
import { test, assert, assertBetween, report, buildSimFromFile, flowRate } from './lib/sim-harness';
import { getTurbineCondenserState } from '../src/simulation';
import { LEAD } from '../src/simulation/plain-liquid';

test('full power, then the lead pump stops with the rods where they are', () => {
  const sim = buildSimFromFile('src/presets/lfr.json');
  const celsius = (id: string): number => sim.state.flowNodes.get(id)!.fluid.temperature - 273.15;
  const lead = () => [...sim.state.flowNodes.values()].filter(n => n.fluid.coolant === 'lead');
  const held = (): number => lead().reduce((sum, n) => sum + n.fluid.mass, 0), MW = (): number => sim.state.neutronics.power / 1e6;
  let coldest = Infinity, clad = 0;
  const to = (time: number): void => {
    while (sim.state.time < time) {
      sim.state = sim.solver.advance(sim.state, 0.5).state;
      for (const e of sim.state.pendingEvents ?? []) assert(!/burst|rupture|limit/.test(e.type), e.message);
      sim.state.pendingEvents = [];
      coldest = Math.min(coldest, ...lead().map(n => n.fluid.temperature));
      for (const t of sim.state.thermalNodes.values()) if (t.rodBundle) clad = Math.max(clad, sim.state.thermalNodes.get(t.rodBundle.cladNodeId)!.temperature);
    }
  };
  const start = held();
  to(70);
  assertBetween(MW(), 285, 325, 'MW');
  assertBetween(celsius('cb-1'), 462, 488, 'C, lead out'); assertBetween(celsius('rv-1'), 380, 408, 'C, lead in');
  assertBetween(celsius('pipe-ms-1'), 440, 480, 'C, steam');
  assertBetween(getTurbineCondenserState().turbinePower / 1e6, 105, 140, 'MW from the turbine');

  sim.state.components.controllers!.delete('ctl-rods-1');
  sim.state.components.pumps.get('pump-1')!.running = false;
  const rods = sim.state.neutronics.controlRodPosition;
  to(200);
  assert(!sim.state.neutronics.scrammed && sim.state.neutronics.controlRodPosition === rods, 'the rods moved');
  assertBetween(MW(), 10, 190, 'MW with the pump stopped');
  assert(flowRate(sim.state, 'rv-1', 'cb-1') > 1000, `${flowRate(sim.state, 'rv-1', 'cb-1').toFixed(0)} kg/s goes round by itself`);
  assert(clad < 1000, `cladding got to ${clad.toFixed(0)} K`);
  assert(coldest > LEAD.freezes, `lead got down to ${coldest.toFixed(0)} K`);
  assert(Math.abs(held() / start - 1) < 1e-9, `lead went from ${start} to ${held()} kg`);
  console.log(`  ${MW().toFixed(0)} MW, ${flowRate(sim.state, 'rv-1', 'cb-1').toFixed(0)} kg/s, out at ${celsius('cb-1').toFixed(0)} C, cladding at most ${(clad - 273).toFixed(0)} C`);
});

report('Lead fast reactor');
