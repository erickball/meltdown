/**
 * The sodium pool reactor put through what EBR-II was on 3 April 1986: from full
 * power, with the rods held where they are, the pumps stop; and then, started
 * again, its heat has nowhere to go. Both times it shuts itself down.
 *
 *   npx tsx scripts/test-sfr-preset.ts   (also part of `npm test`)
 */
import { test, assert, assertBetween, report, buildSimFromFile, flowRate } from './lib/sim-harness';
import { getTurbineCondenserState } from '../src/simulation';

function plant() {
  const sim = buildSimFromFile('src/presets/sfr.json');
  const celsius = (id: string): number => sim.state.flowNodes.get(id)!.fluid.temperature - 273.15, MW = (): number => sim.state.neutronics.power / 1e6;
  const sodium = (): number => [...sim.state.flowNodes.values()].filter(n => n.fluid.coolant === 'sodium').reduce((sum, n) => sum + n.fluid.mass, 0);
  const start = sodium(), seen = { clad: 0, outlet: 0 };
  const to = (time: number): void => {
    while (sim.state.time < time) {
      sim.state = sim.solver.advance(sim.state, 0.5).state;
      for (const e of sim.state.pendingEvents ?? []) assert(!/burst|rupture|limit/.test(e.type), e.message);
      sim.state.pendingEvents = [];
      seen.clad = Math.max(seen.clad, sim.state.thermalNodes.get('cb-1-clad')!.temperature - 273.15);
      seen.outlet = Math.max(seen.outlet, celsius('cb-1'));
    }
  };
  const stop = (...ids: string[]): void => {
    sim.state.components.controllers!.delete('ctl-rods-1');
    for (const id of ids) sim.state.components.pumps.get(id)!.running = false;
  };
  const rods = (): number => sim.state.neutronics.controlRodPosition;
  const kept = (): void => assert(Math.abs(sodium() / start - 1) < 1e-9, `sodium went from ${start} to ${sodium()} kg`);
  return { sim, celsius, MW, to, stop, rods, seen, kept };
}

test('full power, then every sodium pump stops with the rods where they are', () => {
  const p = plant();
  p.to(40);
  assertBetween(p.MW(), 60, 66, 'MW'); assertBetween(p.celsius('rv-1'), 367, 375, 'C, the tank'); assertBetween(p.celsius('cb-1'), 462, 478, 'C, sodium out');
  assertBetween(p.celsius('pipe-ms-1'), 415, 450, 'C, steam');
  assertBetween(getTurbineCondenserState().turbinePower / 1e6, 15, 25, 'MW from the turbine');
  p.stop('pump-1', 'pump-2', 'pump-aux', 'pump-sec');
  const rods = p.rods();
  p.to(150);
  assert(!p.sim.state.neutronics.scrammed && p.rods() === rods, 'the rods moved');
  assertBetween(p.MW(), 3, 15, 'MW after 110 s');
  assertBetween(flowRate(p.sim.state, 'pump-1', 'cb-1') * 2, 30, 110, 'kg/s with the pumps nearly still');
  assertBetween(p.seen.outlet, 510, 580, 'C, the hottest sodium out of the core');
  assert(p.seen.clad < 650, `cladding got to ${p.seen.clad.toFixed(0)} C`);   // (the metal eats steel from 715 C)
  p.kept();
  console.log(`  ${p.MW().toFixed(1)} MW; sodium out at most ${p.seen.outlet.toFixed(0)} C, cladding ${p.seen.clad.toFixed(0)} C`);
});

test('full power, then no heat is taken from the tank', () => {
  const p = plant();
  p.to(40);
  p.stop('pump-sec');
  const was = p.celsius('cb-1'), tank = p.celsius('rv-1'), rods = p.rods();
  p.to(200);
  assert(p.rods() === rods, 'the rods moved');
  assertBetween(p.celsius('rv-1') - tank, 12, 35, 'K, the tank warmer');
  assertBetween(p.MW(), 20, 50, 'MW after 160 s, and falling');
  assert(p.celsius('cb-1') < was && p.seen.outlet < was + 8, `sodium out of the core went from ${was.toFixed(0)} C to ${p.seen.outlet.toFixed(0)} and then ${p.celsius('cb-1').toFixed(0)}`);
  p.kept();
  console.log(`  ${p.MW().toFixed(1)} MW; tank up ${(p.celsius('rv-1') - tank).toFixed(0)} K, sodium out of the core ${was.toFixed(0)} to ${p.celsius('cb-1').toFixed(0)} C`);
});

report('Sodium fast reactor');
