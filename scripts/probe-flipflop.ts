/**
 * Finds step-to-step ringing: quantities whose change reverses sign from one
 * accepted step to the next. A plant moves the same way for many steps; one
 * that reverses every step is the solver correcting itself, and its step size
 * will settle where that correction uses up the tolerance (what a smooth-
 * looking plant at a small dt usually turns out to be).
 *
 * For each node pressure and line flow: the share of steps that reversed, and
 * the typical size of the reversal. Uses the browser's one step per call.
 *
 * Usage: npx tsx scripts/probe-flipflop.ts <preset.json> <seconds> [--from <snap>] [--top <n>]
 */
import * as fs from 'fs';
import { buildSimFromFile } from './lib/sim-harness';
import { deserializeSimulationState } from '../src/simulation/serialization';

const argv = process.argv.slice(2);
const opt = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
const out = console.log.bind(console);
console.log = () => {}; console.warn = () => {}; console.error = () => {};
const sim = buildSimFromFile(argv[0], { minDt: 1e-6, maxDt: 0.5, relTol: 1e-3, deterministicMode: false, maxWallTimeMs: 5 });
const from = opt('--from');
if (from) sim.state = deserializeSimulationState(JSON.parse(fs.readFileSync(from, 'utf-8')));
const count = sim.solver as unknown as { totalSteps: number; rejectedSteps: number };
const series = new Map<string, number[]>();
const put = (k: string, v: number) => { const a = series.get(k); if (a) a.push(v); else series.set(k, [v]); };
const t0 = sim.state.time, end = t0 + parseFloat(argv[1]);
const limiter = new Map<string, number>();
while (sim.state.time < end) {
  const before = count.totalSteps;
  sim.state = sim.solver.advance(sim.state, 0.6).state;
  if (count.totalSteps === before) continue;
  limiter.set(sim.solver.lastClosureNode, (limiter.get(sim.solver.lastClosureNode) ?? 0) + 1);
  for (const [id, n] of sim.state.flowNodes) if (!n.isBoundary) put(`P ${id} (bar)`, n.fluid.pressure / 1e5);
  for (const c of sim.state.flowConnections) put(`w ${c.id} (kg/s)`, c.massFlowRate);
}
const steps = count.totalSteps;
out(`${argv[0]} t=${t0.toFixed(0)}-${sim.state.time.toFixed(0)}: ${steps} steps, ${count.rejectedSteps} rejected, mean ${(1000 * (sim.state.time - t0) / steps).toFixed(0)} ms`);
out('largest closure error at: ' + [...limiter].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, v]) => `${k} ${v}`).join(', '));
const rows = [...series].map(([k, v]) => {
  const size: number[] = [];
  for (let i = 2; i < v.length; i++) {
    const a = v[i - 1] - v[i - 2], b = v[i] - v[i - 1];
    if (a * b < 0) size.push(Math.min(Math.abs(a), Math.abs(b)));
  }
  size.sort((x, y) => x - y);
  const mean = v.reduce((x, y) => x + Math.abs(y), 0) / v.length;
  const share = size.length / Math.max(1, v.length - 2), typ = size[Math.floor(size.length / 2)] ?? 0;
  return { k, share, typ, rel: typ / Math.max(mean, 1), mean };
}).sort((a, b) => b.share * b.rel - a.share * a.rel);
for (const r of rows.slice(0, parseInt(opt('--top') ?? '12'))) out(`  ${r.k.padEnd(52)} reverses ${(100 * r.share).toFixed(0).padStart(3)}% of steps by ${r.typ.toPrecision(3)} (mean ${r.mean.toPrecision(4)})`);
