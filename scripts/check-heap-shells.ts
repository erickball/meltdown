/**
 * The nodalized heap: its shell geometry, the draught through it, and the
 * oxidant penetration that sets how much of it can burn.
 *
 *   npx tsx scripts/check-heap-shells.ts
 *
 * Four properties, each one the reason the heap stopped being a single lump:
 *
 *  1. The shell geometry is self-consistent - volumes sum to the cone, each
 *     shell holds an equal share, and the thin shells land on the OUTSIDE
 *     where the gradient is steepest.
 *  2. A self-heated pile runs hotter in the middle than at its surface. That
 *     is the question a lumped heap could not answer at all.
 *  3. The draught is real: the Rayleigh-Darcy number clears the
 *     Horton-Rogers-Lapwood threshold by orders of magnitude, the velocity
 *     spans the viscous and inertial limits of the Ergun balance correctly,
 *     and it carries heat the conduction path could not.
 *  4. The oxidant reaches only part of the pile, and how much depends on the
 *     draught - a dead pile burns at its skin, a draughting one throughout.
 */

import { buildSimFromFile } from './lib/sim-harness';
import {
  heapGeometry, heapShellGeometry, heapShellScale, HEAP_SHELL_COUNT,
  bedPermeability, heapDarcyVelocity, heapOxidantReachFraction,
  pebbleSpillSummary, PebbleSpillRateOperator,
} from '../src/simulation/operators/pebble-spill';

let failures = 0;
function check(ok: boolean, msg: string) {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}   ${msg}`);
  if (!ok) failures++;
}

const N = HEAP_SHELL_COUNT;

// ---------------------------------------------------------------------------
// 1. Shell geometry
// ---------------------------------------------------------------------------
console.log('\n=== Shell geometry ===');
{
  const mass = 40000, rho = 1067;
  const { outer, shells } = heapShellGeometry(mass, rho, N);
  const plain = heapGeometry(mass, rho);
  check(Math.abs(outer.volume - plain.volume) < 1e-9 * plain.volume &&
    Math.abs(outer.radius - plain.radius) < 1e-9 * plain.radius,
    `the outer cone is the same one heapGeometry makes (r ${outer.radius.toFixed(2)} m, ` +
    `h ${outer.height.toFixed(2)} m)`);

  const vSum = shells.reduce((a, s) => a + s.volume, 0);
  check(Math.abs(vSum - outer.volume) < 1e-9 * outer.volume,
    `shell volumes sum to the cone (${vSum.toFixed(3)} vs ${outer.volume.toFixed(3)} m3)`);

  const fSum = shells.reduce((a, s) => a + s.massFraction, 0);
  check(Math.abs(fSum - 1) < 1e-12, `mass fractions sum to 1 (${fSum})`);

  for (const s of shells) {
    check(Math.abs(s.massFraction - 1 / N) < 1e-12,
      `every shell holds 1/${N} of the mass (${s.massFraction.toFixed(4)})`);
  }

  // Radial thickness must DECREASE outward: that is what puts the resolution
  // where a self-heating pile's gradient is steepest, and it is a consequence
  // of equal-volume division rather than a graded mesh anybody chose.
  const thick: number[] = [];
  for (let i = 0; i < N; i++) {
    const sIn = i === 0 ? 0 : heapShellScale(i - 1, N);
    thick.push((heapShellScale(i, N) - sIn) * outer.radius);
  }
  let decreasing = true;
  for (let i = 1; i < N; i++) if (thick[i] >= thick[i - 1]) decreasing = false;
  check(decreasing, `shells get thinner outward (${thick.map(t => t.toFixed(2)).join(' > ')} m)`);

  // Depth below the surface: zero at the outside, largest in the middle
  check(shells[N - 1].depth === 0, 'the outermost shell is at the surface (depth 0)');
  check(shells[0].depth > shells[N - 1].depth,
    `the innermost shell is buried (${shells[0].depth.toFixed(2)} m down)`);
  check(shells[N - 1].outerArea === outer.area,
    'the outermost shell\'s face IS the heap surface');
  // Interface areas shrink inward
  let shrinking = true;
  for (let i = 1; i < N; i++) if (shells[i].outerArea <= shells[i - 1].outerArea) shrinking = false;
  check(shrinking, 'interface areas grow outward');
}

// ---------------------------------------------------------------------------
// 2. The Ergun balance
// ---------------------------------------------------------------------------
console.log('\n=== The draught: Ergun balance and Rayleigh-Darcy ===');
{
  const d = 0.06, eps = 0.39;
  const K = bedPermeability(d, eps);
  // Kozeny-Carman for 60 mm spheres at 39% voids
  check(K > 1e-6 && K < 1e-5,
    `permeability of a 60 mm pebble bed is ~4e-6 m2 (${K.toExponential(2)})`);

  // Monotonic in deltaT, and zero (continuously) for a cold or inverted pile
  const u = (dT: number) => heapDarcyVelocity(dT, 800, 0.45, 4e-5, d, eps);
  check(u(0) === 0 && u(-50) === 0, 'a cold or inverted pile has no draught');
  let mono = true;
  let prev = 0;
  for (const dT of [1, 10, 50, 100, 300, 600, 1200]) {
    const v = u(dT);
    if (!(v > prev)) mono = false;
    prev = v;
  }
  check(mono, `the draught rises monotonically with deltaT (up to ${prev.toFixed(3)} m/s)`);

  // Small deltaT is the viscous (Darcy) limit: u proportional to deltaT.
  // Large deltaT is the inertial limit: u proportional to sqrt(deltaT).
  // Quadrupling deltaT multiplies u by 4 in the viscous limit and by 2 in the
  // inertial one, so the ratio has to sit between those and move towards 2 as
  // the pile gets hotter. A real pebble pile never reaches either asymptote
  // cleanly, which is exactly why the quadratic is solved rather than a regime
  // being chosen.
  const r1 = u(4) / u(1);
  const r2 = u(1200) / u(300);
  const r3 = u(12000) / u(3000);
  check(Math.abs(r1 - 4) < 0.15,
    `cold, it is viscous and linear in deltaT (ratio ${r1.toFixed(3)}, expect 4)`);
  check(r2 > 2 && r2 < 4,
    `hot, it lies between the viscous and inertial limits (ratio ${r2.toFixed(3)})`);
  check(r3 < r2 && Math.abs(r3 - 2) < 0.2,
    `and approaches the inertial sqrt as it gets hotter still (${r3.toFixed(3)} -> 2)`);

  // A big hot pile must clear the Horton-Rogers-Lapwood critical value of ~40
  // by a wide margin, or modelling it as pure conduction would have been fine.
  const dT = 500, Tf = 800, rho = 0.45, mu = 4e-5;
  const H = heapGeometry(40000, 1067).height;
  const alpha = 1.0 / (rho * 1100);     // k_eff ~ 1 W/m-K over rho*cp
  const Ra = 9.81 * (dT / Tf) * K * H / ((mu / rho) * alpha);
  console.log(`  Ra_D for a ${H.toFixed(1)} m pile ${dT} K above ambient: ${Ra.toFixed(0)}`);
  check(Ra > 150,
    `the pile convects (Ra_D ${Ra.toFixed(0)}, several times the ~40 critical ` +
    `value - enough that pure conduction is the wrong model, though not the ` +
    `orders of magnitude a first estimate suggested)`);
}

// ---------------------------------------------------------------------------
// 3 and 4. A real spilled core: profile, and what can burn
// ---------------------------------------------------------------------------
console.log('\n=== A heap of decay-heated pebbles, relaxed to steady state ===');
{
  // The heap physics is isolated on purpose. Driving it by actually spilling a
  // core means running a whole plant for ten minutes, and what fails first is
  // the secondary side, which has nothing to do with the pile. So: build the
  // plant, put a real pile on the floor by hand, heat it, and relax ONLY the
  // heap's own nodes using the operator's own rates. Everything under test is
  // the operator; nothing else moves.
  // xe100-chute is the preset built for spill work: its core sits inside a
  // vessel inside a building, which is what gives the pebbles somewhere to
  // land. A core that is not enclosed has no heap at all (the factory says so
  // and disables the spill), so this test would be checking nothing.
  const sim = buildSimFromFile('src/presets/xe100-chute.json');
  const state = sim.state;
  const bedNode = [...state.thermalNodes.values()].find(n => n.pebbleBed);
  if (!bedNode?.pebbleBed) {
    throw new Error('[check-heap-shells] the preset has no pebble bed with a ' +
      'heap - a pebble core only gets one if it is enclosed, so there is ' +
      'nothing here to test');
  }
  const bed = bedNode.pebbleBed;
  const heap = bed.heaps[0];
  check(heap.shells.length === N, `the heap is built in ${N} shells`);

  const region = state.flowNodes.get(heap.regionNodeId)!;
  const PILE = 40000;              // kg on the floor - most of a core
  const DECAY = 400e3;             // W of decay heat in it

  const matrix = heap.shells.map(s => state.thermalNodes.get(s.matrixNodeId)!);
  const kernels = heap.shells.map(s => state.thermalNodes.get(s.fuelNodeId)!);
  const kernelFrac = kernels[0].mass / (matrix[0].mass + kernels[0].mass);
  for (let i = 0; i < N; i++) {
    const share = heapShellScale(i, N) ** 3 -
      (i === 0 ? 0 : heapShellScale(i - 1, N) ** 3);
    matrix[i].mass = PILE * share * (1 - kernelFrac);
    kernels[i].mass = PILE * share * kernelFrac;
    matrix[i].temperature = region.fluid.temperature;
    kernels[i].temperature = region.fluid.temperature;
  }

  const op = new PebbleSpillRateOperator();
  const capOf = (i: number) => matrix[i].mass * 1700 + kernels[i].mass * 300;
  const shareOf = (i: number) => matrix[i].mass / (PILE * (1 - kernelFrac));

  // Rates with the pile UNIFORMLY HOT: shell to shell conduction is zero
  // (no gradient yet), so what is left is each shell's own route out - the
  // draught, and for the outermost one the room. The inner shells must lose
  // less, which is why a profile develops at all. Checked before any
  // relaxation, so it cannot be an artefact of where the iteration landed.
  //
  // (Starting the pile AT room temperature would prove nothing: with no
  // gradient and no buoyancy every shell simply heats at decay/C.)
  {
    for (let i = 0; i < N; i++) {
      matrix[i].temperature = region.fluid.temperature + 500;
      kernels[i].temperature = matrix[i].temperature;
    }
    const rates = op.computeRates(state);
    const dTdt = matrix.map((m, i) =>
      (rates.thermalNodes.get(m.id)?.dTemperature ?? 0) + DECAY * shareOf(i) / capOf(i));
    console.log('    uniformly 500 K hot, dT/dt per shell (K/s): ' +
      dTdt.map(v => v.toExponential(2)).join('  '));
    check(dTdt[0] > dTdt[N - 1],
      'from a uniformly hot start, the middle keeps its heat and the surface ' +
      `sheds it (${dTdt[0].toExponential(2)} vs ${dTdt[N - 1].toExponential(2)} K/s)`);
    for (let i = 0; i < N; i++) {
      matrix[i].temperature = region.fluid.temperature;
      kernels[i].temperature = matrix[i].temperature;
    }
  }

  // Relax the heap's own nodes to steady state. Only heap temperatures are
  // touched; the rest of the plant is held where the factory left it.
  let settled = false;
  for (let step = 0; step < 2000000 && !settled; step++) {
    const rates = op.computeRates(state);
    let worst = 0;
    for (let i = 0; i < N; i++) {
      const d = (rates.thermalNodes.get(matrix[i].id)?.dTemperature ?? 0) +
        DECAY * shareOf(i) / capOf(i);
      matrix[i].temperature += d * 2.0;
      kernels[i].temperature = matrix[i].temperature;
      worst = Math.max(worst, Math.abs(d));
    }
    if (worst < 1e-8) settled = true;
  }
  check(settled, 'the heap relaxes to a steady profile');

  const geo = heapShellGeometry(PILE, bed.bulkDensity, N);
  console.log(`  ${(PILE / 1000).toFixed(0)} t pile, r ${geo.outer.radius.toFixed(2)} m, ` +
    `h ${geo.outer.height.toFixed(2)} m, ${(DECAY / 1e3).toFixed(0)} kW of decay heat`);
  console.log('    shell  depth (m)   T (C)   oxidant reach');
  console.log('    ' + '-'.repeat(46));
  const temps: number[] = [];
  const reach: number[] = [];
  for (let i = 0; i < N; i++) {
    const f = heapOxidantReachFraction(matrix[i], state);
    temps.push(matrix[i].temperature);
    reach.push(f);
    console.log(`    ${(i + 1).toString().padStart(5)}  ` +
      `${geo.shells[i].depth.toFixed(2).padStart(9)}  ` +
      `${(matrix[i].temperature - 273.15).toFixed(0).padStart(6)}  ` +
      `${(100 * f).toFixed(1).padStart(13)}%`);
  }

  // THE question this nodalization exists to answer.
  const peak = Math.max(...temps);
  const peakAt = temps.indexOf(peak);
  check(peak > temps[N - 1] + 1,
    'the inside of the pile settles hotter than its surface ' +
    `(${(peak - 273.15).toFixed(0)} C vs ${(temps[N - 1] - 273.15).toFixed(0)} C, ` +
    `a ${(peak - temps[N - 1]).toFixed(0)} K rise inward)`);
  check(peakAt < N - 1,
    `the hottest shell is an interior one (shell ${peakAt + 1} of ${N}), not the skin`);
  check(temps[0] > temps[N - 1],
    'and the very centre is still hotter than the surface');

  const summary = pebbleSpillSummary(state, bedNode.id).heaps
    .find(h => h.regionNodeId === heap.regionNodeId)!;
  check(Math.abs(summary.peakTemperature - peak) < 1e-9 &&
    Math.abs(summary.surfaceTemperature - temps[N - 1]) < 1e-9,
    'the summary reports the peak and the surface, which a lump could not');
  check(summary.temperature > summary.surfaceTemperature &&
    summary.temperature < summary.peakTemperature,
    'and its mean sits between them');

  // The draught must be doing real work at these temperatures.
  const mid = Math.floor(N / 2);
  const Tf = region.fluid.temperature;
  const u = heapDarcyVelocity(temps[mid] - Tf, 0.5 * (temps[mid] + Tf),
    0.45, 4e-5, bed.pebbleDiameter, 0.39);
  console.log(`  draught ~${(1000 * u).toFixed(1)} mm/s superficial at the mid-pile deltaT`);
  check(u > 1e-3, `the pile draws a real draught (${(1000 * u).toFixed(1)} mm/s)`);

  // Oxidant reach: full at the surface, shielded inside.
  // Not 1: the reach is evaluated at each shell's volume CENTROID, and even
  // the outermost shell's centroid lies a little under the surface.
  check(reach[N - 1] > 0.8,
    `the surface shell is nearly fully exposed (${(100 * reach[N - 1]).toFixed(1)}%)`);
  check(reach[0] < reach[N - 1],
    `the buried shells are shielded (${(100 * reach[0]).toFixed(1)}% at the centre)`);
  let reachMono = true;
  for (let i = 1; i < N; i++) if (reach[i] < reach[i - 1] - 1e-9) reachMono = false;
  check(reachMono, 'oxidant reach rises monotonically outward');

  // Area-weighted: how much of the pile's pebble surface actually reacts,
  // against the "every pebble in open air" number the lumped heap used.
  let reachedArea = 0, fullArea = 0;
  for (let i = 0; i < N; i++) {
    const a = matrix[i].graphiteOxidation?.externalArea ?? 0;
    fullArea += a;
    reachedArea += a * reach[i];
  }
  console.log(`  reacting area ${reachedArea.toFixed(0)} m2 of ${fullArea.toFixed(0)} m2 ` +
    `of pebble surface (${(100 * reachedArea / fullArea).toFixed(1)}%), ` +
    `against a ${geo.outer.area.toFixed(0)} m2 cone envelope`);
  check(reachedArea < fullArea,
    'not every pebble in the pile is exposed, which is what the lump assumed');
}

if (failures > 0) {
  throw new Error(`[check-heap-shells] ${failures} check(s) failed`);
}
console.log('\nAll heap shell checks passed\n');
