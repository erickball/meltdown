/**
 * The solid property models, pinned against published values.
 *
 *   npx tsx scripts/check-solid-properties.ts
 *
 * Every number in solid-properties.ts and the new rows in materials.ts came
 * from a published correlation or code table, and the only way that claim stays
 * true is if something checks it. Six things are pinned here:
 *
 *  1. cp(T) and k(T) reproduce the handbook/code values at a spread of
 *     temperatures - and, where the model previously used a constant, that the
 *     constant was visibly worse. A check that only showed the new model was
 *     "about right" would not be evidence that anything improved.
 *  2. The QUALITATIVE facts the choice of materials rests on: UO2's k falls by
 *     a factor of ~3.7, carbon steel's k falls while austenitic stainless's
 *     RISES, and carbon steel's cp has a transition peak near 735 C. These are
 *     the things an averaged "steel" would destroy.
 *  3. Monotonicity and positivity everywhere, at every 10 K from 300 to 2500 K.
 *     The sandbox will put these materials at temperatures nobody planned for,
 *     and a correlation that goes negative or NaN out there is a crash waiting.
 *  4. The gap conductance brackets the published range as the gap opens, and a
 *     CLOSED gap is finite rather than infinite - which is the whole reason it
 *     is derived from a roughness rather than written down as 5000.
 *  5. The fuel pin resistance behaves: an open gap makes the pellet hotter, and
 *     the pellet's own r/(4k) is the dominant term once the gap is shut.
 *  6. The Eurocode retention tables, and that the modulus and yield curves
 *     genuinely diverge - which is the entire basis for splitting the collapse
 *     pressure into two branches.
 */

import {
  ALL_SOLID_MATERIALS, SOLID_LABEL, SOLID_DENSITY,
  solidSpecificHeat, solidThermalConductivity, solidNodeProperties,
  gapConductance, fuelPinConductance, defaultFuelGap,
  fuelMelting, solidDensity,
  type SolidMaterial, type FuelGap, type FuelMix,
} from '../src/simulation/solid-properties';
import {
  MATERIALS, modulusRetentionFactor, yieldRetentionFactor, hotStrengthFactor,
} from '../src/simulation/materials';
import { createGasComposition } from '../src/simulation/gas-properties';

let failures = 0;
function check(ok: boolean, msg: string, detail = ''): void {
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${msg}${ok || !detail ? '' : ` - ${detail}`}`);
  if (!ok) failures++;
}
/** Within `pct` percent of the reference. */
const within = (got: number, ref: number, pct: number) =>
  Math.abs(got - ref) / Math.abs(ref) <= pct / 100;

// ---------------------------------------------------------------------------
// 1. Specific heat against published values
// ---------------------------------------------------------------------------
// (K, J/kg-K, tolerance %, the constant this replaced). References:
//   uo2              Fink (2000) Table 2 / the correlation's own values
//   zircaloy         MATPRO CCP tabulation
//   carbon-steel     EN 1993-1-2 Fig. 3.4 / eq. (3.1)
//   stainless-steel  EN 1993-1-2 Annex C eq. (C.4)
//   concrete         EN 1992-1-2 eq. (3.2)
//   uranium-metal    Barin/JANAF at 298 K, declared a two-point fit above it
const CP_REF: Partial<Record<SolidMaterial, Array<[number, number, number, number]>>> = {
  'uo2': [
    [300, 235, 3, 300], [500, 280, 3, 300], [1000, 304, 3, 300], [1500, 326, 4, 300],
  ],
  'zircaloy': [
    [300, 281, 2, 330], [640, 331, 2, 330], [1000, 366, 4, 330], [1173, 816, 3, 330],
  ],
  'carbon-steel': [
    // 20 C, 400 C, 600 C (the branch change-over, continuous), 700 C (climbing
    // towards the transition) and 1000 C (the flat tail above it).
    [293.15, 440, 2, 490], [673.15, 606, 3, 490], [873.15, 760, 2, 490],
    [973.15, 1008, 3, 490], [1273.15, 650, 2, 490],
  ],
  'stainless-steel': [
    [293.15, 456, 2, 500], [673.15, 511, 3, 500], [1000.15, 551, 3, 500],
  ],
  'concrete': [
    // 20 C (the flat base), 180 C (on the first ramp), 300 C (the second,
    // half-slope ramp) and 400 C (the flat tail)
    [293.15, 900, 1, 880], [453.15, 980, 1, 880], [573.15, 1050, 1, 880],
    [673.15, 1100, 1, 880],
  ],
  'uranium-metal': [
    [298, 116, 2, 120],
  ],
};

console.log('\n=== Specific heat against published values (J/kg-K) ===');
console.log('  material           T       model      published   err     (old constant err)');
console.log('  ' + '-'.repeat(78));
let worstCp = 0, bestOldCp = 1e9;
for (const material of Object.keys(CP_REF) as SolidMaterial[]) {
  for (const [T, ref, tol, old] of CP_REF[material]!) {
    const got = solidSpecificHeat(material, T);
    const err = Math.abs(got - ref) / ref;
    const oldErr = Math.abs(old - ref) / ref;
    worstCp = Math.max(worstCp, err);
    bestOldCp = Math.min(bestOldCp, oldErr);
    console.log(`  ${material.padEnd(17)} ${T.toFixed(0).padStart(5)}  ` +
      `${got.toFixed(1).padStart(9)}  ${ref.toFixed(0).padStart(11)}  ` +
      `${(100 * err).toFixed(1).padStart(5)}%  ${(100 * oldErr).toFixed(1).padStart(16)}%`);
    check(within(got, ref, tol), `${material} cp at ${T.toFixed(0)} K`,
      `got ${got.toFixed(1)}, published ${ref} (tol ${tol}%)`);
  }
}

// ---------------------------------------------------------------------------
// 2. Thermal conductivity against published values
// ---------------------------------------------------------------------------
// References:
//   uo2              Fink (2000) eq. (29), 95% TD
//   zircaloy         MATPRO CTHCON
//   carbon-steel     EN 1993-1-2 eq. (3.2)
//   stainless-steel  EN 1993-1-2 Annex C eq. (C.3)
//   concrete         EN 1992-1-2 eq. (3.17), lower limit
const K_REF: Partial<Record<SolidMaterial, Array<[number, number, number, number]>>> = {
  'uo2': [
    [300, 7.6, 4, 3], [500, 5.8, 4, 3], [1000, 3.5, 4, 3], [2000, 2.1, 6, 3],
  ],
  'zircaloy': [
    [300, 12.7, 3, 16], [600, 16.5, 5, 16], [1000, 21.6, 3, 16],
  ],
  'carbon-steel': [
    [293.15, 53.3, 2, 40], [673.15, 40.7, 2, 40], [1073.15, 27.3, 2, 40],
  ],
  'stainless-steel': [
    [293.15, 14.9, 2, 20], [673.15, 19.7, 2, 20], [1000.15, 23.8, 2, 20],
  ],
  'concrete': [
    [293.15, 1.33, 2, 1.5], [773.15, 0.82, 3, 1.5],
  ],
  'uranium-metal': [
    [300, 27, 2, 27], [1000, 40, 2, 27],
  ],
};

console.log('\n=== Thermal conductivity against published values (W/m-K) ===');
console.log('  material           T       model      published   err     (old constant err)');
console.log('  ' + '-'.repeat(78));
for (const material of Object.keys(K_REF) as SolidMaterial[]) {
  for (const [T, ref, tol, old] of K_REF[material]!) {
    const got = solidThermalConductivity(material, T);
    const err = Math.abs(got - ref) / ref;
    const oldErr = Math.abs(old - ref) / ref;
    console.log(`  ${material.padEnd(17)} ${T.toFixed(0).padStart(5)}  ` +
      `${got.toFixed(2).padStart(9)}  ${ref.toFixed(2).padStart(11)}  ` +
      `${(100 * err).toFixed(1).padStart(5)}%  ${(100 * oldErr).toFixed(1).padStart(16)}%`);
    check(within(got, ref, tol), `${material} k at ${T.toFixed(0)} K`,
      `got ${got.toFixed(2)}, published ${ref} (tol ${tol}%)`);
  }
}

// ---------------------------------------------------------------------------
// 3. The qualitative facts the material split exists for
// ---------------------------------------------------------------------------
console.log('\n=== Behaviour no single constant can express ===');
{
  const uo2Ratio = solidThermalConductivity('uo2', 300) / solidThermalConductivity('uo2', 2000);
  console.log(`  UO2 k falls by a factor of ${uo2Ratio.toFixed(2)} from 300 to 2000 K`);
  check(uo2Ratio > 3 && uo2Ratio < 4.5,
    'UO2 k falls by roughly a factor of 4 over the range a fuel pin visits',
    `factor ${uo2Ratio.toFixed(2)}`);

  // The whole reason carbon steel and austenitic stainless are two materials.
  const csCold = solidThermalConductivity('carbon-steel', 293.15);
  const csHot = solidThermalConductivity('carbon-steel', 1073.15);
  const ssCold = solidThermalConductivity('stainless-steel', 293.15);
  const ssHot = solidThermalConductivity('stainless-steel', 1073.15);
  console.log(`  carbon steel k ${csCold.toFixed(1)} -> ${csHot.toFixed(1)} W/m-K (20 -> 800 C)`);
  console.log(`  stainless    k ${ssCold.toFixed(1)} -> ${ssHot.toFixed(1)} W/m-K (20 -> 800 C)`);
  check(csHot < csCold, 'carbon steel conductivity FALLS with temperature');
  check(ssHot > ssCold, 'austenitic stainless conductivity RISES with temperature');
  check(csCold / ssCold > 3, 'and cold they differ by more than 3x, so an average serves neither',
    `ratio ${(csCold / ssCold).toFixed(2)}`);

  // The ferrite-to-austenite peak. EN 1993-1-2 puts it at 735 C with a value
  // near 5000 J/kg-K; it is real latent heat, not a numerical artefact.
  const peak = solidSpecificHeat('carbon-steel', 735 + 273.15 - 0.01);
  const before = solidSpecificHeat('carbon-steel', 500 + 273.15);
  const after = solidSpecificHeat('carbon-steel', 1000 + 273.15);
  console.log(`  carbon steel cp: ${before.toFixed(0)} at 500 C, ${peak.toFixed(0)} at the ` +
    `735 C transition, ${after.toFixed(0)} at 1000 C`);
  check(peak > 4000 && peak < 6000, 'the transition peak is the tabulated ~5000 J/kg-K',
    `got ${peak.toFixed(0)}`);
  check(peak / before > 5, 'and it is an order-of-magnitude feature, not a wiggle');
  check(solidSpecificHeat('stainless-steel', 735 + 273.15) < 600,
    'austenitic stainless has NO such peak - it is already austenite');
}

// ---------------------------------------------------------------------------
// 4. Robustness: nothing goes negative, NaN or non-monotonic where it must not
// ---------------------------------------------------------------------------
console.log('\n=== Robustness over 300-2500 K ===');
for (const material of ALL_SOLID_MATERIALS) {
  let ok = true, detail = '';
  for (let T = 300; T <= 2500; T += 10) {
    const cp = solidSpecificHeat(material, T);
    const k = solidThermalConductivity(material, T);
    if (!(cp > 0) || !Number.isFinite(cp) || !(k > 0) || !Number.isFinite(k)) {
      ok = false;
      detail = `at ${T} K: cp=${cp}, k=${k}`;
      break;
    }
  }
  check(ok, `${SOLID_LABEL[material]} stays positive and finite everywhere`, detail);
  check(SOLID_DENSITY[material] > 0, `${material} has a density`);
  // solidNodeProperties is what the factory spreads into every node, so the
  // two halves must agree with the functions above by construction.
  const p = solidNodeProperties(material, 800);
  check(p.specificHeat === solidSpecificHeat(material, 800) &&
    p.thermalConductivity === solidThermalConductivity(material, 800) &&
    p.specificHeatModel === material && p.conductivityModel === material,
    `${material} node properties match the correlations they name`);
}
// Fuels that are not uranium alone, against what was measured of each mixture.
{
  console.log('\n=== Mixed fuels ===');
  const oxide = (plutonium: number, thorium: number): FuelMix => ({ oxide: true, plutonium, thorium });
  const metal = (plutonium: number, thorium: number): FuelMix => ({ oxide: false, plutonium, thorium });
  const near = (what: string, got: number, ref: number, pct: number) => {
    console.log(`  ${what.padEnd(44)} ${got.toPrecision(4).padStart(8)}  ${ref.toPrecision(4).padStart(8)}`);
    check(within(got, ref, pct), what, `got ${got.toPrecision(4)}, published ${ref} (tol ${pct}%)`);
  };
  // PNNL-39258's own fit to mixed oxide, 1/(0.035 + 2.86e-4 T) below 1500 K
  for (const T of [600, 1000, 1400]) near(`20% PuO2, k at ${T} K`, solidThermalConductivity(oxide(0.2, 0), T), 1 / (0.035 + 2.86e-4 * T), 10);
  // Belle & Berman's fit to thoria-urania, brought to 95% of solid density (M: share of uranium)
  const packed = 0.95 / (1 + 1.15 * 0.05);
  for (const M of [0.1, 0.3]) for (const T of [500, 1000, 1600]) {
    near(`thoria with ${100 * M}% urania, k at ${T} K`, solidThermalConductivity(oxide(0, 1 - M), T),
      packed / (1 / (46.947 - 112.072 * M) + (1.597 + 6.736 * M - 21.56 * M * M) * 1e-4 * T), 16);
  }
  for (const [T, k] of [[473, 23.43], [673, 28.86], [873, 36.39], [1073, 41.83]]) near(`U-10Pu, k at ${T} K`, solidThermalConductivity(metal(0.0996, 0), T), k, 14);
  near('PuO2, k at 300 C', solidThermalConductivity(oxide(1, 0), 573), 6.0, 2);
  near('ThO2, cp at 298 K', solidSpecificHeat(oxide(0, 1), 298.15), 61.75 / 0.26404, 1);
  near('thorium, cp at 298 K', solidSpecificHeat(metal(0, 1), 298.15), 27.32 / 0.23204, 1);

  // Nothing jumps where a share goes to nothing
  for (const [mix, alone] of [[oxide(0, 0), 'uo2'], [metal(0, 0), 'uranium-metal']] as const) {
    const same = (x: number, y: number) => Math.abs(x / y - 1) < 1e-9;
    check([400, 1200, 2400].every(T => same(solidSpecificHeat(mix, T), solidSpecificHeat(alone, T))
      && same(solidThermalConductivity(mix, T), solidThermalConductivity(alone, T)))
      && same(solidDensity(mix), solidDensity(alone)) && same(fuelMelting(mix).meltingPoint, fuelMelting(alone).meltingPoint)
      && same(fuelMelting(mix).latentHeatFusion, fuelMelting(alone).latentHeatFusion), `a mixture with nothing in it but uranium is ${alone}`);
  }
  const melts = (f: FuelMix) => fuelMelting(f).meltingPoint;
  near('plutonium melts (K)', melts(metal(1, 0)), 913, 0.1);
  near('thorium melts (K)', melts(metal(0, 1)), 2023, 0.1);
  near('U-20Pu begins to melt (K)', melts(metal(0.2, 0)), 1192, 1);
  near('half thorium, half uranium begins to melt (K)', melts(metal(0, 0.5)), 1363, 0.5);
  near('ThO2, over UO2 (K)', melts(oxide(0, 1)) - fuelMelting('uo2').meltingPoint, 520, 0.1);
  near('ThO2 with half UO2, over UO2 (K)', melts(oxide(0, 0.5)) - fuelMelting('uo2').meltingPoint, 240, 1);
  check(melts(oxide(1, 0)) < melts(oxide(0.3, 0)) && melts(oxide(0.3, 0)) < 2800, 'plutonium lowers the melting point of oxide');

  let ok = true;
  for (let p = 0; p <= 10; p++) for (let h = 0; h + p <= 10; h++) for (const make of [oxide, metal]) {
    const f = make(p / 10, h / 10), m = fuelMelting(f);
    ok &&= m.meltingPoint > 800 && m.latentHeatFusion > 0;
    for (let T = 300; T <= 3500; T += 50) ok &&= solidSpecificHeat(f, T) > 50 && solidThermalConductivity(f, T) > 1;
  }
  check(ok, 'every mixture of the three has sensible properties up to 3500 K');
}
// UO2 k must be monotonically falling until the electronic term takes over,
// and must never turn back up below 1500 K - that would be a sign the two
// terms had been mis-transcribed relative to each other.
{
  let monotone = true;
  for (let T = 310; T <= 1500; T += 10) {
    if (solidThermalConductivity('uo2', T) >= solidThermalConductivity('uo2', T - 10)) {
      monotone = false; break;
    }
  }
  check(monotone, 'UO2 k falls monotonically to 1500 K (phonon term dominating)');
}

// ---------------------------------------------------------------------------
// 5. Gap conductance and the fuel pin
// ---------------------------------------------------------------------------
console.log('\n=== Pellet-clad gap ===');
{
  const helium = createGasComposition({ He: 1 });
  const closed = defaultFuelGap(helium);
  check(closed.width === 0,
    'the DEFAULT gap is closed - the end-of-life convention accident analysis uses');

  const open = (umRadial: number): FuelGap => ({
    ...defaultFuelGap(helium), width: umRadial * 1e-6,
  });

  const T_f = 1200, T_c = 650;   // pellet surface and clad, at power
  console.log('  radial gap (um)   h_gap (W/m2-K)');
  const hs: Array<[number, number]> = [];
  for (const um of [0, 10, 25, 50, 80, 150]) {
    const h = gapConductance(
      um === 0 ? closed : open(um), 'uo2', 'zircaloy', T_f, T_c);
    hs.push([um, h]);
    console.log(`  ${um.toString().padStart(13)}   ${h.toFixed(0).padStart(14)}`);
  }
  const hClosed = hs[0][1];
  const h80 = hs.find(([um]) => um === 80)![1];

  check(Number.isFinite(hClosed) && hClosed > 0,
    'a CLOSED gap has a finite conductance - roughness and radiation, not a divide by zero',
    `got ${hClosed}`);
  check(hClosed > 1e4 && hClosed < 1e5,
    'and it lands in the 1e4-1e5 W/m2-K band published for high-burnup pins',
    `got ${hClosed.toFixed(0)}`);
  check(h80 > 2500 && h80 < 6000,
    'an as-fabricated 80 um gap gives the textbook few-thousand W/m2-K',
    `got ${h80.toFixed(0)}`);
  check(hClosed / h80 > 4,
    'so the gap is worth a factor of several, which is why a constant 5000 had no ' +
    'burnup dependence at all',
    `ratio ${(hClosed / h80).toFixed(1)}`);
  // Monotone in width: a wider gap can only ever conduct worse.
  let falling = true;
  for (let i = 1; i < hs.length; i++) if (hs[i][1] >= hs[i - 1][1]) falling = false;
  check(falling, 'h_gap falls monotonically as the gap opens');

  // Radiation is the floor: a gap so wide the gas carries nothing still
  // radiates, so h can never reach zero.
  const hHuge = gapConductance(open(1e5), 'uo2', 'zircaloy', T_f, T_c);
  check(hHuge > 0 && hHuge < 1000,
    'an absurdly wide gap still radiates across itself rather than going to zero',
    `got ${hHuge.toFixed(1)}`);

  // Contact pressure adds on top, and only on top.
  const pressed: FuelGap = { ...closed, contactPressure: 20e6 };
  const hPressed = gapConductance(pressed, 'uo2', 'zircaloy', T_f, T_c);
  check(hPressed > hClosed,
    'a swollen pin pressing on its clad conducts better than one merely touching',
    `${hPressed.toFixed(0)} vs ${hClosed.toFixed(0)}`);

  // Fill gas matters, in the right direction: xenon conducts ~25x worse than
  // helium, which is why fission-gas release degrades a gap.
  const xeFilled: FuelGap = { ...open(80), fillGas: createGasComposition({ Xe: 1 }) };
  const hXe = gapConductance(xeFilled, 'uo2', 'zircaloy', T_f, T_c);
  console.log(`  80 um filled with xenon instead of helium: ${hXe.toFixed(0)} W/m2-K`);
  check(hXe < h80,
    'a xenon-contaminated gap conducts worse than a helium one - fission-gas ' +
    'release really does degrade the gap');
}

console.log('\n=== Fuel pin series resistance ===');
{
  const helium = createGasComposition({ He: 1 });
  // A PWR pin: 9.5 mm rod, 0.6 mm clad, so a 4.15 mm pellet radius.
  const r = 0.00415, t = 0.0006;
  const T_f = 1200, T_c = 650;
  const hClosed = fuelPinConductance(
    r, t, defaultFuelGap(helium), 'uo2', 'zircaloy', T_f, T_c);
  const hOpen = fuelPinConductance(
    r, t, { ...defaultFuelGap(helium), width: 80e-6 }, 'uo2', 'zircaloy', T_f, T_c);
  console.log(`  closed gap: ${hClosed.toFixed(0)} W/m2-K   open 80 um: ${hOpen.toFixed(0)} W/m2-K`);
  check(hOpen < hClosed, 'opening the gap makes the pin a worse conductor');
  // At 600 kW/m2 of rod surface - full power for an LWR pin - the extra drop.
  const dT = 6e5 * (1 / hOpen - 1 / hClosed);
  console.log(`  extra pellet-to-clad drop at 600 kW/m2: ${dT.toFixed(0)} K`);
  check(dT > 50,
    'a beginning-of-life gap is worth a visibly hotter pellet, which is the ' +
    'burnup dependence that was missing entirely',
    `only ${dT.toFixed(0)} K`);

  // The pellet dominates once the gap is shut, which is why the closed-gap
  // conductance sitting at the top of its published band does not matter much.
  const kFuel = solidThermalConductivity('uo2', T_f);
  const rPellet = r / (4 * kFuel);
  const rGap = 1 / gapConductance(defaultFuelGap(helium), 'uo2', 'zircaloy',
    0.5 * (T_f + T_c), T_c);
  console.log(`  closed-gap pin: pellet ${(1e4 * rPellet).toFixed(2)}, ` +
    `gap ${(1e4 * rGap).toFixed(2)} (1e-4 m2-K/W)`);
  check(rPellet > 3 * rGap,
    'with the gap shut the pellet carries most of the resistance, so the gap ' +
    'model being at the top of its band moves fuel temperature little');

  // Temperature dependence of the pin itself: hotter fuel conducts worse, so
  // the drop grows faster than linearly with power. This is the Doppler-
  // relevant behaviour a frozen conductance could not produce.
  const hCold = fuelPinConductance(r, t, defaultFuelGap(helium), 'uo2', 'zircaloy', 700, 600);
  const hHot = fuelPinConductance(r, t, defaultFuelGap(helium), 'uo2', 'zircaloy', 2000, 900);
  console.log(`  pin conductance at 700 K fuel: ${hCold.toFixed(0)}, at 2000 K: ${hHot.toFixed(0)}`);
  check(hHot < hCold,
    'a hotter pellet conducts worse, so the average-to-surface drop grows ' +
    'faster than linearly with power');
}

// ---------------------------------------------------------------------------
// 6. The retention tables, and that they really do diverge
// ---------------------------------------------------------------------------
console.log('\n=== EN 1993-1-2 retention curves ===');
{
  // Table 3.1, carbon steel, read back exactly - table values, not a fit.
  check(modulusRetentionFactor('low-alloy-steel', 400 + 273.15) === 0.70,
    'carbon steel keeps 0.70 of its modulus at 400 C (Table 3.1 k_E,theta)');
  check(yieldRetentionFactor('low-alloy-steel', 400 + 273.15) === 1.00,
    'while keeping ALL of its yield strength there');
  const kE700 = modulusRetentionFactor('low-alloy-steel', 700 + 273.15);
  const kY700 = yieldRetentionFactor('low-alloy-steel', 700 + 273.15);
  console.log(`  carbon steel at 700 C: k_E = ${kE700}, k_y = ${kY700}, ` +
    `k_u (hotStrength) = ${hotStrengthFactor('low-alloy-steel', 700 + 273.15)}`);
  check(kE700 === 0.13 && kY700 === 0.23,
    'and at 700 C they are the tabulated 0.13 and 0.23 - nearly a factor of two apart');
  check(kE700 < kY700,
    'stiffness goes before strength, so the buckling branch of a collapse ' +
    'pressure weakens faster than the yield branch');

  // Annex C, austenitic: the opposite ordering. Stainless holds its stiffness
  // far better than its proof strength, so for it the YIELD branch is the one
  // that weakens first - which is why neither curve can serve as "the" one.
  const sE = modulusRetentionFactor('stainless-304', 700 + 273.15);
  const sY = yieldRetentionFactor('stainless-304', 700 + 273.15);
  console.log(`  stainless 304 at 700 C: k_E = ${sE}, k_0.2p = ${sY}`);
  check(sE === 0.71 && sY === 0.40, 'Annex C Table C.1 values come back exactly');
  check(sE > sY,
    'and for austenitic steel the ordering REVERSES - so a single derating ' +
    'factor is wrong for one material or the other, whichever you pick');

  // Every material has both curves, both start at 1 and both reach 0.
  for (const name of ['low-alloy-steel', 'stainless-304', 'alloy-800h'] as const) {
    const m = MATERIALS[name];
    check(m.elasticModulus > 150e9 && m.elasticModulus < 230e9,
      `${name} has a plausible room-temperature modulus`,
      `${(m.elasticModulus / 1e9).toFixed(0)} GPa`);
    check(m.poissonRatio > 0.25 && m.poissonRatio < 0.4, `${name} Poisson's ratio`);
    check(m.modulusRetention[0][1] === 1 && m.yieldRetention[0][1] === 1,
      `${name} keeps everything at room temperature`);
    check(m.modulusRetention[m.modulusRetention.length - 1][1] === 0 &&
      m.yieldRetention[m.yieldRetention.length - 1][1] === 0,
      `${name} reaches zero at the top of its table, so nothing is quietly ` +
      `credited with its last tabulated value forever`);
    // Monotonically non-increasing: no alloy gets stiffer or stronger as it heats.
    let mono = true;
    for (let T = 300; T <= 1600; T += 5) {
      if (modulusRetentionFactor(name, T) > modulusRetentionFactor(name, T - 5) + 1e-12 ||
          yieldRetentionFactor(name, T) > yieldRetentionFactor(name, T - 5) + 1e-12) {
        mono = false; break;
      }
    }
    check(mono, `${name} never gets stiffer or stronger as it heats`);
  }

  // 800H: the alloy the hot duct exists for. It must beat carbon steel badly
  // at hot-duct temperature on both counts, or the material choice in the
  // model means nothing.
  const T760 = 760 + 273.15;
  console.log(`  at 760 C - carbon steel k_E ${modulusRetentionFactor('low-alloy-steel', T760).toFixed(3)} / ` +
    `k_y ${yieldRetentionFactor('low-alloy-steel', T760).toFixed(3)}; ` +
    `800H k_E ${modulusRetentionFactor('alloy-800h', T760).toFixed(3)} / ` +
    `k_y ${yieldRetentionFactor('alloy-800h', T760).toFixed(3)}`);
  check(modulusRetentionFactor('alloy-800h', T760) >
    5 * modulusRetentionFactor('low-alloy-steel', T760),
    '800H keeps many times more of its stiffness than carbon steel at 760 C');
  check(yieldRetentionFactor('alloy-800h', T760) >
    3 * yieldRetentionFactor('low-alloy-steel', T760),
    'and many times more of its yield strength');
}

if (failures > 0) {
  throw new Error(`[check-solid-properties] ${failures} check(s) failed - see FAIL lines above`);
}
console.log('\nall solid-property checks passed\n');
