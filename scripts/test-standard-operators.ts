/**
 * The game and the tests run the same physics: one list of operators
 * (operators/standard.ts), every operator there is on it, and nobody keeping a
 * list of their own. The tests' own list had fallen two behind the game's (fuel
 * spreading over a floor, and fuel burning on it) without anything saying so.
 *
 *   npx tsx scripts/test-standard-operators.ts   (also part of `npm test`)
 */
import * as fs from 'fs';
import * as path from 'path';
import { test, assert, report, buildSimFromFile } from './lib/sim-harness';

const LIST = 'src/simulation/operators/standard.ts';
/** Not in the plant: kept for the state it once wrote. */
const RETIRED = ['PumpSpeedConstraintOperator'];
/** Files that register operators themselves, and why that is right. */
const OWN_LIST: Record<string, string> = {
  [LIST]: 'the list',
  'src/simulation/rk45-solver.ts': 'the solver they are added to',
  'src/simulation/test-suite.ts': 'neutronics alone, on a core with no plant',
  'scripts/mcci-test.ts': 'a melt on a frozen flow field, run by hand',
  'scripts/check-dead-end-mixing.ts': 'one more, on top of the standard ones',
  'scripts/check-step-livelock.ts': 'one more, on top of the standard ones',
  'scripts/containment-failure-bench.ts': 'a gas source and a recorder, on top of the standard ones',
  'scripts/test-building-leakage.ts': 'a gas source, on top of the standard ones',
};

function files(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? files(path.posix.join(dir, e.name)) : /\.m?ts$/.test(e.name) ? [path.posix.join(dir, e.name)] : []);
}
const text = (f: string): string => fs.readFileSync(f, 'utf-8');

test('every operator there is runs in the plant', () => {
  const list = text(LIST);
  const classes = files('src/simulation').flatMap(f =>
    [...text(f).matchAll(/class (\w+) implements [^{]*\b(?:Rate|Constraint)Operator\b/g)].map(m => m[1]));
  assert(classes.length > 25, `found only ${classes.length} operators: has the way they are declared changed?`);
  const missing = classes.filter(c => !RETIRED.includes(c) && !list.includes(`new ${c}(`));
  assert(missing.length === 0, `not in ${LIST}: ${missing.join(', ')}`);
});

test('nobody keeps a list of their own', () => {
  const own = [...files('src'), ...files('scripts')].filter(f =>
    f !== 'scripts/test-standard-operators.ts' && /\.add(?:Rate|Constraint)Operator\(/.test(text(f)));
  const extra = own.filter(f => !OWN_LIST[f]);
  assert(extra.length === 0, `${extra.join(', ')}: use addStandardOperators`);
  const gone = Object.keys(OWN_LIST).filter(f => f !== 'src/simulation/rk45-solver.ts' && !own.includes(f));
  assert(gone.length === 0, `${gone.join(', ')} no longer registers any: take it off this test's list`);
});

test('the solver the tests build has them', () => {
  const s = buildSimFromFile('src/presets/pwr.json').solver as unknown as { rateOperators: { name: string }[]; constraintOperators: { name: string }[] };
  const [rate, constraint] = [/addRateOperator\(/g, /addConstraintOperator\(/g].map(r => text(LIST).match(r)!.length);
  assert(s.rateOperators.length === rate && s.constraintOperators.length === constraint,
    `${s.rateOperators.length} + ${s.constraintOperators.length}, and the list has ${rate} + ${constraint}`);
});

report('standard operators');
