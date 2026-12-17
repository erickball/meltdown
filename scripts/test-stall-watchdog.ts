/**
 * A test that hangs gets killed instead of orphaned.
 *
 * This is the one test that cannot check its subject in-process - the watchdog
 * ends the process it guards - so it runs itself as a child with `--hang` and a
 * two-second limit, and checks that the child dies, says why, and reports
 * failure. `--hang` starts with a dash, so the harness's name filter ignores it.
 *
 * The timings here are the point of the test and not padding: the child must die
 * well inside CHILD_TIMEOUT_S while spinning synchronously, which is the case
 * no in-process timer can catch.
 */
import { spawnSync } from 'child_process';
import { test, assert, report } from './lib/sim-harness';

const STALL_S = 2;
const CHILD_TIMEOUT_S = 60;

if (process.argv.includes('--hang')) {
  // The child. A synchronous spin, the shape a wedged solver takes: no await,
  // no I/O, nothing that ever yields to the event loop.
  test('hangs on purpose', () => {
    for (;;) { /* spin until the watchdog kills us */ }
  });
  report('stall watchdog child');
}

test('a hung test is killed, and says what it was stuck in', () => {
  const t0 = Date.now();
  const child = spawnSync('npx', ['tsx', 'scripts/test-stall-watchdog.ts', '--hang'], {
    stdio: 'pipe', shell: true, encoding: 'utf-8',
    timeout: CHILD_TIMEOUT_S * 1000,
    env: { ...process.env, TEST_STALL_S: String(STALL_S) },
  });
  const seconds = (Date.now() - t0) / 1000;

  assert(child.signal !== 'SIGTERM', `the child outlived spawnSync's ${CHILD_TIMEOUT_S} s timeout: ` +
    'the watchdog never fired');
  assert(seconds < CHILD_TIMEOUT_S, `child took ${seconds.toFixed(1)} s to die`);
  const out = `${child.stdout}${child.stderr}`;
  assert(out.includes('STALL WATCHDOG'), `no watchdog message in the child's output:\n${out}`);
  assert(out.includes('hangs on purpose'),
    `the watchdog did not name the test it was stuck in:\n${out}`);
  assert(child.status !== 0, `a killed run must not report success (status ${child.status})`);
});

test('a limit of 0 switches the watchdog off', () => {
  // Nothing to kill here - the guard is that arming with TEST_STALL_S=0 does not
  // throw and does not kill a run that is working normally. A suite that cannot
  // opt out would have no way to make a deliberately long run. test-hx-geometry
  // is the stand-in for "a normal suite" in both of these: it is two seconds
  // long and it goes through the harness's test(), which is what arms the
  // watchdog (a suite with its own check() never arms it at all).
  const child = spawnSync('npx', ['tsx', 'scripts/test-hx-geometry.ts'], {
    stdio: 'pipe', shell: true, encoding: 'utf-8',
    timeout: CHILD_TIMEOUT_S * 1000,
    env: { ...process.env, TEST_STALL_S: '0' },
  });
  assert(child.status === 0,
    `a normal suite must still pass with the watchdog off:\n${child.stdout}${child.stderr}`);
});

test('a malformed limit fails loudly instead of disabling the watchdog', () => {
  const child = spawnSync('npx', ['tsx', 'scripts/test-hx-geometry.ts'], {
    stdio: 'pipe', shell: true, encoding: 'utf-8',
    timeout: CHILD_TIMEOUT_S * 1000,
    env: { ...process.env, TEST_STALL_S: 'ten minutes' },
  });
  assert(child.status !== 0, 'a bad TEST_STALL_S must not pass silently');
  assert(`${child.stdout}${child.stderr}`.includes('TEST_STALL_S must be'),
    `expected a TEST_STALL_S complaint:\n${child.stdout}${child.stderr}`);
});

report('stall watchdog');
