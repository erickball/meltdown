import * as fs from 'fs';
import { buildSimFromFile } from './lib/sim-harness';
import { deserializeSimulationState } from '../src/simulation/serialization';
const [p, snap, sec, maxDt] = process.argv.slice(2); const out = console.log.bind(console);
console.log = () => {}; console.warn = () => {}; console.error = () => {};
const sim = buildSimFromFile(p, { minDt: 1e-6, maxDt: +maxDt, relTol: 1e-3 });
sim.state = deserializeSimulationState(JSON.parse(fs.readFileSync(snap, 'utf-8')));
const rows: any = {}; const t0 = sim.state.time; const acc: Record<string, number> = {}; let T = 0;
(sim.solver as any).onSubstepComplete = (st: any, _: any, dt: number) => { T += dt; for (const c of st.flowConnections) acc['<w> ' + c.id] = (acc['<w> ' + c.id] ?? 0) + dt * c.massFlowRate; };
for (let i = 1; i <= +sec / 2; i++) {
  sim.state = sim.solver.advance(sim.state, t0 + 2 * i - sim.state.time).state; sim.state.pendingEvents = [];
}
const s: any = sim.state; rows['power MW'] = s.neutronics.power / 1e6;
for (const [id, n] of s.flowNodes) if (!n.isBoundary) { rows['P ' + id] = n.fluid.pressure / 1e5; rows['m ' + id] = n.fluid.mass; }
for (const k in acc) rows[k] = acc[k] / T;
rows.steps = (sim.solver as any).totalSteps;
out(JSON.stringify(rows));
