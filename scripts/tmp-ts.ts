import * as fs from 'fs';
import { buildSimFromFile } from './lib/sim-harness';
import { deserializeSimulationState } from '../src/simulation/serialization';
const [p, snap, sec, maxDt] = process.argv.slice(2); const out = console.log.bind(console);
console.log = () => {}; console.warn = () => {}; console.error = () => {};
const sim = buildSimFromFile(p, { minDt: 1e-6, maxDt: +maxDt, relTol: 1e-3 });
sim.state = deserializeSimulationState(JSON.parse(fs.readFileSync(snap, 'utf-8')));
const t0 = sim.state.time;
for (let i = 1; i <= +sec; i++) {
  sim.state = sim.solver.advance(sim.state, t0 + i - sim.state.time).state; sim.state.pendingEvents = [];
  const s: any = sim.state; const w = (id: string) => s.flowConnections.find((c: any) => c.id === id)?.massFlowRate.toFixed(1);
  const v = [...(s.components.valves ?? [])].map(([k, x]: any) => k + '=' + x.position?.toFixed(3)).join(' ');
  out(i, 'fw', w('flow-val-fwcv-1-sg-1') ?? w('flow-val-fwcv-1-rv-1'), 'Pfw', s.flowNodes.get('fw-pump-1').fluid.pressure / 1e5, 'Psg', (s.flowNodes.get('sg-1') ?? s.flowNodes.get('rv-1')).fluid.pressure / 1e5, v);
}
