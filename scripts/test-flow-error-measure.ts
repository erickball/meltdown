/**
 * What the step control believes a step's flows misplaced
 * (PressureSolver.measureClosureError). It has to be in kilograms and joules
 * that leave one node and reach another, not in kilograms of each node's own
 * fluid: both cases send a node something very unlike what it holds.
 *
 *   npx tsx scripts/test-flow-error-measure.ts   (also part of `npm test`)
 */
import { test, assert, report, buildSim } from './lib/sim-harness';
import type { PressureSolver } from '../src/simulation/operators/pressure-solver';
import { saturationPressure } from '../src/simulation/water-properties';
import type { Connection, PlantComponent } from '../src/types';

function vessel(id: string, x: number, T: number, level: number, width: number, height: number): [string, PlantComponent] {
  return [id, {
    id, type: 'tank', label: id, position: { x, y: 0 }, rotation: 0, elevation: 0, height, width,
    fillLevel: level, pressureRating: 200,
    fluid: { temperature: T, pressure: saturationPressure(T), phase: 'two-phase', quality: 1e-3, flowRate: 0 },
    ports: [{ id: `${id}-p`, position: { x: 0, y: 0 }, direction: 'both' }],
  } as unknown as PlantComponent];
}

const line = (from: string, to: string, fromElevation: number, toElevation: number, flowArea: number): Connection => ({
  fromComponentId: from, fromPortId: `${from}-p`, toComponentId: to, toPortId: `${to}-p`,
  fromElevation, toElevation, flowArea, length: 3,
} as unknown as Connection);

/**
 * Take a step, then tell the measure the receiving node ended `off` Pa above
 * what the solve predicted. Each end's error is read by making the other's
 * contents too large to be the worst node.
 */
function misplaced(components: Array<[string, PlantComponent]>, connection: Connection, off: number) {
  const dt = 0.05;
  const sim = buildSim(components, [connection], { minDt: 1e-7, relTol: 1e9, closureTol: 1e9, maxDt: dt });
  const state = sim.solver.advance(sim.state, dt).state;
  const solver = (sim.solver as unknown as { pressureSolver: PressureSolver }).pressureSolver;
  const ids = components.map(([id]) => id);
  const read = (id: string) => {
    const from = structuredClone(state), to = structuredClone(state);
    for (const other of ids) {
      const f = from.flowNodes.get(other)!.fluid;
      to.flowNodes.get(other)!.fluid.pressure = f.pressure + solver.lastPredictedDP.get(other)! + (other === ids[1] ? off : 0);
      if (other !== id) { f.mass *= 1e12; f.internalEnergy *= 1e12; }
    }
    const m = solver.measureClosureError(from, to, dt)!, f = from.flowNodes.get(id)!.fluid, d = m.detail!;
    assert(m.maxNode === id, `read ${m.maxNode} for ${id}`);
    return {
      mass: d.massError, energy: d.energyError, rel: m.maxRel,
      share: Math.max(Math.abs(d.massError) / f.mass, Math.abs(d.energyError) / f.internalEnergy),
      ownFluid: d.c * (d.mismatch - d.response) * dt,
    };
  };
  return ids.map(read);
}

const near = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * Math.max(Math.abs(a), Math.abs(b));

const CASES: Array<[string, Array<[string, PlantComponent]>, Connection]> = [
  ['hot water into a small steamy tank',
    [vessel('big', 0, 520, 0.8, 4, 6), vessel('small', 8, 512, 0.02, 0.8, 1.2)], line('big', 'small', 0.5, 0.9, 0.01)],
  ['steam into a cold half-full tank',
    [vessel('hot', 0, 303, 0.3, 3, 5), vessel('cold', 8, 300, 0.5, 3, 5)], line('hot', 'cold', 4.5, 4.5, 0.3)],
];
for (const [name, components, connection] of CASES) {
  test(`${name}: what one end is short of, the other has too much of`, () => {
    const [a, b] = misplaced(components, connection, 100);
    console.log(`      ${name}: ${b.mass.toExponential(2)} kg, ${b.energy.toExponential(2)} J (in its own fluid ${b.ownFluid.toExponential(2)} kg)`);
    assert(Math.abs(b.mass) > 1e-6, `a pressure 100 Pa wrong misplaced ${b.mass} kg: is the line choked?`);
    assert(near(a.mass, -b.mass), `${a.mass} kg at one end, ${b.mass} kg at the other`);
    assert(near(a.energy, -b.energy), `${a.energy} J at one end, ${b.energy} J at the other`);
    for (const e of [a, b]) assert(near(e.rel, e.share), `rated ${e.rel}, holds ${e.share} of it`);
  });
}

report('Flow error measure');
