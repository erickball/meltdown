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
 * the main thread spins, and writes with fs.writeSync (console.log in a worker is
 * posted to the main thread to print, which a stuck main thread will never do).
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

/**
 * Plain JS, run on the watchdog thread. `label` is the test now running; each
 * message from the main thread is itself the proof of progress, so an idle
 * stretch longer than the limit means that test never returned.
 */
const WATCHDOG_SOURCE = `
const fs = require('fs');
const { workerData, parentPort } = require('worker_threads');
let label = '(before the first test)';
let last = Date.now();
parentPort.on('message', (name) => { label = name; last = Date.now(); });
setInterval(() => {
  const idle = Date.now() - last;
  if (idle < workerData.stallMs) return;
  fs.writeSync(2,
    '\\n\\x1b[31mSTALL WATCHDOG\\x1b[0m: no progress for ' + (idle / 1000).toFixed(0) + ' s' +
    ' (limit ' + (workerData.stallMs / 1000).toFixed(0) + ' s)\\n' +
    '  script: ' + workerData.script + '\\n' +
    '  stuck in: ' + label + '\\n' +
    '  Killing this process - a hung test is a failure, not something to leave running.\\n' +
    '  Set TEST_STALL_S (seconds, 0 disables) if this test is legitimately that slow.\\n');
  process.kill(process.pid, 'SIGKILL');
}, 1000).unref();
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
      workerData: { stallMs: ms, script: process.argv[1] },
      stdout: false,
      stderr: false,
    });
    // unref so the watchdog never keeps an otherwise-finished process alive;
    // its timer still runs for as long as the process does.
    watchdog.unref();
  }
  watchdog?.postMessage(label);
}
