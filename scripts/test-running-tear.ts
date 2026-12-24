/**
 * What is IN a vessel decides how far it tears.
 *
 * test-flap-opening.ts drives the tear with prescribed pressures. This runs
 * the same tank to its burst pressure with real contents and the real flow
 * solve, so the venting is whatever the hole and the fluid make it. Nothing in
 * the tear model knows what the fluid is; the ordering below has to come out
 * of how fast each one gives up its pressure.
 */
import { buildSimFromPlantJson } from './lib/sim-harness';
import { tearRunningPressure } from '../src/simulation/operators/burst-operator';

let failures = 0;
const check = (ok: boolean, what: string, detail = ''): void => {
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${what}${ok || !detail ? '' : ` - ${detail}`}`);
  if (!ok) failures++;
};
const quiet = <T>(f: () => T): T => {
  const l = console.log, w = console.warn;
  console.log = () => {}; console.warn = () => {};
  try { return f(); } finally { console.log = l; console.warn = w; }
};

interface Contents { fillLevel: number; temperature: number; phase: string; nitrogen?: boolean }

// Long and slim, so a tear has room to stop. In a squat thin tank a few
// diameters is the whole wall and even cold water tears most of it.
const DIAMETER = 0.5, LENGTH = 20;

const tank = (c: Contents, pressure: number) => quiet(() => buildSimFromPlantJson({
  components: [['t', {
    id: 't', type: 'tank', label: 'Tank', position: { x: 0, y: 0 }, rotation: 0, elevation: 0,
    width: DIAMETER, height: LENGTH, fillLevel: c.fillLevel, pressureRating: 20, ports: [],
    fluid: {
      temperature: c.temperature, phase: c.phase, flowRate: 0,
      // With a nitrogen cushion the water supplies only its own vapour pressure
      pressure: c.nitrogen ? 3.5e3 : pressure,
    },
    ...(c.nitrogen ? { initialNcg: { N2: pressure / 1e5 } } : {}),
  } as any]],
  connections: [],
}));

const SECONDS = Number(process.env.TEAR_SECONDS ?? 0.3);
const STEP_CAP = Number(process.env.TEAR_MAX_FRAME ?? 0.005);

function burst(name: string, c: Contents) {
  const threshold = tank(c, 2e5).state.burstStates!.get('t')!.burstPressure;
  const sim = tank(c, threshold * 1.01 + 101325);
  let state = sim.state, steps = 0, minDt = Infinity, tornAt = 0, length = 0;
  const wall0 = performance.now();
  const start = state.flowNodes.get('t')!.fluid.pressure;
  while (state.time < SECONDS) {
    const r = quiet(() => sim.solver.advance(state, STEP_CAP));
    state = r.state;
    steps += r.metrics.subcycleCount;
    minDt = Math.min(minDt, r.metrics.minDtUsed);
    const b = state.burstStates!.get('t')!;
    const now = (b.tearEnd ?? 0) - (b.tearStart ?? 0);
    if (now > length) { length = now; tornAt = state.time; }
  }
  const b = state.burstStates!.get('t')!, n = state.flowNodes.get('t')!;
  const area = b.currentBreakFraction * n.flowArea;
  console.log(`  -- ${name}: from ${(start / 1e5).toFixed(1)} bar tore ${length.toFixed(3)} of ${b.wallLength} m ` +
    `by ${(tornAt * 1000).toFixed(0)} ms, hole ${area.toFixed(4)} m2, flap ${(b.flapAngle ?? 0).toFixed(2)} rad; ` +
    `at ${SECONDS} s P=${(n.fluid.pressure / 1e5).toFixed(2)} bar (long tear stops at ` +
    `${(tearRunningPressure(b, 1e3) / 1e5).toFixed(1)}); ${steps} steps, min dt ${minDt.toExponential(1)}, ` +
    `${((performance.now() - wall0) / 1000).toFixed(1)} s`);
  return { length, area, whole: b.wallLength!, burst: b.isBurst };
}

const cold = burst('cold water, full', { fillLevel: 1, temperature: 300, phase: 'liquid' });
const gas = burst('cold water under nitrogen', { fillLevel: 0.5, temperature: 300, phase: 'two-phase', nitrogen: true });
const steam = burst('steam', { fillLevel: 0, temperature: 640, phase: 'vapor' });
const hot = burst('saturated water', { fillLevel: 0.9, temperature: 530, phase: 'two-phase' });

check([cold, gas, steam, hot].every(r => r.burst && r.area > 0), 'every one of them bursts and opens');
check(cold.length > DIAMETER && cold.length < 0.25 * cold.whole,
  'full of cold water, it splits for a few diameters and stops',
  `${cold.length} of ${cold.whole} m`);
check(steam.length === steam.whole, 'steam splits it from end to end', `${steam.length} m`);
check(hot.length === hot.whole, 'so does saturated water, flashing behind the tear', `${hot.length} m`);
check(gas.length > 3 * cold.length, 'a gas cushion over cold water tears it much further than water alone',
  `${gas.length} vs ${cold.length} m`);

console.log(failures === 0 ? '\nAll running-tear checks passed' : `\n${failures} check(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);
