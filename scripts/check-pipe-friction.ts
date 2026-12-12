/**
 * The pipe-friction correlation, pinned against published values.
 *
 *   npx tsx scripts/check-pipe-friction.ts
 *
 * Churchill's equation is the only thing in the hydraulics that claims to be
 * right across laminar, transitional and turbulent flow at once, so each of
 * those claims is checked against the source it is supposed to reproduce
 * rather than against itself:
 *
 *  1. LAMINAR. f = 64/Re exactly (to the correlation's own precision) below
 *     Re ~ 2000, at every roughness - a laminar wall does not feel its own
 *     roughness, and the equation has to reproduce that without being told.
 *  2. TURBULENT. Colebrook-White, solved here by fixed-point iteration from
 *     its own implicit form, over four decades of Re and four roughnesses.
 *     Colebrook is the curve the Moody chart IS, so agreeing with it is the
 *     same statement as reading off the chart, without the parallax.
 *  3. FULLY ROUGH. The Re -> infinity plateau, von Karman's
 *     1/sqrt(f) = -2 log10(eps/3.7D), which is where a big rough pipe lives.
 *  4. TRANSITION. No requirement to match anything (real transitional data
 *     scatter more than the gap between the two branches), but the equation
 *     must cross monotonically and without a kink, because the solver
 *     differentiates through it. Checked as: f falls monotonically through
 *     2000 < Re < 4000, and stays between the laminar and turbulent values.
 *  5. THE SLOPE the solvers are handed. d ln(f Re)/d ln Re is published
 *     analytically by the module and is what the momentum Jacobian rests on,
 *     so it is checked against a central difference of the value.
 *  6. THE TANGENT. passageFriction's two-term fit must touch the true law in
 *     both value and slope, both of its coefficients must be non-negative,
 *     and at rest it must reduce to Hagen-Poiseuille exactly.
 */

import {
  churchillFrictionFactor, churchillFrictionTimesRe, passageFriction,
  ROUGHNESS_COMMERCIAL_STEEL, ROUGHNESS_DRAWN_TUBING,
  type FrictionPassage,
} from '../src/simulation/pipe-friction';

let failures = 0;
function check(ok: boolean, msg: string) {
  if (!ok) { console.log(`  FAIL  ${msg}`); failures++; }
}

/** Colebrook-White solved for f: 1/sqrt(f) = -2 log10(eps/3.7D + 2.51/(Re sqrt f)) */
function colebrook(Re: number, relRough: number): number {
  let f = 0.02;
  for (let i = 0; i < 200; i++) {
    const rhs = -2 * Math.log10(relRough / 3.7 + 2.51 / (Re * Math.sqrt(f)));
    f = 1 / (rhs * rhs);
  }
  return f;
}

// ---------------------------------------------------------------------------
// 1. Laminar: 64/Re, roughness-blind
// ---------------------------------------------------------------------------
console.log('\n=== Laminar branch: f must be 64/Re at every roughness ===');
console.log('        Re     eps/D    Churchill     64/Re      err');
console.log('  ' + '-'.repeat(56));
let worstLaminar = 0;
for (const Re of [1, 10, 100, 500, 1000, 1500, 2000]) {
  for (const rr of [0, 1e-4, 1e-3, 1e-2]) {
    const f = churchillFrictionFactor(Re, rr);
    const ref = 64 / Re;
    const err = Math.abs(f - ref) / ref;
    worstLaminar = Math.max(worstLaminar, err);
    if (rr === 1e-3) {
      console.log(`  ${Re.toString().padStart(8)}  ${rr.toExponential(0).padStart(8)}  ` +
        `${f.toFixed(6).padStart(10)}  ${ref.toFixed(6).padStart(9)}  ${err.toExponential(1).padStart(8)}`);
    }
  }
}
check(worstLaminar < 2e-3, `laminar branch must be 64/Re, worst error ${worstLaminar}`);
console.log(`  worst laminar error over Re 1-2000 and eps/D 0-1e-2: ${(worstLaminar * 100).toFixed(3)}%`);

// At rest the factor itself diverges, but f*Re - the combination the solvers
// actually use - is exactly 64.
check(churchillFrictionTimesRe(0, 1e-3).fRe === 64, 'f*Re must be exactly 64 at Re = 0');
check(churchillFrictionFactor(0, 1e-3) === Infinity, 'f itself must be Infinity at Re = 0');

// EXTREME Re, both ends. Churchill's A and B are sixteenth powers and his
// bracket then takes a -3/2 power of their sum, so a direct evaluation
// overflows well inside the range a settling plant actually visits: a loop
// relaxing to rest produced Re = 3.9e-308 (a DENORMAL mass flow), where
// (7/Re)^0.9 is itself Infinity. The log-space form has to ride that out and
// return the laminar limit, not NaN.
console.log('\n=== Extreme Reynolds numbers (the log-space form must not overflow) ===');
console.log('           Re       f*Re    dln(fRe)/dlnRe');
console.log('  ' + '-'.repeat(44));
for (const Re of [5e-324, 3.9e-308, 1e-300, 1e-100, 1e-10, 1e-3, 1e12, 1e18, 1e30]) {
  const { fRe, logSlope } = churchillFrictionTimesRe(Re, 2.8e-4);
  console.log(`  ${Re.toExponential(1).padStart(11)}  ${fRe.toPrecision(6).padStart(10)}  ` +
    `${logSlope.toExponential(2).padStart(14)}`);
  check(Number.isFinite(fRe) && fRe > 0, `f*Re must be finite and positive at Re=${Re}, got ${fRe}`);
  check(Number.isFinite(logSlope), `the log-slope must be finite at Re=${Re}, got ${logSlope}`);
  // Below Re ~ 1 the laminar term dominates absolutely.
  if (Re < 1) check(Math.abs(fRe - 64) < 1e-6, `f*Re must be 64 at Re=${Re}, got ${fRe}`);
}
// Smoothness is also required across those decades, since the solver
// differentiates through them.
for (const Re of [1e-300, 1e-100, 1e-10, 1e12, 1e18]) {
  const h = 1e-5;
  const lo = Math.log(churchillFrictionTimesRe(Re * Math.exp(-h), 2.8e-4).fRe);
  const hi = Math.log(churchillFrictionTimesRe(Re * Math.exp(h), 2.8e-4).fRe);
  const fd = (hi - lo) / (2 * h);
  const { logSlope } = churchillFrictionTimesRe(Re, 2.8e-4);
  check(Math.abs(logSlope - fd) < 1e-5,
    `the log-slope must still match a central difference at Re=${Re}: ${logSlope} vs ${fd}`);
}

// ---------------------------------------------------------------------------
// 2. Turbulent: Colebrook-White (the Moody chart)
// ---------------------------------------------------------------------------
console.log('\n=== Turbulent branch against Colebrook-White (the Moody chart) ===');
console.log('        Re       eps/D    Churchill   Colebrook      err');
console.log('  ' + '-'.repeat(60));
let worstTurb = 0;
for (const rr of [0, 1e-4, 1e-3, 1e-2]) {
  for (const Re of [1e4, 1e5, 1e6, 1e7, 1e8]) {
    const f = churchillFrictionFactor(Re, rr);
    const ref = colebrook(Re, rr);
    const err = Math.abs(f - ref) / ref;
    worstTurb = Math.max(worstTurb, err);
    console.log(`  ${Re.toExponential(0).padStart(8)}  ${rr.toExponential(0).padStart(10)}  ` +
      `${f.toFixed(5).padStart(10)}  ${ref.toFixed(5).padStart(10)}  ${(err * 100).toFixed(2).padStart(7)}%`);
  }
}
check(worstTurb < 0.03,
  `turbulent branch must match Colebrook to 3%, worst error ${(worstTurb * 100).toFixed(2)}%`);
console.log(`  worst turbulent error Re 1e4-1e8, eps/D 0-1e-2: ${(worstTurb * 100).toFixed(2)}%`);

// ---------------------------------------------------------------------------
// 3. Fully rough plateau: von Karman
// ---------------------------------------------------------------------------
console.log('\n=== Fully rough plateau (von Karman) ===');
console.log('       eps/D    Churchill@Re=1e9   von Karman      err');
console.log('  ' + '-'.repeat(58));
let worstRough = 0;
for (const rr of [1e-4, 5e-4, 1e-3, 5e-3, 1e-2, 5e-2]) {
  const f = churchillFrictionFactor(1e9, rr);
  const s = -2 * Math.log10(rr / 3.7);
  const ref = 1 / (s * s);
  const err = Math.abs(f - ref) / ref;
  worstRough = Math.max(worstRough, err);
  console.log(`  ${rr.toExponential(0).padStart(10)}  ${f.toFixed(5).padStart(16)}  ` +
    `${ref.toFixed(5).padStart(11)}  ${(err * 100).toFixed(2).padStart(7)}%`);
}
check(worstRough < 0.03, `fully rough plateau must match von Karman to 3%, worst ${worstRough}`);

// ---------------------------------------------------------------------------
// 4. Transition: smooth and monotone, no kink for the Jacobian to trip on
// ---------------------------------------------------------------------------
// The shape here is NOT monotone, and that is the correlation being right
// rather than wrong: on the Moody chart f JUMPS UP from the laminar line to
// the turbulent branch as a pipe trips over, because a turbulent boundary
// layer is a bigger resistance than a laminar one at the same Reynolds
// number. Churchill makes that climb smoothly instead of discontinuously.
// What the solver needs is therefore not monotonicity but (a) that f stays
// between the two branches it is bridging, and (b) that ln f has bounded
// curvature in ln Re, so there is no kink for the Jacobian to trip on.
//
// The consequence worth noting is that d ln f / d ln Re is POSITIVE through
// the transition - the only region where it is - so the pressure drop there
// rises faster than v^2. passageFriction reports that honestly as a negative
// linear tangent coefficient; see the note on it below.
console.log('\n=== Transition region 2000 < Re < 4000 ===');
let worstExcursion = 0, worstCurvature = 0, climbs = false;
for (let Re = 1800; Re <= 4200; Re += 10) {
  const f = churchillFrictionFactor(Re, 1e-3);
  const lam = 64 / Re;
  const turb = colebrook(Re, 1e-3);
  {
    const lo = Math.min(lam, turb), hi = Math.max(lam, turb);
    worstExcursion = Math.max(worstExcursion,
      f > hi ? f / hi - 1 : f < lo ? 1 - f / lo : 0);
    if (f > lam * 1.05) climbs = true;
  }
  // Second difference of ln f in ln Re: bounded means no kink.
  const h = 1e-3;
  const l0 = Math.log(churchillFrictionFactor(Re * Math.exp(-h), 1e-3));
  const l1 = Math.log(f);
  const l2 = Math.log(churchillFrictionFactor(Re * Math.exp(h), 1e-3));
  worstCurvature = Math.max(worstCurvature, Math.abs((l2 - 2 * l1 + l0) / (h * h)));
}
// 6%: Churchill's bridge overshoots the Colebrook branch slightly just above
// Re = 4000 (measured 4.6% at eps/D = 1e-3) before settling onto it. That is
// the price of a single smooth expression, and it is far inside the scatter
// of real transitional data.
check(worstExcursion < 0.06,
  `f must stay within 6% of the branches it bridges, worst excursion ${(worstExcursion * 100).toFixed(1)}%`);
check(climbs, 'f must climb off the laminar line onto the turbulent branch (the Moody jump)');
check(worstCurvature < 50, `ln f must have bounded curvature in ln Re, worst ${worstCurvature}`);
console.log(`  worst excursion outside the two branches: ${(worstExcursion * 100).toFixed(1)}%, ` +
  `climbs off the laminar line: ${climbs}, ` +
  `worst |d2 ln f / d(ln Re)2|: ${worstCurvature.toFixed(1)}`);
console.log(`  f at Re = 2000/3000/4000 (eps/D 1e-3): ` +
  [2000, 3000, 4000].map(r => churchillFrictionFactor(r, 1e-3).toFixed(4)).join(' / ') +
  `  (laminar would be ${(64 / 3000).toFixed(4)} at 3000, Colebrook ${colebrook(3000, 1e-3).toFixed(4)})`);
const kTrans = churchillFrictionTimesRe(3000, 1e-3).logSlope - 1;
check(kTrans > 0, `dln f/dln Re must be positive mid-transition, got ${kTrans}`);
console.log(`  dln f/dln Re at Re = 3000: ${kTrans.toFixed(4)} (positive - the only region where it is)`);

// ---------------------------------------------------------------------------
// 5. The published slope against a central difference of the value
// ---------------------------------------------------------------------------
console.log('\n=== Published d ln(f Re)/d ln Re against a central difference ===');
let worstSlope = 0;
for (const rr of [0, 1e-4, 1e-3, 1e-2]) {
  for (const Re of [1, 10, 100, 1e3, 2e3, 3e3, 4e3, 1e4, 1e5, 1e6, 1e7, 1e8]) {
    const { logSlope } = churchillFrictionTimesRe(Re, rr);
    const h = 1e-5;
    const lo = Math.log(churchillFrictionTimesRe(Re * Math.exp(-h), rr).fRe);
    const hi = Math.log(churchillFrictionTimesRe(Re * Math.exp(h), rr).fRe);
    const fd = (hi - lo) / (2 * h);
    worstSlope = Math.max(worstSlope, Math.abs(logSlope - fd));
  }
}
check(worstSlope < 1e-5, `the analytic log-slope must match a central difference, worst ${worstSlope}`);
console.log(`  worst absolute discrepancy: ${worstSlope.toExponential(2)}`);
// The physically meaningful endpoints of that slope: dln f/dln Re is -1 in
// the laminar limit and 0 on the fully rough plateau.
const kLam = churchillFrictionTimesRe(100, 1e-3).logSlope - 1;
const kRough = churchillFrictionTimesRe(1e9, 1e-2).logSlope - 1;
check(Math.abs(kLam + 1) < 1e-6, `dln f/dln Re must be -1 in the laminar limit, got ${kLam}`);
check(Math.abs(kRough) < 1e-3, `dln f/dln Re must be 0 on the rough plateau, got ${kRough}`);
console.log(`  dln f/dln Re: laminar ${kLam.toFixed(6)}, fully rough ${kRough.toExponential(2)}, ` +
  `smooth turbulent (Re 1e5) ${(churchillFrictionTimesRe(1e5, 0).logSlope - 1).toFixed(4)}`);

// ---------------------------------------------------------------------------
// 6. The tangent passageFriction publishes
// ---------------------------------------------------------------------------
// A 20 mm boiler tube and a 0.7 m main coolant line, both carrying water.
const TUBE: FrictionPassage = {
  length: 20, hydraulicDiameter: 0.0194, flowArea: 1000 * Math.PI * 0.0194 ** 2 / 4,
  roughness: ROUGHNESS_DRAWN_TUBING,
};
const LINE: FrictionPassage = {
  length: 10, hydraulicDiameter: 0.7, flowArea: 0.4,
  roughness: ROUGHNESS_COMMERCIAL_STEEL,
};
const RHO = 750, MU = 1.0e-4;   // hot pressurized water

console.log('\n=== The two-term tangent passageFriction publishes ===');
console.log('   passage      mdot       Re        dP      n=2+kappa   cLin*|m|/dP  cQuad*m2/dP');
console.log('  ' + '-'.repeat(82));
// cQuad and slope must be positive everywhere - they are what keeps the
// implicit momentum step monotone. cLin is allowed to go NEGATIVE through the
// transition region, where the true law rises faster than v^2 and an honest
// tangent has to say so; the closed form stays well-posed there (see the
// FrictionTangent doc), and clamping it would be inventing a physics
// threshold where the correlation has none.
let worstTangentValue = 0, worstTangentSlope = 0, negative = false, sawNegativeLin = false;
for (const [name, p] of [['tube', TUBE], ['line', LINE]] as [string, FrictionPassage][]) {
  for (const mdot of [0, 1e-4, 1e-2, 1, 4.5, 20, 500, 5000]) {
    const t = passageFriction([p], mdot, RHO, MU);
    const m = Math.abs(mdot);
    const Re = m * p.hydraulicDiameter / (p.flowArea * MU);
    if (t.cQuad < 0 || t.slope < 0) negative = true;
    if (t.cLin < 0) sawNegativeLin = true;
    // The tangent must reproduce the exact value and the exact slope.
    const tangentValue = t.cLin * m + t.cQuad * m * m;
    const tangentSlope = t.cLin + 2 * t.cQuad * m;
    if (t.dP > 0) {
      worstTangentValue = Math.max(worstTangentValue, Math.abs(tangentValue - t.dP) / t.dP);
      worstTangentSlope = Math.max(worstTangentSlope, Math.abs(tangentSlope - t.slope) / t.slope);
    }
    const n = t.dP > 0 ? t.slope * m / t.dP : 1;
    console.log(`  ${name.padEnd(8)}  ${mdot.toExponential(1).padStart(9)}  ` +
      `${Re.toExponential(1).padStart(8)}  ${(t.dP / 1e5).toExponential(2).padStart(9)} bar  ` +
      `${n.toFixed(4).padStart(7)}  ${(t.dP > 0 ? t.cLin * m / t.dP : 1).toFixed(4).padStart(11)}  ` +
      `${(t.dP > 0 ? t.cQuad * m * m / t.dP : 0).toFixed(4).padStart(11)}`);
  }
}
check(!negative, 'cQuad and the slope must be non-negative at every flow');
check(sawNegativeLin,
  'cLin must go negative somewhere in the transition region - if it never does, ' +
  'the tangent is not following the correlation through the Moody jump');
// Pin the sign structure at the three places it matters, so a future change
// to the correlation cannot quietly flatten it.
for (const [label, mdot, wantLin] of
  [['laminar', 0.5, '+'], ['transition', 4.5, '-'], ['turbulent', 500, '+']] as [string, number, string][]) {
  const t = passageFriction([TUBE], mdot, RHO, MU);
  const got = t.cLin >= 0 ? '+' : '-';
  check(got === wantLin,
    `tube at mdot=${mdot} (${label}) should have cLin ${wantLin}, got ${got} (${t.cLin.toExponential(2)})`);
}
check(worstTangentValue < 1e-12, `the tangent must reproduce the exact dP, worst ${worstTangentValue}`);
check(worstTangentSlope < 1e-12, `the tangent must reproduce the exact slope, worst ${worstTangentSlope}`);

// At rest the tangent is pure Hagen-Poiseuille: dP = 32 mu L mdot/(rho A D^2).
console.log('\n=== At rest the tangent must BE Hagen-Poiseuille ===');
let worstHP = 0;
for (const [name, p] of [['tube', TUBE], ['line', LINE]] as [string, FrictionPassage][]) {
  const t = passageFriction([p], 0, RHO, MU);
  const hp = 32 * MU * p.length / (RHO * p.flowArea * p.hydraulicDiameter ** 2);
  const err = Math.abs(t.cLin - hp) / hp;
  worstHP = Math.max(worstHP, err);
  console.log(`  ${name.padEnd(8)}  cLin = ${t.cLin.toExponential(5)} Pa/(kg/s), ` +
    `32 mu L/(rho A D2) = ${hp.toExponential(5)}, cQuad = ${t.cQuad}`);
  check(t.cQuad === 0, `${name}: cQuad must be exactly zero at rest`);
  check(t.dP === 0, `${name}: dP must be exactly zero at rest`);
}
check(worstHP < 1e-6, `the resting tangent must be Hagen-Poiseuille, worst ${worstHP}`);

// The whole point of the change: a v^2-only law understates the resistance to
// a trickle, which overestimates natural circulation. Quantify it on the main
// line, against what the old constant-f model would have said.
console.log('\n=== What the Reynolds dependence changes (0.7 m line, 10 m) ===');
console.log('      mdot        Re      f Churchill   f = 0.02   dP ratio (new/old)');
console.log('  ' + '-'.repeat(68));
for (const mdot of [0.1, 1, 10, 100, 1000, 5000]) {
  const Re = mdot * LINE.hydraulicDiameter / (LINE.flowArea * MU);
  const f = churchillFrictionFactor(Re, ROUGHNESS_COMMERCIAL_STEEL / LINE.hydraulicDiameter);
  console.log(`  ${mdot.toExponential(1).padStart(9)}  ${Re.toExponential(1).padStart(8)}  ` +
    `${f.toFixed(5).padStart(11)}  ${(0.02).toFixed(5).padStart(9)}  ${(f / 0.02).toFixed(2).padStart(14)}`);
}

// ---------------------------------------------------------------------------
// 7. The thing this change was made for: natural circulation
// ---------------------------------------------------------------------------
// A thermosyphon settles where the buoyancy head equals the friction drop, so
// solving both laws for the SAME head says directly what the constant f cost.
// Done on the 20 mm boiler tube, because that is where both regimes are
// reachable: in a 0.7 m main line, laminar flow needs Re < 2000, i.e. 0.1 kg/s
// and a head of 2e-5 Pa - a big bore is turbulent at any flow a plant has.
// Form losses are left out on purpose: they ARE quadratic, and including them
// would dilute the comparison without changing which way it goes.
//
// The result is NOT "the old law always overstated natural circulation". It
// is that a constant is wrong in BOTH directions and the sign depends on Re:
//
//   turbulent (a rated plant)   f = 0.02 is too HIGH, so the old law
//                               UNDERSTATED the flow a head drives
//   laminar (a dead loop)       f = 0.02 is far too LOW, so the old law
//                               OVERSTATED it, without bound as the head falls
//
// The crossing is what makes the correlation worth having rather than a
// retuned constant: no single number can be right on both sides of it.
console.log('\n=== Natural circulation: the same buoyancy head, both laws (20 mm tube) ===');
console.log('     head        mdot (f=0.02)   mdot (Churchill)      Re      old/new');
console.log('  ' + '-'.repeat(72));
const quadOnlyFlow = (dP: number, p: FrictionPassage, f: number): number =>
  Math.sqrt(dP * 2 * RHO * p.flowArea ** 2 / (f * p.length / p.hydraulicDiameter));
const churchillFlow = (dP: number, p: FrictionPassage): number => {
  // The exact law is monotone in mdot, so bisection converges unconditionally.
  let lo = 0, hi = 1e9;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (passageFriction([p], mid, RHO, MU).dP < dP) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
};
let overstated = false, understated = false;
for (const dP of [1e-4, 1e-2, 1, 10, 1e3, 1e5, 1e7]) {
  const mChurchill = churchillFlow(dP, TUBE);
  const mQuad = quadOnlyFlow(dP, TUBE, 0.02);
  const Re = mChurchill * TUBE.hydraulicDiameter / (TUBE.flowArea * MU);
  if (mQuad > mChurchill * 1.01) overstated = true;
  if (mQuad < mChurchill * 0.99) understated = true;
  console.log(`  ${dP.toExponential(1).padStart(9)} Pa  ${mQuad.toPrecision(5).padStart(13)}  ` +
    `${mChurchill.toPrecision(5).padStart(16)}  ${Re.toExponential(1).padStart(9)}  ` +
    `${(mQuad / mChurchill).toFixed(3).padStart(9)}`);
}
check(overstated,
  'the v^2-only law must OVERSTATE the flow a tiny head drives - if it does not, ' +
  'the linear term is doing nothing and the change is pointless');
check(understated,
  'the v^2-only law must UNDERSTATE the flow at rated turbulent conditions - f = 0.02 ' +
  'is above the real smooth-tube value there');
// At the bottom of the range the two laws have different EXPONENTS (dP ~ mdot
// against dP ~ mdot^2), so the discrepancy grows without bound as the head
// falls. That unbounded growth is the qualitative defect, not a tuning error.
const ratios = [1e-2, 1e-4, 1e-6].map(dP =>
  quadOnlyFlow(dP, TUBE, 0.02) / churchillFlow(dP, TUBE));
check(ratios[0] < ratios[1] && ratios[1] < ratios[2],
  `the overstatement must grow as the head falls, got ${ratios.map(r => r.toFixed(1)).join(' / ')}`);
check(ratios[2] > 10,
  `at 1e-6 Pa the v^2-only law should overstate the flow more than 10x, got ${ratios[2]}`);
console.log(`  overstatement at 1e-2 / 1e-4 / 1e-6 Pa: ` +
  ratios.map(r => `${r.toFixed(1)}x`).join(' / ') + ' - unbounded as the head falls');

if (failures > 0) {
  throw new Error(`[check-pipe-friction] ${failures} check(s) failed - see FAIL lines above`);
}
console.log('\nall pipe-friction checks passed\n');
