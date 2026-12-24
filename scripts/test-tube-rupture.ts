/**
 * Heat exchanger tubes fail one at a time, weakest first.
 *
 * A bundle is one flow node and one pressure boundary, so its hole used to be
 * a fraction of the whole bundle's bore: the smallest rupture a 4-loop steam
 * generator could have was ~56 tubes at once. Now the hole is the number of
 * tubes that have gone times what one broken tube can pass.
 *
 * Pressures are prescribed at the operator, as in test-flap-opening.ts.
 */
import { buildSimFromFile } from './lib/sim-harness';
import { BurstCheckOperator } from '../src/simulation/operators/burst-operator';
import { tubeStrengthFactor, tubesWeakerThan, fractionWeakerThan } from '../src/simulation/tube-strength';
import type { BurstState } from '../src/simulation/types';

let failures = 0;
const check = (ok: boolean, what: string, detail = ''): void => {
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${what}${ok || !detail ? '' : ` - ${detail}`}`);
  if (!ok) failures++;
};
const quiet = <T>(f: () => T): T => {
  const l = console.log, w = console.warn;
  console.log = () => {}; console.warn = () => {};
  try { return f(); } finally { console.log = l; console.warn = w; }
};

// ------------------------------------------------- the strength distribution
{
  const N = 5626, U = 0.4;
  check(Math.abs(fractionWeakerThan(1) - 0.5) < 1e-6, 'half the tubes are weaker than the median');
  let agree = true;
  for (const k of [1, 2, 3, 10, 2813, N]) {
    const f = tubeStrengthFactor(k, N, U);
    if (tubesWeakerThan(f * (1 + 1e-6), N, U) !== k) agree = false;
    if (tubesWeakerThan(f * (1 - 1e-6), N, U) !== k - 1) agree = false;
  }
  check(agree, 'counting tubes weaker than a load inverts the strength of the k-th');
  check(tubeStrengthFactor(1, N, U) < tubeStrengthFactor(1, 10, U),
    'the weakest of thousands is weaker than the weakest of ten');
}

const rig = quiet(() => buildSimFromFile('src/presets/w4loop.json').state);
const ID = [...rig.burstStates!.values()].find(b => b.isTubeSide)!.boundaryId;
const events: string[] = [];

/** Hold a tube-to-shell differential (Pa) for a time, at a metal temperature. */
function drive(
  schedule: Array<{ dP: number; seconds: number; dt: number; wallK?: number }>,
  setup?: (b: BurstState) => void
): { b: BurstState; perTube: number; history: number[] } {
  let cur = { ...rig, pendingEvents: [], burstStates: new Map([[ID, { ...rig.burstStates!.get(ID)! }]]),
    thermalNodes: new Map([...rig.thermalNodes].map(([k, v]) => [k, { ...v }])) } as typeof rig;
  setup?.(cur.burstStates!.get(ID)!);
  const op = new BurstCheckOperator();
  const history: number[] = [];
  events.length = 0;
  for (const s of schedule) {
    for (let t = 0; t < s.seconds; ) {
      const b = cur.burstStates!.get(ID)!;
      const dt = Math.min(s.dt, b.flapStepHint ?? s.dt);
      const shell = cur.flowNodes.get(b.shellNodeId!)!;
      cur.flowNodes.get(b.nodeId)!.fluid.pressure = shell.fluid.pressure + s.dP;
      const metal = cur.thermalNodes.get(b.wallNodeId!)!;
      metal.temperature = s.wallK ?? 560;
      cur = quiet(() => op.applyConstraints(cur, dt));
      for (const e of cur.pendingEvents ?? []) events.push(e.message);
      cur.pendingEvents = [];
      history.push(cur.burstStates!.get(ID)!.tubesFailed ?? 0);
      t += dt;
    }
  }
  const b = cur.burstStates!.get(ID)!;
  const area = b.currentBreakFraction * cur.flowNodes.get(b.nodeId)!.flowArea;
  return { b, history, perTube: b.tubesFailed ? area / b.tubesFailed : area };
}

const b0 = rig.burstStates!.get(ID)!;
const N = b0.tubeCount!, U = b0.tubeStrengthOffset!;
const f = (k: number) => tubeStrengthFactor(k, N, U);
const atTube = (k: number) => b0.burstPressure * f(k) / f(1);
const bore = Math.PI / 4 * b0.wallInnerDiameter! ** 2;
console.log(`  -- ${ID}: ${N} tubes, bore ${(b0.wallInnerDiameter! * 1e3).toFixed(1)} mm; the weakest bursts at ` +
  `${(atTube(1) / 1e5).toFixed(0)} bar, the next at ${(atTube(2) / 1e5).toFixed(0)}, ` +
  `half are gone by ${(atTube(Math.ceil(N / 2)) / 1e5).toFixed(0)}`);

// ------------------------------------------------------- one tube, and only one
{
  const r = drive([{ dP: (atTube(1) + atTube(2)) / 2, seconds: 5, dt: 0.02 }]);
  check(r.b.isBurst && r.b.tubesFailed === 1, 'a load past the weakest tube takes that tube and no other',
    `${r.b.tubesFailed} failed`);
  check(Math.abs(r.perTube / (2 * bore) - 1) < 1e-9, 'and its hole is a tube broken in two: both ends of one bore',
    `${(r.perTube / bore).toFixed(3)} bores`);
  check(events.some(e => e.includes(`one tube of ${N}`)), 'and the event says it is one tube', events.join(' | '));
}
{
  // What the SGTR casualty does: a flaw plants one tube under today's load
  const r = drive([{ dP: 100e5, seconds: 5, dt: 0.02 }], b => { b.burstPressure = 97e5; });
  check(r.b.tubesFailed === 1, 'a flawed tube fails at operating load without taking its neighbours',
    `${r.b.tubesFailed} failed`);
}

// ---------------------------------------------------- more load, more tubes
{
  const r = drive([
    { dP: (atTube(1) + atTube(2)) / 2, seconds: 0.5, dt: 0.02 },
    { dP: (atTube(5) + atTube(6)) / 2, seconds: 0.5, dt: 0.02 },
  ]);
  check(r.b.tubesFailed === 5, 'raising the load takes exactly the tubes it exceeds', `${r.b.tubesFailed}`);
  const spike = drive([
    { dP: (atTube(1) + atTube(2)) / 2, seconds: 0.5, dt: 0.02 },
    { dP: atTube(500), seconds: 0.02, dt: 0.02 },
    { dP: (atTube(1) + atTube(2)) / 2, seconds: 0.5, dt: 0.02 },
  ]);
  check(spike.b.tubesFailed === 1, 'one step over does not', `${spike.b.tubesFailed}`);
  const all = drive([{ dP: 1.5 * atTube(N), seconds: 0.5, dt: 0.02 }]);
  check(all.b.tubesFailed === N && all.b.currentBreakFraction === 1, 'a load past the strongest takes the bundle',
    `${all.b.tubesFailed}, f=${all.b.currentBreakFraction}`);
}

// ------------------------------------------------------- creep takes them in turn
{
  // Hot enough to creep in minutes, not so hot that its strength is under the load
  const hot = { dP: 100e5, wallK: 950 };
  const r = drive([{ ...hot, seconds: 4000, dt: 0.5 }]);
  const first = r.history.findIndex(n => n > 0), tenth = r.history.findIndex(n => n >= 10);
  const steps = r.history.filter((n, i) => i > 0 && n > r.history[i - 1]).length;
  console.log(`  -- at 950 K and 100 bar: ${r.b.tubesFailed} tubes by the end; first at step ${first}, tenth at ${tenth}`);
  check(first > 0 && tenth > first && steps > 5, 'hot tubes creep through one after another, not together',
    `${steps} separate failures`);
  // Same history with a coarser step must take about as many
  const coarse = drive([{ ...hot, seconds: 4000, dt: 2 }]);
  check(Math.abs(coarse.b.tubesFailed! / r.b.tubesFailed! - 1) < 0.05, 'at the same rate whatever the step',
    `${r.b.tubesFailed} vs ${coarse.b.tubesFailed}`);
  check(events.length < 20, 'without an event for every tube', `${events.length} events`);
  const cool = drive([{ ...hot, seconds: (first + 1) * 0.5 + 0.1, dt: 0.5 }, { dP: 100e5, wallK: 600, seconds: 4000, dt: 0.5 }]);
  check(cool.b.tubesFailed! <= 2, 'and stop when the bundle cools', `${cool.b.tubesFailed}`);
}

// --------------------------------- crushed from outside, also one at a time
{
  const r = drive([{ dP: -1.02 * b0.collapsePressure, seconds: 1, dt: 0.02 }]);
  check(r.b.isCollapse === true && r.b.tubesFailed! < 10 && r.b.currentBreakFraction > 0 &&
    r.b.currentBreakFraction < 10 / N, 'secondary overpressure crushes the weakest tubes, not the bundle',
    `${r.b.tubesFailed} tubes, f=${r.b.currentBreakFraction}`);
}

// ------------------------------------------------ the other walls now tear too
{
  const xe = quiet(() => buildSimFromFile('src/presets/xe100.json').state);
  const without: string[] = [];
  for (const s of [rig, xe]) for (const b of s.burstStates!.values()) {
    if (!b.wallThickness || !b.wallInnerDiameter || !b.wallLength) without.push(b.boundaryId);
  }
  console.log(`  -- still without a wall to tear: ${without.join(', ')}`);
  check(!without.some(id => /shell|tube|annulus|inner/.test(id)),
    'every exchanger shell, tube bundle and coaxial duct has a wall the tear model can use');
}

console.log(failures === 0 ? '\nAll tube-rupture checks passed' : `\n${failures} check(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);
