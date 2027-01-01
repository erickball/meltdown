/**
 * What a turbine condenser's tubes take out of the steam round them.
 *
 * The cooling water comes in at `heatSinkTemp`, as much of it as its pump is
 * moving. The tubes' conductance UA is the rated one, which already holds the
 * water inside, the tube wall and the film of condensate.
 *
 * AIR (or hydrogen, or nitrogen) gets in the way twice. Its pressure adds to the
 * steam's, which the fluid state sees to. And it does not condense: the steam
 * carries it to the tubes and leaves it there, so that the steam behind has to
 * diffuse through it. That is the same Stefan flow as condensation on a cold wall
 * (condensationCoeff in rate-operators.ts), here on tubes swept by the steam.
 * The temperature under the gas, T_i, is where what gets through the gas equals
 * what the tubes take away:
 *
 *   A [h_s (T - T_i) + c k_m ln((1 - y_i)/(1 - y)) M h_fg] = C (1 - e^(-UA/C)) (T_i - T_water)
 *
 * With no gas T_i is the steam's own temperature.
 *
 * SIMPLIFICATION: the gas is mixed evenly through the shell. In a real one it is
 * swept to the coldest tubes and blankets those first, so a little air does more
 * harm than it does here. Nor is there an ejector to take it out again.
 */
import { requireWater } from '../coolant';
import type { FlowNode, SimulationState } from '../types';
import { diffusivityInMixture } from '../gas-properties';
import * as Water from '../water-properties';
import { naturalConvectionCoeff, nodeThroughput, vaporPropsFor } from './rate-operators';

const CP_COOLING_WATER = 4186;   // J/kg-K
const M_H2O = 0.018015;          // kg/mol
/** m - outside diameter of a condenser tube: one inch, the usual size. */
const TUBE_OD = 0.0254;
/** W/m²-K - clean overall coefficient a condenser is sized with (HEI standards give
 *  2700 to 3500 at 2 m/s in the tubes). It is how many m² of tube the UA stands for. */
const OVERALL_COEFFICIENT = 3000;

/** Heat into the cooling water (W). */
export function condenserDuty(node: FlowNode, state: SimulationState): number {
  requireWater(node, 'a condenser');
  const { heatSinkTemp: Tw, coolingWaterFlow, condenserUA: UA } = node;
  if (Tw === undefined || coolingWaterFlow === undefined || UA === undefined) {
    throw new Error(`[Condenser] '${node.id}' has no cooling water temperature, flow or tube conductance`);
  }
  let flow = coolingWaterFlow;
  if (node.coolingWaterPumpId !== undefined) {
    const pump = state.components.pumps.get(node.coolingWaterPumpId);
    if (!pump) throw new Error(`[Condenser] '${node.id}' has lost its cooling water pump '${node.coolingWaterPumpId}'`);
    flow *= pump.effectiveSpeed;
  }
  const T = node.fluid.temperature;
  if (!(flow > 0) || T <= Tw) return 0;
  const C = flow * CP_COOLING_WATER;
  const perKelvin = -Math.expm1(-UA / C) * C;

  // A gas cooler is rated from the gas itself: its film is in the UA already
  if (node.coolsGas) return perKelvin * (T - Tw);

  const gas = vaporPropsFor(node);
  if (!(gas.nNcg > 0)) return perKelvin * (T - Tw);

  const area = UA / OVERALL_COEFFICIENT;
  const throughGas = steamThroughGas(node, state, gas);
  // Falling in T_i on one side and rising on the other: one crossing, between
  // the water (nothing taken away) and the steam (nothing coming through)
  let lo = Tw, hi = T;
  for (let i = 0; i < 40; i++) {
    const Ti = (lo + hi) / 2;
    if (area * throughGas(Ti) > perKelvin * (Ti - Tw)) lo = Ti; else hi = Ti;
  }
  return perKelvin * ((lo + hi) / 2 - Tw);
}

/** The heat flux (W/m²) through the gas against tubes standing at a temperature. */
function steamThroughGas(
  node: FlowNode, state: SimulationState, gas: ReturnType<typeof vaporPropsFor>,
): (Ti: number) => number {
  const { k, mu, cpMass, Pr, rho_g, nSteam, nNcg } = gas;
  const T = node.fluid.temperature, P = node.fluid.pressure;
  // The steam slows from what comes in to nothing as it condenses; the
  // throughput, half of what goes in and out, is the mean of that. It crosses
  // the tubes over the shell's plan area.
  const speed = nodeThroughput(state, node.id) / (rho_g * node.volume / node.height!);
  // Zukauskas, crossflow over a bank of tubes
  const forced = 0.27 * Math.pow(rho_g * speed * TUBE_OD / mu, 0.63) * Math.pow(Pr, 0.36) * k / TUBE_OD;
  const y = nSteam / (nSteam + nNcg);
  const D = diffusivityInMixture('H2O', node.fluid.ncg!, nSteam, T, P);
  const Sc = mu / (rho_g * D);
  const latent = M_H2O * Water.heatOfVaporization(T) * P / (8.31446 * T);   // J per m³ of gas, all of it steam
  return Ti => {
    const natural = naturalConvectionCoeff((T - Ti) / T, rho_g, mu, k, cpMass, TUBE_OD);
    const h = Math.cbrt(natural ** 3 + forced ** 3);
    const km = h / k * D * Math.cbrt(Sc / Pr);   // m/s, by the likeness of heat and mass transfer
    const yi = Water.saturationPressure(Ti) / P;
    return h * (T - Ti) + (yi < y ? latent * km * Math.log((1 - yi) / (1 - y)) : 0);
  };
}
