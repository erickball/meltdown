/**
 * Trip logic (src/simulation/trip-logic.ts), on the two-loop PWR test plant:
 *
 *  - it acts once when a condition comes in, again when it or another one does, and not in between
 *  - a delay starts over when the conditions clear; permissives hold it back; so do INHIBIT and no power
 *  - a scram cannot be reset while its cause stands
 *  - it opens a PORV, starts a pump, and takes a controller in and out of automatic
 *  - it survives copying and saving, and a cabinet that could not work is refused when it is built
 *  - its dialog gives back what it was given
 *
 * Also what the preset that uses it needed: insulation, and water that hangs in a vent line.
 *
 * Usage: npx tsx scripts/test-trip-logic.ts
 */
import * as fs from 'fs';
import { buildSimFromPlantJson } from './lib/sim-harness';
import { TripLogicOperator, describeTripCondition, tripLogicProblem, tripStatus, type TripLogicConfig } from '../src/simulation/trip-logic';
import { applyScenarioAction } from '../src/simulation/scenario';
import { serializeSimulationState, deserializeSimulationState } from '../src/simulation/serialization';
import { ConstructionManager } from '../src/construction/construction-manager';
import { auditComponentEditSync } from '../src/construction/component-config';
import type { SimulationState } from '../src/simulation';

const say = console.log;
console.log = console.warn = () => {};
let failed = 0;
const check = (ok: boolean, what: string): void => { say(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const throws = (make: () => unknown, pattern: RegExp): boolean => {
  try { make(); } catch (e) { return pattern.test((e as Error).message); }
  return false;
};

const plant = (): any => JSON.parse(fs.readFileSync('scripts/test-plants/two-loop-pwr.json', 'utf-8'));
const bare = buildSimFromPlantJson(plant());
const PUMP = [...bare.state.components.pumps.keys()][0], LOOP = [...bare.state.components.controllers.values()].find(c => c.actuator.kind !== 'control-rods')!.id;
const pressure = { kind: 'node-pressure', targetId: 'rv-1' } as const, temperature = { kind: 'node-temperature', targetId: 'rv-1' } as const;

const build = (trip: TripLogicConfig): SimulationState => {
  const p = plant();
  p.components.push(['trip-1', { id: 'trip-1', type: 'controller', controllerType: 'trip', label: 'Safety', position: { x: 90, y: 90 }, rotation: 0, elevation: 0, width: 1, height: 2, ports: [], trip }]);
  return buildSimFromPlantJson(p).state;
};
const op = new TripLogicOperator();
/** The plant one second on, at this pressure (bar) and temperature (K) in the vessel. */
const second = (s: SimulationState, bar: number, T = 560): SimulationState => {
  const f = s.flowNodes.get('rv-1')!.fluid;
  f.pressure = bar * 1e5;
  f.temperature = T;
  s.time += 1;
  s.pendingEvents = [];
  return op.applyConstraints(s, 1);
};
const acted = (s: SimulationState): number => (s.pendingEvents ?? []).filter(e => e.type === 'trip').length;

const stop: TripLogicConfig = { conditions: [{ sensor: pressure, below: 100e5 }, { sensor: temperature, above: 600 }], actions: [{ kind: 'pump', id: PUMP, running: false }, { kind: 'controller', id: LOOP, mode: 'manual', manualOutput: 0 }] };
let s = second(build(stop), 150);
const pump = (): any => s.components.pumps.get(PUMP), trip = (): any => s.components.trips!.get('trip-1');
check(pump().running && acted(s) === 0 && tripStatus(trip()).text === 'ARMED', 'it does nothing while its conditions are not met');
const before = s;
s = second(s, 90);
check(!pump().running && acted(s) === 1 && s.components.controllers.get(LOOP)!.mode === 'manual', 'it stops a pump and takes a controller in hand when one is');
check(before.components.pumps.get(PUMP)!.running && !before.components.trips!.get('trip-1')!.lastTrip, 'the state it was given is left as it was');
pump().running = true;
s = second(s, 90);
check(pump().running && acted(s) === 0, 'the operator may undo it, and it does not fight them');
s = second(s, 90, 620);
check(!pump().running && acted(s) === 1, 'another condition coming in trips it again');
pump().running = true;
s = second(second(s, 150), 90);
check(!pump().running && acted(s) === 1, 'so does the first, cleared and back');
const copy = deserializeSimulationState(serializeSimulationState(s) as any);
check(JSON.stringify(copy.components.trips?.get('trip-1')) === JSON.stringify(trip()), 'a saved plant keeps its trip logic');

s = build({ ...stop, conditions: [stop.conditions[0], { sensor: temperature, above: 500, permissive: true }], delay: 3 });
s = second(second(second(s, 90), 90), 90);
check(pump().running && /TRIPS IN 1 s/.test(tripStatus(trip()).text), `its timer runs: ${tripStatus(trip()).text}`);
s = second(second(second(second(s, 150), 90), 90), 90);
check(pump().running, 'and starts over when the conditions clear');
check(!second(s, 90).components.pumps.get(PUMP)!.running, 'it acts when the time is up');
s = build({ ...stop, conditions: [stop.conditions[0], { sensor: temperature, above: 600, permissive: true }] });
s = second(s, 90);
check(pump().running && acted(s) === 0, 'a permissive that is not met holds it back');
check(!second(s, 90, 620).components.pumps.get(PUMP)!.running, 'and lets it go once it is');
for (const [what, set] of [['inhibited', (t: any) => { t.mode = 'manual'; }], ['without power', (t: any) => { t.powered = false; }]] as const) {
  s = build(stop);
  set(trip());
  check(second(s, 90).components.pumps.get(PUMP)!.running, `${what} it does nothing`);
}

s = second(build({ conditions: [stop.conditions[0]], actions: [{ kind: 'scram', reason: 'trip logic' }] }), 90);
check(s.neutronics.scrammed && /Safety/.test(s.neutronics.scramReason ?? ''), `it scrams the reactor: ${s.neutronics.scramReason}`);
s.neutronics.scrammed = false;
check(second(s, 90).neutronics.scrammed, 'and again if that is reset while the cause stands');

check(throws(() => build({ ...stop, actions: [{ kind: 'pump', id: 'nowhere', running: true }] }), /no pump 'nowhere'/), 'a cabinet that starts a pump that is not there is refused');
check(throws(() => build({ ...stop, conditions: [{ sensor: { kind: 'node-pressure', targetId: 'nowhere' }, above: 1 }] }), /nowhere/), 'and one that measures where there is nothing');
check(!!tripLogicProblem({ conditions: [{ sensor: pressure, above: 1, permissive: true }], actions: stop.actions }) && !!tripLogicProblem({ conditions: stop.conditions, actions: [] })
  && !!tripLogicProblem({ conditions: [{ sensor: pressure, above: NaN }], actions: stop.actions }) && !tripLogicProblem(stop), 'the dialog can say what is wrong with one');

const either = { op: 'max', inputs: [{ kind: 'pump-speed', targetId: 'A' }, { kind: 'pump-speed', targetId: 'B' }] } as const;
const words = [describeTripCondition({ sensor: either as any, above: 0.5 }, i => i), describeTripCondition({ sensor: either as any, below: 0.5 }, i => i)];
check(words[0] === 'any of A, B: speed above 50%' && words[1] === 'all of A, B: speed below 50%', `the highest of several reads as: ${words.join('; ')}`);

// --- A valve that opens by itself on pressure ---------------------------------------
const bwr = buildSimFromPlantJson(JSON.parse(fs.readFileSync('src/presets/bwr4-mk2.json', 'utf-8')));
applyScenarioAction(bwr.state, { kind: 'valve', id: 'val-srv-2', position: 1 });
for (let k = 0; k < 4; k++) bwr.state = bwr.solver.advance(bwr.state, 0.25).state;
check(bwr.state.components.valves.get('val-srv-2')!.position > 0.5, 'a relief valve ordered open opens, and stays open below its setpoint');

// --- The dialog ----------------------------------------------------------------------
const yard = { components: new Map(), connections: [], simTime: 0, simSpeed: 1, isPaused: true } as any;
const manager = new ConstructionManager(yard);
const form = { name: 'ECCS', nqa1: true, ...stop, delay: 5 };
const id = manager.createComponent({ type: 'trip-logic', name: 'ECCS', position: { x: 0, y: 0 }, properties: form })!;
const made = yard.components.get(id);
check(auditComponentEditSync(made, form).length === 0, 'the dialog reads back what it made');
const edited = { ...form, delay: 7, conditions: [stop.conditions[1]], actions: [stop.actions[0]] };
manager.updateComponent(id, edited);
check(auditComponentEditSync(made, edited).length === 0 && made.trip.delay === 7 && made.trip.conditions.length === 1, 'and what it was edited to');

// --- Insulation ------------------------------------------------------------------------
const tank = (name: string, more: object): any => [name, { id: name, type: 'tank', label: name, position: { x: 0, y: 0 }, rotation: 0, elevation: 0, width: 4, height: 6, wallThickness: 0.02, pressureRating: 20, fillLevel: 0, ports: [], ...more }];
const hot = { temperature: 450, pressure: 3e5, phase: 'vapor', quality: 1, flowRate: 0 };
const outer = (insulationThickness?: number): number | undefined =>
  buildSimFromPlantJson({ components: [tank('tank-1', { fluid: hot, ...(insulationThickness ? { insulationThickness } : {}) })], connections: [] } as any)
    .state.convectionConnections.find(c => c.id === 'convection-tank-1-wall-outer')!.seriesResistance;
check(outer() === undefined && Math.abs(outer(0.09)! - 1.5) < 1e-9, 'insulation stands between a wall and its room, and is not there unless asked for');

// --- Water hanging in a vent line ------------------------------------------------------
// A dry room over a pool, joined by a pipe that ends under the water, the room cooling: the
// water stands a little higher in the pipe, and none of it is lifted ten metres into the room.
const vent = buildSimFromPlantJson({
  components: [
    tank('room-1', { elevation: 12, width: 12, height: 10, fluid: { temperature: 330, pressure: 3000, phase: 'vapor', quality: 1, flowRate: 0 }, initialNcg: { N2: 0.983 }, ports: [{ id: 'room-1-v', position: { x: 0, y: 5 }, direction: 'both' }] }),
    tank('pool-1', { width: 12, height: 10, fillLevel: 0.5, fluid: { temperature: 308, pressure: 5600, phase: 'two-phase', quality: 0, flowRate: 0 }, initialNcg: { N2: 0.957 }, ports: [{ id: 'pool-1-v', position: { x: 0, y: 2 }, direction: 'both' }] }),
  ],
  connections: [{ fromComponentId: 'room-1', fromPortId: 'room-1-v', toComponentId: 'pool-1', toPortId: 'pool-1-v', fromElevation: 0.5, toElevation: 2, flowArea: 5, length: 12, resistanceCoeff: 2 }],
} as any);
const room = (): any => vent.state.flowNodes.get('room-1')!;
const water = room().fluid.mass, from = room().fluid.pressure;
while (vent.state.time < 40) {
  for (const wall of vent.state.thermalNodes.values()) if (wall.id.startsWith('room-1')) wall.temperature = 285;
  vent.state = vent.solver.advance(vent.state, 0.25).state;
}
check(room().fluid.pressure < from - 1000 && Math.abs(room().fluid.mass - water) < 0.5,
  `a room over a pool falls ${((from - room().fluid.pressure) / 1e3).toFixed(1)} kPa and draws up ${(room().fluid.mass - water).toFixed(2)} kg of it`);

process.exit(failed ? 1 : 0);
