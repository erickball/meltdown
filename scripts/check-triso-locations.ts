/**
 * TRISO particles age where they ACTUALLY are.
 *
 *   npx tsx scripts/check-triso-locations.ts
 *
 * Particle life is consumed on an Arrhenius clock, so a few tonnes of pebbles
 * sitting on a building floor at 1100 K spend it orders of magnitude faster
 * than a drained core at 500 K. The damage integral used to run on the core
 * kernel node's temperature alone, which gets this exactly backwards once the
 * fuel has left the core.
 *
 * A population-average integral is not enough either: failure is a threshold
 * in an INDIVIDUAL particle's damage, and the average of the failures is not
 * the failure of the average. Each location therefore carries its own integral,
 * and this checks that the consequence shows up - spilled particles failing
 * while the core's stay intact.
 */

import { buildSimFromFile } from './lib/sim-harness';
import { FP_SPECIES, fpTotal } from '../src/simulation/fission-products';
import { applyScriptedBurst } from '../src/simulation/operators/burst-operator';
import { heapShellScale } from '../src/simulation/operators/pebble-spill';
import { sicDamageRate, trisoFailedFraction } from '../src/simulation/triso';
import { simulationConfig } from '../src/simulation/types';
import {
  FissionProductReleaseOperator, fuelOxideMass,
} from '../src/simulation/operators/rate-operators';

// The Xe-100's kernels; the preset check below holds it to this
const KERNEL = 'UCO';

let failures = 0;
function check(ok: boolean, msg: string) {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}   ${msg}`);
  if (!ok) failures++;
}

// ---------------------------------------------------------------------------
// 1. The clock is steep enough that WHERE the particles are matters
// ---------------------------------------------------------------------------
console.log('\n=== The damage clock ===');
console.log('     T (K)   damage rate (1/s)   relative to 1300 K');
console.log('  ' + '-'.repeat(52));
for (const T of [900, 1300, 1700, 2100]) {
  console.log(`  ${T.toString().padStart(8)}   ${sicDamageRate(T, KERNEL).toExponential(3).padStart(17)}   ` +
    `${(sicDamageRate(T, KERNEL) / sicDamageRate(1300, KERNEL)).toExponential(2).padStart(18)}`);
}
check(sicDamageRate(1700, KERNEL) > 100 * sicDamageRate(1300, KERNEL),
  'the clock runs orders of magnitude faster when hot, so a hot minority of ' +
  'the fuel dominates - which is why one averaged integral will not do');

// ---------------------------------------------------------------------------
// 2. The heap's shells carry their own damage state
// ---------------------------------------------------------------------------
console.log('\n=== Per-location damage state ===');
const sim = buildSimFromFile('src/presets/xe100-chute.json');
const st = sim.state;
const bedNode = [...st.thermalNodes.values()].find(n => n.pebbleBed);
if (!bedNode?.pebbleBed) {
  throw new Error('[check-triso-locations] no enclosed pebble core in the preset');
}
const bed = bedNode.pebbleBed;
const coreFuel = st.thermalNodes.get(bed.cells[0].fuelNodeId)!;
check(coreFuel.fissionProducts?.trisoDefectFraction !== undefined,
  'the core is TRISO fuel, so the sealed-inventory path is live');

check(coreFuel.fissionProducts?.trisoKernel === KERNEL, 'the Xe-100 burns UCO kernels');

const heap = bed.heaps.reduce((a, b) =>
  st.flowNodes.get(b.regionNodeId)!.fluid.temperature <
  st.flowNodes.get(a.regionNodeId)!.fluid.temperature ? b : a);
const shellFuel = heap.shells.map(s => st.thermalNodes.get(s.fuelNodeId)!);
check(shellFuel.every(n => n.fissionProducts?.trisoDamage !== undefined),
  `every one of the ${shellFuel.length} heap shells has its own damage integral`);
check(shellFuel.every(n => n.fissionProducts?.trisoKernel === KERNEL),
  'and knows its pebbles are the same UCO fuel the core is made of');
check(shellFuel.every(n => fpTotal(n.fissionProducts!.inventory) === 0),
  'and STARTS with no inventory of its own - an empty shell has no pebbles ' +
  'in it yet, so it fills only as the spill advects kernels into it');
check(coreFuel.meltLocations!.length >= shellFuel.length,
  `the core knows about all ${shellFuel.length} of them as release locations`);

// ---------------------------------------------------------------------------
// 3. Hot spilled particles fail while cold core particles do not
// ---------------------------------------------------------------------------
console.log('\n=== A hot heap ages while a cold core does not ===');
{
  const N = simulationConfig.heapShellCount;
  const vessel = bed.boundaryNodeIds[bed.boundaryNodeIds.length - 1];
  applyScriptedBurst(st, vessel, { area: Math.PI * 0.1 * 0.1, elevation: 0 });
  const target = st.flowConnections.find(c => c.id === `break-${vessel}`)!.toNodeId;
  const h = bed.heaps.find(x => x.regionNodeId === target)!;
  const sh = h.shells.map(s => st.thermalNodes.get(s.fuelNodeId)!);
  const shMatrix = h.shells.map(s => st.thermalNodes.get(s.matrixNodeId)!);

  // Put a real pile on the floor, hot, and hold the core cold. This is the
  // situation the old single integral got backwards.
  const PILE = 8000;
  const kf = sh[0].mass / (sh[0].mass + shMatrix[0].mass);
  for (let i = 0; i < N; i++) {
    const share = heapShellScale(i, N) ** 3 -
      (i === 0 ? 0 : heapShellScale(i - 1, N) ** 3);
    sh[i].mass = PILE * share * kf;
    shMatrix[i].mass = PILE * share * (1 - kf);
    sh[i].temperature = 1500;
    shMatrix[i].temperature = 1500;
  }
  coreFuel.temperature = 500;
  st.thermalNodes.get(bedNode.id)!.temperature = 500;

  const fpOp = new FissionProductReleaseOperator();

  const rates = fpOp.computeRates(st);
  const coreRate = rates.thermalNodes.get(coreFuel.id)?.dTrisoDamage ?? 0;
  const heapRates = sh.map(n => rates.thermalNodes.get(n.id)?.dTrisoDamage ?? 0);

  console.log(`  core kernels at 500 K   -> ${coreRate.toExponential(3)} /s`);
  console.log(`  heap shells at 1500 K   -> ${heapRates[0].toExponential(3)} /s each`);
  check(heapRates.every(r => r > 0),
    'every heap shell accumulates damage of its own');
  check(heapRates[0] > 1e3 * Math.max(coreRate, Number.MIN_VALUE),
    `the hot pile ages vastly faster than the cold core ` +
    `(${heapRates[0].toExponential(1)} vs ${coreRate.toExponential(1)} /s)`);
  check(Math.abs(heapRates[0] - sicDamageRate(1500, KERNEL)) < 1e-12 * sicDamageRate(1500, KERNEL),
    "each shell's rate is sicDamageRate at ITS OWN temperature, not a blend");

  // Drive the damage forward and check the failure fractions diverge - this is
  // the behaviour a single averaged integral could not produce at all.
  for (const n of sh) n.fissionProducts!.trisoDamage = 0.9;
  coreFuel.fissionProducts!.trisoDamage = 0.0;
  const defect = coreFuel.fissionProducts!.trisoDefectFraction!;
  const failedHot = trisoFailedFraction(0.9, defect);
  const failedCold = trisoFailedFraction(0.0, defect);
  console.log(`\n  with the pile at 0.9 life consumed and the core at 0.0:`);
  console.log(`    spilled particles failed: ${(100 * failedHot).toFixed(1)}%`);
  console.log(`    core particles failed:    ${(100 * failedCold).toFixed(1)}%`);
  check(failedHot > failedCold + 0.1,
    'the spilled particles can be failed while the core\'s are intact');

  // The spilled kernels carry their inventory out of the core with them
  // (PebbleSpillOperator advects it), which the raw mass assignment above does
  // not do - so move it here in the same proportion, and give the shells
  // somewhere to release into.
  // Advection moves inventory in proportion to the KERNEL MASS that leaves,
  // which is the same proportion the sealed reference is measured in - so a
  // shell holding its own share reads as fully sealed while its particles are
  // intact, and the failed case is what unseals it. Splitting by anything else
  // would leave the shells over- or under-stocked against their own kernels
  // and the comparison below would measure that instead.
  const coreFp = coreFuel.fissionProducts!;
  const heapOxide = sh.reduce((s, n) => s + fuelOxideMass(n), 0);
  const spilledFrac = heapOxide / (fuelOxideMass(coreFuel) + heapOxide);
  const moved: Record<string, number> = {};
  for (const sp of FP_SPECIES) {
    moved[sp] = (coreFp.inventory[sp] ?? 0) * spilledFrac;
    coreFp.inventory[sp] = (coreFp.inventory[sp] ?? 0) - moved[sp];
  }
  for (const n of sh) {
    const w = fuelOxideMass(n) / heapOxide;
    for (const sp of FP_SPECIES) n.fissionProducts!.inventory[sp] = moved[sp] * w;
  }

  // The core has to be releasing at all for the isolation check to mean
  // anything - at 500 K it is below the Arrhenius floor and reads zero either
  // way, which would pass no matter what the code did.
  coreFuel.temperature = 1400;

  // The released inventory must respond to the split rather than to one
  // averaged number: with the pile failed, the pile's OWN inventory unseals.
  for (const n of sh) n.fissionProducts!.trisoDamage = 0.9;
  const relRates = fpOp.computeRates(st);
  const heapReleased = sh.reduce(
    (s, n) => s - (relRates.thermalNodes.get(n.id)?.dFp?.Xe ?? 0), 0);
  const coreWithHeapFailed = -(relRates.thermalNodes.get(coreFuel.id)?.dFp?.Xe ?? 0);

  for (const n of sh) n.fissionProducts!.trisoDamage = 0.0;
  const relIntact = fpOp.computeRates(st);
  const heapIntact = sh.reduce(
    (s, n) => s - (relIntact.thermalNodes.get(n.id)?.dFp?.Xe ?? 0), 0);
  const coreWithHeapIntact = -(relIntact.thermalNodes.get(coreFuel.id)?.dFp?.Xe ?? 0);

  console.log(`\n  heap noble-gas release with the pile failed: ${heapReleased.toExponential(3)} mol/s`);
  console.log(`  ... and with it intact:                     ${heapIntact.toExponential(3)} mol/s`);
  check(heapReleased > heapIntact,
    'failing the spilled particles unseals the inventory THEY carry');
  check(heapReleased > 0,
    'and the release is booked on the shells, which is where those kernels are');

  // The point of a per-location inventory: what the heap does cannot reach
  // into what the core holds. Under one shared pool, failing the pile freed
  // inventory the cold core could then release at its own temperature, and
  // releasing at the pile drew down the core's availability.
  console.log(`  core release, pile failed / pile intact:     ` +
    `${coreWithHeapFailed.toExponential(3)} / ${coreWithHeapIntact.toExponential(3)} mol/s`);
  check(coreWithHeapFailed === coreWithHeapIntact,
    "the core's own release is untouched by what the heap's particles do");
}

if (failures > 0) {
  throw new Error(`[check-triso-locations] ${failures} check(s) failed`);
}
console.log('\nAll TRISO location checks passed\n');
