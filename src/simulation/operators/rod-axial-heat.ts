/**
 * Heat going along a bundle of rods, from one section to the next.
 *
 * CONDUCTION in the pellets and the cladding is small: a few square metres of
 * poor conductor, half a metre from middle to middle.
 *
 * RADIATION along the passages between the rods is not, once they are hot. A
 * passage is a tube whose wall takes in and gives back all that falls on it.
 * Light in it goes from wall to wall like the molecules of a rarefied gas in a
 * capillary, and Knudsen's result carries over: with E = sigma T^4 the flux
 * along a tube much longer than its width D is
 *
 *   q = (4/3) D dE/dz
 *
 * whatever the wall's emissivity (what a grey wall does not absorb it scatters,
 * and in a wall that changes slowly along its length the light has the wall's
 * own E). In terms of conductivity that is (16/3) D sigma T^3: for a 4 cm
 * passage 0.3 W/m-K at 300 K and 200 at 2600 K, against 3 to 7 for UO2.
 *
 * In series with it at each end stands getting the heat off the rods, 1/(e S).
 * With all the rods there that is nothing; as they melt away it closes the path.
 *
 * Water is opaque to it. The part of the way that is under the froth carries
 * nothing, so the path closes as the water comes up.
 *
 * Left out: steam between the rods absorbing some of it (a few cm of steam at
 * 1 bar takes about a tenth). What the top of the bundle radiates to the walls
 * and cover over it is in pool-enclosure.ts; its foot and its sides radiate
 * nothing.
 */
import type { SimulationState, ThermalConnection, ThermalNode } from '../types';
import { SIGMA_SB } from '../graphite';
import { SOLID_DENSITY, solidThermalConductivity } from '../solid-properties';
import { nodeVoidProfile } from './phase-profile';

/** As film boiling on rods takes it. */
export const OXIDIZED_CLAD_EMISSIVITY = 0.8;

/** Conductance of a `rodAxial` path, lower section to upper (W/K). */
export function rodAxialConductance(
  state: SimulationState, conn: ThermalConnection, lower: ThermalNode, upper: ThermalNode,
): number {
  const { material, density = SOLID_DENSITY[material], length, channel, sections = [length, length] } = conn.rodAxial!;
  // Half the way in each section, at its own temperature and what is left of it
  const half = (n: ThermalNode, of: number): number =>
    solidThermalConductivity(material, n.temperature) * n.mass / (density * of) / (of / 2);
  const a = half(lower, sections[0]), b = half(upper, sections[1]);
  const solid = a > 0 && b > 0 ? 1 / (1 / a + 1 / b) : 0;
  if (!channel) return solid;

  // How much of `span` metres from `bottom` up is out of the water
  const dry = (flowNodeId: string, bottom: number, span: number): number => {
    const node = state.flowNodes.get(flowNodeId);
    if (!node) throw new Error(`[RodAxial] '${conn.id}' stands in '${flowNodeId}', which does not exist.`);
    const phase = node.fluid.phase;
    const level = phase === 'vapor' ? 0 : phase === 'liquid' ? Infinity : nodeVoidProfile(node).level;
    return Math.min(1, (bottom + span - level) / span);
  };
  const { upper: over } = channel;
  const open = over ? (sections[0] * Math.max(0, dry(channel.flowNodeId, channel.bottom, sections[0] / 2))
    + sections[1] * Math.max(0, dry(over.flowNodeId, over.bottom, sections[1] / 2))) / (2 * length)
    : dry(channel.flowNodeId, channel.bottom, length);
  if (!(open > 0)) return solid;

  const rods = (n: ThermalNode): number => {
    if (!(n.initialMass! > 0)) throw new Error(`[RodAxial] '${n.id}' has no as-built mass to tell how much of it is left.`);
    return channel.emissivity * channel.rodArea * n.mass / (n.builtMass ?? n.initialMass!);
  };
  const area = open / (
    length / (4 / 3 * channel.hydraulicDiameter * channel.area) + 1 / rods(lower) + 1 / rods(upper));
  const T1 = lower.temperature, T2 = upper.temperature;
  return solid + SIGMA_SB * area * (T1 + T2) * (T1 * T1 + T2 * T2);
}
