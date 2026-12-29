/**
 * A condensate pump whose casing sits at saturation with a trace of steam in
 * it, taking in a little less than it sends on. A watt of heat raises its
 * pressure, which the solve's dome-edge pass used to read as the casing
 * filling up: it made the casing as stiff as solid water, cut its suction by
 * 20 kg/s and was then wrong about the pressure at any step but the shortest.
 * What a node takes in is what its flows bring it.
 *
 * And two more of the same kind: a mass stiffness worked out from a pressure
 * change that heat had caused, and a node full of water given water's answer
 * to mass but two-phase fluid's to heat. The first 20 s of this plant took
 * 2500 steps and more with the first of the three, 900 with the other two.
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
  assert(steps < 600, `${steps} steps to 20 s`);
  assert(refused < 100, `the pump casing refused ${refused} steps`);
});

report("casing drains");
