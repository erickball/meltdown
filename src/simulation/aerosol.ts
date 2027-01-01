/**
 * HOW BIG THE AEROSOL IS.
 *
 * The plant carries its fission-product aerosol as TWO moments per vapour
 * space: how much of it there is (the mass of the fission product classes,
 * GasComposition.I, Cs, Te, ..., which share one cloud) and
 * how many particles that mass is divided into (GasComposition.AeroN, mol of
 * PARTICLES - see gas-properties.ts for why a particle count rides in the gas
 * composition). Everything below follows from the ratio of the two: a dense
 * cloud clumps into big particles that rain out in minutes, a thin one stays
 * submicron and lingers for hours, and nothing has to be assumed about which
 * it is.
 *
 * THE SHAPE IS ASSUMED, THE SIZE IS NOT. Two moments cannot say how WIDE the
 * size distribution is, so it is taken to be log-normal with a fixed
 * geometric standard deviation of 2.0 - the spread aerosol measurements and
 * MELCOR/MAEROS calculations of severe accidents land near, and the number
 * every lumped two-moment treatment has to fix somewhere. The count median
 * diameter then follows from mass and number:
 *
 *   m = N rho (pi/6) d_g^3 exp(4.5 ln^2 sigma)
 *
 * The cost of the assumption is that the distribution's own evolution is not
 * followed: real settling narrows it, coagulation widens it, and a sectional
 * code (MAEROS, MELCOR's RN1) tracks that with 10-20 size bins. The sigma = 2
 * tail is also what carries most of the settling (below), so it is doing real
 * work, not decoration.
 *
 * ONE CLOUD, ALL THE CLASSES. The classes share a single size distribution
 * and a single particle count: particles of different classes collide and
 * stick to each other as readily as to their own, so after any time at all in
 * the same space they are the same particles, each carrying every class in
 * proportion. What that costs is that settling then removes every class in
 * the same proportion - two releases into one space at different times, or a
 * class released coarse and another fine, are averaged together at once, and
 * a sectional code (MELCOR's RN1) keeps them apart by tracking classes per
 * size bin instead.
 *
 * WHAT A PARTICLE IS MADE OF. One density, CsI's 4510 kg/m3, for every class.
 * Real aerosol is mixed oxide and hydroxide with a lower density (~2000-3000)
 * and, in steam, is hygroscopic and grows; both are still to come.
 */
import { FP_CLASSES, GAS_PROPERTIES, R_GAS, type GasComposition } from './gas-properties';

/** kg/m3 - CsI, which is what the aerosol is taken to be made of. */
export const AEROSOL_DENSITY = 4510;

/** Geometric standard deviation of the size distribution (assumed, fixed). */
export const AEROSOL_SIGMA_G = 2.0;
const LN2_SIGMA = Math.log(AEROSOL_SIGMA_G) ** 2;

/** Particles per mol of them, i.e. Avogadro. */
export const PARTICLES_PER_MOL = 6.02214076e23;

/** kg/mol - caesium iodide, the molar mass the particle count is priced in. */
export const M_CSI = 0.25981;

/** Molar masses of the classes, in the order FP_CLASSES lists them. */
const CLASS_MASSES: readonly number[] = FP_CLASSES.map(c => GAS_PROPERTIES[c].molecularWeight);

/**
 * kg of airborne fission products in a space: the classes, summed. This is
 * the mass moment - what the count below is a count of.
 */
export function aerosolMass(ncg: GasComposition): number {
  let m = 0;
  for (let i = 0; i < FP_CLASSES.length; i++) m += (ncg[FP_CLASSES[i]] ?? 0) * CLASS_MASSES[i];
  return m;
}

/**
 * m - count median diameter the aerosol is BORN at, where fuel lets it go.
 *
 * Vapour leaving hot fuel condenses on whatever nuclei the gas holds as soon
 * as it meets anything cooler, which in the experiments (and in MELCOR's
 * default source) makes particles of a few tenths of a micron before any
 * clumping. They grow from there by the agglomeration below, which is the
 * point of carrying the size at all: the model is not told that containment
 * aerosol is 3 um, it arrives there (or does not) from how much was let go
 * into how big a space.
 */
export const AEROSOL_SOURCE_DIAMETER = 0.2e-6;

/** Mean mass of one particle at a given count median diameter, kg. */
export function particleMass(dg: number): number {
  return AEROSOL_DENSITY * (Math.PI / 6) * dg ** 3 * Math.exp(4.5 * LN2_SIGMA);
}

/** mol of particles per KG of aerosol, as the fuel lets it go. */
export const AEROSOL_MOL_PER_KG =
  1 / particleMass(AEROSOL_SOURCE_DIAMETER) / PARTICLES_PER_MOL;

/**
 * Give aerosol with no whole particle counted beside it the count it would have if it had
 * just been released (the source size above), and leave any that has one
 * alone. For the two places where aerosol can appear with nothing having put
 * it there: a plant set up with some in a space (createFluidState), and a
 * save from before the count existed (serialization.ts). Everything else -
 * fuel letting go of it, gas carrying it - books the count with the mass.
 */
export function seedAerosolCount(ncg: GasComposition): void {
  const m = aerosolMass(ncg);
  if (m > 0 && !hasParticles(ncg)) ncg.AeroN = m * AEROSOL_MOL_PER_KG;
}

/**
 * Is there at least one whole particle counted in this space? Fewer than one
 * is not a cloud: it has no size (a mass divided by a hundredth of a particle
 * reads back as a millimetre "particle" falling at kilometres a second), and
 * it is where the bottom of the floating-point range leaves a space whose gas
 * is being emptied - every species it holds decays toward zero, and the count
 * is nine orders smaller than the mass it rides with.
 */
export const hasParticles = (ncg: GasComposition): boolean =>
  ncg.AeroN * PARTICLES_PER_MOL >= 1;

/**
 * Count median diameter (m) of `massKg` of aerosol divided into `particles`.
 * Zero particles is not a size: callers check.
 */
export function countMedianDiameter(massKg: number, particles: number): number {
  return Math.cbrt(6 * massKg / (Math.PI * AEROSOL_DENSITY * particles) / Math.exp(4.5 * LN2_SIGMA));
}

/**
 * Mean free path in the carrier gas, m, from its own viscosity:
 * lambda = (mu/P) sqrt(pi R T / (2 M)). ~0.07 um in air at 1 bar, 300 K,
 * which is what sets how much of the submicron aerosol slips between the
 * molecules rather than being dragged by them.
 */
export function meanFreePath(T: number, P: number, mu: number, M: number): number {
  return (mu / P) * Math.sqrt(Math.PI * R_GAS * T / (2 * M));
}

/** Cunningham slip correction at diameter d (Allen & Raabe constants). */
export function slipCorrection(d: number, lambda: number): number {
  const Kn = 2 * lambda / d;
  return 1 + Kn * (1.257 + 0.4 * Math.exp(-1.1 / Kn));
}

/** Stokes settling velocity with slip, m/s. */
export function settlingVelocity(d: number, lambda: number, mu: number): number {
  return AEROSOL_DENSITY * d * d * 9.81 * slipCorrection(d, lambda) / (18 * mu);
}

/**
 * The d^2 that sets how fast MASS leaves by settling, and the one for NUMBER.
 *
 * Settling goes as d^2, so what the airborne mass loses per second is its
 * mass-weighted mean of d^2 = <d^5>/<d^3> = d_g^2 exp(8 ln^2 sigma), and what
 * the count loses is the number-weighted <d^2> = d_g^2 exp(2 ln^2 sigma). For
 * sigma = 2 those differ by a factor of 18: the big end of the distribution
 * holds little of the number and most of the mass, and carries both out. That
 * the two differ is the reason the mean size DROPS as a cloud settles, which
 * a single-moment model cannot do.
 */
export const SETTLING_D2_MASS = Math.exp(8 * LN2_SIGMA);
export const SETTLING_D2_NUMBER = Math.exp(2 * LN2_SIGMA);

/**
 * AGGLOMERATION. Particles collide and stick, which leaves the mass alone and
 * takes the count down:  dN/dt = -(1/2) K N^2  (N per m3).
 *
 * Two mechanisms, added:
 *
 * BROWNIAN, for the submicron end. Smoluchowski's continuum kernel
 * K(d1,d2) = (2kT/3mu)(C1/d1 + C2/d2)(d1 + d2), which for one size is
 * 8kTC/(3mu). Averaged over the log-normal it is that times
 * <(1/d1+1/d2)(d1+d2)>/4 = (1 + exp(ln^2 sigma))/2 = 1.308 at sigma = 2
 * (exact, not fitted: the cross moments of a log-normal are closed form).
 *
 * GRAVITATIONAL, for the rest: a big particle falls onto a small one,
 * K(d1,d2) = eps (pi/4)(d1+d2)^2 |v1 - v2|. This one vanishes for a single
 * size - differential settling IS the polydispersity - so its whole magnitude
 * comes from the assumed spread:
 * <(d1+d2)^3 |d1-d2|> = 118.4 d_g^4 at sigma = 2, by quadrature over the
 * log-normal (scripts/test-aerosol.ts recomputes it). The collision
 * efficiency eps = 0.5 is the usual lumped value; MAEROS makes it a function
 * of the size ratio, and for a Stokes number near one it is a factor of two
 * either way.
 *
 * Both kernels use the slip correction at d_g rather than inside the average,
 * so a cloud whose particles straddle the slip regime is off by some tens of
 * percent in its clumping rate - and the particles that matter for settling
 * are above it anyway.
 */
export const BROWNIAN_SHAPE = (1 + Math.exp(LN2_SIGMA)) / 2;
export const GRAVITATIONAL_SHAPE = 118.4;
export const COLLISION_EFFICIENCY = 0.5;
const BOLTZMANN = 1.380649e-23;

/** Mean collision kernel of the cloud, m3/s per pair. */
export function coagulationKernel(dg: number, lambda: number, mu: number, T: number): number {
  const Cc = slipCorrection(dg, lambda);
  const brownian = (8 * BOLTZMANN * T * Cc / (3 * mu)) * BROWNIAN_SHAPE;
  const gravitational = COLLISION_EFFICIENCY * (Math.PI / 4) * GRAVITATIONAL_SHAPE *
    (AEROSOL_DENSITY * 9.81 * Cc / (18 * mu)) * dg ** 4;
  return brownian + gravitational;
}

/**
 * Where Smoluchowski's equation takes a count over `dt` at a fixed kernel:
 * N(t) = N0 / (1 + K N0 t / 2), per m3. Clumping is integrated in closed form
 * rather than handed to the solver as a rate, because in a dense cloud it is
 * a MILLISECOND process - a tonne of aerosol in a cubic metre halves its
 * count in 0.1 ms - and no plant step is. The closed form is exact for a
 * constant kernel and unconditionally stable for any step; what it misses is
 * that the kernel grows as the cloud coarsens within the step (as d^4, for
 * the gravitational part), so over a long step it coarsens too little rather
 * than too much.
 */
export function clumped(n: number, kernel: number, dt: number): number {
  return n / (1 + kernel * n * dt / 2);
}

/** What a vapour space does to the aerosol it holds, per second. */
export interface AerosolRates {
  /** 1/s - share of the airborne MASS that settles out. */
  massLoss: number;
  /** 1/s - share of the COUNT that goes with it. */
  numberLoss: number;
  /** m3/s - mean collision kernel, for the closed-form clumping above. */
  kernel: number;
  /** m - count median diameter it is at now. */
  dg: number;
  /** m/s - settling velocity the mass leaves at. */
  vMass: number;
}

/**
 * Settling and clumping in one vapour space: `massKg` of aerosol in
 * `particles` particles, filling `gasVolume` (m3) over `floorArea` (m2).
 */
export function aerosolRates(
  massKg: number, particles: number, gasVolume: number, floorArea: number,
  T: number, P: number, mu: number, M: number,
): AerosolRates {
  const dg = countMedianDiameter(massKg, particles);
  const lambda = meanFreePath(T, P, mu, M);
  const dMass = dg * Math.sqrt(SETTLING_D2_MASS);
  const dNumber = dg * Math.sqrt(SETTLING_D2_NUMBER);
  const vMass = settlingVelocity(dMass, lambda, mu);
  const vNumber = settlingVelocity(dNumber, lambda, mu);
  // A settling velocity times the floor it falls onto, over the volume it
  // falls through, is the share of the cloud swept out per second
  const perVolume = floorArea / gasVolume;
  return {
    massLoss: vMass * perVolume,
    numberLoss: vNumber * perVolume,
    kernel: coagulationKernel(dg, lambda, mu, T),
    dg, vMass,
  };
}
