/**
 * Kills a test process that stops making progress.
 *
 * A test run that hangs is not merely slow: nothing ever reaps it. The process
 * that launched it (a shell, a session, run-tests.ts) can go away, and the test
 * keeps spinning - on 2026-12-17 six `test-plant-scenarios.ts` runs from
 * 2026-12-12 were still alive, orphaned, five days later, three node processes
 * each.
 *
 * Nothing INSIDE the stuck process can notice on its own. A hung test is spinning
 * synchronously inside the solver, so the main thread never returns to the event
 * loop: a setTimeout, an unhandled-rejection hook and an EPIPE handler on a
 * broken stdout all wait behind the very loop they are meant to interrupt, and
 * fire never. So the watchdog lives on its own thread, which keeps running while
 * the main thread spins, and writes with fs.writeSync (a worker's console.log is
 * posted to the main thread to print, which a stuck main thread never does).
 *
 * That thread runs an inline JS string rather than a module of its own, and has
 * to: resolving a .ts entry point goes through the loader hooks tsx registered
 * on the MAIN thread, so a worker that needs them never finishes loading once
 * the main thread is wedged - which is precisely when the watchdog is needed.
 * The one rule with any content in it, creditedGap, is defined below in
 * TypeScript and embedded into that string by `.toString()`, so the tests and
 * the thread share a single definition.
 *
 * The limit is per TEST, not per run: `noteProgress` is called as each test
 * starts, and the watchdog only fires when a single test has sat there past the
 * limit. A suite of 80 legitimate 30-second tests is not a stall; one test alone
 * for 15 minutes is.
 *
 * TEST_STALL_S overrides the limit in seconds; TEST_STALL_S=0 switches it off,
 * which is what a deliberately long run under the harness wants. Only test
 * scripts arm it (the first `test()` call does) - the probe-* scripts share this
 * harness and are expected to run for hours.
 */
import { Worker } from 'worker_threads';

/** Longest single test as of 2026-12-17 is about 5 minutes (check-triso-release). */
const DEFAULT_STALL_S = 900;

/** How often the watchdog thread looks at the clock. */
export const TICK_MS = 1000;

/**
 * A gap between ticks longer than this did not happen inside the process: the
 * machine was asleep. Well above any scheduling delay a 1 s timer can suffer
 * with a dozen tests running at once, and far below the minutes-to-hours a
 * suspend lasts.
 */
export const SUSPEND_GAP_MS = 30_000;

/**
 * How much idle time a tick contributes, given the wall-clock gap since the one
 * before it.
 *
 * The watchdog cannot measure idleness as "now minus the last progress", because
 * wall clocks count time the machine spent suspended. A laptop that sleeps
 * overnight resumes with an eight-hour gap and looks exactly like a wedged
 * solver - and did: the first time this watchdog fired in anger, on 2026-12-18,
 * it killed a healthy `npm test` that had slept, reporting 29348 s of wall time
 * for a suite that had passed in 290 s an hour before.
 *
 * Counting only the gaps that a running process could actually have produced
 * fixes that, and costs nothing against a hang: the watchdog thread goes on
 * ticking once a second while the main thread spins, which is the premise of
 * this whole file.
 *
 * KEEP THIS SELF-CONTAINED - it is embedded in the thread by `.toString()`, so
 * anything it closes over is a ReferenceError there, and a watchdog thread that
 * throws on its first tick guards nothing. `test-stall-watchdog.ts` runs a real
 * hang against a real worker, which is what would catch that.
 */
export function creditedGap(deltaMs: number, suspendGapMs: number): number {
  if (!(deltaMs > 0)) return 0;
  return deltaMs <= suspendGapMs ? deltaMs : 0;
}

/**
 * The watchdog thread. Every message from the main thread is itself the proof of
 * progress, so an idle stretch longer than the limit means that test never
 * returned. `creditedGap` arrives as source text (see the file header) - tsx has
 * already stripped the types by the time it is read, so what embeds here is JS.
 */
const WATCHDOG_SOURCE = `
const fs = require('fs');
const { workerData, parentPort } = require('worker_threads');
const creditedGap = ${creditedGap.toString()};

let label = '(before the first test)';
let idleMs = 0;
let lastTick = Date.now();

parentPort.on('message', (name) => { label = name; idleMs = 0; lastTick = Date.now(); });

setInterval(() => {
  const now = Date.now();
  idleMs += creditedGap(now - lastTick, workerData.suspendGapMs);
  lastTick = now;
  if (idleMs < workerData.stallMs) return;
  fs.writeSync(2,
    '\\n\\x1b[31mSTALL WATCHDOG\\x1b[0m: no progress for ' + (idleMs / 1000).toFixed(0) + ' s' +
    ' (limit ' + (workerData.stallMs / 1000).toFixed(0) + ' s)\\n' +
    '  script: ' + workerData.script + '\\n' +
    '  stuck in: ' + label + '\\n' +
    '  Killing this process - a hung test is a failure, not something to leave running.\\n' +
    '  Set TEST_STALL_S (seconds, 0 disables) if this test is legitimately that slow.\\n');
  process.kill(process.pid, 'SIGKILL');
}, workerData.tickMs).unref();
`;

let watchdog: Worker | null = null;
let armed = false;

function stallMs(): number {
  const raw = process.env.TEST_STALL_S;
  if (raw === undefined) return DEFAULT_STALL_S * 1000;
  const seconds = Number(raw);
  // A typo here would silently disable the watchdog, which is the whole point of it.
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new Error(`TEST_STALL_S must be a non-negative number of seconds, got ${JSON.stringify(raw)}`);
  }
  return seconds * 1000;
}

/**
 * Report that the process is still working, and start the watchdog the first
 * time. Safe to call from anywhere a long test wants to prove it is alive.
 */
export function noteProgress(label: string): void {
  if (!armed) {
    armed = true;
    const ms = stallMs();
    if (ms === 0) return;
    watchdog = new Worker(WATCHDOG_SOURCE, {
      eval: true,
      workerData: {
        stallMs: ms, script: process.argv[1],
        tickMs: TICK_MS, suspendGapMs: SUSPEND_GAP_MS,
      },
      stdout: false,
      stderr: false,
    });
    // unref so the watchdog never keeps an otherwise-finished process alive;
    // its timer still runs for as long as the process does.
    watchdog.unref();
  }
  watchdog?.postMessage(label);
}
