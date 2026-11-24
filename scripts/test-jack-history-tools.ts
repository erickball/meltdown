/**
 * Jack's history tools: argument diagnostics.
 *
 * The model cannot see the arguments it emitted, so when a required array
 * argument arrives in the wrong shape (a JSON string instead of an array is
 * the usual slip - the Messages API does not validate tool input against
 * input_schema) the error has to say what actually arrived, or the model
 * retries the same call and then reports the tool as broken. These checks
 * pin that wording, plus the happy path they are the fallback for.
 *
 *   npx tsx scripts/test-jack-history-tools.ts
 */

import * as fs from 'fs';
import { test, assert, report } from './lib/sim-harness';
import { createSimulationFromPlant, setSimulationRandomSeed } from '../src/simulation';
import {
  execQueryHistory,
  execPlotHistory,
  execListStatePaths,
  type HistorySample,
} from '../src/jack/jack-history';
import type { PlantState, PlantComponent } from '../src/types';

// ============================================================================
// A two-sample history over a real simulation state
// ============================================================================

const data = JSON.parse(fs.readFileSync('scripts/tankburst.json', 'utf-8'));
const plant: PlantState = {
  components: new Map<string, PlantComponent>(data.components),
  connections: data.connections ?? [],
} as PlantState;
setSimulationRandomSeed(0);
const sim = createSimulationFromPlant(plant);

const history: HistorySample[] = [
  { time: 0, state: sim },
  { time: 1, state: sim },
];
const getHistory = () => history;

// A numeric path that really exists in this plant, found the way Jack would.
const roots = execListStatePaths({ path: 'flowNodes' }, sim) as {
  children: Array<{ key: string }>;
};
const nodeId = roots.children[0].key;
const goodPath = `flowNodes.${nodeId}.fluid.pressure`;

const errorOf = (r: unknown): string => {
  const e = r as { ok?: boolean; error?: string };
  assert(e.ok === false, `expected a failure, got ${JSON.stringify(r).slice(0, 120)}`);
  return e.error ?? '';
};

// ============================================================================
// query_history
// ============================================================================

test('query_history samples a real path', () => {
  const r = execQueryHistory({ paths: [goodPath] }, getHistory) as {
    series: Record<string, { values: number[] }>;
  };
  assert(r.series[goodPath].values.length === 2, 'two samples expected');
});

test('query_history names a stringified paths array', () => {
  const msg = errorOf(execQueryHistory({ paths: `["${goodPath}"]` }, getHistory));
  assert(msg.includes('as a string'), `should name the string: ${msg}`);
  assert(msg.includes('not as JSON text'), `should say what to send instead: ${msg}`);
});

test('query_history lists the arguments it did receive', () => {
  const msg = errorOf(execQueryHistory({ path: goodPath, maxPoints: 50 }, getHistory));
  assert(msg.includes('path, maxPoints'), `should list the arguments received: ${msg}`);
});

test('query_history rejects non-string path entries by position', () => {
  const msg = errorOf(execQueryHistory({ paths: [goodPath, { path: goodPath }] }, getHistory));
  assert(msg.includes('[1] object'), `should point at the bad entry: ${msg}`);
});

// ============================================================================
// plot_history (the diagnostics return before any rendering, so no DOM)
// ============================================================================

const noRecord = () => {};

test('plot_history names a stringified series array', () => {
  const msg = errorOf(
    execPlotHistory({ series: `[{"path":"${goodPath}"}]` }, getHistory, noRecord)
  );
  assert(msg.includes('series must be'), `should name the argument: ${msg}`);
  assert(msg.includes('as a string'), `should name the string: ${msg}`);
});

test('plot_history reports a missing series argument with the keys it got', () => {
  const msg = errorOf(execPlotHistory({ title: 'Pressure' }, getHistory, noRecord));
  assert(msg.includes('no series argument at all'), `should say it was absent: ${msg}`);
  assert(msg.includes('title'), `should list the arguments received: ${msg}`);
});

test('plot_history rejects bare path strings as series entries', () => {
  const msg = errorOf(execPlotHistory({ series: [goodPath] }, getHistory, noRecord));
  assert(msg.includes('[0] string'), `should point at the bad entry: ${msg}`);
  assert(msg.includes('"path"'), `should show the shape wanted: ${msg}`);
});

test('plot_history rejects a series entry whose path is missing', () => {
  const msg = errorOf(
    execPlotHistory({ series: [{ path: goodPath }, { label: 'x' }] }, getHistory, noRecord)
  );
  assert(msg.includes('[1] object whose path is empty'), `should name the entry: ${msg}`);
});

report("Jack's history tool arguments");
