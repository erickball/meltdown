/**
 * How a fast core changes size as it warms, and what stands round it.
 *
 * Its neutrons fly some 10 cm between collisions and a good share of them leak,
 * so a core a tenth of a percent wider matters. Three things are read here:
 *
 * - The fuel lengthens with its own temperature: the same fuel in a taller core.
 *   The pellets are taken to slide in their cladding, as in fresh fuel. (In fuel
 *   that has swollen against it, the cladding holds them to its own, less.)
 * - The bundles move apart. They stand on a plate, which is as warm as what comes
 *   in, and lean on each other at their tops, which are as warm as what goes out.
 *   Half way up, where it counts, the core widens with the mean of the two.
 * - The coolant round the core, which sends neutrons back, thins as it warms, and
 *   goes where the vessel drains.
 *
 * LEFT OUT: bundles bowing; the drives of the control rods lengthening, which
 * depends on where they hang from; and the time the tops of the bundles take to
 * warm, some seconds.
 */
import type { NeutronicsState, SimulationState } from '../types';
import type { FuelSolid } from '../solid-properties';
import type { CoreState } from '../lattice';
import { coolantOf } from '../coolant';
import { nodeLiquidLevel } from './control-system';

/** What of a core's size follows which temperatures. */
export interface CoreExpansion {
  fuel: FuelSolid;
  /** Thermal node of the plate it stands on, and flow nodes of what comes out of it and what stands round it. */
  plateNodeId: string;
  outletNodeId: string;
  aroundNodeId: string;
  /** m, where the fuel starts and ends, over the bottom of `aroundNodeId`. */
  bottom: number; top: number;
  /** K, at which it has the size it was built with. */
  refFuel: number; refPlate: number; refOutlet: number;
}

/** What is counted as round a core that stands in metal: half a metre (half as much again adds little), a fifth of it steel. A choice. */
export const METAL_ROUND_CORE = 0.5, STEEL_ROUND_CORE = 0.2;

/** Austenitic steel between 400 and 600 C, 1/K. */
const STEEL_EXPANSION = 1.85e-5;
/** The same for U-10Zr, which stands for metal fuel (from memory). */
const METAL_EXPANSION = 1.76e-5;

/** How much longer fuel is at `T` K than at 273 K, as a share of it. Oxide is Martin's (1988), which holds for mixed oxide (from memory). */
export function fuelExpansion(fuel: CoreExpansion['fuel'], T: number): number {
  if (fuel === 'uranium-metal' || (typeof fuel === 'object' && !fuel.oxide)) return METAL_EXPANSION * (T - 273);
  return T < 923 ? -2.66e-3 + T * (9.802e-6 + T * (-2.705e-10 + T * 4.391e-13))
    : -3.28e-3 + T * (1.179e-5 + T * (-2.429e-9 + T * 1.219e-12));
}

/** The core's size now, and the density of what is round it; nothing for a core this is not followed in. */
export function coreStretch(n: NeutronicsState, state: SimulationState, fuelTemp: number): Partial<CoreState> {
  const x = n.expansion;
  if (!x) return {};
  const plate = state.thermalNodes.get(x.plateNodeId), around = state.flowNodes.get(x.aroundNodeId), outlet = state.flowNodes.get(x.outletNodeId);
  if (!around || !outlet) throw new Error(`[Neutronics] core '${n.coreId}' stands in '${x.aroundNodeId}' and empties into '${x.outletNodeId}', and one is not a flow node`);
  // (the factory sets the core going before it has made the plate)
  const warmer = ((plate?.temperature ?? x.refPlate) - x.refPlate + outlet.fluid.temperature - x.refOutlet) / 2;
  const wet = Math.min(1, Math.max(0, (nodeLiquidLevel(around) - x.bottom) / (x.top - x.bottom)));
  return {
    fuelStretch: (1 + fuelExpansion(x.fuel, fuelTemp)) / (1 + fuelExpansion(x.fuel, x.refFuel)),
    widthStretch: 1 + STEEL_EXPANSION * warmer,
    aroundDensity: wet > 0 ? wet * coolantOf(around).saturatedLiquidDensity(Math.min(around.fluid.temperature, coolantOf(around).slopeCentreTop)) : 0,
  };
}
