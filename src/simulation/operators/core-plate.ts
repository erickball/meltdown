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
 * It is heated by rubble lying on it (through a chilled layer at its foot),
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
import { decayPoolHeat } from './neutronics';
import { creepLife } from './lower-head';
import { coreShape, rodCells, RUBBLE_DIAMETER } from './rod-collapse';
import { vaporPropsFor } from './rate-operators';

const STEEL = 'stainless-304';
/** The core's weight, as a share of the plate's cold ultimate strength: a third of a design stress of a third. */
const LOAD_SHARE = 1 / 9;
const HOLES = 0.5;
/** How long what stood on a plate takes to go down (s). A choice. */
export const FALL_TIME = 60;
const RUBBLE_EMISSIVITY = 0.8, WATER_CONDUCTIVITY = 0.6;

/** W/m-K through a bed of fuel rubble with `kGas` between the pieces. */
export function rubbleConductivity(T: number, kGas: number): number {
  const kSolid = solidThermalConductivity('uo2', T), e = PEBBLE_BED_VOID_FRACTION;
  return kGas ** e * kSolid ** (1 - e) + bedRadiativeConductivity(T, RUBBLE_DIAMETER, RUBBLE_EMISSIVITY, kSolid, e);
}

/**
 * W/m2-K from a bed of rubble at `T` (its average) to steel under it at `steelT`.
 * A bed that makes its own heat, `power` W/m3, and sheds it mostly elsewhere, is
 * only chilled in a layer along the steel: with no flux at the top of the layer
 * that is sqrt(2 k dT / power) deep and passes sqrt(2 k power dT). One thinner
 * than that loses all it makes that way, and is a third of its depth over k.
 */
export function bedToSteel(T: number, steelT: number, kGas: number, power: number, depth: number): number {
  // (radiation between the pieces makes it conduct far better where it is hot)
  const k = (rubbleConductivity(T, kGas) + 4 * rubbleConductivity((T + steelT) / 2, kGas) + rubbleConductivity(steelT, kGas)) / 6;
  const dT = T - steelT;
  return Math.max(3 * k / depth, dT > 0 ? Math.sqrt(2 * k * power / dT) : 0);
}

/**
 * W/m3 that a bed of this core's fuel makes, packed as rubble is, `density` kg/m3
 * of it solid: its decay heat, evenly over all the fuel it was built with.
 */
export function rubblePower(state: SimulationState, coreId: string, density: number): number {
  if (state.neutronics.coreId !== coreId) return 0;
  let fuel = 0;
  for (const n of state.thermalNodes.values()) {
    if (n.meltLocations && !n.oxidation && n.relocatesTo === `${coreId}-corium`) fuel += n.initialMass ?? n.mass;
  }
  return fuel > 0 ? decayPoolHeat(state.neutronics) / fuel * density * (1 - PEBBLE_BED_VOID_FRACTION) : 0;
}

/** m: how thick a plate this wide has to be to carry `mass` kg. */
export function plateThickness(mass: number, diameter: number): number {
  const pressure = mass * 9.81 / (Math.PI / 4 * diameter ** 2), R = diameter / 2;
  return R * Math.sqrt(3 * 3.3 / 8 * pressure / (HOLES * LOAD_SHARE * MATERIALS[STEEL].ultimateMPa * 1e6));
}

/** All a core's fuel and cladding. */
function coreSolids(state: SimulationState, coreId: string): ThermalNode[] {
  return rodCells(state, coreId).flatMap(fuel => [fuel, state.thermalNodes.get(fuel.rodBundle!.cladNodeId)!]);
}
const massOf = (nodes: ThermalNode[]): number => nodes.reduce((s, n) => s + n.mass, 0);
/** The cells that stand right on the plate, one for each ring. */
const onPlate = (state: SimulationState, coreId: string): ThermalNode[] => rodCells(state, coreId).filter(n => !n.rodBundle!.cell?.below);
const contactId = (fuel: ThermalNode): string => `conduction-${fuel.rodBundle!.coreId}-rubble-plate${fuel.rodBundle!.cell?.suffix ?? ''}`;

/** Put one under a core. `vesselId` is what its debris falls into. */
export function addCorePlate(state: SimulationState, coreId: string, vesselId: string, label: string): void {
  const cells = onPlate(state, coreId), fuel = cells[0], load = massOf(coreSolids(state, coreId));
  const coreArea = cells.reduce((s, n) => s + n.rodBundle!.coreArea, 0);
  const b = fuel.rodBundle!, node = state.flowNodes.get(b.flowNodeId)!, vessel = state.flowNodes.get(vesselId)!;
  const head = state.thermalNodes.get(`${vesselId}-lowerhead`);
  if (!head) throw new Error(`[CorePlate] '${vesselId}' has no lower head for core '${b.coreId}' to fall into.`);
  const diameter = Math.sqrt(4 * coreArea / Math.PI), thickness = plateThickness(load, diameter);
  const id = `${b.coreId}-plate`,
    // (in metal its size sets the core's: it starts as warm as what comes in)
    T = (node.fluid.coolant ? vessel : node).fluid.temperature, mass = coreArea * thickness * (1 - HOLES) * SOLID_DENSITY['stainless-steel'];
  state.thermalNodes.set(id, {
    id, label: `${label} support plate`, temperature: T, mass, initialMass: mass,
    ...solidNodeProperties('stainless-steel', T),
    characteristicLength: thickness, surfaceArea: 2 * coreArea, heatGeneration: 0,
    maxTemperature: 1273, meltingPoint: 1700, latentHeatFusion: 250e3,
    relocatesTo: fuel.relocatesTo,
    corePlate: { fuelNodeId: fuel.id, load, creep: 0, failed: false },
  });
  const foot = Math.max(0, b.bottom - thickness), gap = node.elevation + foot - vessel.elevation;
  state.convectionConnections.push({
    id: `convection-${id}`, thermalNodeId: id, flowNodeId: vesselId, surfaceArea: 2 * coreArea, obstacle: true,
    characteristicDiameter: diameter, tubeBottomElevation: Math.max(0, gap), tubeHeight: b.bottom - foot,
  });
  for (const c of cells) state.thermalConnections.push({ id: contactId(c), fromNodeId: c.rodBundle!.cladNodeId, toNodeId: id, conductance: 0 });
  if (gap > 0) {
    state.thermalConnections.push({
      id: `radiation-${id}-lowerhead`, fromNodeId: id, toNodeId: head.id, conductance: 0,
      radiationCoeff: coreArea / (2 / RUBBLE_EMISSIVITY - 1),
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
      const b = state.thermalNodes.get(p.fuelNodeId)!.rodBundle!;
      for (const fuel of onPlate(state, b.coreId)) {
        const b = fuel.rodBundle!, clad = state.thermalNodes.get(b.cladNodeId)!;
        const contact = state.thermalConnections.find(c => c.id === contactId(fuel));
        if (!contact) throw new Error(`[CorePlate] '${plate.id}' has no way to touch what lies on it.`);
        if (p.failed) { contact.conductance = 0; continue; }
        const shape = coreShape(state, fuel)!, node = state.flowNodes.get(b.flowNodeId)!;
        if (!(shape.rubbleHeight > 0)) continue;
        const kGas = node.fluid.phase === 'liquid' ? WATER_CONDUCTIVITY : vaporPropsFor(node).k;
        // (kg of fuel in a m3 of what the rods are made of)
        const power = rubblePower(state, b.coreId, (b.cell?.fuelBuilt ?? fuel.initialMass ?? fuel.mass) / (b.fuelVolume + b.cladVolume));
        contact.conductance = bedToSteel(clad.temperature, plate.temperature, kGas, power, shape.rubbleHeight)
          * b.coreArea * (1 - shape.standing);
      }
      if (p.failed) continue;

      const solids = coreSolids(state, b.coreId), fuels = rodCells(state, b.coreId);
      const share = LOAD_SHARE * massOf(solids) / p.load * plate.initialMass! / plate.mass;
      const creep = p.creep + dt / creepLife(share, plate.temperature);
      const failed = creep >= 1 || hotStrengthFactor(STEEL, plate.temperature) <= share;
      plate.corePlate = { ...p, creep, failed };
      if (!failed) continue;
      for (const n of [...solids, plate]) n.unsupported = true;
      (state.pendingEvents ??= []).push({
        type: 'component-burst',
        message: `CORE PLATE FAILURE: the steel under the core gave way at ${(plate.temperature - 273.15).toFixed(0)} C. ` +
          `${(massOf(solids) / 1000).toFixed(0)} t of fuel and cladding at ${(fuels.reduce((s, n) => s + n.mass * n.temperature, 0) / massOf(fuels) - 273.15).toFixed(0)} C is falling into the lower head.`,
        data: { nodeId: b.flowNodeId, componentId: b.coreId },
      });
      console.log(`[CorePlate] ${plate.label} gave way at t=${state.time.toFixed(1)}s, ${plate.temperature.toFixed(0)} K`);
    }
    return state;
  }
}
