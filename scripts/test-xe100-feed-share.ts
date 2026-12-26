/**
 * The Xe-100's feed and helium flow controls, read off one scan of the loops
 * with the flows set by hand (no plant is run, so this takes seconds).
 *
 * What broke: each feed pump was asked for half of the steam flow. With one
 * pump out the steam flow IS what the other delivers, so it was asked for half
 * of its own delivery, and the pair walked down to 18 kg/s and steam 180 K hot.
 *
 * Usage: npx tsx scripts/test-xe100-feed-share.ts
 */
import { ControlSystemOperator } from '../src/simulation';
import { evaluateOtsgSections } from '../src/simulation/operators/otsg-operator';
import { buildSimFromFile, test, assertBetween, assert, report } from './lib/sim-harness';

const DESIGN_FEED = 77, DESIGN_HELIUM = 200e6 / (5195 * (1023 - 533));   // kg/s
const base = buildSimFromFile('src/presets/xe100.json').state;
const tube = base.flowNodes.get('hx-1-tube')!;
/** Steam over 565 C at the outlet of the state the loops are scanned on */
const hot = evaluateOtsgSections(base, 'hx-1-tube', tube).ev.TSteamOut - 838;

/** What each loop is asking for, with these flows in the plant (kg/s). */
function demands(feed1: number, feed2: number, steam: number) {
  const s = structuredClone(base);
  const set = (id: string, flow: number) => {
    const c = s.flowConnections.find(x => x.id === id);
    assert(c, `no connection '${id}'`);
    c.massFlowRate = flow;
  };
  set('flow-val-fpcv-1-fwh-1', feed1);
  set('flow-val-fpcv-2-fwh-1', feed2);
  set('flow-hx-1-val-msiv-1', steam / 2);
  set('flow-hx-1-val-msiv-2', steam / 2);
  const out = new ControlSystemOperator().applyConstraints(s, 0.1);
  const ask = (id: string, flow: number) => out.components.controllers.get(id)!.lastError + flow;
  const he = (id: string) => s.flowConnections.find(c => c.id === id)!.massFlowRate;
  return {
    pump1: ask('ctl-fw-1', feed1), pump2: ask('ctl-fw-2', feed2),
    helium: ask('ctl-circ-a', he('flow-pump-1a-cv-1')) + ask('ctl-circ-b', he('flow-pump-1b-cv-1')),
  };
}

test('with both pumps running the feed asked for is the steam flow and the temperature trim', () => {
  const d = demands(38.5, 38.5, DESIGN_FEED);
  assertBetween(d.pump1, 38.5 + 0.1 * hot - 0.01, 38.5 + 0.1 * hot + 0.01, 'pump 1');
  assertBetween(d.pump2, d.pump1 - 1e-6, d.pump1 + 1e-6, 'pump 2, the same');
});

test('one pump left is asked for all of the steam flow, not half of it', () => {
  for (const flow of [15, 25, 35]) {
    const d = demands(flow, 0, flow);
    // The outlet temperature read here moves a few kelvin with the flows
    // themselves, so the trim is only known to about a kg/s
    assertBetween(d.pump1, flow - 1, flow + 1, `the survivor at ${flow} kg/s`);
  }
});

test('and never for more than 110% of its rating', () => {
  assertBetween(demands(40, 0, DESIGN_FEED).pump1, 44 - 1e-6, 44 + 1e-6, 'the survivor');
});

test('helium runs at design while there is feed for it, and comes down with the feed when there is not', () => {
  const cold = Math.max(0, hot) * 0.1;
  assertBetween(demands(40, 40, DESIGN_FEED + 3).helium, DESIGN_HELIUM - cold - 0.01, DESIGN_HELIUM + 0.01, 'at design');
  // 103% of the design ratio to the feed, less the trim (which moves with the
  // outlet temperature, as above)
  const program = 1.03 * DESIGN_HELIUM * 38.5 / DESIGN_FEED;
  assertBetween(demands(38.5, 0, 38.5).helium, program - cold - 1, program - cold + 1, 'on one pump');
});

report('Xe-100 feed share');
