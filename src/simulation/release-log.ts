/**
 * The release log: what left the plant, when, from which opening, how high and
 * how buoyant. It is the plant's half of the offsite consequence model
 * (src/consequences/), which reads it and never writes back.
 *
 * `environmentalRelease` only keeps running totals, and a dose needs more: iodine
 * let go an hour after shutdown is not iodine let go after a week, and a hot
 * plume from a stack does not land where a cold leak at the ground does.
 *
 * OPTIONAL, and nothing at all when it is off: `state.releaseLog` is absent, the
 * transport operators skip their one extra booking, and the operator below
 * returns at once. PlantState.consequences turns it on. On, it watches: it feeds
 * nothing back, so the plant computes exactly the same numbers either way
 * (scripts/test-release-log.ts).
 *
 * The amounts go through the integrator with the other release books, so they
 * are as exact as those are; the bins they are cut into end on step ends.
 */
import type { FlowConnection, SimulationState } from './types';
import type { ConstraintOperator } from './rk45-solver';
import { cloneSimulationState } from './solver';
import { DECAY_HEAT_GROUPS } from './operators/neutronics';
import { CORE_MOL_PER_W, FP_SPECIES, type FpMoles } from './fission-products';

/** What is booked per opening, in the order the amounts are kept in. */
export const RELEASE_BOOKS = ['xe', 'aerosol', 'gasMass', 'steamMass', 'liquidMass', 'molK'] as const;
export type ReleaseBook = typeof RELEASE_BOOKS[number];
/** Amounts per opening (connection id): mol, mol, kg, kg, kg, mol*K. */
export type ReleaseBooks = Map<string, number[]>;

export const DEFAULT_RELEASE_BIN_S = 600;

/** What an equilibrium core holds per watt it is rated at, mol/W, is
 *  fission-products.ts (CORE_MOL_PER_W). The noble gas figure is re-exported
 *  here because the consequence model reads a core's rated power back off it. */
export const NOBLE_MOL_PER_W = CORE_MOL_PER_W.Xe;

/** One opening's release over one bin. Never mutated once written. */
export interface ReleaseSegment {
  path: string;
  start: number;       // s, simulated time
  end: number;
  xe: number;          // mol of fission-product noble gas
  aerosol: number;     // mol of fission-product aerosol, every class summed
  gasMass: number;     // kg of everything non-condensable, the two above included
  steamMass: number;   // kg
  liquidMass: number;  // kg - runs onto the ground; carries no aerosol in this model
  /** Moles of gas and steam times the temperature they left at, mol*K: with
   *  the mass, all it takes to say how buoyant the plume is. */
  molK: number;
  height: number;      // m, opening above the ground under the part it is in
}

/** Fuel whose fission products have one history: the core, or one pool's. */
export interface ReleaseSource {
  /** s out of the reactor when the run began; null = the core of this plant. */
  coolingAge: number | null;
  /** mol of each class it started with (fission-products.ts, FP_SPECIES). */
  initial: FpMoles;
}

/** What the fuel did over a bin, which is what its nuclides follow. */
export interface FuelHistoryBin {
  start: number;
  end: number;
  power: number;       // W, mean fission power
  /** mol of each class let go by each source since the run began, as of
   *  `end`: one array per class, indexed by source. */
  gone: Readonly<Record<string, readonly number[]>>;
}

export interface ReleaseLog {
  binLength: number;            // s
  startedAt: number;            // s - the run may have been going before it was turned on
  /** W the core ran at before: what its decay heat stood at, as fission power. */
  priorPower: number;
  sources: readonly ReleaseSource[];
  segments: readonly ReleaseSegment[];
  history: readonly FuelHistoryBin[];
  // The bin being filled
  binStart: number;
  lastPower: number;            // W
  fissionEnergy: number;        // J since binStart
  open: ReleaseBooks;
}

// --- Books carried by the integrator ---------------------------------------

export function bookRelease(books: ReleaseBooks, path: string, amounts: readonly number[], factor = 1): void {
  const b = books.get(path);
  if (!b) { books.set(path, amounts.map(a => a * factor)); return; }
  for (let i = 0; i < b.length; i++) b[i] += amounts[i] * factor;
}

export function addReleaseBooks(target: ReleaseBooks, source: ReleaseBooks, factor = 1): void {
  for (const [path, amounts] of source) bookRelease(target, path, amounts, factor);
}

export function cloneReleaseLog(log: ReleaseLog): ReleaseLog {
  // Everything written is immutable and shared; only the open bin is copied
  const open: ReleaseBooks = new Map();
  for (const [path, amounts] of log.open) open.set(path, [...amounts]);
  return { ...log, open };
}

// --- Building it ------------------------------------------------------------

function fuelBySource(state: SimulationState): Map<number | null, { initial: FpMoles; held: FpMoles }> {
  const by = new Map<number | null, { initial: FpMoles; held: FpMoles }>();
  for (const node of state.thermalNodes.values()) {
    const fp = node.fissionProducts;
    if (!fp) continue;
    const key = fp.coolingAge ?? null;
    const s = by.get(key) ?? { initial: {}, held: {} };
    for (const sp of FP_SPECIES) {
      // Fuel that only moved (a spilled heap) has no initial share of its own
      s.initial[sp] = (s.initial[sp] ?? 0) + (fp.initial?.[sp] ?? 0);
      s.held[sp] = (s.held[sp] ?? 0) + (fp.inventory[sp] ?? 0);
    }
    by.set(key, s);
  }
  return by;
}

export function createReleaseLog(state: SimulationState, binLength = DEFAULT_RELEASE_BIN_S): ReleaseLog {
  if (!(binLength > 0)) throw new Error(`[ReleaseLog] bin length must be positive, got ${binLength} s`);
  const n = state.neutronics;
  const held = DECAY_HEAT_GROUPS.reduce((s, g) => s + g.fraction, 0);
  return {
    binLength,
    startedAt: state.time,
    priorPower: (n.decayHeatPools ?? []).reduce((s, q) => s + q, 0) / held,
    sources: [...fuelBySource(state)].map(([coolingAge, s]) => ({ coolingAge, initial: s.initial })),
    segments: [],
    history: [],
    binStart: state.time,
    lastPower: n.coreId ? n.power : 0,
    fissionEnergy: 0,
    open: new Map(),
  };
}

/** Height of a connection's opening to the outside above the ground there (m). */
export function releaseHeight(state: SimulationState, conn: FlowConnection): number {
  const from = state.flowNodes.get(conn.fromNodeId), to = state.flowNodes.get(conn.toNodeId);
  if (!from || !to) throw new Error(`[ReleaseLog] '${conn.id}' has an end that is not there`);
  if (conn.exhaust) return conn.exhaust.stackHeight;
  const fromInside = !from.isBoundary;
  const node = fromInside ? from : to;
  const local = fromInside ? conn.fromElevation : conn.toElevation;
  return node.elevation + (local ?? (node.height ?? 0) / 2) - (node.groundHeight ?? 0);
}

/** The bin so far, as the segments and history it would be written as now. */
function closeBin(state: SimulationState, log: ReleaseLog): { segments: ReleaseSegment[]; history: FuelHistoryBin } {
  const start = log.binStart, end = state.time;
  const segments: ReleaseSegment[] = [];
  for (const [path, a] of log.open) {
    if (!a.some(x => x > 0)) continue;
    const conn = state.flowConnections.find(c => c.id === path);
    if (!conn) throw new Error(`[ReleaseLog] '${path}' released something and is no longer in the plant`);
    segments.push({
      path, start, end, xe: a[0], aerosol: a[1], gasMass: a[2], steamMass: a[3], liquidMass: a[4], molK: a[5],
      height: releaseHeight(state, conn),
    });
  }
  const now = fuelBySource(state);
  const gone: Record<string, number[]> = {};
  for (const sp of FP_SPECIES) {
    gone[sp] = log.sources.map(s => {
      const start = s.initial[sp] ?? 0;
      const f = now.get(s.coolingAge);
      // Fuel that is no longer in the plant at all has let go of everything
      return f ? start - (f.held[sp] ?? 0) : start;
    });
  }
  return {
    segments,
    history: { start, end, power: log.fissionEnergy / (end - start), gone },
  };
}

/** What the consequence model reads. */
export type ReleaseRecord = Pick<ReleaseLog, 'startedAt' | 'priorPower' | 'sources' | 'segments' | 'history'>;

/** The whole log up to now, the part-filled bin included. */
export function readReleaseLog(state: SimulationState): ReleaseRecord | undefined {
  const log = state.releaseLog;
  if (!log) return undefined;
  if (!(state.time > log.binStart)) return log;
  const bin = closeBin(state, log);
  return { ...log, segments: [...log.segments, ...bin.segments], history: [...log.history, bin.history] };
}

/** The log with its bin written up early, for a plant about to be edited: an
 *  opening that has let something go may not be there afterwards. */
export function cutReleaseLog(state: SimulationState): ReleaseLog {
  const log = state.releaseLog!;
  if (!(state.time > log.binStart)) return log;
  const bin = closeBin(state, log);
  return {
    ...log, segments: [...log.segments, ...bin.segments], history: [...log.history, bin.history],
    binStart: state.time, fissionEnergy: 0, open: new Map(),
  };
}

/** Cuts the log into bins. Only ever sees accepted steps. */
export class ReleaseLogOperator implements ConstraintOperator {
  name = 'ReleaseLog';
  postAcceptOnly = true;

  applyConstraints(state: SimulationState, dt?: number): SimulationState {
    if (!state.releaseLog || dt === undefined || !(dt > 0)) return state;
    const next = cloneSimulationState(state);
    const log = next.releaseLog!;
    const power = next.neutronics.coreId ? next.neutronics.power : 0;
    log.fissionEnergy += 0.5 * (log.lastPower + power) * dt;
    log.lastPower = power;
    if (next.time - log.binStart >= log.binLength) {
      const bin = closeBin(next, log);
      log.segments = [...log.segments, ...bin.segments];
      log.history = [...log.history, bin.history];
      log.binStart = next.time;
      log.fissionEnergy = 0;
      log.open = new Map();
    }
    return next;
  }
}
