/**
 * A rupture opens over time, and how fast the node vents decides how far.
 *
 * openTear (burst-operator.ts) runs a tear along the wall while the pressure
 * is above what a crack of its length needs, and swings the torn wall open
 * against its own plastic hinge. Both are driven by the LIVE pressure
 * difference, so a node that relieves itself quickly stops its own rupture.
 *
 * These checks drive the operator with PRESCRIBED pressure histories rather
 * than a whole plant, so the opening is tested on its own and no thermodynamic
 * state has to be fabricated: assigning a node's pressure directly would make
 * an inconsistent (u, v) pair, which is exactly what the water properties are
 * entitled to complain about.
 */
import { buildSimFromFile } from './lib/sim-harness';
import {
  BurstCheckOperator, applyScriptedBurst, externalPressureFor, tearRunningPressure, tearSpeed,
} from '../src/simulation/operators/burst-operator';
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
const tearRig = state();

// --------------------------------------------- a wall that fails, opens
// The defect this model replaced: thin tanks announced a burst at 16 bar and
// opened no hole until 80, because their flap was too short to work its own
// hinge. Whatever a wall's proportions, one at its burst pressure must start
// to tear and to open.
{
  const s = state();
  let checked = 0;
  for (const [id, b] of s.burstStates!) {
    if (b.wallThickness === undefined || !b.wallLength) continue;
    checked++;
    const t = b.wallThickness;
    const l = Math.sqrt((b.wallInnerDiameter! + t) / 2 * t);
    const short = tearRunningPressure(b, t);
    const long = tearRunningPressure(b, 1e3);
    const v = tearSpeed(b, 1e3, b.burstPressure);
    console.log(`  -- ${id}: t=${(t * 1000).toFixed(1)} mm, burst ${(b.burstPressure / 1e5).toFixed(0)} bar, ` +
      `a long tear stops at ${(long / 1e5).toFixed(1)} bar (${(100 * long / b.burstPressure).toFixed(0)}%), ` +
      `${v.toFixed(0)} m/s at burst`);
    if (!(short < b.burstPressure)) check(false, `${id}: tears at its burst pressure`);
    const r = runTear(id, 1.0, 5e-2);
    if (!(r.theta > 0 && r.frac > 0)) check(false, `${id}: opens at its burst pressure`);
    if (!(long < 0.3 * b.burstPressure)) {
      check(false, `${id}: a running tear needs far less than bursting did`);
    }
    if (!(tearRunningPressure(b, 3 * l) <= tearRunningPressure(b, l))) {
      check(false, `${id}: a longer tear needs less pressure`);
    }
    // Hundreds of m/s; the thinnest walls (1 mm tubing) are the fastest
    if (!(v > 50 && v < 500)) check(false, `${id}: tears at a ductile crack's speed`, `${v} m/s`);
  }
  check(checked > 10, `every sized wall tears and opens at its burst pressure (${checked} walls)`);
}

interface TearRun { frac: number; theta: number; steps: number; length: number; b: BurstState }

/**
 * Rupture one node and drive it with a prescribed gauge-pressure history.
 * `relief` is the time constant of the exponential decay - short stands in for
 * a liquid-full node (relieved by a few litres of expansion), long for a gas
 * node that must vent a large fraction of its mass.
 */
function runTear(
  nodeId: string, overpressure: number, relief: number,
  opts: { stepScale?: number; setup?: (b: BurstState, s: SimulationState) => void; until?: number } = {}
): TearRun {
  let cur = tearRig;
  // A folded valve body's wall is keyed under the valve but encloses its host
  const fluidId = cur.burstStates!.get(nodeId)!.nodeId;
  const node = cur.flowNodes.get(fluidId)!;
  cur = { ...cur, flowNodes: cur.flowNodes, burstStates: new Map(
    [...cur.burstStates!].filter(([id]) => id === nodeId).map(([id, b]) => [id, { ...b }])) };
  const op = new BurstCheckOperator();
  // Force the rupture open without touching the fluid: the operator reads the
  // break state, so mark it burst and let updateBreakSize drive the tear.
  const b0 = cur.burstStates!.get(nodeId)!;
  b0.isBurst = true;
  b0.currentBreakFraction = 0;
  if (b0.tubeCount !== undefined) b0.tubesFailed = 1; // a bundle ruptures a tube at a time
  const p0 = b0.burstPressure * overpressure;
  opts.setup?.(b0, cur);
  let t = 0, steps = 0;
  const until = opts.until ?? 0.2;
  while (t < until && steps < 20000) {
    const hint = cur.burstStates!.get(nodeId)!.flapStepHint;
    // Short enough to resolve the prescribed history as well as the opening:
    // one step longer than the relief would push at full pressure throughout.
    const dt = Math.min(hint ?? 1e-3, relief / 20, 1e-3) * (opts.stepScale ?? 1);
    // Over whatever is outside THIS wall: for a tube that is its shell
    cur.flowNodes.get(fluidId)!.fluid.pressure =
      externalPressureFor(node, cur, cur.burstStates!.get(nodeId)!) +
      p0 * Math.exp(-t / relief);
    cur = quiet(() => op.applyConstraints(cur, dt));
    t += dt;
    steps++;
    const bb = cur.burstStates!.get(nodeId)!;
    if (bb.flapStepHint === undefined && (bb.flapRate ?? 0) === 0 && steps > 1) break;
  }
  const b = cur.burstStates!.get(nodeId)!;
  return {
    frac: b.currentBreakFraction, theta: b.flapAngle ?? 0, steps,
    length: (b.tearEnd ?? 0) - (b.tearStart ?? 0), b,
  };
}

// ------------------------------------------------- venting speed matters
for (const nodeId of ['prt-1', 'cond-pump-1']) {
  const fast = runTear(nodeId, 1.0, 5e-5);   // relieved in 0.05 ms
  const slow = runTear(nodeId, 1.0, 5e-2);   // holds for 50 ms
  const show = (r: TearRun) => `${r.length.toFixed(3)} m, ${r.theta.toFixed(2)} rad, f=${r.frac.toFixed(4)}, ${r.steps} steps`;
  console.log(`  -- ${nodeId}: fast relief ${show(fast)} | slow relief ${show(slow)}`);
  check(slow.length > 2 * fast.length, `${nodeId}: a node that holds its pressure tears further`);
  check(slow.frac > fast.frac, `${nodeId}: ...and ends up with a bigger hole`);
}

// -------------------------------------------- the step is short enough
// The hole must be the wall's and the venting's doing, not the step length's.
{
  const a = runTear('prt-1', 1.0, 1e-2), c = runTear('prt-1', 1.0, 1e-2, { stepScale: 0.25 });
  check(Math.abs(a.length / c.length - 1) < 0.05 && Math.abs(a.frac / c.frac - 1) < 0.1,
    'a quarter of the step gives the same tear and hole',
    `${a.length.toFixed(3)} vs ${c.length.toFixed(3)} m, f ${a.frac.toFixed(4)} vs ${c.frac.toFixed(4)}`);
}

// ------------------------------------------------------- invariants
{
  const r = runTear('prt-1', 0.001, 5e-2);
  check(r.theta === 0 && r.length <= 2 * r.b.wallThickness! + 1e-12,
    'a pressure too low to run the crack or work the hinge opens nothing',
    `${r.length} m, theta=${r.theta}`);
}

// Under held pressure the tear reaches both ends of the wall, the flap folds
// right back, and neither then asks anything of the step size. (The flap used
// to go on turning, ever faster, and every plant with a large open break ran
// at the tens of microseconds it took to resolve that.)
{
  const r = runTear('prt-1', 1.0, 1e9);
  check(r.length === r.b.wallLength, 'under held pressure the tear runs the length of the wall',
    `${r.length} of ${r.b.wallLength} m`);
  check(r.b.flapStepHint === undefined, 'a finished rupture no longer limits the step',
    `hint ${r.b.flapStepHint} s`);
  check(r.frac > 0 && r.frac <= 1, 'the hole never exceeds the node\'s own flow area', `f=${r.frac}`);
  const h = tearRig.flowNodes.get('prt-1')!;
  check(Math.abs(r.b.breakOpeningHeight! - h.height!) < 1e-9 &&
    Math.abs(r.b.breakElevation! - h.elevation - h.height! / 2) < 1e-9,
    'a tank torn end to end is open from its floor to its roof',
    `${r.b.breakOpeningHeight} m centred at ${r.b.breakElevation}`);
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
  const drive = (gauge: number) => {
    for (let i = 0; i < 40; i++) {
      cur.flowNodes.get('prt-1')!.fluid.pressure = base + gauge;
      cur = quiet(() => op.applyConstraints(cur, 1e-4));
    }
    return cur.burstStates!.get('prt-1')!;
  };
  const peak = drive(b.burstPressure).currentBreakFraction;
  const after = drive(0).currentBreakFraction;
  check(after >= peak && peak > 0, 'the hole does not close when the pressure goes away',
    `peak ${peak.toFixed(4)} -> ${after.toFixed(4)}`);
}

// A creep rupture fails far below the wall's cold strength. It must tear as
// a wall that weak would, not sit shut on strength it no longer has.
{
  const r = runTear('prt-1', 1.0, 5e-2, {
    setup: b => { b.burstPressure *= 0.2; b.isCreepRupture = true; } , until: 0.05 });
  check(r.frac > 0 && r.theta > 0, 'a creep rupture opens at the load it failed at');
}

// A scripted break is the size that was asked for...
{
  const scripted = (gaugeFraction: number): { asked: number; got: number } => {
    let cur = state();
    const node = cur.flowNodes.get('hot-leg-1') ?? [...cur.flowNodes.values()].find(n =>
      cur.burstStates!.get(n.id)?.wallLength && n.id !== 'prt-1')!;
    quiet(() => applyScriptedBurst(cur, node.id, { fraction: 0.02 }));
    const b = cur.burstStates!.get(node.id)!;
    const op = new BurstCheckOperator();
    const base = node.containerId ? cur.flowNodes.get(node.containerId)!.fluid.pressure : 101325;
    for (let i = 0; i < 100; i++) {
      cur.flowNodes.get(node.id)!.fluid.pressure = base + b.burstPressure * gaugeFraction;
      cur = quiet(() => op.applyConstraints(cur, 1e-4));
    }
    return { asked: 0.02, got: cur.burstStates!.get(node.id)!.currentBreakFraction };
  };
  const held = scripted(0.8), over = scripted(1.1);
  check(held.got === held.asked, 'a scripted break keeps the size it was given', `${held.got}`);
  // ...until the wall is overpressured in its own right.
  check(over.got > over.asked, 'a scripted break tears on if the wall is taken past its strength', `${over.got}`);
}

console.log(failures === 0 ? '\nAll tear-opening checks passed' : `\n${failures} check(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);
