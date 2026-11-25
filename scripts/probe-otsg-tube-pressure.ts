/**
 * The tube's own pressure over a run, as a plain table - for comparing one
 * closure against another branch's on the SAME scenario. The economizer
 * profile work moves section 1's volume by a percent or two, and the preset is
 * calibrated to 16.5 MPa with ctl-msp-1 steering on it, so the shift has to be
 * measured rather than argued.
 *
 * Usage: npx tsx scripts/probe-otsg-tube-pressure.ts [seconds] [preset]
 * Env:   TUBE=hx-1-tube  STEP=60
 */
import * as path from 'path';
import { fileURLToPath } from 'url';
import { buildSimFromFile } from './lib/sim-harness';
import { evaluateOtsgSections } from '../src/simulation/operators/otsg-operator';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const seconds = parseFloat(process.argv[2] || '600');
const preset = process.argv[3] || path.join(HERE, '..', 'src', 'presets', 'xe100.json');
const TUBE = process.env.TUBE || 'hx-1-tube';
const STEP = parseFloat(process.env.STEP || '60');

const sim = buildSimFromFile(preset);
const dt = 0.1;
let nextPrint = 0;
console.log(`#   t(s)    P(bar)   L1/L2/L3 (%)        m1(kg)   u1(kJ/kg)  vRatio   Tsteam(C)`);
for (let i = 0; i < Math.round(seconds / dt); i++) {
  sim.state = sim.solver.advance(sim.state, dt).state;
  sim.state.pendingEvents = [];
  if (sim.state.time < nextPrint) continue;
  nextPrint += STEP;
  const node = sim.state.flowNodes.get(TUBE);
  if (!node?.otsg || !(node.fluid.mass > 0)) continue;
  const { ev } = evaluateOtsgSections(sim.state, TUBE, node, { exact: true });
  const s = ev.sections;
  const u1 = s[0].mass > 0 ? s[0].hBar - ev.P * s[0].vBar : NaN;
  console.log(`  ${sim.state.time.toFixed(1).padStart(6)}  ${(ev.P / 1e5).toFixed(3).padStart(8)}  ` +
    `${s.map(x => (100 * x.lengthFrac).toFixed(1).padStart(5)).join('/')}  ` +
    `${s[0].mass.toFixed(1).padStart(8)}  ${(u1 / 1e3).toFixed(1).padStart(9)}  ` +
    `${(ev.liquidProfile?.vRatio ?? 1).toFixed(5)}  ${(ev.TSteamOut - 273.15).toFixed(1).padStart(8)}`);
}
