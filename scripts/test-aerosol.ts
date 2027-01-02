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
  BROWNIAN_SHAPE, GRAVITATIONAL_SHAPE, PARTICLES_PER_MOL, PARTICLE_CONDUCTIVITY,
  TALBOT_CM, TALBOT_CS, aerosolMass, aerosolRates,
  clumped, countMedianDiameter, diffusiophoreticVelocity, dropCollectionEfficiency,
  dropTerminalVelocity, MASS_MEDIAN_FACTOR, meanFreePath, ncgMolecule, scatteringKernel,
  settlingVelocity, slipCorrection, sprayRemovalRate, thermophoreticVelocity,
  type SprayFlux, type WallFluxes,
  bubbleDiameter, bubbleRiseVelocity, bubbleRemovalCoefficient, bubbleDepositionVelocities,
  poolScrubbedFraction, type PoolVent,
} from '../src/simulation/aerosol';
import { AerosolSizeOperator } from '../src/simulation/operators/aerosol';
import { cloneSimulationState } from '../src/simulation/solver';
import { coldWallFluxes, makeConvectionNodeProps, vaporPropsFor } from '../src/simulation/operators/rate-operators';
import { R_GAS } from '../src/simulation/gas-properties';
import { nodeGasVolume } from '../src/simulation/mixture-properties';
import { GAS_PROPERTIES, mixtureViscosity } from '../src/simulation/gas-properties';

/** kg/mol of the class the tests load their tanks with. Any would do: the
 *  classes share one cloud and settle alike. */
const M_CLASS = GAS_PROPERTIES.Cs.molecularWeight;
import {
  deserializeSimulationState, mapAwareReplacer, mapAwareReviver, serializeSimulationState,
} from '../src/simulation/serialization';
import type { Connection, PlantComponent } from '../src/types';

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
/**
 * Holds the tank's wall at the gas temperature. A wall the gas is losing heat
 * to deposits aerosol thermophoretically, and condenses steam onto itself
 * besides, which is the point of the phoresis tests further down - and a
 * confound in the ones about settling, which want a tank where falling is
 * the only way out.
 */
const adiabatic = (state: { thermalNodes: Map<string, { temperature: number }>;
  flowNodes: Map<string, { fluid: { temperature: number } }> }): void => {
  state.thermalNodes.get('tnk-wall')!.temperature = state.flowNodes.get('tnk')!.fluid.temperature;
};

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
    adiabatic(state);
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
  run(dense, 1800, 0.5, adiabatic); run(thin, 1800, 0.5, adiabatic);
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
  // Three mols of nitrogen over 200 t of water: some litres of gas on 12.6 m2 of it
  const sim = tank(0), node = sim.state.flowNodes.get('tnk')!;
  const f = node.fluid;
  f.temperature = 376; f.phase = 'two-phase'; f.quality = 0; f.pressure = 3e5; f.gasVolume = 5e-3;
  f.mass = 956 * node.volume; f.internalEnergy = 431e3 * f.mass;
  f.ncg = { ...f.ncg!, N2: 3, O2: 0, Cs: 1e-3 / M_CLASS, AeroN: 1e-3 * AEROSOL_MOL_PER_KG };
  // Whatever is left of it, down to nothing, is a number
  const op = new AerosolSizeOperator();
  for (let held = 1e-3; held > 1e-24; held /= 3) {
    for (const dt of [1e-6, 1e-3, 1]) {
      const some = cloneSimulationState(sim.state), n = some.flowNodes.get('tnk')!;
      n.fluid.ncg!.Cs = held / M_CLASS; n.fluid.ncg!.AeroN = held * AEROSOL_MOL_PER_KG;
      op.applyConstraints(some, dt);
      const { Cs, AeroN } = n.fluid.ncg!;
      assert(Cs >= 0 && AeroN >= 0 && isFinite(Cs + AeroN), `${held} kg left ${Cs} mol in ${AeroN} mol of particles after ${dt} s`);
    }
  }
  let most = 0;
  sim.solver.onSubstepComplete = s => { most = Math.max(most, aerosolMass(s.flowNodes.get('tnk')!.fluid.ncg!)); };
  run(sim, 40, 0.5);
  const gas = nodeGasVolume(sim.state.flowNodes.get('tnk')!), a = aerosolOf(sim);
  console.log(`    ${(1e3 * gas).toFixed(2)} l of gas; airborne ${a.mass.toExponential(1)} kg, settled ${a.down.toExponential(3)}, at most ${most.toExponential(2)}`);
  assert(sim.state.flowNodes.get('tnk')!.fluid.phase === 'two-phase', 'the tank is full');
  assert(gas > 0 && gas < 0.05, `${gas} m3 of gas is not the last of it`);
  assert(most <= 1e-3 * (1 + 1e-9), `${most} kg airborne out of 0.001`);
  near(a.mass + a.down, 1e-3, 'nothing lost or made', 1e-9);
  assert(a.mass < 2e-4, `${a.mass} kg still airborne after 40 s`);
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
  run(s, 1800, 0.5, adiabatic);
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

// ---------------------------------------------------------------------------
// Phoresis: what a cold wall and a condensing wall take out of the cloud
// ---------------------------------------------------------------------------

test('thermophoresis is Talbot between its two limits, and it grips what settling cannot', () => {
  const T = 400, P = 3e5, mu = 1.5e-5, rho = 1.8, k = 0.04, M = 0.025;
  const lambda = meanFreePath(T, P, mu, M);
  const flux = 1000; // W/m2 of sensible heat into the wall
  // CONTINUUM limit (Kn -> 0, slip -> 1): 2 C_s nu r/(1 + 2r) grad(ln T),
  // with r = k_gas/k_particle. Approached from a particle much bigger than
  // the mean free path.
  const r = k / PARTICLE_CONDUCTIVITY;
  const continuum = 2 * TALBOT_CS * (mu / rho) * r / (1 + 2 * r) * flux / (k * T);
  near(thermophoreticVelocity(1e-2, lambda, mu, rho, k, T, flux), continuum,
    'a big enough particle is at the continuum limit', 1e-3);
  // FREE-MOLECULAR limit (Kn -> inf): the Knudsen terms dominate top and
  // bottom and the slip correction grows as (1.257 + 0.4) Kn, leaving
  // 2 C_s (1.657/(6 C_m)) nu grad(ln T) - no particle conductivity at all,
  // because no gradient holds up across a particle that small.
  const molecular = 2 * TALBOT_CS * (1.657 / (6 * TALBOT_CM)) * (mu / rho) * flux / (k * T);
  near(thermophoreticVelocity(1e-10, lambda, mu, rho, k, T, flux), molecular,
    'a nanometre particle is at the free-molecular limit', 2e-3);
  // It is linear in the heat the wall is taking, which is what lets the
  // operator hand it a whole node's worth at once
  near(thermophoreticVelocity(1e-6, lambda, mu, rho, k, T, 2 * flux),
    2 * thermophoreticVelocity(1e-6, lambda, mu, rho, k, T, flux), 'linear in the flux');
  // And the point of it: below a micron it beats settling, above it loses.
  const beats = (d: number) => thermophoreticVelocity(d, lambda, mu, rho, k, T, flux) /
    settlingVelocity(d, lambda, mu);
  console.log(`    thermophoresis over settling at 1 kW/m2: ` +
    [0.1e-6, 0.3e-6, 1e-6, 3e-6].map(d => `${(1e6 * d).toFixed(1)}um ${beats(d).toFixed(1)}x`).join(', '));
  between(beats(0.1e-6), 20, 300, '0.1 um is carried by the gradient, not by gravity');
  between(beats(3e-6), 0.01, 0.2, '3 um falls faster than it creeps');
});

test('the scattering kernel turns the Stefan flow up in hydrogen and down in xenon', () => {
  const lambda = 0.03e-6;
  const of = (comp: Record<string, number>) => {
    const m = ncgMolecule(comp as never);
    return scatteringKernel(m.mass, m.diameter);
  };
  // Waldmann and Schmitt's empirical kernel: steam is LIGHTER than air, so
  // the drift is slightly under the Stefan flow; lighter than nothing else
  // a containment holds, so hydrogen nearly doubles it.
  const air = of({ N2: 0.79, O2: 0.21 }), h2 = of({ H2: 1 }), xe = of({ Xe: 1 });
  console.log(`    sigma12: air ${air.toFixed(3)}, hydrogen ${h2.toFixed(3)}, xenon ${xe.toFixed(3)}`);
  between(air, -0.10, 0.0, 'steam/air kernel');
  between(h2, 0.6, 0.95, 'steam/hydrogen kernel');
  between(xe, -0.65, -0.35, 'steam/xenon kernel');
  // Against a Stefan flow of 1, at 80% non-condensable
  const factor = (s12: number, d: number) => diffusiophoreticVelocity(1, 0.8, s12, d, lambda);
  between(factor(air, 0.3e-6), 0.9, 1.0, 'in air it is all but the Stefan flow itself');
  between(factor(h2, 0.3e-6), 1.5, 2.0, 'in hydrogen it is nearly twice it');
  assert(factor(xe, 0.3e-6) < 0.7, 'in xenon the back-diffusion eats most of it');
});

test('a condensing wall sweeps the gas it swallows, and a reversed drift deposits nothing', () => {
  const T = 400, P = 3e5, mu = 1.5e-5, M = 0.025, V = 1000;
  const walls: WallFluxes = {
    sensible: 0, condensing: 10, kGas: 0.04, rhoGas: 1.8,
    xNcg: 0, mNcg: 1e-26, sigmaNcg: 3e-10,
  };
  // Pure steam: the composition factor is exactly 1 (there is no
  // non-condensable to diffuse back out), so what the cloud loses per second
  // is exactly the share of the room's volume that condenses away.
  const dry = aerosolRates(1e-3, 1e12, V, 20, T, P, mu, M);
  const wet = aerosolRates(1e-3, 1e12, V, 20, T, P, mu, M, walls);
  const swept = walls.condensing * R_GAS * T / P / V;
  near(wet.massLoss - dry.massLoss, swept, 'the mass goes with the gas', 1e-12);
  near(wet.numberLoss - dry.numberLoss, swept, 'and so does the count', 1e-12);
  console.log(`    10 mol/s condensing out of 1000 m3 sweeps ${(swept * 3600).toFixed(2)} volumes/hour`);
  // In a heavy carrier gas the back-diffusion of the non-condensables beats
  // the flow into the wall for a small enough particle, and the drift
  // REVERSES: the wall holds those particles off itself.
  const xenon = scatteringKernel(131.293e-3 / PARTICLES_PER_MOL, 4.047e-10);
  const lambda = meanFreePath(T, P, mu, M);
  const reversed = diffusiophoreticVelocity(1, 1, xenon, 0.03e-6, lambda);
  assert(reversed < 0, `0.03 um in pure xenon should be pushed off the wall: ${reversed.toFixed(3)}`);
  // What a space does with that is nothing: there is no deposited mass for a
  // negative velocity to bring back, so such a wall just fails to collect.
  const heavy = aerosolRates(1e-9, 1e12, V, 20, T, P, mu, M,
    { ...walls, xNcg: 1, mNcg: 131.293e-3 / PARTICLES_PER_MOL, sigmaNcg: 4.047e-10 });
  const heavyDry = aerosolRates(1e-9, 1e12, V, 20, T, P, mu, M);
  near(heavy.massLoss, heavyDry.massLoss, 'a reversed drift is no drift, not a negative one', 1e-12);
});

test('a cold wall strips a containment faster than its floor does', () => {
  // The same tank twice: one whose wall is at the gas temperature and has
  // nothing to do, one 60 K colder, condensing the steam out of it.
  const warm = tank(1e-3), cold = tank(1e-3);
  cold.state.thermalNodes.get('tnk-wall')!.temperature = 340;
  const node = cold.state.flowNodes.get('tnk')!;
  const flux = coldWallFluxes(cold.state, node, node,
    cold.state.convectionConnections.filter(c => c.flowNodeId === 'tnk'),
    makeConvectionNodeProps(cold.state));
  console.log(`    cold wall takes ${(flux.sensible / 1e3).toFixed(0)} kW and ` +
    `${flux.condensing.toFixed(1)} mol/s of steam`);
  assert(flux.sensible > 0 && flux.condensing > 0, 'a wall 60 K under the gas both cools and condenses');
  run(warm, 600, 0.5); run(cold, 600, 0.5);
  const down = (s: Sim) => {
    const n = s.state.flowNodes.get('tnk')!;
    return (n.deposited ? aerosolMass(n.deposited) : 0) / 1e-3;
  };
  console.log(`    10 min later: ${(100 * down(warm)).toFixed(1)}% down on a warm wall, ` +
    `${(100 * down(cold)).toFixed(1)}% on a cold one`);
  between(down(warm), 0.005, 0.05, 'settling alone barely touches a submicron cloud');
  assert(down(cold) > 8 * down(warm), 'the cold wall takes far more than the floor does');
  for (const s of [warm, cold]) {
    const n = s.state.flowNodes.get('tnk')!;
    near(aerosolMass(n.fluid.ncg!) + (n.deposited ? aerosolMass(n.deposited) : 0), 1e-3,
      'nothing lost or made', 1e-9);
  }
});

// --- Sprays -----------------------------------------------------------------

/** Dry air at 300 K and 1 atm, which is what the published drop velocities
 *  and the regulatory E/D are quoted in. */
const AIR = { T: 300, P: 1.013e5, mu: 1.85e-5, M: 0.029 };
const airDensity = AIR.P * AIR.M / (8.314 * AIR.T);
const airPath = meanFreePath(AIR.T, AIR.P, AIR.mu, AIR.M);

test('a drop falls at the speed its drag says, and one too big to be a drop is refused', () => {
  // Against the standard table of terminal velocities of water drops in air
  // at 1 atm (Gunn & Kinzer 1949, as every text reprints them)
  const published: Array<[number, number]> = [[200e-6, 0.72], [400e-6, 1.62], [600e-6, 2.47], [1000e-6, 4.03]];
  for (const [D, U] of published) {
    const got = dropTerminalVelocity(D, airDensity, AIR.mu, 997);
    console.log(`    ${(D * 1e6).toFixed(0)} um drop falls at ${got.toFixed(2)} m/s (measured ${U})`);
    near(got, U, `terminal velocity of a ${(D * 1e6).toFixed(0)} um drop`, 0.12);
  }
  // A 3 mm drop is a flattened wobbling thing on another correlation, and is
  // not what comes out of a spray nozzle
  let refused = '';
  try { dropTerminalVelocity(3e-3, airDensity, AIR.mu, 997); } catch (e) { refused = (e as Error).message; }
  assert(refused.includes('Eotvos'), `a 3 mm drop should be refused, not extrapolated: got "${refused}"`);
});

test('what a drop catches is Langmuir impaction, interception and diffusion, with the gap between them', () => {
  const D = 1000e-6, U = dropTerminalVelocity(D, airDensity, AIR.mu, 997);
  const E = (d: number) => dropCollectionEfficiency(d, D, U, airDensity, AIR.mu, AIR.T, airPath);
  // The regulatory value NUREG/CR-5966 p.99 quotes for 1000 um drops is
  // E/D = 10 1/m, to be dropped to 1 1/m once 98% of the aerosol is gone -
  // i.e. once only the fine end is left. Both have to come out of the
  // mechanism, at the size each belongs to.
  const micron = E(1e-6).total / D, fine = E(0.1e-6).total / D;
  console.log(`    E/D at 1 um: ${micron.toFixed(1)} 1/m (regulatory 10); at 0.1 um: ${fine.toFixed(2)} 1/m (regulatory 1)`);
  between(micron, 5, 20, 'E/D for a micron particle against the regulatory 10 1/m');
  between(fine, 0.2, 2, 'E/D for what is left late against the regulatory 1 1/m');
  // Impaction switches off below the critical Stokes number and is what
  // makes a drop good at anything coarse
  assert(E(0.5e-6).impaction === 0, 'a half-micron particle follows the flow round the drop');
  assert(E(5e-6).impaction > 0.5, 'a 5 um particle cannot turn the corner at all');
  // The Greenfield gap: a minimum between diffusion and impaction, right
  // where a fresh release sits
  const sizes = [0.02e-6, 0.05e-6, 0.1e-6, 0.2e-6, 0.5e-6, 1e-6, 2e-6, 5e-6];
  const curve = sizes.map(d => E(d).total);
  const worst = curve.indexOf(Math.min(...curve));
  console.log(`    least well caught: ${(sizes[worst] * 1e6).toFixed(2)} um at E = ${curve[worst].toExponential(2)}`);
  between(sizes[worst], 0.05e-6, 0.5e-6, 'the size a spray is worst at');
  assert(curve[0] > curve[worst] && curve[curve.length - 1] > 100 * curve[worst],
    'E rises away from the gap on both sides');
  // Diffusion is what is left in the gap, and nothing at the coarse end
  assert(E(0.02e-6).diffusion > E(0.02e-6).impaction + E(0.02e-6).interception,
    'the finest particles are caught by Brownian motion');
  assert(E(5e-6).diffusion < 1e-4 * E(5e-6).impaction, 'diffusion does nothing for a 5 um particle');
});

test('washout is the volume the drops sweep, and two headers add', () => {
  const spray: SprayFlux = {
    flow: 0.06, fallHeight: 30, dropDiameter: 1000e-6, rhoGas: airDensity, rhoDrop: 997,
  };
  const V = 50000, d = 2e-6;
  const U = dropTerminalVelocity(spray.dropDiameter, airDensity, AIR.mu, 997);
  const E = dropCollectionEfficiency(d, spray.dropDiameter, U, airDensity, AIR.mu, AIR.T, airPath).total;
  const got = sprayRemovalRate(spray, d, V, AIR.mu, AIR.T, airPath);
  near(got, 1.5 * spray.flow * spray.fallHeight * E / (spray.dropDiameter * V),
    'lambda = 1.5 Q H E / (D V)', 1e-12);
  console.log(`    60 l/s of 1 mm drops falling 30 m through 50000 m3: ${(got * 3600).toFixed(2)} 1/hr on 2 um`);
  // Tens per hour on a 2 um particle, which is what a mechanistic efficiency
  // gives and is far above the regulatory blanket value: E/D = 10 1/m stands
  // for a whole fresh distribution, most of whose MASS is submicron, not for
  // the coarse end where impaction has switched on.
  between(got * 3600, 10, 60, 'the decontamination coefficient of a real containment spray, 1/hr');
  const fresh = sprayRemovalRate(spray, AEROSOL_SOURCE_DIAMETER * MASS_MEDIAN_FACTOR, V, AIR.mu, AIR.T, airPath);
  console.log(`    the same spray on a cloud as fresh as the fuel lets go: ${(fresh * 3600).toFixed(2)} 1/hr`);
  assert(fresh * 3600 < 0.1 * got * 3600,
    'a spray started on a fresh release does an order of magnitude less than on a coarsened one');
  // The same water in smaller drops is more drops and more swept area, but
  // not proportionally: a small drop sits nearer the viscous-flow limit,
  // where the gas carries particles round it instead of into it. At 400 um
  // the 2.5x in 1/D comes back as well under 2x in the rate.
  const fine = sprayRemovalRate({ ...spray, dropDiameter: 400e-6 }, d, V, AIR.mu, AIR.T, airPath);
  console.log(`    the same water in 400 um drops: ${(fine / got).toFixed(2)}x the rate, against 2.5x the drop count`);
  between(fine / got, 1, 2.5, 'how much a finer spray of the same water buys');
  // Two headers over one room: the rates add
  const both = aerosolRates(1e-3, 1e12, V, 200, AIR.T, AIR.P, AIR.mu, AIR.M, undefined, [spray, spray]);
  const one = aerosolRates(1e-3, 1e12, V, 200, AIR.T, AIR.P, AIR.mu, AIR.M, undefined, [spray]);
  const none = aerosolRates(1e-3, 1e12, V, 200, AIR.T, AIR.P, AIR.mu, AIR.M);
  near(both.massLoss - none.massLoss, 2 * (one.massLoss - none.massLoss), 'two of the same spray', 1e-12);
  assert(one.massLoss > 20 * none.massLoss, 'a spray beats settling in a containment-sized room');
  // And it is evaluated at the median of the distribution it depletes
  const dg = one.dg;
  near(one.massLoss - none.massLoss,
    sprayRemovalRate(spray, dg * MASS_MEDIAN_FACTOR, V, AIR.mu, AIR.T, airPath),
    'the mass goes at the mass median diameter', 1e-12);
  near(one.numberLoss - none.numberLoss, sprayRemovalRate(spray, dg, V, AIR.mu, AIR.T, airPath),
    'the count goes at the count median diameter', 1e-12);
});

test('a spray washes a room out, and the same water without nozzles does not', () => {
  // The same tank, the same cold water into the top of it at the same rate:
  // in one it leaves spray nozzles as 1 mm drops, in the other it runs out
  // of an open pipe. Only the nozzle size differs, so only washout can.
  const sprayed = (drops: number | undefined): Sim => {
    const gas = {
      id: 'tnk', type: 'tank', label: 'Containment', position: { x: 0, y: 0 }, rotation: 0, elevation: 2,
      width: 20, height: 16, wallThickness: 0.08, fillLevel: 0, pressureRating: 25,
      fluid: { temperature: 400, pressure: 2e5, phase: 'vapor', quality: 1, flowRate: 0 },
      // (initialNcg is in BAR of partial pressure, as the presets write it)
      initialNcg: { N2: 2 }, ports: [],
    } as unknown as PlantComponent;
    const water = {
      id: 'rwst', type: 'tank', label: 'RWST', position: { x: 40, y: 0 }, rotation: 0, elevation: 2,
      width: 10, height: 12, wallThickness: 0.08, fillLevel: 0.9, pressureRating: 25,
      fluid: { temperature: 300, pressure: 3600, phase: 'two-phase', quality: 0.0001, flowRate: 0 },
      // 6 bar of nitrogen over the water, so that five minutes of delivery
      // barely moves its pressure. A real plant has a running pump there;
      // what this test is about is what happens at the far end.
      ports: [], initialNcg: { N2: 6 },
    } as unknown as PlantComponent;
    const sim = buildSimFromPlantJson({
      components: [['tnk', gas], ['rwst', water]],
      connections: [{
        fromComponentId: 'rwst', fromPortId: 'rwst-bottom', toComponentId: 'tnk', toPortId: 'tnk-spray',
        fromElevation: 0.5, toElevation: 15, flowArea: 0.001, length: 40, resistanceCoeff: 20,
        toDropDiameter: drops,
      } as Connection],
    });
    const node = sim.state.flowNodes.get('tnk')!;
    const dg = AEROSOL_SOURCE_DIAMETER * 4;   // a cloud that has had time to clump
    const massKg = 2e-3;
    const particles = massKg / (AEROSOL_DENSITY * (Math.PI / 6) * dg ** 3 *
      Math.exp(4.5 * Math.log(AEROSOL_SIGMA_G) ** 2));
    node.fluid.ncg = { ...node.fluid.ncg!, Cs: massKg / M_CLASS, AeroN: particles / PARTICLES_PER_MOL };
    sim.state.thermalNodes.get('tnk-wall')!.temperature = node.fluid.temperature;
    return sim;
  };
  const withNozzles = sprayed(1000e-6), without = sprayed(undefined);
  const pin = (state: { thermalNodes: Map<string, { temperature: number }>;
    flowNodes: Map<string, { fluid: { temperature: number } }> }): void => {
    // The wall follows the gas, so phoresis is not what is being measured
    state.thermalNodes.get('tnk-wall')!.temperature = state.flowNodes.get('tnk')!.fluid.temperature;
  };
  run(withNozzles, 300, 0.5, pin); run(without, 300, 0.5, pin);
  const down = (s: Sim) => {
    const n = s.state.flowNodes.get('tnk')!;
    return (n.deposited ? aerosolMass(n.deposited) : 0) / 2e-3;
  };
  const flow = (s: Sim) => Math.abs(s.state.flowConnections[0].massFlowRate);
  console.log(`    ${flow(withNozzles).toFixed(1)} kg/s in: 5 min later ${(100 * down(withNozzles)).toFixed(1)}% ` +
    `washed down with nozzles, ${(100 * down(without)).toFixed(1)}% without`);
  assert(flow(withNozzles) > 1, 'the line should actually be delivering water');
  near(flow(withNozzles), flow(without), 'the same water either way', 0.05);
  assert(down(withNozzles) > 5 * down(without), 'the nozzles are what take the aerosol down');
  between(down(withNozzles), 0.1, 0.95, 'how much of the cloud 5 minutes of spray takes');
  for (const s of [withNozzles, without]) {
    const n = s.state.flowNodes.get('tnk')!;
    near(aerosolMass(n.fluid.ncg!) + (n.deposited ? aerosolMass(n.deposited) : 0), 2e-3,
      'nothing lost or made', 1e-9);
  }
});

// ---------------------------------------------------------------------------
// POOL SCRUBBING
// ---------------------------------------------------------------------------

/** A pool at 373 K, 1.15 bar over a 5 mm bubble, unless said otherwise. */
const VENT = (over: Partial<PoolVent> = {}): PoolVent => ({
  depth: 1.5, bubble: 0.005, shrink: 0, pressure: 1.15e5,
  rhoLiquid: 958, muLiquid: 2.8e-4, sigma: 0.059,
  rhoGas: 0.6, mu: 1.25e-5, T: 373, lambda: 1.0e-7, ...over,
});

test('a bubble rises at the speed contaminated water lets it, flat across the sizes a vent makes', () => {
  // NUREG/CR-6153 Figure 61: air in 322 K tap water. The point of the
  // CONTAMINATED-liquid correlation is that it has no spike - in clean
  // water a 2 mm bubble runs away to nearly 40 cm/s, and a suppression pool
  // is not clean water ten seconds into an accident.
  const water = { rho: 988, mu: 5.5e-4, sigma: 0.069 };
  const seen: Record<string, number> = {};
  for (const cm of [0.1, 0.25, 0.5, 0.75, 1.0, 1.5]) {
    seen[`${cm} cm`] = bubbleRiseVelocity(cm / 100, water.rho, water.mu, water.sigma, 1) * 100;
  }
  console.log('    rise velocity vs Figure 61: ' +
    Object.entries(seen).map(([k, v]) => `${k} ${v.toFixed(1)}`).join(', ') + ' cm/s');
  near(seen['0.1 cm'], 13, 'a 1 mm bubble', 0.12);
  near(seen['0.5 cm'], 23, 'a 5 mm bubble', 0.10);
  near(seen['1 cm'], 23, 'a 1 cm bubble', 0.10);
  // The plateau: nothing between 2.5 mm and 1 cm is more than a fifth off
  const plateau = [seen['0.25 cm'], seen['0.5 cm'], seen['0.75 cm'], seen['1 cm']];
  assert(Math.max(...plateau) / Math.min(...plateau) < 1.2, 'the plateau should be flat');
  // A sparger hole makes a bubble a few times its own size
  const D = bubbleDiameter(0.005, 0.059, 958, 0.6);
  console.log(`    a 5 mm hole detaches a ${(D * 1e3).toFixed(1)} mm bubble`);
  between(D, 0.004, 0.008, 'the bubble a 5 mm sparger hole makes');
});

test('what a bubble loses climbing is settling and diffusion, against the water evaporating into it', () => {
  let least = Infinity, at = 0;
  const line: string[] = [];
  for (const um of [0.02, 0.1, 0.3, 0.5, 1, 2, 5]) {
    const a = bubbleRemovalCoefficient(VENT(), um * 1e-6);
    if (a < least) { least = a; at = um; }
    line.push(`${um}um ${a.toFixed(2)}`);
  }
  console.log('    removal per metre of rise: ' + line.join(', '));
  console.log(`    least removed: ${at} um at ${least.toFixed(3)} 1/m, against the 0.445 1/m ` +
    `NUREG/CR-6153 correlates for depth`);
  // The report's simplified model makes log10 DF grow by 1.933e-3 per cm of
  // submergence for a gap release and 2.477e-3 for an in-vessel one, which
  // is 0.445 to 0.570 per metre in natural log. That slope belongs to the
  // size that survives the pool, so it is this minimum it should be near.
  // Ours sits under it, which is the inertial deposition left out of the
  // header showing up exactly where the header says it would.
  between(least, 0.25, 0.445, 'the rise coefficient at the size least well removed');
  between(at, 0.2, 1, 'the size least well removed, um');
  // Diffusion owns the small end, settling the large, and the evaporating
  // water stops the very smallest settling at all
  const fine = bubbleDepositionVelocities(VENT(), 0.02e-6);
  const coarse = bubbleDepositionVelocities(VENT(), 5e-6);
  assert(fine.diffusion > 100 * fine.settling, 'diffusion should own 0.02 um');
  assert(coarse.settling > 100 * coarse.diffusion, 'settling should own 5 um');
  assert(fine.settling === 0, 'the outward flow should beat a 0.02 um particle settling');
  between(fine.expansion, 1e-5, 3e-5, 'the outward Stefan velocity of a bubble decompressing');
  // Deeper water is the same coefficient over more metres
  const deep = poolScrubbedFraction(VENT({ depth: 4 }), 0.3e-6);
  const shallow = poolScrubbedFraction(VENT({ depth: 1 }), 0.3e-6);
  assert(1 - deep < 1 - shallow, 'a deeper pool should take more');
  near(Math.log(1 - deep) / Math.log(1 - shallow), 4, 'removal should be exponential in depth', 0.02);
});

test('the pool takes most of a steam bubble as it collapses, and little of a dry one', () => {
  // The bubble leaves holding what saturation allows at the pool's
  // temperature; the rest condenses and the wall sweeps inward through the
  // particles. So the decontamination factor of the collapse alone is set
  // by how much steam came in, not by how deep the water is.
  const P = 1.15e5, Psat = 3536, Tin = 450, Tpool = 300;
  const shrinkFor = (steam: number): number => {
    const other = 1 - steam, left = other * Psat / (P - Psat);
    return 1 - ((left + other) * Tpool) / (Tpool > 0 ? Tin : Tin);
  };
  const line: string[] = [];
  let dryDF = 0, wetDF = 0;
  for (const steam of [0, 0.9, 0.99]) {
    const shrink = 1 - ((1 - steam) * (1 + Psat / (P - Psat)) * Tpool) / Tin;
    const df = 1 / (1 - poolScrubbedFraction(VENT({ shrink }), 0.3e-6));
    if (steam === 0) dryDF = df; if (steam === 0.99) wetDF = df;
    line.push(`${(steam * 100).toFixed(0)}% steam -> shrink ${shrink.toFixed(3)}, DF ${df.toFixed(0)}`);
  }
  console.log('    ' + line.join('; '));
  void shrinkFor;
  // The report's own simplified model puts DF at zero depth - the collapse
  // alone - between 22 (gap release) and 62 (in-vessel, which is steamier).
  // Ours reaches 22 at 93% steam and 62 at 98%, which is where those phases
  // of an accident sit.
  const at = (df: number): number => {
    let lo = 0, hi = 1;
    for (let i = 0; i < 60; i++) {
      const mid = (lo + hi) / 2;
      const shrink = 1 - ((1 - mid) * (1 + Psat / (P - Psat)) * Tpool) / Tin;
      if (1 / (1 - shrink) < df) lo = mid; else hi = mid;
    }
    return lo;
  };
  console.log(`    the collapse alone reaches the report's DF 22 at ${(100 * at(22)).toFixed(0)}% steam ` +
    `and DF 62 at ${(100 * at(62)).toFixed(0)}% steam`);
  between(at(22), 0.85, 0.97, 'the steam content that gives the gap-release DF');
  between(at(62), 0.95, 0.995, 'the steam content that gives the in-vessel DF');
  assert(wetDF > 20 * dryDF, 'a steam bubble should be scrubbed far harder than a dry one');
  // A pool boiling at this depth condenses nothing, so only the cooling
  // shrinks the bubble - and a pool hotter than the gas shrinks none of it.
  near(poolScrubbedFraction(VENT({ shrink: 0 }), 0.3e-6),
    -Math.expm1(-bubbleRemovalCoefficient(VENT(), 0.3e-6) * 1.5), 'rise alone', 1e-12);
  assert(poolScrubbedFraction(VENT({ shrink: -0.4 }), 0.3e-6) > 0, 'a growing bubble still loses to the rise');
});

test('a vent under water is scrubbed and the same vent over it is not', () => {
  // The same gas and the same aerosol out of the same pipe, into the same
  // tank of water: once a metre under the level, once a metre over it.
  // The source here is nitrogen, so the only thing shrinking the bubble is
  // its own cooling - the steam case, which is the one that matters in a
  // real accident, is in the test above.
  const vented = (elevation: number): Sim => {
    const source = {
      id: 'src', type: 'tank', label: 'Drywell', position: { x: 0, y: 0 }, rotation: 0, elevation: 2,
      width: 12, height: 12, wallThickness: 0.08, fillLevel: 0, pressureRating: 25,
      fluid: { temperature: 450, pressure: 4e5, phase: 'vapor', quality: 1, flowRate: 0 },
      initialNcg: { N2: 4 }, ports: [],
    } as unknown as PlantComponent;
    const pool = {
      id: 'pool', type: 'tank', label: 'Wetwell', position: { x: 40, y: 0 }, rotation: 0, elevation: 2,
      width: 14, height: 12, wallThickness: 0.08, fillLevel: 0.5, pressureRating: 25,
      fluid: { temperature: 300, pressure: 3600, phase: 'two-phase', quality: 0.0001, flowRate: 0 },
      ports: [], initialNcg: { N2: 1 },
    } as unknown as PlantComponent;
    const sim = buildSimFromPlantJson({
      components: [['src', source], ['pool', pool]],
      connections: [{
        fromComponentId: 'src', fromPortId: 'src-bottom', toComponentId: 'pool', toPortId: 'pool-vent',
        fromElevation: 1, toElevation: elevation, flowArea: 0.002, length: 20, resistanceCoeff: 20,
        toHoleDiameter: 0.005,
      } as Connection],
    });
    const node = sim.state.flowNodes.get('src')!;
    const dg = AEROSOL_SOURCE_DIAMETER * 3;
    const massKg = 4e-3;
    const particles = massKg / (AEROSOL_DENSITY * (Math.PI / 6) * dg ** 3 *
      Math.exp(4.5 * Math.log(AEROSOL_SIGMA_G) ** 2));
    node.fluid.ncg = { ...node.fluid.ncg!, Cs: massKg / M_CLASS, AeroN: particles / PARTICLES_PER_MOL };
    return sim;
  };
  const level = 0.5 * 12;   // half full of a 12 m tank
  const under = vented(level - 1), over = vented(level + 1);
  run(under, 60, 0.5); run(over, 60, 0.5);
  // What reached the wetwell, and how much of it the water kept. Measuring
  // against what LEFT the drywell would not do: over a minute this source
  // settles more onto its own floor than it vents.
  const pooled = (s: Sim): { arrived: number; kept: number } => {
    const n = s.state.flowNodes.get('pool')!;
    const kept = n.deposited ? aerosolMass(n.deposited) : 0;
    return { arrived: aerosolMass(n.fluid.ncg!) + kept, kept };
  };
  const u = pooled(under), o = pooled(over);
  console.log(`    submerged: ${(1e6 * u.arrived).toFixed(2)} mg reached the wetwell, ` +
    `${(100 * u.kept / u.arrived).toFixed(1)}% of it held in the water`);
  console.log(`    over the level: ${(1e6 * o.arrived).toFixed(2)} mg reached it, ` +
    `${(100 * o.kept / o.arrived).toFixed(1)}% held`);
  assert(u.arrived > 1e-5, 'the vent should actually be passing aerosol');
  near(u.arrived, o.arrived, 'the same aerosol arrives either way', 0.25);
  // A dry bubble cooling from 450 K to 300 K loses a third of its volume,
  // and the metre of water over it takes a little more
  between(u.kept / u.arrived, 0.6, 0.95, 'the share a submerged vent leaves in the water');
  assert(o.kept / o.arrived < 0.05, 'a vent over the level should not be scrubbed at all');
  assert(u.kept > 20 * o.kept, 'which is most of the difference between them');
  for (const s of [under, over]) {
    let total = 0;
    for (const n of s.state.flowNodes.values()) {
      if (n.fluid.ncg) total += aerosolMass(n.fluid.ncg);
      if (n.deposited) total += aerosolMass(n.deposited);
    }
    near(total, 4e-3, 'nothing lost or made', 1e-6);
  }
});

report('aerosol');
