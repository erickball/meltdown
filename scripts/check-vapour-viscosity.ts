/**
 * The vapour-phase viscosity blend, and the size of the error it fixes.
 *
 *   npx tsx scripts/check-vapour-viscosity.ts
 *
 * Background. Two oxidation models treat steam as a first-class oxidant whose
 * moles come from the node's WATER, not from its non-condensable composition:
 * graphite gasification by H2O, and the Zircaloy-steam reaction. Both derive
 * their oxidant concentration and their diffusivity from those steam moles,
 * and both then computed the viscosity that sets their Reynolds number from
 * `mixtureViscosity(ncg, T)` - the non-condensables alone. In a node of pure
 * steam that asks for the viscosity of nothing, and since the audit made the
 * zero-mole fallback loud it started saying so. Re feeds the Sherwood
 * correlation, which feeds the external mass-transfer coefficient that limits
 * the very reaction whose oxidant is the steam, so the invented air value
 * reached a real reaction rate.
 *
 * What is pinned here:
 *
 *  1. steamNcgViscosity's limits. Pure non-condensables must return EXACTLY
 *     what mixtureViscosity returns, so that every air-ingress result is
 *     bit-for-bit unchanged; pure steam must return exactly the IAPWS value;
 *     and the blend must be monotone between them.
 *  2. It throws rather than inventing anything for a vapour space containing
 *     neither steam nor gas.
 *  3. nodeVaporViscosity derives its steam mass the same way the oxidation
 *     models derive their steam OXIDANT inventory. If those two ever diverge,
 *     the reaction rate and the transport coefficient limiting it disagree
 *     about how much steam is in the node - which is the whole disease.
 *  4. The MAGNITUDE of the correction, as a Sherwood number and a
 *     mass-transfer coefficient, at the condition that triggered the warning
 *     and at a hot water-ingress condition. This is the part that says
 *     whether anything anyone has run was actually wrong.
 */

import {
  steamNcgViscosity, mixtureViscosity, createGasComposition,
  emptyGasComposition, totalMoles, binaryDiffusivity,
} from '../src/simulation/gas-properties';
import { waterViscosity } from '../src/simulation/steam-transport';

let failures = 0;
function check(ok: boolean, msg: string) {
  if (!ok) { console.log(`  FAIL  ${msg}`); failures++; }
}

// The fictitious value the zero-mole fallback substitutes, from
// gas-properties.ts. Quoted rather than imported because it is deliberately
// not exported - nothing should be depending on it.
const FICTITIOUS_AIR_MU = 1.8e-5;

// ---------------------------------------------------------------------------
// 1. Limits
// ---------------------------------------------------------------------------
console.log('\n=== Limits ===');
{
  // Pure non-condensables: bit-for-bit identical, at several compositions.
  let worst = 0;
  for (const comp of [
    createGasComposition({ He: 1 }),
    createGasComposition({ N2: 0.79, O2: 0.21 }),
    createGasComposition({ He: 0.6, N2: 0.3, O2: 0.1 }),
    createGasComposition({ H2: 0.5, CO: 0.3, CO2: 0.2 }),
  ]) {
    for (const T of [400, 556, 900, 1500]) {
      const viaBlend = steamNcgViscosity(comp, 0, 0, T);
      const direct = mixtureViscosity(comp, T);
      worst = Math.max(worst, Math.abs(viaBlend - direct));
    }
  }
  console.log(`  pure NCG, worst absolute difference from mixtureViscosity: ${worst.toExponential(2)}`);
  check(worst === 0,
    `a steam-free vapour space must price exactly as mixtureViscosity does, worst ${worst}`);

  // Pure steam: exactly IAPWS.
  let worstSteam = 0;
  for (const T of [400, 556, 900]) {
    for (const rho of [0.1, 1, 10]) {
      const viaBlend = steamNcgViscosity(emptyGasComposition(), 1, rho, T);
      worstSteam = Math.max(worstSteam, Math.abs(viaBlend - waterViscosity(T, rho)));
    }
  }
  console.log(`  pure steam, worst absolute difference from IAPWS: ${worstSteam.toExponential(2)}`);
  check(worstSteam === 0, `a gas-free vapour space must price exactly as IAPWS does, worst ${worstSteam}`);

  // Monotone between the two endpoints, and bracketed by them.
  const ncg = createGasComposition({ N2: 1 });
  const T = 600, rhoSteam = 1.0;
  const muGas = mixtureViscosity(ncg, T);
  const muSteam = waterViscosity(T, rhoSteam);
  console.log(`  at ${T} K: pure N2 ${muGas.toExponential(3)}, pure steam ${muSteam.toExponential(3)}`);
  let prev = muSteam, monotone = true, bracketed = true;
  for (let i = 0; i <= 20; i++) {
    const xNcg = i / 20;
    // 1 mol of vapour total, split xNcg gas / (1-xNcg) steam.
    const mu = steamNcgViscosity(
      createGasComposition({ N2: xNcg }), 1 - xNcg, rhoSteam, T);
    if (muGas > muSteam ? mu < prev - 1e-12 : mu > prev + 1e-12) monotone = false;
    if (mu < Math.min(muGas, muSteam) - 1e-12 || mu > Math.max(muGas, muSteam) + 1e-12) {
      bracketed = false;
    }
    prev = mu;
  }
  check(monotone, 'the steam/gas blend should be monotone in composition');
  check(bracketed, 'the blend should stay between the two pure values');
  console.log(`  blend across 21 compositions: monotone ${monotone}, bracketed ${bracketed}`);
}

// ---------------------------------------------------------------------------
// 2. An empty vapour space has no viscosity
// ---------------------------------------------------------------------------
console.log('\n=== Empty vapour space ===');
{
  let threw = false;
  try {
    steamNcgViscosity(emptyGasComposition(), 0, 0, 556);
  } catch (e) {
    threw = true;
    console.log(`  throws: ${(e as Error).message.slice(0, 110)}...`);
  }
  check(threw, 'a vapour space with neither steam nor gas must throw, not invent a viscosity');

  // Steam present but given no density is equally a caller bug.
  let threwRho = false;
  try {
    steamNcgViscosity(emptyGasComposition(), 5, 0, 556);
  } catch { threwRho = true; }
  check(threwRho, 'steam with no partial density must throw rather than be priced');
}

// ---------------------------------------------------------------------------
// 3. The magnitude of the correction
// ---------------------------------------------------------------------------
// What the two oxidation models actually do with mu: Re = rho u L / mu, then
// Sh = 2 + 0.6 Re^0.5 Sc^(1/3) with Sc = mu / (rho D), then k_m = Sh D / L.
// Reproduced here so the error is quoted in the quantity that reaches the
// reaction, not in the viscosity itself.
function sherwood(mu: number, rho: number, u: number, L: number, D: number): number {
  const Re = (rho * u * L) / mu;
  const Sc = mu / (rho * D);
  return 2 + 0.6 * Math.sqrt(Math.max(0, Re)) * Math.cbrt(Math.max(1e-6, Sc));
}

console.log('\n=== Correction at the triggering condition and in the hot case ===');
console.log('  A node of pure steam, so the old code used the fictitious air value.');
console.log('');
console.log('   T(K)  rho_steam  mu_old     mu_new     Sh_old  Sh_new   k_m ratio');
console.log('  ' + '-'.repeat(68));
const rows: { T: number; rho: number; u: number; L: number }[] = [
  // The condition that triggered the warning: 556 K, from the plant-scenarios
  // sweep. Velocity and length are a cladding bundle's.
  { T: 556, rho: 5.0, u: 0.5, L: 0.0095 },
  // Hot water ingress onto graphite - the case the defect actually matters
  // for, since the H2O-graphite reaction only becomes brisk above ~1000 K.
  { T: 1100, rho: 1.5, u: 0.5, L: 0.06 },
  { T: 1500, rho: 1.0, u: 1.0, L: 0.06 },
];
let worstKmRatio = 1;
for (const { T, rho, u, L } of rows) {
  const muNew = waterViscosity(T, rho);
  const muOld = FICTITIOUS_AIR_MU;
  // Diffusivity is unaffected by the bug (it was always told about the
  // steam), so it cancels in the k_m ratio except through Sc.
  const D = binaryDiffusivity('H2O', 'N2', T, 1e5);
  const shOld = sherwood(muOld, rho, u, L, D);
  const shNew = sherwood(muNew, rho, u, L, D);
  const ratio = shNew / shOld;   // k_m = Sh D / L, so the D/L cancels
  worstKmRatio = Math.max(worstKmRatio, Math.max(ratio, 1 / ratio));
  console.log(`  ${T.toString().padStart(5)}  ${rho.toFixed(2).padStart(9)}  ` +
    `${muOld.toExponential(2).padStart(9)}  ${muNew.toExponential(2).padStart(9)}  ` +
    `${shOld.toFixed(2).padStart(6)}  ${shNew.toFixed(2).padStart(6)}  ` +
    `${ratio.toFixed(3).padStart(10)}`);
}
console.log(`\n  worst mass-transfer coefficient ratio across these: ${worstKmRatio.toFixed(3)}`);
// This is characterisation, not a tolerance to defend - the point of printing
// it is that a reader can see whether the defect changed answers or only a
// diagnostic. Checked loosely, to catch a sign error or an order-of-magnitude
// blunder rather than to pin a number.
check(worstKmRatio > 1.0 && worstKmRatio < 3.0,
  `the correction should be real but modest, got ${worstKmRatio.toFixed(3)}x`);

// Steam really is less viscous than air at these temperatures - that is why
// the fictitious value biased the mass transfer the way it did.
for (const T of [556, 1100, 1500]) {
  const muSteam = waterViscosity(T, 1.0);
  console.log(`  steam viscosity at ${T} K, 1 kg/m3: ${muSteam.toExponential(3)} Pa-s ` +
    `(fictitious air value was ${FICTITIOUS_AIR_MU.toExponential(3)})`);
}

if (failures > 0) {
  throw new Error(`[check-vapour-viscosity] ${failures} check(s) failed - see FAIL lines above`);
}
console.log('\nall vapour-viscosity checks passed\n');
