/**
 * Flood an OTSG's tubes and watch them go water-solid.
 *
 *   npx tsx scripts/probe-otsg-flood.ts [seconds=400] [tripTime=20] [snapOut.json]
 *
 * The Xe-100 with its turbine shut and its feed pump forced on: nothing leaves
 * the boiler but what the relief valve passes, and the feed keeps coming. The
 * tubes fill in ~130 s and then sit water-solid against the relief setpoint -
 * 99% economizer, a few tens of kilograms of low-quality leftovers above it -
 * which is the state where a pressure rise used to recruit every drop of the
 * leftovers' liquid and strand their vapour (the partition then "needed more
 * than 220 bar to pack"; see condenseOntoSlug in otsg.ts).
 *
 * Prints one line per 5 s for each bundle: mass, published pressure, the
 * economizer ledger, and the solved sections. If the plant throws, the state
 * before the failing tick is written to snapOut (when given) so it can be
 * read with probe-otsg-ledger-state.ts or continued with probe-record.ts
 * --from. TRIP=sbo runs the station blackout instead (the tubes blow down
 * rather than fill - the other direction of the same boundary move).
 */
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { buildSimFromFile } from './lib/sim-harness';
import { applyScenarioAction } from '../src/simulation/scenario';
import type { ScenarioAction } from '../src/simulation/scenario-types';
import { serializeSimulationState } from '../src/simulation/serialization';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const seconds = parseFloat(process.argv[2] || '400');
const tripTime = parseFloat(process.argv[3] || '20');
const snapOut = process.argv[4];
const TRIP = (process.env.TRIP || 'flood').toLowerCase();
const preset = path.join(HERE, '..', 'src', 'presets', 'xe100.json');
const TUBES = (process.env.TUBES || 'hx-1-tube,hx-1-tube-b2').split(',');

const ACTIONS: Record<string, ScenarioAction[]> = {
  // Turbine shut, feed loop held wide open.
  flood: [
    { kind: 'controller', id: 'ctl-msp-1', mode: 'manual', manualOutput: 0.02 },
    { kind: 'turbine-governor', id: 'turbine-1', value: 0.02 },
    { kind: 'controller', id: 'ctl-fw-1', mode: 'manual', manualOutput: 1 },
    { kind: 'controller', id: 'ctl-fw-2', mode: 'manual', manualOutput: 1 },
  ],
  sbo: [
    { kind: 'pump', id: 'pump-1a', running: false, speed: 0 }, { kind: 'pump', id: 'pump-1b', running: false, speed: 0 },
    { kind: 'pump', id: 'fw-pump-1', running: false, speed: 0 },
    { kind: 'pump', id: 'fw-pump-2', running: false, speed: 0 },
    { kind: 'pump', id: 'cond-pump-1', running: false, speed: 0 },
    { kind: 'controller', id: 'ctl-fw-1', mode: 'manual', manualOutput: 0 },
    { kind: 'controller', id: 'ctl-fw-2', mode: 'manual', manualOutput: 0 },
    { kind: 'controller', id: 'ctl-msp-1', mode: 'manual', manualOutput: 0.02 },
    { kind: 'turbine-governor', id: 'turbine-1', value: 0.02 },
    { kind: 'valve', id: 'val-bleed-1', position: 0 },
    { kind: 'controller', id: 'ctl-fwh-1', mode: 'manual', manualOutput: 0 },
  ],
};
if (!ACTIONS[TRIP]) {
  console.error(`TRIP must be one of ${Object.keys(ACTIONS).join(', ')}`);
  process.exit(2);
}

const sim = buildSimFromFile(preset);
let tripped = false;
let lastLog = -Infinity;
let PMax = 0, PMaxAt = 0;
const TICK = 0.1;
for (let i = 0; i < Math.round(seconds / TICK); i++) {
  if (!tripped && sim.state.time >= tripTime) {
    for (const a of ACTIONS[TRIP]) applyScenarioAction(sim.state, a);
    tripped = true;
    console.log(`--- t=${sim.state.time.toFixed(1)} s: ${TRIP} ---`);
  }
  const before = snapOut ? serializeSimulationState(sim.state) : undefined;
  try {
    sim.state = sim.solver.advance(sim.state, TICK).state;
  } catch (e) {
    console.log(`!! threw after t=${sim.state.time.toFixed(2)} s: ${(e as Error).message}`);
    if (snapOut) {
      fs.writeFileSync(snapOut, JSON.stringify(before));
      console.log(`state before the failing tick written to ${snapOut}`);
    }
    process.exit(1);
  }
  sim.state.pendingEvents = [];
  for (const id of TUBES) {
    const node = sim.state.flowNodes.get(id);
    if (node && node.fluid.pressure > PMax) { PMax = node.fluid.pressure; PMaxAt = sim.state.time; }
  }
  if (sim.state.time - lastLog < 5) continue;
  lastLog = sim.state.time;
  for (const id of TUBES) {
    const node: any = sim.state.flowNodes.get(id);
    if (!node?.otsg) continue;
    const c = node.otsg, ev = c.partitionCache?.ev;
    console.log(`t=${sim.state.time.toFixed(1)} ${id} m=${node.fluid.mass.toFixed(1)} kg ` +
      `(${(node.fluid.mass / node.volume).toFixed(0)} kg/m3) P=${(node.fluid.pressure / 1e5).toFixed(2)} bar ` +
      `ledger m1=${c.m1.toFixed(1)} u1=${c.m1 > 0 ? (c.U1 / c.m1 / 1e3).toFixed(0) : '-'} ` +
      `top=${c.uFRef !== undefined ? (c.uFRef / 1e3).toFixed(0) : '-'} kJ/kg ` +
      `${ev ? `${ev.regime} sections ${ev.sections.map((s: any) => s.mass.toFixed(1)).join('/')} kg` : ''}`);
  }
}
console.log(`done at t=${sim.state.time.toFixed(1)} s; highest tube pressure ${(PMax / 1e5).toFixed(1)} bar at t=${PMaxAt.toFixed(1)} s`);
