/**
 * What the flows carry is priced at where they take each node, and where they
 * take it depends on the price (pressure-solver.ts, followDraws). That the two
 * are brought together, also where one answers the other by more than itself.
 *
 *   npx tsx scripts/test-draw-prices.ts
 */
import { test, assert, assertBetween, report, buildSimFromFile } from './lib/sim-harness';
import { FixedPoint } from '../src/simulation/operators/fixed-point';
import { createFluidState } from '../src/simulation/operators/heat-transfer';
import * as path from 'path';
import { fileURLToPath } from 'url';

const PRESETS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'presets');

/** Passes until x = g(x) to `tolerance`, or NaN. */
function passes(g: (x: number[]) => number[], x: number[], tolerance = 1e-9): number {
  const f = new FixedPoint(), one = x.map(() => 1);
  for (let k = 0; k < 40; k++) {
    const to = g(x);
    if (to.every((v, i) => Math.abs(v - x[i]) < tolerance)) return k;
    x = f.next(x, to, one);
  }
  return NaN;
}

test('a guess that overshoots further each time still settles', () => {
  assertBetween(passes(x => [3 - 2.5 * x[0]], [0]), 1, 3, 'passes, one number');
  // Three that answer each other, by up to three times
  const A = [[-1.4, 0.9, 0.2], [1.1, -2.1, 0.8], [0.1, 1.3, -2.9]];
  const g = (x: number[]) => A.map((r, i) => r.reduce((s, a, j) => s + a * x[j], i + 1));
  assertBetween(passes(g, [0, 0, 0]), 1, 6, 'passes, three numbers');
  // ...and bend as they go
  const bent = (x: number[]) => g(x).map((v, i) => v + 0.1 * Math.sin(3 * x[i]));
  assertBetween(passes(bent, [0, 0, 0]), 1, 20, 'passes, three that bend');
});

test('one that settles by itself is not put off', () => {
  assertBetween(passes(x => [Math.cos(x[0])], [1]), 1, 8, 'passes');
  assertBetween(passes(x => [x[0], x[1]], [4, 5]), 0, 0, 'passes, at the answer');
});

test('a boiling core with its pumps running takes long steps', () => {
  // The primary side of a PWR after an hour's leak: water and steam all through
  const sim = buildSimFromFile(path.join(PRESETS, 'tmi2.json'), { maxDt: 0.5 }), s = sim.state;
  const steam = (id: string): number => ({ 'cb-1': 0.0150, 'cb-1-z2': 0.0157, 'cb-1-z3': 0.0168, 'cb-1-z4': 0.0219 })[id] ?? 0.0189;
  for (const [id, n] of s.flowNodes) {
    if (!/^(rv-1|cb-1|hx-\d-tube|pipe-(riser|bend|suction|discharge)-\d|pump-\d)/.test(id)) continue;
    n.fluid = createFluidState(560.5, 71.8e5, 'two-phase', id === 'rv-1' ? 0.0145 : steam(id), n.volume);
  }
  for (const c of s.flowConnections) if (Math.abs(c.massFlowRate) > 3000) c.massFlowRate *= 0.45;
  s.neutronics.scrammed = true;
  const run = (secs: number): void => { for (let t = 0; t < secs; t += 0.5) sim.state = sim.solver.advance(sim.state, 0.5).state; };
  run(5);
  const solver = sim.solver as unknown as { totalSteps: number; rejectedSteps: number };
  const steps = solver.totalSteps, refused = solver.rejectedSteps;
  run(5);
  console.log(`      ${solver.totalSteps - steps} steps and ${solver.rejectedSteps - refused} refused in 5 s`);
  // (73, 22 of them refused, when the last pass was taken for the answer)
  const tries = solver.totalSteps - steps + solver.rejectedSteps - refused;
  assert(tries <= 50, `${tries} tries for 5 s`);
});

report('What the flows carry');
