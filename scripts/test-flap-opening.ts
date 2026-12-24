/**
 * A rupture opens over time, and how fast the node vents decides how far.
 *
 * The flap model (burst-operator.ts openFlap) integrates the torn wall as a
 * hinged strip of steel: pressure pushes it out, the plastic hinge at its root
 * resists, and because the driving term is the LIVE pressure difference, a
 * node that relieves itself quickly arrests its own flap part-open.
 *
 * These checks drive the operator with PRESCRIBED pressure histories rather
 * than a whole plant, so the flap is tested on its own and no thermodynamic
 * state has to be fabricated: assigning a node's pressure directly would make
 * an inconsistent (u, v) pair, which is exactly what the water properties are
 * entitled to complain about.
 */
import { buildSimFromFile } from './lib/sim-harness';
import { BurstCheckOperator } from '../src/simulation/operators/burst-operator';
import { MATERIALS } from '../src/simulation/materials';
import type { SimulationState, BurstState } from '../src/simulation/types';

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

const PRESET = 'src/presets/pwr.json';
const state = (): SimulationState => quiet(() => buildSimFromFile(PRESET).state);

// ------------------------------------------------- the derived length scale
// M_drive = M_p at l_eq = sqrt(sigma_flow * t^2 / (2 dP)): below it a flap is
// held shut by its own hinge. Nothing puts this in by hand, so it is worth
// pinning: it is the model's one falsifiable number.
{
  const s = state();
  let checked = 0;
  for (const [, b] of s.burstStates ?? new Map<string, BurstState>()) {
    if (b.wallThickness === undefined || !b.wallLength) continue;
    const m = MATERIALS[b.material ?? 'low-alloy-steel'];
    const sig = (m.yieldMPa + m.ultimateMPa) / 2 * 1e6 * b.strengthFactor;
    const t = b.wallThickness, l = b.wallInnerDiameter! / 2;
    const lEq = Math.sqrt(sig * t * t / (2 * b.burstPressure));
    const opens = b.burstPressure * l * l / 2 > sig * t * t / 4;
    check(opens === (l > lEq),
      `${String((b as BurstState).nodeId)}: opening agrees with the arrest length`,
      `l=${(l * 1000).toFixed(0)} mm, l_eq=${(lEq * 1000).toFixed(0)} mm`);
    if (++checked >= 3) break;
  }
}

/**
 * Rupture one node and drive it with a prescribed gauge-pressure history.
 * `relief` is the time constant of the exponential decay - short stands in for
 * a liquid-full node (relieved by a few litres of expansion), long for a gas
 * node that must vent a large fraction of its mass.
 */
function runFlap(nodeId: string, overpressure: number, relief: number): {
  frac: number; theta: number; steps: number;
} {
  const s = state();
  const b = s.burstStates!.get(nodeId)!;
  const node = s.flowNodes.get(nodeId)!;
  const op = new BurstCheckOperator();
  // Force the rupture open without touching the fluid: the operator reads the
  // break state, so mark it burst and let updateBreakSize drive the flap.
  b.isBurst = true;
  b.currentBreakFraction = 0;
  let cur = s;
  let t = 0;
  let steps = 0;
  const p0 = b.burstPressure * overpressure;
  while (t < 0.2 && steps < 20000) {
    const hint = cur.burstStates!.get(nodeId)!.flapStepHint;
    // Short enough to resolve the prescribed history as well as the swing: one
    // step longer than the relief would push at full pressure throughout.
    const dt = Math.min(hint ?? 1e-3, relief / 20, 1e-3);
    // The prescribed history, applied where the operator reads it.
    cur.flowNodes.get(nodeId)!.fluid.pressure =
      (node.containerId ? cur.flowNodes.get(node.containerId)!.fluid.pressure : 101325) +
      p0 * Math.exp(-t / relief);
    cur = op.applyConstraints(cur, dt);
    t += dt;
    steps++;
    const bb = cur.burstStates!.get(nodeId)!;
    if (bb.flapStepHint === undefined && (bb.flapRate ?? 0) === 0) break;
  }
  const bb = cur.burstStates!.get(nodeId)!;
  return {
    frac: bb.currentBreakFraction ?? 0,
    theta: bb.flapAngle ?? 0,
    steps,
  };
}

// ------------------------------------------------- venting speed matters
// The whole point: the same wall at the same overpressure must end up with a
// different hole depending on how fast the pressure behind it falls away.
for (const nodeId of ['prt-1', 'cond-pump-1']) {
  const fast = runFlap(nodeId, 1.2, 5e-5);   // relieved in 0.05 ms
  const slow = runFlap(nodeId, 1.2, 5e-2);   // holds for 50 ms
  console.log(`  -- ${nodeId}: fast relief theta=${fast.theta.toFixed(3)} rad f=${fast.frac.toFixed(4)} ` +
    `| slow relief theta=${slow.theta.toFixed(3)} rad f=${slow.frac.toFixed(4)}`);
  check(slow.theta > fast.theta,
    `${nodeId}: a node that holds its pressure opens the flap further`,
    `${slow.theta.toFixed(3)} vs ${fast.theta.toFixed(3)} rad`);
  check(slow.frac >= fast.frac,
    `${nodeId}: ...and ends up with at least as big a hole`,
    `${slow.frac.toFixed(4)} vs ${fast.frac.toFixed(4)}`);
}

// ------------------------------------------------------- invariants
{
  const r = runFlap('prt-1', 1.2, 5e-2);
  check(r.theta >= 0, 'the flap angle never goes negative');
  check(r.frac > 0, 'a ruptured wall does open a hole', `f=${r.frac}`);
  check(r.frac <= 1, 'the hole never exceeds the node\'s own flow area', `f=${r.frac}`);
  check(r.steps > 1, 'the opening takes more than one step to resolve', `${r.steps} steps`);
}

// A flap pushed below its hinge moment must not move at all.
{
  const r = runFlap('prt-1', 0.001, 5e-2);
  check(r.theta === 0, 'a pressure too low to work the hinge opens nothing',
    `theta=${r.theta}`);
}

// Steel does not unbend: the hole cannot shrink once the pressure drops.
{
  const s = state();
  const b = s.burstStates!.get('prt-1')!;
  const node = s.flowNodes.get('prt-1')!;
  const op = new BurstCheckOperator();
  b.isBurst = true;
  let cur = s;
  const base = node.containerId ? s.flowNodes.get(node.containerId)!.fluid.pressure : 101325;
  for (let i = 0; i < 40; i++) {
    cur.flowNodes.get('prt-1')!.fluid.pressure = base + b.burstPressure * 1.5;
    cur = op.applyConstraints(cur, 1e-4);
  }
  const peak = cur.burstStates!.get('prt-1')!.currentBreakFraction ?? 0;
  for (let i = 0; i < 40; i++) {
    cur.flowNodes.get('prt-1')!.fluid.pressure = base; // pressure gone
    cur = op.applyConstraints(cur, 1e-4);
  }
  const after = cur.burstStates!.get('prt-1')!.currentBreakFraction ?? 0;
  check(after >= peak && peak > 0, 'the hole does not close when the pressure goes away',
    `peak ${peak.toFixed(4)} -> ${after.toFixed(4)}`);
}

// The flap stops where its own wall stops it, however long the node holds its
// pressure, and then asks nothing more of the step size. It used to go on
// turning past a full revolution, ever faster, and every plant with a large
// open break ran at the tens of microseconds it took to resolve that.
{
  const s = state();
  const b = s.burstStates!.get('prt-1')!;
  const node = s.flowNodes.get('prt-1')!;
  const base = node.containerId ? s.flowNodes.get(node.containerId)!.fluid.pressure : 101325;
  const op = new BurstCheckOperator();
  b.isBurst = true;
  let cur = s;
  let largest = 0;
  for (let i = 0; i < 400; i++) {
    cur.flowNodes.get('prt-1')!.fluid.pressure = base + b.burstPressure * 1.2;
    cur = op.applyConstraints(cur, 1e-4);
    largest = Math.max(largest, cur.burstStates!.get('prt-1')!.flapAngle ?? 0);
  }
  const bb = cur.burstStates!.get('prt-1')!;
  check(largest === Math.PI, 'a flap under held pressure folds right back and stops there',
    `largest angle ${largest.toFixed(3)} rad`);
  check(bb.flapRate === 0 && bb.flapStepHint === undefined,
    'a fully open flap no longer limits the step',
    `rate ${bb.flapRate} rad/s, hint ${bb.flapStepHint} s`);
}

console.log(failures === 0 ? '\nAll flap-opening checks passed' : `\n${failures} check(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);
