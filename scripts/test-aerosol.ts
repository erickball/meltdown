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
  AEROSOL_DENSITY, AEROSOL_MOL_PER_MOL_CSI, AEROSOL_SIGMA_G, AEROSOL_SOURCE_DIAMETER,
  BROWNIAN_SHAPE, GRAVITATIONAL_SHAPE, M_CSI, PARTICLES_PER_MOL, aerosolRates,
  clumped, countMedianDiameter, meanFreePath, settlingVelocity, slipCorrection,
} from '../src/simulation/aerosol';
import { AerosolSizeOperator } from '../src/simulation/operators/aerosol';
import { cloneSimulationState } from '../src/simulation/solver';
import { vaporPropsFor } from '../src/simulation/operators/rate-operators';
import { nodeGasVolume } from '../src/simulation/mixture-properties';
import { mixtureViscosity } from '../src/simulation/gas-properties';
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
  const perMol = AEROSOL_MOL_PER_MOL_CSI * PARTICLES_PER_MOL; // particles per mol of CsI
  near(countMedianDiameter(M_CSI, perMol), AEROSOL_SOURCE_DIAMETER, 'size of freshly released aerosol');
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

/** A sealed gas-filled tank holding aerosol: 4 m across, 16 m tall. */
function tank(molCsI: number, dg = AEROSOL_SOURCE_DIAMETER): Sim {
  const comp = {
    id: 'tnk', type: 'tank', label: 'Tank', position: { x: 0, y: 0 }, rotation: 0, elevation: 2,
    width: 4, height: 16, wallThickness: 0.012, fillLevel: 0, pressureRating: 25,
    fluid: { temperature: 400, pressure: 2e5, phase: 'vapor', quality: 1, flowRate: 0 },
    initialNcg: { N2: 2 },
    ports: [],
  } as unknown as PlantComponent;
  const sim = buildSimFromPlantJson({ components: [['tnk', comp]], connections: [] });
  const node = sim.state.flowNodes.get('tnk')!;
  const particles = (molCsI * M_CSI) / (AEROSOL_DENSITY * (Math.PI / 6) * dg ** 3 *
    Math.exp(4.5 * Math.log(AEROSOL_SIGMA_G) ** 2));
  node.fluid.ncg = { ...node.fluid.ncg!, CsI: molCsI, AeroN: particles / PARTICLES_PER_MOL };
  return sim;
}
const aerosolOf = (s: Sim) => {
  const n = s.state.flowNodes.get('tnk')!;
  return { mass: n.fluid.ncg!.CsI, count: n.fluid.ncg!.AeroN, down: n.depositedCsI ?? 0 };
};

test('what settles out of a sealed space is what settles out of its own two moments', () => {
  const s = tank(0.02, 1e-6);
  const node0 = s.state.flowNodes.get('tnk')!;
  // Reference: the same two moments, integrated on their own in small steps
  // against the vapour space the plant is standing in at the time - so what
  // is compared is the integration and the booking, not the properties
  let m = node0.fluid.ncg!.CsI * M_CSI, n = node0.fluid.ncg!.AeroN * PARTICLES_PER_MOL;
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
  console.log(`    1 um, 0.02 mol: ${(100 * got.mass / 0.02).toFixed(1)}% still up ` +
    `(${(100 * m / (0.02 * M_CSI)).toFixed(1)}% said), ${(1e6 * countMedianDiameter(got.mass * M_CSI, got.count * PARTICLES_PER_MOL)).toFixed(2)} um now`);
  near(got.mass * M_CSI, m, 'airborne mass after 30 min', 0.02);
  near(got.count * PARTICLES_PER_MOL, n, 'airborne count after 30 min', 0.02);
  near(got.mass + got.down, 0.02, 'nothing lost or made', 1e-9);
});

test('a dense cloud clumps, coarsens and rains out; a thin one lingers', () => {
  const dense = tank(2), thin = tank(2e-6);
  run(dense, 1800, 0.5); run(thin, 1800, 0.5);
  const size = (s: Sim, initial: number) => {
    const a = aerosolOf(s);
    return {
      left: a.mass / initial,
      dg: countMedianDiameter(a.mass * M_CSI, a.count * PARTICLES_PER_MOL),
    };
  };
  const d = size(dense, 2), t = size(thin, 2e-6);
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
  // A third of a mol of nitrogen over 200 t of water: some litres of gas on 12.6 m2 of it
  const sim = tank(0), node = sim.state.flowNodes.get('tnk')!;
  const f = node.fluid;
  f.temperature = 376; f.phase = 'two-phase'; f.quality = 0; f.pressure = 3e5; f.gasVolume = 5e-3;
  f.mass = 956.3 * node.volume; f.internalEnergy = 431e3 * f.mass;
  f.ncg = { ...f.ncg!, N2: 0.3, O2: 0, CsI: 1e-3, AeroN: 1e-3 * AEROSOL_MOL_PER_MOL_CSI };
  // Whatever is left of it, down to nothing, is a number
  const op = new AerosolSizeOperator();
  for (let held = 1e-3; held > 1e-24; held /= 3) {
    for (const dt of [1e-6, 1e-3, 1]) {
      const some = cloneSimulationState(sim.state), n = some.flowNodes.get('tnk')!;
      n.fluid.ncg!.CsI = held; n.fluid.ncg!.AeroN = held * AEROSOL_MOL_PER_MOL_CSI;
      op.applyConstraints(some, dt);
      const { CsI, AeroN } = n.fluid.ncg!;
      assert(CsI >= 0 && AeroN >= 0 && isFinite(CsI + AeroN), `${held} mol left ${CsI} mol in ${AeroN} mol of particles after ${dt} s`);
    }
  }
  let most = 0;
  sim.solver.onSubstepComplete = s => { most = Math.max(most, s.flowNodes.get('tnk')!.fluid.ncg!.CsI); };
  run(sim, 5, 0.25);
  const gas = nodeGasVolume(sim.state.flowNodes.get('tnk')!), a = aerosolOf(sim);
  console.log(`    ${(1e3 * gas).toFixed(2)} l of gas; airborne ${a.mass.toExponential(1)} mol, settled ${a.down.toExponential(3)}, at most ${most.toExponential(2)}`);
  assert(gas > 0 && gas < 0.05, `${gas} m3 of gas is not the last of it`);
  assert(most <= 1e-3, `${most} mol airborne out of 0.001`);
  near(a.mass + a.down, 1e-3, 'nothing lost or made', 1e-9);
  assert(a.mass < 1e-4, `${a.mass} mol still airborne after 5 s`);
});

test('clumping alone follows Smoluchowski', () => {
  // Small particles in a tall space: settling is negligible over an hour, so
  // the count should follow N0 / (1 + K N0 t / 2) at a kernel that hardly moves
  const s = tank(0.5, 0.1e-6);
  const node = s.state.flowNodes.get('tnk')!;
  const n0 = node.fluid.ncg!.AeroN * PARTICLES_PER_MOL / node.volume;
  const mu = mixtureViscosity(node.fluid.ncg!, node.fluid.temperature);
  const r0 = aerosolRates(node.fluid.ncg!.CsI * M_CSI, node.fluid.ncg!.AeroN * PARTICLES_PER_MOL,
    node.volume, node.volume / node.height!, node.fluid.temperature, node.fluid.pressure, mu, 0.028);
  const K = r0.kernel;
  run(s, 600, 0.5);
  const a = aerosolOf(s);
  const n = a.count * PARTICLES_PER_MOL / node.volume;
  const said = n0 / (1 + K * n0 * 600 / 2);
  console.log(`    0.1 um: ${n.toExponential(3)}/m3 left, ${said.toExponential(3)} by Smoluchowski at the initial kernel`);
  between(n / said, 0.9, 1.25, 'count against the analytic solution');
  between(a.mass / 0.5, 0.97, 1.0, 'clumping must not move any mass');
});

report('aerosol');
