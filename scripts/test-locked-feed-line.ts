/**
 * Water shut in between stopped feed pumps and closed isolation valves stays
 * there, whatever the step.
 *
 * After the Xe-100's defuelling chute breaks, the feedwater heater and the line
 * after it sit full at 180 bar and 0.4 bar apart, with 175 bar against the
 * pumps' discharge checks. Every step's solve starts with its check valves
 * open; when it decided which lines were sonic before it shut them, the heater
 * drained to -168 bar on paper, 254 kg/s went on into the feed line, and the
 * line went to 734 bar and burst a valve.
 *
 *   npx tsx scripts/test-locked-feed-line.ts   (also part of `npm test`)
 */
import { test, assert, report, buildSimFromFile } from './lib/sim-harness';

await test('an isolated feed line keeps its water and its pressure at any step', () => {
  const sim = buildSimFromFile('src/presets/xe100-chute.json');
  // Shut in, and refilled past 170 bar: which second that is depends on when the valves go
  const shutIn = () => sim.state.time > 43.5 && sim.state.flowNodes.get('pipe-fw-1')!.fluid.pressure > 170e5;
  while (!shutIn() && sim.state.time < 50) sim.state = sim.solver.advance(sim.state, 1).state;
  let steps = 0;
  // It took a particular state and step, so several of each
  for (let second = 0; second < 5; second++) {
    const start = sim.state, before = start.flowNodes.get('pipe-fw-1')!.fluid;
    assert(before.phase === 'liquid' && before.pressure > 170e5, `the line is not shut in: ${before.phase} at ${(before.pressure / 1e5).toFixed(0)} bar`);
    sim.solver.onSubstepComplete = (s, _n, dt) => {
      steps++;
      const line = s.flowNodes.get('pipe-fw-1')!.fluid, moved = line.mass - before.mass;
      assert(Math.abs(line.pressure - before.pressure) < 10e5 && Math.abs(moved) < 1,
        `after a step of ${dt.toFixed(3)} s: ${(line.pressure / 1e5).toFixed(0)} bar, ${moved.toFixed(1)} kg more`);
    };
    for (let dt = 0.05; dt < 0.5; dt += 0.04) {
      let s = structuredClone(start);
      for (let i = 0; i < 2; i++) s = sim.solver.advance(s, dt).state;
    }
    sim.state = sim.solver.advance(start, 1).state;
  }
  assert(steps >= 100, `only ${steps} steps`);
});

report('Locked feed line');
