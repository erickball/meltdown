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
 * EX-VESSEL RELOCATION (vessel breach): the lower head has real melting
 * data; when the pool's attack melts it (meltFraction > onset), two more
 * candling flows open with the same law:
 *   - molten head steel drains into `${coreId}-corium-ex` (the ex-vessel
 *     debris bed on the containment floor), carrying what has not rusted
 *     as unoxidized Fe (MCCI oxidation feedstock) and the rest as slag;
 *   - the pool itself pours through the growing hole (TAU_POUR ~ minutes -
 *     a gravity drain, much faster than in-core candling).
 * The melted-away head fraction doubles as the breach hole size for the
 * vessel's fluid break (BurstCheckOperator reads it). Concrete attack by
 * the ex-vessel debris lives in McciRateOperator.
 *
 * METAL BOOKKEEPING: relocating clad carries its unoxidized Zr fraction
 * into the pool's `metal` inventory; the pour moves metal (and any slag)
 * in proportion to the mass leaving. Fuel-oxide content stays derived
 * (mass - metal - slag), so composition can't drift from the total.
 *
 * NOT modeled (tracked on the todo list): flow-channel blockage, molten
 * pool natural-convection focusing.
 */

import type { FlowNode, SimulationState, ThermalNode } from '../types';
import { RateOperator, StateRates, createZeroRates, ThermalNodeRates } from '../rk45-solver';
import { boilingCurve, meltFraction, nodeHeatCapacity, solidHeatContent } from './rate-operators';
import { saturatedLiquidDensity } from '../water-properties';
import { nodeLiquidLevel } from './control-system';
import { SOLID_DENSITY } from '../solid-properties';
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
  const g = 9.81, rhoW = saturatedLiquidDensity(node.fluid.temperature), lighter = meltDensity(melt) - rhoW;
  const diameter = Math.sqrt(9 * DROP_DRAG * MELT_SURFACE_TENSION / (g * lighter));
  return { diameter, speed: Math.sqrt(4 * g * lighter * diameter / (3 * DROP_DRAG * rhoW)) };
}

/** The same, and how hot the drops still are at that depth (K). */
export function fallingMelt(melt: ThermalNode, node: FlowNode, depth: number): { heat: number; temperature: number } {
  const Tw = node.fluid.temperature;
  if (!(depth > 0) || !(melt.temperature > Tw)) return { heat: 0, temperature: melt.temperature };
  const { diameter: d, speed } = meltDrop(melt, node);
  let left = depth / speed;
  // Cool it in small steps until it has reached the floor
  const drop = { ...melt }, start = solidHeatContent(melt);
  let held = start;
  const step = (melt.temperature - Tw) / 100;
  for (let i = 0; i < 99; i++) {
    const h = boilingCurve(Tw, node.fluid.pressure, drop.temperature, d).h_phaseChange;
    const flux = h * (drop.temperature - Tw);
    drop.temperature -= step;
    const next = solidHeatContent(drop);
    const time = (held - next) * meltDensity(melt) * d / (6 * flux);
    if (!(time > 0)) throw new Error(`[CoriumRelocation] melt from ${melt.id} takes ${time} s to cool to ${drop.temperature} K in water.`);
    if (time >= left) return { heat: start - held + (held - next) * left / time, temperature: drop.temperature + step * (1 - left / time) };
    left -= time;
    held = next;
  }
  return { heat: start - held, temperature: drop.temperature };
}

/** Melt running off a node of fuel or cladding, kg/s. */
export function candlingRate(source: ThermalNode): number {
  const { ONSET, TAU, RESIDUAL } = CoriumRelocationRateOperator;
  const melt = meltFraction(source);
  if (melt <= ONSET) return 0;
  const movable = source.mass - RESIDUAL * (source.initialMass ?? source.mass);
  return movable > 0 ? movable * Math.pow(melt - ONSET, 2) / TAU : 0;
}

export class CoriumRelocationRateOperator implements RateOperator {
  name = 'CoriumRelocation';

  static readonly ONSET = 0.1;
  static readonly TAU = 600;        // s
  static readonly RESIDUAL = 0.01;  // fraction of as-built mass
  /** Pour time constant once the head is open: a gravity drain of a molten
   *  pool through a growing hole - minutes, not the 10-minute candle. */
  private static readonly TAU_POUR = 120;   // s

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
      const r = candlingRate(source);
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
      const lost = pool && pool.fluid.phase !== 'vapor' ? fallingMeltHeat(source, pool, nodeLiquidLevel(pool)) : 0;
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
        const depthIfSpread = corium.mass / (meltDensity(corium) * poolArea);
        const contact = poolArea * Math.min(1, depthIfSpread / SPREAD_DEPTH);
        if (contact > 0) {
          // Crust-limited pool -> lower head conduction (~1 MW/m2 at a
          // 2000 K pool-to-wall difference, in-vessel-retention scale)
          const vesselId = corium.associatedVesselNode;
          const head = vesselId ? state.thermalNodes.get(`${vesselId}-lowerhead`) : undefined;
          if (head) {
            const Q = 500 * contact * (corium.temperature - head.temperature);
            const corRates = rates.thermalNodes.get(coriumId) || { dTemperature: 0 };
            corRates.dTemperature -= Q / nodeHeatCapacity(corium);
            rates.thermalNodes.set(coriumId, corRates);
            const headRates = rates.thermalNodes.get(head.id) || { dTemperature: 0 };
            headRates.dTemperature += Q / nodeHeatCapacity(head);
            rates.thermalNodes.set(head.id, headRates);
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
      // Vessel breach: the pool's attack melts the lower head. Molten
      // head steel candles out with the melt (rust as slag, the rest as Fe) and the
      // pool pours through the growing hole into the ex-vessel debris
      // bed - the same smooth candling law, with a fast pour time
      // constant. The melted-away head fraction is also the vessel's
      // fluid breach size (BurstCheckOperator reads it).
      // ----------------------------------------------------------------
      const debris = state.thermalNodes.get(`${coreId}-corium-ex`);
      const headNode = corium.associatedVesselNode
        ? state.thermalNodes.get(`${corium.associatedVesselNode}-lowerhead`)
        : undefined;
      if (debris && headNode) {
        const headMelt = meltFraction(headNode);
        if (headMelt > CoriumRelocationRateOperator.ONSET) {
          const driver = Math.pow(headMelt - CoriumRelocationRateOperator.ONSET, 2);
          let poured = 0;      // kg/s arriving at the debris bed
          let zrFlow = 0, feFlow = 0, slagFlow = 0;
          let mixPower = 0;    // W of sensible heat relative to debris T

          // Molten head steel drains out with the melt
          const headM0 = headNode.initialMass ?? headNode.mass;
          const movableSteel = headNode.mass - CoriumRelocationRateOperator.RESIDUAL * headM0;
          if (movableSteel > 0) {
            const rSteel = movableSteel * driver / CoriumRelocationRateOperator.TAU;
            const headRates = rates.thermalNodes.get(headNode.id) || { dTemperature: 0 };
            headRates.dMass = (headRates.dMass ?? 0) - rSteel;
            rates.thermalNodes.set(headNode.id, headRates);
            poured += rSteel;
            const rust = steelOxidizedFraction(headNode);
            feFlow += rSteel * (1 - rust);
            slagFlow += rSteel * rust;
            mixPower += rSteel * (solidHeatContent(headNode) - solidHeatContent(debris));
          }

          // The pool pours through the hole (gravity drain, down to the
          // seed mass - a fully drained node breaks dT/dt)
          const movablePool = corium.mass - (corium.initialMass ?? 1);
          if (movablePool > 0) {
            const rPour = movablePool * driver / CoriumRelocationRateOperator.TAU_POUR;
            const zrOut = rPour * (corium.metal?.zr ?? 0) / corium.mass;
            const feOut = rPour * (corium.metal?.fe ?? 0) / corium.mass;
            const slagOut = rPour * (corium.slagMass ?? 0) / corium.mass;
            const corRates = rates.thermalNodes.get(coriumId) || { dTemperature: 0 };
            corRates.dMass = (corRates.dMass ?? 0) - rPour;
            if (zrOut > 0) corRates.dMetalZr = (corRates.dMetalZr ?? 0) - zrOut;
            if (feOut > 0) corRates.dMetalFe = (corRates.dMetalFe ?? 0) - feOut;
            if (slagOut > 0) corRates.dSlag = (corRates.dSlag ?? 0) - slagOut;
            rates.thermalNodes.set(coriumId, corRates);
            poured += rPour;
            zrFlow += zrOut;
            feFlow += feOut;
            slagFlow += slagOut;
            mixPower += rPour * (solidHeatContent(corium) - solidHeatContent(debris));
          }

          if (poured > 0) {
            const debRates = rates.thermalNodes.get(debris.id) || { dTemperature: 0 };
            debRates.dMass = (debRates.dMass ?? 0) + poured;
            if (zrFlow > 0) debRates.dMetalZr = (debRates.dMetalZr ?? 0) + zrFlow;
            if (feFlow > 0) debRates.dMetalFe = (debRates.dMetalFe ?? 0) + feFlow;
            if (slagFlow > 0) debRates.dSlag = (debRates.dSlag ?? 0) + slagFlow;
            debRates.dTemperature += mixPower / nodeHeatCapacity(debris);
            rates.thermalNodes.set(debris.id, debRates);
          }
        }
      }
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

/** Density of a melt (kg/m3): uranium metal's own, or the oxide mixture's. */
function meltDensity(melt: ThermalNode): number {
  return SOLID_DENSITY[melt.specificHeatModel === 'uranium-metal' ? 'uranium-metal' : 'corium-oxide'];
}
const SPREAD_DEPTH = 0.05;    // m - depth at which the pool wets the full head

/**
 * Relocated-fuel fraction for a core (0 = intact, 1 = everything movable
 * has left). Used by neutronics (shutdown reactivity) and displays.
 */
export function relocatedFuelFraction(state: SimulationState, coreId: string): number {
  const fuel = coreFuelState(state.thermalNodes, coreId);
  return fuel ? Math.max(0, Math.min(1, 1 - fuel.remaining)) : 0;
}
