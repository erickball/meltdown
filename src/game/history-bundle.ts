/**
 * Export a run's rewind history as a self-contained file.
 *
 * The browser's rewind history is the only complete record of a run: replaying
 * a transient from its preset is not a substitute, because manual operator
 * actions are not in the design and a long run is expensive to repeat. So the
 * bundle carries everything needed to ask any later question of a run that has
 * already happened, and to CONTINUE it headlessly:
 *
 *  - every retained snapshot, as serializeSimulationState output, plus the
 *    solver's cross-step flow-rate context (without which a resumed step is
 *    not bit-identical - see StateHistory.FlowRatesContext),
 *  - the dt log, so any intermediate solver step between two snapshots is
 *    still reachable by replay,
 *  - one serialized plant design per epoch, in exactly the shape
 *    buildSimFromPlantJson/deserializePlantDesign read, so a snapshot can be
 *    rebuilt into a running simulation outside the browser,
 *  - the event log (ruptures, scrams, scenario events, rebuilds).
 *
 * Nothing here is lossy: the bundle is the history, spelled as JSON. That
 * costs about 100 KB per snapshot for an Xe-100-sized plant (~98 MB for a
 * full 1000-snapshot history), which is why writeHistoryBundle yields the
 * JSON in chunks instead of returning one huge string - see its comment.
 *
 * Browser-side and Node-side both use this module: it touches neither the DOM
 * nor the filesystem. scripts/history-bundle.ts is the Node-side reader.
 */

import { serializeSimulationState, deserializeSimulationState } from '../simulation/serialization';
import type { SimulationState } from '../simulation/types';
import type { StateHistory, HistoryEvent, HistoryEpoch, FlowRatesContext } from './state-history';

export const HISTORY_BUNDLE_KIND = 'meltdown-history-bundle';
export const HISTORY_BUNDLE_VERSION = 1;

/** What StateHistory.exportForSave() hands over (the live, Map-bearing form). */
export type ExportedHistory = ReturnType<StateHistory['exportForSave']>;

/** One snapshot, JSON-shaped. Mirrors StateSnapshot minus the live state. */
export interface BundleSnapshot {
  simTime: number;
  stepNumber: number;
  wallTime: number;
  isSecondMarker: boolean;
  kind: string;
  epoch: number;
  seq: number;
  /** Map entries, or null when the snapshot had no solver context. */
  flowRates: Array<[string, { dMass: number; dEnergy: number }]> | null;
  /** serializeSimulationState output. */
  state: unknown;
}

export interface HistoryBundle {
  kind: typeof HISTORY_BUNDLE_KIND;
  version: typeof HISTORY_BUNDLE_VERSION;
  savedAt: string;
  /** The scenario/save name the run was going under, when it had one. */
  runName?: string;
  /** Sim time of the live head at export, which may be past the last snapshot. */
  headTime: number;
  /** 1 = every retained snapshot; n = every nth (endpoints always kept). */
  stride: number;
  /** Time window the export was limited to, if any. */
  window: { tMin: number; tMax: number } | null;
  /** Snapshot count before stride/window were applied. */
  retainedCount: number;
  epochs: HistoryEpoch[];
  events: HistoryEvent[];
  /** `dropped` is how many steps the log's ceiling discarded from its front:
   *  0 = the whole run is step-exact replayable, >0 = not before dt[0]'s time,
   *  -1 = unknown (a history saved before the count was tracked). */
  dtLog: { step: number[]; time: number[]; dt: number[]; dropped?: number };
  snapshots: BundleSnapshot[];
}

export interface BundleOptions {
  /** Keep every nth snapshot (default 1). Endpoints are always kept. */
  stride?: number;
  /** Restrict to snapshots in [tMin, tMax]. */
  tMin?: number;
  tMax?: number;
  runName?: string;
  /** Live head time, when it is newer than the last snapshot. */
  headTime?: number;
}

/**
 * Which snapshots an export would include, as indices into the history.
 *
 * Separate from the writer so the UI can size an export (count x ~100 KB)
 * before committing to it, using exactly the selection the writer will use.
 */
export function selectSnapshots(
  snapshots: Array<{ simTime: number }>,
  opts: BundleOptions = {}
): number[] {
  const stride = Math.max(1, Math.floor(opts.stride ?? 1));
  const tMin = opts.tMin ?? -Infinity;
  const tMax = opts.tMax ?? Infinity;
  const inWindow: number[] = [];
  for (let i = 0; i < snapshots.length; i++) {
    const t = snapshots[i].simTime;
    if (t >= tMin && t <= tMax) inWindow.push(i);
  }
  if (stride === 1 || inWindow.length === 0) return inWindow;
  const kept = inWindow.filter((_, k) => k % stride === 0);
  // The last snapshot is the run's end state - the single most interesting
  // one - so never let stride drop it.
  const last = inWindow[inWindow.length - 1];
  if (kept[kept.length - 1] !== last) kept.push(last);
  return kept;
}

/**
 * Rough size of the export in bytes, for telling the user what they are about
 * to download.
 *
 * Measured, not assumed: one selected snapshot is actually serialized and its
 * length scaled by the count, so the figure tracks the plant's size instead of
 * a constant that would be wrong for every plant but the one it was taken
 * from. Snapshots of one plant differ in length only in their digits, so one
 * sample is representative; the envelope (dt log, events, designs) is added.
 */
export function estimateBundleBytes(
  exported: ExportedHistory,
  opts: BundleOptions = {}
): { count: number; bytes: number } {
  const indices = selectSnapshots(exported.snapshots, opts);
  if (indices.length === 0) return { count: 0, bytes: 0 };
  const sample = JSON.stringify(serializeSimulationState(
    exported.snapshots[indices[indices.length - 1]].state
  )).length;
  const envelope = JSON.stringify({
    epochs: exported.epochs,
    events: exported.events,
    dtLog: { step: exported.dtLogStep, time: exported.dtLogTime, dt: exported.dtLogDt },
  }).length;
  return { count: indices.length, bytes: envelope + indices.length * sample };
}

function flowRatesToEntries(f: FlowRatesContext): BundleSnapshot['flowRates'] {
  return f ? Array.from(f.entries()) : null;
}

/**
 * Yield the bundle as a sequence of JSON text chunks, envelope first and then
 * one chunk per snapshot.
 *
 * A full history is ~98 MB of JSON for an Xe-100-sized plant. Building that as
 * a single string means a 98 MB string on top of the snapshots already in
 * memory, right when the tab is holding a thousand live states; handing the
 * chunks straight to a Blob keeps the extra to one snapshot at a time. The
 * output is still ordinary JSON - the chunk boundaries are not meaningful to
 * the reader.
 */
export function* writeHistoryBundle(
  exported: ExportedHistory,
  opts: BundleOptions = {}
): Generator<string> {
  const indices = selectSnapshots(exported.snapshots, opts);
  const header: Omit<HistoryBundle, 'snapshots'> = {
    kind: HISTORY_BUNDLE_KIND,
    version: HISTORY_BUNDLE_VERSION,
    savedAt: new Date().toISOString(),
    ...(opts.runName ? { runName: opts.runName } : {}),
    headTime: opts.headTime ?? (exported.snapshots.length > 0
      ? exported.snapshots[exported.snapshots.length - 1].simTime
      : 0),
    stride: Math.max(1, Math.floor(opts.stride ?? 1)),
    window: opts.tMin !== undefined || opts.tMax !== undefined
      ? { tMin: opts.tMin ?? -Infinity, tMax: opts.tMax ?? Infinity }
      : null,
    retainedCount: exported.snapshots.length,
    epochs: exported.epochs,
    events: exported.events,
    dtLog: {
      step: exported.dtLogStep,
      time: exported.dtLogTime,
      dt: exported.dtLogDt,
      dropped: exported.dtLogDropped,
    },
  };
  // The envelope is emitted with an open "snapshots" array that the snapshot
  // chunks fill; everything before it is small enough to stringify at once.
  const envelope = JSON.stringify(header);
  yield envelope.slice(0, envelope.length - 1) + ',"snapshots":[';
  for (let k = 0; k < indices.length; k++) {
    const s = exported.snapshots[indices[k]];
    const entry: BundleSnapshot = {
      simTime: s.simTime,
      stepNumber: s.stepNumber,
      wallTime: s.wallTime,
      isSecondMarker: s.isSecondMarker,
      kind: s.kind,
      epoch: s.epoch,
      seq: s.seq,
      flowRates: flowRatesToEntries(s.flowRates),
      state: serializeSimulationState(s.state),
    };
    yield (k > 0 ? ',' : '') + JSON.stringify(entry);
  }
  yield ']}';
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/**
 * Validate a parsed bundle, loudly. A bundle that is the wrong kind, the wrong
 * version, or missing a piece that resume depends on is an error rather than
 * something to patch up: a silently half-restored run would be analyzed as if
 * it were the real one.
 */
export function checkHistoryBundle(data: unknown): HistoryBundle {
  if (!data || typeof data !== 'object') {
    throw new Error('[history-bundle] Not an object - this is not a history bundle');
  }
  const b = data as Partial<HistoryBundle>;
  if (b.kind !== HISTORY_BUNDLE_KIND) {
    throw new Error(
      `[history-bundle] Wrong file kind "${String(b.kind)}" - expected "${HISTORY_BUNDLE_KIND}". ` +
      `A saved configuration (.json from Export in the save/load panel) is a different file: ` +
      `it holds the design and final state, not the history.`
    );
  }
  if (b.version !== HISTORY_BUNDLE_VERSION) {
    throw new Error(
      `[history-bundle] Bundle version ${String(b.version)} is not supported ` +
      `(this build reads version ${HISTORY_BUNDLE_VERSION}).`
    );
  }
  if (!Array.isArray(b.snapshots)) throw new Error('[history-bundle] No snapshots array');
  if (!Array.isArray(b.epochs)) throw new Error('[history-bundle] No epochs array');
  if (!b.dtLog || !Array.isArray(b.dtLog.step) || !Array.isArray(b.dtLog.dt)) {
    throw new Error('[history-bundle] No dt log - intermediate steps would not be replayable');
  }
  if (!Array.isArray(b.events)) throw new Error('[history-bundle] No events array');
  return b as HistoryBundle;
}

/** A bundle snapshot restored into a live SimulationState. */
export interface RestoredSnapshot {
  simTime: number;
  stepNumber: number;
  kind: string;
  epoch: number;
  seq: number;
  state: SimulationState;
  flowRates: Map<string, { dMass: number; dEnergy: number }> | undefined;
}

/** Restore one snapshot (by index) into a live state. */
export function restoreSnapshot(bundle: HistoryBundle, index: number): RestoredSnapshot {
  const s = bundle.snapshots[index];
  if (!s) {
    throw new Error(
      `[history-bundle] No snapshot at index ${index} (bundle has ${bundle.snapshots.length})`
    );
  }
  return restoreBundleSnapshot(s);
}

/** Restore a snapshot read on its own, without the bundle around it (the
 *  streaming readers in scripts/lib/bundle-stream.ts hand these over). */
export function restoreBundleSnapshot(s: BundleSnapshot): RestoredSnapshot {
  return {
    simTime: s.simTime,
    stepNumber: s.stepNumber,
    kind: s.kind,
    epoch: s.epoch,
    seq: s.seq,
    state: deserializeSimulationState(s.state as Record<string, unknown>),
    flowRates: s.flowRates ? new Map(s.flowRates) : undefined,
  };
}

/** Index of the snapshot nearest a time. */
export function nearestSnapshotIndex(bundle: HistoryBundle, time: number): number {
  if (bundle.snapshots.length === 0) {
    throw new Error('[history-bundle] Bundle holds no snapshots');
  }
  let best = 0;
  for (let i = 1; i < bundle.snapshots.length; i++) {
    if (Math.abs(bundle.snapshots[i].simTime - time) <
        Math.abs(bundle.snapshots[best].simTime - time)) {
      best = i;
    }
  }
  return best;
}

/**
 * The plant design a snapshot belongs to. Needed to rebuild the simulation
 * (operators, geometry) before swapping the state in - a snapshot alone is not
 * a runnable plant.
 */
export function designForSnapshot(bundle: HistoryBundle, index: number): Record<string, unknown> {
  const snap = bundle.snapshots[index];
  if (!snap) {
    throw new Error(`[history-bundle] No snapshot at index ${index}`);
  }
  return designForEpoch(bundle, snap.epoch);
}

/** The plant design of an epoch, by id. */
export function designForEpoch(
  bundle: Omit<HistoryBundle, 'snapshots'>,
  epochId: number
): Record<string, unknown> {
  const epoch = bundle.epochs.find((e) => e.id === epochId);
  if (!epoch) {
    throw new Error(
      `[history-bundle] Epoch ${epochId} is not in the bundle ` +
      `(epochs present: ${bundle.epochs.map((e) => e.id).join(', ') || 'none'})`
    );
  }
  if (!epoch.design) {
    throw new Error(
      `[history-bundle] Epoch ${epoch.id} ("${epoch.label}") carries no plant design, ` +
      `so its snapshots cannot be rebuilt into a running simulation. Histories recorded ` +
      `before epochs existed, or imported from a save that lacked them, look like this.`
    );
  }
  return epoch.design as Record<string, unknown>;
}
