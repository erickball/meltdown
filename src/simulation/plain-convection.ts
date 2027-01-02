/**
 * Forced convection to liquids that are not water: which law holds goes by the
 * Prandtl number, and not by what the liquid is called.
 *
 * In a liquid metal (Pr ~0.01) conduction does most of the work however fast
 * it flows, and the turbulent laws for water are wrong in both directions.
 * Molten salt (Pr 5 to 20) follows the usual ones, but is often viscous enough
 * to be laminar, where those have no answer.
 */

/** Below this a liquid is a metal. Nothing lies between 0.05 and 1. */
const METAL = 0.1;
export const isLiquidMetal = (Pr: number): boolean => Pr < METAL;
const LAMINAR = 2300, TURBULENT = 4000;

/** Gnielinski (1976), friction by Konakov. */
function gnielinski(Re: number, Pr: number): number {
  const f8 = (1.8 * Math.log10(Re) - 1.5) ** -2 / 8;
  return f8 * (Re - 1000) * Pr / (1 + 12.7 * Math.sqrt(f8) * (Math.cbrt(Pr * Pr) - 1));
}

/**
 * Nusselt number in a passage.
 * @param viscosityRatio the liquid's viscosity in the stream over that at the wall
 * @param rough what a rough wall multiplies turbulent transfer by
 */
export function forcedNusselt(Re: number, Pr: number, viscosityRatio = 1, rough = 1): number {
  if (!(Re > 0)) return 0;
  // Seban and Shimazaki (1951), wall at one temperature. (Lyon's 7 in place of
  // 5 is for one heat flux.)
  if (Pr < METAL) return 5 + 0.025 * Math.pow(Re * Pr, 0.8);
  // Laminar with the wall at one temperature, and straight across between the
  // two as Gnielinski (2013) has it
  const wall = Math.pow(viscosityRatio, 0.11);
  if (Re <= LAMINAR) return 3.66 * wall;
  const share = Math.min(1, (Re - LAMINAR) / (TURBULENT - LAMINAR));
  return ((1 - share) * 3.66 + share * rough * gnielinski(Math.max(Re, TURBULENT), Pr)) * wall;
}

/** Liquid metal across a bank of tubes, on the tube's diameter and the speed in
 *  the gaps (Rickard, Dwyer and Dropkin 1958: mercury, staggered tubes). */
export const metalBankNusselt = (Pe: number): number => Pe > 0 ? 4.03 + 0.228 * Math.pow(Pe, 0.67) : 0;
