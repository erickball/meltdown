/**
 * Rupture is irreversible, so it must not be decided from a single accepted
 * step.
 *
 * A liquid-full node answers a mass-balance residual with a pressure
 * excursion of bar-per-kilogram, and such a step can pass the error
 * controller and the sanity check and then be gone on the next one. A real
 * overpressure does not care what dt the solver chose. So the criterion has
 * to survive a REFINED step, and these checks pin that behaviour down:
 * a one-step excursion must not rupture anything, a persistent one must.
 *
 * tan-3 in scripts/tankburst.json is the subject: 275.6 bar burst threshold,
 * sitting at 15 bar inside a 1 bar building, so its pressure can be driven
 * either side of the threshold without anything else in the plant caring.
 */
import { buildSimFromFile } from './lib/sim-harness';
import { BurstCheckOperator } from '../src/simulation/operators/burst-operator';
import type { SimulationState } from '../src/simulation/types';

let failures = 0;
const check = (ok: boolean, what: string, detail = ''): void => {
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${what}${ok || !detail ? '' : ` - ${detail}`}`);
  if (!ok) failures++;
};

const NODE = 'tan-3';
const OVER = 300e5;   // Pa - comfortably past tan-3's 275.6 bar threshold
const UNDER = 15e5;   // Pa - where it normally sits

function fresh(): SimulationState {
  // Quiet the per-call factory chatter; these tests only exercise the operator.
  const log = console.log;
  console.log = () => {};
  try {
    return buildSimFromFile('scripts/tankburst.json').state;
  } finally {
    console.log = log;
  }
}
const setP = (s: SimulationState, p: number): void => {
  s.flowNodes.get(NODE)!.fluid.pressure = p;
};
const burst = (s: SimulationState): boolean => !!s.burstStates?.get(NODE)?.isBurst;
const candidate = (s: SimulationState) => s.burstStates?.get(NODE)?.ruptureCandidate;
const events = (s: SimulationState, type: string) =>
  (s.pendingEvents ?? []).filter(e => e.type === type);

const op = new BurstCheckOperator();

// ------------------------------------------------- a real burst still bursts
{
  const s0 = fresh();
  setP(s0, OVER);
  const s1 = op.applyConstraints(s0, 0.1);
  check(!burst(s1), 'the FIRST step over the threshold does not rupture');
  check(candidate(s1) !== undefined, 'it records a rupture candidate instead');
  check(events(s1, 'component-burst').length === 0,
    'and announces nothing - a phantom burst event is as bad as a phantom burst');

  // the solver refines; the overpressure is still there
  setP(s1, OVER);
  const s2 = op.applyConstraints(s1, 0.1 / 8);
  check(burst(s2), 'a threshold crossing that survives a refined step DOES rupture');
  check(candidate(s2) === undefined, 'the candidate is cleared once committed');
  const ev = events(s2, 'component-burst');
  check(ev.length === 1, 'exactly one burst event is announced', `got ${ev.length}`);
}

// ------------------------------------------- a one-step excursion does not
{
  const s0 = fresh();
  setP(s0, OVER);
  const s1 = op.applyConstraints(s0, 0.1);
  check(candidate(s1) !== undefined, 'excursion recorded as a candidate');

  // ...and on the refined step the pressure is back where it belongs
  setP(s1, UNDER);
  const s2 = op.applyConstraints(s1, 0.1 / 8);
  check(!burst(s2), 'a one-step pressure excursion does NOT rupture the component');
  check(candidate(s2) === undefined, 'the candidate is dropped');
  const cleared = events(s2, 'burst-candidate-cleared');
  check(cleared.length === 1,
    'it is recorded as a cleared candidate, so the excursion is not invisible',
    `got ${cleared.length}`);
  check(!!cleared[0]?.data, 'the cleared-candidate event carries evidence too');
}

// --------------------------------- an unrefinable crossing still commits
// At minimum dt (or under a fixed-step caller) the step never gets smaller.
// Withholding a real rupture forever would be worse than committing, so the
// try count bounds the wait.
{
  let s = fresh();
  setP(s, OVER);
  let steps = 0;
  for (let i = 0; i < 10 && !burst(s); i++) {
    s = op.applyConstraints(s, 0.05); // same dt every time: no refinement
    setP(s, OVER);
    steps++;
  }
  check(burst(s), 'a crossing the solver cannot refine still commits', `after ${steps} steps`);
  check(steps > 1, 'but not on the first step', `committed after ${steps}`);
  check(steps <= 5, 'and within a bounded number of steps', `took ${steps}`);
}

// ------------------------------------------------------------ the evidence
{
  const s0 = fresh();
  setP(s0, OVER);
  const s1 = op.applyConstraints(s0, 0.1);
  setP(s1, OVER);
  const s2 = op.applyConstraints(s1, 0.0125);
  const data = events(s2, 'component-burst')[0]?.data as Record<string, unknown> | undefined;
  const ev = data?.evidence as Record<string, unknown> | undefined;
  check(!!ev, 'the burst event carries structured evidence');
  if (ev) {
    const node = ev.node as Record<string, unknown>;
    const container = ev.container as Record<string, unknown>;
    const flows = ev.flows as Array<Record<string, unknown>>;
    check(ev.nodeId === NODE, 'evidence names the node', String(ev.nodeId));
    check(ev.dt === 0.0125, 'evidence records the step that did it', String(ev.dt));
    check(typeof ev.gaugePressure === 'number' && (ev.gaugePressure as number) > 275e5,
      'evidence records the gauge pressure the operator saw', String(ev.gaugePressure));
    check(typeof ev.threshold === 'number', 'evidence records the threshold');
    check(typeof node?.mass === 'number' && typeof node?.quality === 'number' &&
      typeof node?.volume === 'number',
      'evidence records where the node sat thermodynamically');
    check(typeof container?.pressure === 'number',
      'evidence records the container pressure the gauge was measured against');
    check(Array.isArray(flows) && flows.length > 0,
      'evidence records every connection touching the node',
      `got ${Array.isArray(flows) ? flows.length : 'none'}`);
    check(typeof ev.netMassRate === 'number',
      'evidence records the NET mass rate - the number that says whether mass ' +
      'was still arriving while the node was over its threshold');
    const summed = (flows ?? []).reduce((a, f) => a + (f.intoThisNode as number), 0);
    check(Math.abs(summed - (ev.netMassRate as number)) < 1e-9,
      'netMassRate is the sum of the per-connection signed flows',
      `${summed} vs ${ev.netMassRate}`);
    // JSON-safe: it travels to IndexedDB and into an exported bundle
    let roundTripped = false;
    try {
      roundTripped = JSON.stringify(ev).length > 0 &&
        typeof JSON.parse(JSON.stringify(ev)) === 'object';
    } catch { /* leave false */ }
    check(roundTripped, 'the evidence survives a JSON round trip');
  }
}

// ---------------------------------------------- a quiet plant bursts nothing
{
  const s0 = fresh();
  const s1 = op.applyConstraints(s0, 0.1);
  check(!burst(s1) && candidate(s1) === undefined,
    'a plant within its ratings records no candidate and no rupture');
  check(events(s1, 'component-burst').length === 0 &&
    events(s1, 'burst-candidate-cleared').length === 0,
    'and announces nothing');
}

console.log(failures === 0 ? '\nAll rupture-gate checks passed' : `\n${failures} check(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);
