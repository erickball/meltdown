/**
 * What the sections of a spent-fuel rack are doing while froth climbs them:
 * the froth level, the boiling rate and each section's wet share and duty.
 * probe-record.ts keeps the node states; these are worked out from them.
 *
 *   npx tsx scripts/probe-rack-quench.ts <plant.json> <snap.json> <seconds> [every=1] [tick=0.5] [t0 of fine rows] [t1]
 *
 * MAX_DT=<s> caps the solver's step. Between t0 and t1 every tick is printed.
 */
import * as fs from 'fs';
import { buildSimFromFile } from './lib/sim-harness';
import { deserializeSimulationState } from '../src/simulation/serialization';
import { rackSections } from '../src/simulation/rack-sections';
import { nodeLiquidLevel } from '../src/simulation';
import { nodeVoidProfile } from '../src/simulation/operators/phase-profile';
import { effectiveSurfaceAreas, getConvectionHeatRates } from '../src/simulation/operators/rate-operators';

const [plant, snap, seconds, every = '1', tick = '0.5', f0 = 'Infinity', f1 = 'Infinity'] = process.argv.slice(2);
const sim = buildSimFromFile(plant);
sim.state = deserializeSimulationState(JSON.parse(fs.readFileSync(snap, 'utf-8')));
const end = sim.state.time + +seconds;
let next = sim.state.time;
console.log('t | m t, P bar, still m, froth m | boiling kg/s | wet share by section | duty MW by section | clad K | flows kg/s');
while (sim.state.time < end - 1e-9) {
  const r = sim.solver.advance(sim.state, Math.min(+tick, end - sim.state.time));
  sim.state = r.state;
  const s = sim.state, t = s.time, fine = t >= +f0 && t <= +f1;
  if (t < next - 1e-9 && !fine) continue;
  next = t + +every;
  const n = s.flowNodes.get('pool')!, q = getConvectionHeatRates();
  const conns = s.convectionConnections.filter(c => c.risingGas);
  const wet = conns.map(c => effectiveSurfaceAreas(c, n).liquidArea / c.surfaceArea);
  const level = n.fluid.phase === 'two-phase' ? nodeVoidProfile(n).level : NaN;
  console.log(`${t.toFixed(2)} | ${(n.fluid.mass / 1e3).toFixed(2)} ${(n.fluid.pressure / 1e5).toFixed(3)} ${nodeLiquidLevel(n).toFixed(3)} ${level.toFixed(3)} | ` +
    `${(n.phaseTraffic?.boiling ?? NaN).toFixed(2)} | ${wet.map(w => w.toFixed(2)).join(' ')} | ` +
    `${conns.map(c => ((q.get(c.id) ?? NaN) / 1e6).toFixed(1)).join(' ')} | ` +
    `${rackSections(s, 'pool')!.clad.map(c => c.temperature.toFixed(0)).join(' ')} | ` +
    s.flowConnections.filter(c => c.fromNodeId === 'pool' || c.toNodeId === 'pool').map(c => `${c.id}=${c.massFlowRate.toFixed(2)}`).join(' '));
}
