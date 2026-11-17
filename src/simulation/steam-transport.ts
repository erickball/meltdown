/**
 * Transport properties of water vapour: dynamic viscosity and thermal
 * conductivity, from the IAPWS releases.
 *
 *   mu      IAPWS R12-08, "Release on the IAPWS Formulation 2008 for the
 *           Viscosity of Ordinary Water Substance"
 *   lambda  IAPWS R15-11, "Release on the IAPWS Formulation 2011 for the
 *           Thermal Conductivity of Ordinary Water Substance"
 *
 * Both are functions of (T, rho), which is what this model has to hand: the
 * flow nodes carry temperature and density directly, so neither needs a
 * pressure inversion.
 *
 * WHY THIS EXISTS. The tube-side film coefficients in otsg.ts were four fixed
 * constants, justified by a comment saying the gas shell is the limiting
 * resistance "by an order of magnitude". That is true in the boiling section
 * (25 kW/m2-K against helium's ~1.6) but false in the superheat section: at
 * 1.2 kW/m2-K the steam film is the LARGEST of the three resistances there,
 * about half the total. A once-through boiler's steam-side film therefore has
 * to be computed, not assumed - and once it is computed it responds to bore,
 * which is what makes a stepped tube's superheat end behave differently from
 * its feed end (Dittus-Boelter gives h ~ bore^-1.8).
 *
 * ACCURACY NEEDED. For Dittus-Boelter, h ~ mu^-0.4 * k^0.6, so 10% in
 * viscosity is 4% in the film and 10% in conductivity is 6%. These
 * formulations are far better than that over the range a boiler uses; the
 * approximations below are what to watch, not the correlations.
 *
 * Reference constants are common to both releases (R12-08 Eqs. 1-4,
 * R15-11 Eqs. 1-4).
 */

/** K - reference temperature, the critical temperature. */
const T_STAR = 647.096;
/** kg/m3 - reference density, the critical density. */
const RHO_STAR = 322.0;
/** Pa s - reference viscosity (R12-08 Eq. 4). */
const MU_STAR = 1.0e-6;
/** W/m-K - reference thermal conductivity (R15-11 Eq. 4). */
const LAMBDA_STAR = 1.0e-3;

// ---------------------------------------------------------------------------
// Viscosity - IAPWS R12-08
// ---------------------------------------------------------------------------

/** R12-08 Table 1: coefficients H_i of the dilute-gas limit mu_0(T). */
const H_I = [1.67752, 2.20462, 0.6366564, -0.241605];

/**
 * R12-08 Table 2: coefficients H_ij of the finite-density factor
 * mu_1(T, rho), as [i][j] with the zeros the release leaves implicit.
 * i runs 0..5, j runs 0..6.
 */
const H_IJ: number[][] = [
  // j:      0              1              2              3             4             5             6
  [ 5.20094e-1,  2.22531e-1, -2.81378e-1,  1.61913e-1, -3.25372e-2, 0,           0          ], // i=0
  [ 8.50895e-2,  9.99115e-1, -9.06851e-1,  2.57399e-1,  0,          0,           0          ], // i=1
  [-1.08374,     1.88797,    -7.72479e-1,  0,           0,          0,           0          ], // i=2
  [-2.89555e-1,  1.26613,    -4.89837e-1,  0,           6.98452e-2, 0,          -4.35673e-3 ], // i=3
  [ 0,           0,          -2.57040e-1,  0,           0,          8.72102e-3,  0          ], // i=4
  [ 0,           1.20573e-1,  0,           0,           0,          0,          -5.93264e-4 ], // i=5
];

/**
 * The region where R12-08's critical enhancement mu_2 contributes more than
 * 2% of the viscosity (R12-08 Eq. 13). Outside it the enhancement is smaller
 * than the formulation's own uncertainty, so mu_2 = 1 is exact enough and the
 * release itself says so (Sec. 2.8).
 *
 * A boiler never goes here: at 16.5 MPa the densest steam in the bundle is
 * saturated vapour at about 107 kg/m3, well below the 245.8 floor. The check
 * exists so that if some future plant DOES run a near-critical secondary, it
 * says so instead of quietly reading 9% low.
 */
const MU2_T_LO = 645.91, MU2_T_HI = 650.77;
const MU2_RHO_LO = 245.8, MU2_RHO_HI = 405.3;

/**
 * Dynamic viscosity of water/steam (Pa s), IAPWS R12-08 Eq. (10), with the
 * critical enhancement mu_2 taken as 1.
 *
 * Valid over the release's full range of validity; `rho` is the actual
 * density, so this serves vapour, liquid and supercritical states alike.
 * Throws inside the narrow near-critical region where mu_2 matters.
 */
export function waterViscosity(T_K: number, rho: number): number {
  if (!(T_K > 0) || !(rho > 0)) {
    throw new Error(
      `[steam-transport] viscosity needs a positive temperature and density, got ` +
      `T=${T_K} K, rho=${rho} kg/m3.`);
  }
  if (T_K > MU2_T_LO && T_K < MU2_T_HI && rho > MU2_RHO_LO && rho < MU2_RHO_HI) {
    throw new Error(
      `[steam-transport] T=${T_K.toFixed(2)} K, rho=${rho.toFixed(1)} kg/m3 is inside the ` +
      `near-critical region (${MU2_T_LO}-${MU2_T_HI} K, ${MU2_RHO_LO}-${MU2_RHO_HI} kg/m3) where ` +
      `IAPWS R12-08's critical enhancement mu_2 exceeds 2% of the viscosity. This ` +
      `implementation omits mu_2, so it would read low here. Implement R12-08 Eqs. 14-19 ` +
      `(which need the correlation length from the equation of state) before running a ` +
      `near-critical fluid.`);
  }
  const Tb = T_K / T_STAR;
  const rb = rho / RHO_STAR;

  // mu_0: dilute-gas limit, R12-08 Eq. (11).
  //   mu_0 = 100 sqrt(Tb) / sum_i (H_i / Tb^i)
  let denom = 0;
  for (let i = 0; i < H_I.length; i++) denom += H_I[i] / Math.pow(Tb, i);
  const mu0 = 100 * Math.sqrt(Tb) / denom;

  // mu_1: finite-density contribution, R12-08 Eq. (12).
  //   mu_1 = exp( rb * sum_i (1/Tb - 1)^i * sum_j H_ij (rb - 1)^j )
  let sum = 0;
  for (let i = 0; i < H_IJ.length; i++) {
    let inner = 0;
    for (let j = 0; j < H_IJ[i].length; j++) {
      const h = H_IJ[i][j];
      if (h !== 0) inner += h * Math.pow(rb - 1, j);
    }
    sum += Math.pow(1 / Tb - 1, i) * inner;
  }
  const mu1 = Math.exp(rb * sum);

  return MU_STAR * mu0 * mu1;
}

// ---------------------------------------------------------------------------
// Thermal conductivity - IAPWS R15-11
// ---------------------------------------------------------------------------

/** R15-11 Table 1: coefficients L_k of the dilute-gas limit lambda_0(T). */
const L_K = [2.443221e-3, 1.323095e-2, 6.770357e-3, -3.454586e-3, 4.096266e-4];

/** R15-11 Table 2: coefficients L_ij of lambda_1(T, rho), as [i][j]. */
const L_IJ: number[][] = [
  [ 1.60397357, -0.646013523,  0.111443906,  0.102997357, -0.0504123634,  0.00609859258],
  [ 2.33771842, -2.78843778,   1.53616167,  -0.463045512,  0.0832827019, -0.00719201245],
  [ 2.19650529, -4.54580785,   3.55777244,  -1.40944978,   0.275418278,  -0.0205938816 ],
  [-1.21051378,  1.60812989,  -0.621178141,  0.0716373224, 0,             0            ],
  [-2.7203370,   4.57586331,  -3.18369245,   1.1168348,    -0.19268305,   0.012913842  ],
];

/**
 * Thermal conductivity of water/steam (W/m-K), IAPWS R15-11 Eq. (15), with
 * the critical enhancement lambda_2 OMITTED.
 *
 * APPROXIMATION, and the one place in this module worth arguing about.
 * R15-11's lambda_2 is ADDITIVE and reaches much further from the critical
 * point than viscosity's multiplicative mu_2 does. From the release's own
 * verification points (R15-11 Table 5, all at 647.35 K):
 *
 *     rho (kg/m3)    lambda_2 / lambda
 *        1             0.0000025
 *      122             0.155
 *      222             0.511
 *      322             0.822
 *
 * A boiler at 16.5 MPa is not safely clear of this. Saturated steam there is
 * about 107 kg/m3 at 624 K, so the COLD END of a superheat section sits in
 * reach of the enhancement and this function can read some percent low there;
 * by the hot end (about 50 kg/m3 at 838 K) it is negligible. Since
 * h ~ k^0.6, a 15% shortfall in k is about 9% in the film and - with the
 * steam film roughly half the superheat resistance - about 5% in the local
 * overall U, confined to the start of the superheater.
 *
 * Computing lambda_2 properly (R15-11 Eqs. 18-24) needs cp, cv and
 * (d rho / d p)_T from the equation of state, which this model does not
 * expose for vapour. Doing it is a separate piece of work; until then this is
 * a documented bound, not a hidden one.
 */
export function waterThermalConductivity(T_K: number, rho: number): number {
  if (!(T_K > 0) || !(rho > 0)) {
    throw new Error(
      `[steam-transport] thermal conductivity needs a positive temperature and density, ` +
      `got T=${T_K} K, rho=${rho} kg/m3.`);
  }
  const Tb = T_K / T_STAR;
  const rb = rho / RHO_STAR;

  // lambda_0: dilute-gas limit, R15-11 Eq. (16).
  //   lambda_0 = sqrt(Tb) / sum_k (L_k / Tb^k)
  let denom = 0;
  for (let k = 0; k < L_K.length; k++) denom += L_K[k] / Math.pow(Tb, k);
  const lambda0 = Math.sqrt(Tb) / denom;

  // lambda_1: finite-density contribution, R15-11 Eq. (17).
  let sum = 0;
  for (let i = 0; i < L_IJ.length; i++) {
    let inner = 0;
    for (let j = 0; j < L_IJ[i].length; j++) {
      const l = L_IJ[i][j];
      if (l !== 0) inner += l * Math.pow(rb - 1, j);
    }
    sum += Math.pow(1 / Tb - 1, i) * inner;
  }
  const lambda1 = Math.exp(rb * sum);

  return LAMBDA_STAR * lambda0 * lambda1;
}

/**
 * Prandtl number of water vapour from its own transport properties.
 *
 * `cpMass` (J/kg-K) comes from the caller because the steam tables own it;
 * this module deliberately holds no thermodynamic data of its own.
 */
export function steamPrandtl(T_K: number, rho: number, cpMass: number): number {
  if (!(cpMass > 0)) {
    throw new Error(`[steam-transport] Prandtl number needs a positive cp, got ${cpMass} J/kg-K.`);
  }
  return cpMass * waterViscosity(T_K, rho) / waterThermalConductivity(T_K, rho);
}

/**
 * Turbulent forced-convection film coefficient inside a tube (W/m2-K),
 * Dittus-Boelter: Nu = 0.023 Re^0.8 Pr^0.4, h = Nu k / D.
 *
 * The 0.4 exponent is the HEATING form, which is what a boiler tube does.
 *
 * `massFlux` is G = mdot / A (kg/m2-s) through the bore, so the caller does
 * not have to re-derive the velocity: Re = G D / mu.
 *
 * Returns 0 at no flow rather than throwing - a dry, stalled tube has no
 * forced film, and the caller blends in a natural-convection term. Below
 * Re 1e4 Dittus-Boelter is out of its range, so the laminar/transition region
 * is scaled down linearly to zero at Re = 0 instead of being extrapolated:
 * crude, but the alternative is a correlation reading a film it cannot
 * justify, and at those flows the tube is not the controlling resistance.
 */
export function tubeSideFilm(
  T_K: number, rho: number, cpMass: number, massFlux: number, bore: number,
): number {
  if (!(bore > 0)) {
    throw new Error(`[steam-transport] tube film needs a positive bore, got ${bore} m.`);
  }
  const G = Math.abs(massFlux);
  if (!(G > 0)) return 0;
  const mu = waterViscosity(T_K, rho);
  const k = waterThermalConductivity(T_K, rho);
  const Pr = cpMass * mu / k;
  const Re = G * bore / mu;
  const h = 0.023 * Math.pow(Re, 0.8) * Math.pow(Pr, 0.4) * k / bore;
  return Re >= 1e4 ? h : h * (Re / 1e4);
}
