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
import { ALL_GAS_SPECIES, FP_CLASSES, GAS_PROPERTIES, isAerosolSpecies, R_GAS, type GasComposition } from './gas-properties';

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

/** The MASS median diameter over the count median one (Hatch-Choate), for a
 *  rate that is not a power of d and so has no exact moment to average over:
 *  the spray efficiency below is evaluated at the median of whichever
 *  distribution it is depleting - this one for the mass, the count median
 *  itself for the count. E(d) is convex across the range a spray works in,
 *  so taking it at a median understates what the spread actually gives. */
export const MASS_MEDIAN_FACTOR = Math.exp(3 * LN2_SIGMA);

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
  /** 1/s - share of the airborne MASS that leaves it: settling onto what is
   *  below, phoresis onto whatever it is losing heat to, and washout by any
   *  spray falling through it. */
  massLoss: number;
  /** 1/s - share of the COUNT that goes with it. */
  numberLoss: number;
  /** m3/s - mean collision kernel, for the closed-form clumping above. */
  kernel: number;
  /** m - count median diameter it is at now. */
  dg: number;
  /** m/s - settling velocity the mass falls at (the phoretic part of
   *  massLoss is not a fall and is not in here). */
  vMass: number;
}

/**
 * What the walls of a vapour space are taking out of its gas, which is what
 * drives the two phoretic drifts. Summed over every surface COLDER than the
 * gas: a wall the gas is warming pushes particles away from itself, and one
 * that is evaporating blows them off, neither of which can deposit anything.
 */
export interface WallFluxes {
  /** W - sensible heat crossing those walls. */
  sensible: number;
  /** mol/s - steam condensing on them. */
  condensing: number;
  /** W/m-K - conductivity of the gas mixture. */
  kGas: number;
  /** kg/m3 - its density. */
  rhoGas: number;
  /** Mole fraction of the space that is non-condensable gas... */
  xNcg: number;
  /** ...and the mean mass (kg) and collision diameter (m) of its molecules. */
  mNcg: number;
  sigmaNcg: number;
}

/**
 * Settling, phoresis, washout and clumping in one vapour space: `massKg` of
 * aerosol in `particles` particles, filling `gasVolume` (m3) over `floorArea`
 * (m2). `walls` is what its cold surfaces are doing and `sprays` what is
 * falling through it; leaving either out is a space with no cold surface and
 * nothing spraying into it, not one whose walls or sprays are ignored.
 */
export function aerosolRates(
  massKg: number, particles: number, gasVolume: number, floorArea: number,
  T: number, P: number, mu: number, M: number, walls?: WallFluxes,
  sprays?: readonly SprayFlux[],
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
  // Both phoretic velocities are LINEAR in what the wall is taking, so
  // feeding them the whole heat rate and the whole condensation rate in
  // place of the flux at one wall returns the whole volume of gas swept
  // clean per second, without the wall area ever being needed: every area
  // in sum(A v) is already inside sum(A q") = Q.
  const sigma12 = walls ? scatteringKernel(walls.mNcg, walls.sigmaNcg) : 0;
  const stefan = walls ? walls.condensing * R_GAS * T / P : 0;
  const phoretic = (d: number): number => {
    if (!walls) return 0;
    const thermo = thermophoreticVelocity(d, lambda, mu, walls.rhoGas, walls.kGas, T, walls.sensible);
    const diffuso = diffusiophoreticVelocity(stefan, walls.xNcg, sigma12, d, lambda);
    // A negative diffusiophoretic drift holds particles OFF the wall. It
    // cannot take deposited mass back, so it leaves nothing for this wall to
    // do - the same one-sided boundary the condensation correlation has.
    return (thermo + Math.max(0, diffuso)) / gasVolume;
  };
  // Washout is a rate already, not a velocity over a volume: it is how much
  // of the space a second the drops sweep clean.
  // Two headers over one room are two sprays: the efficiency is not linear
  // in the drop size, so their rates add and their drops do not average.
  const washout = (d: number): number => sprays
    ? sprays.reduce((sum, s) => sum + sprayRemovalRate(s, d, gasVolume, mu, T, lambda), 0) : 0;
  return {
    massLoss: vMass * perVolume + phoretic(dMass) + washout(dg * MASS_MEDIAN_FACTOR),
    numberLoss: vNumber * perVolume + phoretic(dNumber) + washout(dg),
    kernel: coagulationKernel(dg, lambda, mu, T),
    dg, vMass,
  };
}

/**
 * PHORESIS: WHAT A COLD WALL AND A CONDENSING WALL DO TO THE CLOUD.
 *
 * Settling is not the only thing that takes aerosol out of a containment,
 * and in the hours after a release it is usually not the fastest. Two drifts
 * carry particles into any surface the gas is losing heat to:
 *
 * THERMOPHORESIS. Gas molecules coming off the hot side of a particle leave
 * with more momentum than those off the cold side, so the particle is pushed
 * down the temperature gradient - into a wall the room is heating. Talbot's
 * interpolation between the continuum and free-molecular limits
 * (NUREG/CR-6189 p.33-34, which is what MELCOR's RN package uses):
 *
 *   V_T = -(2 mu C_s C / rho) [k_g/k_p + C_t Kn] grad(ln T)
 *         / [(1 + 3 C_m Kn)(1 + 2 k_g/k_p + 2 C_t Kn)]
 *
 * and the gradient at the wall comes from the sensible heat crossing it,
 * q" = k_g dT/dy, so grad(ln T) = q" / (k_g T) and the gas conductivity
 * CANCELS except inside the k_g/k_p ratio. What a wall takes out therefore
 * depends on how much heat it is taking, not on how it is taking it.
 *
 * DIFFUSIOPHORESIS. Where steam is condensing there is a net flow of gas
 * INTO the wall (Stefan flow) to replace what is condensing, and the
 * particles ride it. The non-condensables are not being removed, so they
 * diffuse back out against that flow, and the particles feel that slip as
 * well: Waldmann and Schmitt's correction (NUREG/CR-6189 p.29-32)
 *
 *   V_D = -(C/chi)[chi/C + sigma_12 (1 - P_w/P_T)] D_w grad(P_w)/(P_T - P_w)
 *
 * With the same report's mass-transfer relation for the gradient at the wall
 * (p.32), grad(P_w) = (1 - P_w/P_T) R T m_dot / D_w, everything but the
 * condensation rate cancels and what is left is the Stefan velocity times a
 * composition factor:
 *
 *   V_D = [1 + (C/chi) sigma_12 x_ncg] (R T / P_T) (condensation flux)
 *
 * i.e. the volumetric rate at which the room's gas is being swallowed by its
 * walls, divided by the wall area. That form needs no diffusion coefficient
 * for steam, which is the main thing a containment aerosol code has to guess
 * at, and it is exact given the condensation rate the plant already solves.
 *
 * The sign of sigma_12 is what makes this interesting: in steam/air it is
 * about -0.05 and diffusiophoresis is just the Stefan flow, but in a
 * hydrogen-rich containment it is +0.8 and the drift is nearly twice it,
 * while in a heavy carrier gas it goes far enough negative to push small
 * particles back off the wall.
 *
 * WHAT THIS LEAVES OUT. Every wall of a space is treated as vertical: the
 * report adds the phoretic velocity to gravity at an upward-facing surface
 * and subtracts it at a downward-facing one, and the plant does not carry
 * which way a convection surface faces. Settling onto the floor is added to
 * the phoretic removal over the whole wall area, which is the report's rule
 * for the floor and over-counts a cold CEILING by twice the settling
 * velocity. Turbulent deposition (the third 'other' mechanism in the report)
 * is not here at all.
 */

/** Talbot's coefficients, as NUREG/CR-6189 p.33 writes them: momentum and
 *  thermal slip and the thermal-creep factor. The report gives C_s = 1.128
 *  for hard spheres and says the literature spreads it over 0.75 to 2.0;
 *  these are Talbot's own fitted values, the ones MELCOR carries. */
export const TALBOT_CS = 1.17;
export const TALBOT_CT = 2.18;
export const TALBOT_CM = 1.14;

/**
 * W/m-K - thermal conductivity of the particle. Thermophoresis is weak for a
 * particle that conducts well, because the gradient does not hold up across
 * it. NUREG/CR-6189 p.127-128 takes 0.13 to 42 for in-vessel (metallic to
 * oxide) aerosol and 0.21 to 8.4 for the more oxidic ex-vessel aerosol; 1 is
 * in the middle of the oxide range and of no use to better than a factor of
 * two. It only enters through k_gas/k_particle, which is ~0.05 here, so the
 * bracket it sits in is dominated by the Knudsen terms anyway.
 */
export const PARTICLE_CONDUCTIVITY = 1;

/**
 * Thermophoretic drift of a particle of diameter `d` toward a wall that is
 * taking `flux` W/m2 of SENSIBLE heat out of gas at `T` (m/s, positive
 * toward the wall). `mu`/`rho` are the gas viscosity and density, `kGas` its
 * conductivity.
 */
export function thermophoreticVelocity(
  d: number, lambda: number, mu: number, rho: number, kGas: number, T: number, flux: number,
): number {
  const Kn = 2 * lambda / d;
  const ratio = kGas / PARTICLE_CONDUCTIVITY;
  const bracket = (ratio + TALBOT_CT * Kn) /
    ((1 + 3 * TALBOT_CM * Kn) * (1 + 2 * ratio + 2 * TALBOT_CT * Kn));
  // grad(ln T) = q" / (k_gas T)
  return 2 * TALBOT_CS * (mu / rho) * slipCorrection(d, lambda) * bracket * flux / (kGas * T);
}

/**
 * m - collision diameters of the gases a containment atmosphere can hold, the
 * Lennard-Jones sigma of each (Hirschfelder, Curtiss and Bird, as tabulated
 * in Bird, Stewart and Lightfoot's appendix). They are needed only for the
 * scattering kernel below, which is a ratio of differences, so what matters
 * is that they are on one consistent scale.
 */
const COLLISION_DIAMETER: Partial<Record<keyof GasComposition, number>> = {
  N2: 3.798e-10, O2: 3.467e-10, H2: 2.827e-10, He: 2.551e-10,
  CO: 3.690e-10, CO2: 3.941e-10, Xe: 4.047e-10, Ar: 3.542e-10,
  HCl: 3.339e-10,
  // Not tabulated: estimated from the molar volume of condensed UO2. It is a
  // trace species wherever there is aerosol to deposit.
  FuelVapor: 5.0e-10,
};

/** m - steam's own collision diameter, the other half of every pair. */
export const STEAM_COLLISION_DIAMETER = 2.641e-10;
/** kg - the mass of one water molecule. */
const STEAM_MOLECULE = 0.018015 / 6.02214076e23;

/**
 * Waldmann and Schmitt's scattering kernel, in the empirical form they had to
 * use to match their measurements (NUREG/CR-6189 p.30):
 *
 *   sigma_12 = 0.95 [m_w - m_g]/[m_w + m_g] - 1.05 [s_w - s_g]/[s_w + s_g]
 *
 * for non-condensables of mean molecular mass `mGas` (kg) and mean collision
 * diameter `sigmaGas` (m). About -0.05 against air, +0.8 against hydrogen.
 */
export function scatteringKernel(mGas: number, sigmaGas: number): number {
  const m = STEAM_MOLECULE;
  const s = STEAM_COLLISION_DIAMETER;
  return 0.95 * (m - mGas) / (m + mGas) - 1.05 * (s - sigmaGas) / (s + sigmaGas);
}

/** The mean molecular mass (kg) and collision diameter (m) of the
 *  non-condensable gas in a space, mole-averaged over what is in it. A
 *  species with no tabulated diameter is a programming error, not a
 *  default. */
export function ncgMolecule(ncg: GasComposition): { mass: number; diameter: number } {
  let moles = 0, mass = 0, diameter = 0;
  for (const s of ALL_GAS_SPECIES) {
    if (isAerosolSpecies(s)) continue;
    const n = ncg[s] ?? 0;
    if (!(n > 0)) continue;
    const d = COLLISION_DIAMETER[s];
    if (d === undefined) throw new Error(`No collision diameter for gas species '${s}'`);
    moles += n;
    mass += n * GAS_PROPERTIES[s].molecularWeight / PARTICLES_PER_MOL;
    diameter += n * d;
  }
  // A space holding nothing but steam: the kernel these feed is multiplied
  // by the non-condensable mole fraction, which is zero there, so what is
  // returned only has to be a finite pair of numbers.
  if (!(moles > 0)) return { mass: STEAM_MOLECULE, diameter: STEAM_COLLISION_DIAMETER };
  return { mass: mass / moles, diameter: diameter / moles };
}

/**
 * Diffusiophoretic drift toward a wall the gas is being drawn into at
 * `stefan` m/s (the volumetric condensation rate per unit of wall area),
 * m/s. Negative where the slip of the non-condensables back out of the wall
 * beats the flow in - small particles in a heavy carrier gas - and the
 * caller takes that as no deposition rather than as particles coming off a
 * wall they were never on.
 */
export function diffusiophoreticVelocity(
  stefan: number, xNcg: number, sigma12: number, d: number, lambda: number,
): number {
  return (1 + slipCorrection(d, lambda) * sigma12 * xNcg) * stefan;
}

/**
 * SPRAYS: WHAT A FALLING DROP TAKES OUT OF THE CLOUD IT FALLS THROUGH.
 *
 * A drop of diameter D falling a distance H sweeps the gas in a cylinder
 * (pi/4) D^2 H, and catches the fraction E of the particles in it - E being
 * defined as exactly that ratio, so that all the hydrodynamics of the flow
 * around the drop is inside one number (NUREG/CR-5966 p.31). A spray putting
 * Q m3/s of water into a space of volume V therefore sends
 * Q / ((pi/6) D^3) drops a second through it, and
 *
 *   lambda = E (pi/4) D^2 H / V * Q / ((pi/6) D^3) = 1.5 Q H E / (D V)
 *
 * which is the regulatory form the report quotes (p.99): 1.5 F H (E/D) / V,
 * with E/D recommended as 10 1/m for 1000 um drops, falling to 1 1/m once
 * the airborne fraction is below 0.02. Those two numbers are what the
 * mechanistic efficiency below has to reproduce, and they are what the tests
 * check it against: the fall in E/D as the spray runs is the coarse end of
 * the distribution being taken out first, which this model gets from its own
 * two moments rather than from a table.
 *
 * THREE MECHANISMS, summed (NUREG/CR-5966 p.32-36). The report is explicit
 * that summing them is itself an assumption and lists it among its
 * uncertainties.
 *
 *  - IMPACTION. A particle with enough inertia cannot follow the gas around
 *    the drop. Langmuir's potential-flow and viscous-flow limits, blended on
 *    the drop's own Reynolds number. This is the mechanism that matters for
 *    anything micron-sized, and it switches off below a critical Stokes
 *    number: a drop in potential flow catches NOTHING by impaction below
 *    Stk = 1/12.
 *  - INTERCEPTION. A particle on a streamline that passes within its own
 *    radius of the surface touches it anyway. Goes as d/D, so it is what is
 *    left when impaction has switched off.
 *  - DIFFUSION. Brownian motion carries the finest particles across the
 *    streamlines, as a Sherwood number on the drop.
 *
 * Between impaction dying below a micron and diffusion only waking below
 * about 0.1 um there is a minimum in E - the Greenfield gap - right where a
 * fresh release sits (AEROSOL_SOURCE_DIAMETER is 0.2 um). A spray started
 * early therefore does far less than its flow suggests, and gets better as
 * the cloud coarsens: the interesting behaviour is that sprays and
 * agglomeration work together, which this model shows because it carries a
 * size at all.
 *
 * WHAT THIS LEAVES OUT. The drops are one diameter, not a distribution, and
 * they neither evaporate nor grow; the report's own uncertainty analysis
 * spreads the initial distribution over fine and coarse nozzle mixes. They
 * fall at their terminal velocity from the moment they leave the nozzle
 * (ballistic arcs out of an angled nozzle are in the report, p.40-43, and
 * would need the nozzle's aim). Coalescence between drops is not modelled,
 * nor is any region of the space the spray does not reach - the report
 * carries a bypass fraction for exactly that, and here a spray washes the
 * whole node. DIFFUSIOPHORETIC capture on the drops, as steam condenses onto
 * them, is left out, which is what the report does too (p.65: "the
 * contribution of this diffusiophoretic deposition late in the accident is
 * thought to be small"), though the plant is carrying the wall version of
 * exactly that physics. And the drops' own heat and mass transfer is not
 * here: a spray cools a room in this model only by the cold water arriving
 * in it, not by the drops condensing steam on the way down.
 */

/**
 * The shape factors the report carries for non-spherical particles: `chi`
 * the dynamic shape factor in the Stokes number, `gamma` the collision shape
 * factor in the interception efficiency (NUREG/CR-5966 p.33-35). Both are 1
 * for spheres, and the report's uncertainty analysis takes them up to 4 for
 * the chain agglomerates a real aerosol is made of - an agglomerate drifts
 * like a small particle and is intercepted like a large one. The cloud here
 * is spherical throughout (one density, one diameter from mass and count),
 * so both are 1, and raising them is a per-class property this model does
 * not have yet.
 */
export const PARTICLE_SHAPE_CHI = 1;
export const PARTICLE_SHAPE_GAMMA = 1;

/** The uncertain constant in Langmuir's potential-flow impaction efficiency,
 *  E = [Stk/(Stk + delta)]^2. NUREG/CR-5966 p.33 cites values between 0.25
 *  and 0.75; 0.5 is Langmuir and Blodgett's own. */
export const IMPACTION_DELTA = 0.5;

/** Below this Stokes number a drop in potential flow catches nothing by
 *  impaction, and between it and 0.2 the report interpolates. */
const STK_CRITICAL = 1 / 12;

/** N/m - surface tension of water, near enough over the range a containment
 *  spray runs in, for the Eotvos number that says whether a drop still
 *  falls as a sphere. */
const WATER_SURFACE_TENSION = 0.06;

/**
 * m/s - terminal velocity of a liquid drop of diameter `D` in gas of density
 * `rhoGas` and viscosity `mu`. The Best (Davies) number fixes the drag
 * without iterating, since N_D = C_D Re^2 contains no velocity:
 *
 *   N_D = 4 rho_gas (rho_drop - rho_gas) g D^3 / (3 mu^2)
 *
 * and NUREG/CR-5966 p.26 gives Re(N_D) as three fitted branches. Drops big
 * enough to flatten (Eotvos number over 0.5, which is about 2 mm of water in
 * air) are a different correlation in the report and are not a spray, so
 * asking for one is an error rather than an extrapolation.
 */
export function dropTerminalVelocity(D: number, rhoGas: number, mu: number, rhoDrop: number): number {
  const eotvos = 9.81 * (rhoDrop - rhoGas) * D * D / WATER_SURFACE_TENSION;
  if (eotvos > 0.5) {
    throw new Error(`[Aerosol] a ${(D * 1e3).toFixed(1)} mm drop (Eotvos ${eotvos.toFixed(2)}) is past the ` +
      `spherical-drop drag correlation, which holds to Eotvos 0.5 (~2 mm of water in air)`);
  }
  const N = 4 * rhoGas * (rhoDrop - rhoGas) * 9.81 * D * D * D / (3 * mu * mu);
  const L = Math.log10(N);
  const Re = N < 73
    ? N / 24 - 1.7569e-4 * N ** 2 + 6.9252e-7 * N ** 3 - 2.3027e-10 * N ** 4
    : N < 580
      ? 10 ** (-1.7095 + 1.33438 * L - 0.11591 * L * L)
      : 10 ** (-1.81391 + 1.34671 * L - 0.12427 * L * L + 0.006344 * L * L * L);
  return Re * mu / (rhoGas * D);
}

/** m2/s - Brownian diffusivity of a particle of diameter `d`, Stokes-Einstein
 *  with the slip correction (NUREG/CR-5966 p.36). */
export function particleDiffusivity(d: number, lambda: number, mu: number, T: number): number {
  return slipCorrection(d, lambda) * BOLTZMANN * T / (3 * Math.PI * mu * d);
}

/**
 * The fraction of the particles of diameter `d` in the gas a drop of
 * diameter `D` sweeps that the drop actually catches, falling at `U` m/s.
 * Impaction plus interception plus diffusion, each blended between the
 * viscous and potential flow limits on the drop's Reynolds number as
 * NUREG/CR-5966 p.33-35 does.
 */
export function dropCollectionEfficiency(
  d: number, D: number, U: number, rhoGas: number, mu: number, T: number, lambda: number,
): { impaction: number; interception: number; diffusion: number; total: number } {
  const Re = U * rhoGas * D / mu;
  // The transition blend the report applies to impaction and interception
  // alike: potential flow wins as the drop's Reynolds number grows.
  const blend = (viscous: number, potential: number): number => (viscous + Re * potential / 60) / (1 + Re / 60);

  // Stk = d^2 rho_p U C / (9 mu D chi) - with the slip correction, which the
  // report carries in the diffusivity and which matters for a particle whose
  // drag is already part-way to free-molecular.
  const Stk = d * d * AEROSOL_DENSITY * U * slipCorrection(d, lambda)
    / (9 * mu * D * PARTICLE_SHAPE_CHI);
  const square = (Stk / (Stk + IMPACTION_DELTA)) ** 2;
  const impPotential = Stk <= STK_CRITICAL ? 0
    : Stk >= 0.2 ? square : 8.57 * square * (Stk - STK_CRITICAL);
  const impViscous = Stk <= 1.214 ? 0
    : (1 + 0.75 * Math.log(2 * Stk) / (Stk - 1.214)) ** -2;
  const impaction = blend(impViscous, impPotential);

  const I = PARTICLE_SHAPE_GAMMA * d / D;
  const interception = blend(1.5 * I * I / Math.cbrt(1 + I), 3 * I);

  // Sh = 2 + 0.557 Re^(1/2) Sc^(1/3) over the Peclet number, four times:
  // the flux onto the whole sphere against what its cross-section sweeps.
  const Sc = mu / (rhoGas * particleDiffusivity(d, lambda, mu, T));
  const Pe = Re * Sc;
  const diffusion = Pe > 0 ? (4 / Pe) * (2 + 0.557 * Math.sqrt(Re) * Math.cbrt(Sc)) : 0;

  return { impaction, interception, diffusion, total: impaction + interception + diffusion };
}

/** What a spray is doing to the space it falls through. */
export interface SprayFlux {
  /** m3/s of water falling through the gas as drops. */
  flow: number;
  /** m it falls through that gas before it reaches the water or the floor. */
  fallHeight: number;
  /** m - the diameter of the drops, one size for all of them. */
  dropDiameter: number;
  /** kg/m3 - the gas they fall through, and the water they are made of. */
  rhoGas: number;
  rhoDrop: number;
}

/** 1/s at which a spray takes particles of diameter `d` out of `gasVolume`. */
export function sprayRemovalRate(
  spray: SprayFlux, d: number, gasVolume: number, mu: number, T: number, lambda: number,
): number {
  const { flow, fallHeight: H, dropDiameter: D } = spray;
  if (!(flow > 0) || !(H > 0) || !(D > 0) || !(gasVolume > 0)) return 0;
  const U = dropTerminalVelocity(D, spray.rhoGas, mu, spray.rhoDrop);
  const E = dropCollectionEfficiency(d, D, U, spray.rhoGas, mu, T, lambda).total;
  return 1.5 * flow * H * E / (D * gasVolume);
}

// =============================================================================
// POOL SCRUBBING: WHAT A BUBBLE LEAVES BEHIND IN THE WATER IT RISES THROUGH
// =============================================================================
//
// Gas that comes out of a pipe under a water level has to cross the pool as
// bubbles, and what it carries is mostly not with it when it surfaces. This
// is the single largest removal mechanism a BWR has: NUREG/CR-6153 puts the
// decontamination factor of a suppression pool at 20 to 100, against 2 or 3
// for the rise alone. The two halves are quite different, and the report is
// emphatic that the bigger one is not the one people model:
//
//   - EQUILIBRATION. A bubble arrives hot and full of steam and leaves at
//     the pool's temperature carrying only what saturation holds. The rest
//     condenses, and the bubble collapses onto its own contents. The wall
//     sweeps inward past particles that cannot diffuse out of its way (a
//     particle's diffusivity is five orders below a molecule's), so it
//     collects every one it passes, and the share it collects is simply the
//     share of the volume that goes. This is the term that makes a
//     suppression pool worth having, it does not care how deep the pool is,
//     and it switches off when the pool is hot enough to stop condensing -
//     which is why a saturated pool late in an accident scrubs so badly.
//
//   - RISE. Over the remaining volume, sedimentation and Brownian diffusion
//     put particles on the bubble wall as it climbs. This is the part that
//     scales with depth, and the report's own correlation makes it a factor
//     of about 2 per 1.5 m.
//
// Against both of these the bubble is expanding as the hydrostatic head
// comes off, so water evaporates into it and the outward flow pushes
// particles back off the wall. The report names that as the main resistance
// to decontamination during rise.
//
// WHAT IS NOT HERE. Inertial deposition from the circulation vortex inside
// the bubble: the report gives it only for an oblate ellipsoid of
// eccentricity E, and that expression goes negative below E = 1.25 and
// diverges as the bubble becomes spherical, so it cannot be evaluated for
// the near-spherical bubbles a sparger makes, and E itself is a parameter
// this model has no way to set. Leaving it out understates removal between
// about 0.2 and 2 um, where it is the mechanism that fills the gap between
// diffusion and settling. The rise coefficient here bottoms out at 0.42 1/m
// against the 0.445 1/m the report's own Monte Carlo correlates for depth,
// so whatever the uncounted inertial term contributes at the sizes that
// actually survive, it is not large. Also absent: bubble oscillation
// capture, breakup and coalescence on the way up, the plume of water a
// bubble swarm drags along with it (which carries bubbles up faster and so
// removes less), dissolution of CO2 and the like into the water, and the
// one percent of the discharge the report allows to bypass the pool
// altogether.

/**
 * m - the volume-equivalent diameter of the bubble an orifice of diameter
 * `orifice` makes, from the balance that detaches it: buoyancy on the
 * bubble against surface tension round the hole,
 *
 *   (pi/6) D^3 g (rho_l - rho_g) = pi orifice sigma
 *
 * This is the low-flow limit. At high flow the gas arrives faster than
 * buoyancy can carry bubbles away and they come off larger (the report's
 * chapter on bubble formation is mostly about that regime), so a vent
 * running hard scrubs somewhat worse than this says.
 */
export function bubbleDiameter(orifice: number, sigma: number, rhoLiquid: number, rhoGas: number): number {
  return Math.cbrt(6 * sigma * orifice / (9.81 * (rhoLiquid - rhoGas)));
}

/**
 * m/s - the rise velocity of a bubble of volume-equivalent diameter `D`
 * through water, by the correlation NUREG/CR-6153 p.131 adopts for
 * CONTAMINATED liquid, which is what a suppression pool is from the first
 * minute of an accident. Clean water lets a 2 mm bubble run away to nearly
 * 40 cm/s; contaminated water holds the whole range from 2 mm up to a
 * plateau near 23 cm/s, which is what the data show.
 */
export function bubbleRiseVelocity(
  D: number, rhoLiquid: number, muLiquid: number, sigma: number, rhoGas: number,
): number {
  const dRho = rhoLiquid - rhoGas;
  const morton = 9.81 * muLiquid ** 4 * dRho / (rhoLiquid * rhoLiquid * sigma ** 3);
  const eotvos = 9.81 * dRho * D * D / sigma;
  // muLiquid in poise, as the correlation is written
  const H = (4 / 3) * eotvos * morton ** -0.149 * ((muLiquid * 10) / 0.009) ** -0.14;
  // Past H = 1000 the bubble is a spherical cap and rises as sqrt(g D)
  if (H > 1000) return 0.735 * Math.sqrt(9.81 * D);
  const J = H <= 59.3 ? 0.94 * H ** 0.757 : 3.42 * H ** 0.441;
  return muLiquid / (rhoLiquid * D) * morton ** -0.149 * (J - 0.857);
}

/** A discharge that opens under a water level, and the bubbles it makes. */
export interface PoolVent {
  /** m of water standing over the opening. */
  depth: number;
  /** m - volume-equivalent diameter of the bubbles. */
  bubble: number;
  /**
   * 0-1, the share of the bubble's volume the pool takes away as it cools
   * and condenses what saturation will not hold. 0 where the pool is too
   * hot to take any, and the bubble instead grows.
   */
  shrink: number;
  /** Pa at the opening, which sets how fast the bubble expands on the way up. */
  pressure: number;
  /** kg/m3, Pa s, N/m - the water it rises through. */
  rhoLiquid: number;
  muLiquid: number;
  sigma: number;
  /** The gas in the bubble: density, viscosity, temperature, mean free path. */
  rhoGas: number;
  mu: number;
  T: number;
  lambda: number;
}

/**
 * m/s each - what puts a particle of diameter `d` on the wall of a bubble of
 * diameter `D` rising at `U`, and what takes it off again.
 *
 * Settling is the particle's own terminal velocity. Diffusion is Fuchs'
 * result for a bubble whose gas circulates (NUREG/CR-6153 p.206): over the
 * time the internal vortex carries a particle across the face of the bubble
 * it random-walks a distance sqrt(D t / pi), and everything within that of
 * the wall is taken, which gives V = 0.865 (D_diff U / D_B)^(1/2). The
 * report is candid that this derivation is peculiar and that the
 * alternatives (Kronig-Brink, stagnant gas) give several times less; it is
 * the one in general use.
 *
 * `expansion` is the outward Stefan flow of water evaporating into the
 * bubble as the head comes off it, which every mechanism has to push
 * against. Each is net of it: how the three should be summed at all is one
 * of the report's own listed uncertainties (NUREG/CR-6153 p.298), since
 * diffusion is a boundary-layer sweep rather than a velocity racing the
 * other two, and charging the outward flow against both of them in turn is
 * the pessimistic reading of it.
 */
export function bubbleDepositionVelocities(
  vent: PoolVent, d: number,
): { settling: number; diffusion: number; expansion: number } {
  const { bubble: D, mu, T, lambda } = vent;
  const U = bubbleRiseVelocity(D, vent.rhoLiquid, vent.muLiquid, vent.sigma, vent.rhoGas);
  const settling = settlingVelocity(d, lambda, mu);
  const diffusion = 0.8650 * Math.sqrt(particleDiffusivity(d, lambda, mu, T) * U / D);
  // The bubble's volume goes as 1/P and the head falls at rho g U, so the
  // wall moves out at (D/6)(rho_l g U / P) and the gas with it.
  const expansion = (D / 6) * vent.rhoLiquid * 9.81 * U / vent.pressure;
  // Where the outward flow is the faster, nothing lands. That is the
  // evaporation the report names as the resistance to decontamination
  // during rise, not a floor put under the arithmetic.
  return {
    settling: Math.max(0, settling - expansion),
    diffusion: Math.max(0, diffusion - expansion),
    expansion,
  };
}

/**
 * 1/m of rise at which a bubble of this size loses particles of diameter
 * `d`. Each mechanism is its deposition velocity over the area it actually
 * deposits on, divided by the volume that drains and the speed of the
 * climb: settling lands on the bubble's lower face alone, so it is
 * 1.5 J / (D U), while diffusion works over the whole surface and is
 * 6 V / (D U) (NUREG/CR-6153 p.206, p.211).
 */
export function bubbleRemovalCoefficient(vent: PoolVent, d: number): number {
  const U = bubbleRiseVelocity(vent.bubble, vent.rhoLiquid, vent.muLiquid, vent.sigma, vent.rhoGas);
  const v = bubbleDepositionVelocities(vent, d);
  return (1.5 * v.settling + 6 * v.diffusion) / (vent.bubble * U);
}

/**
 * 0-1, the share of particles of diameter `d` a pool takes out of the gas
 * that sparges through it: what the collapse takes as the bubble
 * equilibrates, and then what the rise takes off the remainder.
 */
export function poolScrubbedFraction(vent: PoolVent, d: number): number {
  if (!(vent.depth > 0) || !(vent.bubble > 0)) return 0;
  const left = (1 - Math.max(0, Math.min(1, vent.shrink)))
    * Math.exp(-bubbleRemovalCoefficient(vent, d) * vent.depth);
  return 1 - left;
}
