/**
 * Scenario Details regression test.
 *
 * Covers the data side of the Scenario Details panel - the plant's scenario
 * name, its description, and the edits the panel performs on its scripted
 * events - by driving the same functions the panel drives, with no DOM:
 *
 *   - every action kind describes itself, naming components the way the UI
 *     does, and a kind this build does not know still says something
 *   - a named/described scenario survives deleting its last event (the block
 *     is only dropped when it holds nothing at all)
 *   - name and description ride through a save/load round trip
 *   - isScenarioEventPending tells a fired event from one still to come, so a
 *     retime knows whether the running plant has to be rescheduled
 *   - retiming keeps both lists in time order and carries the fired count
 *   - a retime onto a time already past is refused, and loses nothing
 *
 * Usage: npx tsx scripts/test-scenario-details.ts
 */

import {
  addPlantScenarioEvent, removePlantScenarioEvent, pruneEmptyScenario,
  isScenarioEventPending, scheduleScenarioEvent, unscheduleScenarioEvent,
  initScenarioState, fireDueScenarioEvents,
} from '../src/simulation/scenario';
import { describeScenarioAction, describeScenarioEvent } from '../src/simulation/scenario-describe';
import type { ScenarioAction, ScenarioEvent, ScenarioSpec } from '../src/simulation/scenario-types';
import { serializePlantDesign, deserializePlantDesign } from '../src/simulation/serialization';
import type { PlantState } from '../src/types';
import type { SimulationState } from '../src/simulation/types';

let failures = 0;
function check(label: string, ok: boolean, detail?: string): void {
  if (ok) {
    console.log(`  PASS  ${label}`);
  } else {
    failures++;
    console.error(`  FAIL  ${label}${detail ? ` - ${detail}` : ''}`);
  }
}

function event(time: number, message: string, actions: ScenarioAction[] = []): ScenarioEvent {
  return { time, message, actions };
}

function plantWith(scenario?: ScenarioSpec): PlantState {
  return {
    components: new Map(),
    connections: [],
    ...(scenario ? { scenario } : {}),
  } as unknown as PlantState;
}

// ---------------------------------------------------------------------------
console.log('\n--- every action kind says what it does ---');
// One of each kind in the union. The panel renders exactly these lines, so a
// new action kind that nobody worded shows up here as an empty or raw line.
const ALL: ScenarioAction[] = [
  { kind: 'pump', id: 'p1', running: false },
  { kind: 'pump', id: 'p1', running: true, speed: 0.5 },
  { kind: 'valve', id: 'v1', position: 1 },
  { kind: 'controller', id: 'c1', mode: 'manual', manualOutput: 0.25 },
  { kind: 'controller', id: 'c1', mode: 'auto' },
  { kind: 'turbine-governor', id: 'tg1', value: 0 },
  { kind: 'water-level', id: 'sea', surface: 12, over: 300 },
  { kind: 'burst', id: 'tank-1', area: 0.001, elevation: 2, openingHeight: 0.5 },
  { kind: 'burst', id: 'tank-1', fraction: 0.1 },
  { kind: 'shake', seconds: 30, amplitude: 12 },
  { kind: 'offsite-power', id: 'sw1', available: false },
  { kind: 'breaker', id: 'bk1', closed: true },
  { kind: 'diesel', id: 'dg1', running: true },
  { kind: 'generator-breaker', id: 'tg1', closed: false },
  { kind: 'turbine-trip', id: 'tg1' },
  { kind: 'scram', reason: 'loss of rod drive power' },
];
// The panel's lookup: a component's label, or the raw id when the plant has
// no such component (burst actions name flow nodes, not components).
const labels = new Map([['p1', 'RCP 1A'], ['v1', 'MSIV'], ['tank-1', 'Condensate Tank']]);
const label = (id: string) => labels.get(id) ?? id;

for (const a of ALL) {
  const line = describeScenarioAction(a, label);
  check(`${a.kind} describes itself: "${line}"`,
    line.length > 0 && !line.startsWith('Unknown action'), line);
}
check('a pump trip names the pump by its label',
  describeScenarioAction({ kind: 'pump', id: 'p1', running: false }, label) === 'Trip pump RCP 1A',
  describeScenarioAction({ kind: 'pump', id: 'p1', running: false }, label));
check('an unlabelled target falls back to its raw id',
  describeScenarioAction({ kind: 'diesel', id: 'dg1', running: true }, label).includes('dg1'));
check('a valve position reads as a percentage',
  describeScenarioAction({ kind: 'valve', id: 'v1', position: 0.125 }, label) ===
  'Set valve MSIV to 12.5% open',
  describeScenarioAction({ kind: 'valve', id: 'v1', position: 0.125 }, label));
check('a small break reads in cm2',
  describeScenarioAction({ kind: 'burst', id: 'tank-1', area: 0.001 }, label).includes('10 cm²'),
  describeScenarioAction({ kind: 'burst', id: 'tank-1', area: 0.001 }, label));
check('a big break reads in m2',
  describeScenarioAction({ kind: 'burst', id: 'tank-1', area: 2.5 }, label).includes('2.5 m²'),
  describeScenarioAction({ kind: 'burst', id: 'tank-1', area: 2.5 }, label));
// A scenario loaded from a file can carry a kind this build has never heard
// of; the panel has to show something rather than a blank line.
check('an unknown action kind still says something',
  describeScenarioAction({ kind: 'teleport', id: 'x' } as unknown as ScenarioAction, label)
    .startsWith('Unknown action'));
check('an event describes one line per action',
  describeScenarioEvent(event(10, 'trip', [ALL[0], ALL[2], ALL[15]]), label).length === 3);

// ---------------------------------------------------------------------------
console.log('\n--- a named scenario outlives its last event ---');
const named = plantWith({ name: 'SBO drill', description: 'Blackout at 400 s', events: [event(400, 'blackout')] });
removePlantScenarioEvent(named, event(400, 'blackout'));
check('the block survives, because it is named and described', !!named.scenario);
check('the name is still there', named.scenario?.name === 'SBO drill', named.scenario?.name);
check('and the events are gone', named.scenario?.events.length === 0);

const anonymous = plantWith({ events: [event(400, 'blackout')] });
removePlantScenarioEvent(anonymous, event(400, 'blackout'));
check('an unnamed block with nothing left in it is dropped', anonymous.scenario === undefined);

const cleared = plantWith({ name: 'x', events: [] });
delete cleared.scenario!.name;
pruneEmptyScenario(cleared);
check('clearing the last thing a block says drops the block', cleared.scenario === undefined);

const keepsEvents = plantWith({ events: [event(5, 'something')] });
pruneEmptyScenario(keepsEvents);
check('a block with events is never pruned', !!keepsEvents.scenario);

// ---------------------------------------------------------------------------
console.log('\n--- name and description survive a save/load round trip ---');
const designed = plantWith({
  name: 'Xe-100 SBO', description: 'Station blackout at t=400 s',
  events: [event(400, 'blackout', [{ kind: 'scram', reason: 'no rod drive power' }])],
});
const roundTripped = deserializePlantDesign(
  JSON.parse(JSON.stringify(serializePlantDesign(designed))));
check('the name comes back', roundTripped.scenario?.name === 'Xe-100 SBO', roundTripped.scenario?.name);
check('the description comes back', roundTripped.scenario?.description === 'Station blackout at t=400 s');
check('and so does the event', roundTripped.scenario?.events[0].time === 400);
check('a plant with no scenario still saves none',
  serializePlantDesign(plantWith()).scenario === undefined);

// ---------------------------------------------------------------------------
console.log('\n--- what the panel asks before it retimes an event ---');
// A bare state carrying only what the scenario functions touch. The real
// SimulationState is built by the factory from a whole plant; firing events
// needs components, so this covers the scheduling bookkeeping only.
function stateAt(time: number, events: ScenarioEvent[]): SimulationState {
  return { time, scenario: initScenarioState({ events }) } as unknown as SimulationState;
}
const early = event(100, 'first');
const late = event(900, 'second');
const sim = stateAt(500, [early, late]);
// Nothing has fired yet in this hand-made state: advance the counter the way
// a run would, by firing everything already due (neither event has actions).
fireDueScenarioEvents(sim);
check('the event already past counts as fired', sim.scenario!.fired === 1, String(sim.scenario!.fired));
check('a fired event is not pending', !isScenarioEventPending(sim, early));
check('an event still to come is pending', isScenarioEventPending(sim, late));
check('an event the running plant never had is not pending',
  !isScenarioEventPending(sim, event(950, 'never scheduled')));
check('no scenario at all means nothing is pending',
  !isScenarioEventPending({ time: 0 } as unknown as SimulationState, late));

// ---------------------------------------------------------------------------
console.log('\n--- retiming a pending event ---');
// Exactly what the panel does: unschedule the old, schedule the new, then
// mirror the change in the design list.
const retimedPlant = plantWith({ name: 'drill', events: [early, late] });
const moved = { ...late, time: 600 };
check('the old event is taken out of the running plant', unscheduleScenarioEvent(sim, late));
scheduleScenarioEvent(sim, moved);
retimedPlant.scenario!.events.splice(1, 1);
addPlantScenarioEvent(retimedPlant, moved);
check('the running list is still in time order',
  sim.scenario!.events.map(e => e.time).join(',') === '100,600',
  sim.scenario!.events.map(e => e.time).join(','));
check('the fired count is untouched - the fired event did not move',
  sim.scenario!.fired === 1, String(sim.scenario!.fired));
check('the design list matches',
  retimedPlant.scenario!.events.map(e => e.time).join(',') === '100,600',
  retimedPlant.scenario!.events.map(e => e.time).join(','));
check('the retimed event is pending at its new time', isScenarioEventPending(sim, moved));

// A retime onto a time already past is what the panel refuses up front. It
// must throw rather than fire late, and the event must still be there after.
let refused = false;
try {
  scheduleScenarioEvent(sim, { ...moved, time: 400 });
} catch {
  refused = true;
}
check('scheduling into the past is refused', refused);
check('and the list is unchanged by the refusal',
  sim.scenario!.events.map(e => e.time).join(',') === '100,600',
  sim.scenario!.events.map(e => e.time).join(','));

// ---------------------------------------------------------------------------
console.log('\n--- deleting by index, not by value ---');
// Two identical events: the panel splices the one the user pressed delete on,
// which is why it does not match by value the way removePlantScenarioEvent does.
const twins = plantWith({ events: [event(10, 'same'), event(10, 'same')] });
twins.scenario!.events.splice(1, 1);
pruneEmptyScenario(twins);
check('one of two identical events can be deleted', twins.scenario!.events.length === 1);

console.log(failures === 0
  ? '\n=== ALL PASS ===\n'
  : `\n=== ${failures} FAILURE(S) ===\n`);
process.exit(failures === 0 ? 0 : 1);
