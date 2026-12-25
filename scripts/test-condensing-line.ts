/**
 * A cold dead-end line on the steam space of a near-boiling tank: warm wet air
 * drifts in and its steam condenses on the wall. The trickle in is set by the
 * condensation, so it should run steadily.
 *
 * The closure used to bill the heat of what arrives one step late for the
 * water's share of the node. In a line holding air and a little condensate that
 * heat moves the pressure more than the mass bringing it does, and a lagged
 * term that outweighs the prompt one flips sign every step at ANY step size:
 * the line gulped and gave it back on alternate steps, and the error control
 * cut the step from 0.5 s to 0.07 s chasing it (the "hot and dry" level with
 * an idle make-up pipe on the pool, 2026-12-24).
 *
 *   npx tsx scripts/test-condensing-line.ts   (also part of `npm test`)
 */
import { test, assert, report, buildSim } from './lib/sim-harness';
import { saturationPressure } from '../src/simulation/water-properties';
import type { PlantComponent, Connection } from '../src/types';

const HOT = 368, COLD = 300, AIR = 101325;

function rig() {
  const node = (id: string, extra: object): [string, PlantComponent] =>
    [id, { id, label: id, position: { x: 0, y: 0 }, rotation: 0, ...extra } as unknown as PlantComponent];
  const gas = (T: number) => ({ temperature: T, pressure: saturationPressure(T), phase: 'two-phase', quality: 1e-4, flowRate: 0 });
  // The room holds the tank at one atmosphere through a vent too narrow to trade much both ways
  const ncg = (T: number) => ({ N2: 0.79 * (AIR - saturationPressure(T)) / 1e5, O2: 0.21 * (AIR - saturationPressure(T)) / 1e5 });
  return buildSim([
    node('room', {
      type: 'building', elevation: 0, shape: 'cylinder', height: 20, diameter: 30, wallThickness: 0.5,
      steelFraction: 0.05, pressureRating: 4, fillLevel: 0, initialNcg: { N2: 0.79, O2: 0.21 },
      fluid: { temperature: COLD, pressure: AIR, phase: 'vapor', quality: 1, flowRate: 0 },
      ports: [{ id: 'room-p', position: { x: 0, y: 0 }, direction: 'both' }],
    }),
    node('tank', {
      type: 'tank', elevation: 0, width: 6, height: 8, wallThickness: 0.02, fillLevel: 0.6, pressureRating: 10,
      fluid: gas(HOT), initialNcg: ncg(HOT),
      ports: [{ id: 'tank-a', position: { x: 0, y: 0 }, direction: 'both' }, { id: 'tank-b', position: { x: 1, y: 0 }, direction: 'both' }],
    }),
    node('line', {
      type: 'pipe', elevation: 7.5, length: 12, diameter: 0.3, thickness: 0.01, pressureRating: 10,
      fluid: { temperature: COLD, pressure: saturationPressure(COLD), phase: 'vapor', quality: 1, flowRate: 0 },
      initialNcg: ncg(COLD),
      ports: [{ id: 'line-l', position: { x: 0, y: 0 }, direction: 'both' }, { id: 'line-r', position: { x: 12, y: 0 }, direction: 'both' }],
    }),
  ], [
    { fromComponentId: 'tank', fromPortId: 'tank-a', toComponentId: 'room', toPortId: 'room-p',
      fromElevation: 7.8, toElevation: 7.8, flowArea: 0.03, length: 2, resistanceCoeff: 1 },
    { fromComponentId: 'tank', fromPortId: 'tank-b', toComponentId: 'line', toPortId: 'line-l',
      fromElevation: 7.5, toElevation: 0, flowArea: 0.07, length: 1, resistanceCoeff: 1 },
  ] as unknown as Connection[]);
}

test('Steam condensing in a dead-end line draws a steady trickle, not a flip-flop', () => {
  const { state: s0, solver } = rig();
  let state = s0, steps = 0, flips = 0, last = 0;
  const flows: number[] = [];
  solver.onSubstepComplete = (st) => {
    if (st.time < 60) return;
    const c = st.flowConnections.find(f => f.toNodeId === 'line' || f.fromNodeId === 'line')!;
    const w = c.toNodeId === 'line' ? c.massFlowRate : -c.massFlowRate;
    const change = w - last;
    if (flows.length > 1 && change * (last - flows[flows.length - 2]) < 0) flips++;
    flows.push(w); last = w; steps++;
  };
  while (state.time < 160) state = solver.advance(state, 0.5).state;
  const line = state.flowNodes.get('line')!;
  const mean = flows.reduce((a, b) => a + b, 0) / flows.length;
  const swing = Math.sqrt(flows.reduce((a, b) => a + (b - mean) ** 2, 0) / flows.length);
  console.log(`  ${steps} steps over 100 s, ${flips} reversals of trend; flow ${(mean * 1e3).toFixed(2)} +- ${(swing * 1e3).toFixed(2)} g/s; ` +
    `line at ${(line.fluid.temperature - 273.15).toFixed(0)} C, ${line.fluid.phase}, quality ${line.fluid.quality.toFixed(2)}`);
  assert(line.fluid.phase === 'two-phase' && line.fluid.mass > 0, 'steam should have condensed in the line');
  assert(steps < 400, `100 s should take a few hundred steps at most, took ${steps}`);
  assert(swing < Math.max(1e-3, Math.abs(mean)), `the flow should be steady, it swings +-${swing} kg/s about ${mean}`);
});

report('Condensing dead-end line');
