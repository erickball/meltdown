/**
 * Read a history bundle without ever holding it in one string.
 *
 * A real run's bundle runs to hundreds of megabytes (a 3325-state Xe-100 run
 * is 636 MB), and V8 caps a single string near 512 MB - so
 * JSON.parse(readFileSync(file, 'utf-8')) throws on exactly the files the
 * export exists to produce. This reads the file as bytes and hands back the
 * envelope on its own, then the snapshots one at a time, so peak memory is one
 * snapshot (~200 KB) rather than the whole run.
 *
 * It is a scanner, not a JSON parser: it tracks brace/bracket depth and string
 * state over raw bytes to find the byte range of each snapshot object, and
 * hands those ranges to JSON.parse individually. Byte-level scanning is safe
 * for UTF-8 because every continuation byte is >= 0x80 and so can never be
 * mistaken for a structural character.
 *
 * Two passes are offered because most questions do not need the states:
 * streamHeads parses only each snapshot's leading metadata (time, step, kind,
 * epoch, seq - all of which the writer emits before the bulky `state`), which
 * is what indexing, `info` and "find the state nearest t" need; streamSnapshots
 * parses them in full.
 */

import * as fs from 'fs';
import { checkHistoryBundle, type HistoryBundle, type BundleSnapshot } from '../../src/game/history-bundle';

const QUOTE = 0x22, BACKSLASH = 0x5c, COLON = 0x3a;
const LBRACE = 0x7b, RBRACE = 0x7d, LBRACKET = 0x5b, RBRACKET = 0x5d;
const CHUNK = 1 << 22; // 4 MiB

/** A bundle's envelope: everything except the snapshots. */
export interface BundleEnvelope extends Omit<HistoryBundle, 'snapshots'> {
  snapshots: never[];
  /** Byte offset just past the '[' that opens the snapshots array. */
  snapshotsAt: number;
}

/** A snapshot's metadata plus where its JSON lives in the file. */
export interface SnapshotHead {
  simTime: number;
  stepNumber: number;
  kind: string;
  epoch: number;
  seq: number;
  isSecondMarker: boolean;
  start: number;
  end: number;
}

class Scanner {
  inString = false;
  private escaped = false;
  depth = 0;

  /** Advance by one byte, maintaining string state and nesting depth. */
  push(b: number): void {
    if (this.inString) {
      if (this.escaped) this.escaped = false;
      else if (b === BACKSLASH) this.escaped = true;
      else if (b === QUOTE) this.inString = false;
      return;
    }
    if (b === QUOTE) this.inString = true;
    else if (b === LBRACE || b === LBRACKET) this.depth++;
    else if (b === RBRACE || b === RBRACKET) this.depth--;
  }

  get wasEscaped(): boolean { return this.escaped; }
}

/**
 * Find where the snapshots array starts, and parse everything before it.
 *
 * The array is located structurally - the depth-1 key "snapshots" whose value
 * is an array - rather than by searching for a marker string, which a
 * component label inside the embedded plant design could impersonate. A
 * depth-1 string only counts as a key when a ':' follows it, for the same
 * reason: a VALUE of "snapshots" must not be mistaken for the key.
 */
export function readEnvelope(file: string, chunk = CHUNK): BundleEnvelope {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(chunk);
    const sc = new Scanner();
    let pos = 0;
    let textBytes: number[] = [];
    let inCandidate = false;
    let candidate = '';
    let candidateStart = -1;
    let awaitingColon = false;
    let keyAt = -1;
    let expectArray = false;

    for (;;) {
      const n = fs.readSync(fd, buf, 0, chunk, pos);
      if (n === 0) break;
      for (let i = 0; i < n; i++) {
        const b = buf[i];
        const at = pos + i;

        if (expectArray) {
          if (b !== LBRACKET) {
            throw new Error(
              `[bundle-stream] The "snapshots" key at byte ${keyAt} is not an array - ` +
              `this file is not a history bundle this build can read.`);
          }
          const head = Buffer.allocUnsafe(keyAt);
          fs.readSync(fd, head, 0, keyAt, 0);
          const envelope = checkHistoryBundle(
            JSON.parse(head.toString('utf-8') + '"snapshots":[]}')
          ) as BundleEnvelope;
          envelope.snapshotsAt = at + 1;
          return envelope;
        }

        const wasInString = sc.inString;
        if (!wasInString && b === QUOTE && sc.depth === 1) {
          inCandidate = true;
          textBytes = [];
          candidateStart = at;
        } else if (inCandidate && wasInString && b === QUOTE && !sc.wasEscaped) {
          candidate = Buffer.from(textBytes).toString('utf-8');
          inCandidate = false;
          awaitingColon = true;
        } else if (inCandidate && wasInString) {
          textBytes.push(b);
        } else if (awaitingColon) {
          // JSON.stringify emits no whitespace, so the colon is immediate.
          if (b === COLON && candidate === 'snapshots') {
            keyAt = candidateStart;
            expectArray = true;
          }
          awaitingColon = false;
        }
        sc.push(b);
      }
      pos += n;
    }
    throw new Error(
      `[bundle-stream] ${file} has no "snapshots" array at the top level - ` +
      `it is not a history bundle this build can read.`);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Yield the byte range of every snapshot object, parsing nothing.
 *
 * `from` is the envelope's snapshotsAt.
 */
function* objectRanges(file: string, from: number, chunk = CHUNK): Generator<{ start: number; end: number }> {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(chunk);
    const sc = new Scanner();
    let pos = from;
    let start = -1;
    for (;;) {
      const n = fs.readSync(fd, buf, 0, chunk, pos);
      if (n === 0) break;
      for (let i = 0; i < n; i++) {
        const b = buf[i];
        if (start < 0 && !sc.inString && b === LBRACE && sc.depth === 0) start = pos + i;
        sc.push(b);
        if (start >= 0 && !sc.inString && b === RBRACE && sc.depth === 0) {
          yield { start, end: pos + i + 1 };
          start = -1;
        }
      }
      pos += n;
    }
    if (start >= 0) {
      throw new Error('[bundle-stream] File ends in the middle of a snapshot - truncated export?');
    }
  } finally {
    fs.closeSync(fd);
  }
}

function readRange(fd: number, start: number, end: number): string {
  const buf = Buffer.allocUnsafe(end - start);
  fs.readSync(fd, buf, 0, end - start, start);
  return buf.toString('utf-8');
}

/** How much of a snapshot object to read when only its metadata is wanted. */
const HEAD_BYTES = 1 << 16;

/**
 * Yield each snapshot's metadata and byte range, without parsing its state.
 *
 * Exact, not a guess: the writer emits every metadata field before
 * `flowRates`, so the object's text up to that key, closed with a brace, is a
 * complete JSON object of just the metadata.
 */
export function* streamHeads(file: string, from: number, chunk = CHUNK): Generator<SnapshotHead> {
  const fd = fs.openSync(file, 'r');
  try {
    for (const { start, end } of objectRanges(file, from, chunk)) {
      const want = Math.min(HEAD_BYTES, end - start);
      const text = readRange(fd, start, start + want);
      const cut = text.indexOf(',"flowRates"');
      if (cut < 0) {
        throw new Error(
          `[bundle-stream] The snapshot at byte ${start} has no "flowRates" key in its ` +
          `first ${want} bytes, so its metadata cannot be read without the whole state. ` +
          `Was this file written by a different version of the exporter?`);
      }
      const meta = JSON.parse(text.slice(0, cut) + '}') as Omit<SnapshotHead, 'start' | 'end'>;
      yield { ...meta, start, end };
    }
  } finally {
    fs.closeSync(fd);
  }
}

/** Yield every snapshot, parsed in full, one at a time. */
export function* streamSnapshots(file: string, from: number, chunk = CHUNK): Generator<BundleSnapshot> {
  const fd = fs.openSync(file, 'r');
  try {
    for (const { start, end } of objectRanges(file, from, chunk)) {
      yield JSON.parse(readRange(fd, start, end)) as BundleSnapshot;
    }
  } finally {
    fs.closeSync(fd);
  }
}

/** One snapshot, by the byte range a head gave. */
export function readSnapshotAt(file: string, start: number, end: number): BundleSnapshot {
  const fd = fs.openSync(file, 'r');
  try {
    return JSON.parse(readRange(fd, start, end)) as BundleSnapshot;
  } finally {
    fs.closeSync(fd);
  }
}
