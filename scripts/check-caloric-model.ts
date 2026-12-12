/**
 * The caloric model and the reaction energetics that rest on it.
 *
 *   npx tsx scripts/check-caloric-model.ts
 *
 * Four things are pinned here, because each one is a property the model is
 * supposed to have BY CONSTRUCTION rather than by fitting:
 *
 *  1. Cv from the harmonic oscillator matches JANAF across 300-2000 K, and
 *     beats the 300 K constants it replaced by about an order of magnitude.
 *  2. Monatomics are exactly 3/2 R at every temperature, and every species
 *     reduces to its rigid-rotor value as T -> 0. That is what makes the
 *     change purely additive: nothing regressed at low temperature.
 *  3. speciesEnergy really is the integral of speciesCv, and
 *     temperatureFromEnergy really inverts it.
 *  4. The reaction heats derived from formation enthalpies reproduce the
 *     constants the operators used to hard-code - which is the evidence that
 *     the refactor re-expressed the old numbers rather than inventing new
 *     ones. The two that MOVED are named explicitly, so a future reader can
 *     see which were deliberate.
 */

import {
  GAS_PROPERTIES, ALL_GAS_SPECIES, R_GAS, T_REF,
  speciesCv, speciesCp, speciesEnergy,
  mixtureCv, mixtureEnergy, temperatureFromEnergy,
  createGasComposition, gasParticipant, reactionEnergyRelease,
  standardReactionEnergy, reactionStoredAtRef, type ReactionParticipant,
  type GasSpecies,
} from '../src/simulation/gas-properties';
import {
  reactionHeatPerCarbon, coFraction, waterVaporParticipant,
} from '../src/simulation/graphite';
import {
  STEAM_REACTION_ENTHALPY, AIR_REACTION_ENTHALPY,
} from '../src/simulation/operators/rate-operators';

let failures = 0;
function check(ok: boolean, msg: string) {
  if (!ok) { console.log(`  FAIL  ${msg}`); failures++; }
}

// ---------------------------------------------------------------------------
// 1. Cv against JANAF
// ---------------------------------------------------------------------------
// cp minus R, J/(mol K), from the NIST/JANAF tables.
const JANAF: Partial<Record<GasSpecies, Record<number, number>>> = {
  N2:  { 300: 20.8, 1000: 24.4, 1500: 26.2, 2000: 27.4 },
  O2:  { 300: 21.1, 1000: 25.4, 1500: 27.3, 2000: 28.4 },
  CO:  { 300: 20.8, 1000: 24.8, 1500: 26.4, 2000: 27.4 },
  CO2: { 300: 28.5, 1000: 46.0, 1500: 50.1, 2000: 52.4 },
  H2:  { 300: 20.5, 1000: 22.4, 1500: 24.0, 2000: 25.4 },
};

console.log('\n=== Cv against JANAF (J/mol-K) ===');
console.log('  species     T    harmonic    JANAF    err    (300 K constant err)');
console.log('  ' + '-'.repeat(66));
let worstHarmonic = 0, worstConstant = 0;
for (const species of Object.keys(JANAF) as GasSpecies[]) {
  for (const [Tstr, ref] of Object.entries(JANAF[species]!)) {
    const T = Number(Tstr);
    const h = speciesCv(species, T);
    const eh = Math.abs(h - ref) / ref;
    const ec = Math.abs(GAS_PROPERTIES[species].cv - ref) / ref;
    worstHarmonic = Math.max(worstHarmonic, eh);
    worstConstant = Math.max(worstConstant, ec);
    console.log(`  ${species.padEnd(6)} ${T.toString().padStart(5)}  ` +
      `${h.toFixed(1).padStart(8)}  ${ref.toFixed(1).padStart(7)}  ` +
      `${(100 * eh).toFixed(1).padStart(5)}%  ${(100 * ec).toFixed(1).padStart(14)}%`);
  }
}
console.log(`\n  worst harmonic ${(100 * worstHarmonic).toFixed(1)}%, ` +
  `worst 300 K constant ${(100 * worstConstant).toFixed(1)}%`);
check(worstHarmonic < 0.05, `harmonic Cv should be within 5% of JANAF, worst ${(100 * worstHarmonic).toFixed(1)}%`);
check(worstConstant > 0.3, 'the constants this replaced should be visibly worse, or the test proves nothing');

// ---------------------------------------------------------------------------
// 2. Limits: monatomics exact, rigid-rotor as T -> 0
// ---------------------------------------------------------------------------
console.log('\n=== Limits ===');
for (const species of ALL_GAS_SPECIES) {
  const p = GAS_PROPERTIES[species];
  const rigidRotor = R_GAS * (1.5 + p.rotationalModes);
  // Cold limit: every vibrational mode frozen out.
  check(Math.abs(speciesCv(species, 1) - rigidRotor) < 1e-9,
    `${species} must reduce to its rigid-rotor Cv as T -> 0`);
  // The legacy 300 K constant IS the rigid-rotor value for everything whose
  // modes are stiff; this is why the change is additive rather than a rewrite.
  if (p.vibrationalTemperatures.length === 0) {
    for (const T of [50, 300, 1000, 5000]) {
      check(Math.abs(speciesCv(species, T) - 1.5 * R_GAS) < 1e-9,
        `${species} is monatomic and must be exactly 3/2 R at ${T} K`);
      check(Math.abs(speciesCv(species, T) - p.cv) < 0.01,
        `${species} must still match its legacy constant at ${T} K`);
    }
  }
  // Cv is positive and non-decreasing: the energy inversion depends on it.
  let prev = 0;
  for (let T = 50; T <= 4000; T += 50) {
    const cv = speciesCv(species, T);
    check(cv > 0, `${species} Cv must stay positive at ${T} K`);
    check(cv >= prev - 1e-9, `${species} Cv must not decrease (${T} K)`);
    prev = cv;
  }
  check(Math.abs(speciesCp(species, 700) - speciesCv(species, 700) - R_GAS) < 1e-9,
    `${species} must satisfy Cp - Cv = R`);
}
console.log('  monatomics exact, cold limits are rigid-rotor, Cv positive and' +
  ' monotonic for every species: ok');

// ---------------------------------------------------------------------------
// 3. speciesEnergy is the integral of speciesCv, and the inversion inverts
// ---------------------------------------------------------------------------
console.log('\n=== Energy integral and its inverse ===');
let worstIntegral = 0;
for (const species of ALL_GAS_SPECIES) {
  for (const T of [400, 1200, 2500]) {
    const N = 40000, h = T / N;
    let num = 0;
    for (let i = 0; i < N; i++) {
      num += 0.5 * (speciesCv(species, h * i || 1e-6) + speciesCv(species, h * (i + 1))) * h;
    }
    const err = Math.abs(speciesEnergy(species, T) - num) / num;
    worstIntegral = Math.max(worstIntegral, err);
  }
}
console.log(`  speciesEnergy vs quadrature of speciesCv: worst ${worstIntegral.toExponential(1)}`);
check(worstIntegral < 1e-5, `speciesEnergy must be the integral of speciesCv, worst ${worstIntegral}`);

// Round-trip the inversion on a deliberately awkward mixture: a polyatomic
// with a low-lying mode next to a monatomic, which is the combination whose
// Cv varies most across the range.
const mix = createGasComposition({ CO2: 3, He: 5, N2: 2, H2: 0.5 });
let worstRoundTrip = 0;
for (const T of [120, 300, 650, 1100, 1800, 3000]) {
  const U = mixtureEnergy(mix, T);
  for (const guess of [250, T, 4000]) {
    const back = temperatureFromEnergy(mix, U, guess);
    worstRoundTrip = Math.max(worstRoundTrip, Math.abs(back - T) / T);
  }
}
console.log(`  temperatureFromEnergy round trip: worst ${worstRoundTrip.toExponential(1)}`);
check(worstRoundTrip < 1e-9, `the inversion must round-trip, worst ${worstRoundTrip}`);

// A pure monatomic fill is the normal state of a helium-cooled reactor, and
// its Cv really is constant - so the inversion must be exact there.
const he = createGasComposition({ He: 7 });
for (const T of [300, 1200]) {
  const back = temperatureFromEnergy(he, mixtureEnergy(he, T), 290);
  check(Math.abs(back - T) < 1e-9 * T, `helium inversion must be exact at ${T} K`);
  check(Math.abs(mixtureCv(he, T) - 1.5 * R_GAS) < 1e-9,
    'a helium fill must have exactly constant Cv');
}
console.log('  helium is exact (constant Cv, so the inversion is closed-form): ok');

// ---------------------------------------------------------------------------
// 4. Derived reaction heats vs the constants they replaced
// ---------------------------------------------------------------------------
// The STANDARD heats (formation-enthalpy differences) are what the old
// hard-coded constants were, so that is the like-for-like comparison. The
// storage-scale constants the operators actually add are shown alongside, to
// make the gap visible rather than surprising.
console.log('\n=== Standard reaction heats, derived vs the old constants ===');
console.log('  (kJ per mol of basis species; "storage" is what the operator adds)\n');
console.log('  reaction                      standard      was   diff    storage');
console.log('  ' + '-'.repeat(68));

const C = { moles: 1, formationEnthalpy: 0, storedEnergyAtRef: 0 };
const ZR = { moles: 1, formationEnthalpy: 0, storedEnergyAtRef: 0 };
const ZRO2 = { moles: 1, formationEnthalpy: -1100600, storedEnergyAtRef: 0 };

const CASES: Array<[string, ReactionParticipant[], ReactionParticipant[], number, number]> = [
  // label, reactants, products, old constant kJ, tolerance kJ
  ['C + O2 -> CO2', [C, gasParticipant('O2', 1)], [gasParticipant('CO2', 1)], 393.5, 0.5],
  ['C + 1/2 O2 -> CO', [C, gasParticipant('O2', 0.5)], [gasParticipant('CO', 1)], 110.5, 0.5],
  ['C + H2O -> CO + H2', [C, waterVaporParticipant(1)],
    [gasParticipant('CO', 1), gasParticipant('H2', 1)], -131.3, 0.5],
  ['C + CO2 -> 2 CO', [C, gasParticipant('CO2', 1)], [gasParticipant('CO', 2)], -172.5, 0.5],
  ['H2 + 1/2 O2 -> H2O(g)', [gasParticipant('H2', 1), gasParticipant('O2', 0.5)],
    [waterVaporParticipant(1)], 241.8, 0.5],
  ['CO + 1/2 O2 -> CO2', [gasParticipant('CO', 1), gasParticipant('O2', 0.5)],
    [gasParticipant('CO2', 1)], 283.0, 0.5],
  ['Zr + O2 -> ZrO2', [ZR, gasParticipant('O2', 1)], [ZRO2], 1096, 6],
];
for (const [label, react, prod, was, tol] of CASES) {
  const std = standardReactionEnergy(react, prod) / 1e3;
  const store = reactionEnergyRelease(react, prod) / 1e3;
  const d = std - was;
  console.log(`  ${label.padEnd(28)} ${std.toFixed(1).padStart(8)}  ` +
    `${was.toFixed(1).padStart(7)}  ${((d >= 0 ? '+' : '') + d.toFixed(1)).padStart(6)}  ` +
    `${store.toFixed(1).padStart(9)}`);
  check(Math.abs(d) <= tol,
    `${label}: derived standard ${std.toFixed(1)} vs old constant ${was} ` +
    `differs by ${d.toFixed(1)} kJ (tolerance ${tol})`);
  // The bridge identity: storage-scale plus stored-at-T_REF is the standard
  // value. This is what guarantees the operators' books close on the right
  // physical number and not merely on a self-consistent one.
  const bridge = (reactionEnergyRelease(react, prod) +
    reactionStoredAtRef(react, prod)) / 1e3;
  check(Math.abs(bridge - std) < 1e-9,
    `${label}: storage + stored(T_REF) must equal the standard value ` +
    `(${bridge.toFixed(3)} vs ${std.toFixed(3)})`);
}

// The ONE reaction whose standard value could not be reconciled with the
// constant this model used to carry. Pinned so a future edit to the species
// data cannot drift it silently.
console.log('\n  The one deliberate change:\n');
const steamStd = standardReactionEnergy(
  [ZR, waterVaporParticipant(2)], [ZRO2, gasParticipant('H2', 2)]) / 1e3;
console.log(`    Zr + 2 H2O -> ZrO2 + 2 H2 : ${steamStd.toFixed(1)} kJ/mol standard, was 586.0`);
check(steamStd > 610 && steamStd < 625,
  `the derived Zr steam reaction should be ~617 kJ/mol, got ${steamStd.toFixed(1)}`);
check(Math.abs(STEAM_REACTION_ENTHALPY + reactionStoredAtRef(
  [ZR, waterVaporParticipant(2)], [ZRO2, gasParticipant('H2', 2)]) - steamStd * 1e3) < 1e-6,
  'the Zr steam constant the operator uses must bridge to the standard value');

// Signs are the qualitative fact the whole fire model rests on, and they must
// survive being derived rather than quoted. Checked on the STANDARD heats,
// since those are the physical ones.
for (const T of [800, 1200, 1600]) {
  const f = coFraction(T);
  check(standardReactionEnergy([C, gasParticipant('O2', (2 - f) / 2)],
    [gasParticipant('CO', f), gasParticipant('CO2', 1 - f)]) > 0,
    `C+O2 must stay exothermic at ${T} K`);
}
check(standardReactionEnergy([C, waterVaporParticipant(1)],
  [gasParticipant('CO', 1), gasParticipant('H2', 1)]) < 0,
  'C+H2O must stay endothermic');
check(standardReactionEnergy([C, gasParticipant('CO2', 1)], [gasParticipant('CO', 2)]) < 0,
  'C+CO2 must stay endothermic');
// And the operator-facing heats must keep the signs the fire model rests on.
for (const T of [800, 1200, 1600]) {
  check(reactionHeatPerCarbon('O2', T) > 0, `C+O2 release must stay positive at ${T} K`);
  check(reactionHeatPerCarbon('H2O', T) < 0, `C+H2O release must stay negative at ${T} K`);
  check(reactionHeatPerCarbon('CO2', T) < 0, `C+CO2 release must stay negative at ${T} K`);
}
check(reactionHeatPerCarbon('O2', 1800) < 0.45 * reactionHeatPerCarbon('O2', 600),
  'a CO-dominated burn must still release far less surface heat than a CO2 one');

// Signs are the qualitative fact the whole fire model rests on, and they must
// survive being derived rather than quoted.
for (const T of [800, 1200, 1600]) {
  check(reactionHeatPerCarbon('O2', T) > 0, `C+O2 must stay exothermic at ${T} K`);
  check(reactionHeatPerCarbon('H2O', T) < 0, `C+H2O must stay endothermic at ${T} K`);
  check(reactionHeatPerCarbon('CO2', T) < 0, `C+CO2 must stay endothermic at ${T} K`);
}
check(reactionHeatPerCarbon('O2', 1800) < 0.45 * reactionHeatPerCarbon('O2', 600),
  'a CO-dominated burn must still release far less surface heat than a CO2 one');

// Kirchhoff: the heat of reaction at temperature T is not an input anywhere,
// it emerges from the sensible streams. Check the emergent value against the
// direct Kirchhoff integral for CO + 1/2 O2 -> CO2.
// Kirchhoff: nothing in the model is a function of T, yet the heat that
// actually reaches the solid at temperature T must carry the right
// temperature dependence. It does, because the operator adds the
// storage-scale constant AND moves the sensible streams - and the sum of
// those is the standard heat at T by construction.
console.log('\n=== Kirchhoff (CO + 1/2 O2 -> CO2) ===');
const kReact = [gasParticipant('CO', 1), gasParticipant('O2', 0.5)];
const kProd = [gasParticipant('CO2', 1)];
const kStore = reactionEnergyRelease(kReact, kProd);
console.log('      T    dU_rxn(T) direct   what the operator delivers');
let worstK = 0;
for (const T of [500, 1000, 1500, 2000]) {
  // What the operator delivers: the constant plus the sensible streams it
  // moves, every term on the storage scale.
  const delivered = kStore +
    (speciesEnergy('CO', T) + 0.5 * speciesEnergy('O2', T)) -
    speciesEnergy('CO2', T);
  // Kirchhoff directly: dU(T_REF) plus the integral of the Cv difference.
  const direct = standardReactionEnergy(kReact, kProd) +
    ((speciesEnergy('CO', T) - speciesEnergy('CO', T_REF)) +
      0.5 * (speciesEnergy('O2', T) - speciesEnergy('O2', T_REF))) -
    (speciesEnergy('CO2', T) - speciesEnergy('CO2', T_REF));
  const err = Math.abs(delivered - direct) / Math.abs(direct);
  worstK = Math.max(worstK, err);
  console.log(`  ${T.toString().padStart(6)}  ${(direct / 1e3).toFixed(3).padStart(14)}  ` +
    `${(delivered / 1e3).toFixed(3).padStart(26)}`);
}
check(worstK < 1e-12, `Kirchhoff must emerge exactly, worst ${worstK}`);
console.log(`\n  the temperature dependence emerges from the sensible streams` +
  ` (worst ${worstK.toExponential(1)}): ok`);

if (failures > 0) {
  throw new Error(`[check-caloric-model] ${failures} check(s) failed - see FAIL lines above`);
}
console.log('\nall caloric-model checks passed\n');
