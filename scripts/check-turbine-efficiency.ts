/**
 * The steam-turbine stage efficiency model.
 *
 *   npx tsx scripts/check-turbine-efficiency.ts
 *
 * The expansion itself is pinned by check-turbine-expansion.ts; what is
 * pinned HERE is the efficiency handed to it, because until 2026-12 that was
 * a single constant and every property below is one the two new factors are
 * supposed to have BY CONSTRUCTION rather than by fitting:
 *
 *  1. The blade-speed parabola has the shape the Euler turbine equation
 *     gives it: zero at a locked rotor, exactly the peak at the design
 *     point, zero again at twice the optimum blade-speed ratio, and
 *     symmetric about the peak. Its windage limit is bounded.
 *  2. The Baumann rule costs one point of efficiency per percent of MEAN
 *     wetness, checked against a worked example by hand off the steam
 *     tables: a 10 bar -> 0.1 bar expansion of saturated steam.
 *  3. The two factors compose multiplicatively off the peak, and a stage at
 *     its design point on DRY steam reproduces the old flat-eta expansion to
 *     the last digit - the property that keeps this change reviewable.
 *  4. A real plant's machines come out of the factory with a design point
 *     their live operating point sits on top of, so the model is anchored in
 *     the plant and not just in the algebra.
 */

import {
  TURBINE_ISENTROPIC_EFFICIENCY, BAUMANN_FACTOR,
  bladeSpeedFactor, baumannFactor,
} from '../src/simulation/turbine-efficiency';
import {
  stateAtPh, expandStage, expandStageAt, stateWetness,
} from '../src/simulation/turbine-expansion';
import { expandTurbines } from '../src/simulation/operators/rate-operators';
import { buildSimFromFile } from './lib/sim-harness';

let failures = 0;
function check(ok: boolean, msg: string) {
  if (!ok) { console.log(`  FAIL  ${msg}`); failures++; }
}
const bar = (p: number) => p * 1e5;

// ---------------------------------------------------------------------------
// 1. The blade-speed parabola
// ---------------------------------------------------------------------------
// bladeSpeedFactor(designDrop, actualDrop, speed) is a function of
// r = speed * sqrt(designDrop/actualDrop) alone, and should be r(2 - r).
console.log('\n=== Blade-speed ratio: the Euler parabola ===');
console.log('   speed   dh_design/dh    r      factor     r(2-r)');
console.log('  ' + '-'.repeat(54));
const DESIGN_DROP = 400e3;  // J/kg - any stage; only the ratio matters
let worstParabola = 0;
for (const [speed, ratio] of [
  [0, 1], [0.25, 1], [0.5, 1], [0.75, 1], [1, 1], [1.1, 1], [1.5, 1], [2, 1],
  [1, 0.25], [1, 4], [1, 0.5], [0.5, 4],
] as Array<[number, number]>) {
  const f = bladeSpeedFactor(DESIGN_DROP, DESIGN_DROP / ratio, speed);
  const r = speed * Math.sqrt(ratio);
  const want = r * (2 - r);
  worstParabola = Math.max(worstParabola, Math.abs(f - want));
  console.log(`  ${speed.toFixed(2).padStart(6)}  ${ratio.toFixed(3).padStart(12)}  ` +
    `${r.toFixed(4).padStart(6)}  ${f.toFixed(6).padStart(9)}  ${want.toFixed(6).padStart(9)}`);
}
check(worstParabola < 1e-12, `the factor must be exactly r(2-r), worst ${worstParabola}`);

// The three points the shape is defined by
check(bladeSpeedFactor(DESIGN_DROP, DESIGN_DROP, 0) === 0,
  'a locked rotor must have exactly zero efficiency');
check(bladeSpeedFactor(DESIGN_DROP, DESIGN_DROP, 1) === 1,
  'the design point must be exactly the peak');
check(Math.abs(bladeSpeedFactor(DESIGN_DROP, DESIGN_DROP, 2)) < 1e-15,
  'twice the optimum blade-speed ratio must be exactly zero again');
// The peak is a peak: nothing beats r = 1
let worstAbovePeak = 0;
for (let r = 0; r <= 2.0001; r += 0.01) {
  worstAbovePeak = Math.max(worstAbovePeak, bladeSpeedFactor(DESIGN_DROP, DESIGN_DROP / (r * r || 1e-12), r ? 1 : 0));
}
check(worstAbovePeak <= 1 + 1e-12, `nothing may beat the design point, got ${worstAbovePeak}`);
// Symmetry about r = 1
let worstSymmetry = 0;
for (const d of [0.1, 0.3, 0.5, 0.9]) {
  const lo = bladeSpeedFactor(DESIGN_DROP, DESIGN_DROP, 1 - d);
  const hi = bladeSpeedFactor(DESIGN_DROP, DESIGN_DROP, 1 + d);
  worstSymmetry = Math.max(worstSymmetry, Math.abs(lo - hi));
}
check(worstSymmetry < 1e-12, `the parabola must be symmetric about its peak, worst ${worstSymmetry}`);
// Half speed: a quarter of the drop in r-space is 0.5 * 1.5 = 0.75
check(Math.abs(bladeSpeedFactor(DESIGN_DROP, DESIGN_DROP, 0.5) - 0.75) < 1e-12,
  'half speed at the design drop must give 0.75 of the peak');
console.log(`  shape (0 at rest, peak at design, 0 at 2x, symmetric): ok`);

// Past r = 2 the factor is negative - the stage churns instead of working -
// and the WORK that produces must stay bounded as the drop collapses,
// approaching -speed^2 * designDrop per kilogram.
console.log('\n=== Ventilation: a stage with almost nothing to expand through ===');
console.log('      dh_s (kJ/kg)      factor      eta*dh_s (kJ/kg)   limit');
// f * dh_s = 2 sqrt(dh_s * designDrop) - designDrop exactly, so the shortfall
// against the asymptote is 2 sqrt(dh_s * designDrop) and vanishes as the
// available drop collapses. Pinning THAT rather than a tolerance is the
// statement: the churning work has a finite limit and approaches it as a
// square root.
const windageLimit = -DESIGN_DROP;   // speed 1
let worstWindage = 0;
for (const dh of [100e3, 10e3, 1e3, 100, 10, 1]) {
  const f = bladeSpeedFactor(DESIGN_DROP, dh, 1);
  const work = f * dh;               // eta/peak * dh_s
  const shortfall = work - windageLimit;
  worstWindage = Math.max(worstWindage,
    Math.abs(shortfall - 2 * Math.sqrt(dh * DESIGN_DROP)) / DESIGN_DROP);
  console.log(`  ${(dh / 1e3).toFixed(4).padStart(15)}  ${f.toFixed(2).padStart(11)}  ` +
    `${(work / 1e3).toFixed(3).padStart(16)}  ${(windageLimit / 1e3).toFixed(1).padStart(8)}`);
}
check(worstWindage < 1e-12,
  `the windage work must be -designDrop + 2 sqrt(dh_s designDrop), worst ${worstWindage}`);
check(bladeSpeedFactor(DESIGN_DROP, 1e-6, 1) * 1e-6 > windageLimit,
  'the churning work must stay above its asymptote, never run past it');
console.log('  the churning work is bounded, not runaway: ok');

// ---------------------------------------------------------------------------
// 2. The Baumann rule
// ---------------------------------------------------------------------------
console.log('\n=== Baumann rule: one point per percent of mean wetness ===');
check(BAUMANN_FACTOR === 1.0, `the classical Baumann coefficient is 1.0, got ${BAUMANN_FACTOR}`);
console.log('   mean wetness    factor    expected');
let worstBaumann = 0;
for (const y of [0, 0.01, 0.03, 0.06, 0.12, 0.25]) {
  const f = baumannFactor(y);
  const want = 1 - BAUMANN_FACTOR * y;
  worstBaumann = Math.max(worstBaumann, Math.abs(f - want));
  console.log(`  ${(100 * y).toFixed(1).padStart(12)}%  ${f.toFixed(6).padStart(9)}  ${want.toFixed(6).padStart(10)}`);
}
check(worstBaumann < 1e-15, `the Baumann factor must be 1 - K*y exactly, worst ${worstBaumann}`);
check(baumannFactor(0) === 1, 'dry steam must cost exactly nothing');

// A WORKED EXAMPLE, done by hand off this model's own steam tables.
//
// Saturated steam at 10 bar expanded to 0.1 bar. Peak eta 0.87, rated speed,
// and the stage is given its own actual drop as its design drop so the
// blade-speed factor is exactly 1 - leaving the wetness term alone on
// display. By hand:
//   h1  = h_g(10 bar)                     (dry saturated: inlet wetness 0)
//   h2s = isentropicEnthalpy(10 bar -> 0.1 bar)
//   a dry expansion would end at h1 - 0.87*(h1 - h2s), with some exit
//   wetness y2_dry; the mean wetness is then y2_dry/2, so Baumann takes
//   about (y2_dry/2) off eta, the end point moves back up, and the exit is
//   drier - the fixed point the model solves.
// What is pinned: the converged eta equals 0.87 * (1 - (y1+y2)/2) with the
// SAME y2 the converged expansion ends at, and nothing else.
console.log('\n=== Worked example: saturated steam, 10 bar -> 0.1 bar ===');
{
  const inlet = stateAtPh(bar(10), stateAtPh(bar(10), 2778e3).h);
  // Put the inlet exactly on the saturated-vapour line of the isobar
  const hg = (() => {
    // bisect up from a known-wet enthalpy until the phase flips to vapour
    let lo = 2600e3, hi = 2900e3;
    for (let i = 0; i < 60; i++) {
      const m = 0.5 * (lo + hi);
      if (stateAtPh(bar(10), m).phase === 'two-phase') lo = m; else hi = m;
    }
    return 0.5 * (lo + hi);
  })();
  const dry = stateAtPh(bar(10), hg * (1 - 1e-9));
  const peak = 0.87;
  // The stage's own drop, taken from the expansion itself (expandStage hands
  // back the ideal end state it used, so the design drop here is EXACTLY the
  // drop the model sees - the memoized integration is quantized, and a
  // freshly integrated drop would differ in the tenth digit and put the
  // blade-speed ratio a hair off 1).
  const flat = expandStage(dry, bar(0.1), peak);
  const h2s = flat.hIdeal;
  const drop = dry.h - h2s;
  const wet = expandStageAt(dry, bar(0.1), { peak, designDrop: drop, speed: 1 });

  const y1 = stateWetness(dry);
  const y2 = stateWetness(wet.outlet);
  const yMean = 0.5 * (y1 + y2);
  console.log(`  inlet          ${(dry.h / 1e3).toFixed(1)} kJ/kg, x ${dry.quality.toFixed(4)} (wetness ${(100 * y1).toFixed(2)}%)`);
  console.log(`  isentropic end ${(h2s / 1e3).toFixed(1)} kJ/kg, available drop ${(drop / 1e3).toFixed(1)} kJ/kg`);
  console.log(`  flat eta 0.87  exit x ${flat.outlet.quality.toFixed(4)} ` +
    `(wetness ${(100 * stateWetness(flat.outlet)).toFixed(2)}%), work ${(flat.work / 1e3).toFixed(1)} kJ/kg`);
  console.log(`  with Baumann   eta ${wet.eta.toFixed(4)}, exit x ${wet.outlet.quality.toFixed(4)} ` +
    `(wetness ${(100 * y2).toFixed(2)}%), work ${(wet.work / 1e3).toFixed(1)} kJ/kg`);
  console.log(`  mean wetness   ${(100 * yMean).toFixed(2)}%  -> ${(100 * (1 - baumannFactor(yMean))).toFixed(2)} points off 0.87`);

  check(Math.abs(wet.bladeSpeedFactor - 1) < 1e-12,
    `a stage at its own design drop and rated speed must have a blade-speed factor of 1, got ${wet.bladeSpeedFactor}`);
  check(Math.abs(wet.meanWetness - yMean) < 1e-9,
    `the reported mean wetness ${wet.meanWetness} must be the mean of the end states ${yMean}`);
  // The fixed point closed: eta IS the Baumann factor on the peak at the
  // wetness the expansion actually ends at.
  check(Math.abs(wet.eta - peak * baumannFactor(yMean)) < 1e-8,
    `the wetness fixed point did not close: eta ${wet.eta} vs ${peak * baumannFactor(yMean)}`);
  // ...and it costs roughly y2/2 of the peak, the Baumann rule's own claim
  const pointsLost = (peak - wet.eta) / peak;
  check(Math.abs(pointsLost - yMean) < 1e-8,
    `the loss must be exactly the mean wetness, got ${pointsLost} vs ${yMean}`);
  // An LP end at ~12% exhaust wetness should lose ~6 points, which is the
  // number that motivated this whole correction. The expansion above exits
  // wetter than that, so pin the magnitude rather than the exact figure.
  check(y2 > 0.1 && y2 < 0.3, `this expansion should exit 10-30% wet, got ${(100 * y2).toFixed(1)}%`);
  check(wet.work < flat.work, 'the wetness penalty must cost work, not make it');
  console.log(`  the Baumann loss is exactly the mean wetness: ok`);
}

// ---------------------------------------------------------------------------
// 3. Composition, and the design point reproducing the old model
// ---------------------------------------------------------------------------
console.log('\n=== At the design point on dry steam, nothing changed ===');
console.log('  the old flat-eta expansion and the new model, to the last digit:');
console.log('       P1 ->   P2 (bar)   T1 (K)     flat work      modelled work');
let worstIdentity = 0;
// Superheated inlets, so the whole expansion stays dry and the wetness
// factor is identically 1; design drop = actual drop, speed = rated.
for (const [P1, P2, h1] of [
  [165, 25, 3465e3], [165, 100, 3465e3], [60, 10, 3550e3], [25, 5, 3400e3], [10, 3, 3200e3],
] as Array<[number, number, number]>) {
  const inlet = stateAtPh(bar(P1), h1);
  const flat = expandStage(inlet, bar(P2), TURBINE_ISENTROPIC_EFFICIENCY);
  const drop = inlet.h - flat.hIdeal;
  const modelled = expandStageAt(inlet, bar(P2), {
    peak: TURBINE_ISENTROPIC_EFFICIENCY, designDrop: drop, speed: 1,
  });
  check(modelled.outlet.phase === 'vapor' || modelled.meanWetness === 0,
    `this expansion was supposed to stay dry: mean wetness ${modelled.meanWetness}`);
  const err = Math.abs(modelled.work - flat.work) / Math.max(1, flat.work);
  worstIdentity = Math.max(worstIdentity, err);
  console.log(`  ${P1.toString().padStart(9)} -> ${P2.toString().padStart(4)}  ${inlet.T.toFixed(0).padStart(8)}  ` +
    `${(flat.work / 1e3).toFixed(6).padStart(14)}  ${(modelled.work / 1e3).toFixed(6).padStart(17)}`);
}
check(worstIdentity < 1e-12,
  `the design point on dry steam must reproduce the flat-eta work, worst ${worstIdentity}`);
console.log(`  identical (worst ${worstIdentity.toExponential(1)}): ok`);

// Multiplicative composition: the modelled eta is exactly the product
console.log('\n=== The two factors compose multiplicatively off the peak ===');
{
  const inlet = stateAtPh(bar(10), 2770e3);  // saturated-ish, so it goes wet
  const drop = inlet.h - expandStage(inlet, bar(0.1), 1).hIdeal;
  console.log('    speed   design/actual     eta      peak x blade x Baumann');
  let worstCompose = 0;
  for (const [speed, ratio] of [[1, 1], [0.8, 1], [1.2, 1], [1, 0.5], [0.5, 2]] as Array<[number, number]>) {
    const r = expandStageAt(inlet, bar(0.1), {
      peak: TURBINE_ISENTROPIC_EFFICIENCY, designDrop: drop * ratio, speed,
    });
    const want = TURBINE_ISENTROPIC_EFFICIENCY * r.bladeSpeedFactor * baumannFactor(r.meanWetness);
    worstCompose = Math.max(worstCompose, Math.abs(r.eta - want));
    console.log(`  ${speed.toFixed(2).padStart(7)}  ${ratio.toFixed(3).padStart(14)}  ` +
      `${r.eta.toFixed(6).padStart(9)}  ${want.toFixed(6).padStart(23)}`);
  }
  check(worstCompose < 1e-9, `eta must be the bare product of the three, worst ${worstCompose}`);
  console.log('  eta = peak x blade-speed factor x Baumann factor: ok');
}

// ---------------------------------------------------------------------------
// 4. A real plant's machines are anchored on their design point
// ---------------------------------------------------------------------------
console.log('\n=== Factory design points in the presets ===');
for (const preset of ['src/presets/xe100.json', 'src/presets/pwr.json', 'src/presets/bwr.json']) {
  const log = console.log;
  console.log = () => {};
  const sim = buildSimFromFile(preset);
  console.log = log;
  const state = sim.state;
  let machines = 0;
  for (const [id, node] of state.flowNodes) {
    if (!node.steamTurbine || node.parentTurbineId) continue;
    machines++;
    const chain = [
      ...[...state.flowNodes.values()]
        .filter(n => n.parentTurbineId === id && n.extractionPressure)
        .sort((a, b) => (b.extractionPressure ?? 0) - (a.extractionPressure ?? 0)),
      node,
    ];
    const drops = chain.map(n => n.designStageDrop);
    console.log(`  ${preset.replace('src/presets/', '')} ${id}: peak eta ${node.isentropicEfficiency}, ` +
      `design drops ${drops.map(d => d === undefined ? 'none' : (d / 1e3).toFixed(1)).join(', ')} kJ/kg`);
    check(node.isentropicEfficiency !== undefined,
      `${preset} ${id}: the factory must stamp the machine's peak efficiency`);
    check(drops.every(d => d !== undefined && d > 0),
      `${preset} ${id}: every stage needs a positive design-point drop, got ${drops}`);
    // Sanity: a steam turbine's stage drop belongs in the hundreds of kJ/kg,
    // not in the single digits (a design point read off the wrong node) and
    // not in the thousands (more than the whole steam enthalpy).
    check(drops.every(d => (d ?? 0) > 50e3 && (d ?? 0) < 1500e3),
      `${preset} ${id}: design drops ${drops} are not plausible stage duties`);
  }
  check(machines > 0, `${preset}: no turbine found to check`);
  // The expansion must run on the freshly-built plant without complaining
  expandTurbines(state);
}

if (failures > 0) {
  throw new Error(`[check-turbine-efficiency] ${failures} check(s) failed - see FAIL lines above`);
}
console.log('\nall turbine-efficiency checks passed\n');
