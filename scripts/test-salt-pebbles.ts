/**
 * A pebble-bed reactor cooled with molten FLiBe: that it is critical, holds its
 * own power down, and keeps its books.
 *
 * Run: npx tsx scripts/test-salt-pebbles.ts
 */
import { test, assert, assertBetween, report, buildSimFromFile, buildSimFromPlantJson, run, assertStateSane, flowRate } from './lib/sim-harness';
import { coolantById } from '../src/simulation/coolant';
import type { FlowNode } from '../src/simulation/types';

const COLD = 823.15, HOT = 903.15, FLIBE = coolantById('flibe');
const salt = { temperature: COLD, pressure: 2e5, phase: 'liquid', quality: 0, flowRate: 0, coolant: 'flibe' };
const port = (id: string, x = 0, y = 0) => ({ id, position: { x, y }, direction: 'both' });

/** 35 MW: 134,000 pebbles of 4 cm in a vessel under argon, a pump, and two pipes. */
function plant(core: Record<string, unknown> = {}, coolant = 'flibe'): any {
  const at = { position: { x: 0, y: 0 }, rotation: 0 }, cold = { ...salt, coolant }, hot = { ...cold, temperature: HOT };
  const join = (a: string, b: string, c: string, d: string, x: number, y: number) => (
    { fromComponentId: a, fromPortId: b, toComponentId: c, toPortId: d, fromElevation: x, toElevation: y, flowArea: 0.07, length: 2 });
  return {
    components: [
      ['rv', { id: 'rv', type: 'reactorVessel', label: 'Vessel', ...at, elevation: 0, innerDiameter: 3.1, wallThickness: 0.06, height: 5,
        pressureRating: 10, fillLevel: 0.93, barrelDiameter: 2.6, barrelThickness: 0.05, barrelBottomGap: 0.5, barrelTopGap: 0.9,
        coreBarrelId: 'cb', ports: [port('rv-cold', -2), port('rv-core')], fluid: { ...cold, phase: 'two-phase' }, initialNcg: { Ar: 2 } }],
      ['cb', { id: 'cb', type: 'coreBarrel', label: 'Pebbles', ...at, elevation: 0.5, innerDiameter: 1.9, thickness: 0.05, height: 3.6,
        bottomGap: 0.5, topGap: 0.9, fuelRodCount: 8, fuelTemperature: 950, matrixStartTemperature: 910, activeFuelHeight: 2.6,
        coreBottomElevation: 0.5, controlRodCount: 4, controlRodPosition: 0.8, initializeCritical: true, initialPower: 35e6, thermalPower: 35e6,
        controlRodWorth: 0.09, ports: [port('cb-in', 0, 2), port('cb-out', 0, -2)], fluid: hot, containedBy: 'rv', fuelForm: 'pebbles',
        pebbleDiameter: 40, pebbleCount: 134000, heavyMetalPerPebble: 1.5, enrichment: 0.1975, reflectorThickness: 0.35, ...core }],
      ['hot', { id: 'hot', type: 'pipe', label: 'Hot leg', position: { x: 4, y: 0 }, rotation: 0, elevation: 4, diameter: 0.3, thickness: 0.01,
        length: 6, ports: [port('hot-a'), port('hot-b')], fluid: hot }],
      ['pump', { id: 'pump', type: 'pump', label: 'Pump', position: { x: 8, y: 0 }, rotation: 0, elevation: 2, diameter: 0.3, running: true,
        speed: 1, ratedFlow: 210, ratedHead: 20, ports: [port('pump-inlet'), port('pump-outlet')], fluid: hot }],
      ['cold', { id: 'cold', type: 'pipe', label: 'Cold leg', position: { x: 4, y: 4 }, rotation: 0, elevation: 2, diameter: 0.3, thickness: 0.01,
        length: 6, ports: [port('cold-a'), port('cold-b')], fluid: cold }],
    ],
    connections: [
      join('rv', 'rv-core', 'cb', 'cb-in', 0.3, 0.1), join('cb', 'cb-out', 'hot', 'hot-a', 3.4, 0), join('hot', 'hot-b', 'pump', 'pump-inlet', 0, 0),
      join('pump', 'pump-outlet', 'cold', 'cold-a', 0.2, 0), join('cold', 'cold-b', 'rv', 'rv-cold', 0, 3),
    ],
  };
}

/** The reactor with its cold leg cooled as by an exchanger whose other side is at COLD. */
function cooled(seconds: number, core = {}): { sim: ReturnType<typeof buildSimFromPlantJson>; removed: number } {
  const sim = buildSimFromPlantJson(plant(core));
  let removed = 0;
  for (let t = 0; t < seconds; t += 0.2) {
    const f = (sim.state.flowNodes.get('cold') as FlowNode).fluid, q = 210 * FLIBE.liquidHeatPerDegree(f.temperature) * (f.temperature - COLD);
    f.internalEnergy -= 0.2 * q;
    removed = q;
    run(sim, 0.2, 0.2);
  }
  return { sim, removed };
}

test('it is critical with its rods part in, and the salt does not poison it', () => {
  const n = buildSimFromPlantJson(plant()).state.neutronics;
  assert(Math.abs(n.reactivity) < 1e-6, `reactivity ${n.reactivity}`);
  assert(n.excessReactivity! > 0.03, `excess ${n.excessReactivity}`);
  assert(n.fuelTempCoeff < 0 && n.coolantTempCoeff < 0, `per K of fuel ${n.fuelTempCoeff}, of salt ${n.coolantTempCoeff}`);
  assertBetween(n.delayedNeutronFraction, 0.006, 0.007, 'delayed neutrons');
});

test('it settles by itself at the power that is taken away', () => {
  const { sim, removed } = cooled(260), st = sim.state;
  assertBetween(st.neutronics.power / 1e6, 15, 45, 'MW');
  assertBetween(removed / st.neutronics.power, 0.85, 1.15, 'taken away over made');
  assert(Math.abs(st.neutronics.reactivity) < 2e-4, `reactivity ${st.neutronics.reactivity}`);
  assert(flowRate(st, 'rv', 'cb') > 100, 'flow');
  assertStateSane(st);
  assert(sim.solver.getMetrics().totalSteps < 4000, `${sim.solver.getMetrics().totalSteps} steps`);
});

test('no cover gas or aerosol comes out of nowhere into the full core', () => {
  // (In the little plant above the speck never got big enough to matter)
  const sim = buildSimFromFile('src/presets/fhr.json');
  run(sim, 6, 0.1);
  const at = (id: string) => sim.state.flowNodes.get(id)!, core = at('cb-1').fluid.ncg!;
  assert(at('cb-1').fluid.phase === 'liquid', `core is ${at('cb-1').fluid.phase}`);
  // (A speck of xenon in the salt used to change places with the argon over the
  // vessel, at a millimole a second, and caesium to plate out more than there was)
  assert(core.Ar < 1e-6, `${core.Ar} mol of argon in the core`);
  let caesium = 0;
  for (const n of sim.state.flowNodes.values()) caesium += (n.fluid.ncg?.Cs ?? 0) + (n.deposited?.Cs ?? 0);
  assert(caesium < 1e-9, `${caesium} mol of caesium out of sound pebbles`);
});

test('only FLiBe goes among pebbles, and not among rods', () => {
  const no = (p: any): string => { try { buildSimFromPlantJson(p); } catch (e) { return (e as Error).message; } return ''; };
  assert(/has to be FLiBe/.test(no(plant({}, 'nitrate'))), no(plant({}, 'nitrate')));
  assert(/among fuel rods it has to be/.test(no(plant({ fuelForm: 'rods' }))), no(plant({ fuelForm: 'rods' })));
});

report('salt-cooled pebble');
