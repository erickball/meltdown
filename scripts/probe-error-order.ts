/**
 * How each step-error estimate falls as the step shrinks.
 *
 * At a series of states along a run it re-takes the SAME step at a ladder of
 * sizes and prints the RK45 embedded error and the flow solve's closure error
 * at each, with the local order (log-log slope) between neighbours. This is
 * what the step controller's exponents have to match (computeOptimalDt).
 *
 * Usage: npx tsx scripts/probe-error-order.ts <preset.json> <seconds> [--from <snap>] [--every <accepted steps>] [--app]
 */
import * as fs from 'fs';
import { buildSimFromFile } from './lib/sim-harness';
import { deserializeSimulationState } from '../src/simulation/serialization';
import { cloneSimulationState } from '../src/simulation/solver';

const argv = process.argv.slice(2);
const opt = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
const every = parseInt(opt('--every') ?? '20');
const out = console.log.bind(console);
console.log = () => {}; console.warn = () => {}; console.error = () => {};
const sim = buildSimFromFile(argv[0], argv.includes('--app') ? { minDt: 1e-6, maxDt: 0.5, relTol: 1e-3 } : { maxDt: 0.5 });
const from = opt('--from');
if (from) sim.state = deserializeSimulationState(JSON.parse(fs.readFileSync(from, 'utf-8')));
const end = sim.state.time + parseFloat(argv[1]);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const s = sim.solver as any;
const LADDER = [0.0025, 0.005, 0.01, 0.02, 0.04, 0.08, 0.16, 0.32];
const slopes = { rk: LADDER.map(() => [] as number[]), clos: LADDER.map(() => [] as number[]) };
let n = 0;
s.onSubstepComplete = (st: any) => { if (++n % every === 0) sweep(cloneSimulationState(st)); };
function sweep(st: any) {
  const savedCandidate = s.candidateFlowRates;
  const rows = LADDER.map(dt => {
    try {
      const r = s.step(cloneSimulationState(st), dt);
      const c = s.applyAllConstraints(r.newState, dt, true);
      return { rk: r.error, clos: s.closureErrorNorm(st, c, dt) as number, node: s.lastClosureNode };
    } catch { return { rk: NaN, clos: NaN, node: 'threw' }; }
  });
  s.candidateFlowRates = savedCandidate;
  const { relTol, closureTol } = s.config;
  const line = (k: 'rk' | 'clos', tol: number) => rows.map((r, i) => {
    const p = i ? Math.log(r[k] / rows[i - 1][k]) / Math.log(LADDER[i] / LADDER[i - 1]) : NaN;
    if (isFinite(p)) slopes[k][i].push(p);
    return `${(r[k] / tol).toExponential(1)}(${isFinite(p) ? p.toFixed(1) : '-'})`;
  }).join(' ');
  out(`t=${st.time.toFixed(2)} err/tol(order)\n  rk45    ${line('rk', relTol)}\n  closure ${line('clos', closureTol)}  ${rows.slice(-4).map(r => r.node).join(',')}`);
}
while (end - sim.state.time > 1e-9) sim.state = sim.solver.advance(sim.state, Math.min(0.5, end - sim.state.time)).state;
const q = (a: number[], f: number) => a.length ? [...a].sort((x, y) => x - y)[Math.floor(f * (a.length - 1))].toFixed(2) : '-';
out(`\norder between dt/2 and dt: 25% / median / 75%`);
LADDER.forEach((dt, i) => i && out(`  dt=${dt}: rk45 ${[.25, .5, .75].map(f => q(slopes.rk[i], f)).join(' / ')}   closure ${[.25, .5, .75].map(f => q(slopes.clos[i], f)).join(' / ')}`));
