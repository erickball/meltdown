/**
 * SpillBedRateOperator - salt or metal that has run out of the plant and lies
 * on a floor.
 *
 * A node has one liquid, so a room, which holds air and water, cannot hold
 * salt. What runs into it lands on a bed of its own (SimulationState.spills),
 * one for each liquid in each room: kilograms, and the joules they brought,
 * on the liquid's own energy scale. Temperature, and how much of it has set,
 * follow from the two. The flow operator puts both in as the break delivers
 * them (rate-operators.ts, transportDraw), and this one takes the heat out.
 *
 * HOW FAR IT SPREADS. At once, to a centimetre deep or to the walls. The front
 * runs at about a metre a second, so a room is covered in seconds, where the
 * heat takes an hour. Surface tension alone would stop these at some 3-4 mm on a
 * level dry floor; a cold floor sets the edge of it sooner. The centimetre is
 * a round figure between that and what a slope would collect, and it only
 * matters to spills too small to reach the walls.
 *
 * HEAT, from its upper face:
 *  - to the air over it, by natural convection, or to water standing on it, by
 *    the boiling curve;
 *  - past the air to the walls and whatever else stands in the room, by
 *    radiation, as a heap of pebbles does;
 *  - both through half the depth of it, as far as it has set. Liquid stirs
 *    itself; a deep pool that has set holds its heat for days.
 * And on the way down through water, if there is any: drops, as falling melt
 * (corium.ts). No steam explosions.
 *
 * NOT MODELLED: heat into the floor (concrete takes about a third as much as
 * the top gives off in the first hour, and boils its own water off, which with
 * salt and lead is a mess but no fire); the room it takes up; running on
 * through a doorway or down a drain; what it does to paint, cable and
 * nitrate-soaked lagging, which burns.
 */
import { coolantById, coolantOf, type Coolant } from '../coolant';
import { createZeroRates, type RateOperator, type StateRates } from '../rk45-solver';
import type { FlowNode, SimulationState, SpillBed, ThermalNode } from '../types';
import { nodeLiquidLevel } from './control-system';
import { fallingDrops } from './corium';
import { radiationSink } from './pebble-spill';
import { liquidWallHeatTransfer, nodeHeatCapacity, vaporWallHeatTransfer } from './rate-operators';

/** m, see HOW FAR IT SPREADS. */
const RUNS_TO = 0.01;
const SIGMA = 5.670374419e-8;
/** Salt is nearly black in the infrared; liquid metal shines, less so with the
 *  skin of oxide air gives it. */
const EMISSIVITY: Record<string, number> = { lead: 0.5, 'lead-bismuth': 0.5, sodium: 0.1, nak: 0.1 };

export function spillId(room: FlowNode, liquid: Coolant): string {
  return `${liquid.id}-on-${room.id}`;
}

export interface SpillState {
  temperature: number;
  /** Share of it that has set. */
  solid: number;
  /** m2 and m. */
  area: number;
  depth: number;
}

/** Floor of a node, m2. Open ground has no walls. */
function floorOf(room: FlowNode | undefined): number {
  return !room || room.isBoundary || !room.height ? Infinity : room.volume / room.height;
}

/** How a bed lies: for the operator, the view and the panel alike. */
export function spillState(state: SimulationState, bed: SpillBed): SpillState {
  const liquid = coolantById(bed.coolant);
  const temperature = liquid.liquidSaturationTemperature(bed.energy / bed.mass);
  const volume = bed.mass / liquid.saturatedLiquidDensity(temperature);
  const area = Math.min(volume / RUNS_TO, floorOf(state.flowNodes.get(bed.nodeId)));
  return { temperature, solid: liquid.solidFraction(temperature), area, depth: volume / area };
}

/** Book `mass` kg/s of `liquid` bringing `energy` W onto the floor of `room`. */
export function bookSpill(
  rates: StateRates, from: FlowNode, room: FlowNode, mass: number, energy: number,
): void {
  const liquid = coolantOf(from), id = spillId(room, liquid);
  // What it gives the water it falls through
  const depth = room.isBoundary || room.fluid.phase === 'vapor' ? 0 : nodeLiquidLevel(room);
  if (depth > 0) {
    const T = liquid.liquidSaturationTemperature(energy / mass);
    const lost = mass * fallingDrops(T, {
      density: liquid.saturatedLiquidDensity(T), tension: liquid.surfaceTension(T), content: t => liquid.saturatedLiquidEnergy(t),
    }, room, depth).heat;
    const wet = rates.flowNodes.get(room.id) ?? { dMass: 0, dEnergy: 0 };
    wet.dEnergy += lost;
    rates.flowNodes.set(room.id, wet);
    energy -= lost;
  }
  addSpill(rates, id, { nodeId: room.id, coolant: liquid.id, mass, energy });
}

/** rates.spills[id] += what * factor. */
export function addSpill(rates: StateRates, id: string, what: SpillBed, factor = 1): void {
  const spills = rates.spills ??= new Map(), there = spills.get(id);
  if (there) { there.mass += what.mass * factor; there.energy += what.energy * factor; }
  else spills.set(id, { ...what, mass: what.mass * factor, energy: what.energy * factor });
}

/** W a bed gives its room's fluid and, through the air, the walls. */
export function spillHeat(state: SimulationState, id: string, bed: SpillBed): {
  toFluid: number; toWalls: number; wet: number; walls: ReturnType<typeof radiationSink>['nodes'];
} {
  const room = state.flowNodes.get(bed.nodeId);
  if (!room) throw new Error(`[SpillBed] '${id}' lies in '${bed.nodeId}', which does not exist`);
  const liquid = coolantById(bed.coolant), { temperature: T, solid, area, depth } = spillState(state, bed);
  const Tf = room.fluid.temperature, D = Math.sqrt(4 * area / Math.PI);
  const level = room.isBoundary || room.fluid.phase === 'vapor' ? 0 : nodeLiquidLevel(room);
  const wet = Math.min(1, level / depth);
  // The film laws read the wall they are asked about out of the state
  const surface = { id, thermalNodeId: id, flowNodeId: room.id, surfaceArea: area };
  let h = 0;
  if (wet < 1) h += (1 - wet) * vaporWallHeatTransfer(room, state, D, T).total;
  if (wet > 0) {
    const seen = { ...state, thermalNodes: new Map([[id, { temperature: T } as ThermalNode]]) };
    h += wet * liquidWallHeatTransfer(room, seen, surface, D).total;
  }
  const sink = room.isBoundary ? { temperature: Tf, nodes: [] } : radiationSink(room, state);
  const shines = wet < 1 ? (EMISSIVITY[liquid.id] ?? 0.9) * SIGMA * (1 - wet) * (T ** 4 - sink.temperature ** 4) : 0;
  const hr = Math.abs(T - sink.temperature) > 1e-6 ? shines / (T - sink.temperature) : 0;
  const through = 1 / (1 + (h + hr) * solid * 0.5 * depth / liquid.liquidThermalConductivity(T));
  const gas = h * (T - Tf) * through * area, light = shines * through * area;
  return sink.nodes.length > 0 ? { toFluid: gas, toWalls: light, wet, walls: sink.nodes }
    : { toFluid: gas + light, toWalls: 0, wet, walls: [] };
}

export class SpillBedRateOperator implements RateOperator {
  name = 'SpillBed';

  computeRates(state: SimulationState): StateRates {
    const rates = createZeroRates();
    for (const [id, bed] of state.spills ?? []) {
      if (!(bed.mass > 0)) continue;
      const { toFluid, toWalls, wet, walls } = spillHeat(state, id, bed);
      addSpill(rates, id, { ...bed, mass: 0, energy: -toFluid - toWalls });
      const room = rates.flowNodes.get(bed.nodeId) ?? { dMass: 0, dEnergy: 0 };
      room.dEnergy += toFluid;
      if (wet > 0) room.dFloorHeat = (room.dFloorHeat ?? 0) + toFluid;
      rates.flowNodes.set(bed.nodeId, room);
      for (const { node, share } of walls) {
        const r = rates.thermalNodes.get(node.id) ?? { dTemperature: 0 };
        r.dTemperature += share * toWalls / nodeHeatCapacity(node);
        rates.thermalNodes.set(node.id, r);
      }
    }
    return rates;
  }

  /** A thin bed under water cools in seconds. */
  getMaxStableDt(state: SimulationState): number {
    let limit = Infinity;
    for (const [id, bed] of state.spills ?? []) {
      if (!(bed.mass > 0)) continue;
      const { toFluid, toWalls } = spillHeat(state, id, bed), { temperature } = spillState(state, bed);
      const apart = Math.abs(temperature - state.flowNodes.get(bed.nodeId)!.fluid.temperature);
      const loss = Math.abs(toFluid + toWalls);
      if (loss > 0) limit = Math.min(limit, 0.5 * bed.mass * coolantById(bed.coolant).liquidHeatPerDegree(temperature) * apart / loss);
    }
    return limit;
  }
}
