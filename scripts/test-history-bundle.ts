/**
 * The run-history bundle round-trips without loss.
 *
 * What matters is that a state taken out of a bundle is the SAME state that
 * went in: the bundle exists so a transient does not have to be re-run, and a
 * snapshot that came back subtly different would be analyzed as if it were the
 * real run. So the central check is byte-equality of the serialized form, on a
 * real plant with two-phase nodes, NCG, and a plant rebuild in the middle.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { buildSimFromFile } from './lib/sim-harness';
import { StateHistory } from '../src/game/state-history';
import {
  writeHistoryBundle, checkHistoryBundle, restoreSnapshot, selectSnapshots,
  nearestSnapshotIndex, designForSnapshot, estimateBundleBytes,
  restoreBundleSnapshot, HISTORY_BUNDLE_VERSION,
} from '../src/game/history-bundle';
import { readEnvelope, streamHeads, streamSnapshots, readSnapshotAt } from './lib/bundle-stream';
import { serializeSimulationState, serializePlantDesign, deserializePlantDesign } from '../src/simulation/serialization';

let failures = 0;
const check = (ok: boolean, what: string, detail = ''): void => {
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${what}${ok || !detail ? '' : ` - ${detail}`}`);
  if (!ok) failures++;
};

// --------------------------------------------------------------- a real run
const PRESET = 'src/presets/xe100-sbo.json';
const sim = buildSimFromFile(PRESET);
const design = serializePlantDesign(deserializePlantDesign(
  JSON.parse(fs.readFileSync(PRESET, 'utf-8'))
));

const history = new StateHistory();
const flowRates = new Map([['flow-a', { dMass: 1.5, dEnergy: -2.5 }]]);
history.recordSnapshot(sim.state, 0, 'initial', flowRates, design);

// Integrate a little, recording as the game loop does, with an event and a
// rebuild partway so the bundle has more than one epoch to carry.
let step = 0;
const times: number[] = [sim.state.time];
for (let i = 0; i < 12; i++) {
  sim.state = sim.solver.advance(sim.state, 0.05).state;
  step++;
  history.recordDt(step, sim.state.time, 0.05);
  history.recordSnapshot(sim.state, step, 'frame', flowRates);
  times.push(sim.state.time);
  if (i === 5) {
    history.recordEvent(step, sim.state.time, 'scram', 'test scram event');
    history.recordRebuild(sim.state, step, design, 'Plant rebuilt (test)');
  }
}
const exported = history.exportForSave();
check(exported.snapshots.length >= 12, 'history recorded snapshots',
  `got ${exported.snapshots.length}`);
check(exported.epochs.length === 2, 'the rebuild opened a second epoch',
  `got ${exported.epochs.length}`);

// Remember the exact serialized form of every state BEFORE exporting, so the
// comparison cannot be fooled by the export mutating them.
const before = exported.snapshots.map(s => JSON.stringify(serializeSimulationState(s.state)));

// ------------------------------------------------------------- round trip
const text = [...writeHistoryBundle(exported, { runName: 'test run', headTime: sim.state.time })].join('');
let bundle;
try {
  bundle = checkHistoryBundle(JSON.parse(text));
  check(true, 'the bundle is valid JSON and passes its own check');
} catch (e) {
  check(false, 'the bundle is valid JSON and passes its own check', String(e));
  throw e;
}
check(bundle.version === HISTORY_BUNDLE_VERSION, 'version stamped');
check(bundle.runName === 'test run', 'run name carried');
check(bundle.snapshots.length === exported.snapshots.length, 'every snapshot present',
  `${bundle.snapshots.length} vs ${exported.snapshots.length}`);
// Two events: the scram, and the 'rebuild' one recordRebuild logs itself.
check(bundle.events.length === exported.events.length &&
  bundle.events.some(e => e.type === 'scram' && e.message === 'test scram event') &&
  bundle.events.some(e => e.type === 'rebuild'),
  'event log carried', `got ${JSON.stringify(bundle.events.map(e => e.type))}`);
check(bundle.dtLog.step.length === exported.dtLogStep.length, 'dt log carried',
  `${bundle.dtLog.step.length} vs ${exported.dtLogStep.length}`);
// A short run drops nothing, so the log must report itself COMPLETE - the
// distinction between "complete" and "unknown" is what stops a post-mortem
// trusting a log that silently lost its early steps.
check(bundle.dtLog.dropped === 0, 'a run under the ceiling reports a complete dt log',
  `dropped=${String(bundle.dtLog.dropped)}`);
{
  // A history saved before the count existed must read as unknown, not as 0.
  const legacy = new StateHistory();
  legacy.importFromSave({
    snapshots: exported.snapshots, dtLogStep: exported.dtLogStep,
    dtLogTime: exported.dtLogTime, dtLogDt: exported.dtLogDt,
    epochs: exported.epochs, events: exported.events,
  });
  check(legacy.exportForSave().dtLogDropped === -1,
    'a history imported without the dropped count reports it as unknown, not 0',
    `got ${legacy.exportForSave().dtLogDropped}`);
}
check(bundle.epochs.length === 2 && bundle.epochs.every(e => !!e.design),
  'both epochs carried a plant design');

let mismatches = 0;
let firstBad = '';
for (let i = 0; i < bundle.snapshots.length; i++) {
  const r = restoreSnapshot(bundle, i);
  const after = JSON.stringify(serializeSimulationState(r.state));
  if (after !== before[i]) {
    mismatches++;
    if (!firstBad) {
      // locate the divergence so a failure is actionable
      let k = 0;
      while (k < after.length && k < before[i].length && after[k] === before[i][k]) k++;
      firstBad = `snapshot ${i} (t=${r.simTime}) diverges at char ${k}: ` +
        `expected ...${before[i].slice(Math.max(0, k - 40), k + 40)}... ` +
        `got ...${after.slice(Math.max(0, k - 40), k + 40)}...`;
    }
  }
}
check(mismatches === 0, 'every restored state is byte-identical to the original', firstBad);

const r0 = restoreSnapshot(bundle, 0);
check(r0.flowRates !== undefined && r0.flowRates.get('flow-a')?.dMass === 1.5,
  'the solver flow-rate context survives (bit-exact resume depends on it)');
check(r0.state.flowNodes.size === sim.state.flowNodes.size, 'restored state is a live Map-bearing state',
  `${r0.state.flowNodes.size} flow nodes`);

// Metadata per snapshot
check(bundle.snapshots[0].kind === 'initial', 'snapshot kind carried');
check(bundle.snapshots.some(s => s.epoch === 1), 'post-rebuild snapshots name the second epoch');

// ------------------------------------------------------------- selection
const all = exported.snapshots;
check(selectSnapshots(all, {}).length === all.length, 'stride 1 selects everything');
const strided = selectSnapshots(all, { stride: 3 });
check(strided[0] === 0, 'stride keeps the first snapshot');
check(strided[strided.length - 1] === all.length - 1,
  'stride always keeps the LAST snapshot (the run\'s end state)',
  `got index ${strided[strided.length - 1]} of ${all.length - 1}`);
check(strided.length < all.length, 'stride actually thins', `${strided.length} vs ${all.length}`);

const tMid = times[6];
const windowed = selectSnapshots(all, { tMin: tMid });
check(windowed.length > 0 && windowed.every(i => all[i].simTime >= tMid),
  'a time window excludes everything before it');
check(selectSnapshots(all, { tMin: 1e9 }).length === 0, 'an empty window selects nothing');

const est = estimateBundleBytes(exported, {});
check(est.count === all.length && est.bytes > 1000, 'size estimate is plausible',
  `${est.count} states, ${est.bytes} bytes`);
const estThin = estimateBundleBytes(exported, { stride: 3 });
check(estThin.bytes < est.bytes, 'thinning lowers the estimate');

// ------------------------------------------------------------- lookups
const near = nearestSnapshotIndex(bundle, tMid);
check(Math.abs(bundle.snapshots[near].simTime - tMid) < 1e-9,
  'nearestSnapshotIndex finds an exact time');
check(nearestSnapshotIndex(bundle, -1e9) === 0, 'nearest clamps to the first state');
check(nearestSnapshotIndex(bundle, 1e9) === bundle.snapshots.length - 1,
  'nearest clamps to the last state');

const d = designForSnapshot(bundle, bundle.snapshots.length - 1);
check(Array.isArray(d.components) && (d.components as unknown[]).length > 0,
  'the design for a snapshot is a usable plant design');
// ...and it rebuilds into a simulation, which is what resume depends on
const rebuilt = deserializePlantDesign(d);
check(rebuilt.components.size > 0, 'that design deserializes into a PlantState',
  `${rebuilt.components.size} components`);

// ------------------------------------------------------------- loud failures
const mustThrow = (fn: () => unknown, what: string, needle: string): void => {
  try {
    fn();
    check(false, what, 'did not throw');
  } catch (e) {
    const msg = String(e);
    check(msg.includes(needle), what, `threw without "${needle}": ${msg}`);
  }
};
mustThrow(() => checkHistoryBundle({ kind: 'something-else', version: 1 }),
  'a foreign file is rejected by kind', 'Wrong file kind');
mustThrow(() => checkHistoryBundle({ ...bundle, version: 99 }),
  'an unsupported version is rejected', 'not supported');
mustThrow(() => checkHistoryBundle({ ...bundle, snapshots: undefined }),
  'a bundle with no snapshots array is rejected', 'No snapshots');
mustThrow(() => checkHistoryBundle({ ...bundle, dtLog: undefined }),
  'a bundle with no dt log is rejected', 'No dt log');
mustThrow(() => restoreSnapshot(bundle, 9999),
  'an out-of-range snapshot index is rejected', 'No snapshot at index');
mustThrow(
  () => designForSnapshot(
    { ...bundle, epochs: bundle.epochs.map(e => ({ ...e, design: null })) },
    0),
  'a snapshot whose epoch lost its design fails loudly', 'carries no plant design');
mustThrow(
  () => designForSnapshot({ ...bundle, epochs: [] }, 0),
  'a snapshot whose epoch is missing entirely fails loudly', 'is not in the bundle');

// A saved configuration is the mistake a user will actually make: check the
// error names the difference instead of complaining about a missing field.
mustThrow(() => checkHistoryBundle({ components: [], connections: [], simState: {} }),
  'a save file exported from the save/load panel is diagnosed', 'saved configuration');

// ------------------------------------------------------- stride round trip
const thinText = [...writeHistoryBundle(exported, { stride: 3 })].join('');
const thin = checkHistoryBundle(JSON.parse(thinText));
check(thin.snapshots.length === strided.length, 'a strided export writes the selected states',
  `${thin.snapshots.length} vs ${strided.length}`);
check(thin.stride === 3 && thin.retainedCount === all.length,
  'a strided export records what it thinned');
check(
  JSON.stringify(serializeSimulationState(restoreSnapshot(thin, thin.snapshots.length - 1).state))
    === before[before.length - 1],
  'the last state survives thinning intact');

// --------------------------------------------- chunking is not significant
const oneShot = JSON.parse(text);
const chunks = [...writeHistoryBundle(exported, { runName: 'test run', headTime: sim.state.time })];
check(chunks.length > exported.snapshots.length,
  'the writer really does chunk (one piece per snapshot, not one big string)',
  `${chunks.length} chunks for ${exported.snapshots.length} snapshots`);
check(typeof oneShot === 'object' && oneShot.snapshots.length === exported.snapshots.length,
  'the chunk boundaries are invisible to the reader');

// -------------------------------------------------------- series rendering
// The whole point of `run` is that probe-record-query reads the result, so
// check the CSV shape it depends on: time in column 0, one row per state,
// every row the same width as the header.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'histbundle-'));
try {
  const bundleFile = path.join(tmp, 'bundle.json');
  fs.writeFileSync(bundleFile, text);
  const outDir = path.join(tmp, 'run');
  execFileSync('npx', ['tsx', 'scripts/history-bundle.ts', bundleFile, 'run', outDir, '--snaps'],
    { stdio: 'pipe', shell: true });
  const csv = fs.readFileSync(path.join(outDir, 'series.csv'), 'utf-8')
    .split('\n').filter(l => l.length > 0);
  const header = csv[0].split(',');
  check(header[0] === 't', 'series.csv starts with the time column');
  check(csv.length - 1 === bundle.snapshots.length, 'one CSV row per state',
    `${csv.length - 1} rows for ${bundle.snapshots.length} states`);
  const ragged = csv.slice(1).findIndex(l => l.split(',').length !== header.length);
  check(ragged < 0, 'every CSV row has the header\'s width', `row ${ragged + 1} does not`);
  check(header.some(h => h.endsWith('.P')) && header.some(h => h.endsWith('.T')) &&
    header.some(h => h.endsWith('.mdot')) && header.some(h => h.endsWith('.pos')),
    'series.csv carries node, thermal, flow and valve channels');
  const events = fs.readFileSync(path.join(outDir, 'events.log'), 'utf-8');
  check(events.includes('test scram event'), 'events.log carries the event log');
  check(fs.existsSync(path.join(outDir, 'snaps')) &&
    fs.readdirSync(path.join(outDir, 'snaps')).length === bundle.snapshots.length,
    'a snapshot file per state is written');
  check(fs.existsSync(path.join(outDir, 'design-epoch0.json')), 'each epoch\'s design is written');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ----------------------------------------------------- streaming the file
// The streaming reader is the part a real 600 MB bundle depends on, and its
// risk is all at the seams: objects that straddle a read, and finding the
// snapshots array without being fooled by the embedded plant design. Tiny
// chunk sizes force every seam to be crossed on a small file.
const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'histbundle-s-'));
try {
  const file = path.join(tmp2, 'b.json');
  fs.writeFileSync(file, text);

  for (const chunk of [7, 64, 997, 1 << 16]) {
    const env = readEnvelope(file, chunk);
    const heads = [...streamHeads(file, env.snapshotsAt, chunk)];
    const full = [...streamSnapshots(file, env.snapshotsAt, chunk)];
    const ok = env.runName === 'test run' &&
      heads.length === exported.snapshots.length &&
      full.length === exported.snapshots.length &&
      full.every((s, i) => JSON.stringify(serializeSimulationState(
        restoreBundleSnapshot(s).state)) === before[i]) &&
      heads.every((h, i) => h.simTime === exported.snapshots[i].simTime &&
        h.kind === exported.snapshots[i].kind && h.seq === exported.snapshots[i].seq);
    check(ok, `streams correctly with a ${chunk}-byte read buffer`,
      `${heads.length} heads, ${full.length} snapshots`);
  }

  // Byte ranges from the head pass address the same snapshots.
  const env = readEnvelope(file);
  const heads = [...streamHeads(file, env.snapshotsAt)];
  const mid = heads[Math.floor(heads.length / 2)];
  check(JSON.stringify(serializeSimulationState(
    restoreBundleSnapshot(readSnapshotAt(file, mid.start, mid.end)).state))
    === before[Math.floor(heads.length / 2)],
    'readSnapshotAt returns the snapshot its head pointed at');

  // A VALUE of "snapshots" must not be mistaken for the key - the run name is
  // user-supplied text that lands in the envelope ahead of the real key.
  const sneaky = path.join(tmp2, 'sneaky.json');
  fs.writeFileSync(sneaky, [...writeHistoryBundle(exported, { runName: 'snapshots' })].join(''));
  const sneakyEnv = readEnvelope(sneaky);
  check(sneakyEnv.runName === 'snapshots' &&
    [...streamHeads(sneaky, sneakyEnv.snapshotsAt)].length === exported.snapshots.length,
    'a run named "snapshots" does not fool the envelope scan');

  mustThrow(() => readEnvelope(path.join(tmp2, 'nope.json')),
    'a missing file fails loudly', 'ENOENT');
  const notBundle = path.join(tmp2, 'plain.json');
  fs.writeFileSync(notBundle, JSON.stringify({ components: [], connections: [] }));
  mustThrow(() => readEnvelope(notBundle),
    'a file with no snapshots array fails loudly', 'no "snapshots" array');
  const truncated = path.join(tmp2, 'cut.json');
  fs.writeFileSync(truncated, text.slice(0, text.length - 400));
  mustThrow(() => {
    const e = readEnvelope(truncated);
    return [...streamHeads(truncated, e.snapshotsAt)];
  }, 'a truncated bundle fails loudly', 'truncated');
} finally {
  fs.rmSync(tmp2, { recursive: true, force: true });
}

console.log(failures === 0 ? '\nAll history-bundle checks passed' : `\n${failures} check(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);
