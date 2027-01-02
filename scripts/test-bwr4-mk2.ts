/**
 * The BWR/4 Mark II preset starts at full power without tripping itself. Left to
 * its logic, it rides out a steam line isolation on HPCI and RCIC and starts its
 * low-pressure pumps on a broken recirculation line. With the logic inhibited,
 * shutting the steam lines lifts the first relief valves and nothing else.
 *
 * Usage: npx tsx scripts/test-bwr4-mk2.ts
 */
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { buildSimFromPlantJson, flowRate } from './lib/sim-harness';
import { nodeLiquidLevel } from '../src/simulation/operators/control-system';
import { applyScenarioAction } from '../src/simulation/scenario';
import { checkScramConditions } from '../src/simulation/operators';
import { cloneSimulationState } from '../src/simulation/solver';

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
// (it is still settling: at any one moment power can be 150 MW off for 0.1% more or less fuel)
const lately: number[] = [];
while (sim.state.time < 15 - 1e-6) {
  step();
  if (sim.state.time > 10) lately.push(sim.state.neutronics.power / 1e6);
  const scram = checkScramConditions(sim.state, setpoints);
  if (scram.shouldScram && !trip) trip = `${scram.reason} at ${sim.state.time.toFixed(1)} s`;
}
check(!trip, `no scram on the way to steady state ${trip}`);
near(lately.reduce((a, b) => a + b) / lately.length, 3293, 0.06, 'core power over the last 5 s', 'MW');
near(bar('rv-1'), 70.3, 0.01, 'dome pressure', 'bar');
near(flowRate(sim.state, 'cb-1', 'sep-1'), 12600, 0.05, 'core flow', 'kg/s');
near(flowRate(sim.state, 'jet-1', 'cb-1') / flowRate(sim.state, 'pipe-riser-1', 'jet-1') - 1, 1.94, 0.1, 'jet pump flow ratio', 'to 1');
check(bar('bui-1') < 1.1, `drywell at ${bar('bui-1').toFixed(3)} bar`);

const steady = cloneSimulationState(sim.state);
check([...sim.state.components.trips!.values()].every(t => !t.lastTrip), 'none of the trip logic has acted');
const acted = (id: string): number | undefined => sim.state.components.trips!.get(id)!.lastTrip?.time;
const running = (id: string): boolean => sim.state.components.pumps.get(id)!.running;

// The steam lines shut, and nobody touches anything
applyScenarioAction(sim.state, { kind: 'valve', id: 'val-msiv-1', position: 0 });
while (sim.state.time < 50) step();
check(sim.state.neutronics.scrammed && acted('ctl-trip-1')! < 25, `isolation scrams the reactor: ${sim.state.neutronics.scramReason}`);
check(acted('ctl-start-1')! > 15 && acted('ctl-start-2')! > 15 && !running('recirc-pump-1'), 'HPCI and RCIC start on Level 2, and the recirculation pumps trip');
check(nodeLiquidLevel(node('rv-1')) > 13.72, `the level is back over Level 3, at ${nodeLiquidLevel(node('rv-1')).toFixed(1)} m`);
check(!acted('ctl-start-3') && !acted('ctl-ads-1') && !running('cs-pump-1'), 'core spray, LPCI and ADS are not called on');
check(bar('bui-1') > 1.0 && bar('bui-1') < 1.03, `drywell at ${bar('bui-1').toFixed(3)} bar`);

// A recirculation suction line broken
sim.state = cloneSimulationState(steady);
applyScenarioAction(sim.state, { kind: 'valve', id: 'val-break-1', position: 1 });
while (sim.state.time < 16) step();
check(sim.state.neutronics.scrammed && !!acted('ctl-start-1') && !!acted('ctl-start-3'), `a break scrams it and starts HPCI, core spray and LPCI on ${sim.state.components.trips!.get('ctl-start-1')!.lastTrip?.cause}`);
while (sim.state.time < 28) step();
check(['cs-pump-1', 'cs-pump-2', 'lpci-pump-1', 'lpci-pump-2'].every(running), 'core spray and LPCI are running');
check(sim.state.components.valves.get('val-msiv-1')!.position === 0, 'the steam lines are shut on Level 1');
check(!acted('ctl-ads-1') && sim.state.components.trips!.get('ctl-ads-1')!.standing! > 1, 'the ADS timer is running');

// By hand, all logic inhibited
sim.state = cloneSimulationState(steady);
for (const id of sim.state.components.trips!.keys()) applyScenarioAction(sim.state, { kind: 'controller', id, mode: 'manual' });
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
