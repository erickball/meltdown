/**
 * CoriumRelocationRateOperator - molten fuel/clad slumping to the lower head.
 *
 * When the apparent-heat-capacity melt model says a fuel or clad node is
 * partially molten, mass "candles" down into the `${coreId}-corium` melt
 * pool created by the factory (rod cores in a vessel only). Continuous
 * rates, no thresholds beyond the physical onset of relocation:
 *
 *   dm/dt = (m - m_residual) * max(0, meltFraction - ONSET)^2 / TAU
 *
 * - ONSET 0.1: candling starts once a real molten fraction exists (liquefied
 *   material must wet and flow; the quadratic keeps the onset smooth).
 * - TAU 600 s: relocation over minutes at full melt (TMI-2 scale).
 * - m_residual = 1% of as-built mass: grid/structure stubs that never leave.
 *
 * Bookkeeping:
 * - Mass leaves the fuel/clad node at that node's temperature (energy rides
 *   with mass; a uniform node's temperature is unchanged by mass leaving,
 *   so only dMass is needed on the source).
 * - It takes its heat with it, the heat of fusion included
 *   (solidHeatContent). What is over water gives some of that up on the way
 *   down (fallingMeltHeat); the corium node mixes in the rest:
 *   dT = sum(r_i*(h_i - h)) / C_eff(corium), with C_eff from
 *   nodeHeatCapacity so the pool's own melting plateau participates.
 * - Fission-product INVENTORY stays booked on the fuel node (per-node
 *   initial-inventory fractions keep meaning); FissionProductReleaseOperator
 *   evaluates the release temperature as max(fuel, corium) so relocated
 *   melt keeps outgassing. Decay heat splits by mass between fuel and
 *   corium in HeatGenerationRateOperator.
 * - Neutronics: relocated fuel has left the lattice; a shutdown-scale
 *   negative reactivity proportional to the relocated fraction is applied
 *   in the reactivity sum (recriticality of a reflooded debris bed is real
 *   physics but out of scope; flagged in the code there).
 *
 * EX-VESSEL RELOCATION (vessel breach): the pool can leave through a hole in
 * the lower head, into `${coreId}-corium-ex`, the debris bed on the floor below.
 * The hole starts where a penetration's weld fails, or where the head itself
 * melts (meltFraction > onset: its molten steel then drains out by the candling
 * law). lower-head.ts has the hole and the pour; the steel it melts on its way
 * comes along, its rust as slag and the rest as unoxidized Fe (MCCI oxidation
 * feedstock). Concrete attack by
 * the ex-vessel debris lives in McciRateOperator.
 *
 * METAL BOOKKEEPING: relocating clad carries its unoxidized Zr fraction
 * into the pool's `metal` inventory; the pour moves metal (and any slag)
 * in proportion to the mass leaving. Fuel-oxide content stays derived
 * (mass - metal - slag), so composition can't drift from the total.
 *
 * Rods that come down as rubble are in rod-collapse.ts.
 *
 * NOT modeled (tracked on the todo list): melt freezing in the channels, molten
 * pool natural-convection focusing.
 */

import { requireWater } from '../coolant';
import type { FlowNode, SimulationState, ThermalNode } from '../types';
import { RateOperator, StateRates, createZeroRates, ThermalNodeRates } from '../rk45-solver';
import { boilingCurve, meltFraction, nodeHeatCapacity, solidHeatContent } from './rate-operators';
import { bedToSteel, fallRate, rubblePower } from './core-plate';
import { RUBBLE_DIAMETER } from './rod-collapse';
import { PEBBLE_BED_VOID_FRACTION } from '../graphite';
import { bowlDepth, meltDensity, meltPour, poolContactFraction, lowerHeadBoundary, lowerHeadBoundaryId } from './lower-head';
import { saturatedLiquidDensity } from '../water-properties';
import { nodeLiquidLevel } from './control-system';
import { coreFuelState } from '../core-grid';
import { steelOf, steelOxidizedFraction } from './steel-oxidation';

/** Surface tension of molten UO2-ZrO2 (N/m). */
const MELT_SURFACE_TENSION = 0.5;
/** Drag coefficient of a blunt drop falling fast. */
const DROP_DRAG = 0.45;

/**
 * Heat a kilogram of melt running off the rods gives the water it falls
 * through, J/kg.
 *
 * It falls as drops: as big as can hold together at the speed they fall at
 * (critical Weber number 12 at terminal velocity; ~5 mm, and 3-5 mm is what
 * the FARO tests found of UO2-ZrO2 poured into water). On the way they boil
 * the water around them, by film boiling and radiation while they are hot. A
 * metre takes a second, in which a drop loses about a third of its heat; the
 * rest goes to the bed on the floor. Steam explosions are not modelled.
 */
export function fallingMeltHeat(melt: ThermalNode, node: FlowNode, depth: number): number {
  return fallingMelt(melt, node, depth).heat;
}

/** How big the drops are (m) and how fast they fall through the water (m/s). */
export function meltDrop(melt: ThermalNode, node: FlowNode): { diameter: number; speed: number } {
  return dropIn(meltDensity(melt), MELT_SURFACE_TENSION, node);
}

function dropIn(density: number, tension: number, node: FlowNode): { diameter: number; speed: number } {
  const g = 9.81, rhoW = saturatedLiquidDensity(node.fluid.temperature), lighter = density - rhoW;
  const diameter = Math.sqrt(9 * DROP_DRAG * tension / (g * lighter));
  return { diameter, speed: Math.sqrt(4 * g * lighter * diameter / (3 * DROP_DRAG * rhoW)) };
}

/** The same, and how hot the drops still are at that depth (K). Solid pieces are as big as they are (`piece`, m). */
export function fallingMelt(melt: ThermalNode, node: FlowNode, depth: number, piece?: number): { heat: number; temperature: number } {
  const drop = { ...melt };
  return fallingDrops(melt.temperature, {
    density: meltDensity(melt), tension: MELT_SURFACE_TENSION,
    content: T => { drop.temperature = T; return solidHeatContent(drop); },
  }, node, depth, piece);
}

/** Any hot liquid doing so: its density, surface tension, and J/kg it holds at a temperature. */
export function fallingDrops(
  temperature: number, liquid: { density: number; tension: number; content(T: number): number },
  node: FlowNode, depth: number, piece?: number,
): { heat: number; temperature: number } {
  const Tw = node.fluid.temperature;
  if (!(depth > 0) || !(temperature > Tw)) return { heat: 0, temperature };
  requireWater(node, 'melt falling through liquid');
  const drops = dropIn(liquid.density, liquid.tension, node), d = piece ?? drops.diameter, speed = drops.speed * Math.sqrt(d / drops.diameter);
  let left = depth / speed;
  // Cool it in small steps until it has reached the floor
  const start = liquid.content(temperature);
  let held = start, T = temperature;
  const step = (temperature - Tw) / 100;
  for (let i = 0; i < 99; i++) {
    const h = boilingCurve(Tw, node.fluid.pressure, T, d).h_phaseChange;
    const flux = h * (T - Tw);
    T -= step;
    const next = liquid.content(T);
    const time = (held - next) * liquid.density * d / (6 * flux);
    if (!(time > 0)) throw new Error(`[CoriumRelocation] melt falling in '${node.id}' takes ${time} s to cool to ${T} K in water.`);
    if (time >= left) return { heat: start - held + (held - next) * left / time, temperature: T + step * (1 - left / time) };
    left -= time;
    held = next;
  }
  return { heat: start - held, temperature: T };
}

/** Where molten zirconium breaks out of the oxide on it (K; MELCOR's default). */
export const SHELL_BREAKS = 2400;
/** An oxide shell thinner than this holds nothing (m; MELCOR's default, from memory). */
const SHELL_MIN = 1e-5;
/** Where the oxide itself melts, in touch with the fuel: as the corium does (K). */
const SHELL_MELTS = 2800;

/**
 * How much of a node is loose melt. Cladding's metal melts at 2100 K, but stays
 * inside the oxide on it until that breaks; and what is oxide already does not
 * melt until far hotter.
 */
function looseMelt(source: ThermalNode): number {
  const ox = source.oxidation?.oxidizedFraction;
  if (ox === undefined) return meltFraction(source);
  const metalRuns = ox * source.characteristicLength > SHELL_MIN ? SHELL_BREAKS : source.meltingPoint;
  return (1 - ox) * meltFraction({ ...source, meltingPoint: metalRuns }) + ox * meltFraction({ ...source, meltingPoint: SHELL_MELTS });
}

/** Melt running off a node of fuel or cladding, kg/s. */
export function candlingRate(source: ThermalNode): number {
  const { ONSET, TAU, RESIDUAL } = CoriumRelocationRateOperator;
  const melt = looseMelt(source);
  if (melt <= ONSET) return 0;
  const movable = source.mass - RESIDUAL * (source.initialMass ?? source.mass);
  return movable > 0 ? movable * Math.pow(melt - ONSET, 2) / TAU : 0;
}

/**
 * W/m2-K from debris in the bowl to the steel under it. Melt stirs itself, and a
 * crust is all that holds its heat back: about 1 MW/m2 at 2000 K of difference.
 * A heap that is solid touches it less well (100 W/m2-K, NUREG/CR-7008 A-2) and
 * is chilled along it (bedToSteel).
 */
function poolToSteel(state: SimulationState, coreId: string, pool: ThermalNode, steel: ThermalNode): number {
  const CRUST = 500, TOUCHING = 100, solid = 1 - meltFraction(pool), R = Math.sqrt(pool.surfaceArea / Math.PI);
  const deep = bowlDepth(pool.mass / meltDensity(pool) / (1 - PEBBLE_BED_VOID_FRACTION), R);
  const through = bedToSteel(pool.temperature, steel.temperature, HEAP_GAS, rubblePower(state, coreId, meltDensity(pool)), deep);
  return 1 / (1 / (CRUST * (1 - solid) + TOUCHING * solid) + solid / through);
}
/** Hot steam (W/m-K). */
const HEAP_GAS = 0.15;

export class CoriumRelocationRateOperator implements RateOperator {
  name = 'CoriumRelocation';

  static readonly ONSET = 0.1;
  static readonly TAU = 600;        // s
  static readonly RESIDUAL = 0.01;  // fraction of as-built mass

  computeRates(state: SimulationState): StateRates {
    const rates = createZeroRates();

    // Candling: every node that names a melt node to slump into
    // (relocatesTo) loses mass to it once it is partly molten. A core's fuel
    // and clad go to its in-vessel `-corium` pool; spent-fuel racks go
    // straight to the debris bed on the pool floor.
    const arrivals = new Map<string, { total: number; zr: number; fe: number; slag: number; mixing: number }>();
    for (const [, source] of state.thermalNodes) {
      if (!source.relocatesTo) continue;
      const target = state.thermalNodes.get(source.relocatesTo);
      if (!target) {
        throw new Error(`[CoriumRelocation] ${source.id} relocates to '${source.relocatesTo}', ` +
          `which does not exist - factory wiring is broken`);
      }
      const falling = fallRate(source, CoriumRelocationRateOperator.RESIDUAL);
      const r = falling + (source.corePlate ? 0 : candlingRate(source));
      if (r <= 0) continue;

      const srcRates: ThermalNodeRates =
        rates.thermalNodes.get(source.id) || { dTemperature: 0 };
      srcRates.dMass = (srcRates.dMass ?? 0) - r;
      rates.thermalNodes.set(source.id, srcRates);

      let arrival = arrivals.get(target.id);
      if (!arrival) { arrival = { total: 0, zr: 0, fe: 0, slag: 0, mixing: 0 }; arrivals.set(target.id, arrival); }
      arrival.total += r;
      // Relocating clad carries its unoxidized Zr along (the oxidized
      // fraction is ZrO2 - already spent as an MCCI reductant)
      if (source.oxidation) {
        arrival.zr += r * Math.max(0, 1 - source.oxidation.oxidizedFraction);
      } else if (steelOf(source)) {
        const rust = steelOxidizedFraction(source);
        arrival.fe += r * (1 - rust);
        arrival.slag += r * rust;
      }
      const pool = target.associatedVesselNode ? state.flowNodes.get(target.associatedVesselNode) : undefined;
      const depth = pool && pool.fluid.phase !== 'vapor' ? nodeLiquidLevel(pool) : 0;
      const lost = depth > 0 ? ((r - falling) * fallingMelt(source, pool!, depth).heat
        + falling * fallingMelt(source, pool!, depth, falling > 0 ? RUBBLE_DIAMETER : undefined).heat) / r : 0;
      if (lost > 0) {
        const wet = rates.flowNodes.get(pool!.id) || { dMass: 0, dEnergy: 0 };
        wet.dEnergy += r * lost;
        rates.flowNodes.set(pool!.id, wet);
      }
      arrival.mixing += r * (solidHeatContent(source) - lost - solidHeatContent(target));
    }
    for (const [targetId, arrival] of arrivals) {
      const target = state.thermalNodes.get(targetId)!;
      const tRates: ThermalNodeRates =
        rates.thermalNodes.get(targetId) || { dTemperature: 0 };
      tRates.dMass = (tRates.dMass ?? 0) + arrival.total;
      if (arrival.zr > 0) tRates.dMetalZr = (tRates.dMetalZr ?? 0) + arrival.zr;
      if (arrival.fe > 0) tRates.dMetalFe = (tRates.dMetalFe ?? 0) + arrival.fe;
      if (arrival.slag > 0) tRates.dSlag = (tRates.dSlag ?? 0) + arrival.slag;
      tRates.dTemperature += arrival.mixing / nodeHeatCapacity(target);
      rates.thermalNodes.set(targetId, tRates);
    }

    for (const [coriumId, corium] of state.thermalNodes) {
      if (!coriumId.endsWith('-corium')) continue;
      const coreId = coriumId.slice(0, -'-corium'.length);

      // ----------------------------------------------------------------
      // Pool heat transfer, with MASS-SCALED contact area: the pool's
      // footprint grows linearly with inventory until it is ~5 cm deep
      // over the full head (a static full-area coupling on the 1 kg seed
      // node gave it a ~60 ms time constant that throttled the solver).
      // ----------------------------------------------------------------
      if (corium.mass > 1.5) {
        const poolArea = corium.surfaceArea; // full-head footprint (factory)
        const contact = poolArea * poolContactFraction(corium);
        if (contact > 0) {
          // Crust-limited pool -> lower head conduction (~1 MW/m2 at a
          // 2000 K pool-to-wall difference, in-vessel-retention scale)
          const vesselId = corium.associatedVesselNode;
          const head = vesselId ? state.thermalNodes.get(`${vesselId}-lowerhead`) : undefined;
          if (head) {
            const Q = poolToSteel(state, coreId, corium, head) * contact * (corium.temperature - head.temperature);
            const corRates = rates.thermalNodes.get(coriumId) || { dTemperature: 0 };
            corRates.dTemperature -= Q / nodeHeatCapacity(corium);
            rates.thermalNodes.set(coriumId, corRates);
            const headRates = rates.thermalNodes.get(head.id) || { dTemperature: 0 };
            headRates.dTemperature += Q / nodeHeatCapacity(head);
            rates.thermalNodes.set(head.id, headRates);
          }

          // The same crust on the penetrations' welds, which stand on the
          // head's inside face and pass the heat on to it only slowly
          const welds = vesselId ? state.thermalNodes.get(`${vesselId}-penetrations`) : undefined;
          if (welds) {
            const Q = poolToSteel(state, coreId, corium, welds) * welds.surfaceArea * poolContactFraction(corium) * (corium.temperature - welds.temperature);
            rates.thermalNodes.get(coriumId)!.dTemperature -= Q / nodeHeatCapacity(corium);
            const weldRates = rates.thermalNodes.get(welds.id) || { dTemperature: 0 };
            weldRates.dTemperature += Q / nodeHeatCapacity(welds);
            rates.thermalNodes.set(welds.id, weldRates);
          }

          // Quench to the vessel water while any covers the pool. h is
          // crust-limited (debris-bed scale, deliberately on the slow side
          // - violent fuel-coolant interaction is not modeled).
          const vesselNode = vesselId ? state.flowNodes.get(vesselId) : undefined;
          if (vesselNode && vesselNode.fluid.phase !== 'vapor') {
            const level = nodeLiquidLevel(vesselNode);
            const wet = Math.min(1, level / 0.3);
            if (wet > 0 && corium.temperature > vesselNode.fluid.temperature) {
              const Q = 500 * contact * wet *
                (corium.temperature - vesselNode.fluid.temperature);
              const corRates = rates.thermalNodes.get(coriumId) || { dTemperature: 0 };
              corRates.dTemperature -= Q / nodeHeatCapacity(corium);
              rates.thermalNodes.set(coriumId, corRates);
              const flowRates = rates.flowNodes.get(vesselId!) || { dMass: 0, dEnergy: 0 };
              flowRates.dEnergy += Q;
              flowRates.dFloorHeat = (flowRates.dFloorHeat ?? 0) + Q;
              rates.flowNodes.set(vesselId!, flowRates);
            }
          }
        }
      }

      // ----------------------------------------------------------------
      // Vessel breach: molten head steel drains out, and the pool pours
      // through the hole (lower-head.ts), melting more of the head off it.
      // ----------------------------------------------------------------
      const debris = state.thermalNodes.get(`${coreId}-corium-ex`);
      const vesselId = corium.associatedVesselNode;
      const headNode = vesselId ? state.thermalNodes.get(`${vesselId}-lowerhead`) : undefined;
      if (!debris || !headNode) continue;
      const { ONSET, TAU, RESIDUAL } = CoriumRelocationRateOperator;
      const ratesOf = (id: string): ThermalNodeRates => {
        let r = rates.thermalNodes.get(id);
        if (!r) { r = { dTemperature: 0 }; rates.thermalNodes.set(id, r); }
        return r;
      };
      const headRates = ratesOf(headNode.id), poolRates = ratesOf(coriumId), debRates = ratesOf(debris.id);

      const melted = meltFraction(headNode);
      let steel = 0;
      if (melted > ONSET) {
        const movable = headNode.mass - RESIDUAL * (headNode.initialMass ?? headNode.mass);
        if (movable > 0) steel += movable * (melted - ONSET) ** 2 / TAU;
      }
      const pour = meltPour(state, vesselId!), out = pour?.rate ?? 0;
      let heat = 0;   // W the debris gains over what it holds already
      if (pour) {
        steel += pour.ablated;
        headRates.dTemperature += pour.headHeat / nodeHeatCapacity(headNode);
        heat -= pour.headHeat;
        // What is metal and what is slag go in proportion
        const zr = out * (corium.metal?.zr ?? 0) / corium.mass;
        const fe = out * (corium.metal?.fe ?? 0) / corium.mass;
        const slag = out * (corium.slagMass ?? 0) / corium.mass;
        poolRates.dMass = (poolRates.dMass ?? 0) - out;
        poolRates.dMetalZr = (poolRates.dMetalZr ?? 0) - zr;
        poolRates.dMetalFe = (poolRates.dMetalFe ?? 0) - fe;
        poolRates.dSlag = (poolRates.dSlag ?? 0) - slag;
        debRates.dMetalZr = (debRates.dMetalZr ?? 0) + zr;
        debRates.dMetalFe = (debRates.dMetalFe ?? 0) + fe;
        debRates.dSlag = (debRates.dSlag ?? 0) + slag;
        heat += out * (solidHeatContent(corium) - solidHeatContent(debris));
      }
      if (steel > 0) {
        // It leaves the head with what the head holds; what melted it came out
        // of the melt, and both are in the debris together
        headRates.dMass = (headRates.dMass ?? 0) - steel;
        const rust = steel * steelOxidizedFraction(headNode);
        debRates.dSlag = (debRates.dSlag ?? 0) + rust;
        debRates.dMetalFe = (debRates.dMetalFe ?? 0) + steel - rust;
        heat += steel * (solidHeatContent(headNode) - solidHeatContent(debris));
      }
      debRates.dMass = (debRates.dMass ?? 0) + out + steel;
      debRates.dTemperature += heat / nodeHeatCapacity(debris);
    }

    return rates;
  }
}

/**
 * States saved before relocation was wired explicitly (relocatesTo /
 * meltLocations) carry a core's melt nodes under the old naming convention
 * only. Give them the wiring the factory now writes, so a loaded save keeps
 * relocating. A pool from such a save has no floor debris bed at all - its
 * racks cannot relocate until the plant is rebuilt, and that is said out loud.
 */
export function wireSavedRelocation(state: SimulationState): void {
  // Before the lower head was a boundary of its own, its hole was the vessel
  // wall's. One that had already opened stays as it was.
  for (const [id] of state.thermalNodes) {
    if (!id.endsWith('-lowerhead') || !state.burstStates) continue;
    const vesselId = id.slice(0, -'-lowerhead'.length), wall = state.burstStates.get(vesselId);
    if (wall && !wall.isMeltThrough && !state.burstStates.has(lowerHeadBoundaryId(vesselId))) {
      state.burstStates.set(lowerHeadBoundaryId(vesselId), lowerHeadBoundary(wall, 0, 0));
    }
  }
  for (const [id, node] of state.thermalNodes) {
    // A pebble bed saved before a bed could have several cells names its one
    // kernel node directly
    const bed = node.pebbleBed as (typeof node.pebbleBed & { fuelNodeId?: string }) | undefined;
    if (bed && !bed.cells) {
      bed.cells = [{ matrixNodeId: id, fuelNodeId: bed.fuelNodeId! }];
      bed.coreId = id.slice(0, -'-clad'.length);
      delete bed.fuelNodeId;
    }
    if (id.endsWith('-fuel') && !node.relocatesTo) {
      const coreId = id.slice(0, -'-fuel'.length);
      const corium = state.thermalNodes.get(`${coreId}-corium`);
      if (!corium) continue;
      node.relocatesTo = corium.id;
      const clad = state.thermalNodes.get(`${coreId}-clad`);
      if (clad && !clad.relocatesTo) clad.relocatesTo = corium.id;
      node.meltLocations = [{ nodeId: corium.id }];
      const debris = state.thermalNodes.get(`${coreId}-corium-ex`);
      if (debris?.associatedVesselNode) {
        node.meltLocations.push({ nodeId: debris.id, releaseTo: debris.associatedVesselNode });
      }
    } else if (id.endsWith('-pellets') && !node.relocatesTo) {
      console.warn(`[CoriumRelocation] ${id} comes from a save made before spent-fuel racks ` +
        `could melt and relocate: it has no debris bed to slump onto, so it will not. ` +
        `Rebuild the plant (construction mode and back) to give it one.`);
    }
  }
}

/**
 * Relocated-fuel fraction for a core (0 = intact, 1 = everything movable
 * has left). Used by neutronics (shutdown reactivity) and displays.
 */
export function relocatedFuelFraction(state: SimulationState, coreId: string): number {
  const fuel = coreFuelState(state.thermalNodes, coreId);
  return fuel ? Math.max(0, Math.min(1, 1 - fuel.remaining)) : 0;
}
