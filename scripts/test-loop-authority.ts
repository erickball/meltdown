/**
 * Loss-of-control-authority warning (checkAuthority in control-system.ts).
 *
 * A loop pinned at an authority limit with an error that is not shrinking has
 * no control over its variable at all, and no retuning will help - the device
 * is already doing everything it can. The model goes on integrating a
 * self-consistent plant in which that quantity runs away, and the visible
 * failure turns up somewhere else, usually as inventory migrating out of one
 * node into another until something downstream starves. So it warns.
 *
 * Driven here by giving a steam-generator level loop a setpoint its pump
 * cannot reach, which is loss of authority by construction. The control case
 * is the same plant untouched: a healthy plant must stay silent, because a
 * warning that cries wolf is worse than none.
 *
 *   npx tsx scripts/test-loop-authority.ts   (also part of `npm test`)
 */

import * as path from 'path';
import { fileURLToPath } from 'url';
import * as fs from 'fs';
import { test, assert, report, buildSimFromPlantJson, run } from './lib/sim-harness';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLANT = path.join(HERE, 'test-plants', 'two-loop-pwr.json');

/** Run a plant, returning every console.warn it emitted. */
function warningsFrom(mutate: (plant: Record<string, any>) => void, seconds: number): string[] {
  const plant = JSON.parse(fs.readFileSync(PLANT, 'utf8'));
  mutate(plant);
  const captured: string[] = [];
  const realWarn = console.warn;
  console.warn = (...args: unknown[]) => { captured.push(args.join(' ')); };
  try {
    const sim = buildSimFromPlantJson(plant);
    run(sim, seconds, 0.05);
  } finally {
    console.warn = realWarn;
  }
  return captured;
}

/** The SG level loop, by id, out of the plant's component list. */
function levelLoop(plant: Record<string, any>): Record<string, any> {
  const entry = (plant.components as Array<[string, any]>).find(([id]) => id === 'ctl-sgl-1');
  if (!entry) throw new Error("two-loop-pwr.json no longer has 'ctl-sgl-1' - repoint this test");
  return entry[1];
}

test('a loop pinned at its limit with a standing error is reported', () => {
  // A level setpoint far above anything the shell can hold: the feed pump goes
  // to its maximum and stays there with the error undiminished. aggressiveness
  // shortens the loop's lambda, and the window is AUTHORITY_LAMBDAS x lambda,
  // so this is a short run rather than a five-minute one. It still has to
  // STROKE to the stop first - at rateLimit 0.05/s that is ~20 s before the
  // window even starts - so the run has to clear both.
  const warns = warningsFrom(p => {
    const ctl = levelLoop(p);
    ctl.pid.setpoint = 500;
    ctl.pid.aggressiveness = 20;
  }, 60);
  const authority = warns.filter(w => w.includes('LOSS OF AUTHORITY'));
  assert(authority.length > 0,
    `expected a loss-of-authority warning, got ${warns.length} warnings: ` +
    warns.slice(0, 3).join(' | '));
  assert(authority.some(w => w.includes('ctl-sgl-1')),
    `the warning should name the loop, got: ${authority[0]}`);
  assert(authority.some(w => /SIZING problem/.test(w)),
    `the warning should say it is a sizing problem, got: ${authority[0]}`);
  // Once per run of saturation, not once per scan.
  assert(authority.length === 1,
    `a standing condition should be reported once, got ${authority.length}`);
});

test('a healthy plant says nothing about authority', () => {
  const warns = warningsFrom(() => { /* untouched */ }, 50);
  const authority = warns.filter(w => w.includes('LOSS OF AUTHORITY'));
  assert(authority.length === 0,
    `a healthy plant must not warn, got: ${authority.join(' | ')}`);
});

report('Loss of control authority');
