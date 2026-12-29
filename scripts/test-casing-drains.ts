/**
 * A condensate pump whose casing sits at saturation with a trace of steam in
 * it, taking in a little less than it sends on. A watt of heat raises its
 * pressure, which the solve's dome-edge pass used to read as the casing
 * filling up: it made the casing as stiff as solid water, cut its suction by
 * 20 kg/s and was then wrong about the pressure at any step but the shortest.
 * What a node takes in is what its flows bring it.
 *
 *   npx tsx scripts/test-casing-drains.ts   (also part of `npm test`)
 */
import { test, assert, report, buildSimFromFile } from './lib/sim-harness';

await test('draining condensate pump casing does not cut the step', () => {
  const sim = buildSimFromFile('src/game-mode/levels/level1-site.json', { minDt: 1e-6, relTol: 1e-3 });
  let steps = 0, refused = 0;
  sim.solver.onSubstepComplete = s => {
    if (++steps > 2500) throw new Error(`${steps} steps to reach ${s.time.toFixed(2)} s (${refused} refused by the pump)`);
  };
  sim.solver.onStepRejected = (_a, _b, _dt, reason) => { if (reason?.startsWith('cond-pump')) refused++; };
  sim.state = sim.solver.advance(sim.state, 20).state;
  console.log(`      ${steps} steps, ${refused} refused by the pump`);
  assert(refused < 100, `the pump casing refused ${refused} steps`);
});

report("casing drains");
