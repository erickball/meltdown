/**
 * What sets EVERY step, attempt by attempt, with a wall-clock limit.
 *
 * For each attempted step it records which test set the size (RK45 error and
 * the node behind it, the flow solve's closure error and its node, the sanity
 * guards, or a ceiling such as a dome crossing), then prints a summary per
 * interval weighted by number of attempts. Unlike probe-step-limiter.ts it
 * sees inside a tick, so it still reports while a tick is crawling.
 *
 * Usage: npx tsx scripts/probe-dt-cause.ts <preset.json> <seconds> [options]
 *   --from <snap>    start from a snapshot      --snap <file>  write one at the end
 *   --every <s>      summary interval in plant seconds (default 1)
 *   --wall <s>       stop after this much wall time (default 60); the snapshot
 *                    is then the last accepted step
 *   --app            the browser's solver settings (relTol 1e-3, maxDt 0.5)
 *   --watch <ids>    comma-separated flow nodes to print at each summary
 */
import * as fs from 'fs';
import { buildSimFromFile } from './lib/sim-harness';
import { computeErrorContributors } from '../src/simulation/rk45-solver';
import { serializeSimulationState, deserializeSimulationState } from '../src/simulation/serialization';

const argv = process.argv.slice(2);
const opt = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
const every = parseFloat(opt('--every') ?? '1');
const wallMax = parseFloat(opt('--wall') ?? '60') * 1000;
const watch = (opt('--watch') ?? '').split(',').filter(Boolean);
const out = console.log.bind(console);
const warns = new Map<string, number>();
const count = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);
const mute = (...a: unknown[]) => count(warns, String(a[0]).replace(/-?\d+(\.\d+)?(e[-+]?\d+)?/g, '#').slice(0, 150));
console.log = () => {}; console.warn = mute; console.error = mute;

const sim = buildSimFromFile(argv[0], argv.includes('--app') ? { minDt: 1e-6, maxDt: 0.5, relTol: 1e-3 } : { maxDt: 0.5 });
const from = opt('--from');
if (from) sim.state = deserializeSimulationState(JSON.parse(fs.readFileSync(from, 'utf-8')));
const end = sim.state.time + parseFloat(argv[1]);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const s = sim.solver as any;
class WallLimit extends Error {}
const wall0 = performance.now();
let last = sim.state, tMark = sim.state.time, wallMark = wall0;
let acc = 0, rej = 0, minDt = Infinity;
const causeAcc = new Map<string, number>(), causeRej = new Map<string, number>();
let cur = { dt: 0, wanted: 0, err: 0, rates: null as any, from: null as any, clos: 0 };

const step0 = s.step.bind(s);
s.step = (st: any, dt: number) => {
  if (performance.now() - wall0 > wallMax) throw new WallLimit();
  const r = step0(st, dt);
  cur = { dt, wanted: s.currentDt, err: r.error, rates: r.errorRates, from: st, clos: 0 };
  return r;
};
const clos0 = s.closureErrorNorm.bind(s);
s.closureErrorNorm = (a: any, b: any, dt: number) => (cur.clos = clos0(a, b, dt));
function cause(): string {
  const { relTol, closureTol } = s.config;
  const e = cur.err / relTol, c = cur.clos / closureTol;
  if (cur.dt < 0.999 * cur.wanted && Math.max(e, c) < 0.5) return `ceiling(${s.lastDomeCrossingNode || '?'})`;
  if (c >= e) return `closure:${s.lastClosureNode}`;
  const top = computeErrorContributors(cur.rates, cur.from, 1)[0];
  return `rk45:${top?.nodeId}.${top?.type}`;
}
const top = (m: Map<string, number>, n: number) =>
  [...m].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${k}=${v}`).join('  ');
function report() {
  const now = performance.now(), span = last.time - tMark;
  out(`t=${last.time.toFixed(3)} speed x${(span / ((now - wallMark) / 1000)).toFixed(3)} acc=${acc} rej=${rej} ` +
    `meanDt=${(1000 * span / Math.max(acc, 1)).toFixed(2)}ms minDt=${(1000 * minDt).toFixed(3)}ms ` +
    `ms/attempt=${((now - wallMark) / Math.max(1, acc + rej)).toFixed(1)}`);
  out(`   accepted: ${top(causeAcc, 5)}`);
  if (rej) out(`   rejected: ${top(causeRej, 5)}`);
  for (const id of watch) {
    const f = last.flowNodes.get(id)?.fluid;
    if (f) out(`   ${id}: P=${(f.pressure / 1e5).toFixed(2)}bar T=${(f.temperature - 273.15).toFixed(1)}C m=${f.mass.toFixed(3)}kg x=${f.quality?.toFixed(3)} ${f.phase}`);
  }
  causeAcc.clear(); causeRej.clear(); acc = rej = 0; minDt = Infinity; tMark = last.time; wallMark = now;
}
s.onSubstepComplete = (st: any, _n: number, dt: number) => {
  acc++; count(causeAcc, cause()); minDt = Math.min(minDt, dt); last = st;
  if (st.time >= tMark + every) report();
};
s.onStepRejected = (_f: any, _c: any, _dt: number, why: string) => {
  rej++;
  const c = cur.clos / s.config.closureTol, e = cur.err / s.config.relTol;
  count(causeRej, Math.max(c, e) > 1 ? cause() : String(why).split(' ')[0]);
};
try {
  while (end - sim.state.time > 1e-9) { // advance() ignores a request under 1e-10 s, so a rounding remainder would spin here
    sim.state = sim.solver.advance(sim.state, Math.min(0.5, end - sim.state.time)).state;
    for (const ev of sim.state.pendingEvents ?? []) out(`--- t=${sim.state.time.toFixed(2)} ${ev.message}`);
    sim.state.pendingEvents = [];
    last = sim.state;
  }
} catch (e) {
  out(e instanceof WallLimit ? `*** wall limit at t=${last.time.toFixed(4)}` : `*** ${String(e)}`);
}
report();
out(`TOTAL steps=${s.totalSteps} rejected=${s.rejectedSteps} wall=${((performance.now() - wall0) / 1000).toFixed(0)}s`);
out(`solver rejection stats: ${top(sim.solver.rejectionStats, 8)}`);
out(`warnings:\n   ${[...warns].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => `${v}x ${k}`).join('\n   ')}`);
const snap = opt('--snap');
if (snap) fs.writeFileSync(snap, JSON.stringify(serializeSimulationState(last)));
