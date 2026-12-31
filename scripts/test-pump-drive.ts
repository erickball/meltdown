/**
 * What turns a pump, and what its two kinds of curve do.
 *
 *   npx tsx scripts/test-pump-drive.ts
 */
import { test, assert, assertBetween, report, buildSimFromFile, buildSimFromPlantJson, run } from './lib/sim-harness';
import { pumpHeadFraction, pumpInertiaTime, PD_RELIEF_SETTING } from '../src/simulation/operators/pump-curve';

/** Water from an open tank pumped into a vessel under gas pressure. */
function lift(bar: number, pump: Record<string, unknown>) {
  const tank = (id: string, x: number, P: number) => [id, {
    id, type: 'tank', label: id, position: { x, y: 0 }, rotation: 0, elevation: 0, width: 4, height: 8,
    wallThickness: 0.05, fillLevel: 0.5, pressureRating: 200, initialNcg: { N2: P }, ports: [
      { id: `${id}-p`, position: { x: 2, y: 3 }, direction: 'both' }],
    fluid: { temperature: 300, pressure: 3500, phase: 'two-phase', quality: 0, flowRate: 0 },
  }];
  return buildSimFromPlantJson({
    components: [tank('low', 0, 1), tank('high', 40, bar), ['p', {
      id: 'p', type: 'pump', label: 'p', position: { x: 20, y: 0 }, rotation: 0, elevation: 0, diameter: 0.3,
      running: true, speed: 1, ratedFlow: 20, ratedHead: 1000, pressureRating: 250, ports: [
        { id: 'p-in', position: { x: -0.3, y: 0 }, direction: 'in' }, { id: 'p-out', position: { x: 0.3, y: 0 }, direction: 'out' }],
      fluid: { temperature: 300, pressure: 1e5, phase: 'liquid', quality: 0, flowRate: 0 }, ...pump,
    }]],
    connections: [
      { fromComponentId: 'low', fromPortId: 'low-p', toComponentId: 'p', toPortId: 'p-in', fromElevation: 1, toElevation: 0.2, flowArea: 0.02, length: 5 },
      { fromComponentId: 'p', fromPortId: 'p-out', toComponentId: 'high', toPortId: 'high-p', fromElevation: 0.2, toElevation: 1, flowArea: 0.02, length: 5 },
    ],
  } as never);
}
const flow = (sim: ReturnType<typeof lift>) =>
  sim.state.flowConnections.find(c => c.id === sim.state.components.pumps.get('p')!.connectedFlowPath)!.massFlowRate;

test('a positive-displacement pump delivers the same flow against any pressure', () => {
  const at = [5, 50, 95].map(bar => { const s = lift(bar, { pumpType: 'positive' }); run(s, 3, 0.1); return flow(s); });
  assertBetween(at[2], 19.5, 21, `kg/s against its rated head, ${at.map(w => w.toFixed(1))}`);
  assertBetween(at[0] / at[2], 1, 1.06, 'flow against nothing over flow against rated head');
  const cent = [5, 95].map(bar => { const s = lift(bar, {}); run(s, 3, 0.1); return flow(s); });
  assert(cent[0] > 1.5 * cent[1], `a centrifugal one falls off: ${cent.map(w => w.toFixed(1))} kg/s`);
});

test('its flow follows its speed, and at rest it lets nothing back', () => {
  const half = lift(50, { pumpType: 'positive', speed: 0.5 });
  run(half, 3, 0.1);
  assertBetween(flow(half), 9, 11, 'kg/s at half speed');
  const stopped = lift(50, { pumpType: 'positive', running: false });
  run(stopped, 3, 0.1);
  assertBetween(flow(stopped), -1, 0, 'kg/s leaking back through its clearances');
});

test('its relief valve holds the pressure of a shut line', () => {
  const pump = { ratedFlow: 20, ratedHead: 1000, effectiveSpeed: 1, pumpType: 'positive' as const };
  assertBetween(pumpHeadFraction(pump, 0), PD_RELIEF_SETTING, 1.5, 'rated heads at no flow');
  assertBetween(pumpHeadFraction(pump, 20), 0.999, 1.001, 'rated heads at rated flow');
});

test('a tripped reactor coolant pump coasts on its flywheel and keeps its flow', () => {
  const sim = buildSimFromFile('src/presets/pwr.json');
  const pump = () => sim.state.components.pumps.get('pump-1')!;
  const w = () => sim.state.flowConnections.find(c => c.id === pump().connectedFlowPath)!.massFlowRate;
  run(sim, 2, 0.1);
  const before = w();
  pump().running = false;
  pump().speed = 0;      // the panel's STOP may do either or both
  run(sim, 2.5, 0.1);
  assert(w() > 0.8 * before, `${w().toFixed(0)} of ${before.toFixed(0)} kg/s half a second after the trip`);
  while (pump().effectiveSpeed > 0.5) { run(sim, sim.state.time + 0.5, 0.25); assert(sim.state.time < 60, 'still fast after a minute'); }
  assertBetween(sim.state.time - 2, 8, 20, 's to half speed');
  assertBetween(w() / before, 0.3, 0.7, 'flow at half speed over flow before');
});

test('a flywheel stretches the coastdown, and a big machine coasts longer than a small one', () => {
  const rcp = { ratedFlow: 4700, ratedHead: 90, efficiency: 0.85 };
  const bare = pumpInertiaTime(rcp, 1200, 0), wheel = pumpInertiaTime(rcp, 1200, 2500);
  assertBetween(bare, 2, 5, 's, without a flywheel');
  assertBetween(wheel, 10, 15, 's, with one');
  assert(pumpInertiaTime({ ...rcp, ratedFlow: 50 }, 1200, 0) < bare, 'a small pump must stop sooner');
});

report('Pump drive');
