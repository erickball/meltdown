/**
 * How a fast core changes size as it warms, and what stands round it.
 *
 * Its neutrons fly some 10 cm between collisions and a good share of them leak,
 * so a core a tenth of a percent wider matters. Four things are read here:
 *
 * - The fuel lengthens with its own temperature: the same fuel in a taller core.
 *   The pellets are taken to slide in their cladding, as in fresh fuel. (In fuel
 *   that has swollen against it, the cladding holds them to its own, less.)
 * - The bundles move apart. They stand on a plate, which is as warm as what comes
 *   in, and lean on each other at their tops, which are as warm as what goes out.
 *   Half way up, where it counts, the core widens with the mean of the two.
 * - The coolant round the core, which sends neutrons back, thins as it warms, and
 *   goes where the vessel drains. What is over the core is what comes out of it;
 *   beside and under it is the vessel's. Each counts by how much of the core's
 *   outside it covers.
 * - The drives of the control rods stand in what comes out. They hang from the
 *   vessel's head, and lengthen as they warm, which lets the rods into the core.
 *   The wall that holds head and core apart lengthens too, and draws them out
 *   again, later: it is thicker and stands in the cooler liquid. Counted from the
 *   core up to where the barrel ends: above that, drives and wall are in the same
 *   liquid.
 *
 * LEFT OUT: bundles bowing, which at EBR-II was the one thing that could add
 * reactivity; and the time the tops of the bundles take to warm, some seconds.
 */
import type { NeutronicsState, SimulationState } from '../types';
import { SOLID_DENSITY, solidNodeProperties, type FuelSolid } from '../solid-properties';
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
  /** Share of the core's outside that is its top. */
  overShare: number;
  /** m, from the core's top to the barrel's, and from its foot. */
  drives: number; wall: number; refWall: number;
}

/** A drive is a rod of steel this thick, m; how thick only sets how soon it is warm. Eight of them. */
const DRIVE = 0.03, DRIVES = 8;

/** Stand a core's rod drives in what comes out of it, once the vessel has its wall. */
export function addRodDrives(state: SimulationState, n: NeutronicsState, label: string): void {
  const x = n.expansion;
  if (!x || !(x.drives > 0)) return;
  const id = `${n.coreId}-drives`, T = state.flowNodes.get(x.outletNodeId)!.fluid.temperature;
  n.expansion = { ...x, refOutlet: T, refWall: state.thermalNodes.get(`${x.aroundNodeId}-wall`)?.temperature ?? x.refWall };
  const mass = DRIVES * Math.PI / 4 * DRIVE ** 2 * x.drives * SOLID_DENSITY['stainless-steel'], surfaceArea = DRIVES * Math.PI * DRIVE * x.drives;
  state.thermalNodes.set(id, {
    id, label: `${label} control rod drives`, temperature: T, mass, ...solidNodeProperties('stainless-steel', T),
    characteristicLength: DRIVE / 4, surfaceArea, heatGeneration: 0, maxTemperature: 1273,
  });
  state.convectionConnections.push({ id: `convection-${id}`, thermalNodeId: id, flowNodeId: x.outletNodeId, surfaceArea, characteristicDiameter: DRIVE });
}

/** How far the control rods have come down for the warming of what holds them, as a share of the core's height (negative: up). */
export function rodsLowered(n: NeutronicsState, state: SimulationState): number {
  const x = n.expansion;
  if (!x || !(x.drives > 0)) return 0;
  const drives = state.thermalNodes.get(`${n.coreId}-drives`), wall = state.thermalNodes.get(`${x.aroundNodeId}-wall`);
  return STEEL_EXPANSION * (x.drives * ((drives?.temperature ?? x.refOutlet) - x.refOutlet)
    - x.wall * ((wall?.temperature ?? x.refWall) - x.refWall)) / (x.top - x.bottom);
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
  const inVessel = coolantOf(around), over = outlet.fluid.mass / outlet.volume, top = x.overShare;
  // (the factory sets the core going before it has made the plate)
  const warmer = ((plate?.temperature ?? x.refPlate) - x.refPlate + outlet.fluid.temperature - x.refOutlet) / 2;
  const wet = Math.min(1, Math.max(0, (nodeLiquidLevel(around) - x.bottom) / (x.top - x.bottom)));
  return {
    fuelStretch: (1 + fuelExpansion(x.fuel, fuelTemp)) / (1 + fuelExpansion(x.fuel, x.refFuel)),
    widthStretch: 1 + STEEL_EXPANSION * warmer,
    aroundDensity: (1 - top) * wet * inVessel.saturatedLiquidDensity(Math.min(around.fluid.temperature, inVessel.slopeCentreTop)) + top * over,
  };
}
