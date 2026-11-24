/**
 * Read a run history exported from the browser (the History dialog's
 * "Export run data"), without re-running anything.
 *
 *   npx tsx scripts/history-bundle.ts <bundle.json> info
 *       what the run was: time span, states, epochs (plant designs and what
 *       changed them), and a tally of the event log
 *
 *   npx tsx scripts/history-bundle.ts <bundle.json> events [regex]
 *       the event log (ruptures, scrams, scenario steps, rebuilds)
 *
 *   npx tsx scripts/history-bundle.ts <bundle.json> run <outDir>
 *       render the bundle into a probe-record-shaped run directory:
 *       series.csv (every state-derived channel, one row per snapshot),
 *       events.log, and snaps/t<time>-seq<n>.json per snapshot. The result is
 *       read by scripts/probe-record-query.ts exactly like a headless run -
 *       that is the point: a browser run is then questioned with the same
 *       tooling, with no second integration and no replay divergence.
 *
 *   npx tsx scripts/history-bundle.ts <bundle.json> snap <t> <out.json>
 *       the state nearest time t, as a bare snapshot
 *
 *   npx tsx scripts/history-bundle.ts <bundle.json> design <out.json> [epoch]
 *       the plant design of an epoch (default: the last), as a preset
 *
 * To CONTINUE a browser run headlessly - which is the reason the bundle holds
 * full states rather than just series - take both pieces and hand them to
 * probe-record:
 *
 *   npx tsx scripts/history-bundle.ts run.json design design.json
 *   npx tsx scripts/history-bundle.ts run.json snap 3600 snap.json
 *   npx tsx scripts/probe-record.ts design.json out --from snap.json --for 600
 *
 * That resumes from the state the browser actually reached, instead of
 * replaying the scenario and hoping it lands in the same place.
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  checkHistoryBundle, restoreSnapshot, nearestSnapshotIndex, designForSnapshot,
  type HistoryBundle,
} from '../src/game/history-bundle';
import { serializeSimulationState } from '../src/simulation/serialization';
import { stateColumns, formatRow } from './lib/state-columns';

const argv = process.argv.slice(2);
const [bundlePath, command] = argv;
const USAGE =
  'usage: history-bundle.ts <bundle.json> info\n' +
  '       history-bundle.ts <bundle.json> events [regex]\n' +
  '       history-bundle.ts <bundle.json> run <outDir>\n' +
  '       history-bundle.ts <bundle.json> snap <t> <out.json>\n' +
  '       history-bundle.ts <bundle.json> design <out.json> [epoch]';
if (!bundlePath || !command) {
  console.error(USAGE);
  process.exit(2);
}

function load(file: string): HistoryBundle {
  const stat = fs.statSync(file);
  // A full history runs to ~100 MB; say so before the parse sits there.
  if (stat.size > 64 * 1024 * 1024) {
    console.error(`Reading ${(stat.size / 1024 / 1024).toFixed(0)} MB of history...`);
  }
  return checkHistoryBundle(JSON.parse(fs.readFileSync(file, 'utf-8')));
}

const bundle = load(bundlePath);
const snaps = bundle.snapshots;
const tStr = (t: number) => t.toFixed(3);

switch (command) {
  case 'info': {
    console.log(`run:        ${bundle.runName ?? '(unnamed)'}`);
    console.log(`exported:   ${bundle.savedAt}`);
    console.log(`states:     ${snaps.length} of ${bundle.retainedCount} retained` +
      (bundle.stride > 1 ? ` (every ${bundle.stride})` : '') +
      (bundle.window ? ` in window [${bundle.window.tMin}, ${bundle.window.tMax}]` : ''));
    if (snaps.length > 0) {
      console.log(`time span:  ${tStr(snaps[0].simTime)} s -> ${tStr(snaps[snaps.length - 1].simTime)} s ` +
        `(live head at ${tStr(bundle.headTime)} s)`);
      const gaps = snaps.slice(1).map((s, i) => s.simTime - snaps[i].simTime);
      if (gaps.length > 0) {
        console.log(`state gap:  min ${tStr(Math.min(...gaps))} s, max ${tStr(Math.max(...gaps))} s`);
      }
    }
    console.log(`dt log:     ${bundle.dtLog.step.length} solver steps`);
    console.log(`epochs:     ${bundle.epochs.length} plant design(s)`);
    for (const e of bundle.epochs) {
      const n = snaps.filter(s => s.epoch === e.id).length;
      console.log(`  [${e.id}] t=${tStr(e.simTime)} s  ${n} states  ` +
        `${e.design ? 'design present' : 'NO DESIGN (not rebuildable)'}  "${e.label}"`);
    }
    const byType = new Map<string, number>();
    for (const ev of bundle.events) byType.set(ev.type, (byType.get(ev.type) ?? 0) + 1);
    console.log(`events:     ${bundle.events.length}`);
    for (const [type, n] of [...byType].sort((a, b) => b[1] - a[1])) {
      console.log(`  ${String(n).padStart(5)}  ${type}`);
    }
    break;
  }

  case 'events': {
    const re = new RegExp(argv[2] ?? '.');
    let shown = 0;
    for (const ev of bundle.events) {
      if (re.test(ev.type) || re.test(ev.message)) {
        console.log(`${tStr(ev.simTime)} ${ev.type}: ${ev.message}`);
        shown++;
      }
    }
    if (shown === 0) console.log('(no matching events)');
    break;
  }

  case 'run': {
    const outDir = argv[2];
    if (!outDir) { console.error(USAGE); process.exit(2); }
    if (snaps.length === 0) throw new Error('Bundle holds no states - nothing to render');
    fs.mkdirSync(path.join(outDir, 'snaps'), { recursive: true });

    // The column set is the plant's shape, which is an epoch's property: a
    // rebuild can add or remove nodes. Columns come from the LAST epoch's
    // shape and earlier states report NaN where an element did not exist
    // yet - one CSV with honest holes, rather than a silent reshaping.
    const last = restoreSnapshot(bundle, snaps.length - 1);
    const cols = stateColumns(last.state);
    const fdSeries = fs.openSync(path.join(outDir, 'series.csv'), 'w');
    fs.writeSync(fdSeries, ['t', 'jump', ...cols.map(c => c[0])].join(',') + '\n');

    const fdEvents = fs.openSync(path.join(outDir, 'events.log'), 'w');
    for (const ev of bundle.events) {
      fs.writeSync(fdEvents, `${tStr(ev.simTime)} ${ev.type}: ${ev.message}\n`);
    }
    fs.closeSync(fdEvents);

    const epochIds = new Set(bundle.epochs.map(e => e.id));
    let wrote = 0;
    for (let i = 0; i < snaps.length; i++) {
      const r = restoreSnapshot(bundle, i);
      // 'jump' in a headless run marks a slow-mode projection; here it marks
      // a state recorded at a plant rebuild, the other kind of discontinuity.
      const jump = r.kind === 'rebuild' ? 1 : 0;
      fs.writeSync(fdSeries, [tStr(r.simTime), jump.toFixed(3), ...formatRow(cols, r.state)].join(',') + '\n');
      // Keyed by seq, not by time alone: a rebuild snapshot shares its time
      // (and step) with the frame snapshot beside it, and seq is the only
      // field the history guarantees unique - naming by time would have one
      // silently overwrite the other.
      fs.writeFileSync(
        path.join(outDir, 'snaps', `t${tStr(r.simTime)}-seq${r.seq}.json`),
        JSON.stringify(serializeSimulationState(r.state))
      );
      wrote++;
      if (wrote % 100 === 0) console.error(`  ${wrote}/${snaps.length} states...`);
      if (!epochIds.has(r.epoch)) {
        console.warn(`⚠ state at t=${tStr(r.simTime)} names epoch ${r.epoch}, which the bundle does not carry`);
      }
    }
    fs.closeSync(fdSeries);

    // The designs too, so the directory is enough to resume from on its own.
    for (const e of bundle.epochs) {
      if (!e.design) continue;
      fs.writeFileSync(path.join(outDir, `design-epoch${e.id}.json`), JSON.stringify(e.design));
    }
    console.log(`Wrote ${outDir}: ${wrote} states x ${cols.length} columns, ` +
      `${bundle.events.length} events, ${bundle.epochs.filter(e => e.design).length} design(s).`);
    console.log(`Question it with: npx tsx scripts/probe-record-query.ts ${outDir} cols`);
    break;
  }

  case 'snap': {
    const t = parseFloat(argv[2]);
    const out = argv[3];
    if (!Number.isFinite(t) || !out) { console.error(USAGE); process.exit(2); }
    const i = nearestSnapshotIndex(bundle, t);
    const r = restoreSnapshot(bundle, i);
    fs.writeFileSync(out, JSON.stringify(serializeSimulationState(r.state)));
    console.log(`Wrote ${out}: state at t=${tStr(r.simTime)} s (step ${r.stepNumber}, ` +
      `kind ${r.kind}, epoch ${r.epoch}); asked for ${t}.`);
    if (r.flowRates === undefined) {
      console.warn('⚠ This state carries no solver flow-rate context, so resuming from it ' +
        'will not be bit-identical to the original run (the first step re-solves from scratch).');
    }
    break;
  }

  case 'design': {
    const out = argv[2];
    if (!out) { console.error(USAGE); process.exit(2); }
    let index = snaps.length - 1;
    if (argv[3] !== undefined) {
      const id = parseInt(argv[3], 10);
      index = snaps.findIndex(s => s.epoch === id);
      if (index < 0) throw new Error(`No state in the bundle belongs to epoch ${id}`);
    }
    const design = designForSnapshot(bundle, index);
    fs.writeFileSync(out, JSON.stringify(design));
    const epoch = bundle.epochs.find(e => e.id === snaps[index].epoch)!;
    console.log(`Wrote ${out}: plant design of epoch ${epoch.id} ("${epoch.label}"), ` +
      `usable as a probe-record preset.`);
    break;
  }

  default:
    console.error(`Unknown command "${command}"\n${USAGE}`);
    process.exit(2);
}
