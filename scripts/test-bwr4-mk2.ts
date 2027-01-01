/**
 * The BWR/4 Mark II preset starts at full power without tripping itself, and
 * shutting its steam lines lifts the first relief valves and nothing else.
 *
 * Usage: npx tsx scripts/test-bwr4-mk2.ts
 */
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { buildSimFromPlantJson, flowRate } from './lib/sim-harness';
import { applyScenarioAction } from '../src/simulation/scenario';
import { checkScramConditions } from '../src/simulation/operators';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const plant = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'src', 'presets', 'bwr4-mk2.json'), 'utf8'));
const say = console.log;
console.log = () => {};
const sim = buildSimFromPlantJson(plant);
const setpoints = plant.components.find((c: any) => c[0] === 'ctl-scram-1')[1].setpoints;

let failed = 0;
const check = (ok: boolean, what: string): void => { say(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const node = (id: string) => sim.state.flowNodes.get(id)!;
const bar = (id: string): number => node(id).fluid.pressure / 1e5;
const near = (value: number, want: number, share: number, what: string, unit: string): void =>
  check(Math.abs(value / want - 1) <= share, `${what} ${value.toFixed(1)} ${unit}, design ${want}`);
const step = (): void => {
  sim.state = sim.solver.advance(sim.state, 0.25).state;
  sim.state.pendingEvents = [];
};

let trip = '';
while (sim.state.time < 15 - 1e-6) {
  step();
  const scram = checkScramConditions(sim.state, setpoints);
  if (scram.shouldScram && !trip) trip = `${scram.reason} at ${sim.state.time.toFixed(1)} s`;
}
check(!trip, `no scram on the way to steady state ${trip}`);
near(sim.state.neutronics.power / 1e6, 3293, 0.06, 'core power', 'MW');
near(bar('rv-1'), 70.3, 0.01, 'dome pressure', 'bar');
near(flowRate(sim.state, 'cb-1', 'sep-1'), 12600, 0.05, 'core flow', 'kg/s');
near(flowRate(sim.state, 'jet-1', 'cb-1') / flowRate(sim.state, 'pipe-riser-1', 'jet-1') - 1, 1.94, 0.1, 'jet pump flow ratio', 'to 1');
check(bar('bui-1') < 1.1, `drywell at ${bar('bui-1').toFixed(3)} bar`);

// Isolation: the steam line valves throttle what goes to turbine and bypass alike
applyScenarioAction(sim.state, { kind: 'scram', reason: 'test' });
applyScenarioAction(sim.state, { kind: 'valve', id: 'val-msiv-1', position: 0 });
for (const id of ['recirc-pump-1', 'recirc-pump-2', 'fw-pump-1', 'fw-pump-2', 'cond-pump-1']) {
  applyScenarioAction(sim.state, { kind: 'pump', id, running: false });
}
for (const id of ['ctl-level-1', 'ctl-level-2', 'ctl-heater-1']) {
  applyScenarioAction(sim.state, { kind: 'controller', id, mode: 'manual', manualOutput: 0 });
}
const srv = (k: number): number => sim.state.components.valves.get(`val-srv-${k}`)!.position;
let peak = 0, lifted = 0, later = false;
const shut = sim.state.time;
while (sim.state.time < shut + 90 && !lifted) {
  step();
  peak = Math.max(peak, bar('rv-1'));
  if (srv(1) > 0.5) lifted = sim.state.time;
  later ||= srv(2) > 0 || srv(3) > 0;
}
check(lifted > 0, `the 1130 psig valves lift ${lifted ? `${(lifted - shut).toFixed(0)} s after isolation` : 'never'} (peak ${peak.toFixed(1)} bar)`);
check(!later, 'the higher groups stay shut');
check(Math.abs(flowRate(sim.state, 'val-msiv-1', 'pipe-steam-2') || 0) < 1, 'nothing passes the shut steam line valves');
check(sim.state.neutronics.reactivity < -0.05, `shut down by ${(-sim.state.neutronics.reactivity).toFixed(3)}`);

process.exit(failed ? 1 : 0);
