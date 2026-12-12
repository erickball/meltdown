/**
 * The nodalized heap: its shell geometry, the draught through it, the oxidant
 * penetration that sets how much of it can burn, and HOW MANY SHELLS it takes
 * before the answer stops moving.
 *
 *   npx tsx scripts/check-heap-shells.ts
 *
 * The shell count is the one number here that cannot be derived, so it is
 * measured: the same pile is built at several values and the profile is
 * watched until it settles. The reacting area is a separate matter - that
 * integral is done analytically per shell, so it does not depend on the count
 * at all, and this asserts that too.
 */

import { buildSimFromFile } from './lib/sim-harness';
import { simulationConfig } from '../src/simulation/types';
import { nodeHeatCapacity } from '../src/simulation/operators/rate-operators';
import {
  heapGeometry, heapShellGeometry, heapShellScale, heapShellCount,
  heapShellExponentialMean, bedPermeability, heapDarcyVelocity,
  heapOxidantReachFraction, heapOxidantDecayLength,
  pebbleSpillSummary, PebbleSpillRateOperator, getPebbleHeapDiagnostics,
  PEBBLE_BED_VOID_FRACTION,
} from '../src/simulation/operators/pebble-spill';

let failures = 0;
function check(ok: boolean, msg: string) {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}   ${msg}`);
  if (!ok) failures++;
}

const MASS = 40000, RHO = 1067, PD = 0.06;
const EPS = PEBBLE_BED_VOID_FRACTION;
const aV = 6 * (1 - EPS) / PD;         // pebble area per m3 of bed

// ---------------------------------------------------------------------------
// 1. Shell geometry
// ---------------------------------------------------------------------------
console.log('\n=== Shell geometry ===');
{
  const N = heapShellCount();
  const { outer, shells } = heapShellGeometry(MASS, RHO, N);
  const plain = heapGeometry(MASS, RHO);
  check(Math.abs(outer.volume - plain.volume) < 1e-9 * plain.volume,
    `the outer cone is the one heapGeometry makes (r ${outer.radius.toFixed(2)} m, ` +
    `h ${outer.height.toFixed(2)} m)`);
  const vSum = shells.reduce((a, s) => a + s.volume, 0);
  check(Math.abs(vSum - outer.volume) < 1e-9 * outer.volume,
    `shell volumes sum to the cone (${vSum.toFixed(3)} m3)`);
  check(Math.abs(shells.reduce((a, s) => a + s.massFraction, 0) - 1) < 1e-12,
    'mass fractions sum to 1');
  for (const s of shells) {
    check(Math.abs(s.massFraction - 1 / N) < 1e-12,
      `every shell holds 1/${N} of the mass`);
  }
  const thick: number[] = [];
  for (let i = 0; i < N; i++) {
    const sIn = i === 0 ? 0 : heapShellScale(i - 1, N);
    thick.push((heapShellScale(i, N) - sIn) * outer.radius);
  }
  let decreasing = true;
  for (let i = 1; i < N; i++) if (thick[i] >= thick[i - 1]) decreasing = false;
  check(decreasing, `shells get thinner outward (${thick.map(t => t.toFixed(2)).join(' > ')} m)`);
  check(shells[N - 1].depth === 0, 'the outermost shell is at the surface');
  check(shells[N - 1].outerArea === outer.area,
    "the outermost shell's face IS the heap surface");
}

// ---------------------------------------------------------------------------
// 2. The reacting area does not depend on the shell count
// ---------------------------------------------------------------------------
//
// This is the part that MUST be shell-count independent, because the oxidant's
// penetration depth can be a hundred times thinner than a shell. Averaging the
// exponential analytically over each shell makes it so; sampling it at the
// shell centroid - which this model did at first - was seven orders of
// magnitude low in the stagnant limit at five shells.
console.log('\n=== Reacting area vs shell count ===');
{
  const outer = heapGeometry(MASS, RHO);
  const totalPebbleArea = aV * outer.volume;
  const area = (n: number, lambda: number) => {
    let a = 0;
    for (let i = 0; i < n; i++) {
      const share = heapShellScale(i, n) ** 3 -
        (i === 0 ? 0 : heapShellScale(i - 1, n) ** 3);
      a += totalPebbleArea * share *
        heapShellExponentialMean(i, n, outer.radius, lambda);
    }
    return a;
  };
  console.log(`  pile r ${outer.radius.toFixed(2)} m, surface ${outer.area.toFixed(0)} m2, ` +
    `${totalPebbleArea.toFixed(0)} m2 of pebble surface in it\n`);
  console.log('   lambda (m)      N=1      N=3      N=6     N=20     N=80   spread');
  console.log('  ' + '-'.repeat(70));
  let worstSpread = 0;
  for (const lambda of [0.012, 0.1, 1, 3.2, 50]) {
    const vals = [1, 3, 6, 20, 80].map(n => area(n, lambda));
    const spread = (Math.max(...vals) - Math.min(...vals)) /
      Math.max(...vals.map(Math.abs));
    worstSpread = Math.max(worstSpread, spread);
    console.log(`  ${lambda.toString().padStart(11)}  ` +
      vals.map(v => v.toFixed(1).padStart(8)).join(' ') +
      `  ${(100 * spread).toFixed(2).padStart(6)}%`);
  }
  check(worstSpread < 1e-9,
    `the reacting area is identical at every shell count ` +
    `(worst spread ${worstSpread.toExponential(1)})`);

  // And it must hit both analytic limits.
  const thin = 0.012;
  const skin = aV * outer.area * thin * Math.sin(25 * Math.PI / 180);
  check(Math.abs(area(6, thin) / skin - 1) < 0.02,
    `a dead pile burns a skin one penetration depth thick ` +
    `(${area(6, thin).toFixed(1)} m2 vs the ${skin.toFixed(1)} m2 analytic limit)`);
  const deep = area(6, 1e6) / totalPebbleArea;
  check(Math.abs(deep - 1) < 1e-4,
    `and with unlimited penetration the whole pile reacts (${deep.toFixed(8)})`);
  // Deliberately NOT asserted against the cone envelope: the envelope is a
  // geometric surface and this is pebble surface inside a skin, so there is no
  // reason for either to bound the other. The point is only that both are far
  // below the 2287 m2 the lumped model used.
  check(area(6, thin) < 0.05 * totalPebbleArea,
    `a dead pile reacts over a tiny fraction of its pebble surface ` +
    `(${(100 * area(6, thin) / totalPebbleArea).toFixed(2)}%)`);
}

// ---------------------------------------------------------------------------
// 3. The Ergun balance
// ---------------------------------------------------------------------------
console.log('\n=== The draught: Ergun balance and Rayleigh-Darcy ===');
{
  const K = bedPermeability(PD, EPS);
  check(K > 1e-6 && K < 1e-5,
    `permeability of a 60 mm pebble bed is ~4e-6 m2 (${K.toExponential(2)})`);
  const u = (dT: number) => heapDarcyVelocity(dT, 800, 0.45, 4e-5, PD, EPS);
  check(u(0) === 0 && u(-50) === 0, 'a cold or inverted pile has no draught');
  let mono = true, prev = 0;
  for (const dT of [1, 10, 50, 100, 300, 600, 1200]) {
    const v = u(dT);
    if (!(v > prev)) mono = false;
    prev = v;
  }
  check(mono, `the draught rises monotonically with deltaT (to ${prev.toFixed(3)} m/s)`);
  const r1 = u(4) / u(1), r2 = u(1200) / u(300), r3 = u(12000) / u(3000);
  check(Math.abs(r1 - 4) < 0.15,
    `cold, it is viscous and linear in deltaT (ratio ${r1.toFixed(3)}, expect 4)`);
  check(r2 > 2 && r2 < 4,
    `hot, it lies between the viscous and inertial limits (${r2.toFixed(3)})`);
  check(r3 < r2 && Math.abs(r3 - 2) < 0.2,
    `and approaches the inertial sqrt as it gets hotter (${r3.toFixed(3)} -> 2)`);
}

// ---------------------------------------------------------------------------
// 4. A real pile in a cold room: convergence, and which route carries the heat
// ---------------------------------------------------------------------------
//
// The heap physics is driven directly rather than by spilling a core: running
// a whole plant long enough to build a pile fails first in the secondary side,
// which has nothing to do with the heap.
//
// The pile goes in the BUILDING, not the reactor vessel. That matters more
// than it sounds: the vessel sits near 260 C, so a pile in it only has to be a
// few K hotter to reject its heat and the profile is meaninglessly flat. The
// building is the case worth looking at.
console.log('\n=== A 40 t pile in the reactor building ===');

interface Relaxed {
  n: number; temps: number[]; peak: number; surface: number;
  conduction: number[]; draught: number[];
  surfaceConvectionOut: number; surfaceRadiationOut: number; sinkT: number;
  velocity: number; rayleigh: number; lambda: number; roomT: number;
  residual: number; steps: number;
}

function relax(n: number, decayW: number): Relaxed {
  simulationConfig.heapShellCount = n;
  const sim = buildSimFromFile('src/presets/xe100-chute.json');
  const state = sim.state;
  const bedNode = [...state.thermalNodes.values()].find(nd => nd.pebbleBed);
  if (!bedNode?.pebbleBed) {
    throw new Error('[check-heap-shells] the preset has no enclosed pebble core, ' +
      'so there is no heap to test');
  }
  const bed = bedNode.pebbleBed;
  // The coldest region the bed can drain into - the building, not the vessel.
  const heap = bed.heaps.reduce((a, b) =>
    state.flowNodes.get(b.regionNodeId)!.fluid.temperature <
    state.flowNodes.get(a.regionNodeId)!.fluid.temperature ? b : a);
  const region = state.flowNodes.get(heap.regionNodeId)!;

  const matrix = heap.shells.map(s => state.thermalNodes.get(s.matrixNodeId)!);
  const kernels = heap.shells.map(s => state.thermalNodes.get(s.fuelNodeId)!);
  const kf = kernels[0].mass / (matrix[0].mass + kernels[0].mass);
  for (let i = 0; i < n; i++) {
    const share = heapShellScale(i, n) ** 3 -
      (i === 0 ? 0 : heapShellScale(i - 1, n) ** 3);
    matrix[i].mass = MASS * share * (1 - kf);
    kernels[i].mass = MASS * share * kf;
    matrix[i].temperature = region.fluid.temperature;
    kernels[i].temperature = matrix[i].temperature;
  }

  const op = new PebbleSpillRateOperator();
  // The operator divides by nodeHeatCapacity, which uses graphite's
  // temperature-dependent cp (~750 J/kg-K here, not the 1700 nominal). Using
  // anything else here silently rescales the decay heat being imposed.
  const capOf = (i: number) =>
    nodeHeatCapacity(matrix[i]) + nodeHeatCapacity(kernels[i]);
  const shareOf = (i: number) => matrix[i].mass / (MASS * (1 - kf));
  let worst = Infinity, steps = 0;
  for (steps = 0; steps < 4000000 && worst > 1e-9; steps++) {
    const rates = op.computeRates(state);
    worst = 0;
    for (let i = 0; i < n; i++) {
      const d = (rates.thermalNodes.get(matrix[i].id)?.dTemperature ?? 0) +
        decayW * shareOf(i) / nodeHeatCapacity(matrix[i]);
      matrix[i].temperature += d * 2.0;
      kernels[i].temperature = matrix[i].temperature;
      worst = Math.max(worst, Math.abs(d));
    }
  }
  op.computeRates(state);
  const d = getPebbleHeapDiagnostics().get(matrix[0].id)!;
  const temps = matrix.map(m => m.temperature);
  return {
    n, temps, peak: Math.max(...temps), surface: temps[n - 1],
    conduction: d.conductionOut, draught: d.draughtOut,
    surfaceConvectionOut: d.surfaceConvectionOut,
    surfaceRadiationOut: d.surfaceRadiationOut,
    sinkT: d.radiationSinkTemperature, velocity: d.draughtVelocity,
    rayleigh: d.rayleighDarcy,
    lambda: heapOxidantDecayLength(matrix[n - 1], state),
    roomT: region.fluid.temperature,
    residual: worst * Math.max(...matrix.map((_, i) => capOf(i))),
    steps,
  };
}

const DECAY = 400e3;
const runs = [2, 4, 8, 16].map(n => relax(n, DECAY));
simulationConfig.heapShellCount = 8;   // restore the shipped value

console.log(`  ${(MASS / 1000).toFixed(0)} t, ${(DECAY / 1e3).toFixed(0)} kW decay, ` +
  `room ${(runs[0].roomT - 273.15).toFixed(0)} C\n`);
console.log('     N   peak (C)   surface (C)   peak-surface (K)   change in peak   residual (W)  steps');
console.log('  ' + '-'.repeat(72));
for (let i = 0; i < runs.length; i++) {
  const r = runs[i];
  const delta = i > 0 ? r.peak - runs[i - 1].peak : NaN;
  console.log(`  ${r.n.toString().padStart(4)}   ` +
    `${(r.peak - 273.15).toFixed(1).padStart(8)}   ` +
    `${(r.surface - 273.15).toFixed(1).padStart(11)}   ` +
    `${(r.peak - r.surface).toFixed(1).padStart(16)}   ` +
    `${Number.isNaN(delta) ? '-'.padStart(14) : (delta >= 0 ? '+' : '') + delta.toFixed(2) + ' K'}` +
    `  ${r.residual.toExponential(1).padStart(13)}  ${r.steps}`);
}

// Converged in the sense that matters: refining further barely moves the peak.
const last = runs[runs.length - 1], shipped = runs.find(r => r.n === 8)!;
const drift = Math.abs(shipped.peak - last.peak);
check(drift < 15,
  `the shipped ${shipped.n} shells land within ${drift.toFixed(1)} K of the ` +
  `${last.n}-shell answer (${(shipped.peak - 273.15).toFixed(0)} vs ` +
  `${(last.peak - 273.15).toFixed(0)} C)`);
const steps = runs.slice(1).map((r, i) => Math.abs(r.peak - runs[i].peak));
let shrinking = true;
for (let i = 1; i < steps.length; i++) if (steps[i] > steps[i - 1] + 1e-9) shrinking = false;
check(shrinking,
  `each DOUBLING of the shell count moves the peak less than the last ` +
  `(${steps.map(s => s.toFixed(1)).join(' > ')} K)`);
check(runs[0].peak > runs[0].surface,
  'even two shells show the interior hotter than the surface');

// The profile and the routes out, at the shipped resolution.
console.log('\n  At the shipped resolution:');
console.log('    shell    T (C)   conduction out (kW)   draught out (kW)   oxidant reach');
console.log('    ' + '-'.repeat(74));
{
  simulationConfig.heapShellCount = 8;
  const sim = buildSimFromFile('src/presets/xe100-chute.json');
  const state = sim.state;
  const bedNode = [...state.thermalNodes.values()].find(nd => nd.pebbleBed)!;
  const bed = bedNode.pebbleBed!;
  const heap = bed.heaps.reduce((a, b) =>
    state.flowNodes.get(b.regionNodeId)!.fluid.temperature <
    state.flowNodes.get(a.regionNodeId)!.fluid.temperature ? b : a);
  const matrix = heap.shells.map(s => state.thermalNodes.get(s.matrixNodeId)!);
  for (let i = 0; i < shipped.n; i++) matrix[i].temperature = shipped.temps[i];
  const kernels = heap.shells.map(s => state.thermalNodes.get(s.fuelNodeId)!);
  const kf = kernels[0].mass / (matrix[0].mass + kernels[0].mass);
  for (let i = 0; i < shipped.n; i++) {
    const share = heapShellScale(i, shipped.n) ** 3 -
      (i === 0 ? 0 : heapShellScale(i - 1, shipped.n) ** 3);
    matrix[i].mass = MASS * share * (1 - kf);
    kernels[i].mass = MASS * share * kf;
    kernels[i].temperature = matrix[i].temperature;
  }
  const reach: number[] = [];
  for (let i = 0; i < shipped.n; i++) {
    reach.push(heapOxidantReachFraction(matrix[i], state));
    console.log(`    ${(i + 1).toString().padStart(5)}  ` +
      `${(shipped.temps[i] - 273.15).toFixed(0).padStart(7)}  ` +
      `${(shipped.conduction[i] / 1e3).toFixed(1).padStart(20)}  ` +
      `${(shipped.draught[i] / 1e3).toFixed(1).padStart(17)}  ` +
      `${(100 * reach[reach.length - 1]).toFixed(1).padStart(13)}%`);
  }
  const draughtTotal = shipped.draught.reduce((a, b) => a + b, 0);
  console.log(`\n    surface convection + radiation: ${(shipped.surfaceConvectionOut / 1e3).toFixed(1)} kW`);
  console.log(`    draught, all shells:            ${(draughtTotal / 1e3).toFixed(1)} kW`);
  console.log(`    draught ${(1000 * shipped.velocity).toFixed(1)} mm/s superficial, ` +
    `Ra_D ${shipped.rayleigh.toFixed(0)}, oxidant penetration ` +
    `${(100 * shipped.lambda).toFixed(1)} cm`);

  const outTotal = shipped.surfaceConvectionOut + shipped.surfaceRadiationOut + draughtTotal;
  check(Math.abs(outTotal - DECAY) < 0.02 * DECAY,
    `the three routes out account for the decay heat ` +
    `(${(outTotal / 1e3).toFixed(0)} of ${DECAY / 1e3} kW)`);
  // The sink is the ENCLOSURE, not the gas - and in a reactor building the
  // enclosure is a mix of cold concrete and the 260 C vessel standing in it,
  // T^4-weighted. So it is not the gas temperature and there is no reason for
  // it to be below it; what matters is that it is a real solid temperature.
  check(Math.abs(shipped.sinkT - shipped.roomT) > 1,
    `radiation aims at the enclosure, not at the gas ` +
    `(sink ${(shipped.sinkT - 273.15).toFixed(0)} C vs gas ` +
    `${(shipped.roomT - 273.15).toFixed(0)} C)`);
  check(shipped.rayleigh > 40,
    `the pile is above the Horton-Rogers-Lapwood threshold (Ra_D ${shipped.rayleigh.toFixed(0)})`);
  check(reach[shipped.n - 1] > reach[0],
    `the oxidant reaches the surface and not the core ` +
    `(${(100 * reach[shipped.n - 1]).toFixed(0)}% vs ${(100 * reach[0]).toFixed(1)}%)`);
  let reachMono = true;
  for (let i = 1; i < shipped.n; i++) if (reach[i] < reach[i - 1] - 1e-9) reachMono = false;
  check(reachMono, 'oxidant reach rises monotonically outward');

  const summary = pebbleSpillSummary(state, bedNode.id).heaps
    .find(h => h.regionNodeId === heap.regionNodeId)!;
  check(Math.abs(summary.peakTemperature - shipped.peak) < 1e-9 &&
    Math.abs(summary.surfaceTemperature - shipped.surface) < 1e-9,
    'the summary reports the peak and the surface, which a lump could not');
  check(summary.temperature > summary.surfaceTemperature &&
    summary.temperature < summary.peakTemperature,
    'and its mean sits between them');
}

if (failures > 0) {
  throw new Error(`[check-heap-shells] ${failures} check(s) failed`);
}
console.log('\nAll heap shell checks passed\n');
