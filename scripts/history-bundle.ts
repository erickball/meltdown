/**
 * Read a run history exported from the browser (the History dialog's
 * "Export run data"), without re-running anything.
 *
 *   npx tsx scripts/history-bundle.ts <bundle.json> info
 *       what the run was: time span, states, epochs (plant designs and what
 *       changed them), and a tally of the event log
 *
 *   npx tsx scripts/history-bundle.ts <bundle.json> events [regex] [--data]
 *       the event log (ruptures, scrams, scenario steps, rebuilds). --data
 *       also prints the structured evidence an event carries: a rupture
 *       records the node, its neighbours' flows, the net mass rate and the
 *       step that produced it, which is frequently the only surviving trace
 *       of the transient that caused it.
 *
 *   npx tsx scripts/history-bundle.ts <bundle.json> states [--from t] [--to t]
 *                                                          [--kind input]
 *       every recorded state in a window and why it was recorded. `--kind
 *       input` lists only the states captured right after a user action, which
 *       is the only trace a manual intervention leaves in the history.
 *
 *   npx tsx scripts/history-bundle.ts <bundle.json> run <outDir> [--snaps]
 *                                                   [--from t] [--to t]
 *       render the bundle into a probe-record-shaped run directory:
 *       series.csv (every state-derived channel, one row per snapshot) and
 *       events.log. The result is read by scripts/probe-record-query.ts
 *       exactly like a headless run - that is the point: a browser run is
 *       then questioned with the same tooling, with no second integration and
 *       no replay divergence. --snaps also writes every state to snaps/,
 *       which doubles the bundle's size on disk, so it is opt-in; --from/--to
 *       restrict the rendering to a time window.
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
 *
 * Everything here streams (see scripts/lib/bundle-stream.ts): a real bundle is
 * hundreds of megabytes, past the point where it can be held as one string.
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  readEnvelope, streamHeads, streamSnapshots, readSnapshotAt, type SnapshotHead,
} from './lib/bundle-stream';
import {
  restoreBundleSnapshot, designForEpoch,
} from '../src/game/history-bundle';
import { serializeSimulationState } from '../src/simulation/serialization';
import { stateColumns, formatRow } from './lib/state-columns';

const argv = process.argv.slice(2);
const [bundlePath, command] = argv;
const USAGE =
  'usage: history-bundle.ts <bundle.json> info\n' +
  '       history-bundle.ts <bundle.json> events [regex]\n' +
  '       history-bundle.ts <bundle.json> run <outDir> [--snaps] [--from t] [--to t]\n' +
  '       history-bundle.ts <bundle.json> snap <t> <out.json>\n' +
  '       history-bundle.ts <bundle.json> design <out.json> [epoch]';
if (!bundlePath || !command) {
  console.error(USAGE);
  process.exit(2);
}

const opt = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const optNum = (name: string, dflt: number): number => {
  const v = opt(name);
  if (v === undefined) return dflt;
  const x = parseFloat(v);
  if (!Number.isFinite(x)) throw new Error(`${name} ${v}: not a number`);
  return x;
};

const env = readEnvelope(bundlePath);
const tStr = (t: number) => t.toFixed(3);

switch (command) {
  case 'info': {
    console.log(`run:        ${env.runName ?? '(unnamed)'}`);
    console.log(`exported:   ${env.savedAt}`);
    console.log(`file:       ${(fs.statSync(bundlePath).size / 1024 / 1024).toFixed(0)} MB`);
    const heads = [...streamHeads(bundlePath, env.snapshotsAt)];
    console.log(`states:     ${heads.length} of ${env.retainedCount} retained` +
      (env.stride > 1 ? ` (every ${env.stride})` : '') +
      (env.window ? ` in window [${env.window.tMin}, ${env.window.tMax}]` : ''));
    if (heads.length > 0) {
      console.log(`time span:  ${tStr(heads[0].simTime)} s -> ${tStr(heads[heads.length - 1].simTime)} s ` +
        `(live head at ${tStr(env.headTime)} s)`);
      const gaps = heads.slice(1).map((h, i) => h.simTime - heads[i].simTime);
      console.log(`state gap:  min ${tStr(Math.min(...gaps))} s, max ${tStr(Math.max(...gaps))} s`);
      const kinds = new Map<string, number>();
      for (const h of heads) kinds.set(h.kind, (kinds.get(h.kind) ?? 0) + 1);
      console.log(`state kind: ${[...kinds].map(([k, n]) => `${k} ${n}`).join(', ')}`);
    }
    // What the dt log COVERS matters as much as its length: it is capped, so
    // on a long run it holds only the recent past. Outside that span the
    // snapshots are the finest record there is, and a transient that happened
    // between two of them cannot be reconstructed at all - say so here rather
    // than let it look like the whole run is replayable.
    const dtTimes = env.dtLog.time;
    if (dtTimes.length === 0) {
      console.log(`dt log:     empty - no step-exact replay anywhere`);
    } else {
      console.log(`dt log:     ${env.dtLog.step.length} solver steps, covering ` +
        `${tStr(dtTimes[0])} s -> ${tStr(dtTimes[dtTimes.length - 1])} s ` +
        `(steps ${env.dtLog.step[0]}-${env.dtLog.step[env.dtLog.step.length - 1]})`);
      const dropped = env.dtLog.dropped;
      if (dropped === undefined || dropped < 0) {
        console.log(`            dropped: unknown (history predates the count) - ` +
          `if it starts after the first state, the log is incomplete`);
      } else if (dropped > 0) {
        console.log(`            ⚠ ${dropped.toLocaleString()} steps dropped at the log's ceiling: ` +
          `before ${tStr(dtTimes[0])} s only the retained states exist, so a transient ` +
          `between two of them is not recoverable.`);
      } else {
        console.log(`            complete - every step of the run is here`);
      }
      // Only a log that claims to have dropped NOTHING yet starts late is
      // self-contradictory; an unknown count already says it may be short.
      if (heads.length > 0 && dtTimes[0] > heads[0].simTime + 1e-9 && dropped === 0) {
        console.log(`            ⚠ starts after the first state (${tStr(heads[0].simTime)} s) ` +
          `without having dropped anything - the run began before this log did.`);
      }
    }
    console.log(`epochs:     ${env.epochs.length} plant design(s)`);
    for (const e of env.epochs) {
      const n = heads.filter(h => h.epoch === e.id).length;
      console.log(`  [${e.id}] t=${tStr(e.simTime)} s  ${n} states  ` +
        `${e.design ? 'design present' : 'NO DESIGN (not rebuildable)'}  "${e.label}"`);
    }
    const byType = new Map<string, number>();
    for (const ev of env.events) byType.set(ev.type, (byType.get(ev.type) ?? 0) + 1);
    console.log(`events:     ${env.events.length}`);
    for (const [type, n] of [...byType].sort((a, b) => b[1] - a[1])) {
      console.log(`  ${String(n).padStart(5)}  ${type}`);
    }
    break;
  }

  case 'states': {
    // Every recorded state in a window, with WHY it was recorded. 'input'
    // marks a state captured right after a user action mutated the plant,
    // which is the only trace a manual intervention leaves - so this is how
    // you find out whether something was done to the plant at a given time.
    const tFrom = optNum('--from', -Infinity);
    const tTo = optNum('--to', Infinity);
    const kindFilter = opt('--kind');
    let shown = 0;
    let prev: number | null = null;
    for (const h of streamHeads(bundlePath, env.snapshotsAt)) {
      if (h.simTime < tFrom || h.simTime > tTo) continue;
      if (kindFilter && h.kind !== kindFilter) { prev = h.simTime; continue; }
      const gap = prev === null ? '' : `  (+${(h.simTime - prev).toFixed(3)} s)`;
      console.log(`${tStr(h.simTime).padStart(12)}  step ${String(h.stepNumber).padStart(8)}  ` +
        `${h.kind.padEnd(7)} epoch ${h.epoch}  seq ${h.seq}${gap}`);
      prev = h.simTime;
      shown++;
    }
    console.log(`(${shown} states)`);
    break;
  }

  case 'dts': {
    // The solver's own step log, which survives at far finer resolution than
    // the snapshots (snapshot thinning drops states; the dt log does not).
    // When a transient happened between two retained states, this is the only
    // record of how the solver was stepping through it.
    const tFrom = optNum('--from', -Infinity);
    const tTo = optNum('--to', Infinity);
    const { step, time, dt } = env.dtLog;
    let n = 0, sum = 0, max = -Infinity, min = Infinity, maxAt = 0;
    for (let i = 0; i < time.length; i++) {
      if (time[i] < tFrom || time[i] > tTo) continue;
      if (n < 400) {
        console.log(`${tStr(time[i]).padStart(12)}  step ${String(step[i]).padStart(8)}  dt ${dt[i].toExponential(4)}`);
      }
      n++; sum += dt[i];
      if (dt[i] > max) { max = dt[i]; maxAt = time[i]; }
      if (dt[i] < min) min = dt[i];
    }
    if (n === 0) console.log('(no logged steps in that window)');
    else {
      if (n > 400) console.log(`... ${n - 400} more`);
      console.log(`${n} steps, dt min ${min.toExponential(4)} mean ` +
        `${(sum / n).toExponential(4)} max ${max.toExponential(4)} (at t=${tStr(maxAt)})`);
    }
    break;
  }

  case 'events': {
    const re = new RegExp(argv[2] ?? '.');
    const withData = argv.includes('--data');
    let shown = 0;
    let haveData = 0;
    for (const ev of env.events) {
      if (re.test(ev.type) || re.test(ev.message)) {
        console.log(`${tStr(ev.simTime)} ${ev.type}: ${ev.message}`);
        if (ev.data) {
          haveData++;
          // A rupture carries the step that produced it (see
          // BurstCheckOperator.ruptureEvidence) - often the only record of a
          // transient too short to have landed in a retained state.
          if (withData) console.log(JSON.stringify(ev.data, null, 2).replace(/^/gm, '    '));
        }
        shown++;
      }
    }
    if (shown === 0) console.log('(no matching events)');
    else if (haveData > 0 && !withData) {
      console.log(`\n(${haveData} of these carry structured evidence - add --data to print it)`);
    }
    break;
  }

  case 'run': {
    const outDir = argv[2];
    if (!outDir || outDir.startsWith('--')) { console.error(USAGE); process.exit(2); }
    const withSnaps = argv.includes('--snaps');
    const tFrom = optNum('--from', -Infinity);
    const tTo = optNum('--to', Infinity);
    fs.mkdirSync(outDir, { recursive: true });
    if (withSnaps) fs.mkdirSync(path.join(outDir, 'snaps'), { recursive: true });

    const fdEvents = fs.openSync(path.join(outDir, 'events.log'), 'w');
    for (const ev of env.events) {
      fs.writeSync(fdEvents, `${tStr(ev.simTime)} ${ev.type}: ${ev.message}\n`);
    }
    fs.closeSync(fdEvents);

    // The column set is the plant's shape, which is an epoch's property: a
    // rebuild can add or remove nodes. Columns come from the LAST state in
    // range, and earlier states report NaN where an element did not exist
    // yet - one CSV with honest holes, rather than a silent reshaping.
    const heads = [...streamHeads(bundlePath, env.snapshotsAt)]
      .filter(h => h.simTime >= tFrom && h.simTime <= tTo);
    if (heads.length === 0) {
      throw new Error(`No state in [${tFrom}, ${tTo}] - the bundle covers ` +
        `${tStr(env.epochs[0]?.simTime ?? 0)} s to ${tStr(env.headTime)} s`);
    }
    const lastHead = heads[heads.length - 1];
    const shape = restoreBundleSnapshot(
      readSnapshotAt(bundlePath, lastHead.start, lastHead.end)).state;
    const cols = stateColumns(shape);
    const fdSeries = fs.openSync(path.join(outDir, 'series.csv'), 'w');
    fs.writeSync(fdSeries, ['t', 'jump', ...cols.map(c => c[0])].join(',') + '\n');

    let wrote = 0;
    for (const snap of streamSnapshots(bundlePath, env.snapshotsAt)) {
      if (snap.simTime < tFrom || snap.simTime > tTo) continue;
      const r = restoreBundleSnapshot(snap);
      // 'jump' in a headless run marks a slow-mode projection; here it marks
      // a state recorded at a plant rebuild, the other kind of discontinuity.
      const jump = r.kind === 'rebuild' ? 1 : 0;
      fs.writeSync(fdSeries, [tStr(r.simTime), jump.toFixed(3), ...formatRow(cols, r.state)].join(',') + '\n');
      if (withSnaps) {
        // Keyed by seq, not by time alone: a rebuild snapshot shares its time
        // (and step) with the frame snapshot beside it, and seq is the only
        // field the history guarantees unique - naming by time would have one
        // silently overwrite the other.
        fs.writeFileSync(
          path.join(outDir, 'snaps', `t${tStr(r.simTime)}-seq${r.seq}.json`),
          JSON.stringify(serializeSimulationState(r.state)));
      }
      wrote++;
      if (wrote % 250 === 0) console.error(`  ${wrote}/${heads.length} states...`);
    }
    fs.closeSync(fdSeries);

    for (const e of env.epochs) {
      if (!e.design) continue;
      fs.writeFileSync(path.join(outDir, `design-epoch${e.id}.json`), JSON.stringify(e.design));
    }
    console.log(`Wrote ${outDir}: ${wrote} states x ${cols.length} columns, ` +
      `${env.events.length} events, ${env.epochs.filter(e => e.design).length} design(s)` +
      `${withSnaps ? ', plus snaps/' : ''}.`);
    console.log(`Question it with: npx tsx scripts/probe-record-query.ts ${outDir} cols`);
    break;
  }

  case 'snap': {
    const t = parseFloat(argv[2]);
    const out = argv[3];
    if (!Number.isFinite(t) || !out) { console.error(USAGE); process.exit(2); }
    let best: SnapshotHead | null = null;
    for (const h of streamHeads(bundlePath, env.snapshotsAt)) {
      if (!best || Math.abs(h.simTime - t) < Math.abs(best.simTime - t)) best = h;
    }
    if (!best) throw new Error('Bundle holds no states');
    const r = restoreBundleSnapshot(readSnapshotAt(bundlePath, best.start, best.end));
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
    const id = argv[3] !== undefined
      ? parseInt(argv[3], 10)
      : env.epochs[env.epochs.length - 1]?.id;
    if (id === undefined) throw new Error('Bundle holds no epochs');
    const design = designForEpoch(env, id);
    fs.writeFileSync(out, JSON.stringify(design));
    const epoch = env.epochs.find(e => e.id === id)!;
    console.log(`Wrote ${out}: plant design of epoch ${epoch.id} ("${epoch.label}"), ` +
      `usable as a probe-record preset.`);
    break;
  }

  default:
    console.error(`Unknown command "${command}"\n${USAGE}`);
    process.exit(2);
}
