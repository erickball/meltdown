/**
 * Can a pile of nuclear graphite sustain a fire, and does the model say so for
 * the right reasons?
 *
 *   npx tsx scripts/check-graphite-fire.ts
 *
 * The received wisdom is that nuclear graphite "does not burn". That is true
 * in the sense that matters for most accidents and false as a blanket
 * statement: oxidation of graphite IS exothermic, and whether it runs away is
 * a competition between the heat it makes and the heat the pile can shed. Both
 * sides of that competition are in this model, so the answer should EMERGE
 * rather than be asserted - there is no ignition temperature anywhere in the
 * code, and there should not be.
 *
 * What this checks:
 *  1. At low temperature the pile cannot sustain itself - losses win by orders
 *     of magnitude. This is the "graphite does not burn" regime, and it covers
 *     everything up to several hundred C.
 *  2. There IS a regime where generation exceeds loss. If there were not, the
 *     model would be claiming something false about the physics.
 *  3. The reasons the ordinary case is safe are the real ones, and each can be
 *     identified: the CO/CO2 split robs the surface of three quarters of the
 *     heat once it is hot, only a fraction of the pile's pebble surface is
 *     reachable by oxidant, and the pile's own draught and radiation grow
 *     faster with temperature than the burn does.
 *  4. Starving the oxygen extinguishes it, and the burn never outruns what
 *     the draught can deliver.
 */

import { buildSimFromFile } from './lib/sim-harness';
import { simulationConfig } from '../src/simulation/types';
import {
  heapShellScale, heapShellGeometry, PebbleSpillRateOperator,
  getPebbleHeapDiagnostics, heapOxidantReachFraction,
} from '../src/simulation/operators/pebble-spill';
import {
  GraphiteOxidationRateOperator, getGraphiteOxidationDiagnostics,
} from '../src/simulation/operators/graphite-oxidation';
import { oxidantPerCarbon, coFraction } from '../src/simulation/graphite';
import { mixtureEnergy, createGasComposition } from '../src/simulation/gas-properties';

let failures = 0;
function check(ok: boolean, msg: string) {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}   ${msg}`);
  if (!ok) failures++;
}

const MASS = 40000;
const N = simulationConfig.heapShellCount;

const sim = buildSimFromFile('src/presets/xe100-chute.json');
const st = sim.state;
const bedNode = [...st.thermalNodes.values()].find(n => n.pebbleBed);
if (!bedNode?.pebbleBed) {
  throw new Error('[check-graphite-fire] no enclosed pebble core in the preset');
}
const bed = bedNode.pebbleBed;
const heap = bed.heaps.reduce((a, b) =>
  st.flowNodes.get(b.regionNodeId)!.fluid.temperature <
  st.flowNodes.get(a.regionNodeId)!.fluid.temperature ? b : a);
const region = st.flowNodes.get(heap.regionNodeId)!;
const matrix = heap.shells.map(s => st.thermalNodes.get(s.matrixNodeId)!);
const kernels = heap.shells.map(s => st.thermalNodes.get(s.fuelNodeId)!);
const kf = kernels[0].mass / (matrix[0].mass + kernels[0].mass);
for (let i = 0; i < N; i++) {
  const share = heapShellScale(i, N) ** 3 - (i === 0 ? 0 : heapShellScale(i - 1, N) ** 3);
  matrix[i].mass = MASS * share * (1 - kf);
  kernels[i].mass = MASS * share * kf;
}

const spill = new PebbleSpillRateOperator();
const ox = new GraphiteOxidationRateOperator();
const geo = heapShellGeometry(MASS, bed.bulkDensity, N);
const airNcg = { ...region.fluid.ncg! };

// What the heap's radiation actually aims at: the solid enclosing the room.
// Found the same way the operator finds it, so "confining" the pile in this
// test means heating the things it really radiates to, not just the gas.
const enclosure = st.convectionConnections
  .filter(c => c.flowNodeId === region.id && (c.surfaceArea ?? 0) > 0)
  .map(c => st.thermalNodes.get(c.thermalNodeId))
  .filter((nd): nd is NonNullable<typeof nd> => !!nd && !nd.pebbleHeap);

/** Put the pile at T inside surroundings at Tsurr, with `o2Scale` times
 *  normal oxygen. Surroundings means the gas AND the enclosure: radiation
 *  goes to the solid, so heating only the gas confines nothing. */
function probe(T: number, Tsurr: number, o2Scale = 1) {
  const Troom = Tsurr;
  for (const nd of enclosure) nd.temperature = Tsurr;
  region.fluid.temperature = Troom;
  region.fluid.ncg = createGasComposition({
    N2: airNcg.N2, Ar: airNcg.Ar, O2: airNcg.O2 * o2Scale,
  });
  region.fluid.internalEnergy = mixtureEnergy(region.fluid.ncg, Troom) +
    region.fluid.mass * 2.6e6;
  for (let i = 0; i < N; i++) {
    matrix[i].temperature = T;
    kernels[i].temperature = T;
  }
  // Loss first: the spill operator's own routes out of the pile.
  const sRates = spill.computeRates(st);
  const d = getPebbleHeapDiagnostics().get(matrix[0].id);
  const loss = (d?.surfaceConvectionOut ?? 0) + (d?.surfaceRadiationOut ?? 0) +
    (d?.draughtOut ?? []).reduce((a, b) => a + b, 0);
  void sRates;
  // Then generation.
  ox.computeRates(st);
  let gen = 0, carbon = 0;
  for (const m of matrix) {
    const g = getGraphiteOxidationDiagnostics().get(m.id);
    if (!g) continue;
    gen += g.heatRate;
    carbon += g.carbonRate.O2 / 0.012011;
  }
  const delivered = (d?.draughtVelocity ?? 0) * geo.outer.area *
    (region.fluid.ncg!.O2 / region.volume);
  return {
    gen, loss, carbon, delivered,
    consumed: carbon * oxidantPerCarbon('O2', T),
  };
}

// ---------------------------------------------------------------------------
// 1 and 2. Generation against loss, as a function of temperature
// ---------------------------------------------------------------------------
console.log('\n=== Generation vs loss for a 40 t pile in 27 C air ===');
console.log('  There is no ignition temperature in the code. This is the');
console.log('  competition that decides it.\n');
console.log('   pile T (C)   oxidation (kW)   loss (kW)   gen/loss   CO fraction');
console.log('  ' + '-'.repeat(70));
const ratios: Array<{ T: number; r: number }> = [];
for (const T of [500, 700, 900, 1100, 1300, 1500, 1700, 2000]) {
  const p = probe(T, 300);
  const r = p.gen / Math.max(p.loss, 1);
  ratios.push({ T, r });
  console.log(`  ${(T - 273.15).toFixed(0).padStart(11)}   ${(p.gen / 1e3).toFixed(1).padStart(14)}   ` +
    `${(p.loss / 1e3).toFixed(1).padStart(9)}   ${r.toFixed(4).padStart(8)}   ` +
    `${coFraction(T).toFixed(3).padStart(11)}`);
}

// CONFINEMENT is the variable that decides it. A pile standing in a cold
// building radiates 24 MW from 61 m2 at 1700 K, which no graphite burn can
// compete with - so a free-standing pile is self-extinguishing, and that is
// the correct answer, not a modelling failure. Graphite that burned
// historically was CONFINED: surrounded by other hot graphite with nowhere to
// radiate, and fed by forced air. Raising the surroundings' temperature is how
// that shows up here.
console.log('');
console.log('=== The same pile, as its surroundings get hotter ===');
console.log('  Confinement is what decides whether it sustains. Nothing in the');
console.log('  code switches on - the losses simply stop being free.');
console.log('');
console.log('   surroundings (C)   oxidation (kW)   loss (kW)   gen/loss');
console.log('  ' + '-'.repeat(62));
const confined: Array<{ Troom: number; r: number }> = [];
for (const Troom of [300, 700, 1000, 1200, 1400, 1480]) {
  const p = probe(1500, Troom);
  const r = p.gen / Math.max(p.loss, 1);
  confined.push({ Troom, r });
  console.log(`  ${(Troom - 273.15).toFixed(0).padStart(17)}   ${(p.gen / 1e3).toFixed(1).padStart(14)}   ` +
    `${(p.loss / 1e3).toFixed(1).padStart(9)}   ${r.toFixed(3).padStart(8)}`);
}
check(confined[0].r < 0.1,
  `in the open, a 1500 K pile is nowhere near self-sustaining ` +
  `(gen/loss ${confined[0].r.toFixed(3)})`);
check(Math.max(...confined.map(c => c.r)) > 1,
  `but confine it - surroundings approaching its own temperature - and the ` +
  `balance crosses 1 (peak ${Math.max(...confined.map(c => c.r)).toFixed(2)}), ` +
  `so the model does NOT claim graphite cannot burn`);
let risesWithConfinement = true;
for (let i = 1; i < confined.length; i++) {
  if (confined[i].r < confined[i - 1].r) risesWithConfinement = false;
}
check(risesWithConfinement,
  'and it rises monotonically with confinement, with no threshold anywhere');

const cold = ratios.filter(x => x.T <= 700);
check(cold.every(x => x.r < 0.01),
  `below ~430 C the pile cannot begin to sustain itself - generation is under ` +
  `1% of losses (worst ${Math.max(...cold.map(x => x.r)).toExponential(1)})`);
check(ratios.some(x => x.r > 0.05),
  `generation does become a real fraction of losses once hot ` +
  `(peak ${Math.max(...ratios.map(x => x.r)).toFixed(3)}), even standing in cold air`);
// The ratio must RISE out of the cold regime - if it did not, the model would
// be saying graphite can never heat itself at all, which is false.
check(ratios[ratios.length - 1].r > 100 * ratios[0].r,
  'the balance shifts by orders of magnitude across the range, so the model ' +
  'is not simply declaring graphite inert');

// ---------------------------------------------------------------------------
// 3. WHY the ordinary case is safe - each reason identifiable
// ---------------------------------------------------------------------------
console.log('\n=== Why it does not run away in ordinary circumstances ===');
{
  // (a) The CO/CO2 split. Hot graphite makes CO and keeps a quarter of the heat.
  const hot = coFraction(1500), coldF = coFraction(600);
  check(hot > 0.9 && coldF < 0.2,
    `hot graphite makes CO not CO2 (${(100 * hot).toFixed(0)}% at 1500 K vs ` +
    `${(100 * coldF).toFixed(0)}% at 600 K), keeping a quarter of the heat`);

  // (b) Only a fraction of the pebble surface is reachable.
  const p = probe(1400, 300);
  void p;
  let reached = 0, full = 0;
  for (let i = 0; i < N; i++) {
    const a = matrix[i].graphiteOxidation?.externalArea ?? 0;
    full += a;
    reached += a * heapOxidantReachFraction(matrix[i], st);
  }
  check(reached < 0.75 * full,
    `only ${(100 * reached / full).toFixed(0)}% of the pile's ${full.toFixed(0)} m2 of ` +
    `pebble surface is reachable by oxidant - a pile is not loose pebbles in air`);

  // (c) Losses grow faster with temperature than the burn does. That is what
  // makes the hot end self-limiting rather than explosive: radiation is T^4
  // while the burn saturates once it is mass-transfer limited.
  const r1500 = ratios.find(x => x.T === 1500)!.r;
  const r2000 = ratios.find(x => x.T === 2000)!.r;
  check(r2000 < r1500,
    `above ~1200 C losses outgrow the burn again (gen/loss ${r1500.toFixed(3)} at ` +
    `1500 K falling to ${r2000.toFixed(3)} at 2000 K), because radiation goes as ` +
    `T^4 while the burn saturates`);
}

// ---------------------------------------------------------------------------
// 4. Oxygen: starvation extinguishes it, and it never outruns the supply
// ---------------------------------------------------------------------------
console.log('\n=== Oxygen ===');
console.log('   O2 (x normal)   oxidation (kW)   consumed/delivered');
console.log('  ' + '-'.repeat(55));
let worstSupply = 0;
for (const scale of [0.02, 0.1, 0.3, 1, 3]) {
  const p = probe(1400, 300, scale);
  const ratio = p.consumed / Math.max(p.delivered, 1e-30);
  worstSupply = Math.max(worstSupply, ratio);
  console.log(`  ${scale.toFixed(2).padStart(14)}   ${(p.gen / 1e3).toFixed(1).padStart(14)}   ` +
    `${ratio.toFixed(3).padStart(18)}`);
}
const starved = probe(1400, 300, 0.02);
const rich = probe(1400, 300, 1);
check(starved.gen < 0.1 * rich.gen,
  `starving the oxygen to 2% puts the fire out ` +
  `(${(starved.gen / 1e3).toFixed(1)} kW against ${(rich.gen / 1e3).toFixed(0)} kW)`);

// The burn must never consume oxygen faster than the draught brings it. This
// is not enforced by a cap: it falls out of the penetration-depth model, whose
// advective limit is exactly sin(repose) of the delivery. Asserted because
// "it happens to come out right" is not good enough for a conservation law.
console.log('\n=== The burn never outruns the oxygen supply ===');
console.log('   room T (K)   pile T (K)   consumed/delivered');
console.log('  ' + '-'.repeat(52));
let worstOverall = 0, worstWhere = '';
for (const Troom of [300, 600, 900, 1200]) {
  for (const Tpile of [900, 1200, 1500, 1800, 2100]) {
    if (Tpile <= Troom + 50) continue;
    const p = probe(Tpile, Troom);
    const ratio = p.consumed / Math.max(p.delivered, 1e-30);
    if (ratio > worstOverall) {
      worstOverall = ratio;
      worstWhere = `room ${Troom} K, pile ${Tpile} K`;
    }
  }
}
console.log(`  worst consumed/delivered = ${worstOverall.toFixed(3)} at ${worstWhere}`);
check(worstOverall < 1,
  `the burn never consumes oxygen faster than the draught delivers it ` +
  `(worst ${worstOverall.toFixed(3)})`);
check(worstOverall < 0.6,
  `and stays near the sin(repose) = 0.42 advective bound the penetration-depth ` +
  `model implies, rather than creeping up on 1`);

if (failures > 0) {
  throw new Error(`[check-graphite-fire] ${failures} check(s) failed`);
}
console.log('\nAll graphite fire checks passed\n');
