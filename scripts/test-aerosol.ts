/**
 * The aerosol's size (src/simulation/aerosol.ts) and what it does to it:
 * the log-normal shape factors the kernels are built on, settling against
 * Stokes, clumping against Smoluchowski, and a sealed space against a
 * reference integration of the same two moments.
 *
 *   npx tsx scripts/test-aerosol.ts
 */
import { test, assert, report, buildSimFromPlantJson, run, type Sim } from './lib/sim-harness';
import {
  AEROSOL_DENSITY, AEROSOL_MOL_PER_KG, AEROSOL_SIGMA_G, AEROSOL_SOURCE_DIAMETER,
  BROWNIAN_SHAPE, GRAVITATIONAL_SHAPE, PARTICLES_PER_MOL, aerosolMass, aerosolRates,
  clumped, countMedianDiameter, meanFreePath, settlingVelocity, slipCorrection,
} from '../src/simulation/aerosol';
import { AerosolSizeOperator } from '../src/simulation/operators/aerosol';
import { cloneSimulationState } from '../src/simulation/solver';
import { vaporPropsFor } from '../src/simulation/operators/rate-operators';
import { nodeGasVolume } from '../src/simulation/mixture-properties';
import { GAS_PROPERTIES, mixtureViscosity } from '../src/simulation/gas-properties';

/** kg/mol of the class the tests load their tanks with. Any would do: the
 *  classes share one cloud and settle alike. */
const M_CLASS = GAS_PROPERTIES.Cs.molecularWeight;
import {
  deserializeSimulationState, mapAwareReplacer, mapAwareReviver, serializeSimulationState,
} from '../src/simulation/serialization';
import type { PlantComponent } from '../src/types';

const near = (a: number, b: number, what: string, tol = 1e-6) =>
  assert(Math.abs(a - b) <= tol * Math.max(Math.abs(a), Math.abs(b)),
    `${what}: ${a.toExponential(4)} against ${b.toExponential(4)}`);
const between = (x: number, lo: number, hi: number, what: string) =>
  assert(x >= lo && x <= hi, `${what}: ${x.toExponential(4)}, not ${lo.toExponential(3)} to ${hi.toExponential(3)}`);

/** Average of f(d1,d2) over two independent draws of the assumed log-normal. */
function kernelAverage(f: (d1: number, d2: number) => number, n = 1201): number {
  const s = Math.log(AEROSOL_SIGMA_G), span = 6 * s, h = (2 * span) / (n - 1);
  const x: number[] = [], w: number[] = [];
  let norm = 0;
  for (let i = 0; i < n; i++) {
    const xi = -span + i * h;
    const wi = Math.exp(-(xi * xi) / (2 * s * s)) * (i === 0 || i === n - 1 ? 0.5 : 1) * h;
    x.push(xi); w.push(wi); norm += wi;
  }
  let sum = 0;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) sum += (w[i] / norm) * (w[j] / norm) * f(Math.exp(x[i]), Math.exp(x[j]));
  }
  return sum;
}

test('the kernel shape factors are what averaging over the assumed spread gives', () => {
  // Brownian: <(1/d1 + 1/d2)(d1 + d2)> / 4, which has a closed form
  const brownian = kernelAverage((a, b) => (1 / a + 1 / b) * (a + b)) / 4;
  near(brownian, BROWNIAN_SHAPE, 'Brownian shape factor', 1e-4);
  // Gravitational: <(d1 + d2)^3 |d1 - d2|>, in units of the median diameter
  const gravitational = kernelAverage((a, b) => (a + b) ** 3 * Math.abs(a - b));
  near(gravitational, GRAVITATIONAL_SHAPE, 'gravitational shape factor', 2e-3);
  console.log(`    sigma_g ${AEROSOL_SIGMA_G}: Brownian ${brownian.toFixed(4)}, gravitational ${gravitational.toFixed(2)} d_g^4`);
});

test('mass and number say what size the cloud is', () => {
  const dg = 0.8e-6, particles = 1e14;
  const mass = particles * AEROSOL_DENSITY * (Math.PI / 6) * dg ** 3 * Math.exp(4.5 * Math.log(AEROSOL_SIGMA_G) ** 2);
  near(countMedianDiameter(mass, particles), dg, 'count median diameter back out of the moments');
  // Freshly released aerosol is at the source size
  const perKg = AEROSOL_MOL_PER_KG * PARTICLES_PER_MOL; // particles per kg released
  near(countMedianDiameter(1, perKg), AEROSOL_SOURCE_DIAMETER, 'size of freshly released aerosol');
});

test('settling is Stokes with slip, and the submicron end barely falls', () => {
  const mu = 2e-5, lambda = meanFreePath(400, 2e5, mu, 0.022);
  between(lambda, 0.02e-6, 0.3e-6, 'mean free path in hot steam at 2 bar');
  // Air at 1 bar, 300 K: the textbook 0.066 um
  between(meanFreePath(300, 101325, 1.85e-5, 0.029), 0.060e-6, 0.072e-6, 'mean free path in air');
  between(slipCorrection(0.1e-6, 0.066e-6), 2.7, 3.1, 'slip correction at 0.1 um in air');
  between(slipCorrection(10e-6, 0.066e-6), 1.01, 1.02, 'slip correction at 10 um in air');
  // Stokes, no slip, 10 um water-density particle in air: ~3 mm/s
  const v10 = settlingVelocity(10e-6, 1e-12, 1.85e-5) * 1000 / AEROSOL_DENSITY;
  between(v10, 2.6e-3, 3.2e-3, 'settling of a 10 um drop of water in air, m/s');
  // A factor of 100 in d^2, less the slip that the small one gets and the
  // big one does not: about 30 in a hot vapour space
  const spread = settlingVelocity(1e-6, lambda, mu) / settlingVelocity(0.1e-6, lambda, mu);
  between(spread, 20, 60, 'how much faster a 1 um particle falls than a 0.1 um one');
});

/** A sealed gas-filled tank holding `massKg` of aerosol: 4 m across, 16 m tall. */
function tank(massKg: number, dg = AEROSOL_SOURCE_DIAMETER): Sim {
  const comp = {
    id: 'tnk', type: 'tank', label: 'Tank', position: { x: 0, y: 0 }, rotation: 0, elevation: 2,
    width: 4, height: 16, wallThickness: 0.012, fillLevel: 0, pressureRating: 25,
    fluid: { temperature: 400, pressure: 2e5, phase: 'vapor', quality: 1, flowRate: 0 },
    initialNcg: { N2: 2 },
    ports: [],
  } as unknown as PlantComponent;
  const sim = buildSimFromPlantJson({ components: [['tnk', comp]], connections: [] });
  const node = sim.state.flowNodes.get('tnk')!;
  const particles = massKg / (AEROSOL_DENSITY * (Math.PI / 6) * dg ** 3 *
    Math.exp(4.5 * Math.log(AEROSOL_SIGMA_G) ** 2));
  node.fluid.ncg = { ...node.fluid.ncg!, Cs: massKg / M_CLASS, AeroN: particles / PARTICLES_PER_MOL };
  return sim;
}
const aerosolOf = (s: Sim) => {
  const n = s.state.flowNodes.get('tnk')!;
  return {
    mass: aerosolMass(n.fluid.ncg!), count: n.fluid.ncg!.AeroN,
    down: n.deposited ? aerosolMass(n.deposited) : 0,
  };
};

test('what settles out of a sealed space is what settles out of its own two moments', () => {
  const s = tank(5.2e-3, 1e-6);
  const node0 = s.state.flowNodes.get('tnk')!;
  // Reference: the same two moments, integrated on their own in small steps
  // against the vapour space the plant is standing in at the time - so what
  // is compared is the integration and the booking, not the properties
  let m = aerosolMass(node0.fluid.ncg!), n = node0.fluid.ncg!.AeroN * PARTICLES_PER_MOL;
  const step = 0.5;
  run(s, 1800, step, state => {
    const node = state.flowNodes.get('tnk')!;
    const props = vaporPropsFor(node), V = nodeGasVolume(node);
    const r = aerosolRates(m, n, V, node.volume / node.height!,
      node.fluid.temperature, node.fluid.pressure, props.mu, props.M);
    m -= m * r.massLoss * step;
    n -= n * r.numberLoss * step;
    // ...and the clumping as the plant does it, in closed form over the step
    n = clumped(n / V, r.kernel, step) * V;
  });
  const got = aerosolOf(s);
  console.log(`    1 um, 5.2 g: ${(100 * got.mass / 5.2e-3).toFixed(1)}% still up ` +
    `(${(100 * m / 5.2e-3).toFixed(1)}% said), ` +
    `${(1e6 * countMedianDiameter(got.mass, got.count * PARTICLES_PER_MOL)).toFixed(2)} um now`);
  near(got.mass, m, 'airborne mass after 30 min', 0.02);
  near(got.count * PARTICLES_PER_MOL, n, 'airborne count after 30 min', 0.02);
  near(got.mass + got.down, 5.2e-3, 'nothing lost or made', 1e-9);
});

test('a dense cloud clumps, coarsens and rains out; a thin one lingers', () => {
  const dense = tank(0.52), thin = tank(5.2e-7);
  run(dense, 1800, 0.5); run(thin, 1800, 0.5);
  const size = (s: Sim, initial: number) => {
    const a = aerosolOf(s);
    return {
      left: a.mass / initial,
      dg: countMedianDiameter(a.mass, a.count * PARTICLES_PER_MOL),
    };
  };
  const d = size(dense, 0.52), t = size(thin, 5.2e-7);
  console.log(`    dense: ${(100 * d.left).toFixed(1)}% left at ${(1e6 * d.dg).toFixed(2)} um; ` +
    `thin: ${(100 * t.left).toFixed(1)}% left at ${(1e6 * t.dg).toFixed(3)} um`);
  assert(d.dg > 2.5 * t.dg, `the dense cloud should coarsen: ${1e6 * d.dg} um against ${1e6 * t.dg}`);
  assert(1 - d.left > 3 * (1 - t.left),
    `and clear faster: ${(100 * (1 - d.left)).toFixed(1)}% of it gone against ${(100 * (1 - t.left)).toFixed(1)}%`);
  assert(t.left > 0.8, `a thin cloud of 0.2 um particles should hang about: ${t.left} left`);
  assert(Math.abs(t.dg / AEROSOL_SOURCE_DIAMETER - 1) < 0.1,
    `and stay the size it was released at: ${1e6 * t.dg} um`);
});

test('a cloud in the last of the gas over a full vessel falls out, and no more than there was', () => {
  const perMol = AEROSOL_MOL_PER_KG * M_CLASS, all = 2.6e-4, moles = all / M_CLASS; // kg, mol
  // A third of a mol of nitrogen over 200 t of water: some litres of gas on 12.6 m2 of it
  const sim = tank(0), node = sim.state.flowNodes.get('tnk')!;
  const f = node.fluid;
  f.temperature = 376; f.phase = 'two-phase'; f.quality = 0; f.pressure = 3e5; f.gasVolume = 5e-3;
  f.mass = 956.3 * node.volume; f.internalEnergy = 431e3 * f.mass;
  f.ncg = { ...f.ncg!, N2: 0.3, O2: 0, Cs: moles, AeroN: moles * perMol };
  // Whatever is left of it, down to nothing, is a number
  const op = new AerosolSizeOperator();
  for (let held = moles; held > 1e-24; held /= 3) {
    for (const dt of [1e-6, 1e-3, 1]) {
      const some = cloneSimulationState(sim.state), n = some.flowNodes.get('tnk')!;
      n.fluid.ncg!.Cs = held; n.fluid.ncg!.AeroN = held * perMol;
      op.applyConstraints(some, dt);
      const { Cs, AeroN } = n.fluid.ncg!;
      assert(Cs >= 0 && AeroN >= 0 && isFinite(Cs + AeroN), `${held} mol left ${Cs} mol in ${AeroN} mol of particles after ${dt} s`);
    }
  }
  let most = 0;
  sim.solver.onSubstepComplete = s => { most = Math.max(most, s.flowNodes.get('tnk')!.fluid.ncg!.Cs); };
  run(sim, 5, 0.25);
  const gas = nodeGasVolume(sim.state.flowNodes.get('tnk')!), a = aerosolOf(sim);
  console.log(`    ${(1e3 * gas).toFixed(2)} l of gas; airborne ${a.mass.toExponential(1)} kg of ${all.toExponential(3)}, settled ${a.down.toExponential(3)}, at most ${most.toExponential(2)} mol`);
  assert(gas > 0 && gas < 0.05, `${gas} m3 of gas is not the last of it`);
  assert(most <= moles, `${most} mol airborne out of ${moles}`);
  near(a.mass + a.down, all, 'nothing lost or made', 1e-9);
  // (half-micron particles fall 0.1 to 0.2 mm/s, and sweep 6 to 8 l over 12.6 m2 in some seconds)
  assert(a.mass > 0.02 * all && a.mass < 0.25 * all, `${a.mass} kg of ${all} airborne after 5 s`);
});

test('clumping alone follows Smoluchowski', () => {
  // Small particles in a tall space: settling is negligible over an hour, so
  // the count should follow N0 / (1 + K N0 t / 2) at a kernel that hardly moves
  const s = tank(0.13, 0.1e-6);
  const node = s.state.flowNodes.get('tnk')!;
  const n0 = node.fluid.ncg!.AeroN * PARTICLES_PER_MOL / node.volume;
  const mu = mixtureViscosity(node.fluid.ncg!, node.fluid.temperature);
  const r0 = aerosolRates(aerosolMass(node.fluid.ncg!), node.fluid.ncg!.AeroN * PARTICLES_PER_MOL,
    node.volume, node.volume / node.height!, node.fluid.temperature, node.fluid.pressure, mu, 0.028);
  const K = r0.kernel;
  run(s, 600, 0.5);
  const a = aerosolOf(s);
  const n = a.count * PARTICLES_PER_MOL / node.volume;
  const said = n0 / (1 + K * n0 * 600 / 2);
  console.log(`    0.1 um: ${n.toExponential(3)}/m3 left, ${said.toExponential(3)} by Smoluchowski at the initial kernel`);
  between(n / said, 0.9, 1.25, 'count against the analytic solution');
  between(a.mass / 0.13, 0.97, 1.0, 'clumping must not move any mass');
});

test('the classes share one cloud, and settle in proportion', () => {
  // Three classes in one space in quite different amounts. They are one
  // cloud: the size comes from their total mass, and each loses the same
  // SHARE of itself, whatever share of the cloud it is.
  const s = tank(5.2e-3, 1e-6);
  const n0 = s.state.flowNodes.get('tnk')!;
  const cs = n0.fluid.ncg!.Cs;
  n0.fluid.ncg = { ...n0.fluid.ncg!, Cs: cs * 0.5, I: cs * 0.4, Te: cs * 0.1 };
  const before = { ...n0.fluid.ncg };
  run(s, 1800, 0.5);
  const n = s.state.flowNodes.get('tnk')!;
  const left = (c: 'Cs' | 'I' | 'Te') => n.fluid.ncg![c] / before[c];
  console.log(`    left airborne: Cs ${(100 * left('Cs')).toFixed(2)}%, I ${(100 * left('I')).toFixed(2)}%, ` +
    `Te ${(100 * left('Te')).toFixed(2)}%`);
  between(left('Cs'), 0.2, 0.9, 'some of it settled, not all of it');
  near(left('I'), left('Cs'), 'iodine leaves with the caesium');
  near(left('Te'), left('Cs'), 'and so does tellurium');
  for (const c of ['Cs', 'I', 'Te'] as const) {
    near(n.fluid.ncg![c] + n.deposited![c], before[c], `${c} is all still somewhere`, 1e-9);
  }
  // And the size is the size of the whole cloud, not of any one class
  const dg = countMedianDiameter(aerosolMass(n.fluid.ncg!), n.fluid.ncg!.AeroN * PARTICLES_PER_MOL);
  between(dg, 0.5e-6, 3e-6, 'one size for the lot');
});

test('a save from before the classes comes back as caesium and iodine', () => {
  // The lumped CsI species a save from before this split carries: a mole of
  // it was a mole of caesium iodide, so it must come back as a mole of each
  // class - the same mass, and the particle count that goes with it.
  const s = tank(5.2e-3, 1e-6);
  run(s, 60, 0.5);
  const saved = JSON.parse(JSON.stringify(serializeSimulationState(s.state), mapAwareReplacer),
    mapAwareReviver) as Record<string, unknown>;
  const nodes = saved.flowNodes as Array<[string, any]>;
  const tnk = nodes.find(([id]) => id === 'tnk')![1];
  const moles = tnk.fluid.ncg.Cs, plated = tnk.deposited?.Cs ?? 0;
  delete tnk.fluid.ncg.Cs; delete tnk.fluid.ncg.I; delete tnk.fluid.ncg.Te;
  delete tnk.fluid.ncg.BaSr; delete tnk.fluid.ncg.Ru; delete tnk.fluid.ncg.Ce;
  delete tnk.fluid.ncg.La; delete tnk.fluid.ncg.Ag;
  tnk.fluid.ncg.CsI = moles;
  tnk.depositedCsI = plated;
  delete tnk.deposited;
  // Reading the save mutates what it reads (the migration takes the legacy
  // keys off the node it is building the state from), so anything this test
  // wants to compare against is read out of it first.
  const losses: string[] = [];
  const back = deserializeSimulationState(saved, m => losses.push(m));
  const node = back.flowNodes.get('tnk')!;
  near(node.fluid.ncg!.Cs, moles, 'caesium back out of the lump');
  near(node.fluid.ncg!.I, moles, 'iodine back out of the lump');
  assert(!('CsI' in node.fluid.ncg!), 'the lumped species is gone');
  assert(plated > 0, 'the tank should have plated something out in its first minute');
  near(node.deposited!.Cs, plated, 'what had plated out came back too');
  near(node.deposited!.I, plated, 'as both its classes');
  assert(losses.length === 0, `nothing should be reported lost: ${losses.join('; ')}`);
});

report('aerosol');
