/**
 * Heat and vapour across the still surface between a vessel's two regions
 * (two-region.ts), as rates up through it.
 *
 * The surface itself is at the temperature Ti where what the water brings to
 * it is what leaves it:
 *   h_l (T_l - Ti) = h_g (Ti - T_g) + m h_fg
 * with the vapour in equilibrium there. Vapour leaves by diffusion through
 * the gas, with the flow it makes itself (Stefan), as on a cold wall
 * (condensationCoeff in rate-operators.ts):
 *   m = c k_m M ln((1 - y_g) / (1 - y_i)),   y_i = Psat(Ti) / P
 * and comes the other way where the gas is the wetter. With no gas in the
 * steam nothing holds it back: Ti is saturation, and the heat sets the rate.
 *
 * Both sides are level plates (McAdams): 0.15 Ra^(1/3) where the layer at the
 * surface tends away from it, 0.27 Ra^(1/4) where it lies there, over the 2 of
 * a layer that only conducts. Water under hot steam lies there, which is what
 * keeps a pressurizer's steam hot; a warm pool turns over and steams.
 */
import {
  liquidSpecificHeat, liquidThermalConductivity, liquidThermalExpansivity, liquidViscosity,
  saturatedLiquidDensity, saturatedLiquidEnergy, saturatedVaporDensity, saturatedVaporEnergy, saturationPressure, saturationTemperature,
} from '../water-properties';
import { averageMolecularWeight, diffusivityInMixture } from '../gas-properties';
import { P_CRITICAL } from '../otsg';
import type { FlowNode } from '../types';
import { vaporPropsFor } from './rate-operators';

const g = 9.81, R = 8.314462618, M_H2O = 0.018015;

/** Nusselt number of a level surface `L` across. `turns` is the density the
 *  layer on it differs by from the fluid beyond, as a part of it: positive
 *  where that takes the layer away from the surface (light under the gas,
 *  heavy over the water). */
function plate(turns: number, L: number, rho: number, mu: number, k: number, cp: number): number {
  const Ra = g * Math.abs(turns) * L ** 3 * rho * rho * cp / (mu * k);
  return 2 + (turns > 0 ? 0.15 * Math.cbrt(Ra) : 0.27 * Math.pow(Ra, 0.25));
}

/** Per m2 of surface: kg/s of water and W of energy (as enthalpy) going up. */
export interface SurfaceFlux { m: number; H: number; T: number }

export function surfaceFlux(lower: FlowNode, upper: FlowNode, area: number): SurfaceFlux | undefined {
  const P = upper.fluid.pressure, Tl = lower.fluid.temperature, Tg = upper.fluid.temperature;
  if (P >= P_CRITICAL) return undefined; // there is no surface
  const L = Math.sqrt(4 * area / Math.PI);
  const gas = vaporPropsFor(upper), n = gas.nSteam + gas.nNcg, y = gas.nSteam / n;
  const Tsat = saturationTemperature(P);
  const kl = liquidThermalConductivity(Tl), mul = liquidViscosity(Tl), cpl = liquidSpecificHeat(Tl);
  const rhol = lower.fluid.mass / lower.volume, betal = liquidThermalExpansivity(Tl);
  const Mg = gas.nNcg > 0 ? averageMolecularWeight(upper.fluid.ncg!) : 0;
  const Mbulk = y * M_H2O + (1 - y) * Mg;
  const D = gas.nNcg > 0 ? diffusivityInMixture('H2O', upper.fluid.ncg!, gas.nSteam, Tg, P) : 0;
  const lewis = D > 0 ? Math.cbrt(gas.mu / (gas.rho_g * D) / gas.Pr) : 0;
  const at = (T: number): { heat: number; toGas: number; diffuses: number } => {
    const yi = Math.min(1, saturationPressure(T) / P), Mi = yi * M_H2O + (1 - yi) * Mg;
    // (rho goes as M/T; the difference over the mean of the two)
    const a = Mbulk / Tg, b = Mi / T, NuG = plate(2 * (a - b) / (a + b), L, gas.rho_g, gas.mu, gas.k, gas.cpMass);
    const NuL = plate(betal * (Tl - T), L, rhol, mul, kl, cpl);
    return {
      heat: NuL * kl / L * (Tl - T), toGas: NuG * gas.k / L * (T - Tg),
      diffuses: gas.nNcg > 0 ? P / (R * Tg) * NuG * lewis * D / L * M_H2O * Math.log((1 - y) / (1 - yi)) : 0,
    };
  };
  let T = Tsat;
  if (gas.nNcg > 0) {
    // What comes less what leaves only falls with Ti. It is most often
    // between the two; a dry gas takes it below both, a fog above
    const over = (x: number): number => { const r = at(x); return r.heat - r.toGas - r.diffuses * enthalpyOfEvaporation(x); };
    let lo = Math.min(Tl, Tg, Tsat), hi = Math.min(Tsat, Math.max(Tl, Tg));
    while (over(lo) < 0) { hi = lo; lo *= 0.98; }
    while (hi < Tsat && over(hi) > 0) { lo = hi; hi = Math.min(Tsat, hi * 1.02); }
    for (let i = 0; i < 60 && hi - lo > 1e-9 * hi; i++) {
      T = (lo + hi) / 2;
      if (over(T) > 0) lo = T; else hi = T;
    }
    T = (lo + hi) / 2;
  }
  const s = at(T), m = (s.heat - s.toGas) / enthalpyOfEvaporation(T);
  return { m, H: s.toGas + m * (saturatedVaporEnergy(T) + saturationPressure(T) / saturatedVaporDensity(T)), T };
}

function enthalpyOfEvaporation(T: number): number {
  return saturatedVaporEnergy(T) - saturatedLiquidEnergy(T)
    + saturationPressure(T) * (1 / saturatedVaporDensity(T) - 1 / saturatedLiquidDensity(T));
}
