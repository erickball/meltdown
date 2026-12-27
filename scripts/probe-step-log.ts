/**
 * Every attempted step of a stretch, one JSON line each: size, what set it,
 * both error estimates, the node behind each, wall time. --frame replays the
 * browser's habit of asking for one frame's worth of time per call.
 *
 * Usage: npx tsx scripts/probe-step-log.ts <preset.json> <seconds> <out.jsonl>
 *          --browser: one step per call, as the 30 ms frame budget makes it there
 *          [--from <snap>] [--frame <s>] [--browser] [--snapevery <s> --snapto <prefix>]
 */
import * as fs from 'fs';
import { buildSimFromFile } from './lib/sim-harness';
import { computeErrorContributors } from '../src/simulation/rk45-solver';
import { serializeSimulationState, deserializeSimulationState } from '../src/simulation/serialization';

const argv = process.argv.slice(2);
const opt = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
const out = console.log.bind(console);
console.log = () => {}; console.warn = () => {}; console.error = () => {};
const sim = buildSimFromFile(argv[0], { minDt: 1e-6, maxDt: 0.5, relTol: 1e-3,
  ...(argv.includes('--browser') ? { deterministicMode: false, maxWallTimeMs: 5 } : {}) });
const from = opt('--from');
if (from) sim.state = deserializeSimulationState(JSON.parse(fs.readFileSync(from, 'utf-8')));
const end = sim.state.time + parseFloat(argv[1]), frame = parseFloat(opt('--frame') ?? '0.5');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const s = sim.solver as any;
const fd = fs.openSync(argv[2], 'w');
let cur = { t: 0, dt: 0, want: 0, err: 0, rates: null as any, st: null as any, clos: 0 }, mark = performance.now();
const step0 = s.step.bind(s), clos0 = s.closureErrorNorm.bind(s);
s.step = (st: any, dt: number) => {
  mark = performance.now();
  cur = { t: st.time, dt, want: s.currentDt, err: 0, rates: null, st, clos: 0 };
  const r = step0(st, dt); cur.err = r.error; cur.rates = r.errorRates; return r;
};
s.closureErrorNorm = (...a: any[]) => (cur.clos = clos0(...a));
const log = (ok: boolean, why = '') => {
  const top = cur.rates && isFinite(cur.err) && cur.err < 1e9 ? computeErrorContributors(cur.rates, cur.st, 1)[0] : null;
  fs.writeSync(fd, JSON.stringify({ t: cur.t, dt: cur.dt, want: cur.want, ok, why, rk: cur.err / s.config.relTol,
    rkNode: top ? `${top.nodeId}.${top.type}` : '', cl: cur.clos / s.config.closureTol, clNode: s.lastClosureNode,
    clRel: s.lastClosureNodeRel, cross: s.lastDomeCrossingNode, ms: performance.now() - mark }) + '\n');
};
s.onSubstepComplete = () => log(true);
s.onStepRejected = (_a: any, _b: any, _c: number, why: string) => log(false, why);
const every = parseFloat(opt('--snapevery') ?? 'Infinity'); let next = sim.state.time + every;
const w0 = performance.now(), t0 = sim.state.time;
while (end - sim.state.time > 1e-9) {
  sim.state = s.advance(sim.state, Math.min(frame, end - sim.state.time)).state;
  sim.state.pendingEvents = [];
  if (sim.state.time >= next - 1e-6) { fs.writeFileSync(`${opt('--snapto')}${Math.round(sim.state.time)}.json`, JSON.stringify(serializeSimulationState(sim.state))); next += every; }
}
out(`${argv[2]}: ${s.totalSteps} steps ${s.rejectedSteps} rejected, x${((end - t0) / ((performance.now() - w0) / 1000)).toFixed(2)} real time`);
