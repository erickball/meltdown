/**
 * Water/Steam Properties Module
 *
 * Re-exports the v4 (u,v) grid-based implementation.
 * This module uses a custom-built (u,v) grid from IAPWS-IF97 equations
 * with saturation-anchored interpolation for compressed liquid.
 */

export * from './water-properties-v4';
import { saturatedLiquidEnergy, saturatedLiquidDensity } from './water-properties-v4';

/**
 * Surface tension of water against its own vapor - IAPWS R1-76(2014):
 *   sigma = B tau^mu (1 + b tau),  tau = 1 - T/Tc
 * with B = 235.8 mN/m, b = -0.625, mu = 1.256. Valid from the triple point
 * to the critical point, where it vanishes - and a vanishing sigma is not a
 * degenerate corner but the physics itself: no interface, nothing to
 * stratify, which is exactly what the phase-separation model needs there.
 */
export function surfaceTension(T_K: number): number {
  const tau = 1 - T_K / 647.096;
  if (tau <= 0) return 0;   // at/above critical: no liquid-vapor interface
  return 235.8e-3 * Math.pow(tau, 1.256) * (1 - 0.625 * tau);
}

/**
 * Dynamic viscosity of saturated liquid water (Pa s).
 *
 * Vogel-Fulcher-Tammann form fitted to the IAPWS saturated-liquid line:
 *   mu = A exp(B / (T - C)),  A = 2.414e-5, B = 570.6, C = 140.0
 * This is the classic three-parameter water fit; it holds to a few percent
 * from the triple point to ~250 C and degrades gracefully above that.
 *
 * The temperature dependence is the point of having it at all: water is ten
 * times less viscous at 150 C than at 20 C, and any film or boundary layer
 * built on a single room-temperature value is wrong by that factor wherever
 * it matters. Near the critical point the fit has no physics left in it, so
 * it is blended onto the critical viscosity over the last 20 K rather than
 * being allowed to run away.
 */
export function liquidViscosity(T_K: number): number {
  const MU_CRIT = 3.95e-5;   // Pa s, IAPWS value at 647.096 K
  const T = Math.min(T_K, 647.096);
  const vft = 2.414e-5 * Math.exp(570.6 / Math.max(T - 140.0, 1));
  // Last 20 K: cross-fade onto the critical value, where the fit is spent.
  const blend = Math.min(1, Math.max(0, (T - 627.096) / 20));
  return (1 - blend) * vft + blend * MU_CRIT;
}

/**
 * Thermal conductivity of saturated liquid water (W/m-K).
 *
 * Quadratic in temperature, fitted to the IAPWS saturated-liquid line at
 * 300/450/600 K and within ~1.5% of it from the triple point to 640 K: it
 * rises from 0.57 at the triple point to a maximum of 0.685 near 415 K and
 * falls to 0.41 by 640 K. The MAXIMUM is the part worth keeping - a
 * monotonic fit gets the sign of the trend wrong over half the range a
 * plant visits.
 */
export function liquidThermalConductivity(T_K: number): number {
  const T = Math.min(Math.max(T_K, 273.15), 647.096);
  return -0.27279 + 4.6043e-3 * T - 5.5356e-6 * T * T;
}

/** Half-width of the central differences below (K). */
const DERIV_STEP = 0.5;

/**
 * Specific heat of saturated liquid water (J/kg-K), as the slope of the
 * saturated-liquid energy curve the tables already carry:
 *
 *   c_sat = du_f/dT     (the P dv/dT term is under a per cent for liquid
 *                        water below ~300 C, where cp and c_sat agree)
 *
 * Differenced rather than fitted on purpose. Water's cp is 4.18 kJ/kg-K
 * across most of the range and then climbs steeply - 5.7 at 300 C, 8 at
 * 350 - and every closed form that captures the near-critical rise gets the
 * flat part wrong or vice versa. The table already knows the shape; asking it
 * costs two lookups and introduces no constant that can drift away from the
 * data it was fitted to.
 */
export function liquidSpecificHeat(T_K: number): number {
  const T = Math.min(Math.max(T_K, 273.16), 646.0);
  const lo = Math.max(T - DERIV_STEP, 273.16);
  const hi = Math.min(T + DERIV_STEP, 646.5);
  const cp = (saturatedLiquidEnergy(hi) - saturatedLiquidEnergy(lo)) / (hi - lo);
  // The curve is monotonic and steepening, so this slope is positive
  // everywhere the table is defined: sweeping 273.16-646.0 K in 1 mK steps,
  // the smallest value it takes is 4178.7 J/kg-K at 312.6 K (measured by
  // differencing saturatedLiquidEnergy across the range; reproducible in a
  // dozen lines if it ever needs rechecking). A
  // non-positive or non-finite slope therefore does not mean "water is
  // unusual here" - it means the argument was NaN or the table is corrupt,
  // and substituting a plausible 4180 would hide a NaN that then wanders
  // into a Prandtl number and out into every correlation downstream.
  if (!(cp > 0)) {
    throw new Error(
      `[WaterProps] liquidSpecificHeat: du_f/dT came out ${cp} J/kg-K, which is ` +
      `not positive. Requested T_K=${T_K} (used T=${T} K, differenced over ` +
      `${lo}..${hi} K: u_f=${saturatedLiquidEnergy(lo)} .. ${saturatedLiquidEnergy(hi)} J/kg). ` +
      `The saturated-liquid energy curve is monotonic over the whole table, so ` +
      `either T_K is NaN/non-finite or the steam table failed to load. No ` +
      `fallback cp is substituted on purpose - find the caller that passed this T.`);
  }
  return cp;
}

/**
 * Volumetric thermal expansivity of saturated liquid water (1/K):
 *
 *   beta = -(1/rho) drho/dT
 *
 * This is what makes liquid natural convection go, and it is the one place
 * where borrowing the ideal-gas beta = 1/T would be badly wrong: water's is
 * 2.1e-4 at 20 C, ten times smaller, and it climbs to 2.7e-3 by 300 C and
 * diverges at the critical point. That divergence is not a nuisance - it is
 * why near-critical natural circulation is so vigorous, and any fit that
 * tames it also flattens the low end, where water famously passes through
 * ZERO expansivity at its 4 C density maximum. Differencing the table gets
 * all three regimes for free.
 */
export function liquidThermalExpansivity(T_K: number): number {
  const T = Math.min(Math.max(T_K, 273.16), 646.0);
  const lo = Math.max(T - DERIV_STEP, 273.16);
  const hi = Math.min(T + DERIV_STEP, 646.5);
  const rhoLo = saturatedLiquidDensity(lo);
  const rhoHi = saturatedLiquidDensity(hi);
  const rho = 0.5 * (rhoLo + rhoHi);
  // Saturated liquid is never weightless: over 273.16-646.0 K the smallest
  // density this average takes is 397 kg/m3, at the top of the range (swept
  // over saturatedLiquidDensity), and hi > lo holds at both ends of the
  // clamped interval. So the degenerate case is not a near-critical water
  // quirk to be papered over with the ideal-gas beta = 1/T - it is a NaN T_K
  // or a table that did not load, and 1/T would quietly inject a beta ten
  // times too large (or NaN) into every liquid natural-circulation loop.
  if (!(rho > 0) || !(hi > lo)) {
    throw new Error(
      `[WaterProps] liquidThermalExpansivity: saturated-liquid density averaged ` +
      `${rho} kg/m3 over ${lo}..${hi} K (rho_lo=${rhoLo}, rho_hi=${rhoHi}) for ` +
      `requested T_K=${T_K} (used T=${T} K). Saturated liquid water is 397-1000 ` +
      `kg/m3 everywhere in the table, so either T_K is NaN/non-finite or the ` +
      `steam table failed to load. No fallback beta is substituted on purpose.`);
  }
  return -(rhoHi - rhoLo) / ((hi - lo) * rho);
}
