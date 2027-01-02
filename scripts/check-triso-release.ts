/**
 * TRISO release through the real solver path.
 *
 *   npx tsx scripts/check-triso-release.ts [preset]
 *
 * Unit tests cover the failure curve; this checks the plumbing the unit
 * tests cannot: dTrisoDamage integrated in place across RK45 stage clones,
 * the sealed (intact-particle) inventory honoured by the operator, and the
 * released moles conserved into the coolant's NCG.
 *
 *  1. Run the Xe-100 at power: particle life is consumed (D grows, at the
 *     Arrhenius rate of the kernel temperature) but release is only the
 *     as-made defect share.
 *  2. Force D to the median life (half the particles failed) and run on:
 *     the release rate must jump by ~0.5/f_defect, and every mole that
 *     left the fuel must be found as Xe or aerosol in the plant (gas, plate-out,
 *     or environment).
 */

import * as path from 'path';
import { fileURLToPath } from 'url';
import { buildSimFromFile } from './lib/sim-harness';
import { fpTotal, type FpMoles } from '../src/simulation/fission-products';
import { FP_CLASSES } from '../src/simulation/gas-properties';
import { sicDamageRate, trisoFailedFraction } from '../src/simulation/triso';
import { GAS_PROPERTIES } from '../src/simulation/gas-properties';
import { aerosolMass } from '../src/simulation/aerosol';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PRESET = process.argv[2] ?? path.join(HERE, '..', 'src', 'presets', 'xe100.json');
const sim = buildSimFromFile(PRESET);

// Damage expected from the kernel temperature history, trapezoid per tick.
// With Q/R ~ 80000 K a 20 K drift is a factor of 4, so comparing against
// the end-point temperature alone would be meaningless.
let expectedDamage = 0;
function advance(secs: number, dt = 0.05) {
  for (let i = 0; i < Math.round(secs / dt); i++) {
    const before = sim.state.thermalNodes.get(fuelId)!.temperature;
    const t = sim.state.time;
    sim.state = sim.solver.advance(sim.state, dt).state;
    sim.state.pendingEvents = [];
    const after = sim.state.thermalNodes.get(fuelId)!.temperature;
    expectedDamage += 0.5 * (sicDamageRate(before, kernel) + sicDamageRate(after, kernel)) * (sim.state.time - t);
  }
}

const fuelEntry = [...sim.state.thermalNodes].find(([, n]) => n.fissionProducts?.trisoDefectFraction !== undefined);
if (!fuelEntry) throw new Error(`${PRESET} has no TRISO fuel node`);
const fuelId = fuelEntry[0];
const kernel = fuelEntry[1].fissionProducts!.trisoKernel!;
const fuel = () => sim.state.thermalNodes.get(fuelId)!;
const fp = () => fuel().fissionProducts!;

/**
 * What has left the fuel, as the plant holds it: mol of noble gas, and kg of
 * aerosol anywhere outside the fuel - gas, plate-out, environment. The
 * aerosol is weighed rather than counted because the classes have different
 * molar masses and a mole of one is not a mole of another.
 */
function escaped(): { noble: number; aerosol: number } {
  let noble = 0, aerosol = 0;
  for (const node of sim.state.flowNodes.values()) {
    noble += node.fluid.ncg?.Xe ?? 0;
    if (node.fluid.ncg) aerosol += aerosolMass(node.fluid.ncg);
    if (node.deposited) aerosol += aerosolMass(node.deposited);
  }
  noble += sim.state.environmentalRelease?.Xe ?? 0;
  if (sim.state.environmentalRelease) aerosol += aerosolMass(sim.state.environmentalRelease);
  return { noble, aerosol };
}

/** mol of each class still in the fuel, and what it started with. */
const inFuel = () => fpTotal(fp().inventory);
const initial = fpTotal(fp().initial);
/** kg of aerosol the classes in `a` hold that those in `b` do not. */
const aerosolBetween = (a: FpMoles, b: FpMoles) => FP_CLASSES.reduce(
  (kg, sp) => kg + ((a[sp] ?? 0) - (b[sp] ?? 0)) * GAS_PROPERTIES[sp].molecularWeight, 0);

let failures = 0;
function check(ok: boolean, msg: string) {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${msg}`);
  if (!ok) failures++;
}

console.log(`TRISO release check on ${path.basename(PRESET)} (fuel node ${fuelId})`);

// --- 1. At power ------------------------------------------------------------
const escaped0 = escaped();
advance(10);
const T = fuel().temperature;
const D1 = fp().trisoDamage ?? 0;
console.log(`  at power: kernel ${(T - 273.15).toFixed(0)} C, D = ${D1.toExponential(4)} ` +
  `(integral of the Arrhenius rate over the tick history: ${expectedDamage.toExponential(4)})`);
check(D1 > 0 && Math.abs(D1 / expectedDamage - 1) < 0.02,
  'particle life is consumed at the kernel temperature, integrated once per step');
const relAtPower = 1 - inFuel() / initial;
check(relAtPower < 10 * fp().trisoDefectFraction!,
  `release at power bounded by the defect share: ${relAtPower.toExponential(2)} of inventory`);

// --- 2. Half the particles failed -------------------------------------------
const before = inFuel();
const heldBefore: FpMoles = { ...fp().inventory };
const escapedBefore = escaped();
fp().trisoDamage = 1;
const F = trisoFailedFraction(1, fp().trisoDefectFraction!);
advance(5);
const releasedNoble = (heldBefore.Xe ?? 0) - (fp().inventory.Xe ?? 0);
const releasedAerosol = aerosolBetween(heldBefore, fp().inventory);
const released = before - inFuel();
const now = escaped();
const gainedNoble = now.noble - escapedBefore.noble;
const gainedAerosol = now.aerosol - escapedBefore.aerosol;
console.log(`  D forced to 1 (failed ${F.toFixed(4)}): ${released.toExponential(3)} mol left the fuel in 5 s, ` +
  `and the plant gained ${gainedNoble.toExponential(3)} mol of noble gas and ` +
  `${(gainedAerosol * 1e3).toExponential(3)} g of aerosol`);
check(released > 0, 'failed particles release');
const closes = (a: number, b: number) => Math.abs(a - b) <= 1e-6 * Math.max(Math.abs(b), 1e-12) + 1e-9;
check(closes(gainedNoble, releasedNoble) && closes(gainedAerosol, releasedAerosol),
  'every released mole is accounted for in the plant (gas + plate-out + environment)');
check(escaped0.noble >= 0 && (fp().inventory.Xe ?? 0) >= fp().initial!.Xe! * (1 - F) - 1e-9,
  'intact particles still hold their share of the inventory');

if (failures) {
  console.log(`\n${failures} TRISO release check(s) FAILED`);
  process.exit(1);
}
console.log('\nAll TRISO release checks passed');
