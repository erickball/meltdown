/**
 * The plate a core of rods stands on, and what happens when it lets go.
 *
 * One steel plate stands for everything that carries the core: in a PWR the
 * lower core plate, the columns under it and the forging they stand on. It is
 * as thick as it has to be to carry the core's weight, as a round plate held at
 * its rim with half of it holes, at a third of the code's design stress; the
 * flow, earthquakes and pipe breaks have the other two thirds.
 *
 * (MELCOR, for SOARCA, has the core plate, the flow mixer plate and the forging
 * apart, going one after the other, each at its hot yield stress: NUREG/CR-7008,
 * 3.1.2.4.)
 *
 * It is heated by rubble lying on it (conduction in from the middle of the bed),
 * and cooled by the water or steam below it, which is what comes up through it,
 * and by radiating down to the lower head where no water is in the way. It goes
 * when its hot strength is down to the load, or creep has used up its life under
 * it. At full load that is 21 h at 1100 K, an hour at 1200 K, and at once at
 * 1220 K; MELCOR's default is 1273 K flat. Then all that stood on it goes down
 * to the lower head over about a minute, in pieces, and the plate with it.
 *
 * LEFT OUT: that the middle may go first and the rest hang on; melt that freezes
 * on the plate; hot gas coming down through it when the flow turns round; melt that
 * runs off over its rim as at TMI-2; the gamma heat in it.
 */
import type { ConstraintOperator } from '../rk45-solver';
import type { SimulationState, ThermalNode } from '../types';
import { MATERIALS, hotStrengthFactor } from '../materials';
import { bedRadiativeConductivity, PEBBLE_BED_VOID_FRACTION } from '../graphite';
import { SOLID_DENSITY, solidNodeProperties, solidThermalConductivity } from '../solid-properties';
import { creepLife } from './lower-head';
import { coreShape, RUBBLE_DIAMETER } from './rod-collapse';
import { vaporPropsFor } from './rate-operators';

const STEEL = 'stainless-304';
/** The core's weight, as a share of the plate's cold ultimate strength: a third of a design stress of a third. */
const LOAD_SHARE = 1 / 9;
const HOLES = 0.5;
/** How long what stood on a plate takes to go down (s). A choice. */
const FALL_TIME = 60;
const RUBBLE_EMISSIVITY = 0.8, WATER_CONDUCTIVITY = 0.6;

/** W/m-K through a bed of fuel rubble with `kGas` between the pieces. */
export function rubbleConductivity(T: number, kGas: number): number {
  const kSolid = solidThermalConductivity('uo2', T), e = PEBBLE_BED_VOID_FRACTION;
  return kGas ** e * kSolid ** (1 - e) + bedRadiativeConductivity(T, RUBBLE_DIAMETER, RUBBLE_EMISSIVITY, kSolid, e);
}

/** m: how thick a plate this wide has to be to carry `mass` kg. */
export function plateThickness(mass: number, diameter: number): number {
  const pressure = mass * 9.81 / (Math.PI / 4 * diameter ** 2), R = diameter / 2;
  return R * Math.sqrt(3 * 3.3 / 8 * pressure / (HOLES * LOAD_SHARE * MATERIALS[STEEL].ultimateMPa * 1e6));
}

/** Put one under a core. `vesselId` is what its debris falls into. */
export function addCorePlate(state: SimulationState, fuel: ThermalNode, clad: ThermalNode, vesselId: string, label: string): void {
  const b = fuel.rodBundle!, node = state.flowNodes.get(b.flowNodeId)!, vessel = state.flowNodes.get(vesselId)!;
  const head = state.thermalNodes.get(`${vesselId}-lowerhead`);
  if (!head) throw new Error(`[CorePlate] '${vesselId}' has no lower head for core '${b.coreId}' to fall into.`);
  const diameter = Math.sqrt(4 * b.coreArea / Math.PI), thickness = plateThickness(fuel.mass + clad.mass, diameter);
  const id = `${b.coreId}-plate`, T = node.fluid.temperature, mass = b.coreArea * thickness * (1 - HOLES) * SOLID_DENSITY['stainless-steel'];
  state.thermalNodes.set(id, {
    id, label: `${label} support plate`, temperature: T, mass, initialMass: mass,
    ...solidNodeProperties('stainless-steel', T),
    characteristicLength: thickness, surfaceArea: 2 * b.coreArea, heatGeneration: 0,
    maxTemperature: 1273, meltingPoint: 1700, latentHeatFusion: 250e3,
    relocatesTo: fuel.relocatesTo,
    corePlate: { fuelNodeId: fuel.id, load: fuel.mass + clad.mass, creep: 0, failed: false },
  });
  const foot = Math.max(0, b.bottom - thickness), gap = node.elevation + foot - vessel.elevation;
  state.convectionConnections.push({
    id: `convection-${id}`, thermalNodeId: id, flowNodeId: vesselId, surfaceArea: 2 * b.coreArea, obstacle: true,
    characteristicDiameter: diameter, tubeBottomElevation: Math.max(0, gap), tubeHeight: b.bottom - foot,
  });
  state.thermalConnections.push({ id: `conduction-${b.coreId}-rubble-plate`, fromNodeId: clad.id, toNodeId: id, conductance: 0 });
  if (gap > 0) {
    state.thermalConnections.push({
      id: `radiation-${id}-lowerhead`, fromNodeId: id, toNodeId: head.id, conductance: 0,
      radiationCoeff: b.coreArea / (2 / RUBBLE_EMISSIVITY - 1),
      throughGas: { flowNodeId: vesselId, bottom: 0, height: gap }, scaleWithMassOf: id,
    });
  }
}

/** What of a node is going down because nothing holds it up any more, kg/s. */
export function fallRate(source: ThermalNode, residual: number): number {
  return source.unsupported ? Math.max(0, source.mass - residual * (source.initialMass ?? source.mass)) / FALL_TIME : 0;
}

export class CorePlateOperator implements ConstraintOperator {
  name = 'CorePlate';
  // A plate that has gone stays gone
  postAcceptOnly = true;

  applyConstraints(state: SimulationState, dt = 0): SimulationState {
    for (const plate of state.thermalNodes.values()) {
      const p = plate.corePlate;
      if (!p) continue;
      const fuel = state.thermalNodes.get(p.fuelNodeId)!, b = fuel.rodBundle!, clad = state.thermalNodes.get(b.cladNodeId)!;
      const contact = state.thermalConnections.find(c => c.id === `conduction-${b.coreId}-rubble-plate`);
      if (!contact) throw new Error(`[CorePlate] '${plate.id}' has no way to touch what lies on it.`);
      if (p.failed) { contact.conductance = 0; continue; }

      const shape = coreShape(state, fuel)!, node = state.flowNodes.get(b.flowNodeId)!;
      // A bed that makes its heat evenly and loses it at its foot is q L2/3k hotter on average than there
      if (shape.standing < 1 - 1e-6) {
        const kGas = node.fluid.phase === 'liquid' ? WATER_CONDUCTIVITY : vaporPropsFor(node).k;
        contact.conductance = 3 * rubbleConductivity((clad.temperature + plate.temperature) / 2, kGas)
          * b.coreArea * (1 - shape.standing) / shape.rubbleHeight;
      }

      const share = LOAD_SHARE * (fuel.mass + clad.mass) / p.load * plate.initialMass! / plate.mass;
      const creep = p.creep + dt / creepLife(share, plate.temperature);
      const failed = creep >= 1 || hotStrengthFactor(STEEL, plate.temperature) <= share;
      plate.corePlate = { ...p, creep, failed };
      if (!failed) continue;
      for (const n of [fuel, clad, plate]) n.unsupported = true;
      (state.pendingEvents ??= []).push({
        type: 'component-burst',
        message: `CORE PLATE FAILURE: the steel under the core gave way at ${(plate.temperature - 273.15).toFixed(0)} C. ` +
          `${((fuel.mass + clad.mass) / 1000).toFixed(0)} t of fuel and cladding at ${(fuel.temperature - 273.15).toFixed(0)} C is falling into the lower head.`,
        data: { nodeId: b.flowNodeId, componentId: b.coreId },
      });
      console.log(`[CorePlate] ${plate.label} gave way at t=${state.time.toFixed(1)}s, ${plate.temperature.toFixed(0)} K`);
    }
    return state;
  }
}
