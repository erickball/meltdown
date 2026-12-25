/**
 * The step-acceptance livelock: a tick that accepts steps forever without
 * advancing.
 *
 *   npx tsx scripts/check-step-livelock.ts
 *
 * THE BUG THIS PINS. The deterministic tick loop in rk45-solver.ts runs until
 * the requested time is covered, with no wall-clock escape, and its guard
 * against spinning was MAX_REJECTS_AT_MIN_DT - which only fires once dt has
 * been driven down to minDt by repeated REJECTIONS. That guard structurally
 * cannot see a livelock built out of ACCEPTED steps, and there was one.
 *
 * domeCrossingDt cuts the step to land exactly ON a saturated-liquid-line
 * crossing, and the accept path then restores currentDt past the cut on the
 * argument that a crossing is a one-off event. For a node sitting exactly on
 * the line, distanceToSaturationLine correctly returns 0, and the old code
 * turned that into a mass-to-the-edge of `V / v_f - m0` - a subtraction of two
 * nearly equal numbers which, for the 8 m suction-lift intake, did not
 * round-trip to zero but to 5.7e-14 kg. Divided by the flow filling the node
 * that was a 1.2e-14 s step: eleven orders of magnitude below minDt, hence
 * force-accepted regardless of error (the acceptance test accepts anything at
 * or under minDt), advancing the request by nothing, after which the restore
 * put currentDt back to its full 28.5 ms and the identical cut was computed
 * again from an identical state. Measured: 31000 accepted steps in 100 s of
 * wall clock with remainingTime unchanged at three decimal places of a
 * millisecond, and dt pinned 28000x above minDt the whole time.
 *
 * WHAT IS CHECKED HERE.
 *
 *  1. THE RIG THAT SPUN, end to end. scripts/test-plants/suction-lift-8m.json
 *     livelocks on the first few ticks of unfixed code - the shortest route
 *     into the stuck state of any plant in the tree, which is why it is the
 *     fixture rather than the whole plant-scenarios sweep (that sweep takes
 *     seven minutes; this takes under a second). Two seconds of sim is enough;
 *     before the fix no amount of wall clock finished it.
 *  2. A NODE EXACTLY ON THE LINE IS NOT CAPPED, which is what domeCrossingDt's
 *     own documentation always claimed and what the arithmetic now actually
 *     delivers. Checked directly, at the degenerate geometry, so a future
 *     rewrite of that function cannot quietly reintroduce the cancellation.
 *  2b. A LINE THAT RECEDES IS NOT A CROSSING. A node losing mass while it is
 *     heated can ride just off the line with the line moving away as fast as
 *     the node approaches. Predicting the crossing at constant energy put it a
 *     microsecond away on every step, and a 4-loop core pinned its whole plant
 *     at minDt that way. A crossing that is real must still be capped.
 *  3. A CEILING THAT UNDERCUTS minDt FAILS LOUDLY. Any ceiling proposing a
 *     step below the solver's declared floor is a bug in that ceiling, and
 *     the loop now throws naming it rather than spinning. An operator whose
 *     getMaxStableDt lies that way stands in for the broken ceiling.
 *
 * The progress-window guard in advance() has no case here on purpose. The
 * contract check above it closes the route this bug took, and the only path
 * left to it is one no rig can be built for on demand: the request-end cut
 * legitimately produces steps below minDt, so a remainingTime that stopped
 * being fully consumed by its own subtraction would still slip through. That
 * is a backstop for the next mechanism nobody has thought of, and faking a
 * ceiling to exercise it would only test the fake.
 */

import * as path from 'path';
import { fileURLToPath } from 'url';
import { buildSimFromFile, run } from './lib/sim-harness';
import { createZeroRates, type RateOperator } from '../src/simulation/rk45-solver';
import { distanceToSaturationLine } from '../src/simulation/water-properties';
import { nodeWaterSpecificEnergy } from '../src/simulation/operators/connection-hydraulics';

const PLANT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'test-plants');

let failures = 0;
function check(ok: boolean, msg: string) {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${msg}`);
  if (!ok) failures++;
}

// ---------------------------------------------------------------------------
// 1. The rig that spun
// ---------------------------------------------------------------------------
// A pump 8 m above an open reservoir: the intake pipe cavitates down to the
// vapour pressure and parks on the saturated-liquid line while flow keeps
// running through it, which is the geometry the cancellation needed. The
// assertion is simply that the tick RETURNS; what the flow and pressure
// should be is test-plant-scenarios.ts's business, not this file's.
{
  const sim = buildSimFromFile(path.join(PLANT_DIR, 'suction-lift-8m.json'));
  // How close the intake gets to the saturated-liquid line, watched on every
  // ACCEPTED SUBSTEP rather than once per tick - the livelock lived inside a
  // single tick, and the state it hung on is a transient, not this rig's end
  // state. What is asserted is a COMPARISON and not a threshold: the run must
  // drive the intake nearer the line than its 1 bar, 20 C fill started, which
  // is the whole regime statement (the pump cavitates its suction down onto
  // the saturated-liquid line) with no number chosen by hand. If the rig's
  // physics ever drifts out of that regime the completion check below stops
  // proving anything, and this says so rather than passing quietly.
  const spAtStart = sim.state.flowNodes.get('sp')!;
  const startDist = distanceToSaturationLine(
    nodeWaterSpecificEnergy(spAtStart), spAtStart.volume / spAtStart.fluid.mass).distance;
  let closest = startDist;
  // A SUBSTEP BUDGET, so that a regression FAILS this test instead of hanging
  // the whole suite. scripts/run-tests.ts spawns each test with no per-test
  // timeout, so an actual livelock here would stall every run forever rather
  // than report - and reporting is the entire point of a livelock regression
  // test. This is a harness budget and not a physics threshold, and it is
  // stated as a multiple of the measured healthy cost rather than guessed:
  // 2 s of this rig takes 204 accepted substeps, about one per 10 ms tick, so
  // 100x that is far outside anything a healthy trajectory drifts into while
  // being far inside the 31000-substeps-per-TICK the bug produced.
  const SUBSTEP_BUDGET = 20000;
  let substeps = 0;
  sim.solver.onSubstepComplete = (state) => {
    if (++substeps > SUBSTEP_BUDGET) {
      throw new Error(
        `[check-step-livelock] the 8 m suction-lift rig burned more than ${SUBSTEP_BUDGET} ` +
        `accepted substeps on 2 s of sim (healthy: ~204). The step-acceptance livelock is back: ` +
        `the tick is accepting steps that advance the request by next to nothing. ` +
        `Reached t=${state.time.toFixed(6)} s.`);
    }
    const node = state.flowNodes.get('sp');
    if (!node || !(node.fluid.mass > 0)) return;
    const d = distanceToSaturationLine(
      nodeWaterSpecificEnergy(node), node.volume / node.fluid.mass).distance;
    if (Math.abs(d) < Math.abs(closest)) closest = d;
  };
  const t0 = Date.now();
  run(sim, 2.0, 0.01);
  const wall = (Date.now() - t0) / 1000;
  check(sim.state.time >= 2.0 - 1e-9,
    `2 s of the 8 m suction-lift rig completes (reached t=${sim.state.time.toFixed(4)} s in ${wall.toFixed(1)} s wall)`);
  check(Math.abs(closest) < Math.abs(startDist),
    `fixture still bites: the run drives the intake onto the saturated-liquid line ` +
    `(${startDist.toExponential(2)} -> ${closest.toExponential(2)} mL/kg from it)`);
}

// ---------------------------------------------------------------------------
// 2. A node exactly on the saturated-liquid line is not capped
// ---------------------------------------------------------------------------
// Placed at the exact (u, v) the suction-lift intake sat at, then at a spread
// of states along the line, so this is about the degenerate geometry and not
// about one node's luck. domeCrossingDt is private, so it is reached through
// the solver instance the same way a profiler would.
{
  const sim = buildSimFromFile(path.join(PLANT_DIR, 'suction-lift-8m.json'));
  const state = sim.state;
  const node = state.flowNodes.get('sp')!;
  const domeCrossingDt = (s: typeof state): number =>
    (sim.solver as unknown as { domeCrossingDt(x: typeof state): number }).domeCrossingDt(s);

  // Put a real, signed net mass rate on the node so the ceiling looks at it
  // at all (it skips nodes with zero net flow).
  const conn = state.flowConnections.find(c => c.toNodeId === 'sp' || c.fromNodeId === 'sp')!;
  conn.massFlowRate = conn.toNodeId === 'sp' ? 4.92 : -4.92;

  let capped = 0;
  const probed: string[] = [];
  for (const T of [293, 330, 373, 420, 480]) {
    // Saturated liquid at this temperature: find v on the line by asking the
    // tables where the line is for the node's current v, then sitting on it.
    const v = node.volume / node.fluid.mass;
    const uGuess = 4186 * (T - 273.15);
    const d = distanceToSaturationLine(uGuess, v);
    // v exactly on the line at this u.
    const vLine = v + d.distance * 1e-6;
    if (!(vLine > 0)) continue;
    node.fluid.mass = node.volume / vLine;
    node.fluid.internalEnergy = uGuess * node.fluid.mass;
    conn.massFlowRate = conn.toNodeId === 'sp' ? 4.92 : -4.92;
    const ceiling = domeCrossingDt(state);
    probed.push(`${T}K->${ceiling === Infinity ? 'uncapped' : ceiling.toExponential(2) + 's'}`);
    // Either uncapped, or - if the tables put the line a real distance away
    // at this u after all - a cap that at least respects the step floor.
    if (ceiling !== Infinity && ceiling < 1e-6) capped++;
  }
  check(capped === 0,
    `a node ON the saturated-liquid line is never capped below minDt (${probed.join(', ')})`);
}

// ---------------------------------------------------------------------------
// 2b. A receding line is not a crossing; a real one is still landed on
// ---------------------------------------------------------------------------
{
  const sim = buildSimFromFile(path.join(PLANT_DIR, 'suction-lift-8m.json'));
  const state = sim.state;
  const node = state.flowNodes.get('sp')!;
  const solver = sim.solver as unknown as {
    domeCrossingDt(x: typeof state): number;
    lastDomeCrossingNode: string;
    lastAcceptedFlowRates?: Map<string, { dMass: number; dEnergy: number }>;
  };
  // Hot liquid a hair to the liquid side of the line, losing mass.
  const u = 1.6e6;
  const onLine = distanceToSaturationLine(u, 1e-3).v_f_closest * 1e-6;
  const v = onLine * (1 - 1e-6);
  node.fluid.mass = node.volume / v;
  node.fluid.internalEnergy = u * node.fluid.mass;
  node.fluid.phase = 'liquid';
  for (const c of state.flowConnections) c.massFlowRate = 0;
  const conn = state.flowConnections.find(c => c.toNodeId === 'sp' || c.fromNodeId === 'sp')!;
  conn.massFlowRate = conn.fromNodeId === 'sp' ? 5 : -5;
  const ceilingWith = (dEnergy: number): number => {
    solver.lastAcceptedFlowRates = new Map([['sp', { dMass: -5, dEnergy }]]);
    return solver.domeCrossingDt(state);
  };
  const steadyU = ceilingWith(-5 * u);          // u constant: reaches the line
  const expected = node.fluid.mass * 1e-6 / 5;  // 1 ppm of its mass at 5 kg/s
  check(Math.abs(steadyU / expected - 1) < 0.01,
    `a node really crossing is capped at its crossing (${steadyU.toExponential(3)} s, expected ${expected.toExponential(3)} s)`);
  ceilingWith(+5 * u);                          // heated hard: the line recedes
  check(solver.lastDomeCrossingNode !== 'sp',
    `a node whose line recedes as it approaches is not capped (ceiling set by '${solver.lastDomeCrossingNode}')`);
}

// ---------------------------------------------------------------------------
// 3. A ceiling that undercuts minDt fails loudly, naming itself
// ---------------------------------------------------------------------------
{
  const sim = buildSimFromFile(path.join(PLANT_DIR, 'suction-lift-8m.json'));
  const liar: RateOperator = {
    name: 'LyingCeiling',
    computeRates: () => createZeroRates(),
    // A hundredth of minDt: the kind of value the dome-crossing roundoff
    // produced, and the kind the loop used to force-accept in silence.
    getMaxStableDt: () => 1e-8,
  };
  sim.solver.addRateOperator(liar);
  let message = '';
  try {
    sim.solver.advance(sim.state, 0.01);
  } catch (e) {
    message = e instanceof Error ? e.message : String(e);
  }
  check(message.includes('below the solver'),
    `a sub-minDt ceiling throws instead of spinning (${message ? message.slice(0, 60) + '...' : 'NOTHING THROWN'})`);
  check(message.includes('LyingCeiling'),
    `the error names the ceiling that did it, so no instrumented re-run is needed`);
  check(message.includes('remaining'),
    `the error reports how much of the request was left`);
}

// ---------------------------------------------------------------------------
// 4. THROTTLED BY A CEILING BUT STILL ADVANCING - warned, not thrown.
// ---------------------------------------------------------------------------
// The sibling case to everything above, and the one no guard sees. Note which
// case that is: NOT a plant pinned at minDt, because floating-point
// accumulation in `remainingTime -= stepDt` leaves `advanced` a hair under
// `owed`, so even exactly-minDt stepping trips the progress guard (measured -
// the first version of this check rigged minDt and got a throw).
//
// The invisible one is a ceiling holding dt somewhere ABOVE the floor. At
// 1e-5 s a thousand steps advance 1e-2 s, far more than owed, so the guard is
// satisfied; nothing is rejected; and the error controller is content because
// the step is well inside tolerance. The plant simply integrates thousands of
// times slower than its maximum step allows, for as long as the condition
// holds. That is the shape the Xe-100 turbine trip hit when fw-pump-1 parked
// on the saturation line, with rejections at zero throughout.
//
// Unlike the progress-window guard above, this one CAN be rigged honestly: a
// ceiling held down continuously is not a stand-in for the real condition, it
// IS the real condition. The warning's claim is 'some ceiling is holding dt
// far below maxDt', and that is exactly what is arranged - the only thing
// faked is which ceiling.
{
  console.log('\n=== Throttled by a ceiling, still advancing: warned, not thrown ===');
  const sim = buildSimFromFile(path.join(PLANT_DIR, 'suction-lift-8m.json'));
  const pinned: RateOperator = {
    name: 'FloorCeiling',
    computeRates: () => createZeroRates(),
    // Ten times the floor: legal, advances the request briskly enough that the
    // progress guard is satisfied, and still far under maxDt.
    getMaxStableDt: () => 1e-5,
  };
  sim.solver.addRateOperator(pinned);
  const warnings: string[] = [];
  const realWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.join(' ')); };
  let threw = '';
  try {
    // Comfortably MORE than PROGRESS_WINDOW steps, not exactly it. At 1e-5 a
    // request of 0.01 s is exactly 1000 steps, and the last of those is cut by
    // 'request-end' rather than the ceiling, so only 999 are attributed to it
    // and the warning never fires - which is how this check first failed.
    sim.solver.advance(sim.state, 0.02);
  } catch (e) {
    threw = e instanceof Error ? e.message : String(e);
  } finally {
    console.warn = realWarn;
  }
  const pinnedWarnings = warnings.filter(w => w.includes('THROTTLED BY A STEP CEILING'));
  check(threw === '', `it does not throw - the request IS being advanced${threw ? ` (threw: ${threw.slice(0, 120)})` : ''}`);
  check(pinnedWarnings.length > 0, 'it warns that a ceiling is throttling the step');
  check(pinnedWarnings.some(w => w.includes('FloorCeiling')),
    'the warning names the ceiling doing the cutting, so no instrumented re-run is needed');
  check(pinnedWarnings.length === 1,
    `a standing condition is reported once, not every step (got ${pinnedWarnings.length})`);
}

console.log();
if (failures > 0) {
  console.log(`\x1b[31m✗ ${failures} step-livelock check(s) failed\x1b[0m`);
  process.exit(1);
}
console.log('\x1b[32m✓ All step-livelock checks passed\x1b[0m');
