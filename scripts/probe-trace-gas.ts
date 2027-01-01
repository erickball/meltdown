/**
 * Does the answer of the flow solve, and of one whole step, go smoothly to the
 * no-gas answer as the gas in a node goes to nothing? Puts a trace in one
 * liquid-bearing node at a time of a settled preset and compares.
 *
 *   npx tsx scripts/probe-trace-gas.ts <preset.json> [settle s] [dt s] [worst flow change to report, kg/s] [share each node is short of full]
 */
import { buildSimFromFile, run } from './lib/sim-harness';
import { cloneSimulationState } from '../src/simulation/solver';
import { PressureSolver } from '../src/simulation/operators/pressure-solver';
import { withInventory } from '../src/simulation/operators/flushed-node';
import { distanceToSaturationLine } from '../src/simulation/water-properties';
import { emptyGasComposition, mixtureEnergy } from '../src/simulation/gas-properties';
import type { SimulationState } from '../src/simulation/types';

const [file, settle = '10', dtArg = '0.05', floor = '1e-3', short = ''] = process.argv.slice(2);
const log = console.log; console.log = console.warn = () => {};
const sim = buildSimFromFile(file);
run(sim, parseFloat(settle), 0.05);
const inner = sim.solver as unknown as { pressureSolver: PressureSolver; lastAcceptedFlowRates?: never; domeCrossingDt(s: SimulationState): number };
const drained = new Map<string, { m: number; U: number }>();
const dt = parseFloat(dtArg), rates = inner.lastAcceptedFlowRates;

if (short) {
  // Every small node that is full or nearly, a little short of full instead
  for (const [id, node] of sim.state.flowNodes) {
    const f = node.fluid;
    if (node.isBoundary || f.phase !== 'liquid' || node.otsg || node.layers || (f.ncg && Object.values(f.ncg).some(m => m > 0))) continue;
    if (!/pump|valve|pipe|val-/.test(id)) continue;
    const u = f.internalEnergy / f.mass, v_f = distanceToSaturationLine(u, node.volume / f.mass).v_f_closest * 1e-6;
    const m = node.volume / v_f * (1 - parseFloat(short));
    drained.set(id, { m, U: m * u });
  }
}
const once = (id: string | undefined, n: number): { flows: number[]; dP: Map<string, number>; cap: number; secant: string } => {
  const s = cloneSimulationState(sim.state);
  if (id) {
    const node = s.flowNodes.get(id)!, f = node.fluid;
    const d = drained.get(id) ?? { m: f.mass, U: f.internalEnergy };
    const H2 = { ...emptyGasComposition(), H2: n };
    s.flowNodes.set(id, withInventory(node, d.m, d.U + mixtureEnergy(H2, f.temperature), n > 0 ? H2 : undefined));
  }
  const cap = inner.domeCrossingDt(s);
  const ps = new PressureSolver(inner.pressureSolver.config);
  ps.solve(s, dt, rates);
  return { flows: s.flowConnections.map(c => c.massFlowRate), dP: new Map(ps.lastPredictedDP), cap, secant: id ? ps.lastSecantNodes.get(id) ?? '-' : '' };
};
const amounts = [1e-20, 1e-12, 1e-8, 1e-6, 1e-4, 1e-2];
log(`${file}: t=${sim.state.time.toFixed(1)}, dt=${dt}; worst flow change kg/s (and own dP change Pa) against no gas, for mol = ${amounts.join(', ')}`);
let clean = 0;
for (const [id, node] of sim.state.flowNodes) {
  const f = node.fluid;
  if (node.isBoundary || f.phase === 'vapor' || node.otsg || node.layers || (f.ncg && Object.values(f.ncg).some(m => m > 0))) continue;
  if (short && !drained.has(id)) continue;
  let none: ReturnType<typeof once>;
  try { none = once(id, 0); } catch (e) { log(`  ${id.padEnd(26)} with no gas: ${(e as Error).message.slice(0, 200)}`); continue; }
  const rows = amounts.map(n => {
    try {
      const w = once(id, n);
      const worst = Math.max(...w.flows.map((x, i) => Math.abs(x - none.flows[i])));
      return { worst, text: `${worst.toExponential(1)}(${(w.dP.get(id)! - none.dP.get(id)!).toExponential(1)})${w.secant !== none.secant ? `[${none.secant}>${w.secant}]` : ''}${w.cap !== none.cap ? `{cap ${none.cap.toPrecision(3)}>${w.cap.toPrecision(3)}}` : ''}` };
    } catch (e) { return { worst: Infinity, text: 'THREW ' + (e as Error).message.slice(0, 80) }; }
  });
  if (rows[0].worst > parseFloat(floor) || rows.some(r => r.text.includes('{'))) {
    log(`  ${id.padEnd(26)} ${f.phase === 'liquid' ? 'full' : 'x=' + f.quality.toExponential(1)}  ${rows.map(r => r.text).join('  ')}`);
  } else clean++;
}
log(`  ${clean} nodes without a jump at ${amounts[0]} mol`);
