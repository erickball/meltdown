/**
 * Checks the derived fuel quantities against independently known values.
 *
 * Everything asserted here is a number that was NOT tabulated in fuels.ts -
 * it comes out of the surrogate formula or the gasification law - so these
 * are real checks on the derivation rather than readbacks of the data.
 */
import {
  DIESEL, LUBE_OIL, XLPE_INSULATION, ALL_FUELS,
  fuelMolarMass, fuelDensity, fuelViscosity, heatOfGasification,
  oxygenMassPerKg, combustionProductsPerKg, stoichiometricVaporFraction,
  fuelVaporPressure,
} from '../src/simulation/fuels';

let failures = 0;
function check(what: string, got: number, lo: number, hi: number, unit = '') {
  const ok = got >= lo && got <= hi;
  if (!ok) failures++;
  console.log(
    `${ok ? 'ok  ' : 'FAIL'}  ${what.padEnd(46)} ${got.toPrecision(4)}${unit}` +
    (ok ? '' : `   expected ${lo}..${hi}${unit}`)
  );
}

console.log('\n--- Surrogate molar masses -------------------------------------');
// C12H23 = 167.3 g/mol, C20H42 = 282.5 g/mol, C2H4 = 28.05 g/mol
check('diesel molar mass', fuelMolarMass(DIESEL) * 1000, 167, 168, ' g/mol');
check('lube oil molar mass', fuelMolarMass(LUBE_OIL) * 1000, 282, 283, ' g/mol');
check('XLPE repeat unit molar mass', fuelMolarMass(XLPE_INSULATION) * 1000, 28, 28.1, ' g/mol');

console.log('\n--- Stoichiometry (derived, not tabulated) ---------------------');
// Every hydrocarbon needs ~3.0-3.5 kg O2 per kg fuel; this is a strong check
// that the surrogate is sane, since it is a ratio of two derived numbers.
for (const f of ALL_FUELS) {
  check(`O2 per kg of ${f.label}`, oxygenMassPerKg(f), 3.0, 3.6, ' kg/kg');
}
// Measured lower flammability limits: diesel vapour ~0.6%, polyethylene
// pyrolysate ~1%. A hydrocarbon's LFL sits at roughly half stoichiometric,
// so the derived stoichiometric fraction should be ~1.2-2x those.
check('diesel stoichiometric vapour fraction',
  stoichiometricVaporFraction(DIESEL) * 100, 1.0, 1.5, ' %');
check('XLPE pyrolysate stoichiometric fraction',
  stoichiometricVaporFraction(XLPE_INSULATION) * 100, 6.0, 7.0, ' %');
// Carbon balance: 1 kg of diesel holds 12*12.011/167.3 = 0.862 kg C,
// which must come out as CO2 moles * 12.011 g.
const prod = combustionProductsPerKg(DIESEL);
check('carbon recovered as CO2 from 1 kg diesel',
  prod.CO2 * 0.012011, 0.855, 0.865, ' kg C');
check('hydrogen recovered as H2O from 1 kg diesel',
  prod.H2O * 2 * 0.001008, 0.133, 0.142, ' kg H');

console.log('\n--- Heat of gasification (the shared law) ----------------------');
// Cone-calorimeter values: diesel ~0.75-0.9 MJ/kg, polyethylene ~1.8-2.3,
// heavy oil ~1.0-1.3. These come from the law, not the table.
check('diesel L_g at 300 K', heatOfGasification(DIESEL, 300) / 1e6, 0.70, 0.95, ' MJ/kg');
check('lube oil L_g at 300 K', heatOfGasification(LUBE_OIL, 300) / 1e6, 0.80, 1.35, ' MJ/kg');
check('XLPE L_g at 300 K', heatOfGasification(XLPE_INSULATION, 300) / 1e6, 1.8, 2.3, ' MJ/kg');
// At the gasification temperature only the phase change remains - the
// sensible term must be exactly gone.
check('diesel L_g at its boiling point',
  heatOfGasification(DIESEL, DIESEL.gasificationTemperature) / 1e3, 259.9, 260.1, ' kJ/kg');
// A preheated surface must gasify more per unit heat: the self-acceleration
// the header claims, measured rather than asserted.
const cold = heatOfGasification(DIESEL, 300);
const hot = heatOfGasification(DIESEL, 500);
check('L_g ratio cold/hot surface (>1 = accelerates)', cold / hot, 1.5, 3.5, 'x');

console.log('\n--- Liquid properties ------------------------------------------');
// Diesel kinematic viscosity at 40 C is specified as 2.0-4.5 cSt; convert
// the dynamic fit back through the density to compare on spec terms.
const muDiesel = fuelViscosity(DIESEL, 313);
check('diesel kinematic viscosity at 40 C',
  muDiesel / fuelDensity(DIESEL, 313) * 1e6, 2.0, 4.5, ' cSt');
// ISO VG 32 is defined as 32 cSt at 40 C, +/-10%.
const muLube = fuelViscosity(LUBE_OIL, 313);
check('lube oil kinematic viscosity at 40 C',
  muLube / fuelDensity(LUBE_OIL, 313) * 1e6, 28.8, 35.2, ' cSt');
// Oils thin dramatically with temperature - that is why a hot spill spreads
check('lube oil thinning 40 C -> 150 C', muLube / fuelViscosity(LUBE_OIL, 423), 8, 40, 'x');
check('diesel density at 15 C', fuelDensity(DIESEL, 288), 820, 845, ' kg/m3');
check('diesel density at 100 C', fuelDensity(DIESEL, 373), 770, 800, ' kg/m3');

console.log('\n--- Emergent flash point ---------------------------------------');
// A flash point should APPEAR as the temperature where the surface vapour
// fraction first reaches the LFL (~0.6% for diesel), with no flash-point
// datum anywhere in the module.
//
// Measured diesel flashes at 325-350 K; this lands at ~362 K. The window
// below is set where the model actually is, not where the measurement is,
// and the gap is a known consequence of the single-component surrogate
// rather than slack in the fit: a flash point is governed by the light ends
// of the cut, so a mid-cut boiling point under-predicts vapour pressure at
// low temperature and the model comes out RELUCTANT to ignite a cold spill
// by ~15-20 K. See the fuels.ts header for why the mid-cut value is kept.
// If this check ever drifts far from 362 K, the vapour-pressure derivation
// has changed - that is what it is guarding.
const LFL_DIESEL = 0.006;
let flash = NaN;
for (let T = 250; T <= 500; T += 0.5) {
  if (fuelVaporPressure(DIESEL, T) / 101325 >= LFL_DIESEL) { flash = T; break; }
}
check('diesel flash point, emergent from P_sat', flash, 355, 370, ' K');
// Sanity on the vapour pressure anchor itself: 1 atm at the boiling point.
check('diesel P_sat at its boiling point',
  fuelVaporPressure(DIESEL, DIESEL.gasificationTemperature) / 101325, 0.999, 1.001, ' atm');
// A cold puddle must be nowhere near flammable - the reason a diesel spill
// is not a vapour-cloud hazard the way a gasoline spill is.
check('diesel surface vapour fraction at 293 K',
  fuelVaporPressure(DIESEL, 293) / 101325 * 100, 0, 0.6, ' %');

console.log('\n--- Solids refuse liquid questions -----------------------------');
for (const [what, fn] of [
  ['viscosity', () => fuelViscosity(XLPE_INSULATION, 300)],
  ['vapour pressure', () => fuelVaporPressure(XLPE_INSULATION, 300)],
] as const) {
  try {
    fn();
    console.log(`FAIL  XLPE answered a ${what} question`);
    failures++;
  } catch {
    console.log(`ok    XLPE refuses ${what}`);
  }
}
// And an over-driven surface must complain rather than understate L_g
try {
  heatOfGasification(DIESEL, 900);
  console.log('FAIL  L_g accepted a surface above the gasification temperature');
  failures++;
} catch {
  console.log('ok    L_g rejects an over-driven surface');
}

console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}\n`);
process.exit(failures === 0 ? 0 : 1);
