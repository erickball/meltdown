/**
 * Water on the ground survives being saved (2026-12-24).
 *
 * SimulationState.surfaceWater holds two Maps, which JSON writes as {}, and
 * the ground model holds typed arrays, which JSON writes as objects with no
 * length. A saved state used to lose every puddle, and could not be stepped.
 *
 * A pump pours a real puddle into a hollow while the sea is part-way up a
 * scripted surge. The state then goes through each route a state takes out of
 * the app and back, and must come back equal field by field AND run on
 * exactly as the original does: soaking in, spilling and rising the same.
 *
 *   npx tsx scripts/test-save-standing-water.ts
 */
import { test, assert, report, buildSimFromPlantJson, run, type Sim } from './lib/sim-harness';
import { cloneSimulationState } from '../src/simulation/solver';
import {
  serializeSimulationState, deserializeSimulationState, serializePlantDesign, deserializePlantDesign,
} from '../src/simulation/serialization';
import {
  createSimulationFromPlant, captureResumeSnapshot, transplantSimulationState,
} from '../src/simulation';
import { cellAt } from '../src/simulation/terrain';
import { saturationPressure } from '../src/simulation/water-properties';
import { StateHistory } from '../src/game/state-history';
import { writeHistoryBundle, checkHistoryBundle, restoreSnapshot } from '../src/game/history-bundle';
import { buildCarBundle, decodeCarBundle } from '../src/jack/jack-car-bundle';
import type { SimulationState } from '../src/simulation/types';

/** First place two states differ, by value and by type of container; null when equal. */
function difference(a: unknown, b: unknown, path = 'state'): string | null {
  if (a === b || (Number.isNaN(a) && Number.isNaN(b))) return null;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return `${path}: ${String(a)} became ${String(b)}`;
  }
  if (a!.constructor !== b!.constructor) return `${path}: ${a!.constructor.name} became ${b!.constructor.name}`;
  if (a instanceof Map && b instanceof Map) {
    for (const k of new Set([...a.keys(), ...b.keys()])) {
      const d = difference(a.get(k), b.get(k), `${path}<${String(k)}>`);
      if (d) return d;
    }
    return null;
  }
  const x = a as Record<string, unknown>, y = b as Record<string, unknown>;
  for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) {
    const d = difference(x[k], y[k], `${path}.${k}`);
    if (d) return d;
  }
  return null;
}

// Hilltop, a hollow whose lip is at 3 m, a shore, and the sea
const ROWS = 3;
const heights = Array.from({ length: ROWS }, () => [6, 1, 3, 0.5, -1.5, -3]).flat();
const T = 288.15;
const design = () => ({
  terrain: {
    origin: { x: 0, y: 0 }, cellSize: 10, cols: 6, rows: ROWS, heights, infiltration: 1e-5,
    waters: [{ id: 'sea', seed: { x: 50, y: 10 }, surface: 0 }],
  },
  electrical: { enabled: true },
  components: [
    ['src', {
      id: 'src', type: 'tank', label: 'src', position: { x: 0, y: 10 }, rotation: 0,
      elevation: 0, height: 6, width: 4, fillLevel: 0.5, pressureRating: 2,
      fluid: { temperature: T, pressure: saturationPressure(T), phase: 'two-phase', quality: 1e-4, flowRate: 0 },
      initialNcg: { N2: 0.79, O2: 0.21 },
      ports: [{ id: 'src-bottom', position: { x: 0, y: 3 }, direction: 'both' }],
    }],
    ['pmp', {
      id: 'pmp', type: 'pump', label: 'pmp', position: { x: 10, y: 10 }, rotation: 0, elevation: 0,
      diameter: 0.34, orientation: 'left-right', running: true, speed: 1, ratedFlow: 100, ratedHead: 15,
      pumpType: 'centrifugal', pressureRating: 16, powerSupplyId: 'mcc',
      ports: [
        { id: 'pmp-inlet', position: { x: 0, y: 0.55 }, direction: 'in' },
        { id: 'pmp-outlet', position: { x: 0.5, y: 0.12 }, direction: 'out' },
      ],
      fluid: { temperature: T, pressure: 101325, phase: 'liquid', quality: 0, flowRate: 0 },
    }],
    ['sy', { id: 'sy', type: 'switchyard', label: 'Switchyard', position: { x: 0, y: 0 }, rotation: 0, elevation: 0,
      width: 2, height: 2, ports: [], transmissionVoltage: 345, transformerRating: 100 }],
    ['tr', { id: 'tr', type: 'transformer', label: 'XFMR', position: { x: 0, y: 5 }, rotation: 0, elevation: 0,
      width: 2, height: 2, ports: [], ratingMVA: 2, primaryVoltage: 345000, secondaryVoltage: 480, powerSupplyId: 'sy' }],
    ['mcc', { id: 'mcc', type: 'bus', label: 'MCC', position: { x: 5, y: 5 }, rotation: 0, elevation: 0,
      width: 2, height: 2, ports: [], voltage: 480, dc: false, powerSupplyId: 'tr' }],
  ] as never,
  connections: [{
    fromComponentId: 'src', fromPortId: 'src-bottom', toComponentId: 'pmp', toPortId: 'pmp-inlet',
    fromElevation: 0, toElevation: 0.34 * 1.3 * 2.2 / 2 - 0.55, flowArea: 0.03, length: 25,
  }] as never,
});
const plantOf = () => deserializePlantDesign(design() as unknown as Record<string, unknown>);

// --------------------------------------------------------------- a real run
const live = buildSimFromPlantJson(design());
const hollow = live.state.terrain!.basinOf[cellAt(live.state.terrain!.spec, { x: 10, y: 10 })];
live.state.components.pumps.get('pmp')!.running = true;
run(live, 15, 0.05);
Object.assign(live.state.surfaceWater!.bodies.get('sea')!, { from: 0, to: 2, t0: live.state.time, over: 60 });
run(live, 15, 0.05);
const saved = cloneSimulationState(live.state);
const puddle = saved.surfaceWater!.volumes.get(hollow) ?? 0;
const sea = saved.surfaceWater!.bodies.get('sea')!.surface;
console.log(`saved at t=${saved.time.toFixed(1)} s: puddle ${puddle.toFixed(2)} m3 in the hollow, sea at ${sea.toFixed(2)} m`);

/** Run a state on for 10 s in a solver of its own. */
function runOn(state: SimulationState): SimulationState {
  const sim: Sim = buildSimFromPlantJson(design());
  sim.state = cloneSimulationState(state);
  return run(sim, 10, 0.05);
}
const expected = runOn(saved);

function checkSame(back: SimulationState): void {
  const d = difference(saved, back);
  assert(d === null, `the state came back different - ${d}`);
  const after = difference(expected, runOn(back));
  assert(after === null, `the state ran on differently - ${after}`);
}

test('The state being saved really has water standing in it', () => {
  assert(puddle > 0.5, `the pump should have poured a puddle, got ${puddle} m3`);
  assert(Number.isFinite(saved.terrain!.basins[hollow].spillHeight), 'the hollow has a lip to spill over');
  assert(sea > 0.1 && sea < 1.9, `the sea should be part-way up its surge, got ${sea} m`);
  assert(expected.surfaceWater!.bodies.get('sea')!.surface > sea, 'the surge goes on after the save');
  assert(saved.electrical!.elements.mcc.ratingW === Infinity, 'the bus has no rating of its own');
});

test('Save and load (browser saves, exported files, probe snapshots)', () => {
  checkSame(deserializeSimulationState(JSON.parse(JSON.stringify(serializeSimulationState(saved)))));
});

test('Exported run history', () => {
  const history = new StateHistory();
  history.recordSnapshot(saved, 0, 'initial', undefined, serializePlantDesign(plantOf()));
  const text = [...writeHistoryBundle(history.exportForSave())].join('');
  checkSame(restoreSnapshot(checkHistoryBundle(JSON.parse(text)), 0).state);
});

const history = new StateHistory();
history.recordSnapshot(saved, 0, 'initial', undefined, serializePlantDesign(plantOf()));
const car = await decodeCarBundle((await buildCarBundle({
  build: 'test', mode: 'simulation', plant: plantOf(), simState: saved, history: history.exportForSave(),
}, 200_000_000)).base64);

test('Bug-report bundle: the reported state and its history', () => {
  checkSame(car.simState);
  assert(car.history!.snapshots.length === 1, 'the snapshot travelled');
  checkSame(car.history!.snapshots[0].state);
});

test('Loaded, then through construction mode and back', () => {
  const back = deserializeSimulationState(JSON.parse(JSON.stringify(serializeSimulationState(saved))));
  const plant = plantOf();
  const snap = captureResumeSnapshot(back, plant);
  const fresh = createSimulationFromPlant(plant);
  transplantSimulationState(fresh, snap, plant);
  const d = difference(saved.surfaceWater, fresh.surfaceWater, 'surfaceWater');
  assert(d === null, `the water came back different - ${d}`);
});

/** What a build before 2026-12-24 wrote for the same state. */
function oldSave(): Record<string, unknown> {
  const data = serializeSimulationState(saved) as Record<string, unknown>;
  return JSON.parse(JSON.stringify({ ...data, terrain: saved.terrain, surfaceWater: saved.surfaceWater }));
}

test('An older save, which lost its water, opens with a warning and runs', () => {
  const old = oldSave();
  assert(JSON.stringify(old.surfaceWater) === '{"volumes":{},"bodies":{}}', 'this is the old format');
  const losses: string[] = [];
  const back = deserializeSimulationState(old, m => losses.push(m));
  console.log(`    "${losses[0]}"`);
  assert(losses.length === 1 && /lost/.test(losses[0]) && /sea/.test(losses[0]), 'the loss is reported once, naming the sea');
  assert(back.surfaceWater!.volumes.size === 0, 'the ground starts dry');
  assert(back.surfaceWater!.bodies.get('sea')!.surface === 0, 'the sea is at its design level');
  const d = difference(saved.terrain, back.terrain, 'terrain');
  assert(d === null, `the ground model is rebuilt whole - ${d}`);
  const after = runOn(back);
  assert((after.surfaceWater!.volumes.get(hollow) ?? 0) > 0, 'the pump goes on pouring into the hollow');
});

test('Surface water in no known format is refused', () => {
  const bad = oldSave();
  bad.surfaceWater = { volumes: { 1: 5 }, bodies: {} };
  let message = '';
  try { deserializeSimulationState(bad, () => {}); } catch (e) { message = String(e); }
  assert(/no format this build knows/.test(message), `it should throw, got '${message}'`);
});

report('Saving standing water');
