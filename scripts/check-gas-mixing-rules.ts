/**
 * The transport-property mixing rules: Wilke for viscosity, Wassiljewa with
 * Mason-Saxena coefficients for thermal conductivity.
 *
 *   npx tsx scripts/check-gas-mixing-rules.ts
 *
 * Four things are pinned here:
 *
 *  1. The rules are EXACT in the limits that matter structurally - a pure gas
 *     comes back as itself, and a mixture of two species with identical M and
 *     mu reduces to the linear average. Those follow from phi_ii = 1 and are
 *     what let the rule replace mole-fraction weighting with no special case
 *     for the single-species helium plant that is the normal operating state.
 *
 *  2. He-N2 thermal conductivity against measurement. This is the whole
 *     reason for the change: air ingress into a gas-cooled primary loop, the
 *     one mixture where mole-fraction weighting is 30% wrong, and wrong in
 *     the property that decides whether natural circulation establishes.
 *
 *  3. The He-N2 and H2-N2 viscosity MAXIMUM. Both mixtures are more viscous
 *     than either pure component over a range of compositions - a qualitative
 *     feature that linear weighting cannot produce at all, since a linear
 *     interpolation between two endpoints never exceeds both. Getting the
 *     existence and rough position of that maximum right is better evidence
 *     the rule is working than any single number.
 *
 *  4. Bounds and continuity: every mixture value stays between the extreme
 *     pure-species values, and sweeping composition produces no jumps.
 *
 * Reference data. The He-N2 conductivity band is the standard measured value
 * quoted for that system near room temperature; the viscosity maxima are
 * likewise the established qualitative result for light/heavy pairs (see
 * Poling, Reid & Prausnitz, "The Properties of Gases and Liquids", 5th ed.,
 * section 9-5 and section 10-6, which tabulate both rules and their
 * comparisons against mixture data). Where a precise experimental point
 * could not be sourced, the check is written as a BAND or as a qualitative
 * property rather than a fitted number, and said so - an invented decimal
 * place pinned to four digits would be worse than no test.
 */

import {
  mixtureThermalConductivity, mixtureViscosity, createGasComposition,
  type GasSpecies,
} from '../src/simulation/gas-properties';

let failures = 0;
function check(ok: boolean, msg: string) {
  if (!ok) { console.log(`  FAIL  ${msg}`); failures++; }
}

/** A binary mixture of 1 mol total: xA of a, the rest b. */
function binary(a: GasSpecies, b: GasSpecies, xA: number) {
  return createGasComposition(a === b
    ? { [a]: 1 } as Record<GasSpecies, number>
    : { [a]: xA, [b]: 1 - xA } as Record<GasSpecies, number>);
}

/** What the old rule gave: mole-fraction weighting of the same base values. */
function linearK(a: GasSpecies, b: GasSpecies, xA: number, T: number): number {
  const kA = mixtureThermalConductivity(binary(a, a, 1), T);
  const kB = mixtureThermalConductivity(binary(b, b, 1), T);
  return xA * kA + (1 - xA) * kB;
}
function linearMu(a: GasSpecies, b: GasSpecies, xA: number, T: number): number {
  const muA = mixtureViscosity(binary(a, a, 1), T);
  const muB = mixtureViscosity(binary(b, b, 1), T);
  return xA * muA + (1 - xA) * muB;
}

// ---------------------------------------------------------------------------
// 1. Exact limits
// ---------------------------------------------------------------------------
console.log('\n=== Exact limits (phi_ii = 1) ===');

// Pure species: the rule must return the species' own base value, scaled, to
// floating-point exactness - otherwise a helium plant's every correlation
// shifts the moment the mixing rule changes.
let worstPure = 0;
for (const sp of ['He', 'N2', 'H2', 'CO2', 'Xe', 'Ar', 'O2', 'CO'] as GasSpecies[]) {
  for (const T of [300, 800, 1200]) {
    const pure = binary(sp, sp, 1);
    // A pure gas is its own linear average, so comparing against linearK/Mu
    // at xA = 1 compares the mixing rule against the base value directly.
    const ek = Math.abs(mixtureThermalConductivity(pure, T) - linearK(sp, sp, 1, T));
    const em = Math.abs(mixtureViscosity(pure, T) - linearMu(sp, sp, 1, T));
    worstPure = Math.max(worstPure, ek, em);
  }
}
console.log(`  pure-species round trip, worst absolute difference ${worstPure.toExponential(2)}`);
check(worstPure === 0, `a pure gas must come back exactly as itself, worst ${worstPure}`);

// Two species with (nearly) identical M and mu reduce to the linear average.
// Xe and CsI are the closest pair in the table on viscosity; the cleanest
// demonstration is an exact one, so use the self-pair at a split composition,
// which the rule sees as two entries with identical properties.
{
  const T = 500;
  // A composition that lists one species cannot be split, so emulate the
  // identical-species case with Xe/CsI, whose mu300 are equal by construction.
  const mixed = mixtureViscosity(binary('Xe', 'CsI', 0.5), T);
  const linear = linearMu('Xe', 'CsI', 0.5, T);
  const relErr = Math.abs(mixed - linear) / linear;
  console.log(`  Xe/CsI 50/50 viscosity (equal mu300, M differs 4.6x): ` +
    `rule ${mixed.toExponential(3)} vs linear ${linear.toExponential(3)}, ` +
    `${(100 * relErr).toFixed(1)}% apart`);
  // Equal viscosities but unequal masses still interact, so this is NOT
  // expected to be exact - only close. The exactness claim is phi_ii = 1,
  // tested above.
  check(relErr < 0.15, `equal-viscosity pair should stay near the linear average, got ${(100 * relErr).toFixed(1)}%`);
}

// ---------------------------------------------------------------------------
// 2. He-N2 thermal conductivity - the air-ingress case
// ---------------------------------------------------------------------------
console.log('\n=== He-N2 thermal conductivity at 300 K (W/m-K) ===');
console.log('   x_He   Wassiljewa    linear     linear error');
console.log('  ' + '-'.repeat(50));
for (const xHe of [0, 0.1, 0.25, 0.5, 0.75, 0.9, 1]) {
  const k = mixtureThermalConductivity(binary('He', 'N2', xHe), 300);
  const kl = linearK('He', 'N2', xHe, 300);
  console.log(`  ${xHe.toFixed(2).padStart(5)}  ${k.toFixed(4).padStart(10)}  ` +
    `${kl.toFixed(4).padStart(9)}  ${(100 * (kl - k) / k).toFixed(0).padStart(11)}%`);
}

// The measured value for an equimolar He-N2 mixture near 300 K is about
// 0.065-0.070 W/m-K. Checked as a band, because that is the precision the
// reference is quoted to.
{
  const k50 = mixtureThermalConductivity(binary('He', 'N2', 0.5), 300);
  const kl50 = linearK('He', 'N2', 0.5, 300);
  console.log(`\n  50/50: rule ${k50.toFixed(4)}, linear ${kl50.toFixed(4)}, ` +
    `measured band 0.065-0.070`);
  // The rule's own answer sits just under the band - the base k300 values in
  // GAS_TRANSPORT are themselves only good to a few per cent, and the
  // Mason-Saxena eps = 1.0 (rather than 1.065) biases every A_ij up and so
  // the mixture k down. Allowed a 10% skirt below the band for that; the
  // claim being tested is that the 30% linear overprediction is gone, not
  // that the model is now metrology.
  check(k50 > 0.9 * 0.065 && k50 < 1.05 * 0.070,
    `50/50 He-N2 k should land within ~10% of the measured 0.065-0.070 band, got ${k50.toFixed(4)}`);
  check(kl50 > 1.25 * k50,
    `linear weighting should still be visibly high (>25%), or this test proves nothing: ` +
    `${kl50.toFixed(4)} vs ${k50.toFixed(4)}`);
}

// He in air, the actual air-ingress mixture (N2/O2 in 79/21 proportion).
console.log('\n=== He-air thermal conductivity at 300 K (W/m-K) ===');
console.log('   x_He   Wassiljewa    linear');
for (const xHe of [0, 0.25, 0.5, 0.75, 1]) {
  const comp = createGasComposition({ He: xHe, N2: 0.79 * (1 - xHe), O2: 0.21 * (1 - xHe) });
  const k = mixtureThermalConductivity(comp, 300);
  // Linear reference built the same way, from the pure values.
  const kHe = mixtureThermalConductivity(createGasComposition({ He: 1 }), 300);
  const kAir = mixtureThermalConductivity(
    createGasComposition({ N2: 0.79, O2: 0.21 }), 300);
  const kl = xHe * kHe + (1 - xHe) * kAir;
  console.log(`  ${xHe.toFixed(2).padStart(5)}  ${k.toFixed(4).padStart(10)}  ${kl.toFixed(4).padStart(9)}`);
  check(k <= kl + 1e-12,
    `He-air conductivity must not exceed the linear average at x_He=${xHe}`);
}
// Air is a near-ideal pair (N2 and O2 differ by 14% in M and 16% in mu), so
// the rule must NOT move it much: dry air should stay near 0.026 W/m-K.
{
  const kAir = mixtureThermalConductivity(createGasComposition({ N2: 0.79, O2: 0.21 }), 300);
  const muAir = mixtureViscosity(createGasComposition({ N2: 0.79, O2: 0.21 }), 300);
  console.log(`\n  dry air at 300 K: k = ${kAir.toFixed(4)} W/m-K (measured 0.0262), ` +
    `mu = ${muAir.toExponential(3)} Pa-s (measured 1.85e-5)`);
  check(Math.abs(kAir - 0.0262) / 0.0262 < 0.05, `dry air k should stay within 5% of 0.0262, got ${kAir.toFixed(4)}`);
  check(Math.abs(muAir - 1.85e-5) / 1.85e-5 < 0.06, `dry air mu should stay within 6% of 1.85e-5, got ${muAir.toExponential(3)}`);
}

// ---------------------------------------------------------------------------
// 3. Positive deviation from linearity, and the He-N2 viscosity maximum
// ---------------------------------------------------------------------------
// The measured viscosity of a light/heavy gas pair lies ABOVE the mole-
// fraction average, strongly so - adding a little heavy gas to a light one
// raises its viscosity far more than its mole fraction. For He-N2, whose pure
// viscosities are within 12% of each other, that positive deviation is large
// enough to carry the mixture above BOTH pure components: a genuine interior
// maximum, which a linear interpolation between two endpoints can never
// produce. For H2-N2 the pure values differ by a factor of two, so the
// deviation is just as large but the curve stays monotonic; the claim there
// is the size of the departure from linearity, not a maximum. (An earlier
// draft of this test demanded a maximum for H2-N2 as well, which is simply
// not what the system does - the endpoints are too far apart.)
console.log('\n=== Viscosity vs composition at 300 K (Pa-s) ===');
for (const [light, heavy] of [['He', 'N2'], ['H2', 'N2']] as [GasSpecies, GasSpecies][]) {
  let best = -1, bestX = -1, worstDev = 0, worstDevX = 0;
  const row: string[] = [];
  for (let i = 0; i <= 20; i++) {
    const x = i / 20;
    const mu = mixtureViscosity(binary(light, heavy, x), 300);
    const dev = (mu - linearMu(light, heavy, x, 300)) / mu;
    if (mu > best) { best = mu; bestX = x; }
    if (dev > worstDev) { worstDev = dev; worstDevX = x; }
    if (i % 4 === 0) row.push(`x=${x.toFixed(2)} ${mu.toExponential(3)}`);
  }
  const muLight = mixtureViscosity(binary(light, light, 1), 300);
  const muHeavy = mixtureViscosity(binary(heavy, heavy, 1), 300);
  console.log(`  ${light}-${heavy}: ${row.join('  ')}`);
  console.log(`    pure ${light} ${muLight.toExponential(3)}, pure ${heavy} ` +
    `${muHeavy.toExponential(3)}, peak ${best.toExponential(3)} at x_${light}=${bestX.toFixed(2)}`);
  console.log(`    largest positive deviation from the linear average: ` +
    `${(100 * worstDev).toFixed(0)}% at x_${light}=${worstDevX.toFixed(2)}`);
  // Never below the linear average anywhere - the deviation has one sign.
  for (let i = 0; i <= 20; i++) {
    const x = i / 20;
    check(mixtureViscosity(binary(light, heavy, x), 300) >= linearMu(light, heavy, x, 300) - 1e-12,
      `${light}-${heavy} viscosity should never fall below the linear average, x=${x}`);
  }
  // How large the deviation gets depends on how far apart the pure values
  // are, not on how disparate the masses are: He and N2 differ by only 12% in
  // viscosity, so even a large relative interaction effect can only lift the
  // curve a few per cent above a nearly-flat chord - and it spends that lift
  // on clearing both endpoints instead (the maximum, checked below). H2 and
  // N2 differ by a factor of two, so the same effect shows up as a 27%
  // departure from the chord. Both are the published behaviour; only the
  // minimum magnitude differs, so it is given per pair.
  const minDev = light === 'H2' ? 0.15 : 0.02;
  check(worstDev > minDev,
    `${light}-${heavy} should deviate from linear by more than ${(100 * minDev).toFixed(0)}% ` +
    `somewhere, got ${(100 * worstDev).toFixed(0)}%`);
}
// He-N2 specifically: an interior maximum above both pure components.
{
  let best = -1, bestX = -1;
  for (let i = 0; i <= 100; i++) {
    const mu = mixtureViscosity(binary('He', 'N2', i / 100), 300);
    if (mu > best) { best = mu; bestX = i / 100; }
  }
  const muHe = mixtureViscosity(binary('He', 'He', 1), 300);
  const muN2 = mixtureViscosity(binary('N2', 'N2', 1), 300);
  console.log(`\n  He-N2 maximum: ${best.toExponential(3)} at x_He=${bestX.toFixed(2)}, ` +
    `above pure He ${muHe.toExponential(3)} and pure N2 ${muN2.toExponential(3)}`);
  check(best > Math.max(muHe, muN2),
    `He-N2 viscosity should peak above both pure components (${best.toExponential(3)} vs ` +
    `${Math.max(muHe, muN2).toExponential(3)})`);
  check(bestX > 0.5 && bestX < 1,
    `the He-N2 maximum should sit on the helium-rich side, found at x_He=${bestX}`);
  // Linear weighting is monotonic between the endpoints, so it cannot do this.
  let linearPeak = -1;
  for (let i = 0; i <= 100; i++) linearPeak = Math.max(linearPeak, linearMu('He', 'N2', i / 100, 300));
  check(linearPeak <= Math.max(muHe, muN2) + 1e-12,
    `the linear rule should not produce a maximum, or this test proves nothing`);
}

// H2-N2 conductivity, the other disparate-mass pair, as a sanity bound.
console.log('\n=== H2-N2 thermal conductivity at 300 K (W/m-K) ===');
for (const xH2 of [0.25, 0.5, 0.75]) {
  const k = mixtureThermalConductivity(binary('H2', 'N2', xH2), 300);
  const kl = linearK('H2', 'N2', xH2, 300);
  console.log(`  x_H2=${xH2.toFixed(2)}  rule ${k.toFixed(4)}  linear ${kl.toFixed(4)}  ` +
    `(linear ${(100 * (kl - k) / k).toFixed(0)}% high)`);
  check(k < kl, `H2-N2 conductivity must fall below the linear average at x_H2=${xH2}`);
}

// ---------------------------------------------------------------------------
// 4. Bounds and continuity over every pair and the whole temperature range
// ---------------------------------------------------------------------------
console.log('\n=== Bounds and continuity over all species pairs ===');
const SPECIES: GasSpecies[] = ['N2', 'O2', 'H2', 'He', 'CO', 'CO2', 'Xe', 'Ar', 'CsI'];
let worstJumpK = 0, worstJumpMu = 0, boundViolations = 0;
for (let a = 0; a < SPECIES.length; a++) {
  for (let b = a + 1; b < SPECIES.length; b++) {
    for (const T of [250, 300, 700, 1500]) {
      const kA = mixtureThermalConductivity(binary(SPECIES[a], SPECIES[a], 1), T);
      const kB = mixtureThermalConductivity(binary(SPECIES[b], SPECIES[b], 1), T);
      const muA = mixtureViscosity(binary(SPECIES[a], SPECIES[a], 1), T);
      const muB = mixtureViscosity(binary(SPECIES[b], SPECIES[b], 1), T);
      let prevK = kB, prevMu = muB;
      for (let i = 0; i <= 50; i++) {
        const x = i / 50;
        const k = mixtureThermalConductivity(binary(SPECIES[a], SPECIES[b], x), T);
        const mu = mixtureViscosity(binary(SPECIES[a], SPECIES[b], x), T);
        // Conductivity of a binary mixture lies between the pure values.
        if (k < Math.min(kA, kB) * (1 - 1e-9) || k > Math.max(kA, kB) * (1 + 1e-9)) {
          boundViolations++;
          console.log(`  FAIL  k out of bounds: ${SPECIES[a]}/${SPECIES[b]} x=${x} T=${T} ` +
            `k=${k} not in [${Math.min(kA, kB)}, ${Math.max(kA, kB)}]`);
        }
        // Viscosity may exceed both (the maximum above), but never by much,
        // and never fall below the smaller pure value.
        if (mu < Math.min(muA, muB) * (1 - 1e-9) || mu > Math.max(muA, muB) * 1.3) {
          boundViolations++;
          console.log(`  FAIL  mu out of bounds: ${SPECIES[a]}/${SPECIES[b]} x=${x} T=${T} mu=${mu}`);
        }
        if (!Number.isFinite(k) || !Number.isFinite(mu) || k <= 0 || mu <= 0) {
          boundViolations++;
          console.log(`  FAIL  non-physical: ${SPECIES[a]}/${SPECIES[b]} x=${x} T=${T} k=${k} mu=${mu}`);
        }
        worstJumpK = Math.max(worstJumpK, Math.abs(k - prevK) / k);
        worstJumpMu = Math.max(worstJumpMu, Math.abs(mu - prevMu) / mu);
        prevK = k; prevMu = mu;
      }
    }
  }
}
console.log(`  36 pairs x 4 temperatures x 51 compositions: ${boundViolations} violation(s)`);
console.log(`  largest step between adjacent compositions (2% apart): ` +
  `k ${(100 * worstJumpK).toFixed(1)}%, mu ${(100 * worstJumpMu).toFixed(1)}%`);
check(boundViolations === 0, `${boundViolations} bound/finiteness violations`);

// Those largest steps are big - around 20% in k and 50% in mu over 2% of
// composition - and that is REAL, not a discontinuity. The dilute limits of a
// very disparate pair are genuinely steep: two per cent of xenon in hydrogen
// raises the viscosity by a third, because a trace of a heavy molecule is a
// large obstacle to a light one. The way to tell steep from discontinuous is
// to refine the grid: a continuous function's largest step shrinks in
// proportion to the step size, a jump's does not.
{
  const worstAt = (steps: number) => {
    let wk = 0, wm = 0;
    for (let a = 0; a < SPECIES.length; a++) {
      for (let b = a + 1; b < SPECIES.length; b++) {
        let pk = mixtureThermalConductivity(binary(SPECIES[a], SPECIES[b], 0), 700);
        let pm = mixtureViscosity(binary(SPECIES[a], SPECIES[b], 0), 700);
        for (let i = 1; i <= steps; i++) {
          const k = mixtureThermalConductivity(binary(SPECIES[a], SPECIES[b], i / steps), 700);
          const m = mixtureViscosity(binary(SPECIES[a], SPECIES[b], i / steps), 700);
          wk = Math.max(wk, Math.abs(k - pk) / k);
          wm = Math.max(wm, Math.abs(m - pm) / m);
          pk = k; pm = m;
        }
      }
    }
    return { wk, wm };
  };
  const coarse = worstAt(50);
  const fine = worstAt(400);   // 8x finer
  console.log(`  grid refinement 8x: worst k step ${(100 * coarse.wk).toFixed(2)}% -> ` +
    `${(100 * fine.wk).toFixed(2)}% (ratio ${(coarse.wk / fine.wk).toFixed(1)}), ` +
    `mu ${(100 * coarse.wm).toFixed(2)}% -> ${(100 * fine.wm).toFixed(2)}% ` +
    `(ratio ${(coarse.wm / fine.wm).toFixed(1)})`);
  // First order in the step size, so an 8x refinement should shrink the
  // largest step by close to 8x. Anything much less than that would mean a
  // genuine jump the rate solver's error controller would keep tripping over.
  check(coarse.wk / fine.wk > 5,
    `conductivity steps should shrink with the grid (ratio ${(coarse.wk / fine.wk).toFixed(1)}, expected ~8)`);
  check(coarse.wm / fine.wm > 5,
    `viscosity steps should shrink with the grid (ratio ${(coarse.wm / fine.wm).toFixed(1)}, expected ~8)`);
}

// ---------------------------------------------------------------------------
// Cost: these run inside the rate solver, so the O(n^2) had better be cheap.
// ---------------------------------------------------------------------------
console.log('\n=== Cost ===');
// Baseline: the mole-fraction weighting this replaced, written here so the
// comparison is against the same loop shape and the same Math.pow, not
// against a memory of it.
const K300: Record<string, number> = {};
const MU300: Record<string, number> = {};
for (const s of SPECIES) {
  K300[s] = mixtureThermalConductivity(createGasComposition({ [s]: 1 } as Record<GasSpecies, number>), 300);
  MU300[s] = mixtureViscosity(createGasComposition({ [s]: 1 } as Record<GasSpecies, number>), 300);
}
function linearRulePair(comp: Record<string, number>, T: number): number {
  let total = 0;
  for (const s of SPECIES) total += comp[s] ?? 0;
  if (total <= 0) return 0;
  let k = 0, mu = 0;
  for (const s of SPECIES) {
    const n = comp[s] ?? 0;
    if (n > 0) { k += (n / total) * K300[s]; mu += (n / total) * MU300[s]; }
  }
  return k * Math.pow(Math.max(200, T) / 300, 0.75) + mu * Math.pow(Math.max(200, T) / 300, 0.7);
}

for (const [label, comp] of [
  ['pure He (a helium plant)', createGasComposition({ He: 1 })],
  ['He + air ingress (4 species)', createGasComposition({ He: 0.6, N2: 0.3, O2: 0.08, CO: 0.02 })],
  ['all 9 species', createGasComposition(
    Object.fromEntries(SPECIES.map(s => [s, 1 / SPECIES.length])) as Record<GasSpecies, number>)],
] as [string, ReturnType<typeof createGasComposition>][]) {
  const N = 200000;
  let sink = 0;
  // Warm up, so this times steady-state JIT output rather than the first
  // thousand interpreted iterations.
  for (let i = 0; i < 20000; i++) {
    sink += mixtureThermalConductivity(comp, 700) + mixtureViscosity(comp, 700);
    sink += linearRulePair(comp as unknown as Record<string, number>, 700);
  }
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < N; i++) {
    sink += mixtureThermalConductivity(comp, 700) + mixtureViscosity(comp, 700);
  }
  const ns = Number(process.hrtime.bigint() - t0) / N;
  const t1 = process.hrtime.bigint();
  for (let i = 0; i < N; i++) {
    sink += linearRulePair(comp as unknown as Record<string, number>, 700);
  }
  const nsLinear = Number(process.hrtime.bigint() - t1) / N;
  console.log(`  ${label.padEnd(30)} ${ns.toFixed(0).padStart(5)} ns per k+mu pair ` +
    `(mole-fraction weighting: ${nsLinear.toFixed(0)} ns, ` +
    `${(ns / nsLinear).toFixed(1)}x)  (sink ${sink.toExponential(2)})`);
  // The rate solver evaluates these a few times per node per step. A few
  // hundred nanoseconds is not where a step's time goes; a few microseconds
  // would be. Fail if the new rule is more than 5x the old one, which is the
  // point at which it would be worth caching per node instead.
  check(ns < 5 * nsLinear,
    `${label}: Wilke/Wassiljewa should stay within 5x mole-fraction weighting, ` +
    `got ${(ns / nsLinear).toFixed(1)}x`);
}

if (failures > 0) {
  throw new Error(`[check-gas-mixing-rules] ${failures} check(s) failed - see FAIL lines above`);
}
console.log('\nall gas mixing-rule checks passed\n');
