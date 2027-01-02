/**
 * Test runner: the one list of what `npm test` runs, run several at a time.
 *
 *   npx tsx scripts/run-tests.ts            every test (npm test)
 *   npx tsx scripts/run-tests.ts --fast     the quick subset (npm run test:fast)
 *   npx tsx scripts/run-tests.ts --jobs 4   at most 4 at once (default: cores - 2, at most 12)
 *   npx tsx scripts/run-tests.ts flow pump  only tests whose file name contains one of these words
 *
 *   npx tsx scripts/run-tests.ts --report f.json   also write what failed there (ci-master.ts)
 *
 * Every run starts with tsc over src and over scripts (see typecheck below)
 * and runs no test if that fails. NO_TYPECHECK=1 skips it.
 *
 * Each test is its own process, so they cannot share state; none writes
 * files. A test's output is printed only if it fails (the last 60 lines),
 * so a run reads as one line per test with its wall time. The exit code is
 * non-zero if any test failed.
 *
 * FAST set (--fast): everything but the long tests listed at TESTS -
 * about a minute of wall time. It is what a change needs before landing; the
 * full set runs on master afterwards (ci-master.ts). Re-time when the list drifts: a full run prints every
 * test's wall time.
 */
import { spawn } from 'child_process';
import { writeFileSync } from 'fs';
import * as os from 'os';

interface TestDef { file: string; fast: boolean }

// `fast: false` marks the long ones (wall time running 4 at a time on 4 cores,
// 2026-12-28): test-plant-scenarios 134 s, check-spill-to-fire 132 s,
// test-rack-sections 40 s, test-otsg-flow-directions 37 s,
// check-moisture-separator 30 s, test-loop-authority 27 s,
// test-core-regions 28 s, check-pebble-spill 25 s, check-triso-release 18 s, test-pump-placement 17 s,
// test-draws-follow-step 14 s, test-continuous-loops 80 s, test-relief-timing 33 s.
// Of the others only test-pump-line (19 s) takes over 10 s, and most take
// about 1. When a change is in one of those areas, run the fast set plus that test by name (e.g. `--fast` then `relief-timing`).
//
// (test-leaks, on its own, 90 s.)
//
// The tests are started in this order, long ones first, and the first two set
// the wall time of a full run.
//
// What makes a test long is usually its tick: the dt given to run() CAPS the
// solver's step, so 20 ms costs five times what 100 ms does and buys nothing
// unless the test is about the step.
const TESTS: TestDef[] = [
  { file: 'scripts/test-plant-scenarios.ts', fast: false },
  { file: 'scripts/check-spill-to-fire.ts', fast: false },
  { file: 'scripts/test-leaks.ts', fast: false },
  { file: 'src/simulation/test-suite.ts', fast: true },
  { file: 'scripts/check-lattice-cell.ts', fast: true },
  { file: 'scripts/test-core-regions.ts', fast: false },
  { file: 'scripts/test-hx-geometry.ts', fast: true },
  { file: 'scripts/test-building-leakage.ts', fast: true },
  { file: 'scripts/test-building-exhaust.ts', fast: true },
  { file: 'scripts/test-building-wind.ts', fast: true },
  { file: 'scripts/test-vessel-volume.ts', fast: true },
  { file: 'scripts/test-flow-physics.ts', fast: true },
  { file: 'scripts/test-blowdown.ts', fast: true },
  { file: 'scripts/test-critical-flow.ts', fast: true },
  { file: 'scripts/test-coolant.ts', fast: true },
  { file: 'scripts/test-plain-liquid.ts', fast: true },
  { file: 'scripts/test-salt-pebbles.ts', fast: true },
  { file: 'scripts/test-salt-boiler.ts', fast: true },
  { file: 'scripts/test-sectioned-exchanger.ts', fast: false },
  { file: 'scripts/test-liquid-picker.ts', fast: true },
  { file: 'scripts/test-phase-settling.ts', fast: true },
  { file: 'scripts/test-separator.ts', fast: true },
  { file: 'scripts/test-gas-cushion-tangent.ts', fast: true },
  { file: 'scripts/test-trace-gas.ts', fast: true },
  { file: 'scripts/test-rack-sections.ts', fast: false },
  { file: 'scripts/test-condensing-line.ts', fast: true },
  { file: 'scripts/test-valve-fold.ts', fast: true },
  { file: 'scripts/test-locked-feed-line.ts', fast: false },
  { file: 'scripts/test-valve-seat.ts', fast: true },
  { file: 'scripts/test-loop-authority.ts', fast: false },
  { file: 'scripts/test-replay-seek.ts', fast: true },
  { file: 'scripts/test-history-epochs.ts', fast: true },
  { file: 'scripts/test-plant-swap.ts', fast: true },
  { file: 'scripts/test-history-bundle.ts', fast: true },
  { file: 'scripts/test-rupture-gate.ts', fast: true },
  { file: 'scripts/test-flap-opening.ts', fast: true },
  { file: 'scripts/test-running-tear.ts', fast: true },
  { file: 'scripts/test-tube-rupture.ts', fast: true },
  { file: 'scripts/test-hot-strength.ts', fast: true },
  { file: 'scripts/test-xe100-generator.ts', fast: true },
  { file: 'scripts/test-jet-pump.ts', fast: true },
  { file: 'scripts/test-trip-logic.ts', fast: true },
  { file: 'scripts/test-bwr4-mk2.ts', fast: false },
  { file: 'scripts/test-xe100-feed-share.ts', fast: true },
  { file: 'scripts/test-building-rooms.ts', fast: true },
  { file: 'scripts/test-building-room-wiring.ts', fast: true },
  { file: 'scripts/test-slab-break.ts', fast: true },
  { file: 'scripts/test-building-room-drawing.ts', fast: true },
  { file: 'scripts/test-building-wall-fill-align.ts', fast: true },
  { file: 'scripts/test-building-room-editing.ts', fast: true },
  { file: 'scripts/test-building-elevation-draw.ts', fast: true },
  { file: 'scripts/test-display-flow.ts', fast: true },
  { file: 'scripts/test-display-fluid.ts', fast: true },
  { file: 'scripts/test-grid-geometry.ts', fast: true },
  { file: 'scripts/test-grid-sections.ts', fast: true },
  { file: 'scripts/test-scene3d.ts', fast: true },
  { file: 'scripts/test-spray-bounds.ts', fast: true },
  { file: 'scripts/test-pipe-clearance.ts', fast: true },
  { file: 'scripts/test-zoom-3d.ts', fast: true },
  { file: 'scripts/test-stock.ts', fast: true },
  { file: 'scripts/test-gas-turbine.ts', fast: true },
  { file: 'scripts/test-brayton-plant.ts', fast: false },
  { file: 'scripts/test-electrical.ts', fast: true },
  { file: 'scripts/test-electrical-plant.ts', fast: true },
  { file: 'scripts/test-build-queue.ts', fast: true },
  { file: 'scripts/test-scenario-details.ts', fast: true },
  { file: 'scripts/test-terrain.ts', fast: true },
  { file: 'scripts/test-save-standing-water.ts', fast: true },
  { file: 'scripts/test-terrain-3d.ts', fast: true },
  { file: 'scripts/test-mode-roundtrip.ts', fast: true },
  { file: 'scripts/test-live-edit.ts', fast: true },
  { file: 'scripts/test-car-bundle.ts', fast: true },
  { file: 'scripts/test-jack-history-tools.ts', fast: true },
  { file: 'scripts/test-pump-line.ts', fast: true },
  { file: 'scripts/test-pull-through.ts', fast: true },
  { file: 'scripts/test-pump-placement.ts', fast: false },
  { file: 'scripts/test-pipe-fill.ts', fast: true },
  { file: 'scripts/test-pipe-endpoints.ts', fast: true },
  { file: 'scripts/test-pool-melt.ts', fast: true },
  { file: 'scripts/test-pool-enclosure.ts', fast: true },
  { file: 'scripts/test-melt-fx.ts', fast: true },
  { file: 'scripts/test-lower-head.ts', fast: true },
  { file: 'scripts/check-triso-release.ts', fast: false },
  { file: 'scripts/check-triso-locations.ts', fast: true },
  { file: 'scripts/check-pebble-spill.ts', fast: false },
  { file: 'scripts/check-heap-shells.ts', fast: true },
  { file: 'scripts/check-graphite-fire.ts', fast: true },
  { file: 'scripts/check-otsg-flooded-tube.ts', fast: true },
  { file: 'scripts/check-caloric-model.ts', fast: true },
  { file: 'scripts/check-gas-mixing-rules.ts', fast: true },
  { file: 'scripts/check-vapour-viscosity.ts', fast: true },
  { file: 'scripts/check-step-livelock.ts', fast: true },
  { file: 'scripts/test-stall-watchdog.ts', fast: true },
  { file: 'scripts/check-solid-properties.ts', fast: true },
  { file: 'scripts/check-turbine-efficiency.ts', fast: true },
  { file: 'scripts/check-turbine-extraction-slots.ts', fast: true },
  { file: 'scripts/check-moisture-separator.ts', fast: false },
  { file: 'scripts/check-film-correlations.ts', fast: true },
  { file: 'scripts/check-graphite-oxidation.ts', fast: true },
  { file: 'scripts/check-fuels.ts', fast: true },
  { file: 'scripts/check-fuel-pool.ts', fast: true },
  { file: 'scripts/check-diffusion-flame.ts', fast: true },
  { file: 'scripts/check-solid-pyrolysis.ts', fast: true },
  { file: 'scripts/check-sparse-spd.ts', fast: true },
  { file: 'scripts/check-cladding-energy.ts', fast: true },
  { file: 'scripts/test-starved-oxidant.ts', fast: true },
  { file: 'scripts/test-steel-oxidation.ts', fast: true },
  { file: 'scripts/test-two-region.ts', fast: true },
  { file: 'scripts/test-layered-vessel.ts', fast: false },
  { file: 'scripts/test-suppression-pool.ts', fast: true },
  { file: 'scripts/check-core-barrel.ts', fast: true },
  { file: 'scripts/test-design-inputs.ts', fast: true },
  { file: 'scripts/check-vessel-steel-mass.ts', fast: true },
  { file: 'scripts/check-radiant-overlap.ts', fast: true },
  { file: 'scripts/check-pebble-packing.ts', fast: true },
  { file: 'scripts/check-exchange-flow.ts', fast: true },
  { file: 'scripts/test-floor-water.ts', fast: true },
  { file: 'scripts/test-wall-sections.ts', fast: true },
  { file: 'scripts/test-rod-collapse.ts', fast: true },
  { file: 'scripts/test-aerosol.ts', fast: true },
  { file: 'scripts/test-fp-release.ts', fast: true },
  { file: 'scripts/test-fuel-melt.ts', fast: true },
  { file: 'scripts/test-core-plate.ts', fast: true },
  { file: 'scripts/check-dead-end-mixing.ts', fast: true },
  { file: 'scripts/test-long-steps.ts', fast: true },
  { file: 'scripts/check-atmosphere-release.ts', fast: true },
  { file: 'scripts/test-otsg-flow-directions.ts', fast: false },
  { file: 'scripts/test-otsg-stiff-step.ts', fast: true },
  { file: 'scripts/test-otsg-held-steam.ts', fast: true },
  { file: 'scripts/test-steam-transport.ts', fast: true },
  { file: 'scripts/test-core-grid.ts', fast: true },
  { file: 'scripts/test-core-reflector.ts', fast: true },
  { file: 'scripts/test-nodalized-core-plant.ts', fast: true },
  // What a divided rod core shares with one in a single piece, and how it comes down
  { file: 'scripts/test-nodalized-rod-core.ts', fast: false },
  { file: 'scripts/test-bed-gas.ts', fast: true },
  { file: 'scripts/check-pipe-friction.ts', fast: true },
  { file: 'scripts/test-draws-follow-step.ts', fast: false },
  { file: 'scripts/test-power-step-error.ts', fast: false },
  { file: 'scripts/test-pressure-slopes.ts', fast: true },
  { file: 'scripts/test-hot-gas-and-traces.ts', fast: true },
  { file: 'scripts/test-casing-drains.ts', fast: false },
  { file: 'scripts/test-continuous-loops.ts', fast: false },
  { file: 'scripts/test-relief-timing.ts', fast: false },
  { file: 'scripts/test-flow-error-measure.ts', fast: true },
  { file: 'scripts/test-steam-into-full-pipe.ts', fast: true },
  { file: 'scripts/test-connection-length.ts', fast: true },
  { file: 'scripts/test-landed-branches.ts', fast: true },
  { file: 'scripts/test-htgr-preset.ts', fast: true },
  { file: 'scripts/test-htgr-salt-preset.ts', fast: false },
  { file: 'scripts/test-fhr-preset.ts', fast: false },
  { file: 'scripts/test-lfr-preset.ts', fast: false },
  { file: 'scripts/test-lead-core.ts', fast: true },
  { file: 'scripts/test-sodium-core.ts', fast: false },
  { file: 'scripts/test-sfr-preset.ts', fast: false },
  { file: 'scripts/test-w4loop-feed-train.ts', fast: false },
  { file: 'scripts/test-pipe-rule.ts', fast: true },
  { file: 'scripts/test-standard-operators.ts', fast: true },
  { file: 'scripts/test-water-iapws.ts', fast: true },
  { file: 'scripts/test-heat-correlations.ts', fast: true },
  { file: 'scripts/test-flow-slopes.ts', fast: true },
  { file: 'scripts/test-operator-books.ts', fast: true },
  { file: 'scripts/test-save-continues.ts', fast: true },
  { file: 'scripts/test-release-log.ts', fast: true },
  { file: 'scripts/test-consequences.ts', fast: true },
  { file: 'scripts/test-ice-condenser.ts', fast: false },
  { file: 'scripts/check-flame-acceleration.ts', fast: true },
  { file: 'scripts/test-recombiner.ts', fast: true },
];

const args = process.argv.slice(2);
const fast = args.includes('--fast');
const ji = args.indexOf('--jobs');
const jobs = ji >= 0 ? parseInt(args[ji + 1], 10) : Math.max(1, Math.min(12, os.cpus().length - 2));
const ri = args.indexOf('--report');
const reportFile = ri >= 0 ? args[ri + 1] : undefined;
const words = args.filter((a, i) => !a.startsWith('--') && !(ji >= 0 && i === ji + 1) && !(ri >= 0 && i === ri + 1));
const selected = TESTS.filter(t => (!fast || t.fast) && (words.length === 0 || words.some(w => t.file.includes(w))));
if (selected.length === 0) throw new Error(`no test matches ${words.join(' ')}`);

/** What failed, for ci-master.ts: test files, or 'typecheck'. */
function writeReport(failed: string[]): void {
  if (reportFile) writeFileSync(reportFile, JSON.stringify({ failed }));
}

interface Result { file: string; ok: boolean; seconds: number; tail: string }

function run(t: TestDef): Promise<Result> {
  return new Promise(resolve => {
    const t0 = performance.now();
    // node with tsx loaded, not `npx tsx`: npx adds a third of a second to
    // each test, which for most of them is half of what they take
    const child = spawn(process.execPath, ['--import', 'tsx', t.file], { stdio: ['ignore', 'pipe', 'pipe'] });
    const lines: string[] = [];
    const keep = (buf: Buffer) => {
      for (const l of buf.toString().split(/\r?\n/)) { lines.push(l); if (lines.length > 60) lines.shift(); }
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.on('close', code => {
      const seconds = (performance.now() - t0) / 1000;
      const ok = code === 0;
      console.log(`${ok ? '\x1b[32mpass\x1b[0m' : '\x1b[31mFAIL\x1b[0m'} ${seconds.toFixed(0).padStart(5)} s  ${t.file}`);
      resolve({ file: t.file, ok, seconds, tail: lines.join('\n') });
    });
  });
}

/**
 * tsc over src and over scripts, before any test runs. The tests go through
 * tsx, which STRIPS the types without checking them, so without this a script
 * can read a field that no longer exists and get undefined (and then NaN)
 * where a compiler would have stopped it. ~5 s against a 3-minute run.
 *
 * Skipped by NO_TYPECHECK=1, for the case where a test has to be run against
 * a tree that is mid-edit somewhere else.
 */
async function typecheck(): Promise<boolean> {
  if (process.env.NO_TYPECHECK === '1') return true;
  const t0 = performance.now();
  const projects = ['tsconfig.json', 'scripts/tsconfig.json'];
  let ok = true;
  for (const p of projects) {
    const out = await new Promise<{ code: number; text: string }>(resolve => {
      // shell: true so `npx` resolves on Windows (npx.cmd)
      const child = spawn('npx', ['tsc', '-p', p], { shell: true });
      let text = '';
      child.stdout.on('data', (b: Buffer) => { text += b.toString(); });
      child.stderr.on('data', (b: Buffer) => { text += b.toString(); });
      child.on('close', code => resolve({ code: code ?? 1, text }));
    });
    if (out.code !== 0) { ok = false; console.log(out.text.trimEnd()); }
  }
  const seconds = (performance.now() - t0) / 1000;
  console.log(`${ok ? '\x1b[32mpass\x1b[0m' : '\x1b[31mFAIL\x1b[0m'} ${seconds.toFixed(0).padStart(5)} s  typecheck (src + scripts)`);
  return ok;
}

async function main() {
  const wall0 = performance.now();
  if (!await typecheck()) {
    writeReport(['typecheck']);
    console.log('\n\x1b[31mtypecheck FAILED\x1b[0m - no tests run');
    process.exit(1);
  }
  console.log(`${selected.length} test${selected.length > 1 ? 's' : ''}${fast ? ' (fast set)' : ''}, ${jobs} at a time`);
  // the long tests first, so the run is not left waiting on one at the end
  const queue = [...selected.filter(t => !t.fast), ...selected.filter(t => t.fast)];
  const results: Result[] = [];
  await Promise.all(Array.from({ length: Math.min(jobs, queue.length) }, async () => {
    for (let t = queue.shift(); t; t = queue.shift()) results.push(await run(t));
  }));
  const failed = results.filter(r => !r.ok);
  for (const r of failed) console.log(`\n===== ${r.file} (last 60 lines) =====\n${r.tail}`);
  writeReport(failed.map(f => f.file));
  const wall = (performance.now() - wall0) / 1000;
  console.log(`\n${failed.length === 0 ? '\x1b[32mall passed\x1b[0m' : `\x1b[31m${failed.length} FAILED\x1b[0m: ${failed.map(f => f.file).join(', ')}`}` +
    ` - ${wall.toFixed(0)} s wall`);
  process.exit(failed.length === 0 ? 0 : 1);
}
main();
