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
 *     gives it: zero at a locked rotor, exactly the peak at the stage's own
 *     optimum u/c, zero again at twice that ratio, and symmetric about the
 *     peak. Its windage limit is bounded.
 *  1a. The blading is ABSOLUTE: u = pi D n / 60 against c = sqrt(2 dh_s), the
 *     rated speed is the generator's synchronous speed, the optimum u/c is
 *     the stage type's own (about 0.48 impulse, 0.68 for 50% reaction), a
 *     machine sized for its optimum reproduces the old ratio-of-ratios
 *     exactly, and one that is NOT sized for it pays a predictable price.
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
  TURBINE_ISENTROPIC_EFFICIENCY, BAUMANN_FACTOR, NOZZLE_ANGLE_DEG,
  DEFAULT_DEGREE_OF_REACTION, DEFAULT_GENERATOR_POLES, DEFAULT_GRID_FREQUENCY_HZ,
  REFERENCE_BLADE_SPEED, bladeSpeedFactor, baumannFactor, bladeSpeed,
  optimumBladeSpeedRatio, optimumBladeDiameter, defaultBladeRows, synchronousRpm,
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
// 1. The blading itself: rated speed, the stage optimum, and the diameter
//    that puts a stage on it
// ---------------------------------------------------------------------------
console.log('\n=== Rated speed is the generator synchronous speed, 120 f / poles ===');
console.log('   Hz   poles      rpm');
for (const [f, poles, want] of [
  [60, 2, 3600], [60, 4, 1800], [60, 6, 1200], [50, 2, 3000], [50, 4, 1500],
] as Array<[number, number, number]>) {
  const n = synchronousRpm(f, poles);
  check(n === want, `${f} Hz / ${poles} poles must be ${want} rpm, got ${n}`);
  console.log(`  ${f.toString().padStart(4)}  ${poles.toString().padStart(5)}  ${n.toFixed(0).padStart(7)}`);
}
check(DEFAULT_GRID_FREQUENCY_HZ === 60 && DEFAULT_GENERATOR_POLES === 2,
  'an unspecified machine is a 2-pole set on a 60 Hz grid, i.e. 3600 rpm');
// Incoherent generators: an odd pole count has no meaning (poles come in
// north-south pairs) and neither does a zero-frequency grid.
for (const [f, poles] of [[60, 3], [60, 0], [60, -2], [60, 2.5], [0, 2], [-60, 2]] as Array<[number, number]>) {
  let threw = false;
  try { synchronousRpm(f, poles); } catch { threw = true; }
  check(threw, `${f} Hz on ${poles} poles is not a generator and must throw`);
}
console.log('  incoherent pole counts and frequencies throw: ok');

console.log('\n=== The stage optimum u/c is the stage type\'s own ===');
// nu_opt = cos(alpha) / (2 sqrt(1 - R)) - see turbine-efficiency.ts for the
// Euler derivation and the sources (Kearton ch. 6 and ch. 10, Dixon ch. 4).
const COS_ALPHA = Math.cos(NOZZLE_ANGLE_DEG * Math.PI / 180);
console.log('   reaction   nu_opt   cos(a)/(2 sqrt(1-R))');
let worstOptimum = 0;
for (const R of [0, 0.2, 0.5, 0.7, 0.9]) {
  const nu = optimumBladeSpeedRatio(R);
  const want = COS_ALPHA / (2 * Math.sqrt(1 - R));
  worstOptimum = Math.max(worstOptimum, Math.abs(nu - want));
  console.log(`  ${(100 * R).toFixed(0).padStart(8)}%  ${nu.toFixed(4).padStart(7)}  ${want.toFixed(4).padStart(21)}`);
}
check(worstOptimum < 1e-15, `nu_opt must be cos(a)/(2 sqrt(1-R)) exactly, worst ${worstOptimum}`);
// N rows in series each take dh/N, so the SECTION's optimum ratio is
// nu_opt/sqrt(N) - the factor that keeps a lumped LP section from demanding
// the blade speed of a single row asked to swallow the lot.
let worstRows = 0;
for (const rows of [1, 2, 4, 9, 16]) {
  for (const R of [0, 0.5]) {
    worstRows = Math.max(worstRows,
      Math.abs(optimumBladeSpeedRatio(R, rows) - optimumBladeSpeedRatio(R, 1) / Math.sqrt(rows)));
  }
}
check(worstRows < 1e-15, `N rows must divide the optimum ratio by sqrt(N), worst ${worstRows}`);
for (const rows of [0, -1, 1.5, NaN]) {
  let threw = false;
  try { optimumBladeSpeedRatio(0.5, rows); } catch { threw = true; }
  check(threw, `${rows} rows of blading is not a stage and must throw`);
}
// The row count a section-sized duty gets, and the blade speed it lands on:
// a real large set runs 250-400 m/s mean, so every one of these must.
console.log('   dh_design (kJ/kg)   rows    D (m)   u (m/s)');
for (const dh of [100e3, 300e3, 540e3, 1000e3]) {
  const rows = defaultBladeRows(dh, DEFAULT_DEGREE_OF_REACTION);
  const D = optimumBladeDiameter(dh, 3600, DEFAULT_DEGREE_OF_REACTION, rows);
  const u = bladeSpeed(D, 3600, 1);
  console.log(`  ${(dh / 1e3).toFixed(0).padStart(17)}  ${rows.toString().padStart(5)}  ` +
    `${D.toFixed(3).padStart(7)}  ${u.toFixed(0).padStart(8)}`);
  check(u > 200 && u < 450,
    `a ${(dh / 1e3).toFixed(0)} kJ/kg section must come out at a blade speed blading survives, got ${u.toFixed(0)} m/s`);
  check(D > 0.5 && D < 3,
    `a ${(dh / 1e3).toFixed(0)} kJ/kg section must come out a plausible rotor, got ${D.toFixed(2)} m`);
}
check(REFERENCE_BLADE_SPEED === 350, 'the reference mean blade speed is 350 m/s');
// The two classical figures, which is what makes the stage type observable at
// all: an impulse stage wants about half the spouting velocity and a 50%
// reaction stage about 0.68 of it, so for one duty the reaction rotor is
// sqrt(2) times the diameter of the impulse one.
check(Math.abs(optimumBladeSpeedRatio(0) - 0.478) < 0.005,
  `a pure impulse stage peaks near u/c 0.48, got ${optimumBladeSpeedRatio(0).toFixed(4)}`);
check(Math.abs(optimumBladeSpeedRatio(0.5) - 0.676) < 0.005,
  `a 50% reaction stage peaks near u/c 0.68, got ${optimumBladeSpeedRatio(0.5).toFixed(4)}`);
check(Math.abs(optimumBladeSpeedRatio(0.5) / optimumBladeSpeedRatio(0) - Math.SQRT2) < 1e-12,
  'the 50%-reaction optimum must be exactly sqrt(2) times the impulse optimum');
check(DEFAULT_DEGREE_OF_REACTION === 0.5,
  'an unspecified machine is a 50% reaction machine, as large sets are');
for (const R of [-0.01, 1, 1.5, NaN]) {
  let threw = false;
  try { optimumBladeSpeedRatio(R); } catch { threw = true; }
  check(threw, `a degree of reaction of ${R} is not a stage and must throw`);
}
console.log('  impulse 0.48, 50% reaction 0.68, out-of-range throws: ok');

// ---------------------------------------------------------------------------
// 1b. The blade-speed parabola, now in ABSOLUTE u/c
// ---------------------------------------------------------------------------
// bladeSpeedFactor(u, dh_s, nu_opt) is a function of r = u/(nu_opt sqrt(2 dh_s))
// alone, and should be r(2 - r).
console.log('\n=== Blade-speed ratio: the Euler parabola ===');
const DESIGN_DROP = 400e3;  // J/kg - any stage; only the ratio matters
const RPM = synchronousRpm(DEFAULT_GRID_FREQUENCY_HZ, DEFAULT_GENERATOR_POLES);
const NU_OPT = optimumBladeSpeedRatio(DEFAULT_DEGREE_OF_REACTION);
// The diameter a competent designer gives a stage of this duty - everything
// below is that machine, run off its design point.
const D_OPT = optimumBladeDiameter(DESIGN_DROP, RPM, DEFAULT_DEGREE_OF_REACTION);
const uAt = (speed: number) => bladeSpeed(D_OPT, RPM, speed);
console.log(`  a ${(DESIGN_DROP / 1e3).toFixed(0)} kJ/kg stage at ${RPM.toFixed(0)} rpm wants D = ` +
  `${D_OPT.toFixed(3)} m, so u = ${uAt(1).toFixed(1)} m/s against c = ${Math.sqrt(2 * DESIGN_DROP).toFixed(1)} m/s`);
check(Math.abs(uAt(1) / Math.sqrt(2 * DESIGN_DROP) - NU_OPT) < 1e-12,
  'the optimum diameter must put the design point at exactly nu_opt');
console.log('   speed   dh_design/dh    u (m/s)     r      factor     r(2-r)');
console.log('  ' + '-'.repeat(66));
let worstParabola = 0;
for (const [speed, ratio] of [
  [0, 1], [0.25, 1], [0.5, 1], [0.75, 1], [1, 1], [1.1, 1], [1.5, 1], [2, 1],
  [1, 0.25], [1, 4], [1, 0.5], [0.5, 4],
] as Array<[number, number]>) {
  const f = bladeSpeedFactor(uAt(speed), DESIGN_DROP / ratio, NU_OPT);
  const r = speed * Math.sqrt(ratio);
  const want = r * (2 - r);
  worstParabola = Math.max(worstParabola, Math.abs(f - want));
  console.log(`  ${speed.toFixed(2).padStart(6)}  ${ratio.toFixed(3).padStart(12)}  ${uAt(speed).toFixed(1).padStart(9)}  ` +
    `${r.toFixed(4).padStart(6)}  ${f.toFixed(6).padStart(9)}  ${want.toFixed(6).padStart(9)}`);
}
check(worstParabola < 1e-12, `the factor must be exactly r(2-r), worst ${worstParabola}`);

// THE ANCHOR, and the one property that makes this change reviewable: a stage
// given the optimum diameter for its design drop reproduces the old
// ratio-of-ratios form r = speed * sqrt(dh_design/dh_s) - for ANY pole count,
// grid frequency and degree of reaction, because D, n and nu_opt all cancel.
console.log('\n=== A machine sized for its optimum reproduces the old r = speed sqrt(dh_d/dh) ===');
let worstAnchor = 0;
for (const poles of [2, 4]) {
  for (const R of [0, 0.3, 0.5, 0.8]) {
    for (const f of [50, 60]) {
      for (const rows of [1, 3, 12]) {
        const n = synchronousRpm(f, poles);
        const D = optimumBladeDiameter(DESIGN_DROP, n, R, rows);
        for (const [speed, ratio] of [[1, 1], [0.5, 1], [1, 0.25], [0.3, 3], [1.4, 1]] as Array<[number, number]>) {
          const got = bladeSpeedFactor(bladeSpeed(D, n, speed), DESIGN_DROP / ratio,
            optimumBladeSpeedRatio(R, rows));
          const r = speed * Math.sqrt(ratio);
          worstAnchor = Math.max(worstAnchor, Math.abs(got - r * (2 - r)));
        }
      }
    }
  }
}
check(worstAnchor < 1e-12,
  `optimum-sized blading must cancel D, n, nu_opt and the row count out of r, worst ${worstAnchor}`);
console.log(`  2- and 4-pole, 50 and 60 Hz, impulse to 80% reaction, 1 to 12 rows: ` +
  `identical (worst ${worstAnchor.toExponential(1)}): ok`);

// The three points the shape is defined by
check(bladeSpeedFactor(0, DESIGN_DROP, NU_OPT) === 0,
  'a locked rotor must have exactly zero efficiency');
check(Math.abs(bladeSpeedFactor(uAt(1), DESIGN_DROP, NU_OPT) - 1) < 1e-15,
  'the optimum u/c must be exactly the peak');
check(Math.abs(bladeSpeedFactor(uAt(2), DESIGN_DROP, NU_OPT)) < 1e-15,
  'twice the optimum blade-speed ratio must be exactly zero again');
// The peak is a peak: nothing beats r = 1
let worstAbovePeak = 0;
for (let r = 0; r <= 2.0001; r += 0.01) {
  worstAbovePeak = Math.max(worstAbovePeak, bladeSpeedFactor(uAt(r), DESIGN_DROP, NU_OPT));
}
check(worstAbovePeak <= 1 + 1e-12, `nothing may beat the optimum u/c, got ${worstAbovePeak}`);
// Symmetry about r = 1
let worstSymmetry = 0;
for (const d of [0.1, 0.3, 0.5, 0.9]) {
  const lo = bladeSpeedFactor(uAt(1 - d), DESIGN_DROP, NU_OPT);
  const hi = bladeSpeedFactor(uAt(1 + d), DESIGN_DROP, NU_OPT);
  worstSymmetry = Math.max(worstSymmetry, Math.abs(lo - hi));
}
check(worstSymmetry < 1e-12, `the parabola must be symmetric about its peak, worst ${worstSymmetry}`);
// Half speed: a quarter of the drop in r-space is 0.5 * 1.5 = 0.75
check(Math.abs(bladeSpeedFactor(uAt(0.5), DESIGN_DROP, NU_OPT) - 0.75) < 1e-12,
  'half speed at the design drop must give 0.75 of the peak');
console.log(`  shape (0 at rest, peak at the optimum, 0 at 2x, symmetric): ok`);

// ---------------------------------------------------------------------------
// 1c. The NEW capability: a machine that was designed badly pays for it at
//     its own design point, and the penalty is exactly the parabola.
// ---------------------------------------------------------------------------
console.log('\n=== An off-optimum rotor pays at full load, at rated speed, on dry steam ===');
console.log('   D/D_opt    u (m/s)      u/c       r      factor');
let worstPenalty = 0;
for (const scale of [0.5, 0.75, 0.9, 1.0, 1.1, 1.5, 2.0]) {
  const D = scale * D_OPT;
  const u = bladeSpeed(D, RPM, 1);
  const f = bladeSpeedFactor(u, DESIGN_DROP, NU_OPT);
  // r is linear in the diameter, so the factor is exactly scale(2 - scale)
  worstPenalty = Math.max(worstPenalty, Math.abs(f - scale * (2 - scale)));
  console.log(`  ${scale.toFixed(2).padStart(8)}  ${u.toFixed(1).padStart(9)}  ` +
    `${(u / Math.sqrt(2 * DESIGN_DROP)).toFixed(4).padStart(8)}  ${scale.toFixed(3).padStart(6)}  ${f.toFixed(4).padStart(9)}`);
}
check(worstPenalty < 1e-12,
  `an off-optimum diameter must cost exactly s(2-s) of the peak, worst ${worstPenalty}`);
// The two flavours of "designed badly" worth naming
check(Math.abs(bladeSpeedFactor(bladeSpeed(0.75 * D_OPT, RPM, 1), DESIGN_DROP, NU_OPT) - 0.9375) < 1e-12,
  'a rotor 25% under-diameter must make 93.75% of the peak');
check(bladeSpeedFactor(bladeSpeed(2 * D_OPT, RPM, 1), DESIGN_DROP, NU_OPT) === 0,
  'a rotor at twice the optimum diameter must make exactly nothing');
// ...and the stage type itself is now observable: give an impulse stage the
// diameter a 50%-reaction stage of the same duty wants (sqrt(2) bigger) and
// it lands at r = sqrt(2), making 2 sqrt(2) - 2 = 0.586 of the peak.
{
  const Dreaction = optimumBladeDiameter(DESIGN_DROP, RPM, 0.5);
  const asImpulse = bladeSpeedFactor(bladeSpeed(Dreaction, RPM, 1), DESIGN_DROP, optimumBladeSpeedRatio(0));
  check(Math.abs(asImpulse - (2 * Math.SQRT2 - 2)) < 1e-12,
    `reaction blading run as impulse must make 2sqrt(2)-2 of its peak, got ${asImpulse}`);
  console.log(`  a 50%-reaction rotor (D ${Dreaction.toFixed(3)} m) built as IMPULSE blading makes ` +
    `${(100 * asImpulse).toFixed(1)}% of peak: the stage type is observable: ok`);
}

// Past r = 2 the factor is negative - the stage churns instead of working -
// and the WORK that produces must stay bounded as the drop collapses. With
// absolute blading the asymptote is set by the BLADE SPEED alone:
//   (eta/peak) dh_s = 2 u sqrt(dh_s/2)/nu_opt - u^2/(2 nu_opt^2)
// so it tends to -u^2/(2 nu_opt^2) from above. For optimum-sized blading at
// rated speed that is exactly -designDrop, the bound the old form had.
console.log('\n=== Ventilation: a stage with almost nothing to expand through ===');
console.log('      dh_s (kJ/kg)      factor      eta*dh_s (kJ/kg)   limit');
const windageLimit = -Math.pow(uAt(1), 2) / (2 * NU_OPT * NU_OPT);
check(Math.abs(windageLimit + DESIGN_DROP) < 1e-6 * DESIGN_DROP,
  `optimum blading at rated speed must churn at -designDrop, got ${(windageLimit / 1e3).toFixed(3)} kJ/kg`);
let worstWindage = 0;
for (const dh of [100e3, 10e3, 1e3, 100, 10, 1]) {
  const f = bladeSpeedFactor(uAt(1), dh, NU_OPT);
  const work = f * dh;               // eta/peak * dh_s
  const shortfall = work - windageLimit;
  worstWindage = Math.max(worstWindage,
    Math.abs(shortfall - 2 * Math.sqrt(dh * DESIGN_DROP)) / DESIGN_DROP);
  console.log(`  ${(dh / 1e3).toFixed(4).padStart(15)}  ${f.toFixed(2).padStart(11)}  ` +
    `${(work / 1e3).toFixed(3).padStart(16)}  ${(windageLimit / 1e3).toFixed(1).padStart(8)}`);
}
check(worstWindage < 1e-9,
  `the windage work must be -designDrop + 2 sqrt(dh_s designDrop), worst ${worstWindage}`);
check(bladeSpeedFactor(uAt(1), 1e-6, NU_OPT) * 1e-6 > windageLimit,
  'the churning work must stay above its asymptote, never run past it');
// ...and the general bound, for blading of any diameter at any speed
let worstGeneralWindage = 0;
for (const scale of [0.5, 1, 2]) {
  for (const speed of [0.3, 1, 1.2]) {
    const u = bladeSpeed(scale * D_OPT, RPM, speed);
    const limit = -u * u / (2 * NU_OPT * NU_OPT);
    for (const dh of [1e3, 10, 1e-3]) {
      const work = bladeSpeedFactor(u, dh, NU_OPT) * dh;
      if (!(work > limit)) worstGeneralWindage = 1;
      worstGeneralWindage = Math.max(worstGeneralWindage,
        Math.abs((work - limit) - 2 * u * Math.sqrt(dh / 2) / NU_OPT) / Math.abs(limit));
    }
  }
}
check(worstGeneralWindage < 1e-9,
  `the churning work must be -u^2/(2 nu_opt^2) + 2u sqrt(dh/2)/nu_opt for any blading, worst ${worstGeneralWindage}`);
console.log('  the churning work is bounded by the blade speed alone, not runaway: ok');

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
  const wet = expandStageAt(dry, bar(0.1), {
    peak,
    bladeSpeed: bladeSpeed(optimumBladeDiameter(drop, RPM, DEFAULT_DEGREE_OF_REACTION), RPM, 1),
    optimumRatio: NU_OPT,
  });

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
    peak: TURBINE_ISENTROPIC_EFFICIENCY,
    bladeSpeed: bladeSpeed(optimumBladeDiameter(drop, RPM, DEFAULT_DEGREE_OF_REACTION), RPM, 1),
    optimumRatio: NU_OPT,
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
    const D = optimumBladeDiameter(drop * ratio, RPM, DEFAULT_DEGREE_OF_REACTION);
    const r = expandStageAt(inlet, bar(0.1), {
      peak: TURBINE_ISENTROPIC_EFFICIENCY,
      bladeSpeed: bladeSpeed(D, RPM, speed),
      optimumRatio: NU_OPT,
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
for (const preset of [
  'src/presets/xe100.json', 'src/presets/pwr.json', 'src/presets/bwr.json', 'src/presets/htgr.json',
]) {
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

    // The BLADING the factory gave it. None of these presets declares a
    // diameter, so every stage must come out sized for its own optimum: at
    // rated speed on its design drop, u/c must be exactly nu_opt and the
    // blade-speed factor exactly 1 - which is what keeps the preset's power
    // output where it was before geometry existed.
    const rpm = chain.map(n => n.ratedRpm);
    check(rpm.every(n => n === 3600),
      `${preset} ${id}: a 2-pole set on a 60 Hz grid turns 3600 rpm, got ${rpm}`);
    let worstStage = 0;
    const geom = chain.map(n => {
      const nu = bladeSpeed(n.bladeDiameter!, n.ratedRpm!, 1) / Math.sqrt(2 * n.designStageDrop!);
      worstStage = Math.max(worstStage,
        Math.abs(bladeSpeedFactor(bladeSpeed(n.bladeDiameter!, n.ratedRpm!, 1),
          n.designStageDrop!, n.optimumBladeSpeedRatio!) - 1));
      return `${n.bladeRows} rows, D ${n.bladeDiameter!.toFixed(2)} m, ` +
        `u ${bladeSpeed(n.bladeDiameter!, n.ratedRpm!, 1).toFixed(0)} m/s -> u/c ${nu.toFixed(3)} ` +
        `of ${n.optimumBladeSpeedRatio!.toFixed(3)}`;
    });
    console.log(`    blading: ${geom.join(' | ')}`);
    // A real rotor, not a lumped fiction: a steam turbine's mean blade
    // diameter is 1-3 m and its mean blade speed 250-400 m/s.
    check(chain.every(n => (n.bladeDiameter ?? 0) > 0.5 && (n.bladeDiameter ?? 0) < 3),
      `${preset} ${id}: blade diameters ${chain.map(n => n.bladeDiameter)} m are not a steam rotor`);
    check(chain.every(n => {
      const u = bladeSpeed(n.bladeDiameter!, n.ratedRpm!, 1);
      return u > 200 && u < 450;
    }), `${preset} ${id}: blade speeds ${chain.map(n => bladeSpeed(n.bladeDiameter!, n.ratedRpm!, 1).toFixed(0))} m/s ` +
      `are not speeds blading survives`);
    check(worstStage < 1e-12,
      `${preset} ${id}: an undeclared rotor must sit exactly at its optimum, worst error ${worstStage}`);

    // VENTILATION, on the real machine's own blading. When a secondary side
    // depressurises, the pressure ratio across the exhaust stage collapses
    // while the rotor keeps turning: u/c runs past twice the optimum, the
    // parabola goes negative and the stage churns instead of working. That is
    // the HTGR preset's -0.49 MW windmilling turbine, and what has to hold is
    // that it is BOUNDED - the churning work per kilogram cannot run away.
    // With absolute blading the bound is -u^2/(2 nu_opt^2), which for blading
    // sized at its optimum is exactly -speed^2 x the stage's design drop.
    {
      const last = chain[chain.length - 1];
      const u = bladeSpeed(last.bladeDiameter!, last.ratedRpm!, 1);
      const bound = -u * u / (2 * last.optimumBladeSpeedRatio! * last.optimumBladeSpeedRatio!);
      check(Math.abs(bound + last.designStageDrop!) < 1e-9 * last.designStageDrop!,
        `${preset} ${id}: the windage bound must be -designStageDrop, got ${(bound / 1e3).toFixed(3)} vs ` +
        `${(-last.designStageDrop! / 1e3).toFixed(3)} kJ/kg`);
      // Walk the drop down to nothing through the SAME call the plant makes
      let wentNegative = false;
      let worstBound = 0;
      for (const frac of [0.3, 0.1, 0.03, 1e-3, 1e-6]) {
        const dh = frac * last.designStageDrop!;
        const work = bladeSpeedFactor(u, dh, last.optimumBladeSpeedRatio!) * dh;
        if (work < 0) wentNegative = true;
        if (!(work > bound)) worstBound = 1;
      }
      check(wentNegative, `${preset} ${id}: a collapsed pressure ratio must make the exhaust stage churn`);
      check(worstBound === 0, `${preset} ${id}: the churning work ran past its bound`);
      console.log(`    ventilation: u ${u.toFixed(0)} m/s, churning work bounded by ` +
        `${(bound / 1e3).toFixed(1)} kJ/kg = -1 x design drop: ok`);
    }
  }
  check(machines > 0, `${preset}: no turbine found to check`);
  // The expansion must run on the freshly-built plant without complaining
  expandTurbines(state);
}

// The last row expands to the pressure at its own exhaust: a machine backed up
// behind a choked opening earns nothing for the vacuum on the far side of it.
{
  const { state } = buildSimFromFile('src/presets/pwr.json');
  for (const c of state.flowConnections) if (c.toNodeId === 'turbine-1' || c.fromNodeId === 'turbine-1') c.massFlowRate = 340;
  const powerAt = (exhaust: number, condenser: number) => {
    state.flowNodes.get('turbine-1')!.fluid.pressure = exhaust;
    state.flowNodes.get('condenser-1')!.fluid.pressure = condenser;
    return expandTurbines(state)[0].power;
  };
  const open = powerAt(5e3, 5e3), choked = powerAt(1e5, 5e3);
  console.log(`\n  exhaust at 0.05 bar ${(open / 1e6).toFixed(0)} MW, at 1 bar ${(choked / 1e6).toFixed(0)} MW, condenser at 0.05 bar in both`);
  check(choked > 0 && choked < 0.75 * open, `back pressure at the exhaust must cost the machine work: ${choked} of ${open} W`);
  check(powerAt(1e5, 9e4) === choked, 'the condenser pressure reaches the blading only through the exhaust');
}

if (failures > 0) {
  throw new Error(`[check-turbine-efficiency] ${failures} check(s) failed - see FAIL lines above`);
}
console.log('\nall turbine-efficiency checks passed\n');
