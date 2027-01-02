/**
 * Rate-Based Physics Operators for RK45 Integration
 *
 * These operators compute derivatives (rates of change) rather than
 * applying changes directly. This allows the RK45 solver to combine
 * them properly for higher-order accuracy.
 *
 * Each operator returns StateRates describing dm/dt, dU/dt, dT/dt, etc.
 */

import { corePoints, regionMesh, rodCurve, shareOutPower, solveRegions } from './region-neutronics';
import { filterShare } from '../building-exhaust';
import { bookRelease } from '../release-log';
import { roughWallFactor } from '../pipe-friction';
import { condenserDuty } from './condenser';
import { pumpDischargeFlow, pumpDischargePaths, pumpDriven, pumpDrives, pumpLaw } from './pump-curve';
import {
  SimulationState, FlowNode, ConvectionConnection, FlowConnection, AtmosphereRelease,
  type SpecificHeatModel, type ThermalNode, type ThermalConnection,
} from '../types';
import {
  solidSpecificHeat, solidThermalConductivity, fuelPinConductance,
} from '../solid-properties';
import {
  RateOperator,
  ConstraintOperator,
  REACTOR_POWER,
  type StepError,
  StateRates,
  createZeroRates,
  upperRates,
} from '../rk45-solver';
import { addStuff, type Stuff } from '../two-region';
import { addLevelRates, arrivesAbove, solveLayers } from './vessel-layers';
import { cloneSimulationState } from '../solver';
import {
  computeReactivityComponents, getRelocatedFuelFraction, getSolidModeratorTemps, normalizedNeutronSource,
  DECAY_HEAT_GROUPS, DECAY_HEAT_TOTAL_FRACTION, decayPoolHeat, decayPoolRates, massWeightedTemp, coreCoolantAggregate, requireCoreCoolant,
} from './neutronics';
import * as Water from '../water-properties';
import { forcedNusselt } from '../plain-convection';
import { coolantOf, liquidVolumeFraction, requireSameCoolant, requireWater } from '../coolant';
import { crossing, requireBoils, STEAM_OFFSET } from '../crossing';
import { bookSpill } from './spill-bed';
import { solveMixtureState, nodeGasVolume, type MixtureState } from '../mixture-properties';
import { simulationConfig } from '../types';
import { GAP_TIME } from './rod-burst';
import {
  BOOTH_GAP, boothRate, boothShedding, CLASS_SCALE, FP_SPECIES, fpTotal, GAP_BEARING,
  VOLATILE_SPECIES, type FpMoles,
} from '../fission-products';
import { sicDamageRate, trisoFailedFraction, type TrisoKernel } from '../triso';
import { traceDemand } from '../trace-heating';
import {
  AEROSOL_MOL_PER_KG, aerosolMass, countMedianDiameter, hasParticles, MASS_MEDIAN_FACTOR,
  PARTICLES_PER_MOL, poolScrubbedFraction,
} from '../aerosol';
import { ventInto } from './aerosol';
import {
  totalMoles,
  totalMass as ncgTotalMass,
  emptyGasComposition,
  ALL_GAS_SPECIES,
  fpClassMoles,
  gasMass as ncgGasMass,
  gasMoles,
  GAS_PROPERTIES,
  isAerosolSpecies,
  isFissionProductClass,
  mixtureCv,
  mixtureEnergy,
  scaleComposition,
  R_GAS,
  mixtureCp,
  mixtureThermalConductivity,
  mixtureViscosity,
  averageMolecularWeight,
  diffusivityInMixture,
  speciesEnergy,
  gasParticipant,
  reactionEnergyRelease,
  type GasComposition,
  type ReactionParticipant,
} from '../gas-properties';
import { withInventory } from './flushed-node';
import type { Misplaced } from './pressure-solver';
import { steamFilm } from './steam-film';
import {
  graphiteSpecificHeat,
  reflectorConductivity,
  bedEffectiveConductivity,
  bedStagnantConductivity,
  pebbleMatrixConductivity,
  pebbleBedNusselt,
  wetBedNusselt,
  SIGMA_SB,
  waterVaporParticipant,
} from '../graphite';
import {
  calculateLiquidLevelWithObstructions,
  findCheckValveForConnection,
  computeConnectionHydraulics,
  computeChokeLimit,
  drawAtEnd,
  DrawComposition,
  nodeVaporDensity,
  CLOSED_FLOW_DECAY_TAU,
  pressureAtEnd,
  zoneWaterShare,
  zoneWaterEnthalpy,
  zoneSteamFraction,
  nodeWaterSpecificEnergy,
  steamSpecificEnergy,
  drawGasTemperature,
} from './connection-hydraulics';
import { catalystHeatToGas, CATALYST_AREA } from './recombiner';
import { filmRunoff, iceConductance, iceResponse, meltwaterEnergy, solveIceFace, ICE_HEAT_OF_FUSION, type IceFace } from './ice-bed';
import { exchangeLegs } from './exchange-flow';
import { levelOf, meanVoid, nodeVoidProfile } from './phase-profile';
import { risingGasFor, risingGasHeat, type RisingGas } from './rising-gas';
import { bedGases, bedGasHeat, bedGasOf, type BedGas } from './bed-gas';
import { type ExchangerAnswer, type ExchangerPairs, sectionHeat } from './sectioned-exchanger';
import { nodeAtNozzle } from './nozzle-fluid';
import { rodAxialConductance } from './rod-axial-heat';
import { enclosureConductance, enclosureHeat } from './pool-enclosure';

// Shared per-connection hydraulics now live in connection-hydraulics.ts (one
// model consumed by both this file's explicit momentum operator and the
// semi-implicit PressureSolver). Re-export the utilities that other modules
// historically imported from here.
export {
  calculateLiquidLevelWithObstructions,
  findCheckValveForConnection,
} from './connection-hydraulics';


// ============================================================================
// Debug Tracking for Pump-5
// ============================================================================

interface DebugSnapshot {
  time: number;
  mass: number;
  internalEnergy: number;
  volume: number;
  temperature: number;
  pressure: number;
  phase: string;
  quality: number;
  u_specific: number;  // kJ/kg
  v_specific: number;  // mL/kg
  flowsIn: Array<{ from: string; massFlow: number; energyFlow: number; h_specific: number; flowPhase: string }>;
  flowsOut: Array<{ to: string; massFlow: number; energyFlow: number; h_specific: number; flowPhase: string }>;
  dMass: number;
  dEnergy: number;
}

const DEBUG_NODE_ID = '';
const debugHistory: DebugSnapshot[] = [];
const MAX_DEBUG_HISTORY = 20;

function logDebugSnapshot(snapshot: DebugSnapshot): void {
  debugHistory.push(snapshot);
  if (debugHistory.length > MAX_DEBUG_HISTORY) {
    debugHistory.shift();
  }
}

export function dumpDebugHistory(): void {
  console.log(`\n========== DEBUG HISTORY FOR ${DEBUG_NODE_ID} ==========`);
  for (const snap of debugHistory) {
    console.log(`\n--- t=${snap.time.toFixed(3)}s ---`);
    console.log(`  State: m=${snap.mass.toFixed(1)}kg, U=${(snap.internalEnergy/1000).toFixed(1)}kJ, V=${(snap.volume*1000).toFixed(1)}L`);
    console.log(`  Specific: u=${snap.u_specific.toFixed(2)} kJ/kg, v=${snap.v_specific.toFixed(2)} mL/kg`);
    console.log(`  T=${(snap.temperature-273.15).toFixed(2)}°C, P=${(snap.pressure/1e5).toFixed(4)}bar, phase=${snap.phase}, x=${(snap.quality*100).toFixed(1)}%`);
    console.log(`  Rates: dM=${snap.dMass.toFixed(2)} kg/s, dU=${(snap.dEnergy/1000).toFixed(2)} kJ/s`);
    if (snap.flowsIn.length > 0) {
      console.log(`  Flows IN:`);
      for (const f of snap.flowsIn) {
        console.log(`    from ${f.from}: ${f.massFlow.toFixed(2)} kg/s, ${(f.energyFlow/1000).toFixed(2)} kJ/s (h=${(f.h_specific/1000).toFixed(2)} kJ/kg, phase=${f.flowPhase})`);
      }
    }
    if (snap.flowsOut.length > 0) {
      console.log(`  Flows OUT:`);
      for (const f of snap.flowsOut) {
        console.log(`    to ${f.to}: ${f.massFlow.toFixed(2)} kg/s, ${(f.energyFlow/1000).toFixed(2)} kJ/s (h=${(f.h_specific/1000).toFixed(2)} kJ/kg, phase=${f.flowPhase})`);
      }
    }
  }
  console.log(`\n========== END DEBUG HISTORY ==========\n`);
}

// ============================================================================
// Melting (apparent heat capacity)
// ============================================================================

// Width of the smoothed melting transition (K). Real irradiated fuel has a
// solidus-liquidus spread of this order; numerically it keeps the latent
// plateau RK45-friendly.
export const MELT_WIDTH = 25;

/**
 * Melt fraction of a thermal node, derived purely from its temperature:
 * a logistic ramp centered on meltingPoint with width ~MELT_WIDTH. 0 for
 * nodes without melting data.
 */
export function meltFraction(node: { temperature: number; meltingPoint?: number; latentHeatFusion?: number }): number {
  if (!node.meltingPoint || !node.latentHeatFusion) return 0;
  const z = (node.temperature - node.meltingPoint) / MELT_WIDTH;
  return 1 / (1 + Math.exp(-1.7 * z));
}

/**
 * Effective heat capacity (J/K) of a thermal node: m*cp plus, for nodes
 * with melting data, a smooth latent-heat bump (the derivative of
 * meltFraction times m*L). Crossing the melting range therefore absorbs
 * exactly m*L of energy while the temperature plateaus - the apparent-
 * heat-capacity method. Every operator that turns watts into dT/dt must
 * use this, not m*cp directly, or melting nodes will skip their plateau.
 */
/**
 * Fuel-oxide content (kg) of a corium/debris node: total mass minus the
 * unoxidized-metal and concrete-slag inventories. DERIVED, never integrated
 * separately, so composition cannot drift from the total; the floor only
 * absorbs floating-point residue from the inventory integrations.
 * Decay heat and fission-product inventory follow this, not raw mass.
 */
export function fuelOxideMass(node: {
  mass: number; metal?: { zr: number; fe: number }; slagMass?: number;
}): number {
  return Math.max(0,
    node.mass - (node.metal?.zr ?? 0) - (node.metal?.fe ?? 0) - (node.slagMass ?? 0));
}

/**
 * How much of a melt's fuel oxide came from this fuel node (kg). All of it,
 * unless several fuel nodes slump onto the same heap (the sections of a rack):
 * then each owns what it has lost.
 */
export function meltOxideFrom(state: SimulationState, fuel: ThermalNode, melt: ThermalNode): number {
  const oxide = fuelOxideMass(melt);
  const lost = (n: ThermalNode): number => (n.initialMass ?? n.mass) - n.mass;
  let sources = 0, total = 0;
  for (const [, n] of state.thermalNodes) {
    if (!n.meltLocations?.some(l => l.nodeId === melt.id)) continue;
    sources++;
    total += lost(n);
  }
  if (sources <= 1) return oxide;
  return total > 0 ? oxide * lost(fuel) / total : 0;
}

/**
 * This fuel node's share (0-1) of what a melt or heap keeps a ledger of its
 * own for: the part of its fuel that came from here. Over every node that
 * feeds the heap the shares add up to 1, so a shared heap's inventory is
 * counted, aged and released once however many cells filled it.
 */
export function meltShareFrom(state: SimulationState, fuel: ThermalNode, melt: ThermalNode): number {
  const oxide = fuelOxideMass(melt);
  return oxide > 0 ? meltOxideFrom(state, fuel, melt) / oxide : 0;
}

/**
 * mass/initialMass of a thermal node whose remaining amount sizes a heat
 * path (scaleWithMassOf on thermal and convection connections). 1 when no
 * node is named. A named node that is missing, or has no as-built mass to
 * measure against, is a wiring error and throws.
 */
export function massScale(state: SimulationState, nodeId: string | undefined): number {
  if (nodeId === undefined) return 1;
  const node = state.thermalNodes.get(nodeId);
  if (node?.graphiteOxidation?.fullMass !== undefined) return pieceFraction(node);
  if (!node || !(node.initialMass && node.initialMass > 0)) {
    throw new Error(
      `[MassScale] a heat path is sized by thermal node '${nodeId}', which ` +
      (node ? `has no initialMass to measure its remaining amount against` : `does not exist`) +
      ` - factory wiring is broken`);
  }
  return node.mass / (node.builtMass ?? node.initialMass);
}

/**
 * How many of its full set of loose pieces a graphite node holds (pebbles in
 * a draining bed, or on the heap they land in), as a fraction: its mass over
 * the mass the full set would have at the node's own burn-off. Burning makes
 * pebbles lighter, not fewer, so burn-off is divided out. 1 for graphite
 * whose pieces never move.
 */
export function pieceFraction(node: {
  mass: number;
  graphiteOxidation?: { burnoff: number; fullMass?: number };
}): number {
  const g = node.graphiteOxidation;
  if (g?.fullMass === undefined) return 1;
  return node.mass / (g.fullMass * (1 - g.burnoff));
}

export function nodeHeatCapacity(node: {
  mass: number; specificHeat: number; temperature: number;
  specificHeatModel?: SpecificHeatModel;
  meltingPoint?: number; latentHeatFusion?: number;
}): number {
  // A named cp model replaces the constant. Every solid in the plant that has
  // a published cp(T) now declares one, because a constant is wrong by a
  // factor that is specific to the node's job: graphite's cp nearly triples
  // between cold and 2000 K and a lumped graphite node exists precisely for
  // its heat capacity; carbon steel's spikes an order of magnitude through its
  // ferrite-to-austenite transition at 735 C, which is a real hold-up in a
  // vessel heatup; UO2's rises 40% on the way to melting.
  const cp = node.specificHeatModel === undefined ? node.specificHeat
    : node.specificHeatModel === 'graphite' ? graphiteSpecificHeat(node.temperature)
    : solidSpecificHeat(node.specificHeatModel, node.temperature);
  let C = node.mass * cp;
  if (node.meltingPoint && node.latentHeatFusion) {
    const z = (node.temperature - node.meltingPoint) / MELT_WIDTH;
    const s = 1 / (1 + Math.exp(-1.7 * z));
    C += node.mass * node.latentHeatFusion * (1.7 / MELT_WIDTH) * s * (1 - s);
  }
  return C;
}

/**
 * Heat a kilogram of a solid holds over what it held at 300 K, J/kg: the
 * integral of the heat capacity above, the heat of fusion included as far as
 * it has melted. For matter that moves from one node to another and takes its
 * heat with it.
 */
export function solidHeatContent(node: Parameters<typeof nodeHeatCapacity>[0]): number {
  const T0 = 300, n = 64, T = node.temperature;
  // (nodeHeatCapacity without its melting term, which is far too narrow for these steps)
  const cp = (t: number): number => nodeHeatCapacity({ ...node, mass: 1, temperature: t, latentHeatFusion: undefined });
  let sum = 0;
  for (let i = 0; i <= n; i++) sum += (i === 0 || i === n ? 1 : i % 2 ? 4 : 2) * cp(T0 + (T - T0) * i / n);
  return sum * (T - T0) / (3 * n) + meltFraction(node) * (node.latentHeatFusion ?? 0);
}

// ============================================================================
// Conduction Rate Operator
// ============================================================================

/**
 * Conductance of one solid-to-solid heat path (W/K) at the live temperatures
 * of its two nodes, scaled by how much of the path is still there.
 */
export function conductionConductance(
  state: SimulationState, conn: ThermalConnection, node1: ThermalNode, node2: ThermalNode,
): number {
  // Solid conduction, plus (optionally) a packed bed whose effective
  // conductivity is recomputed from the live gas and temperature, plus
  // gray-body radiation across a gap. All three are parallel paths
  // between the same pair of nodes and simply add.
  let conductance = conn.conductance;

  if (conn.packedBed) {
    const bed = conn.packedBed;
    const gasNode = state.flowNodes.get(bed.gasNodeId);
    // A packed bed's conduction depends on what fills its voids, so
    // there is no defensible default here. Guessing air would quietly
    // set the wrong conductivity on the one heat path that decides
    // whether a gas reactor survives a loss of flow.
    if (!gasNode) {
      throw new Error(
        `[Conduction] Packed-bed connection '${conn.id}' names gas node ` +
        `'${bed.gasNodeId}', which does not exist. The bed's effective ` +
        `conductivity depends on the gas filling its voids and cannot be ` +
        `evaluated without it.`
      );
    }
    // Null OR empty: an all-zeros GasComposition is a truthy object, so a
    // bare `!ncg` let a bed whose gas had been pumped out past this guard
    // and on to a fictitious air conductivity - the exact case the message
    // below says is undefined.
    // (A salt or metal is the exception: as much of the bed as stands in it
    // conducts through it instead)
    const hot = gasNode.fluid.coolant ? coolantOf(gasNode) : undefined, wet = hot ? liquidVolumeFraction(gasNode) : 0;
    if (!hot && (!gasNode.fluid.ncg || !(totalMoles(gasNode.fluid.ncg) > 0))) {
      throw new Error(
        `[Conduction] Packed-bed connection '${conn.id}': flow node ` +
        `'${bed.gasNodeId}' carries no non-condensable gas inventory ` +
        `(${gasNode.fluid.ncg ? totalMoles(gasNode.fluid.ncg) : 'null'} mol), so the ` +
        `bed's void conductivity is undefined. A packed bed is only wired for ` +
        `gas-cooled cores - a water-filled bed would need the water ` +
        `conductivity path instead.`
      );
    }
    // Mean of the two node temperatures drives the bed's radiative and
    // solid conductivities - the bed physically spans between them.
    const T_bed = 0.5 * (node1.temperature + node2.temperature);
    const kSolid = pebbleMatrixConductivity(T_bed);
    const dry = wet < 1 ? bedEffectiveConductivity(
      // (A salt's own vapour where there is no other gas)
      gasMoles(gasNode.fluid.ncg) > 0 || !hot ? mixtureThermalConductivity(gasNode.fluid.ncg!, T_bed)
        : hot.vaporConductivity(T_bed, hot.saturatedVaporDensity(gasNode.fluid.temperature)),
      kSolid, bed.voidFraction, T_bed,
      bed.particleDiameter, bed.emissivity,
    ) : 0;
    // (No radiation through the liquid: molten fluorides let some through, but
    // not across the centimetre between pebbles at these temperatures' colours)
    const kEff = wet > 0
      ? wet * bedStagnantConductivity(hot!.liquidThermalConductivity(T_bed), kSolid, bed.voidFraction) + (1 - wet) * dry
      : dry;
    // Bed resistance in series with the receiving structure's own
    // conduction path, if one was supplied.
    const seriesR = bed.seriesShapeFactor
      ? 1 / (reflectorConductivity(T_bed) * bed.seriesShapeFactor)
      : 0;
    conductance += 1 / (1 / (kEff * bed.shapeFactor) + seriesR);
  }

  if (conn.rodConduction) {
    // Fuel pin: pellet interior, pellet-clad gap and half the clad wall in
    // series, all three re-evaluated from the live node temperatures. The
    // connection is wired fuel -> clad, so node1 is the pellet and node2
    // the cladding, which is the order fuelPinConductance expects.
    const rod = conn.rodConduction;
    conductance += rod.rodOuterArea * fuelPinConductance(
      rod.pelletRadius, rod.cladThickness, rod.gap,
      rod.fuelMaterial, rod.cladMaterial,
      node1.temperature, node2.temperature,
    );
  }

  if (conn.rodAxial) conductance += rodAxialConductance(state, conn, node1, node2);

  if (conn.layers) {
    const { material, area, from, to } = conn.layers;
    conductance += area / (from / 2 / solidThermalConductivity(material, node1.temperature)
      + to / 2 / solidThermalConductivity(material, node2.temperature));
  }

  if (conn.enclosure) conductance += enclosureConductance(state, conn.enclosure, node1.temperature, node2.temperature);

  if (conn.graphiteConduction) {
    const path = conn.graphiteConduction;
    const T_path = 0.5 * (node1.temperature + node2.temperature);
    const kGraphite = path.matrix ? pebbleMatrixConductivity(T_path) : reflectorConductivity(T_path);
    // Series resistances: a fixed one where the receiving structure's
    // conduction does not move, and a live one where it does (the steel
    // barrel's k halves between cold and 800 C, and here it is on a
    // conduction path rather than behind a film, so it is worth
    // re-evaluating). The receiving node's own temperature drives it -
    // this is ITS half-thickness, not the gradient's mean.
    let seriesR = path.seriesConductance ? 1 / path.seriesConductance : 0;
    if (path.seriesSolid) {
      seriesR += 1 / (solidThermalConductivity(
        path.seriesSolid.material, node2.temperature) * path.seriesSolid.shapeFactor);
    }
    conductance += 1 / (1 / (kGraphite * path.shapeFactor) + seriesR);
  }

  if (conn.radiationCoeff) {
    // Linearise onto the same conductance so the sign and the
    // accumulation below stay shared. T1^4-T2^4 = (T1-T2)(T1+T2)(T1^2+T2^2),
    // so the (T1-T2) factor divides out exactly - no division by dT, and
    // no singularity when the two nodes are at the same temperature.
    const T1 = node1.temperature, T2 = node2.temperature;
    let dry = 1;
    if (conn.throughGas) {
      const { flowNodeId, bottom, height } = conn.throughGas, gas = state.flowNodes.get(flowNodeId);
      if (!gas) throw new Error(`[Conduction] '${conn.id}' radiates through '${flowNodeId}', which does not exist.`);
      dry = effectiveSurfaceAreas({ id: conn.id, thermalNodeId: '', flowNodeId, surfaceArea: 1,
        tubeBottomElevation: bottom, tubeHeight: height }, gas).vaporArea;
    }
    conductance += SIGMA_SB * conn.radiationCoeff * dry *
      (T1 + T2) * (T1 * T1 + T2 * T2);
  }

  return conductance * massScale(state, conn.scaleWithMassOf);
}

export class ConductionRateOperator implements RateOperator {
  name = 'Conduction';

  computeRates(state: SimulationState): StateRates {
    const rates = createZeroRates();

    // For each thermal connection, compute heat flow rate
    for (const conn of state.thermalConnections) {
      const node1 = state.thermalNodes.get(conn.fromNodeId);
      const node2 = state.thermalNodes.get(conn.toNodeId);

      if (!node1 || !node2) continue;

      // Heat flow from node1 to node2 (W). A path stamped by the solver (it
      // relaxes faster than the step - see stiff-convection.ts) carries the
      // step's constant duty.
      const Q = conn.implicitDuty ??
        conductionConductance(state, conn, node1, node2) * (node1.temperature - node2.temperature);

      // Temperature rate: dT/dt = Q / C_eff (latent-heat plateau included)
      const dT1 = -Q / nodeHeatCapacity(node1);
      const dT2 = Q / nodeHeatCapacity(node2);

      // Accumulate rates
      const existing1 = rates.thermalNodes.get(conn.fromNodeId) || { dTemperature: 0 };
      rates.thermalNodes.set(conn.fromNodeId, { dTemperature: existing1.dTemperature + dT1 });

      const existing2 = rates.thermalNodes.get(conn.toNodeId) || { dTemperature: 0 };
      rates.thermalNodes.set(conn.toNodeId, { dTemperature: existing2.dTemperature + dT2 });
    }

    return rates;
  }
}

// ============================================================================
// Convection Rate Operator
// ============================================================================

// Module-level display state for UI access (mirrors the
// getTurbineCondenserState pattern): the RK45 path never writes
// state.energyDiagnostics, so the panels read these instead.
const lastConvectionHeatRates = new Map<string, number>();
export function recordConvectionHeatRate(connId: string, Q: number): void {
  lastConvectionHeatRates.set(connId, Q);
}

/**
 * A flow node's effective heat capacity (J/K) for wall exchange: water at
 * its effective specific heat (two-phase includes the evaporation buffer) plus
 * the NCG at constant volume. Zero for an empty node.
 */
export function fluidHeatCapacity(node: FlowNode): number {
  const coolant = coolantOf(node);
  let C = 0;
  if (node.fluid.ncg) {
    const n = totalMoles(node.fluid.ncg);
    if (n > 0) C += n * mixtureCv(node.fluid.ncg, node.fluid.temperature);
  }
  if (node.fluid.mass > 0) {
    // The water's effective specific heat needs only its PHASE and its
    // TEMPERATURE, and the accepted mixture solve has already written both
    // onto the node. It used to be re-derived by inverting the steam tables
    // on (U_total - n Cv T)/m - a subtraction of two nearly equal numbers
    // divided by a tiny mass, which is exactly the ill-conditioned form
    // mixture-properties.ts warns about. In a node that has boiled itself
    // down to grams of steam under thousands of moles of hydrogen it
    // produced specific volumes of 1e16 m3/kg and threw straight out of the
    // water tables, killing a run that was otherwise perfectly healthy.
    // Same quantity, no inversion, nothing to cancel.
    C += node.fluid.mass * coolant.effectiveSpecificHeat({
      temperature: node.fluid.temperature,
      pressure: node.fluid.pressure,
      density: node.volume > 0 ? node.fluid.mass / node.volume : 0,
      phase: node.fluid.phase,
      quality: node.fluid.quality ?? 0,
      iceFraction: node.fluid.iceFraction ?? 0,
      // Not read by effectiveSpecificHeat (see above) - filled with the
      // water's own u so the state is at least not the node total over the
      // water mass.
      specificEnergy: nodeWaterSpecificEnergy(node),
    });
  }
  return C;
}

/** Last computed per-connection convective heat rate (W), keyed by connection id */
export function getConvectionHeatRates(): ReadonlyMap<string, number> {
  return lastConvectionHeatRates;
}

export interface ReactorPowerDisplayState {
  coreId: string | null;
  fissionPower: number;    // W - prompt fission power
  decayHeatPower: number;  // W - fission-product decay heat
  thermalPower: number;    // W - total heat deposited in the fuel
  nominalPower: number;    // W - 100% rated power
}

let lastReactorPower: ReactorPowerDisplayState = {
  coreId: null, fissionPower: 0, decayHeatPower: 0, thermalPower: 0, nominalPower: 0,
};

export function getReactorPowerState(): ReactorPowerDisplayState {
  return { ...lastReactorPower };
}

/**
 * Mass flow passing THROUGH a node (kg/s), for the velocity the channel
 * correlations run on.
 *
 * Summing |mdot| over every connection touching the node counts the same
 * throughput twice - once arriving and once leaving - because mass is
 * conserved at the node. Halving it is exact for any topology in balance: a
 * pass-through with one inlet and one outlet, and a header splitting one
 * stream into three, both come out right. A dead-ended branch has no
 * through-flow to speak of and gets half of what it is exchanging, which is
 * as meaningful as a single number there can be.
 *
 * This ran 2x fast everywhere, which inflated Re by 2 and h by ~1.7 on every
 * forced-convection surface in every plant.
 */
export function nodeThroughput(
  state: SimulationState, nodeId: string, table?: Map<string, number>,
): number {
  if (table) return table.get(nodeId) ?? 0;
  let sum = 0;
  for (const fc of state.flowConnections) {
    if (fc.fromNodeId === nodeId || fc.toNodeId === nodeId) {
      sum += Math.abs(fc.massFlowRate);
    }
  }
  return 0.5 * sum;
}

/**
 * Every node's throughput in one sweep of the connection list.
 *
 * Computing it per-consumer is O(connections) EACH, and the convection pass
 * asks twice per convection connection - on a four-loop plant that is 134
 * surfaces x 2 x 87 connections = 23000 iterations per stage to produce at
 * most 72 distinct numbers. One sweep is O(connections) total. Same
 * arithmetic, same result; it is the loop nesting that was the cost.
 */
export function nodeThroughputTable(state: SimulationState): Map<string, number> {
  const t = new Map<string, number>();
  for (const fc of state.flowConnections) {
    const m = Math.abs(fc.massFlowRate);
    t.set(fc.fromNodeId, (t.get(fc.fromNodeId) ?? 0) + m);
    t.set(fc.toNodeId, (t.get(fc.toNodeId) ?? 0) + m);
  }
  for (const [k, v] of t) t.set(k, 0.5 * v);
  return t;
}

/**
 * Everything a wall coefficient needs from the FLUID, which is a property of
 * the node and not of the surface touching it.
 *
 * Only the area, the two characteristic lengths and the wall temperature
 * differ between surfaces on the same node - so a node carrying several of
 * them was paying for the same property blend, density and Prandtl number
 * once per surface. On a four-loop plant that is 49% of the work: 36
 * surfaces face the containment atmosphere and 27 more face `atmosphere`,
 * which is a boundary node whose state never moves at all.
 *
 * Computed once per node per pass, memoised in maps the operator owns for
 * the duration. Nothing is carried between passes - this is not a staleness
 * cache and there is no band to get wrong, just the same arithmetic done
 * once instead of N times.
 */
export interface ConvectionNodeProps {
  liquid: Map<string, LiquidFluidProps>;
  vapor: Map<string, VaporFluidProps>;
  throughput: Map<string, number>;
  /** Gas going up through each rod bundle cut into sections (rising-gas.ts). */
  rising: Map<string, RisingGas>;
  /** The surfaces of each pebble bed whose gas is one node, by that node
   *  (bed-gas.ts). */
  beds: Map<string, BedGas>;
  /** For each wall that touches its node at one nozzle (nozzleFlowId), by the
   *  pair's id: the node as that wall finds it. */
  nozzle: Map<string, FlowNode>;
  /** Sectioned exchangers, by tube node, as they are asked for (sectioned-exchanger.ts). */
  exchangers?: Map<string, { pairs: ExchangerPairs; last?: { walls: number[]; answer: ExchangerAnswer } }>;
}

interface LiquidFluidProps {
  rho: number; mu: number; k: number; cp: number; Pr: number; beta: number;
}
export interface VaporFluidProps {
  k: number; mu: number; cpMass: number; M: number; Pr: number;
  rho_g: number; nSteam: number; nNcg: number;
}

export function makeConvectionNodeProps(state: SimulationState): ConvectionNodeProps {
  const cache: ConvectionNodeProps =
    { liquid: new Map(), vapor: new Map(), throughput: nodeThroughputTable(state), rising: new Map(), beds: bedGases(state), nozzle: new Map() };
  for (const [id, node] of state.flowNodes) {
    const both = node.layers?.both, through = cache.throughput.get(id);
    if (both && through !== undefined) for (const r of [both.lower, both.upper]) cache.throughput.set(r.id, through);
  }
  // Now, on the state as it stands: a caller may be about to nudge one wall
  // to see what its own heat does
  for (const conn of state.convectionConnections) {
    if (conn.risingGas) risingGasFor(state, conn, cache);
    if (conn.nozzleFlowId) {
      const node = state.flowNodes.get(conn.flowNodeId);
      const flow = state.flowConnections.find(c => c.id === conn.nozzleFlowId);
      if (!node || !flow) {
        throw new Error(`[Convection] pair '${conn.id}' stands at the nozzle of '${conn.nozzleFlowId}' on ` +
          `'${conn.flowNodeId}', and ${node ? 'that connection' : 'that node'} does not exist`);
      }
      const at = nodeAtNozzle(node, flow, `nozzle-${conn.id}`);
      cache.nozzle.set(conn.id, at);
      // What washes the wall is its own line's flow, not the tube's
      if (at !== node) cache.throughput.set(at.id, Math.abs(flow.massFlowRate));
    }
  }
  return cache;
}

export function liquidPropsFor(
  flowNode: FlowNode, cache?: ConvectionNodeProps,
): LiquidFluidProps {
  const coolant = coolantOf(flowNode);
  const hit = cache?.liquid.get(flowNode.id);
  if (hit) return hit;
  const fluid = flowNode.fluid;
  const T = fluid.temperature;
  // Liquid properties at the node's OWN temperature. These were mu = 3e-4,
  // k = 0.6, Pr = 2.0 - one set of roughly-150 C values applied to every
  // liquid in every plant. Water is not that: its viscosity falls by a
  // factor of twelve between 20 C and 330, its conductivity has a maximum
  // near 150 C, and its Prandtl number runs from 7 down to 0.8 and back up.
  const rho = fluid.phase === 'two-phase'
    ? coolant.saturatedLiquidDensity(T)
    : fluid.mass / flowNode.volume;
  const mu = coolant.liquidViscosity(T);
  const k = coolant.liquidThermalConductivity(T);
  const cp = coolant.liquidSpecificHeat(T);
  const out: LiquidFluidProps = {
    rho, mu, k, cp, Pr: (cp * mu) / k,
    beta: coolant.liquidThermalExpansivity(T),
  };
  cache?.liquid.set(flowNode.id, out);
  return out;
}

/**
 * Viscosity of a node's whole vapour phase - steam plus non-condensables - at
 * an arbitrary temperature (Pa-s).
 *
 * Separate from vaporPropsFor because the callers that need it evaluate their
 * properties at a FILM temperature, halfway between a hot solid and the bulk
 * gas, rather than at the node's own. vaporPropsFor is anchored to
 * `flowNode.fluid.temperature` and caches by node id, so it cannot answer "at
 * this other temperature" - and giving it a temperature argument would make
 * its cache key wrong. This takes the temperature explicitly and does not
 * cache.
 *
 * The steam mass is the vapour fraction `quality - iceFraction` of the node's
 * water, which is the vapour fraction in EVERY phase - no branch, and the
 * sub-triple-point ice that rides with the gas does not count as steam. That
 * is the same derivation the two oxidation models use for their steam OXIDANT
 * inventory, which is the point: a node's steam has to mean one thing, or the
 * reaction rate and the transport coefficient that limits it disagree about
 * how much steam is there.
 *
 * Steam's PARTIAL density - what IAPWS wants - is taken the same way
 * nodeVaporDensity takes its steam term, and deliberately NOT by dividing the
 * steam mass by nodeGasVolume. `gasVolume` is the NON-CONDENSABLE pocket the
 * mixture solve opened, not the vapour space: for a node of pure steam with no
 * gas in it at all, the solve legitimately stores zero, and an earlier draft of
 * this function divided by that zero and threw on a perfectly ordinary
 * uncovered-core node (900 mol of steam at 1000 K). So:
 *   - a vapour-phase node is all vapour, and its steam density is simply the
 *     water mass over the node volume;
 *   - anything else has its steam at saturation by definition, which is what
 *     the tables are for. (Two-phase implies T below the critical point, so
 *     the saturated branch is always in range when it is reached.)
 */
export function nodeVaporViscosity(flowNode: FlowNode, T_eval: number): number {
  const coolant = coolantOf(flowNode);
  const fluid = flowNode.fluid;
  const steamVaporMass = Math.max(0, fluid.mass *
    ((fluid.quality ?? 0) - (fluid.iceFraction ?? 0)));
  const steamMoles = steamVaporMass / coolant.molarMass;
  const rhoSteam = fluid.phase === 'vapor'
    ? steamVaporMass / flowNode.volume
    : coolant.saturatedVaporDensity(fluid.temperature);
  return coolant.mixedViscosity(fluid.ncg, steamMoles, rhoSteam, T_eval);
}

export function vaporPropsFor(
  flowNode: FlowNode, cache?: ConvectionNodeProps,
): VaporFluidProps {
  const coolant = coolantOf(flowNode);
  const hit = cache?.vapor.get(flowNode.id);
  if (hit) return hit;
  const T = flowNode.fluid.temperature;
  const ncg = flowNode.fluid.ncg;
  // TOTAL moles, aerosol included, where the three places that weight gas
  // against steam or water use gasMoles() instead. The difference here is not
  // a weight but a BRANCH: with no steam, a composition with any moles at all
  // takes the dry-gas path below. Counting only gas moves that branch point
  // to the last gas molecule out of a drying node, and the layered vessel
  // diverges on it ('drained through the bottom until it is dry' piles water
  // into cb-1) - the node is marginal on film conduction and the step change
  // in properties is what tips it. A space holding nothing but 1e-46 mol of
  // caesium is priced as that aerosol either way, which is a fiction; it is
  // a fiction multiplied by a vapour-exposed area of nearly zero.
  const nNcg = ncg ? totalMoles(ncg) : 0;
  // Steam sharing the vapor space (all water for a vapor node, the vapor
  // fraction for a two-phase node)
  const steamVaporMass = flowNode.fluid.phase === 'two-phase'
    ? flowNode.fluid.mass * (flowNode.fluid.quality ?? 0)
    : flowNode.fluid.mass;
  const nSteam = steamVaporMass / coolant.molarMass;
  const xNcg = nNcg > 0 ? nNcg / (nNcg + nSteam) : 0;
  // Mole-fraction blend of steam and NCG transport properties.
  //
  // The steam side used to be k = 0.03, mu = 2e-5 flat - one set of numbers
  // for every vapour space in every plant. Steam is not that: between a 100 C
  // containment atmosphere and 500 C superheat its conductivity doubles
  // (0.025 -> 0.055) and its viscosity does too (1.2e-5 -> 2.8e-5), so the
  // constants were ~20% low on conductivity and ~60% HIGH on viscosity for the
  // containment case these correlations mostly serve. Both IAPWS formulations
  // are already in this repo (steam-transport.ts, serving the boiler tube
  // films), and both want (T, rho) - which is exactly what a flow node has.
  //
  // The density they are evaluated at is steam's own PARTIAL density in the
  // vapour space, not the mixture's: the dilute-gas limit of each formulation
  // is a function of temperature alone, and the finite-density corrections
  // belong to how much steam is actually there. A node with grams of humidity
  // in helium therefore prices its steam as near-ideal, which it is.
  //
  // A NODE THAT HOLDS LIQUID HAS ITS VAPOUR ON THE DOME: saturated, at the
  // node's own temperature. Only a single-phase VAPOUR node can be superheated
  // and only there does its own steam over its own vapour volume give the
  // density; for a two-phase node the two agree to thirteen digits anyway (the
  // mixture solve puts the vapour on the dome), and for a liquid one there is
  // no steam inventory to divide - `steamVaporMass` is then the node's WHOLE
  // water mass, which is not steam at all.
  //
  // Dividing that by whatever pocket is left is how cb-1 of the
  // prompt-criticality preset priced 44 TONNES of water as 1e12 kg/m3 of steam
  // in 4e-8 m3 of vapour space, and at that density the IAPWS viscosity
  // correlation underflows to ZERO. A zero viscosity is an infinite settling
  // velocity (rho d^2 g / 18 mu), so the aerosol operator asked the solver for
  // 4e11 mol/s out of a node holding 1e-8 mol, and the run threw [RK45] error
  // 1e10 at t=0 (the first thing to ask this function for a viscosity rather
  // than a film coefficient was the aerosol; the number was always wrong).
  //
  // A LIQUID-FULL node has no resolvable vapour space (gasVolume 0) either,
  // and the surface split can still hand this function a vapour-exposed area -
  // so that case needs an answer, and saturation is the same physical one.
  // (It is the state nodeVaporDensity falls to, for the same reason.) Not a
  // fallback constant - a state, read from the tables. Above the critical
  // temperature the tables pin it at the critical density, 297 kg/m3.
  const steamProps = () => {
    const Vgas = nodeGasVolume(flowNode);
    const rhoSteam = flowNode.fluid.phase === 'vapor' && Vgas > 0 && steamVaporMass > 0
      ? steamVaporMass / Vgas
      : coolant.saturatedVaporDensity(T);
    if (!(rhoSteam > 0)) {
      throw new Error(`[Convection] node '${flowNode.id}' at ${T.toFixed(1)} K gave a steam ` +
        `density of ${rhoSteam} kg/m3 (${steamVaporMass} kg in ${Vgas} m3), so its steam ` +
        `transport properties have no density to be evaluated at.`);
    }
    return {
      k: coolant.vaporConductivity(T, rhoSteam),
      mu: coolant.vaporViscosity(T, rhoSteam),
      cpMolar: coolant.vaporCpMolar(T),
    };
  };
  // A node whose vapour space is pure NCG has no steam to price, and the
  // blend below multiplies the steam terms by (1 - xNcg) = 0 anyway - so do
  // not go asking the steam tables about a density of zero.
  let k: number, mu: number, cpMolar: number, M: number;
  if (!(nSteam > 0) && ncg) {
    k = mixtureThermalConductivity(ncg, T);
    mu = mixtureViscosity(ncg, T);
    cpMolar = mixtureCp(ncg, T);
    M = averageMolecularWeight(ncg);
    const dry: VaporFluidProps = {
      k, mu, cpMass: cpMolar / M, M, Pr: (cpMolar / M) * mu / k,
      rho_g: nodeVaporDensity(flowNode), nSteam, nNcg,
    };
    cache?.vapor.set(flowNode.id, dry);
    return dry;
  }
  const steam = steamProps();
  const k_steam = steam.k, mu_steam = steam.mu, cpMolar_steam = steam.cpMolar, M_steam = coolant.molarMass;
  k = k_steam; mu = mu_steam; cpMolar = cpMolar_steam; M = M_steam;
  if (xNcg > 0 && ncg) {
    k = (1 - xNcg) * k_steam + xNcg * mixtureThermalConductivity(ncg, T);
    mu = (1 - xNcg) * mu_steam + xNcg * mixtureViscosity(ncg, T);
    cpMolar = (1 - xNcg) * cpMolar_steam + xNcg * mixtureCp(ncg, T);
    M = (1 - xNcg) * M_steam + xNcg * averageMolecularWeight(ncg);
  }
  const cpMass = cpMolar / M;
  const out: VaporFluidProps = {
    k, mu, cpMass, M, Pr: cpMass * mu / k,
    // Vapor-space density: ideal-gas steam at its partial pressure plus the
    // NCG mixture (valid above the water critical point, unlike the
    // saturated-vapor table this replaced)
    rho_g: nodeVaporDensity(flowNode),
    nSteam, nNcg,
  };
  cache?.vapor.set(flowNode.id, out);
  return out;
}

/**
 * Heat a wall is giving its fluid right now (W, positive into the fluid): the
 * live correlations for one convection pair, on the state as it stands. One
 * path for the rate operator and for the solver's stiff-pair probe
 * (stiff-convection.ts), which differences it in the wall temperature.
 */
export function convectionPairHeat(
  state: SimulationState, conn: ConvectionConnection, cache: ConvectionNodeProps,
): number {
  const parts = convectionPairParts(state, conn, cache);
  return parts.lower + parts.upper;
}

/** The same in two parts for a vessel of two regions: what each takes from
 *  the wall it touches. Anywhere else it is all in `lower`. */
export function convectionPairParts(
  state: SimulationState, conn: ConvectionConnection, cache: ConvectionNodeProps,
): { lower: number; upper: number } {
  if (conn.section) return { lower: sectionHeat(state, conn, cache), upper: 0 };
  const node = state.flowNodes.get(conn.flowNodeId);
  const both = node?.layers?.both;
  if (!both) {
    const all = wholePairHeat(state, conn, cache);
    return node?.layers && node.layers.at.upper.V > 0 ? { lower: 0, upper: all } : { lower: all, upper: 0 };
  }
  const split = effectiveSurfaceAreas(conn, node!), scale = massScale(state, conn.scaleWithMassOf);
  // (Each region wets its share as an ordinary vessel of the same stuff would)
  const part = (region: FlowNode, area: number): number =>
    area > 0 ? wholePairHeat(state, { ...conn, surfaceArea: area * scale, tubeHeight: undefined, scaleWithMassOf: undefined }, cache, region) : 0;
  return { lower: part(both.lower, split.liquidArea), upper: part(both.upper, split.vaporArea) };
}

/** Where the face of the ice in an ice pair is, and the heat it gives the gas there. */
export function icePairFace(state: SimulationState, conn: ConvectionConnection, cache: ConvectionNodeProps): IceFace {
  const ice = state.thermalNodes.get(conn.thermalNodeId)!, gas = state.flowNodes.get(conn.flowNodeId)!;
  requireWater(gas, 'an ice bed');
  return solveIceFace(ice.temperature, gas.fluid.temperature, iceConductance(ice, conn),
    T => pairHeatWithFaceAt(state, conn, cache, T));
}

function wholePairHeat(
  state: SimulationState, conn: ConvectionConnection, cache: ConvectionNodeProps, region?: FlowNode,
): number {
  const node = state.thermalNodes.get(conn.thermalNodeId);
  return node?.ice && !region ? icePairFace(state, conn, cache).heatToGas
    : pairHeatWithFaceAt(state, conn, cache, node?.temperature, region);
}

/** The pair's heat (W, into the fluid) with the solid's face at `T_face`: its node's own temperature for all but ice. */
export function pairHeatWithFaceAt(
  state: SimulationState, conn: ConvectionConnection, cache: ConvectionNodeProps, T_face: number | undefined, region?: FlowNode,
): number {
  const thermalNode = state.thermalNodes.get(conn.thermalNodeId);
  const flowNode = region ?? cache.nozzle.get(conn.id) ?? state.flowNodes.get(conn.flowNodeId);
  if (!thermalNode || !flowNode || T_face === undefined) {
    throw new Error(`[Convection] pair '${conn.id}' names a missing node ` +
      `('${conn.thermalNodeId}' / '${conn.flowNodeId}')`);
  }
  // Split the surface into liquid-wetted and vapor-exposed portions by
  // the node's liquid level (tubes above the water line barely transfer).
  const split = effectiveSurfaceAreas(conn, flowNode);
  const areaScale = massScale(state, conn.scaleWithMassOf);
  const liquidArea = split.liquidArea * areaScale;
  const vaporArea = split.vaporArea * areaScale;

  const dT = T_face - flowNode.fluid.temperature;
  // Two lengths, because the correlations want different ones. D_heater
  // is the rod or tube the heat comes off, which is what film boiling
  // blankets; D_flow is the passage the coolant runs in, which is what
  // the channel correlations are written against. They coincide for a
  // bare surface in a big volume and differ by ~2x in a rod bundle.
  const D_heater = conn.characteristicDiameter ?? flowNode.hydraulicDiameter;
  const D_flow = conn.flowHydraulicDiameter ?? D_heater;

  // Each coefficient is only ever used against its own area, and a
  // single-phase node has one of them at exactly zero - which is most
  // surfaces in most plants. Computing the other anyway was half the
  // convection pass multiplied by nothing: two correlation sets, a
  // mixture-property sweep over every gas species, and a saturation
  // lookup, to scale a zero.
  const wetted = liquidArea > 0 ? liquidWallHeatTransfer(flowNode, state, conn, D_flow, D_heater, cache) : undefined;
  let h_liquid = wetted?.total ?? 0;
  if (wetted && conn.boilingLimit !== undefined && wetted.phaseChange > 0) {
    // Either holds it back: the surface, or how fast water gets to it. Water
    // at its boiling point has nothing else to do with heat than boil.
    const boiled = flowNode.fluid.phase === 'two-phase' ? wetted.total : wetted.phaseChange;
    const free = boiled * liquidArea * dT;
    h_liquid -= boiled * free / (free + conn.boilingLimit);
  }
  if (conn.risingGas) {
    // The gas passing over the exposed part is what comes up between the
    // rods. A wall below the dew point condenses the room's steam besides.
    const condensing = vaporArea > 0 && dT < 0
      ? vaporWallHeatTransfer(flowNode, state, D_flow, T_face, conn, cache).condensation : 0;
    return h_liquid * liquidArea * dT + condensing * vaporArea * dT
      + risingGasHeat(state, conn, flowNode, T_face, vaporArea, cache);
  }
  // (the gas a recombiner's catalyst draws past itself, not the room's own stirring)
  if (thermalNode.recombiner) {
    return h_liquid * liquidArea * dT
      + catalystHeatToGas(thermalNode.recombiner.capacity, flowNode, T_face, vaporArea / (CATALYST_AREA * thermalNode.recombiner.capacity));
  }
  const bed = region ? undefined : bedGasOf(conn, cache);
  if (bed) return h_liquid * liquidArea * dT + bedGasHeat(state, bed, conn, cache);
  const h_vapor = vaporArea > 0
    ? vaporWallHeatTransfer(flowNode, state, D_flow, T_face, conn, cache).total
    : 0;
  // (over a rack; it does not go by way of the film)
  const radiated = conn.enclosure
    ? enclosureHeat(state, conn.enclosure, T_face, flowNode.fluid.temperature) : 0;
  // A layer between film and metal (insulation) adds in series per unit
  // area: U = 1/(1/h + R).
  const R = conn.seriesResistance ?? 0;
  const U_liquid = R > 0 ? h_liquid / (1 + h_liquid * R) : h_liquid;
  const U_vapor = R > 0 ? h_vapor / (1 + h_vapor * R) : h_vapor;
  return U_liquid * liquidArea * dT + U_vapor * vaporArea * dT + radiated;
}

/**
 * What the walls and cover over a rack give a pool's gas and the surface of its
 * water (W): heat that goes in from above and raises no bubbles. Negative where
 * steam is condensing on them.
 */
export function heatFromAbove(state: SimulationState, cache: ConvectionNodeProps): Map<string, number> {
  const heat = new Map<string, number>();
  for (const conn of state.convectionConnections) {
    if (!conn.enclosure || conn.flowNodeId !== conn.enclosure.poolId) continue;
    const node = state.flowNodes.get(conn.flowNodeId)!, wall = state.thermalNodes.get(conn.thermalNodeId)!;
    const { vaporArea } = effectiveSurfaceAreas(conn, node);
    const film = vaporArea > 0
      ? vaporArea * vaporWallHeatTransfer(node, state, conn.characteristicDiameter!, wall.temperature, conn, cache).total
        * (wall.temperature - node.fluid.temperature) : 0;
    heat.set(node.id, (heat.get(node.id) ?? 0) + film + enclosureHeat(state, conn.enclosure, wall.temperature, node.fluid.temperature));
  }
  return heat;
}

/**
 * How much the heat every node takes from its walls changes per kg/s of flow
 * through each of its connections: for the flow solve (sourceSlope in
 * pressure-solver.ts). A wall film sees the flow only as its node's
 * throughput, half the sum of |w| over the node's connections, so one slope
 * per node serves them all. Calls back with the node, the connection and
 * d(heat INTO the node)/dw, J per kg of from->to flow.
 */
export function convectionFlowSlopes(
  state: SimulationState, visit: (nodeId: string, conn: FlowConnection, slope: number) => void,
): void {
  const cache = makeConvectionNodeProps(state);
  const table = cache.throughput;
  const moved: ConvectionNodeProps = { ...cache, throughput: new Map(table), exchangers: undefined };
  const dG = new Map<string, number>();
  for (const [id, G] of table) {
    const d = 1e-3 * (1 + G);
    dG.set(id, d);
    moved.throughput.set(id, G + d);
  }
  const slopes = new Map<string, number>();
  for (const conn of state.convectionConnections) {
    const node = state.flowNodes.get(conn.flowNodeId);
    if (!node || node.isBoundary || !state.thermalNodes.has(conn.thermalNodeId)) continue;
    const d = dG.get(conn.flowNodeId);
    if (d === undefined) continue; // nothing is connected to it
    const dQ = convectionPairHeat(state, conn, moved) - convectionPairHeat(state, conn, cache);
    slopes.set(conn.flowNodeId, (slopes.get(conn.flowNodeId) ?? 0) + dQ / d);
  }
  for (const conn of state.flowConnections) {
    const half = conn.massFlowRate < 0 ? -0.5 : 0.5;
    for (const id of [conn.fromNodeId, conn.toNodeId]) {
      const slope = slopes.get(id);
      if (slope) visit(id, conn, half * slope);
    }
  }
}

/**
 * Book `Q` (W) going into ice: what it warms, what it melts, and the water
 * that leaves on the baskets (the gas has given up Q elsewhere).
 * `sign` -1 takes the same booking out again.
 */
export function addIceHeat(rates: StateRates, ice: ThermalNode, conn: ConvectionConnection, Q: number, sign = 1): void {
  const { melt, dTemperature } = iceResponse(ice, conn, Q);
  let solid = rates.thermalNodes.get(ice.id);
  if (!solid) rates.thermalNodes.set(ice.id, solid = { dTemperature: 0 });
  solid.dTemperature += sign * dTemperature;
  solid.dMass = (solid.dMass ?? 0) - sign * melt;
  solid.dIceFilm = (solid.dIceFilm ?? 0) + sign * melt;
}

/** Book the meltwater running on down: to the ice below, or off the lowest into the gas's node. */
function addFilmRunoff(rates: StateRates, ice: ThermalNode, conn: ConvectionConnection): void {
  const runoff = filmRunoff(ice, conn), { below } = ice.ice!;
  const drip = (id: string, kgs: number): void => {
    const r = rates.thermalNodes.get(id) ?? { dTemperature: 0 };
    rates.thermalNodes.set(id, r);
    r.dIceFilm = (r.dIceFilm ?? 0) + kgs;
  };
  drip(ice.id, -runoff);
  if (below !== undefined) { drip(below, runoff); return; }
  const flow = rates.flowNodes.get(conn.flowNodeId) ?? { dMass: 0, dEnergy: 0 };
  rates.flowNodes.set(conn.flowNodeId, flow);
  flow.dMass += runoff;
  flow.dEnergy += runoff * meltwaterEnergy();
}

export class ConvectionRateOperator implements RateOperator {
  name = 'Convection';
  knowsRegions = true;

  computeRates(state: SimulationState): StateRates {
    const rates = createZeroRates();
    const cache = makeConvectionNodeProps(state);

    for (const conn of state.convectionConnections) {
      const thermalNode = state.thermalNodes.get(conn.thermalNodeId);
      const flowNode = state.flowNodes.get(conn.flowNodeId);

      if (!thermalNode || !flowNode) continue;
      // A pair the solver has stamped for this step (its relaxation is
      // faster than the step - see stiff-convection.ts) exchanges the step's
      // constant duty instead of the live correlation.
      let Q: number, upper: number;
      if (conn.implicitThisStep) {
        if (conn.implicitDuty === undefined) {
          throw new Error(`[Convection] pair '${conn.id}' is stamped implicit for this step ` +
            `but carries no duty - the stamp and the duty are set together`);
        }
        Q = conn.implicitDuty;
        upper = conn.implicitUpperDuty ?? 0;
        lastConvectionHeatRates.set(conn.id, Q);
      } else {
        const parts = convectionPairParts(state, conn, cache);
        Q = parts.lower + parts.upper;
        upper = parts.upper;
        lastConvectionHeatRates.set(conn.id, Q);
      }

      if (thermalNode.ice) {
        addIceHeat(rates, thermalNode, conn, -Q);
        addFilmRunoff(rates, thermalNode, conn);
      } else {
        // Solid temperature rate (effective capacity includes latent heat)
        const existing = rates.thermalNodes.get(conn.thermalNodeId) || { dTemperature: 0 };
        rates.thermalNodes.set(conn.thermalNodeId, {
          dTemperature: existing.dTemperature - Q / nodeHeatCapacity(thermalNode),
        });
      }

      // Fluid energy rate (positive Q means heat INTO fluid)
      const dU_fluid = Q;

      let flow = rates.flowNodes.get(conn.flowNodeId);
      if (!flow) rates.flowNodes.set(conn.flowNodeId, flow = { dMass: 0, dEnergy: 0 });
      flow.dEnergy += dU_fluid;
      if (flowNode.layers) upperRates(flow).U += upper;
    }

    return rates;
  }
}

/*
 * Wetted-surface heat transfer coefficient: single-phase convection -
 * Dittus-Boelter blended with Churchill-Chu on the liquid's own Rayleigh
 * number, both on properties read at the node's temperature - plus, for a
 * saturated (two-phase) node with a HOT wall, boiling.
 *
 * Cold walls get the single-phase term and nothing else. See the comment
 * at the branch itself for why there is no condensation term here: it is a
 * wall that cannot nucleate, the vapor-exposed share of the same surface
 * already carries condensation, and the latent heat is in the node's
 * (u,v) bookkeeping either way.
 *
 * Hot walls (boiling): the full boiling curve. Below the critical heat
 * flux the same saturated-Thom nucleate term applies. Past the boiling
 * crisis the wall progressively vapor-blankets: we model transition
 * boiling as partial surface wetting - a wetted fraction f that falls
 * smoothly from 1 at the CHF superheat (Thom inverted at the Zuber flux) to
 * 0 at the minimum-film-boiling superheat (Groeneveld & Stewart). The dry fraction
 * transfers by Bromley film boiling
 * plus radiation across the vapor film. The result is the classic
 * N-shaped q(dT) curve - nucleate rise, transition collapse, slow film-
 * boiling recovery - with no steps, no hysteresis, and every branch
 * evaluated from the same saturated-property tables.
 */

/** Forced convection to a surface (W/m²-K): Dittus-Boelter in a channel (more where it is rough), or a pebble bed's own law. */
function forcedConvection(
  conn: ConvectionConnection | undefined, massFlow: number, Re: number, Pr: number, k: number, mu: number, D: number,
): number {
  if (conn?.pebbleBedArea) {
    const d = conn.characteristicDiameter!;
    return pebbleBedNusselt(massFlow * d / (conn.pebbleBedArea * mu), Pr) * k / d;
  }
  const rough = conn?.roughness ? roughWallFactor(Re, conn.roughness / D, Pr) : 1;
  return Re > 0 ? (conn?.bundleFactor ?? 1) * rough * (0.023 * Math.pow(Re, 0.8) * Math.pow(Pr, 0.4) * k) / D : 0;
}

/**
 * The liquid-side wall coefficient, broken into the mechanisms that make it
 * up (W/m²-K).
 *
 * Split out of the operator for the same reason the vapor side was: the
 * composed number is what the plant feels, and it is the composition - a
 * forced term, a floor, and a phase-change term that sometimes REPLACES part
 * of the others - that is easy to get wrong.
 */
export function liquidWallHeatTransfer(
  flowNode: FlowNode,
  state: SimulationState,
  conn: ConvectionConnection,
  D: number,
  D_heater: number = D,
  cache?: ConvectionNodeProps,
): {
  total: number; singlePhase: number; phaseChange: number;
  natural: number; forced: number; Re: number;
} {
    const fluid = flowNode.fluid, coolant = coolantOf(flowNode);
    const T = fluid.temperature;

    const totalMassFlow = nodeThroughput(state, flowNode.id, cache?.throughput);
    const { rho, mu, k, cp, Pr, beta } = liquidPropsFor(flowNode, cache);

    // The passage washing THIS surface, which in a rod bundle is not the
    // node's bore: the rods take 36% of it.
    const flowArea = conn.flowPassageArea ?? flowNode.flowArea;
    const velocity = totalMassFlow / (rho * flowArea);
    const Re = (rho * velocity * D) / mu;

    // Forced convection. Dittus-Boelter is a turbulent correlation and the
    // laminar branch is not it, but the natural-convection term below is what
    // actually carries a quiescent surface, so the forced part is left to
    // fade out with Re rather than being switched off at 2300.
    const h_forced = conn.pebbleBedArea && !coolant.boilingCurve
      ? wetBedNusselt(totalMassFlow * conn.characteristicDiameter! / (conn.pebbleBedArea * mu), Pr) * k / conn.characteristicDiameter!
      : coolant.boilingCurve
      ? forcedConvection(conn, totalMassFlow, Re, Pr, k, mu, D)
      : (conn.bundleFactor ?? 1) * k / D * forcedNusselt(Re, Pr,
        mu / coolant.liquidViscosity(Math.max(coolant.freezes, state.thermalNodes.get(conn.thermalNodeId)?.temperature ?? T)),
        conn.roughness ? roughWallFactor(Re, conn.roughness / D, Pr) : 1);

    // Natural convection, replacing a flat 500 W/m²-K floor. Churchill-Chu on
    // the liquid's own Rayleigh number - and beta here is a REAL property,
    // not the ideal gas's 1/T: water's expansivity is ten times smaller than
    // 1/T at room temperature, passes through zero at its 4 C density
    // maximum, and diverges at the critical point, which is why near-critical
    // natural circulation is so vigorous.
    const thermalNode = state.thermalNodes.get(conn.thermalNodeId);
    const dTwall = thermalNode ? Math.abs(thermalNode.temperature - T) : 0;
    const h_natural = naturalConvectionCoeff(
      Math.abs(beta) * dTwall, rho, mu, k, cp, D);

    // Same cubic blend the vapor side uses: smooth everywhere, and it reduces
    // to whichever mechanism is doing the work.
    let h = Math.cbrt(
      h_natural * h_natural * h_natural + h_forced * h_forced * h_forced);
    const singlePhase = h;
    let phaseChange = 0;

    // Boiling on a HOT wall in a saturated node. There is deliberately no
    // matching branch for a cold one.
    //
    // Nucleate boiling is a wall process: vapor is generated AT the surface,
    // out of cavities that only nucleate when the wall is superheated, and
    // the correlation is really a statement about how many of those sites are
    // active. A subcooled wall nucleates nothing, so there is no
    // wall-anchored condensation phenomenon for an inverted boiling
    // correlation to describe - which is what used to sit here, Thom run
    // backwards on the wetted fraction of a cold wall.
    //
    // What condensation there is happens on the VAPOR-exposed share of the
    // surface, and effectiveSurfaceAreas already splits it off and hands it
    // to the condensation model on the vapor side. Adding a phase-change term
    // to the wetted share on top of that describes the same vapor twice.
    //
    // Nor is any latent heat lost by dropping it: phase comes from (u,v), so
    // energy taken out of a two-phase node condenses vapor inside the node as
    // a matter of bookkeeping. `h` only ever set the RATE.
    //
    // Measured before removing it, because it was not dead code - it fired on
    // 60-80% of samples on every outer casing wall in every water preset, and
    // was 93-95% of those surfaces' coefficient. It made no difference
    // anyway: on all of them the far side is a gas, and a 7 W/m²-K gas film
    // against a 17000 W/m²-K liquid one IS the resistance. Settled pwr, with
    // against without: 360.4 vs 364.2 kW across the wall, SG duty 1040903 vs
    // 1039918 kW, the wall sitting 0.338 vs 0.526 K under the fluid. What it
    // did change is how fast the wall gets there - about 20x - so casing
    // metal now takes minutes rather than seconds to find its offset.
    if (!coolant.boilingCurve) {
      // A liquid under gas is far short of boiling whatever its phase reads
      // (a trace of it is vapour), so it is the wall against the boiling point
      // at the node's pressure that matters here. Where its vapour amounts to
      // nothing, a pipe drawn empty holds a vacuum and not a boiling liquid.
      if (thermalNode && fluid.pressure < coolant.criticalPressure && coolant.saturationPressure(thermalNode.temperature) > BOILS_AT_LEAST
          && thermalNode.temperature > coolant.saturationTemperature(fluid.pressure)) {
        throw new Error(`[Convection] '${conn.thermalNodeId}' at ${thermalNode.temperature.toFixed(0)} K would boil the ` +
          `${coolant.name} in '${flowNode.id}' (${(fluid.pressure / 1e5).toFixed(2)} bar, boils at ` +
          `${coolant.saturationTemperature(fluid.pressure).toFixed(0)} K). Boiling ${coolant.name} is not modelled.`);
      }
    } else if (fluid.phase === 'two-phase') {
      const thermalNode = state.thermalNodes.get(conn.thermalNodeId);
      if (thermalNode && thermalNode.temperature > fluid.temperature) {
        // Full boiling curve with post-CHF collapse. Convection and nucleate
        // boiling act only on the wetted fraction; the vapor film replaces
        // (not augments) them on the rest of the surface - this IS the h
        // collapse.
        // D_heater, not D_flow: Bromley film boiling is about the cylinder
        // the vapor film is wrapped around.
        const { wettedFraction, h_phaseChange } = boilingCurve(
          fluid.temperature, fluid.pressure, thermalNode.temperature, D_heater
        );
        h = wettedFraction * h + h_phaseChange;
        phaseChange = h_phaseChange;
      }
    } else if (thermalNode && fluid.phase === 'liquid' && thermalNode.temperature > T
        && fluid.pressure < coolant.criticalPressure) {
      // SUBCOOLED boiling: water short of saturation against a wall past it.
      // The two mechanisms add, each on its own driving difference - the film
      // on wall minus bulk, the boiling on wall minus saturation (Rohsenow's
      // superposition) - so the boiling comes in from nothing as the wall
      // passes saturation, and joins the saturated branch above as the bulk
      // reaches it. Its bubbles collapse in the bulk: all of it heats the
      // liquid. Without it cladding in a PWR's hot channel had only convection
      // to hold it, and ran as far past saturation as that took.
      const T_sat = coolant.saturationTemperature(fluid.pressure);
      const superheat = thermalNode.temperature - T_sat;
      if (superheat > 0) {
        const { wettedFraction, h_phaseChange } = boilingCurve(
          T_sat, fluid.pressure, thermalNode.temperature, D_heater, Math.max(0, T_sat - T));
        // (h is what the caller multiplies by wall minus bulk)
        phaseChange = h_phaseChange * superheat / (thermalNode.temperature - T);
        h = wettedFraction * h + phaseChange;
      }
    }

    return { total: h, singlePhase, phaseChange, natural: h_natural, forced: h_forced, Re };
}

/**
 * The vapor-side wall coefficient, broken into the mechanisms that make it
 * up (W/m²-K, all referred to |T_bulk - T_wall|).
 *
 * Split out of the operator so the composed path - not just its pieces - can
 * be tested directly: it is the interaction between the sensible layer and
 * the mass transfer riding on it that is easy to get wrong.
 */
export function vaporWallHeatTransfer(
  flowNode: FlowNode,
  state: SimulationState,
  D: number,
  T_wall: number,
  conn?: ConvectionConnection,
  cache?: ConvectionNodeProps,
): { total: number; sensible: number; condensation: number; natural: number; forced: number; dewPoint: number } {
  const totalMassFlow = nodeThroughput(state, flowNode.id, cache?.throughput);
  const T = flowNode.fluid.temperature;
  const { k, mu, cpMass, M, Pr, rho_g, nSteam, nNcg } = vaporPropsFor(flowNode, cache);

  const flowArea = conn?.flowPassageArea ?? flowNode.flowArea;
  const velocity = totalMassFlow > 0 ? totalMassFlow / (rho_g * flowArea) : 0;
  const Re = (rho_g * velocity * D) / mu;

  // --- Sensible heat: forced and natural convection, blended -------------
  // Dittus-Boelter for the forced part. Below the transition it does not
  // apply, and the churn that IS there is what the natural-convection term
  // describes, so the forced contribution simply fades out with Re instead
  // of being switched off at 2300.
  const h_forced = forcedConvection(conn, totalMassFlow, Re, Pr, k, mu, D);

  // What the gas looks like right at the wall. On a condensing wall that
  // is NOT just cooler gas - steam has been removed from it, so it is
  // heavier by composition as well as by temperature, and on a steam/air
  // wall the composition term is the bigger of the two by a factor of
  // three. That is the buoyancy actually driving the boundary layer.
  const iface = wallAdjacentGas(flowNode, T, T_wall, nSteam, nNcg, M);
  const h_natural = naturalConvectionCoeff(
    iface.relativeDensityDifference, rho_g, mu, k, cpMass, D);

  // Churchill's cubic blend of the two limits: smooth everywhere, and it
  // reduces to whichever mechanism is actually doing the work. The old
  // code took max(50, forced), which both hid the natural-convection
  // physics behind a constant and put a hard corner at Re = 2300.
  const h_sensible = Math.cbrt(
    h_natural * h_natural * h_natural + h_forced * h_forced * h_forced);

  // --- Latent heat: condensation on a wall below the local dew point ----
  const h_cond = condensationCoeff(
    flowNode, T, T_wall, nSteam, nNcg, h_sensible, Pr, D,
    { rho: rho_g, mu, k }, iface, conn?.meltingWall ? ICE_HEAT_OF_FUSION : undefined);

  // The sensible and latent paths act on the same surface at once, so they
  // add. Both are referred to the SAME (T_bulk - T_wall) the caller
  // multiplies by, which is what makes that legitimate.
  return {
    total: h_sensible + h_cond,
    sensible: h_sensible,
    condensation: h_cond,
    natural: h_natural,
    forced: h_forced,
    // What the latent side is priced at, so a caller turning that heat into
    // a condensation RATE divides by the same h_fg this did.
    dewPoint: iface.dewPoint,
  };
}

/**
 * What a vapour space's COLD walls are taking out of it right now: sensible
 * heat (W) and condensing steam (mol/s), summed over every convection
 * surface below the gas temperature. This is what the two phoretic drifts
 * ride on (aerosol.ts): the first is driven by the temperature gradient the
 * sensible flux implies at the wall, the second by the Stefan flow the
 * condensation draws in.
 *
 * Walls WARMER than the gas are left out rather than subtracted. They push
 * particles away from themselves and evaporate rather than condense, and
 * neither can put aerosol anywhere: a hot wall on one side of a room does
 * not undo a cold wall on the other, it only fails to collect.
 *
 * The same correlations the convection pass uses, on the same cache, so the
 * aerosol cannot be deposited by a flux the energy books never saw. It is a
 * second evaluation of them per aerosol-bearing node, which is why the
 * caller only asks for the nodes that have a cloud in them.
 */
export function coldWallFluxes(
  state: SimulationState, node: FlowNode, space: FlowNode,
  conns: readonly ConvectionConnection[], cache: ConvectionNodeProps,
): { sensible: number; condensing: number } {
  const T = space.fluid.temperature;
  const coolant = coolantOf(space);
  let sensible = 0, condensing = 0;
  for (const conn of conns) {
    const wall = state.thermalNodes.get(conn.thermalNodeId);
    if (!wall) continue;
    const dT = T - wall.temperature;
    if (!(dT > 0)) continue;
    const { vaporArea } = effectiveSurfaceAreas(conn, node);
    if (!(vaporArea > 0)) continue;
    const D = conn.flowHydraulicDiameter ?? conn.characteristicDiameter ?? node.hydraulicDiameter;
    const h = vaporWallHeatTransfer(space, state, D, wall.temperature, conn, cache);
    sensible += h.sensible * vaporArea * dT;
    // Each wall's latent heat is turned into moles at ITS OWN dew point,
    // which is what the coefficient was priced at. Pricing the sum at the
    // bulk temperature instead would divide by an h_fg that goes to zero
    // near the critical point while the flux does not.
    if (h.condensation > 0) {
      const perMol = coolant.heatOfVaporization(h.dewPoint) * coolant.molarMass;
      condensing += h.condensation * vaporArea * dT / perMol;
    }
  }
  return { sensible, condensing };
}

/**
 * The state of the gas immediately against the wall, and how much heavier or
 * lighter it is than the bulk.
 *
 * On a dry wall this is just "the same gas, at the wall temperature", and the
 * relative density difference reduces to |dT|/T - the ordinary ideal-gas
 * thermal buoyancy. On a CONDENSING wall it is a different gas: steam has
 * been taken out of it, leaving the non-condensables behind at the interface
 * partial pressure, so it is heavier by composition as well as by
 * temperature. In a steam/air containment that composition term is about
 * three times the thermal one, and leaving it out under-predicts the
 * boundary layer by half.
 *
 * One expression covers both cases, which is the point: there is no
 * condensing-mode branch in the convection correlation, only a density.
 */
interface WallAdjacentGas {
  /** True when the wall is below the local dew point. */
  condensing: boolean;
  /** Dew point of the bulk's steam partial pressure (K). */
  dewPoint: number;
  /** Steam mole fraction in the bulk, and at the interface. */
  yBulk: number;
  yInterface: number;
  /** |rho_wall - rho_bulk| / mean, the buoyancy driving the layer. */
  relativeDensityDifference: number;
}

function wallAdjacentGas(
  flowNode: FlowNode,
  T_bulk: number,
  T_wall: number,
  nSteam: number,
  nNcg: number,
  M_bulk: number,      // bulk mean molecular weight (kg/mol)
): WallAdjacentGas {
  const coolant = coolantOf(flowNode);
  const thermalOnly = T_bulk > 0 ? Math.abs(T_wall - T_bulk) / T_bulk : 0;
  const dry: WallAdjacentGas = {
    condensing: false, dewPoint: 0, yBulk: 0, yInterface: 0,
    relativeDensityDifference: thermalOnly,
  };

  const P = flowNode.fluid.pressure;
  if (!(P > 0) || !(nSteam > 0) || !(T_wall > 0) || !(T_bulk > 0)) return dry;

  // A wall at or above the bulk temperature cannot be below the dew point:
  // the bulk is never colder than its own dew point (they are equal for a
  // saturated node, and the bulk is hotter for a superheated one). Exact, not
  // a tolerance - and it is what keeps the steam-table lookups below off the
  // hot-wall connections, which are most of them in a running plant. Worth
  // ~20% of a four-loop step.
  if (T_wall >= T_bulk) return dry;

  // Dew point above the triple point; FROST POINT below it. Both come out of
  // the same accessor now that the equilibrium line continues onto the
  // sublimation curve, so there is no cold-wall branch here - which matters,
  // because the previous behaviour was worse than missing: saturationPressure
  // clamped to the table's first row, so a wall at 217 K was reported as
  // sitting in equilibrium with 611 Pa of vapour instead of 1.8 Pa, and a
  // trace-moisture gas loop's walls therefore never deposited at all.
  //
  // Whether the wall condenses is asked in PRESSURE: does the bulk hold more
  // steam than the wall is in equilibrium with? The equilibrium line is
  // monotone, so that is the same question as T_wall < dew point, but it needs
  // no inversion and so has an answer for any trace of steam. Asking for the
  // dew point first did not: a core whose zirconium has eaten its steam down
  // to 1e-11 kg has a frost point below the 150 K the water model reaches, and
  // the lookup threw - on a 500 K wall that was never going to condense.
  // Past the pressure test the dew point is above T_wall, so it exists.
  //
  // The temperature comparison still follows, for a wall above the critical
  // point: there is no equilibrium pressure there, the accessor stays at the
  // critical one, and steam over 220 bar would otherwise "condense" on it.
  const yBulk = nSteam / (nSteam + nNcg);
  const P_steam = yBulk * P;
  const P_wall = coolant.saturationPressure(T_wall);
  if (P_steam <= P_wall) return dry;
  const dewPoint = coolant.saturationTemperature(P_steam);
  if (T_wall >= dewPoint) return dry;

  const yInterface = Math.min(P_wall / P, 1);
  // Mean molecular weight of each side. The non-condensables' own mean is
  // whatever is left once steam is accounted for, and it is the same gas on
  // both sides - only its share changes.
  const M_ncg = nNcg > 0
    ? (M_bulk - yBulk * coolant.molarMass) / Math.max(1 - yBulk, 1e-12)
    : coolant.molarMass;
  const M_interface = yInterface * coolant.molarMass + (1 - yInterface) * M_ncg;
  // Ideal gas at the same total pressure: rho ~ M/T.
  const rhoBulk = M_bulk / T_bulk;
  const rhoInterface = M_interface / T_wall;
  const mean = 0.5 * (rhoBulk + rhoInterface);
  return {
    condensing: true,
    dewPoint,
    yBulk,
    yInterface,
    relativeDensityDifference: mean > 0
      ? Math.abs(rhoInterface - rhoBulk) / mean
      : thermalOnly,
  };
}

/**
 * Natural convection off a vertical surface (W/m²-K), Churchill-Chu:
 *
 *   Nu = { 0.825 + 0.387 Ra^(1/6) / [1 + (0.492/Pr)^(9/16)]^(8/27) }²
 *
 * valid over the whole Rayleigh range - laminar through turbulent - with no
 * regime switch, which is why it is the right shape for a model that must
 * not step. Ra = g (drho/rho) L^3 rho^2 cp / (mu k).
 *
 * The buoyancy comes in as a relative DENSITY difference rather than as
 * beta*dT, because on a condensing wall the density difference is mostly
 * compositional (see wallAdjacentGas). For a dry gas the two are identical -
 * drho/rho = dT/T for an ideal gas at fixed composition - so nothing is
 * special-cased to get the ordinary case back.
 *
 * This replaces a hard-coded 50 W/m²-K. That constant was an order of
 * magnitude too big for a large surface in quiescent gas: it had the Xe-100
 * reactor vessel shedding 3.75 MW into the building air, four times what its
 * cavity cooling panels take, from a coefficient that should be about 7.7.
 * The number now comes out of the fluid's own properties and the buoyancy
 * actually driving it, so a helium space, an air cavity and a steam
 * containment each get their own answer instead of sharing one.
 *
 * Serves the liquid side too, which is the reason the driving term is a
 * relative density difference and not beta*dT with an assumed beta: a gas's
 * expansivity is 1/T, a liquid's is a property with a zero in it (water's, at
 * its 4 C density maximum) and a pole at the critical point. Each caller
 * passes what its own fluid actually does.
 *
 * Exported for direct testing of the correlation.
 */
export function naturalConvectionCoeff(
  relativeDensityDifference: number,  // drho/rho: beta*dT for a liquid, dT/T for a gas
  rho: number,       // gas density (kg/m³)
  mu: number,        // dynamic viscosity (Pa s)
  k: number,         // thermal conductivity (W/m-K)
  cp: number,        // specific heat (J/kg-K)
  L: number,         // characteristic length (m)
): number {
  const drho = Math.abs(relativeDensityDifference);
  if (!(drho > 0) || !(rho > 0) || !(L > 0) || !(mu > 0) || !(k > 0)) return 0;
  const Pr = (cp * mu) / k;
  const Ra = (9.81 * drho * L * L * L * rho * rho * cp) / (mu * k);
  const f = Math.pow(1 + Math.pow(0.492 / Pr, 9 / 16), 8 / 27);
  const Nu = Math.pow(0.825 + (0.387 * Math.pow(Ra, 1 / 6)) / f, 2);
  return (Nu * k) / L;
}

/**
 * Condensation on a wall colder than the local dew point (W/m²-K, referred
 * to the bulk-to-wall temperature difference).
 *
 * TWO resistances in series, which is the whole model - there is no regime
 * switch and no correlation selected by hand:
 *
 *  1. DIFFUSION of steam through the non-condensable gas to the interface.
 *     Non-condensables do not condense, so they pile up at the wall and the
 *     arriving steam has to diffuse through them. Stefan flow through a
 *     stagnant species:
 *         N" = c k_m ln[(1 - y_i)/(1 - y_b)]     [mol/m²s]
 *     with y the steam mole fraction at the interface (i) and in the bulk
 *     (b), c = P/RT, and the mass-transfer coefficient k_m from the
 *     Chilton-Colburn analogy against the sensible-heat correlation already
 *     computed: Sh = Nu (Sc/Pr)^(1/3), k_m = Sh D_AB / L. The diffusivity is
 *     Fuller's, through the actual mixture - so helium, air and CO2 each
 *     hinder condensation by their own transport properties rather than by
 *     a tabulated containment number.
 *
 *  2. CONDUCTION through the condensate film, Nusselt's vertical-plate
 *     result:
 *         h_film = 0.943 [rho_f (rho_f - rho_g) g h_fg k_f^3 /
 *                         (mu_f L (T_sat - T_wall))]^(1/4)
 *
 * Series is what makes the limits come out right without asserting them.
 * Strip the non-condensables and the diffusion resistance vanishes (the log
 * diverges) leaving pure Nusselt - thousands of W/m²-K, the textbook
 * pure-steam answer. Add a per cent of air and the diffusion term collapses
 * onto the tens-to-hundreds that containment experiments actually measure.
 * The old single constant of 50 sat in the middle of that range and could
 * not tell the two cases apart.
 *
 * A wall ABOVE the dew point returns zero: there is no film on it, and this
 * model does not track wall liquid, so there is nothing available to
 * evaporate. The value is continuous through that crossing (it goes to zero
 * there) - the same one-sided shape boilingCurve already has.
 *
 * Exported for direct testing.
 */
export function condensationCoeff(
  flowNode: FlowNode,
  T_bulk: number,
  T_wall: number,
  nSteam: number,     // mol of steam in the vapor space
  nNcg: number,       // mol of non-condensables sharing it
  h_sensible: number, // the sensible-side coefficient, for the analogy
  Pr: number,
  L: number,
  // The SAME blended mixture properties the sensible side used. Handing this
  // the non-condensables' own numbers instead quietly puts the analogy on a
  // different boundary layer than the one it is an analogy TO, which for a
  // helium space (k is ten times air's) is not a small error.
  gas: { rho: number; mu: number; k: number },
  // The interface state, already solved once for the buoyancy the sensible
  // side needed. Shared rather than recomputed so the two cannot disagree
  // about whether this wall is condensing.
  iface: WallAdjacentGas,
  // J/kg to melt the wall itself, if it is ice: the water it adds runs down in
  // the same film.
  wallFusionHeat?: number,
): number {
  const coolant = coolantOf(flowNode);
  const dT = T_bulk - T_wall;
  if (!(dT > 0) || !(nSteam > 0) || !(L > 0)) return 0;
  if (!iface.condensing) return 0;        // dry wall: nothing to condense onto

  const P_total = flowNode.fluid.pressure;
  if (!(P_total > 0)) return 0;

  const { yBulk, yInterface, dewPoint: T_dew } = iface;

  const h_fg = coolant.heatOfVaporization(T_dew);
  const rho_f = coolant.saturatedLiquidDensity(T_dew);
  const rho_g = coolant.saturatedVaporDensity(T_dew);
  const mu_f = coolant.liquidViscosity(T_dew);
  const k_f = coolant.liquidThermalConductivity(T_dew);

  // Film conduction (Nusselt). The film's own temperature drop is dew point
  // to wall, which is not the bulk-to-wall difference the caller works in -
  // a superheated bulk sits above its own dew point. Refer it to the
  // caller's difference so the two resistances can be added.
  // What the film carries for each kilogram in it: on ice every joule brings
  // down its condensate and its meltwater, seven of one to one of the other.
  const perKgOfFilm = wallFusionHeat === undefined ? h_fg : 1 / (1 / h_fg + 1 / wallFusionHeat);
  const dTfilm = Math.max(T_dew - T_wall, 1e-6);
  const h_film = 0.943 * Math.pow(
    (rho_f * Math.max(rho_f - rho_g, 1) * 9.81 * perKgOfFilm * k_f * k_f * k_f) /
    (mu_f * L * dTfilm), 0.25);
  const h_film_ref = h_film * (dTfilm / dT);

  // Diffusion through the non-condensables. With none present the log
  // diverges and the series reduces to the film alone, which is the correct
  // pure-steam limit rather than a special case.
  let h_diffusion = Infinity;
  if (nNcg > 0 && yInterface < 1) {
    const ncg = flowNode.fluid.ncg ?? emptyGasComposition();
    const D_AB = coolant.diffusivity(ncg, nSteam, T_bulk, P_total);
    const Sc = gas.mu / (gas.rho * D_AB);
    // Chilton-Colburn: the same boundary layer transports heat and mass, so
    // the mass-transfer coefficient rides on the heat-transfer one already
    // computed rather than needing its own correlation.
    const Nu = (h_sensible * L) / Math.max(gas.k, 1e-6);
    const Sh = Nu * Math.cbrt(Sc / Math.max(Pr, 1e-6));
    const k_m = (Sh * D_AB) / L;                  // m/s
    const c = P_total / (8.31446 * T_bulk);       // mol/m³
    // ln[(1 - y_i)/(1 - y_b)] > 0 exactly when the interface is drier than
    // the bulk, i.e. when steam is actually moving toward the wall.
    const logDriving = Math.log((1 - yInterface) / Math.max(1 - yBulk, 1e-12));
    if (!(logDriving > 0)) return 0;
    const molarFlux = c * k_m * logDriving;       // mol/m²s
    const q = molarFlux * coolant.molarMass * h_fg;           // W/m²
    h_diffusion = q / dT;
  }

  // Both terms now speak in the caller's units, so they add as resistances.
  return 1 / (1 / h_diffusion + 1 / Math.max(h_film_ref, 1e-9));
}

/** Pa - water has no saturation temperature above this, and nothing boils. */
export const CRITICAL_PRESSURE = 22.064e6;

/** Pa: with less vapour pressure than this a hot wall boils off nothing to speak of. */
const BOILS_AT_LEAST = 1000;

/**
 * Zuber pool-boiling critical heat flux (W/m²):
 *   q_CHF = 0.131 * h_fg * rho_g^0.5 * [sigma * g * (rho_f - rho_g)]^0.25
 * Surface tension from the standard IAPWS-shaped fit
 * sigma = 0.2358*(1 - T/647.096)^1.256*(1 - 0.625*(1 - T/647.096)).
 * ~1.1 MW/m² at 1 bar, peaking ~3.9 MW/m² near 70 bar, falling toward zero
 * at the critical point - all from the same saturated-property tables.
 */
export function zuberCriticalHeatFlux(T: number): number {
  const Tr = Math.max(0, 1 - T / 647.096);
  const sigma = 0.2358 * Math.pow(Tr, 1.256) * (1 - 0.625 * Tr);
  const rho_f = Water.saturatedLiquidDensity(T);
  const rho_g = Water.saturatedVaporDensity(T);
  const h_fg = Math.max(1e4, Water.heatOfVaporization(T));
  const g = 9.81;
  return 0.131 * h_fg * Math.sqrt(rho_g) * Math.pow(sigma * g * Math.max(0, rho_f - rho_g), 0.25);
}

/**
 * How much more flux it takes to blanket a wall when the water beyond it is
 * `subcooling` K below saturation, since the bubbles have that water to collapse
 * in (Ivey & Morris, AEEW-R-137, 1962):
 *   q_sub / q_sat = 1 + 0.1 (rho_f/rho_g)^0.75 cp dT_sub / h_fg
 */
function subcooledChfFactor(T_sat: number, subcooling: number): number {
  if (!(subcooling > 0)) return 1;
  return 1 + 0.1 * Math.pow(Water.saturatedLiquidDensity(T_sat) / Water.saturatedVaporDensity(T_sat), 0.75)
    * Water.liquidSpecificHeat(T_sat) * subcooling / Math.max(1e4, Water.heatOfVaporization(T_sat));
}

/**
 * Hot-wall boiling curve for a wetted surface at saturation temperature
 * T_sat and pressure P facing a wall at T_wall (> T_sat), with characteristic
 * diameter D. Returns:
 *  - wettedFraction f: the share of the surface still in liquid contact. All
 *    of it up to the critical heat flux, none past the superheat where
 *    liquid last touches it (minFilmBoilingSuperheat), falling smoothly between the two in
 *    log-superheat. Transition boiling is patchy wetting, so blending by
 *    surface fraction is the mechanism, not just an interpolation. The caller
 *    scales its single-phase convective h by f, since dry patches see no
 *    liquid convection either.
 *  - h_phaseChange: f * nucleate + (1-f) * (Bromley film boiling + radiation).
 *
 * The nucleate flux is Thom's, levelling off AT the critical flux, at the
 * superheat where Thom reaches it: the curve's peak is the critical flux it was
 * given. (It used to be qThom/(1 + qThom/qCHF), which is half the critical
 * flux at that point, with a tenth of the wall already dry: every surface
 * blanketed at 33-57% of Zuber's flux.)
 *
 * Near the critical point the two superheats both -> 0 and can cross; the
 * least width of the transition (a factor of 2 in superheat) only sets how
 * sharply the curve comes down there.
 *
 * Exported for direct testing of the curve shape.
 */
export function boilingCurve(
  T_sat: number, P: number, T_wall: number, D: number,
  /** K - how far the water beyond the wall's own layer is below saturation. */
  subcooling = 0,
): { wettedFraction: number; h_phaseChange: number } {
  const dT = T_wall - T_sat;
  const qCHF = zuberCriticalHeatFlux(T_sat) * subcooledChfFactor(T_sat, subcooling);
  if (!(dT > 0) || !(qCHF > 0)) return { wettedFraction: 1, h_phaseChange: 0 };

  // Superheat where nucleate boiling reaches the critical flux (Thom inverted)
  const dT_CHF = 22.65 * Math.sqrt(qCHF / 1e6) * Math.exp(-P / 8.7e6);
  // Thom is r^2 of the critical flux. The other term brings it in level at
  // r = 1: 3% over Thom at a quarter of the critical flux, at most 12% over.
  const r = dT / dT_CHF, r4 = r ** 4;
  const qNb = qCHF * (r < 1 ? r * r * (1 + 0.5 * r4 * (1 - r4)) : 1);

  const width = Math.max(Math.log(minFilmBoilingSuperheat(T_sat, P) / dT_CHF), Math.LN2);
  const s = Math.min(1, Math.max(0, Math.log(r) / width));
  const f = 1 - s * s * (3 - 2 * s);
  if (f === 1) return { wettedFraction: 1, h_phaseChange: qNb / dT };

  const h_film = filmBoilingCoeff(T_sat, T_wall, D);
  return { wettedFraction: f, h_phaseChange: f * (qNb / dT) + (1 - f) * h_film };
}

/**
 * Minimum-film-boiling superheat (K) - how far past saturation a wall is before
 * no liquid touches it, and what it must cool below to be wetted again.
 * Groeneveld & Stewart (1982), fitted to water rewetting hot tubes:
 *   T_min = 284.7 C + 44.11 P - 3.72 P^2           (P in MPa, to 9)
 * and above 9 MPa its superheat there, falling in proportion to what is left of
 * the way to the critical pressure. ~190 K at 1 bar, ~140 at 60, ~39 at 155.
 *
 * This was the superheat limit of the liquid (Lienhard's homogeneous
 * nucleation), which agrees at 1 bar but is a third of the data by 60: liquid
 * touching a hotter wall chills the skin of it, and lasts. A boiler's tubes
 * started hot stayed blanketed for good on that, at 0.03 MW/m2, where a film
 * takes some 0.5 MW/m2 to keep up.
 */
function minFilmBoilingSuperheat(T_sat: number, P: number): number {
  const TOP = 9;
  const over = (MPa: number, sat: number): number => 273.15 + 284.7 + 44.11 * MPa - 3.72 * MPa * MPa - sat;
  const MPa = P / 1e6;
  if (MPa <= TOP) return over(MPa, T_sat);
  const left = (CRITICAL_PRESSURE / 1e6 - MPa) / (CRITICAL_PRESSURE / 1e6 - TOP);
  return Math.max(0, over(TOP, Water.saturationTemperature(TOP * 1e6)) * left);
}

/**
 * Film-boiling heat transfer coefficient (W/m²-K) for a dry (vapor-
 * blanketed) patch: Bromley's correlation for film boiling on a cylinder of
 * diameter D, with the vapor's properties at the film's temperature and the
 * water's pressure (steam-film.ts), latent heat augmented for vapor superheating, plus Bromley's standard 0.75-weighted radiation
 * term (emissivity 0.8, oxidized cladding/steel). ~150-300 W/m²-K for water
 * near atmospheric pressure - the collapsed post-CHF coefficient that lets
 * fuel run away thermally.
 */
export function filmBoilingCoeff(T_sat: number, T_wall: number, D: number): number {
  const dT = T_wall - T_sat;
  const rho_f = Water.saturatedLiquidDensity(T_sat);
  const rho_g = Water.saturatedVaporDensity(T_sat);
  const film = steamFilm(T_sat, dT / 2);
  const g = 9.81;

  // Bromley, with the effective latent heat h'_fg = h_fg + 0.4 cp dT; the film
  // is half of dT over saturation, so cp dT is twice what it holds over that
  const h_fg_eff = Math.max(1e4, Water.heatOfVaporization(T_sat)) + 0.8 * film.rise;
  const h_conv = 0.62 * Math.pow(
    (film.carry * rho_g * Math.max(1e-6, rho_f - film.density * rho_g) * g * h_fg_eff) / (D * dT),
    0.25
  );

  // Radiation across the film (linearized coefficient)
  const eps = 0.8;
  const sigmaSB = 5.67e-8;
  const h_rad = (eps * sigmaSB * (Math.pow(T_wall, 4) - Math.pow(T_sat, 4))) / dT;

  return h_conv + 0.75 * h_rad;
}

// ============================================================================
// Heat Generation Rate Operator (for reactor cores)
// ============================================================================

// Share of total decay power carried by the volatile fission products (the
// noble gas, halogen, alkali metal and tellurium classes -
// fission-products.ts, VOLATILE_SPECIES). Roughly 30% at accident timescales;
// the balance is in classes that stay with the fuel.
const VOLATILE_DECAY_SHARE = 0.30;

export class HeatGenerationRateOperator implements RateOperator {
  name = 'HeatGeneration';

  computeRates(state: SimulationState): StateRates {
    const rates = createZeroRates();

    // Publish reactor power for the UI (thermal deposit = prompt fission
    // fraction + decay heat, same formula as the fuel-node deposit below)
    {
      const n = state.neutronics;
      const fission = n.coreId ? n.power : 0;
      let decayPower = 0;
      if (n.decayHeatPools) {
        for (const q of n.decayHeatPools) decayPower += q;
      }
      const thermalPower = n.decayHeatPools && n.decayHeatPools.length > 0
        ? (1 - DECAY_HEAT_TOTAL_FRACTION) * fission + decayPower
        : fission;
      lastReactorPower = {
        coreId: n.coreId ?? null,
        fissionPower: fission,
        decayHeatPower: decayPower,
        thermalPower,
        nominalPower: n.nominalPower,
      };
    }

    // Add heat generation to thermal nodes
    for (const [id, node] of state.thermalNodes) {
      // Fuel nodes linked to neutronics receive the reactor power. This must
      // NOT be gated on the static heatGeneration field: factory-built cores
      // create their fuel node with heatGeneration = 0 ("set by neutronics"),
      // and gating on it silently disconnected reactor power from the thermal
      // system entirely - no fuel heatup, and therefore no Doppler feedback
      // to quench reactivity excursions.
      // A nodalized core spreads its power over cells (core-grid.ts), each
      // with two shares: POWER for prompt fission, following the design's
      // power shape, and INVENTORY for decay heat, following the
      // fission-product inventory. They differ, and the difference matters
      // in exactly the accidents the cells exist for: the operating power
      // shape is top-peaked, while MEDUL fuelling leaves the inventory
      // nearly uniform per unit volume - so once fission stops, the heat
      // source redistributes.
      const cellShare = state.neutronics.cellShares?.[id];
      const isNeutronicsFuel = state.neutronics.cellShares
        ? cellShare !== undefined
        : state.neutronics.fuelNodeId
          ? id === state.neutronics.fuelNodeId
          : id.includes('fuel'); // legacy fallback when no explicit linkage exists
      if (state.neutronics.coreId && isNeutronicsFuel) {
        const powerShare = cellShare?.power ?? 1;
        const inventoryShare = cellShare?.inventory ?? 1;
        // Thermal deposit = prompt fission fraction + fission-product decay
        // heat. Equals P_fission at equilibrium; after shutdown the pools
        // keep ~5% of prior power flowing (decaying), so a scrammed core
        // still needs cooling - the thing the old model got wrong.
        const fission = state.neutronics.power;
        const pools = state.neutronics.decayHeatPools;
        let deposit = fission * powerShare;
        // Gammas that leave the fuel land in the ex-core shells, not here
        // (gamma-deposition.ts). Taken off the fuel BEFORE the corium split
        // below, because a gamma escapes the fuel wherever the fuel has got
        // to - relocating the melt does not stop it shining on the vessel.
        // Done on the thermal deposit including decay heat, which is the basis
        // the ex-core fraction is quoted against.
        let gammaOut = 0;
        for (const [, n] of state.thermalNodes) {
          if (n.gammaShare !== undefined && n.gammaShare > 0) gammaOut += n.gammaShare;
        }
        if (pools && pools.length > 0) {
          const decayPower = decayPoolHeat(state.neutronics);
          deposit = (1 - DECAY_HEAT_TOTAL_FRACTION) * fission * powerShare +
            decayPower * inventoryShare;

          // Decay heat follows the fission products. The volatile species
          // (noble gases, iodine/cesium class) carry roughly 30% of decay
          // power; whatever fraction of them has escaped the fuel takes its
          // share of the decay heat along - deposited wherever the Xe/CsI
          // actually is (including plate-out), or lost with the moles that
          // reached the environment.
          const fp = node.fissionProducts;
          const initialFp = fpTotal(fp?.initial, VOLATILE_SPECIES);
          if (fp && initialFp > 0) {
            // Inventory still IN the fuel is the whole family's, not this
            // node's: a spilled heap shell carries its share out of the core
            // with the kernels (PebbleSpillOperator advects it), so counting
            // only this node would read a pebble that merely MOVED as a
            // fission product that escaped, and send its decay heat to a gas
            // space it never reached.
            let heldFp = fpTotal(fp.inventory, VOLATILE_SPECIES);
            for (const loc of node.meltLocations ?? []) {
              const melt = state.thermalNodes.get(loc.nodeId);
              const there = fpTotal(melt?.fissionProducts?.inventory, VOLATILE_SPECIES);
              if (there > 0) heldFp += there * meltShareFrom(state, node, melt!);
            }
            const releasedFrac = Math.max(0, 1 - heldFp / initialFp);
            const escapedPower =
              decayPower * inventoryShare * VOLATILE_DECAY_SHARE * releasedFrac;
            if (escapedPower > 0) {
              // Weigh by where the escaped moles actually are, and keep
              // AIRBORNE apart from PLATED OUT: they are in the same node but
              // not in the same place, and their heat does not land in the
              // same place either.
              let totalEscapedMoles = 0;
              const nodeMoles: Array<[string, number, number]> = [];
              for (const [fnId, fn] of state.flowNodes) {
                const airborne = (fn.fluid.ncg?.Xe ?? 0) + fpClassMoles(fn.fluid.ncg);
                const plated = fpClassMoles(fn.deposited);
                if (airborne + plated > 0 && !fn.isBoundary) nodeMoles.push([fnId, airborne, plated]);
                if (airborne + plated > 0) totalEscapedMoles += airborne + plated;
              }
              // Environment share simply leaves the plant energy balance
              totalEscapedMoles += (state.environmentalRelease?.Xe ?? 0) +
                fpClassMoles(state.environmentalRelease);

              if (totalEscapedMoles > 0) {
                deposit -= escapedPower;
                const toFluid = (fnId: string, q: number): void => {
                  const existing = rates.flowNodes.get(fnId);
                  if (existing) existing.dEnergy += q;
                  else rates.flowNodes.set(fnId, { dMass: 0, dEnergy: q });
                };
                for (const [fnId, airborne, plated] of nodeMoles) {
                  const per = escapedPower / totalEscapedMoles;
                  toFluid(fnId, per * airborne);
                  if (!(plated > 0)) continue;
                  // PLATED-OUT FISSION PRODUCTS HEAT WHAT THEY ARE LYING ON.
                  // Booking their decay heat to the gas instead is what a
                  // node with no thermal home for its deposit used to do, and
                  // in a vessel that has blown down it is megawatts into a few
                  // moles of steam. The split is by wetted area: what is under
                  // water heats the water (the node's own fluid), what is in
                  // the vapour space heats the wall it is on.
                  const node_ = state.flowNodes.get(fnId)!;
                  let wet = 0, dry = 0;
                  const conns: Array<[ConvectionConnection, number]> = [];
                  for (const conn of state.convectionConnections) {
                    if (conn.flowNodeId !== fnId) continue;
                    const { liquidArea, vaporArea } = effectiveSurfaceAreas(conn, node_);
                    wet += liquidArea;
                    if (vaporArea > 0) { dry += vaporArea; conns.push([conn, vaporArea]); }
                  }
                  const q = per * plated;
                  // A node with no surface at all has nowhere else to put it.
                  if (!(wet + dry > 0)) { toFluid(fnId, q); continue; }
                  if (wet > 0) toFluid(fnId, q * wet / (wet + dry));
                  for (const [conn, area] of conns) {
                    const wall = state.thermalNodes.get(conn.thermalNodeId);
                    if (!wall) continue;
                    const wRates = rates.thermalNodes.get(conn.thermalNodeId) || { dTemperature: 0 };
                    wRates.dTemperature += q * (area / (wet + dry)) / nodeHeatCapacity(wall);
                    rates.thermalNodes.set(conn.thermalNodeId, wRates);
                  }
                }
              }
            }
          }
        }
        // The ex-core shells' share leaves the fuel here, and is booked onto
        // those shells below. `deposit` carries the thermal power at this
        // instant, so the shells track it through a trip and a decay-heat
        // tail rather than holding a fixed design-point value.
        if (gammaOut > 0) {
          const thermalNow = deposit;
          deposit *= 1 - gammaOut;
          for (const [gid, gnode] of state.thermalNodes) {
            const share = gnode.gammaShare;
            if (share === undefined || !(share > 0)) continue;
            const gRates = rates.thermalNodes.get(gid) || { dTemperature: 0 };
            gRates.dTemperature += thermalNow * share / nodeHeatCapacity(gnode);
            rates.thermalNodes.set(gid, gRates);
          }
        }
        // Relocated melt keeps its decay heat: split the fuel deposit by
        // FUEL-OXIDE mass over the in-core fuel node, its corium pool, and
        // the ex-vessel debris bed (seed masses ~1 kg make the split a
        // no-op until relocation happens). Unoxidized metal and concrete
        // slag stirred into a melt carry no fission products, so they get
        // no share - a slag-diluted MCCI pool has a lower specific decay
        // power, as it should.
        let oxideTotal = node.mass; // in-core fuel is pure fuel oxide
        const meltNodes: Array<{ melt: (typeof node); oxide: number }> = [];
        for (const loc of node.meltLocations ?? []) {
          const melt = state.thermalNodes.get(loc.nodeId);
          if (melt && melt.mass > 2) {
            const oxide = meltOxideFrom(state, node, melt);
            if (oxide > 0) {
              meltNodes.push({ melt, oxide });
              oxideTotal += oxide;
            }
          }
        }
        for (const { melt, oxide } of meltNodes) {
          const q = deposit * (oxide / oxideTotal);
          const mRates = rates.thermalNodes.get(melt.id) || { dTemperature: 0 };
          mRates.dTemperature += q / nodeHeatCapacity(melt);
          rates.thermalNodes.set(melt.id, mRates);
        }
        deposit *= node.mass / oxideTotal;
        const dT = deposit / nodeHeatCapacity(node);
        const fuelRates = rates.thermalNodes.get(id) || { dTemperature: 0 };
        fuelRates.dTemperature += dT;
        rates.thermalNodes.set(id, fuelRates);
      } else if (node.heatGeneration > 0) {
        // Other heat-generating nodes use their fixed rate
        const add = (to: ThermalNode, q: number): void => {
          const r = rates.thermalNodes.get(to.id) || { dTemperature: 0 };
          r.dTemperature += q / nodeHeatCapacity(to);
          rates.thermalNodes.set(to.id, r);
        };
        // Fuel that has slumped takes its decay heat with it
        const heap = node.relocatesTo && node.initialMass && node.meltLocations?.length
          ? state.thermalNodes.get(node.relocatesTo) : undefined;
        const here = heap ? node.mass / node.initialMass! : 1;
        add(node, node.heatGeneration * here);
        if (heap && here < 1) add(heap, node.heatGeneration * (1 - here));
      }
    }

    // Electric heaters immersed in flow nodes (pressurizer heaters etc.):
    // heaterPower is set by a heater-power controller actuator or the user.
    // Heaters on a dead bus heat nothing (electrical.ts; absent = powered).
    for (const [id, node] of state.flowNodes) {
      if (node.isBoundary) continue;
      const q = node.heaterPowered === false ? 0 : (node.heaterPower ?? 0) + traceDemand(node);
      if (q > 0) {
        const existing = rates.flowNodes.get(id);
        if (existing) {
          existing.dEnergy += q;
        } else {
          rates.flowNodes.set(id, { dMass: 0, dEnergy: q });
        }
      }
    }

    // SHAFT WORK FROM PUMPS AND CIRCULATORS.
    //
    // A pump raises its fluid's pressure, and the energy to do that has to
    // come from somewhere. The momentum solver takes the head as given and
    // the fluid's energy never paid for it, so the loop was short by the
    // shaft power - about 2.3 MW on the Xe-100's two helium circulators,
    // which is 1% of a 200 MW core and the largest single term still missing
    // from its heat balance.
    //
    // ALL of the shaft work ends up in the fluid, not just the inefficiency.
    // A pump is adiabatic: h_out - h_in = w_shaft, so the reversible part
    // (v*dP, which shows up as the pressure rise) and the dissipated part
    // (the rest) both leave as enthalpy. Hence dividing by efficiency rather
    // than multiplying by (1 - efficiency): a 85%-efficient machine puts
    // v*dP/0.85 into its fluid, of which v*dP is useful and the remainder is
    // heat. PumpState.efficiency has carried "for work calculation" since it
    // was written; this is the calculation.
    //
    // The head comes from computeConnectionHydraulics rather than being
    // recomputed here, so the dP the fluid is charged for is exactly the dP
    // the momentum equation used - including the cavitation derate, which
    // matters because a pump running on vapour does little work on it.
    //
    // It lands in the DISCHARGE node, which is where the fluid that received
    // the work goes. Reverse flow through a running pump is not credited: the
    // machine is not recovering work from it.
    for (const [, pump] of state.components.pumps) {
      // (Off its supply too: a coasting rotor gives the fluid its own energy.)
      if (!(pump.effectiveSpeed > 0)) continue;
      if (pump.pumpType === 'compressor') {
        // Its shaft power, shared between its discharge lines by their flow
        const duty = compressorDuty(state, pump);
        if (!duty) continue;
        const lines = pumpDischargePaths(pump).map(p => state.flowConnections.find(c => c.id === p)!);
        const out = lines.reduce((s, c) => s + Math.max(0, c.massFlowRate), 0);
        lines.forEach((c, i) => {
          const share = out > 0 ? Math.max(0, c.massFlowRate) / out : i === 0 ? 1 : 0;
          const target = state.flowNodes.get(c.toNodeId);
          if (!target || target.isBoundary || share === 0) return;
          const existing = rates.flowNodes.get(c.toNodeId);
          if (existing) existing.dEnergy += share * duty.shaftPower;
          else rates.flowNodes.set(c.toNodeId, { dMass: 0, dEnergy: share * duty.shaftPower });
        });
        continue;
      }
      for (const path of pumpDischargePaths(pump)) {
        const conn = state.flowConnections.find(c => c.id === path);
        if (!conn) continue;
        const W = conn.massFlowRate;
        if (!(W > 0)) continue;
        const fromNode = state.flowNodes.get(conn.fromNodeId);
        const toNode = state.flowNodes.get(conn.toNodeId);
        if (!fromNode || !toNode) continue;
        const h = computeConnectionHydraulics(state, conn, fromNode, toNode);
        const rho = h.drawComp.rho;
        const eta = pump.efficiency > 0 ? pump.efficiency : 1;
        if (!(rho > 0) || !(h.dP_pump > 0)) continue;
        const shaft = (W * h.dP_pump) / (rho * eta);
        if (!(shaft > 0) || !Number.isFinite(shaft)) continue;
        const target = state.flowNodes.get(conn.toNodeId);
        if (!target || target.isBoundary) continue;
        const existing = rates.flowNodes.get(conn.toNodeId);
        if (existing) existing.dEnergy += shaft;
        else rates.flowNodes.set(conn.toNodeId, { dMass: 0, dEnergy: shaft });
      }
    }

    return rates;
  }
}

// ============================================================================
// Neutronics Rate Operator
// ============================================================================

// The decay-heat group fit lives with the rest of the neutronics parameters
// (the neutron source model reads the pool inventory too); re-exported here
// because this is where the pools are integrated and where callers look.
export { DECAY_HEAT_GROUPS, DECAY_HEAT_TOTAL_FRACTION } from './neutronics';

/**
 * How far below beta the reactivity must sit for the prompt jump
 * approximation: the prompt neutron population is then a stable fast mode
 * that tracks the precursors, and only the precursor equation is integrated.
 */
export const PROMPT_JUMP_MARGIN = 0.001;

/** How many times the flow solve's error tolerance (0.1% as it stands) the
 *  power may be off by in a step for what that solve misplaced. */
const POWER_ALLOWANCE = 3;

export class NeutronicsRateOperator implements RateOperator, ConstraintOperator {
  name = 'Neutronics';

  /**
   * Step ceiling, derived from WHICH KINETICS BRANCH THE STATE IS IN.
   *
   * This used to be a flat 0.12 s whenever a core existed, which capped every
   * plant's step at 120 ms for the whole of normal operation - the prompt-jump
   * branch covers everything up to near-prompt-critical, not just a shut-down
   * core. The 0.12 s was protecting an ARTIFICIAL mode: computeRates relaxed N
   * toward its prompt equilibrium with tau floored at 50 ms (eigenvalue -20/s,
   * explicit-stable only to dt ~ 0.16 s), a tau invented so the step controller
   * could resolve a mode that physically lives at Lambda/(beta-rho), well under
   * a millisecond. Capping dt to resolve a mode that was slowed down to be
   * resolvable is a closed loop, so the mode is gone: N is now set
   * ALGEBRAICALLY by applyConstraints, which is what a prompt jump is.
   *
   * What remains to declare is the other branch. Near and above prompt
   * critical, analyticalPointKinetics returns a SECANT slope across a finite
   * window rather than a tangent, and a step longer than that window
   * extrapolates the secant past its validity - a bound that holds no matter
   * how small the error estimate is, so the error controller cannot find it.
   * Declare the window itself.
   */
  getMaxStableDt(state: SimulationState): number {
    const n = state.neutronics;
    if (!n.coreId) return Infinity;
    const rho = this.evaluateReactivity(n, state).total;
    const margin = n.delayedNeutronFraction - rho;
    // Prompt jump holds: N is algebraic, nothing stiff is integrated, and the
    // precursor equation that IS integrated runs on the 1/lambda ~ 10 s scale.
    if (margin > PROMPT_JUMP_MARGIN) return Infinity;
    return this.secantWindow(rho, n.delayedNeutronFraction, n.promptNeutronLifetime,
      n.precursorDecayConstant);
  }

  /**
   * CONSTRAINT HALF of this operator (registered in both lists, so the
   * reactivity model is shared with computeRates rather than duplicated).
   *
   * Where the prompt jump holds, the neutron population is not an independent
   * state: it is pinned to the precursors and the source by
   *   N = (lambda*C + S) * Lambda / (beta - rho)
   * on a sub-millisecond timescale. The precursor equation in computeRates was
   * ALREADY written by substituting that equality, so integrating N separately
   * toward it with a 50 ms lag left the pair inconsistent - C evolved as though
   * N were at equilibrium while N was not yet there. Enforcing it here makes
   * the two agree and removes the stiff mode at the same time.
   *
   * Error control still covers N, which is an exact function of C, rho and S.
   * C's rate is in the error norm relative to C itself (no floor); what rho is
   * wrong by for the coolant the flow solve misplaced is stepError's to say.
   */
  applyConstraints(state: SimulationState, dt?: number): SimulationState {
    return this.applyConstraintsMutating(cloneSimulationState(state), dt);
  }

  applyConstraintsMutating(state: SimulationState, _dt?: number): SimulationState {
    const n = state.neutronics;
    if (!n.coreId) return state;

    const rho = this.computeTotalReactivity(n, state);
    const margin = n.delayedNeutronFraction - rho;
    if (n.regions) {
      const { made, shape } = solveRegions(n, state, PROMPT_JUMP_MARGIN);
      shareOutPower(n, made ?? shape);
      if (made) n.power = made.reduce((a, b) => a + b, 0) * n.promptNeutronLifetime * n.nominalPower;
      return state;
    }
    // Above the margin the analytical branch owns N as an integrated state;
    // pinning it here would fight that solve.
    if (!(margin > PROMPT_JUMP_MARGIN)) return state;

    const N_eq = (n.precursorDecayConstant * n.precursorConcentration +
      normalizedNeutronSource(n)) * n.promptNeutronLifetime / margin;
    n.power = N_eq * n.nominalPower;
    return state;
  }

  /**
   * How far off the power is for the coolant the flow solve put in the wrong
   * place. That solve is first order in the step and its error is judged in
   * kilograms and joules, over the whole network; but power follows the core's
   * density at once, by 1/(beta - rho): 0.01% of the water in a PWR's core is
   * worth 0.4% of its power. As in the error norm, relative to the power or 5%
   * of nominal, whichever is more.
   *
   * It may be 0.3% where the flows' own error may be 0.1%. Held to 0.1% too, a
   * PWR takes a fifth more steps.
   *
   * Only where the prompt jump holds. Nearer prompt critical the power is
   * integrated, on steps the secant window bounds.
   */
  stepError(to: SimulationState, _dt: number, misplaced?: ReadonlyMap<string, Misplaced>): StepError {
    const none = { id: '', relative: 0 };
    const n = to.neutronics;
    const ids = n.coolantNodeIds?.length ? n.coolantNodeIds : n.coolantNodeId ? [n.coolantNodeId] : [];
    if (!n.coreId || !misplaced) return none;
    const rho = this.evaluateReactivity(n, to).total;
    const margin = n.delayedNeutronFraction - rho;
    if (!(margin > PROMPT_JUMP_MARGIN)) return none;

    // The slope of rho along the error, taken over a small part of it where it
    // is large: a step that far out may have misplaced more than there was.
    let worst = 0;
    for (const id of ids) {
      const err = misplaced.get(id), f = to.flowNodes.get(id)?.fluid;
      if (!err || !f) continue;
      const gas = f.ncg ? ncgTotalMass(f.ncg) : 0;
      worst = Math.max(worst, (Math.abs(err.water) + Math.abs(err.gas)) / (f.mass + gas),
        Math.abs(err.energy / f.internalEnergy));
    }
    if (worst === 0) return none;
    const part = Math.min(1, 1e-4 / worst);
    const flowNodes = new Map(to.flowNodes);
    for (const id of ids) {
      const err = misplaced.get(id), node = to.flowNodes.get(id);
      if (!err || !node) continue;
      const f = node.fluid, gas = f.ncg ? ncgTotalMass(f.ncg) : 0;
      const ncg = f.ncg && gas > 0 ? scaleComposition(f.ncg, 1 + part * err.gas / gas) : f.ncg;
      flowNodes.set(id, withInventory(node, f.mass + part * err.water, f.internalEnergy + part * err.energy, ncg));
    }
    const moved = (this.evaluateReactivity(n, { ...to, flowNodes }).total - rho) / part;
    const weight = n.power / Math.max(n.power, 0.05 * n.nominalPower);
    return { id: REACTOR_POWER, relative: Math.abs(moved) / margin * weight, allowance: POWER_ALLOWANCE };
  }

  /**
   * The window analyticalPointKinetics measures its secant over. Nominally
   * 100 ms (the precursor scale, long enough that the fast NEGATIVE prompt
   * eigenvalue has fully relaxed, which is the point of the analytic form),
   * shortened to 3/lambda1 once a positive eigenvalue would otherwise overflow
   * exp() - see the comment at the use site for why the exponent cap is 3.
   */
  private secantWindow(rho: number, beta: number, Lambda: number, lambda: number): number {
    const tr = (rho - beta) / Lambda - lambda;
    const det = -lambda * rho / Lambda;
    const D = tr * tr - 4 * det;
    const growthEigenvalue = D >= 0 ? (tr + Math.sqrt(Math.max(0, D))) / 2 : tr / 2;
    return growthEigenvalue > 30 ? 3 / growthEigenvalue : 0.1;
  }

  computeRates(state: SimulationState): StateRates {
    const rates = createZeroRates();
    const n = state.neutronics;

    // If no core is linked, no neutronics rates
    if (!n.coreId) {
      return rates;
    }

    if (n.controlRodSpeed) rates.neutronics.dControlRodPosition = n.controlRodSpeed;
    const rho = this.computeTotalReactivity(n, state);
    const beta = n.delayedNeutronFraction;
    const Lambda = n.promptNeutronLifetime;
    const lambda = n.precursorDecayConstant;
    // Neutron source in normalized units (fraction of nominal fission power
    // per second) - see neutronics.ts. This is what gives the subcritical
    // equations a positive steady state N_ss = S*Lambda/(-rho) instead of
    // decaying toward zero, so a shut-down core sits at a physical
    // source-driven level and a restart takes the real amount of time.
    const S = normalizedNeutronSource(n);

    // Normalized power
    const N = n.power / n.nominalPower;
    const C = n.precursorConcentration;

    // Use prompt jump approximation when deeply subcritical.
    // When ρ < β, the prompt neutron population is stable and responds
    // essentially instantaneously to changes in precursor concentration.
    // Instead of solving the stiff full equations, we assume:
    //   N_equilibrium = λ * Λ * C / (β - ρ)
    // and only integrate precursor decay.
    //
    // This eliminates the fast timescale (Λ ~ 10⁻⁵ s) and leaves only
    // the slow precursor decay timescale (1/λ ~ 10 s).

    const subcriticalMargin = beta - rho;
    const usePromptJump = subcriticalMargin > PROMPT_JUMP_MARGIN;

    let dN_dt: number;
    let dC_dt: number;

    if (n.regions) {
      const { made, shape, worth } = solveRegions(n, state, PROMPT_JUMP_MARGIN), points = corePoints(regionMesh(n)), held = n.regions.precursors;
      let rate: number[];
      if (made) {
        dN_dt = 0;      // (set by applyConstraints, as below)
        rate = points.map((p, i) => beta * made[p] - lambda * held[i]);
      } else {
        // As much as point kinetics makes of them, each counting for what its
        // neutrons are worth where it is; then over the window every point
        // loses its own and gains by the shape.
        const w = worth(), share = regionMesh(n).share;
        const heard = points.reduce((s, p, i) => s + w[p] * held[i], 0), source = points.reduce((s, p) => s + w[p] * S * share[p], 0);
        const one = this.analyticalPointKinetics(N, heard, rho, beta, Lambda, lambda, source);
        const dt = this.secantWindow(rho, beta, Lambda, lambda), lost = -Math.expm1(-lambda * dt);
        const gained = one.dC_dt * dt + heard * lost;
        dN_dt = one.dN_dt;
        rate = points.map((p, i) => (shape[p] * gained - held[i] * lost) / dt);
      }
      dC_dt = rate.reduce((a, b) => a + b, 0);
      rates.neutronics.dPrecursors = rate;
    } else if (usePromptJump) {
      // Prompt jump approximation: power tracks precursor concentration
      // N_eq = λ * Λ * C / (β - ρ)
      // dN/dt = d/dt[λ * Λ * C / (β - ρ)]
      //       ≈ λ * Λ / (β - ρ) * dC/dt  (ignoring dρ/dt for now)
      //
      // The precursor equation remains:
      // dC/dt = β / Λ * N - λ * C
      //
      // Substituting N_eq:
      // dC/dt = β / Λ * (λ * Λ * C / (β - ρ)) - λ * C
      //       = β * λ * C / (β - ρ) - λ * C
      //       = λ * C * (β / (β - ρ) - 1)
      //       = λ * C * (β - (β - ρ)) / (β - ρ)
      //       = λ * C * ρ / (β - ρ)
      //
      // For shutdown (ρ < 0): dC/dt < 0 (precursors decay)
      // For critical (ρ = 0): dC/dt = 0 (equilibrium)
      // For subcritical (0 < ρ < β): dC/dt > 0 (precursors build up)
      //
      // With the neutron source S the prompt equilibrium is
      //   N_eq = (λ*C + S) * Λ / (β - ρ)
      // and substituting it into the precursor equation gives
      //   dC/dt = (λ*C*ρ + β*S) / (β - ρ)
      // whose zero is C_ss = β*S/(λ*(-ρ)) - the source-driven precursor
      // level a shut-down core relaxes onto, with N_ss = S*Λ/(-ρ).

      dC_dt = (lambda * C * rho + beta * S) / subcriticalMargin;

      // N IS NOT INTEGRATED HERE - applyConstraintsMutating pins it to
      // N_eq = (λ*C + S)*Λ/(β-ρ) algebraically, which is what the prompt jump
      // physically is: a sub-millisecond relaxation (timescale Λ/(β-ρ)) that
      // is instantaneous on every timescale this solver resolves.
      //
      // The dC/dt above is the reason it has to be algebraic rather than
      // merely fast. That expression was derived by SUBSTITUTING N = N_eq into
      // the precursor equation, so the two are a matched pair: integrating N
      // separately toward N_eq with a lag left C advancing as though N had
      // already arrived while N had not, and the pair only agreed in steady
      // state. The previous code relaxed N with tau floored at 50 ms, which
      // both introduced that inconsistency and created a -20/s mode that
      // explicit RK45 is stable on only out to dt ~ 0.16 s - the sole reason
      // getMaxStableDt had to cap every plant's step at 120 ms. Pinning N
      // removes the inconsistency and the mode together.
      dN_dt = 0;
    } else {
      // Near critical or supercritical: use analytical solution
      // This eliminates the stiff prompt neutron timescale (Λ ~ 10⁻⁵ s)
      // by solving the 2x2 linear system exactly over an arbitrary timestep.
      //
      // System: d/dt [N]   [a  b] [N]     where a = (ρ-β)/Λ, b = λ
      //              [C] = [c  d] [C]           c = β/Λ,     d = -λ
      //
      // Solution: [N(t)]   exp(At) [N(0)]
      //           [C(t)] =        [C(0)]
      //
      // The eigenvalues of A are: λ₁,₂ = (tr ± sqrt(D)) / 2
      //   tr = a + d = (ρ-β)/Λ - λ
      //   det = ad - bc = -(ρ-β)λ/Λ - βλ/Λ = -ρλ/Λ
      //   D = tr² - 4*det
      //
      // For the effective rate, we compute N(dt) and C(dt), then:
      //   dN/dt_eff = (N(dt) - N(0)) / dt
      //   dC/dt_eff = (C(dt) - C(0)) / dt
      //
      // The dt cancels when dividing, so we can use any convenient dt.

      const result = this.analyticalPointKinetics(N, C, rho, beta, Lambda, lambda, S);
      dN_dt = result.dN_dt;
      dC_dt = result.dC_dt;
    }

    // Convert back to absolute power rate
    rates.neutronics.dPower = dN_dt * n.nominalPower;
    rates.neutronics.dPrecursorConcentration = dC_dt;

    // Fission-product decay heat pools: dQ_g/dt = lambda_g*(f_g*P - Q_g).
    // States without pools (pre-upgrade snapshots) simply don't get them -
    // the factory initializes pools at equilibrium for every real sim.
    const pools = n.decayHeatPools;
    if (pools) {
      if (pools.length !== DECAY_HEAT_GROUPS.length) {
        throw new Error(
          `[Neutronics] decayHeatPools has ${pools.length} groups, expected ${DECAY_HEAT_GROUPS.length}`
        );
      }
      rates.neutronics.dDecayHeatPools = decayPoolRates(n);
    }

    return rates;
  }

  /**
   * Analytical solution to point kinetics equations for near-critical reactivity.
   *
   * Solves the 2x2 affine system:
   *   dN/dt = a*N + b*C + S  where a = (ρ-β)/Λ, b = λ
   *   dC/dt = c*N + d*C            c = β/Λ,     d = -λ
   *
   * Uses matrix exponential via eigenvalue decomposition, with the source
   * carried by the particular solution x_src(t) = Σ_i b_i v_i (e^(λ_i t)-1)/λ_i
   * (the eigen-decomposition of ∫exp(As)ds·[S,0]ᵀ; that form stays finite as
   * an eigenvalue passes through zero, unlike the -A⁻¹[S,0]ᵀ fixed point,
   * which diverges at ρ = 0).
   * Returns effective rates (change per unit time).
   *
   * @param N - Normalized power (N = P / P_nominal)
   * @param C - Precursor concentration
   * @param rho - Reactivity
   * @param beta - Delayed neutron fraction
   * @param Lambda - Prompt neutron lifetime (s)
   * @param lambda - Precursor decay constant (1/s)
   * @param S - Neutron source in normalized units (1/s)
   */
  private analyticalPointKinetics(
    N: number,
    C: number,
    rho: number,
    beta: number,
    Lambda: number,
    lambda: number,
    S: number
  ): { dN_dt: number; dC_dt: number } {
    // Matrix coefficients
    const a = (rho - beta) / Lambda;
    const b = lambda;
    const c = beta / Lambda;
    const d = -lambda;

    // Eigenvalue computation
    // λ₁,₂ = (tr ± sqrt(D)) / 2
    // tr = a + d = (ρ-β)/Λ - λ
    // det = ad - bc = -λ(ρ-β)/Λ - λβ/Λ = -λρ/Λ
    // D = tr² - 4*det = tr² + 4λρ/Λ

    const tr = a + d;
    const det = a * d - b * c; // = -lambda * rho / Lambda
    const D = tr * tr - 4 * det;

    // Secant window for the effective rate. Nominally 100 ms (precursor
    // scale, long enough that the fast NEGATIVE prompt eigenvalue fully
    // relaxes - that is the point of the analytic solution). But a POSITIVE
    // eigenvalue grows: for a prompt-supercritical core λ₁ ≈ (ρ-β)/Λ can
    // reach 10³-10⁴ 1/s, and exp(λ₁·0.1) overflows double precision, turning
    // the power rate into Inf-Inf = NaN. Worse, any exponent cap much above
    // O(1) yields secant slopes of e^cap·N that make force-accepted minimum-dt
    // steps jump power by astronomical factors before Doppler feedback can
    // respond. Capping the POSITIVE exponent at 3 keeps the secant slope
    // within ~7x of the true tangent λ₁N, so the excursion integrates like
    // explicit dynamics: the step controller resolves it, fuel heats, and
    // Doppler quenches it physically. Negative eigenvalues are left alone
    // (exp underflows harmlessly to 0).
    //
    // getMaxStableDt declares this same window as its ceiling for this branch:
    // a step longer than the window extrapolates the secant past where it was
    // measured, which no error estimate can detect.
    const dt = this.secantWindow(rho, beta, Lambda, lambda);

    let N_new: number;
    let C_new: number;

    if (D > 1e-20) {
      // Two distinct real eigenvalues (typical case)
      const sqrtD = Math.sqrt(D);
      const lambda1 = (tr + sqrtD) / 2;
      const lambda2 = (tr - sqrtD) / 2;

      // Eigenvectors: For eigenvalue λᵢ, eigenvector is [b, λᵢ - a]ᵀ (or [λᵢ - d, c]ᵀ)
      // Using [b, λᵢ - a]ᵀ form:
      const v1_N = b;
      const v1_C = lambda1 - a;
      const v2_N = b;
      const v2_C = lambda2 - a;

      // Solve for coefficients: [N, C]ᵀ = c1 * v1 + c2 * v2
      // | v1_N  v2_N | |c1|   |N|
      // | v1_C  v2_C | |c2| = |C|
      //
      // det(V) = v1_N * v2_C - v2_N * v1_C = b*(λ2-a) - b*(λ1-a) = b*(λ2-λ1) = -b*sqrtD
      const detV = -b * sqrtD;

      if (Math.abs(detV) < 1e-30) {
        // Degenerate case - fall back to explicit rates
        return {
          dN_dt: a * N + b * C + S,
          dC_dt: c * N + d * C,
        };
      }

      const c1 = (v2_C * N - v2_N * C) / detV;
      const c2 = (-v1_C * N + v1_N * C) / detV;

      // Source vector [S, 0]ᵀ in the same eigenbasis
      const s1 = v2_C * S / detV;
      const s2 = -v1_C * S / detV;

      // Solution at time dt
      const exp1 = Math.exp(lambda1 * dt);
      const exp2 = Math.exp(lambda2 * dt);

      // (e^(λ dt) - 1)/λ, the time integral of e^(λ t) over the window;
      // expm1 keeps it accurate, and the λ→0 limit is the window itself.
      const g1 = Math.abs(lambda1 * dt) < 1e-12 ? dt : Math.expm1(lambda1 * dt) / lambda1;
      const g2 = Math.abs(lambda2 * dt) < 1e-12 ? dt : Math.expm1(lambda2 * dt) / lambda2;

      N_new = c1 * v1_N * exp1 + c2 * v2_N * exp2 + s1 * v1_N * g1 + s2 * v2_N * g2;
      C_new = c1 * v1_C * exp1 + c2 * v2_C * exp2 + s1 * v1_C * g1 + s2 * v2_C * g2;
    } else if (D < -1e-20) {
      // Complex eigenvalues (rare for typical reactor parameters)
      // λ = α ± iω where α = tr/2, ω = sqrt(-D)/2
      const alpha = tr / 2;
      const omega = Math.sqrt(-D) / 2;

      // Solution uses: exp(αt) * [cos(ωt) + i*sin(ωt)]
      // Real solution involves rotation matrix
      const expAlpha = Math.exp(alpha * dt);
      const cosOmega = Math.cos(omega * dt);
      const sinOmega = Math.sin(omega * dt);

      // For complex eigenvalues, use the matrix exponential directly:
      // exp(At) = exp(αt) * [cos(ωt)*I + sin(ωt)/ω * (A - αI)]
      // where A - αI = [[a-α, b], [c, d-α]] = [[(a-d)/2, b], [c, (d-a)/2]]

      const halfDiff = (a - d) / 2;

      // Matrix (A - αI) / ω  (the rotation generator, normalized)
      // Note: This is the matrix whose sin(ωt) coefficient gives the rotation
      const m11 = halfDiff / omega;
      const m12 = b / omega;
      const m21 = c / omega;
      const m22 = -halfDiff / omega;

      // exp(At) = exp(αt) * [cos(ωt)*I + sin(ωt)*M]
      // [N_new]   [cos + m11*sin   m12*sin   ] [N]
      // [C_new] = [m21*sin    cos + m22*sin  ] [C] * exp(αt)

      N_new = expAlpha * ((cosOmega + m11 * sinOmega) * N + m12 * sinOmega * C);
      C_new = expAlpha * (m21 * sinOmega * N + (cosOmega + m22 * sinOmega) * C);
      // Source over the window, to first order. Complex eigenvalues need
      // D = tr² + 4λρ/Λ < 0 and hence ρ < 0, which this branch is never
      // entered with (the caller uses it only for ρ > β - 0.001), so the
      // exact particular solution would be dead code.
      N_new += S * dt;
    } else {
      // Repeated eigenvalue (D ≈ 0) - near-critical degeneracy
      // λ = tr/2 (repeated)
      // exp(At) = exp(λt) * (I + t*(A - λI))

      const lambdaRep = tr / 2;
      const expLambda = Math.exp(lambdaRep * dt);

      // A - λI = [[a - λ, b], [c, d - λ]]
      const a_adj = a - lambdaRep;
      const d_adj = d - lambdaRep;

      // exp(At) = exp(λt) * [[1 + t*a_adj, t*b], [t*c, 1 + t*d_adj]]
      N_new = expLambda * ((1 + dt * a_adj) * N + dt * b * C);
      C_new = expLambda * (dt * c * N + (1 + dt * d_adj) * C);
      // Source over the window, to first order - as above, a repeated
      // eigenvalue needs 4λρ/Λ = -tr² <= 0 and so ρ <= 0, unreachable from
      // this method's only caller.
      N_new += S * dt;
    }

    // Return effective rates
    return {
      dN_dt: (N_new - N) / dt,
      dC_dt: (C_new - C) / dt,
    };
  }

  /**
   * Reactivity with NO side effects, for callers that must not write to the
   * state they are handed - getMaxStableDt is given the live step state purely
   * to be asked a question about it, and a ceiling that left diagnostics
   * behind would make the panel show a reactivity from a step that may yet be
   * rejected.
   */
  private evaluateReactivity(n: any, state: SimulationState): {
    total: number;
    breakdown: ReturnType<typeof computeReactivityComponents>['breakdown'];
    fuelTemp: number;
    coolantTemp: number;
    coolantDensity: number;
  } {
    const fuelTemp = this.getAverageFuelTemperature(state, n);
    const coolantTemp = this.getAverageCoolantTemperature(state, n);
    const coolantDensity = this.getAverageCoolantDensity(state, n);
    if (n.regions) {
      const total = solveRegions(n, state, PROMPT_JUMP_MARGIN).rho, excess = n.excessReactivity, controlRods = rodCurve(n.regions.worthCurve, n.controlRodPosition).rho;
      return { total, fuelTemp, coolantTemp, coolantDensity, breakdown: {
        excess, controlRods, doppler: 0, coolantTemp: 0, coolantDensity: 0, together: total - excess - controlRods } };
    }

    const { total, breakdown } = computeReactivityComponents(n, {
      fuelTemp,
      coolantTemp,
      coolantDensity,
      relocatedFuelFraction: getRelocatedFuelFraction(n, state),
      ...getSolidModeratorTemps(n, state),
    });

    return { total, breakdown, fuelTemp, coolantTemp, coolantDensity };
  }

  private computeTotalReactivity(n: any, state: SimulationState): number {
    const { total, breakdown, fuelTemp, coolantTemp, coolantDensity } =
      this.evaluateReactivity(n, state);

    // Store diagnostics on the evaluated state so displays and logs see the
    // live reactivity (rate operators otherwise never write state, and
    // n.reactivity would stay frozen at its initial value forever).
    n.reactivity = total;
    n.reactivityBreakdown = breakdown;
    n.diagnostics = { fuelTemp, coolantTemp, coolantDensity };

    return total;
  }

  private getAverageFuelTemperature(state: SimulationState, n: any): number {
    // A nodalized core: mass-weighted over its fuel cells, which is the
    // basis a stated coefficient is normally quoted against (core-average
    // fuel temperature). The peak cell is what release reads, not reactivity.
    if (n.fuelNodeIds?.length) {
      return massWeightedTemp(n.fuelNodeIds, state, 'fuelNodeIds');
    }
    if (n.fuelNodeId) {
      const fuelNode = state.thermalNodes.get(n.fuelNodeId);
      if (fuelNode) return fuelNode.temperature;
    }
    for (const [, node] of state.thermalNodes) {
      if (node.label.toLowerCase().includes('fuel')) {
        return node.temperature;
      }
    }
    return n.refFuelTemp;
  }

  private getAverageCoolantTemperature(state: SimulationState, n: any): number {
    if (n.coolantNodeIds?.length) {
      return coreCoolantAggregate(n.coolantNodeIds, state, n.coolantShares).temperature;
    }
    if (n.coolantNodeId) {
      const coolantNode = state.flowNodes.get(n.coolantNodeId);
      if (coolantNode) return coolantNode.fluid.temperature;
    }
    for (const [, node] of state.flowNodes) {
      if (node.label.toLowerCase().includes('coolant') || node.label.toLowerCase().includes('core')) {
        return node.fluid.temperature;
      }
    }
    return n.refCoolantTemp;
  }

  private getAverageCoolantDensity(state: SimulationState, n: any): number {
    // Total water over total volume: the core-average steam density the
    // ingress worth is a function of.
    if (n.coolantNodeIds?.length) {
      for (const id of n.coolantNodeIds) requireCoreCoolant(n, state.flowNodes.get(id)!);
      return coreCoolantAggregate(n.coolantNodeIds, state, n.coolantShares).density;
    }
    if (n.coolantNodeId) {
      const coolantNode = state.flowNodes.get(n.coolantNodeId);
      if (coolantNode) {
        requireCoreCoolant(n, coolantNode);
        return coolantNode.fluid.mass / coolantNode.volume;
      }
    }
    for (const [, node] of state.flowNodes) {
      if (node.label.toLowerCase().includes('coolant') || node.label.toLowerCase().includes('core')) {
        return node.fluid.mass / node.volume;
      }
    }
    return n.refCoolantDensity;
  }
}

// ============================================================================
// Flow Rate Operator - Mass and Energy Transport
// ============================================================================

/** This step's boundary-release book on `rates`, created on first use. */
function atmosphereReleaseRates(rates: StateRates): AtmosphereRelease {
  if (!rates.atmosphereRelease) {
    rates.atmosphereRelease = { totalMass: 0, totalEnergy: 0, steamMass: 0, liquidMass: 0 };
  }
  return rates.atmosphereRelease;
}

/** A draw on the whole of what is there. */
const ALL_OF_IT: DrawComposition = {
  phase: 'mixture', fLiquid: 0, fMixture: 1, fVapor: 0, wLiquid: 0, wMixture: 1, wVapor: 0, rho: NaN,
};

export class FlowRateOperator implements RateOperator {
  // Reusable scratch for drawAtEnd on the per-stage pricing loop -
  // consumed within each iteration, never retained (see the `out` param).
  private drawScratch: DrawComposition = {
    phase: 'mixture', fLiquid: 0, fMixture: 1, fVapor: 0,
    wLiquid: 0, wMixture: 1, wVapor: 0, rho: 0,
  };

  name = 'FluidFlow';
  knowsRegions = true;
  movesFluid = true;

  computeRates(state: SimulationState): StateRates {
    const rates = createZeroRates();

    // Initialize all flow nodes with zero rates
    for (const [id] of state.flowNodes) {
      rates.flowNodes.set(id, { dMass: 0, dEnergy: 0 });
    }

    // Debug tracking for pump-5
    const debugFlowsIn: Array<{ from: string; massFlow: number; energyFlow: number; h_specific: number; flowPhase: string }> = [];
    const debugFlowsOut: Array<{ to: string; massFlow: number; energyFlow: number; h_specific: number; flowPhase: string }> = [];

    // For each flow connection, compute mass and energy transfer rates
    for (const conn of state.flowConnections) {
      // Nearly-implicit advection owns this connection's transport for this
      // step (stamped by the once-per-step pass; see FlowConnection type).
      if (conn.implicitAdvection) continue;
      const fromNode = state.flowNodes.get(conn.fromNodeId);
      const toNode = state.flowNodes.get(conn.toNodeId);

      if (!fromNode || !toNode) continue;

      // Use current flow rate (computed by flow dynamics)
      const massFlow = conn.massFlowRate; // kg/s

      // Determine which node is upstream based on flow direction
      let upstreamNode: FlowNode;
      let upstreamId: string;
      let downstreamId: string;

      if (massFlow >= 0) {
        upstreamNode = fromNode;
        upstreamId = conn.fromNodeId;
        downstreamId = conn.toNodeId;
      } else {
        upstreamNode = toNode;
        upstreamId = conn.toNodeId;
        downstreamId = conn.fromNodeId;
      }

      const absMassFlow = Math.abs(massFlow);

      const { flowPhase, energyFlow, h_up } = this.transportDraw(
        rates, state, upstreamNode, upstreamId, downstreamId,
        conn, massFlow >= 0, absMassFlow);

      // Store flow phase on connection for debug display
      conn.currentFlowPhase = flowPhase;

      // Track flows for debug node
      if (downstreamId === DEBUG_NODE_ID) {
        debugFlowsIn.push({ from: upstreamId, massFlow: absMassFlow, energyFlow, h_specific: h_up, flowPhase });
      }
      if (upstreamId === DEBUG_NODE_ID) {
        debugFlowsOut.push({ to: downstreamId, massFlow: absMassFlow, energyFlow, h_specific: h_up, flowPhase });
      }
    }

    // Two-way flow through breaks: the counter-current legs on top of each
    // break's net flow (exchange-flow.ts), drawn and priced like any flow
    // through that opening
    for (const leg of exchangeLegs(state)) {
      const c = leg.conn;
      const fromNode = state.flowNodes.get(c.fromNodeId)!;
      const toNode = state.flowNodes.get(c.toNodeId)!;
      if (leg.fromIsDonor) {
        this.transportDraw(rates, state, fromNode, c.fromNodeId, c.toNodeId,
          c, true, leg.massFlow, leg.draw);
      } else {
        this.transportDraw(rates, state, toNode, c.toNodeId, c.fromNodeId,
          c, false, leg.massFlow, leg.draw);
      }
    }

    addLevelRates(state, rates);

    // Log debug snapshot for pump-5
    const debugNode = state.flowNodes.get(DEBUG_NODE_ID);
    const debugRates = rates.flowNodes.get(DEBUG_NODE_ID);
    if (debugNode && debugRates) {
      logDebugSnapshot({
        time: state.time,
        mass: debugNode.fluid.mass,
        internalEnergy: debugNode.fluid.internalEnergy,
        volume: debugNode.volume,
        temperature: debugNode.fluid.temperature,
        pressure: debugNode.fluid.pressure,
        phase: debugNode.fluid.phase,
        quality: debugNode.fluid.quality ?? 0,
        u_specific: (debugNode.fluid.internalEnergy / debugNode.fluid.mass) / 1000,
        v_specific: (debugNode.volume / debugNode.fluid.mass) * 1e6,
        flowsIn: debugFlowsIn,
        flowsOut: debugFlowsOut,
        dMass: debugRates.dMass,
        dEnergy: debugRates.dEnergy,
      });
    }

    return rates;
  }




  /**
   * Move `absMassFlow` of what `upstreamNode` delivers through its end of
   * `conn` (the from-end when `fromEnd`) into `downstreamId`: water, gas species and their
   * enthalpy, with gas crossing into a boundary node booked as environmental
   * release. The one transport of a draw - a connection's net flow and a
   * break's exchange legs (exchange-flow.ts) both go through it.
   */
  private transportDraw(
    rates: StateRates, state: SimulationState,
    upstreamNode: FlowNode, upstreamId: string, downstreamId: string,
    conn: FlowConnection, fromEnd: boolean, absMassFlow: number,
    /** What the stream is made of, for an exchange leg (which is sized by it). */
    draw?: DrawComposition,
  ): { flowPhase: 'liquid' | 'vapor' | 'mixture'; energyFlow: number; h_up: number } {
    const both = upstreamNode.layers?.both;
    if (both) {
      // A stream from each of two regions, as that region is
      const comp = draw ?? drawAtEnd(upstreamNode, conn, fromEnd, absMassFlow, undefined, false);
      let energyFlow = 0, h_up = 0;
      for (const [region, share] of [[both.lower, comp.wLiquid], [both.upper, comp.wVapor]] as const) {
        if (!(share > 0)) continue;
        const part = this.transportDraw(
          rates, state, region, upstreamId, downstreamId, conn, fromEnd, absMassFlow * share, ALL_OF_IT);
        energyFlow += part.energyFlow; h_up += share * part.h_up;
      }
      return { flowPhase: comp.phase, energyFlow, h_up };
    }
    if (!draw) upstreamNode = upstreamNode.outflowState ?? upstreamNode;
    const priced = this.priceDraw(upstreamNode, conn, fromEnd, absMassFlow, draw);
    const { flowPhase, waterShare, steamShare, waterEnthalpyFlux, h_up, gasMassInSpace, TGas } = priced;
    const upNcg = upstreamNode.fluid.ncg;

    // Water portion: mass flow * specific enthalpy of the flowing water
    const waterFlow = absMassFlow * waterShare;
    const energyFlow = absMassFlow * waterEnthalpyFlux;

    // A draw into a boundary node leaves the modeled system, so what it
    // carries has to be booked on the way out or the inventory displays
    // cannot close: the node's loss is real, and the boundary never
    // integrates rates to hold the other side of it.
    const downstreamIsBoundary = state.flowNodes.get(downstreamId)?.isBoundary ?? false;

    // Update rates: upstream loses mass/energy, downstream gains
    const upRates = rates.flowNodes.get(upstreamId)!;
    const downRates = rates.flowNodes.get(downstreamId)!;

    upRates.dMass -= waterFlow;
    upRates.dEnergy -= energyFlow;

    const donor = state.flowNodes.get(upstreamId)!, receiver = state.flowNodes.get(downstreamId)!;
    // Into a node of another liquid it goes on other books there (crossing.ts):
    // `waterIn` and `waterEnergyIn` are what of it comes as the node's own
    const meets = crossing(donor, receiver);
    if (meets === 'refused' && waterFlow > 0) requireSameCoolant(donor, receiver, `Flow through '${conn.id}'`);
    let waterIn = waterFlow, waterEnergyIn = energyFlow, steamIn = absMassFlow * steamShare;
    if (meets === 'water-in' && waterFlow > 0) {
      if (waterShare > steamShare) requireBoils(donor, receiver, `Flow through '${conn.id}'`);
      (downRates.dNcg ??= emptyGasComposition()).H2O += waterFlow / GAS_PROPERTIES.H2O.molecularWeight;
      waterIn = 0;
      waterEnergyIn = energyFlow - waterFlow * STEAM_OFFSET;
    } else if (meets === 'spill') {
      if (waterFlow > 0) bookSpill(rates, donor, receiver, waterFlow, energyFlow);
      waterIn = waterEnergyIn = steamIn = 0;
    }
    downRates.dMass += waterIn;
    downRates.dEnergy += waterEnergyIn;

    // Where there are two regions, the one it leaves and the one it comes into
    const fromUpper = !donor.layers ? 0 : donor.layers.both
      ? upstreamNode === donor.layers.both.upper ? 1 : 0 : donor.layers.at.upper.V > 0 ? 1 : 0;
    const intoUpper = receiver.layers ? arrivesAbove(receiver, conn, !fromEnd) : 0;
    const bookUpper = (what: Stuff, into = what): void => {
      if (fromUpper > 0) addStuff(upperRates(upRates), what, -fromUpper);
      if (intoUpper > 0) addStuff(upperRates(downRates), into, intoUpper);
    };
    if (fromUpper > 0 || intoUpper > 0) bookUpper({ m: waterFlow, U: energyFlow }, { m: waterIn, U: waterEnergyIn });

    // NCG portion: the rest of the mixture flow, distributed across
    // species by their share of the gas mass, transported with ENTHALPY
    // (Cp - internal energy plus flow work, like the water above).
    const gasFlow = absMassFlow - waterFlow;
    const filtered = filterShare(conn);
    // POOL SCRUBBING. Gas leaving this line under a water level has to cross
    // that water as bubbles, and a bubble arrives at the surface holding
    // very little of what went into it: what condenses out of it on the way
    // in collapses the wall onto its own contents, and what is left loses
    // more to settling and diffusion over the climb (aerosol.ts). It is the
    // largest removal mechanism a BWR has. The aerosol it takes is booked to
    // the RECEIVER, whose pool now holds it - unlike a filter, which stands
    // in the room the gas is leaving and keeps what it catches there.
    let scrubMass = 0, scrubCount = 0;
    if (gasFlow > 0 && upNcg && aerosolMass(upNcg) > 0 && hasParticles(upNcg)) {
      const vented = ventInto(conn, receiver, !fromEnd, upNcg,
        TGas, gasMassInSpace / totalMoles(upNcg), vaporPropsFor(upstreamNode).mu);
      if (vented) {
        const dg = countMedianDiameter(aerosolMass(upNcg), upNcg.AeroN * PARTICLES_PER_MOL);
        // The mass goes at the median of the distribution it depletes and
        // the count at its own, as everywhere else the removal is a
        // function of size.
        scrubMass = vented.share * poolScrubbedFraction(vented.vent, dg * MASS_MEDIAN_FACTOR);
        scrubCount = vented.share * poolScrubbedFraction(vented.vent, dg);
      }
    }
    let gasEnergyFlow = 0;
    if (gasFlow > 0 && gasMassInSpace > 0 && upNcg) {
      if (!upRates.dNcg) {
        upRates.dNcg = emptyGasComposition();
      }
      if (!downRates.dNcg) {
        downRates.dNcg = emptyGasComposition();
      }

      // moles per kg of gas mixture, per species
      let totalMolesTransferred = 0;
      for (const species of ALL_GAS_SPECIES) {
        const molesTransferred = (gasFlow * upNcg[species]) / gasMassInSpace;
        upRates.dNcg[species] -= molesTransferred;
        // Filters stand in the room it leaves, and hold what they catch there.
        // Mass and particle count are caught in the same proportion - one
        // cloud - but only the mass is what the room then holds.
        const caught = isAerosolSpecies(species) ? molesTransferred * filtered : 0;
        if (caught > 0 && isFissionProductClass(species)) {
          (upRates.dDeposited ??= emptyGasComposition())[species] += caught;
        }
        // What the filter let through, the pool takes its share of
        const scrubbed = isAerosolSpecies(species)
          ? (molesTransferred - caught) * (species === 'AeroN' ? scrubCount : scrubMass) : 0;
        if (scrubbed > 0 && isFissionProductClass(species)) {
          (downRates.dDeposited ??= emptyGasComposition())[species] += scrubbed;
        }
        totalMolesTransferred += molesTransferred;
        // Steam over salt or metal, coming where steam is the room's water
        if (species === 'H2O' && meets === 'spill') steamIn = molesTransferred * GAS_PROPERTIES.H2O.molecularWeight;
        else downRates.dNcg[species] += molesTransferred - caught - scrubbed;
      }

      // Bill the gas at the temperature its energy is booked at - the mixture
      // solve's own, or a bundle shell's profile value at the nozzle (TGas) -
      // and at the enthalpy it holds there: U(T) plus its flow work n*R*T, as
      // the pressure solve prices it (zoneDrawEnthalpy). Not n*Cp*T: that is
      // the same thing only where Cp is constant. Hydrogen's rises 10% by
      // 1500 K, and a core of it lost 43 kW that nothing had put in.
      gasEnergyFlow = (gasFlow / gasMassInSpace) * mixtureEnergy(upNcg, TGas)
        + totalMolesTransferred * R_GAS * TGas;
      const changed = meets === 'spill' ? steamIn : 0, gasEnergyIn = gasEnergyFlow + changed * STEAM_OFFSET;
      upRates.dEnergy -= gasEnergyFlow;
      downRates.dEnergy += gasEnergyIn;
      if (changed > 0) {
        downRates.dMass += changed;
        waterIn += changed;
        waterEnergyIn += changed * STEAM_OFFSET;
      }
      if (fromUpper > 0 || intoUpper > 0) {
        const gas = emptyGasComposition();
        for (const species of ALL_GAS_SPECIES) gas[species] = gasFlow * upNcg[species] / gasMassInSpace;
        bookUpper({ m: 0, U: gasEnergyFlow, gas }, changed > 0 ? { m: changed, U: gasEnergyIn, gas: { ...gas, H2O: 0 } } : undefined);
      }

      // Gas crossing into a boundary node (atmosphere) leaves the modeled
      // system: accumulate it as the environmental release source term
      // (the boundary node itself never integrates rates)
      if (downstreamIsBoundary) {
        if (!rates.environmentalRelease) {
          rates.environmentalRelease = emptyGasComposition();
        }
        for (const species of ALL_GAS_SPECIES) {
          if (species === 'H2O') continue;   // booked as water, below
          rates.environmentalRelease[species] +=
            (gasFlow * (upNcg[species] ?? 0)) / gasMassInSpace * (isAerosolSpecies(species) ? 1 - filtered : 1);
        }
      }
    }

    // The water and the energy that went with it, on the books the inventory
    // displays check against: totalMass is WATER only (the gas is counted in
    // moles by environmentalRelease, so adding its kg here would double-count
    // it against the H2O line), and totalEnergy is the WHOLE enthalpy flux -
    // water plus gas - because that is exactly what came off the donor's
    // internalEnergy, which is what the energy total sums.
    if (downstreamIsBoundary) {
      const rel = atmosphereReleaseRates(rates);
      // (Salt and metal do not leave: they lie on the ground, on a bed)
      const steamFlow = steamIn;
      rel.totalMass += waterIn;
      rel.steamMass += steamFlow;
      rel.liquidMass += waterIn - steamFlow;
      rel.totalEnergy += waterEnergyIn + gasEnergyFlow;
      if (state.releaseLog) {
        // Steam and gas leave together, at the temperature of the space they left
        const gasShare = gasFlow > 0 && gasMassInSpace > 0 && upNcg ? gasFlow / gasMassInSpace : 0;
        const T = gasShare > 0 ? TGas : upstreamNode.fluid.temperature;
        const moles = (gasShare > 0 ? gasShare * totalMoles(upNcg!) : 0)
          + (meets === 'spill' ? 0 : steamFlow / coolantOf(upstreamNode).molarMass);
        bookRelease(rates.releaseBooks ??= new Map(), conn.id, [
          gasShare * (upNcg?.Xe ?? 0), gasShare * fpClassMoles(upNcg) * (1 - filtered),
          gasShare > 0 ? gasFlow : 0, steamFlow, waterIn - steamFlow, moles * T,
        ]);
      }
    }
    return { flowPhase, energyFlow, h_up };
  }

  /**
   * What a draw from `upstreamNode` through an opening actually carries: the
   * flowing phase, the water share of the flow, the water enthalpy flux per
   * kg of total flow, and the water's specific enthalpy. The ONE pricing of
   * an advected draw - the transport below books it, and a turbine expands
   * from it (connectionDrawEnthalpy), so the work a machine takes and the
   * energy its steam carried can never disagree.
   */
  priceDraw(
    upstreamNode: FlowNode,
    conn: FlowConnection,
    fromEnd: boolean,
    absMassFlow: number,
    /** What the draw is made of, when it is already known (an exchange leg). */
    draw?: DrawComposition,
  ): { flowPhase: 'liquid' | 'vapor' | 'mixture'; waterShare: number; steamShare: number;
       waterEnthalpyFlux: number; h_up: number; gasMassInSpace: number; TGas: number } {
    if (!draw) upstreamNode = upstreamNode.outflowState ?? upstreamNode;
    // Determine what phase is actually flowing based on connection elevation
    // For two-phase nodes, we need to use phase-specific enthalpy
    // Pass mass flow rate so separation calculation can account for turbulence
    const comp = draw ?? drawAtEnd(upstreamNode, conn, fromEnd, absMassFlow, this.drawScratch, false);
    const flowPhase = comp.phase;

    // A flow larger than its zone can feed has already come back with the
    // other phase in it (pullThroughVoid in connection-hydraulics.ts) - the
    // same answer the momentum solve priced the line with.

    // The connection's mass flow is TOTAL mixture flow (the momentum
    // solvers use bulk density including NCG), so when the flowing phase
    // carries gas, the flow must be SPLIT between water and NCG by the
    // mass composition of what is actually flowing. Liquid draws leave the
    // NCG behind in the vapor space (water share 1). A helium-filled node
    // (~no water) transports ~pure gas; a steam node transports ~pure
    // water; both fall out of the same split with no special cases.
    const upNcg = upstreamNode.fluid.ncg;
    let gasMassInSpace = 0;
    let shareOf = (_zone: 'liquid' | 'vapor' | 'mixture'): number => 1;
    if (gasMoles(upNcg) > 0 && (comp.wVapor > 0 || comp.wMixture > 0)) {
      // GAS mass: the aerosol in the same composition is carried BY this gas
      // (in proportion to it, below), not part of it. See gas-properties.ts,
      // gasMass, for what counting it as gas sets off.
      gasMassInSpace = ncgGasMass(upNcg);
      // Steam sharing the flowing space with the gas (zoneWaterShare - the
      // pressure solver weights the same split, so the two agree on how
      // much gas a line carries).
      shareOf = (zone) => zoneWaterShare(upstreamNode, zone);
    }

    // Per zone: the zone's share of the total flow (mass weight), the
    // water fraction of what that zone carries, and the water's specific
    // enthalpy there. The water leaving through the opening is the sum
    // over zones of (weight x water share), and its energy the sum of
    // (weight x water share x enthalpy) - each zone's water priced at
    // that zone's enthalpy. (Until 2026-09-09 the enthalpies were blended
    // by the bare zone weights and multiplied by the summed water share,
    // which priced a gas zone's WHOLE mass at the steam enthalpy while
    // only its steam share left as water: an air-blanketed node drawing
    // across its interface lost ~45 kJ per kg more than it held and cooled
    // 5 K/s until it froze - the pump node of CAR BZ1bOwQ0oLXY0q8jG1hU.)
    let waterShare = 0;
    let steamShare = 0;         // the vapour part of waterShare
    let waterEnthalpyFlux = 0;  // per kg of total flow
    const zones: Array<['liquid' | 'mixture' | 'vapor', number]> = [
      ['liquid', comp.wLiquid], ['mixture', comp.wMixture], ['vapor', comp.wVapor],
    ];
    for (const [zone, weight] of zones) {
      if (!(weight > 0)) continue;
      const zoneWater = weight * shareOf(zone);
      waterShare += zoneWater;
      steamShare += zoneWater * zoneSteamFraction(upstreamNode, zone);
      waterEnthalpyFlux += zoneWater * zoneWaterEnthalpy(upstreamNode, zone, comp);
    }
    const h_up = waterShare > 0 ? waterEnthalpyFlux / waterShare : 0;
    return { flowPhase, waterShare, steamShare, waterEnthalpyFlux, h_up, gasMassInSpace,
      TGas: drawGasTemperature(upstreamNode, comp) };
  }

}

// ============================================================================
// Turbine/Condenser Rate Operator
// ============================================================================

import { updateTurbineCondenserState } from './turbine-condenser';
import { compressorDuty, rotorCoastingRate, shaftCompressors } from './compressor';
import {
  turbineStream, gasEnthalpy, gasTemperatureAtEnthalpy, expandStreamAt, type TurbineStream,
} from '../turbine-expansion';
import { TURBINE_ISENTROPIC_EFFICIENCY, bladeSpeed } from '../turbine-efficiency';

// Re-exported where it has always been imported from. It is no longer the
// efficiency of every stage of every machine: it is the DESIGN-POINT PEAK
// efficiency a turbine-generator that states no `efficiency` of its own
// falls back to, and the blade-speed-ratio and wetness factors in
// turbine-efficiency.ts take it from there.
export { TURBINE_ISENTROPIC_EFFICIENCY };

/**
 * Specific enthalpy (J/kg) of the water a forward flow through `conn` draws
 * out of `donor` (its from-node): FlowRateOperator's own pricing, zone by
 * zone at the opening, so a consumer can never price the steam differently
 * from the transport that moves it.
 */
const drawPricer = new FlowRateOperator();

/**
 * What `absMassFlow` kg/s drawn from `donor` through an opening at `elevation`
 * carries, by FlowRateOperator's own pricing: the water share of the flow and
 * that water's specific enthalpy (J/kg). For a consumer that has to keep a
 * book of its own on what arrives (a boiler tube's economizer ledger) - the
 * same numbers the transport credits the receiving node with.
 */
export function priceDrawAt(
  donor: FlowNode, conn: FlowConnection, fromEnd: boolean, absMassFlow: number,
  draw?: DrawComposition,
): { waterShare: number; h: number } {
  const p = drawPricer.priceDraw(donor, conn, fromEnd, absMassFlow, draw);
  return { waterShare: p.waterShare, h: p.h_up };
}

/** Specific enthalpy (J/kg) of the WATER a forward flow through `conn` draws out of `donor`. */
export function connectionDrawEnthalpy(donor: FlowNode, conn: FlowConnection): number {
  return drawPricer.priceDraw(donor, conn, true, Math.abs(conn.massFlowRate)).h_up;
}

/**
 * What a forward flow through `conn` brings a turbine out of `donor`: the
 * steam and the gas in each kilogram, by FlowRateOperator's own pricing.
 */
export function connectionDrawStream(donor: FlowNode, conn: FlowConnection): TurbineStream {
  const f = donor.fluid, gasMass = f.ncg ? ncgTotalMass(f.ncg) : 0;
  const perKg = (kgOfGas: number, T: number) => kgOfGas > 0 && gasMass > 0
    ? { moles: scaleComposition(f.ncg!, kgOfGas / gasMass), T } : undefined;
  if (conn.implicitAdvection) {
    // The nearly-implicit pass (single-phase, non-OTSG donors only) moves the
    // donor's bulk, (U + PV)/M of all it holds
    const total = f.mass + gasMass;
    const gas = perKg(gasMass / total, f.temperature);
    const hGas = gas ? gasEnthalpy(gas.moles, gas.T) * total : 0;
    return turbineStream(f.pressure, f.mass / total,
      (f.internalEnergy + f.pressure * donor.volume - hGas) / f.mass, gas);
  }
  const p = drawPricer.priceDraw(donor, conn, true, Math.abs(conn.massFlowRate));
  return turbineStream(f.pressure, p.waterShare, p.h_up, perKg(1 - p.waterShare, p.TGas));
}

/** Streams mixed at the highest of their pressures, by mass and enthalpy. */
function mixStreams(parts: Array<{ flow: number; stream: TurbineStream }>): TurbineStream {
  if (parts.length === 1) return parts[0].stream;
  const total = parts.reduce((s, p) => s + p.flow, 0);
  const P = Math.max(...parts.map(p => p.stream.P));
  let water = 0, hWater = 0, hGas = 0, guess = 0;
  const moles = emptyGasComposition();
  let anyGas = false;
  for (const { flow, stream } of parts) {
    const x = flow / total;
    water += x * stream.waterShare;
    if (stream.steam) hWater += x * stream.waterShare * stream.steam.h;
    if (!stream.gas) continue;
    anyGas = true;
    guess = Math.max(guess, stream.gas.T);
    hGas += x * gasEnthalpy(stream.gas.moles, stream.gas.T);
    for (const s of ALL_GAS_SPECIES) moles[s] += x * (stream.gas.moles[s] ?? 0);
  }
  return turbineStream(P, water, water > 0 ? hWater / water : 0,
    anyGas ? { moles, T: gasTemperatureAtEnthalpy(moles, hGas, guess) } : undefined);
}

/** One steam turbine's expansion: its shaft power and what each stage node gives up for it. */
export interface TurbineExpansion {
  /** The machine's exhaust node id (the turbine-generator component's id). */
  machineId: string;
  /** Shaft power (W): the sum of the stage work. */
  power: number;
  /** [stage node id, work taken out of that node's steam (W)], in chain order. */
  stageWork: Array<[string, number]>;
  /**
   * How each stage's work moves with the flow that feeds it: [stage node id,
   * the connection the steam arrives through, work per kg of its from->to
   * flow (J/kg)]. Empty while the machine is swallowing all it can, because
   * the work then no longer rises with the steam offered.
   */
  workSlopes: Array<[string, FlowConnection, number]>;
}

/**
 * The staged expansion of every steam turbine in the plant, from the state
 * as it stands. The rate operator takes each stage's work out of the steam;
 * the electrical solve reads the shaft power to spin the generator's rotor.
 * One function, so the two can never disagree about how much work there is.
 */
export function expandTurbines(state: SimulationState): TurbineExpansion[] {
  const out: TurbineExpansion[] = [];
  for (const [turbineNodeId, turbineNode] of state.flowNodes) {
    // A machine is the node the factory stamped as its exhaust; its stage
    // (extraction) nodes carry parentTurbineId and are handled as part of
    // it below. Never match on the label: a "Turbine Stop Valve" upstream
    // of the machine used to be expanded as a turbine of its own, from
    // header pressure down to the real turbine's exhaust, and it sat at
    // saturation for the whole run.
    if (!turbineNode.steamTurbine) continue;
    if (turbineNode.parentTurbineId) continue; // Skip extraction nodes

    // The stage chain: extraction nodes in falling pressure order, then
    // the exhaust node. Steam enters the first of them from outside (the
    // header), passes each nozzle row into the next, and the exhaust node
    // discharges to the condenser. A bleed leaves its stage node sideways
    // carrying that stage's outlet state, so it needs no accounting of its
    // own here - the stage's books already hold it at the right state.
    const stages: FlowNode[] = [];
    for (const [, node] of state.flowNodes) {
      if (node.parentTurbineId === turbineNodeId && node.extractionPressure) stages.push(node);
    }
    stages.sort((a, b) => (b.extractionPressure ?? 0) - (a.extractionPressure ?? 0));
    const chain = [...stages, turbineNode];
    for (const stage of chain) requireWater(stage, 'a steam turbine');
    const inMachine = (id: string) => id === turbineNodeId || stages.some(s => s.id === id);
    const firstId = chain[0].id;

    // Find flow INTO the machine, and the steam header it comes from.
    //
    // The expansion has to start from the state of the steam ENTERING the
    // machine - the header upstream of the throttle - not from the turbine
    // node's own state. The turbine node sits at exhaust conditions by
    // construction (it receives header enthalpy and has its work taken out
    // of it), so expanding "from" it threw away the entire pressure drop
    // the machine is there to use: in the Xe-100 preset the node sat at
    // 0.109 bar against a 165 bar boiler.
    let inletMassFlow = 0;
    const inletConns: FlowConnection[] = [];
    const inletStreams: Array<{ flow: number; stream: TurbineStream }> = [];
    let discharging = false;

    for (const conn of state.flowConnections) {
      // Flow into the machine's first node from outside it
      if (conn.toNodeId === firstId && conn.massFlowRate > 0 && !inMachine(conn.fromNodeId)) {
        inletMassFlow += conn.massFlowRate;
        inletConns.push(conn);
        const donor = state.flowNodes.get(conn.fromNodeId);
        if (donor) {
          // The enthalpy the flow machinery actually advects down this
          // connection (the same priceDraw): dry steam off a
          // two-phase drum's vapour space, a moving-boundary boiler's
          // superheat. The donor's BULK state is the wrong number - a
          // U-tube SG shell at x~0.02 priced its steam at ~h_f and the
          // turbine charged a third of its real work (2026-11-01).
          inletStreams.push({ flow: conn.massFlowRate, stream: connectionDrawStream(donor, conn) });
        }
      }
      // Flow out of the machine's exhaust to something outside it
      if (conn.fromNodeId === turbineNodeId && conn.massFlowRate > 0
        && state.flowNodes.has(conn.toNodeId) && !inMachine(conn.toNodeId)) discharging = true;
    }

    if (inletMassFlow < 1 || !discharging) continue;

    // Skip if inlet is liquid
    if (turbineNode.fluid.phase === 'liquid') continue;

    let inletState = mixStreams(inletStreams);
    const P_in = inletState.P;
    // The last row works down to the pressure at its own exhaust. What the
    // steam loses from there to the condenser it loses to friction and exit
    // velocity in the opening or duct, past the blading.
    const P_out = turbineNode.fluid.pressure;

    if (P_in <= P_out) continue;

    // The steam arriving at each chain node from the stage above it (the
    // header for the first): what that stage's blading worked on, and
    // therefore what the node is charged the stage work for.
    const arriving = chain.map((node, k) => {
      if (k === 0) return inletMassFlow;
      let flow = 0;
      for (const conn of state.flowConnections) {
        if (conn.toNodeId === node.id && conn.fromNodeId === chain[k - 1].id) flow += Math.max(0, conn.massFlowRate);
        else if (conn.fromNodeId === node.id && conn.toNodeId === chain[k - 1].id) flow += Math.max(0, -conn.massFlowRate);
      }
      return flow;
    });

    // A turbine is a fixed set of choked nozzles, and Stodola's cone law
    // says what they pass: proportional to inlet pressure, falling with the
    // square root of inlet temperature. Steam offered beyond that cannot
    // enter the blading, so it does no work - it passes through and lands
    // in the condenser carrying its own enthalpy.
    //
    // Without this bound the momentum solver's startup transients (which
    // briefly push thousands of kg/s through the inlet connection) came
    // back out of the expansion as 7-22 GW power readings. `swallowFrac` is
    // the share of every stream the machine can actually work on, and it is
    // applied to the power AND to each stream's energy debit, so the books
    // stay closed whichever way the flow solver behaves.
    let swallowFrac = 1;
    const offeredFlow = inletMassFlow;
    if (turbineNode.ratedSteamFlow && turbineNode.ratedSteamFlow > 0 && offeredFlow > 0) {
      const Pdesign = turbineNode.designInletPressure || P_in;
      const swallow = turbineNode.ratedSteamFlow * (P_in / Pdesign) *
        Math.sqrt(Water.saturationTemperature(Pdesign) / (inletState.gas?.T ?? inletState.steam!.T));
      swallowFrac = Math.min(1, swallow / offeredFlow);
    }

    // Staged expansion down the chain. A stage node expands to ITS OWN
    // pressure - the interstage pressure its downstream nozzle row sets,
    // which follows the flow - and the exhaust node to its own.
    // Each node is charged the work of the stage it terminates, on the
    // steam that arrived through it; the steam reaching the next node has
    // already had that work taken out, so the chain's books close stage by
    // stage. A stage whose pressure sits above its inlet (a startup, a
    // backed-up bleed) has nothing to expand through and passes the state
    // on untouched.
    //
    // Each stage's EFFICIENCY is the machine's design-point peak taken off by
    // how far its blade-speed ratio u/c sits from its own optimum and by the
    // water it is working in (turbine-efficiency.ts); the machine supplies the
    // peak, the blading (stamped per stage) and its rotor speed. The rotor only exists with the electrical
    // model on (it is the swing equation's state there); a plant without one
    // has no rotor dynamics at all, so its machines run at rated speed -
    // which is what the expansion assumed for every plant until now.
    const peak = turbineNode.isentropicEfficiency ?? TURBINE_ISENTROPIC_EFFICIENCY;
    const speed = state.electrical?.elements[turbineNodeId]?.speed ?? 1;

    let turbinePower = 0;
    const stageWork: Array<[string, number]> = [];
    const workSlopes: TurbineExpansion['workSlopes'] = [];
    for (let k = 0; k < chain.length; k++) {
      const node = chain[k];
      const P_stage = k === chain.length - 1 ? P_out : node.fluid.pressure;
      if (!(P_stage < inletState.P)) continue;
      // The blading the factory gave this stage (stampTurbineStageDesign):
      // a mean diameter and the rotor's rated speed, which between them are
      // the blade speed, plus the stage's own optimum u/c. A machine the
      // factory could find no design steam path for has none, and neither
      // does a stage whose design pressure sat outside the machine's design
      // range - both mean this stage has no curve to be placed on, and both
      // are worth saying out loud rather than papering over with a default.
      if (!(node.bladeDiameter! > 0) || !(node.ratedRpm! > 0) || !(node.optimumBladeSpeedRatio! > 0)) {
        throw new Error(
          `[Turbine] ${turbineNode.label} stage '${node.id}' is expanding ` +
          `${(inletState.P / 1e5).toFixed(2)} -> ${(P_stage / 1e5).toFixed(3)} bar but has no blading ` +
          `(mean diameter ${node.bladeDiameter} m at ${node.ratedRpm} rpm, optimum u/c ` +
          `${node.optimumBladeSpeedRatio}), so its blade-speed ratio is undefined. The machine ` +
          `declares no blade diameter of its own, so each stage's was to be sized for its design ` +
          `duty - and this stage has no design-point enthalpy drop ` +
          `(${node.designStageDrop}) to size it from. Either the machine has no design steam path ` +
          `(nothing on its inlet or its exhaust at build time) or this stage's design extraction ` +
          `pressure lies outside the machine's design pressure range. Give the machine a blade ` +
          `diameter, or put its extraction pressure back inside its range.`
        );
      }
      const result = expandStreamAt(inletState, P_stage, {
        peak,
        bladeSpeed: bladeSpeed(node.bladeDiameter!, node.ratedRpm!, speed),
        optimumRatio: node.optimumBladeSpeedRatio!,
      });
      const charged = arriving[k] * swallowFrac;
      turbinePower += charged * result.work;
      stageWork.push([node.id, charged * result.work]);
      if (swallowFrac === 1) {
        if (k === 0) {
          for (const conn of inletConns) workSlopes.push([node.id, conn, result.work]);
        } else {
          for (const conn of state.flowConnections) {
            if (conn.toNodeId === node.id && conn.fromNodeId === chain[k - 1].id) {
              if (conn.massFlowRate > 0) workSlopes.push([node.id, conn, result.work]);
            } else if (conn.fromNodeId === node.id && conn.toNodeId === chain[k - 1].id) {
              if (conn.massFlowRate < 0) workSlopes.push([node.id, conn, -result.work]);
            }
          }
        }
      }
      inletState = result.outlet;
    }

    out.push({ machineId: turbineNodeId, power: turbinePower, stageWork, workSlopes });
  }
  return out;
}

export class TurbineCondenserRateOperator implements RateOperator {
  name = 'TurbineCondenser';

  private loggedOnce = false;

  computeRates(state: SimulationState): StateRates {
    const rates = createZeroRates();

    // Initialize
    for (const [id] of state.flowNodes) {
      rates.flowNodes.set(id, { dMass: 0, dEnergy: 0 });
    }

    // Debug: Log all flow node IDs once
    if (!this.loggedOnce) {
      console.log('[TurbineCondenser] All flow node IDs:', Array.from(state.flowNodes.keys()));
      this.loggedOnce = true;
    }

    let totalTurbinePower = 0;
    let shaftCompressorPower = 0;
    let totalCondenserHeat = 0;

    // Steam turbines: the staged expansion (expandTurbines). Each stage node
    // is charged the work of the stage it terminates.
    for (const expansion of expandTurbines(state)) {
      for (const [nodeId, work] of expansion.stageWork) {
        const nodeRates = rates.flowNodes.get(nodeId);
        if (nodeRates) nodeRates.dEnergy -= work;
      }
      totalTurbinePower += expansion.power;
      // What its own compressors take never reaches the generator
      for (const c of shaftCompressors(state, expansion.machineId)) {
        shaftCompressorPower += compressorDuty(state, c)?.shaftPower ?? 0;
      }
    }

    // Find condensers dynamically. A condenser is defined by carrying the
    // condenser properties (heatSinkTemp - set by the factory for condenser
    // components), NOT by its name: name matching would claim any node whose
    // label happens to mention "condenser" (e.g. "Pipe: Turbine to Condenser")
    // and then crash on the missing properties.
    for (const [condenserNodeId, condenserNode] of state.flowNodes) {
      if (condenserNode.heatSinkTemp === undefined) continue;

      const heatRate = condenserDuty(condenserNode, state);
      totalCondenserHeat += heatRate;

      const condRates = rates.flowNodes.get(condenserNodeId);
      if (condRates) {
        condRates.dEnergy -= heatRate;
      }
    }

    // Update shared state for display (accessed via getTurbineCondenserState)
    updateTurbineCondenserState(totalTurbinePower - shaftCompressorPower, totalCondenserHeat);

    return rates;
  }
}

// ============================================================================
// Fluid State Constraint Operator
// ============================================================================

export class FluidStateConstraintOperator implements ConstraintOperator {
  name = 'FluidState';

  // (No freezing constants here any more. This class used to carry its own
  // ice model - LATENT_HEAT_FUSION / T_FREEZE / CP_WATER / MAX_ICE_FRACTION -
  // which pinned any node heading below 273.15 K at exactly that temperature,
  // relabelled it 'liquid', and then ADDED the missing energy back into
  // fluid.internalEnergy so the books would close. Ice is real (u, v) physics
  // now: the water properties' sub-triple branch returns an ice-vapour state
  // with its own temperature, sublimation pressure and solid fraction, and the
  // mixture solve carries it through untouched.)

  applyConstraints(state: SimulationState): SimulationState {
    return this.applyImpl(cloneSimulationState(state));
  }

  /** In-place variant: caller owns `state` (see ConstraintOperator docs).
   *  This runs 7x per step on every stage/candidate - skipping the clone
   *  here is a large share of the clone-reduction win. */
  applyConstraintsMutating(state: SimulationState): SimulationState {
    return this.applyImpl(state);
  }

  private applyImpl(newState: SimulationState): SimulationState {
    // Update fluid properties (T, P, phase) from (m, U, V)
    for (const [nodeId, flowNode] of newState.flowNodes) {
      // Skip boundary nodes (like atmosphere) - their state is fixed
      if (flowNode.isBoundary) {
        continue;
      }

      // Check for physically impossible density (mass accumulation bug)
      // Water is ~1000 kg/m³ at normal conditions, ~1100 at high pressure; half
      // as much again as a liquid's densest indicates a mass balance error
      const density = flowNode.fluid.mass / flowNode.volume, coolant = coolantOf(flowNode);
      if (density > 1.5 * coolant.densest) {
        // Find what's flowing in/out of this node
        const flowsIn: string[] = [];
        const flowsOut: string[] = [];
        for (const conn of newState.flowConnections) {
          if (conn.toNodeId === nodeId && conn.massFlowRate > 0) {
            flowsIn.push(`${conn.fromNodeId}: ${conn.massFlowRate.toFixed(1)} kg/s`);
          }
          if (conn.fromNodeId === nodeId && conn.massFlowRate > 0) {
            flowsOut.push(`${conn.toNodeId}: ${conn.massFlowRate.toFixed(1)} kg/s`);
          }
          if (conn.toNodeId === nodeId && conn.massFlowRate < 0) {
            flowsOut.push(`${conn.fromNodeId}: ${(-conn.massFlowRate).toFixed(1)} kg/s (reverse)`);
          }
          if (conn.fromNodeId === nodeId && conn.massFlowRate < 0) {
            flowsIn.push(`${conn.toNodeId}: ${(-conn.massFlowRate).toFixed(1)} kg/s (reverse)`);
          }
        }

        console.error(`[FluidState] MASS ACCUMULATION ERROR in ${nodeId}:`);
        console.error(`  Density: ${density.toFixed(1)} kg/m³ (${coolant.name} is at most about ${coolant.densest} kg/m³)`);
        console.error(`  Mass: ${flowNode.fluid.mass.toFixed(1)} kg, Volume: ${(flowNode.volume * 1000).toFixed(1)} L`);
        console.error(`  Flows IN: ${flowsIn.length > 0 ? flowsIn.join(', ') : 'none'}`);
        console.error(`  Flows OUT: ${flowsOut.length > 0 ? flowsOut.join(', ') : 'none'}`);
        console.error(`  This usually means a pump can't push against downstream pressure.`);

        throw new Error(`[FluidState] Node '${nodeId}' has physically impossible density ${density.toFixed(0)} kg/m³. Mass is accumulating faster than it can leave.`);
      }

      // Calculate water state normally
      // DEBUG: Track pressure jumps for specific nodes
      const debugNodes = ['pum-6'];
      if (debugNodes.includes(nodeId)) {
        Water.setDebugNodeId(nodeId);
      }

      // ----------------------------------------------------------------
      // Water + non-condensible gas equilibrium - ONE table-consistent solve
      // ----------------------------------------------------------------
      // Everything below used to be a hand-rolled mixture model: a Newton
      // iteration on a linear caloric fit for water (u_g = 2.375e6 +
      // 1900*(T-273)), a separate "very low density" ideal-gas branch chosen
      // by a v > 10 m^3/kg test, and the steam tables for everything else.
      // The fit disagrees with the tables by 19% at 600 K and 35% at 640 K,
      // so the branch boundary was a STEP in the state function - crossing it
      // (which is exactly what a gas node does as steam leaks into it) jumped
      // T by ~110 K and P by ~10 bar. See mixture-properties.ts.
      const ncgMoles = flowNode.fluid.ncg ? totalMoles(flowNode.fluid.ncg) : 0;

      if (flowNode.layers) {
        solveLayers(flowNode);
        continue;
      }

      // No water AND no gas: nothing to evaluate (keep the last state; the
      // sanity check's total-inventory floor governs whether this node is
      // even allowed to get here)
      if (flowNode.fluid.mass <= 0 && ncgMoles <= 0) {
        continue;
      }

      let mix: MixtureState;
      try {
        mix = solveMixtureState(
          flowNode.fluid.mass,
          flowNode.fluid.internalEnergy,
          flowNode.volume,
          flowNode.fluid.ncg,
          flowNode.fluid.temperature,
          coolantOf(flowNode)
        );
      } catch (e) {
        // Add node context to whatever the solve or the steam tables threw
        const mass = flowNode.fluid.mass;
        const U = flowNode.fluid.internalEnergy;
        const vol = flowNode.volume;
        console.error(`[FluidState] Error in ${nodeId}:`);
        console.error(`  STORED STATE: T=${(flowNode.fluid.temperature - 273.15).toFixed(1)}C, ` +
          `P=${(flowNode.fluid.pressure / 1e5).toFixed(2)}bar, phase=${flowNode.fluid.phase}, ` +
          `quality=${(flowNode.fluid.quality ?? 0).toFixed(3)}`);
        console.error(`  mass=${mass.toExponential(4)}kg, U=${(U / 1e6).toFixed(3)}MJ, ` +
          `V=${(vol * 1e3).toFixed(1)}L, ncgMoles=${ncgMoles.toFixed(3)}`);
        console.error(`  u_total=${(U / mass / 1e3).toFixed(2)}kJ/kg, ` +
          `v=${(vol / mass).toExponential(4)}m³/kg`);
        throw e;
      }

      if (debugNodes.includes(nodeId)) {
        Water.setDebugNodeId(null);
      }

      // The mixture solve's answer is the answer. There is no freezing
      // override here any more: below the triple point the water properties
      // return a real ice-vapour (or triple-line) state with its own
      // temperature and sublimation pressure, and the solid fraction rides
      // along in fluid.iceFraction. What used to be here pinned T at 273.15 K,
      // called the result 'liquid', and then added the missing energy back
      // into fluid.internalEnergy so the books would close - a fabrication
      // that showed up as nodes stuck at 273.16 K with no way down.
      {
        flowNode.fluid.temperature = mix.temperature;
        flowNode.fluid.phase = mix.phase;
        flowNode.fluid.quality = mix.quality;
        flowNode.fluid.iceFraction = mix.iceFraction;
        flowNode.fluid.gasVolume = mix.gasVolume;

        // Determine pressure based on phase. mix.steamPressure is the water's
        // partial pressure; mix.gasPressure is the NCG's (Dalton).
        if (mix.phase === 'two-phase' || mix.phase === 'vapor') {
          flowNode.fluid.pressure = mix.steamPressure;
        } else {
          // Liquid: use pressure model
          // NOTE: The 'hybrid' pressure model is OBSOLETE and should not be used.
          // It was never properly implemented here - the original code had rho_base = rho_current
          // which made dP always zero. Use pure-triangulation for accurate physics.
          if (simulationConfig.pressureModel === 'pure-triangulation') {
            flowNode.fluid.pressure = mix.steamPressure;
          } else {
            // OBSOLETE hybrid model - kept for backwards compatibility but does nothing useful
            const P_base = newState.liquidBasePressures?.get(nodeId) ?? mix.steamPressure;
            const rho_current = flowNode.fluid.mass / flowNode.volume;
            const v_specific = flowNode.volume / flowNode.fluid.mass;
            const rho_base = 1 / v_specific;  // Note: This equals rho_current, so dP = 0
            const K = coolant.bulkModulus(mix.temperature - 273.15);
            const dP = K * (rho_current - rho_base) / rho_base;
            flowNode.fluid.pressure = P_base + dP;
          }
        }

        // Add the NCG partial pressure (Dalton's law). The mixture solve
        // already computed it at the equilibrium temperature, so this cannot
        // drift from the temperature the phase split was taken at.
        flowNode.fluid.pressure += mix.gasPressure;
      }

      // Sanity checks - log warnings but do NOT clamp values
      // Clamping hides problems; we need to see what's causing invalid states
      // Floor is the water model's own lowest temperature, not 200 K: a gas
      // space that has blown down carries its moisture as frost well below
      // that (a helium loop from 70 to 2 bar lands near 217 K).
      if (!isFinite(flowNode.fluid.temperature) ||
          flowNode.fluid.temperature < coolant.coldest ||
          flowNode.fluid.temperature > 4500) {
        console.warn(`[FluidState] Invalid temperature in ${nodeId}: ${flowNode.fluid.temperature}K, mass=${flowNode.fluid.mass.toFixed(1)}kg, U=${(flowNode.fluid.internalEnergy/1e6).toFixed(2)}MJ`);
      }
      // Pressure floor: ice at the model's lowest temperature. The old 650 Pa
      // was the triple point, which is only a floor for water in equilibrium
      // with LIQUID - a frost aerosol at 217 K sits at 1.8 Pa, and a trace of
      // steam in a gas loop lower still.
      if (!isFinite(flowNode.fluid.pressure) || flowNode.fluid.pressure < coolant.modelMinPressure() || flowNode.fluid.pressure > 50e6) {
        console.warn(`[FluidState] Invalid pressure in ${nodeId}: ${flowNode.fluid.pressure}Pa, mass=${flowNode.fluid.mass.toFixed(1)}kg, vol=${flowNode.volume.toFixed(3)}m³, ρ=${(flowNode.fluid.mass/flowNode.volume).toFixed(1)}kg/m³`);
      }
    }

    return newState;
  }
}

// ============================================================================
// Flow Dynamics Constraint Operator
// ============================================================================
//
// NOTE: With inertial flow dynamics (FlowMomentumRateOperator), this operator
// should NOT set massFlowRate. Flow rate is now a state variable that gets
// integrated via the momentum equation. This operator only computes the
// steady-state target flow for debugging display purposes.

export class FlowDynamicsConstraintOperator implements ConstraintOperator {
  name = 'FlowDynamics';

  applyConstraints(state: SimulationState): SimulationState {
    return this.applyImpl(cloneSimulationState(state));
  }

  /** In-place variant: caller owns `state` (see ConstraintOperator docs). */
  applyConstraintsMutating(state: SimulationState): SimulationState {
    return this.applyImpl(state);
  }

  private applyImpl(newState: SimulationState): SimulationState {
    for (const conn of newState.flowConnections) {
      const fromNode = newState.flowNodes.get(conn.fromNodeId);
      const toNode = newState.flowNodes.get(conn.toNodeId);

      if (!fromNode || !toNode) continue;

      // Compute what the steady-state flow would be (for debugging/display)
      const targetFlow = this.computeSteadyStateFlow(conn, fromNode, toNode, newState);
      conn.targetFlowRate = targetFlow;
      conn.steadyStateFlow = targetFlow;

      // Flow phase for display: the same draw the transport prices the line
      // with (drawAtEnd). This used to be its own estimate - a node
      // height from sqrt(V / (pi/4)), a 10%-of-height interface band - and
      // labelled a vapour-space draw off a squat tank 'liquid' while the line
      // was carrying air.
      const forward = conn.massFlowRate >= 0;
      const upstreamNode = forward ? fromNode : toNode;
      conn.currentFlowPhase = drawAtEnd(
        upstreamNode, conn, forward, conn.massFlowRate, undefined, false).phase;

      // === PHYSICAL CONSTRAINTS ON FLOW ===

      // Note: Running pumps resist reverse flow via high friction in the rate equation,
      // not hard clamping here. This provides smoother dynamics.

      // Check valves prevent reverse flow
      const checkValve = findCheckValveForConnection(newState, conn.id);
      if (checkValve && conn.massFlowRate < 0) {
        conn.massFlowRate = 0;
      }
    }

    return newState;
  }

  private computeSteadyStateFlow(
    conn: any,
    fromNode: FlowNode,
    toNode: FlowNode,
    state: SimulationState
  ): number {
    // Pressure difference with hydrostatic adjustment at connection points
    const P_from = pressureAtEnd(fromNode, conn, true);
    const P_to = pressureAtEnd(toNode, conn, false);
    const dP_pressure = P_from - P_to;

    // Gravity head
    const rho_avg = (fromNode.fluid.mass / fromNode.volume + toNode.fluid.mass / toNode.volume) / 2;
    const dz = conn.elevation || 0;
    const dP_gravity = -rho_avg * 9.81 * dz;

    // Pump curve terms: dP_pump(Q) = dP_shutoff - a_pump * Q², so the pump's
    // falling curve enters the steady-state balance alongside friction.
    let a_pump = 0;      // Pa per (kg/s)²
    let l_pump = 0;      // Pa per (kg/s), a positive-displacement pump's
    let dP_shutoff = 0;  // Pa
    let otherLines = 0;  // kg/s the pump sends down its other discharge lines
    const h = computeConnectionHydraulics(state, conn, fromNode, toNode);
    for (const [, pump] of state.components.pumps) {
      if (pumpDrives(pump, conn.id)) {
        if (pump.pumpType === 'compressor') {
          dP_shutoff = h.pumpShutoff;
          a_pump = h.pumpQuad;
          otherLines = pumpDischargeFlow(pump, state.flowConnections) - conn.massFlowRate;
          continue;
        }
        const law = pumpLaw(pump, pump.branchFlowPaths
          ? pumpDischargeFlow(pump, state.flowConnections) : conn.massFlowRate, rho_avg);
        dP_shutoff = law.shutoff;
        l_pump = law.lin;
        a_pump = law.quad;
        if (pump.branchFlowPaths) {
          otherLines = pumpDischargeFlow(pump, state.flowConnections) - conn.massFlowRate;
        }
      }
    }

    // Valve position
    let valveOpenFraction = 1.0;
    for (const [, valve] of state.components.valves) {
      if (valve.connectedFlowPath === conn.id) {
        valveOpenFraction = valve.position;
      }
    }

    if (valveOpenFraction < 0.01) {
      return 0; // Valve closed
    }

    // Static driving pressure (pump contribution at zero flow)
    // With the pump's other lines held at their flow Qo the head falls as
    // a_pump*(Q + Qo)²: a constant, a linear and a quadratic part in Q.
    let dP_static = dP_pressure + dP_gravity + dP_shutoff - (l_pump + a_pump * otherLines) * otherLines;

    // Steady-state momentum: dP_static - a_pump*Q² = a_lin*Q + a_fric*Q²,
    // the resistance law from the SHARED hydraulics rather than a third copy
    // of the K-factor assembly (the `conn.resistanceCoeff || 10` that used to
    // sit here is gone - see connectionFormK). Wall friction makes the law
    // linear as well as quadratic, so the root is the full quadratic one:
    //   Q = (-a_lin + sqrt(a_lin² + 4*(a_fric + a_pump)*dP)) / (2*(a_fric + a_pump))
    // which reduces to sqrt(dP/(a_fric + a_pump)) at a_lin = 0.
    // A jet pump's throat: what the other stream does to this line, and what
    // this one's own flow adds to that, as the square it is
    const a_jet = conn.massFlowRate !== 0 ? Math.abs(h.dP_jet - h.jetHead) / (conn.massFlowRate * conn.massFlowRate) : 0;
    dP_static += h.jetHead;

    const quadRoot = (dP: number, aQuad: number, aLin: number): number => {
      if (!(aQuad > 0)) return aLin > 0 ? dP / aLin : 0;
      return (Math.sqrt(aLin * aLin + 4 * aQuad * dP) - aLin) / (2 * aQuad);
    };

    if (dP_static >= 0) {
      return quadRoot(dP_static, h.frictionQuadForward + a_pump + a_jet,
        h.frictionLinForward + l_pump + 2 * a_pump * otherLines);
    }
    // Reverse flow: pump curve doesn't assist (reverse sees shutoff head, already
    // counted in dP_static), only friction resists
    return -quadRoot(-dP_static, h.frictionQuadReverse + a_jet, h.frictionLinReverse + l_pump);
  }
}

// ============================================================================
// Pump Speed Rate Operator
// ============================================================================

/**
 * Computes the rate of change of pump effectiveSpeed based on ramp-up/coast-down
 * dynamics. This integrates properly with the RK45 solver.
 *
 * Speeding up: dEffectiveSpeed/dt = targetSpeed / rampUpTime, the drive's ramp.
 * Slowing down, to a lower setpoint or to rest: the drive lets go and the rotor
 * coasts, at the rate its inertia and the fluid's torque give (coastingRate).
 */
export class PumpSpeedRateOperator implements RateOperator {
  name = 'PumpSpeed';

  computeRates(state: SimulationState): StateRates {
    const rates = createZeroRates();

    for (const [id, pump] of state.components.pumps) {
      let dEffectiveSpeed = 0;

      // On a turbine's shaft: the electrical solve carries the rotor's speed
      // over (electrical.ts); without it every machine turns at rated speed
      if (pump.shaftTurbineId) continue;

      if (pump.steamDriven) {
        // Turbine-driven pump: speed follows the steam flow through the drive
        // turbine (quasi-static torque balance). No motor and no trip - if
        // steam flows, the pump turns. Steam admission is throttled by the
        // governorValve on the steam node, so "stopping" the pump means
        // closing the governor (running=false also parks it, as a trip valve).
        let steamFlow = 0;
        for (const conn of state.flowConnections) {
          if (conn.toNodeId === pump.steamDriven.steamNodeId) {
            steamFlow += Math.max(0, conn.massFlowRate);
          }
          if (conn.fromNodeId === pump.steamDriven.steamNodeId) {
            steamFlow += Math.max(0, -conn.massFlowRate);
          }
        }
        const targetSpeed = pump.running
          ? Math.min(1, steamFlow / pump.steamDriven.ratedSteamFlow)
          : 0;
        // Deadband on coast-down so speed doesn't chatter against the noisy
        // steam-flow signal; ramp rates as for motor pumps.
        if (pump.effectiveSpeed < targetSpeed) {
          dEffectiveSpeed = 1.0 / pump.rampUpTime;
        } else if (pump.effectiveSpeed > targetSpeed + 0.02) {
          dEffectiveSpeed = rotorCoastingRate(state, pump);
        }
        if (dEffectiveSpeed !== 0) {
          rates.pumps.set(id, { dEffectiveSpeed });
        }
        continue;
      }

      // A drowned motor cannot run: a flooded pump coasts down like a tripped
      // one, and stays down until the water is gone (surface-water.ts). A
      // motor whose bus is dead coasts the same way, and runs back up when
      // the power returns (electrical.ts; absent = powered).
      const coasting = () => rotorCoastingRate(state, pump);
      if (pumpDriven(pump)) {
        const targetSpeed = pump.speed;
        if (pump.effectiveSpeed < targetSpeed) {
          // Ramp up: constant rate to reach target in rampUpTime
          dEffectiveSpeed = targetSpeed / pump.rampUpTime;
        } else if (pump.effectiveSpeed > targetSpeed) {
          // Speed reduced: coast down to new target
          dEffectiveSpeed = coasting();
        }
        // else: at target, no change needed
      } else {
        dEffectiveSpeed = coasting();
      }

      if (dEffectiveSpeed !== 0) {
        rates.pumps.set(id, { dEffectiveSpeed });
      }
    }

    return rates;
  }
}

// ============================================================================
// Pump Speed Constraint Operator (DEPRECATED - kept for backwards compatibility)
// ============================================================================

/**
 * @deprecated Use PumpSpeedRateOperator instead. This constraint-based approach
 * doesn't work well with RK45 because constraint operators don't receive dt.
 */
export class PumpSpeedConstraintOperator implements ConstraintOperator {
  name = 'PumpSpeed';

  applyConstraints(state: SimulationState): SimulationState {
    // This operator is deprecated - pump speeds are now handled by PumpSpeedRateOperator
    // Just return the state unchanged
    return state;
  }

  reset(): void {
    // No-op
  }
}

// ============================================================================
// Flow Momentum Rate Operator
// ============================================================================

/**
 * FlowMomentumRateOperator - ACTIVE flow momentum calculation for RK45 integration
 *
 * This is the PRIMARY operator that computes flow rate changes (dṁ/dt).
 * The result is integrated by RK45 to update conn.massFlowRate each timestep.
 *
 * The per-connection physics (driving pressures, phase-dependent flow density,
 * resistances, choking limits) lives in connection-hydraulics.ts and is SHARED
 * with the semi-implicit PressureSolver - one model, two callers. Flow-physics
 * changes belong there, not here. When the pressure solver owns the momentum
 * update (implicitMomentum mode), the RK45 solver skips this operator entirely
 * (see providesFlowMomentum).
 *
 * Momentum equation:
 *
 *   ρ_flow * (L/A) * dv/dt = ΔP_driving + ΔP_friction
 *
 * Converting to mass flow rate ṁ = ρ_flow * A * v:
 *   dṁ/dt = A * (ΔP_driving + ΔP_friction) / L
 */
export class FlowMomentumRateOperator implements RateOperator {
  name = 'FlowMomentum';
  /** Marks this operator as the explicit flow-momentum source, so the RK45
   *  solver can skip it when the implicit pressure-flow solve owns momentum. */
  providesFlowMomentum = true;

  // Debug flag - set to connection ID prefix to trace momentum calculation
  private debugConnection: string | null = null; // e.g., 'tan-2' to debug tan-2 connections

  computeRates(state: SimulationState): StateRates {
    const rates = createZeroRates();

    for (const conn of state.flowConnections) {
      const fromNode = state.flowNodes.get(conn.fromNodeId);
      const toNode = state.flowNodes.get(conn.toNodeId);

      if (!fromNode || !toNode) continue;

      const currentFlow = conn.massFlowRate;
      const h = computeConnectionHydraulics(state, conn, fromNode, toNode);

      // Closed valve (or fully closed turbine governor): decay flow to zero
      // with a short time constant instead of integrating the momentum equation.
      if (h.valveClosed || h.governorClosed) {
        rates.flowConnections.set(conn.id, { dMassFlowRate: -currentFlow / CLOSED_FLOW_DECAY_TAU });
        continue;
      }

      // Check valve - prevents reverse flow and requires cracking pressure to open.
      // Closed if driving pressure is below cracking pressure (or negative).
      if (h.checkValve && h.dP_driving < h.crackingPressure) {
        rates.flowConnections.set(conn.id, { dMassFlowRate: -currentFlow / CLOSED_FLOW_DECAY_TAU });
        continue;
      }

      // === Momentum equation ===

      // Net accelerating pressure at the current flow
      const dP_net = h.dP_driving + h.dP_friction;

      // dv/dt = ΔP_net / (ρ_flow * L); dṁ/dt = ρ_flow * A * dv/dt.
      // rho_flow (the density of the phase actually in the pipe) must be used
      // consistently with the velocity - see connection-hydraulics.ts.
      const dv_dt = dP_net / (h.rho_flow * h.L);
      let dMassFlowRate = h.rho_flow * h.A * dv_dt;

      // === Choked flow limiting ===
      // No line passes more than its critical flow.
      let isChoked = false;
      const { m_dot_choked } = computeChokeLimit(conn, h);
      // Throat Mach as the fraction of critical flow - exactly 1 at the
      // sonic limit (see the note in pressure-solver.ts)
      const machNumber = m_dot_choked > 0 ? Math.abs(currentFlow) / m_dot_choked : 0;
      const sign = currentFlow >= 0 ? 1 : -1;
      const tau = Math.abs(currentFlow) >= m_dot_choked ? 0.05 : 0.01;
      const mostRate = (sign * m_dot_choked - currentFlow) / tau;
      if (dMassFlowRate * sign > mostRate * sign) {
        isChoked = true;
        dMassFlowRate = mostRate;
      }

      // Store choked flow status on connection for display
      conn.isChoked = isChoked;
      conn.machNumber = machNumber;

      // Debug logging for specific connections (console)
      if (this.debugConnection && (conn.fromNodeId.includes(this.debugConnection) || conn.toNodeId.includes(this.debugConnection))) {
        console.log(`[Momentum] ${conn.fromNodeId}→${conn.toNodeId}: ` +
          `ṁ=${currentFlow.toFixed(1)}kg/s, v=${h.v.toFixed(1)}m/s, ` +
          `ρ_flow=${h.rho_flow.toFixed(2)}kg/m³ (${h.flowPhase}), ` +
          `L=${h.L.toFixed(2)}m, A=${h.A.toFixed(3)}m², K_form=${h.K_form.toFixed(1)}, ` +
          `wall dP=${(h.wallFriction.dP / 1e5).toExponential(2)}bar ` +
          `(mu=${h.mu_flow.toExponential(2)}Pa·s), ` +
          `dP_pressure=${(h.dP_pressure/1e5).toFixed(3)}bar, dP_gravity=${(h.dP_gravity/1e5).toFixed(3)}bar, ` +
          `dP_pump=${(h.dP_pump/1e5).toFixed(3)}bar, dP_driving=${(h.dP_driving/1e5).toFixed(3)}bar, ` +
          `dP_friction=${(h.dP_friction/1e5).toFixed(3)}bar, dP_net=${(dP_net/1e5).toFixed(3)}bar, ` +
          `dv/dt=${dv_dt.toFixed(1)}m/s², dṁ/dt=${dMassFlowRate.toFixed(1)}kg/s²`);
      }

      // Store debug info on connection for UI display
      // NOTE: isChoked and machNumber are stored here because rate operators
      // work on cloned state - direct conn.isChoked won't persist to original
      conn.debug = {
        flowPhase: h.flowPhase,
        rho_flow: h.rho_flow,
        dP_driving: h.dP_driving,
        dP_friction: h.dP_friction,
        dP_net,
        dMassFlowRate,
        isChoked,
        machNumber,
      };

      rates.flowConnections.set(conn.id, { dMassFlowRate });
    }

    return rates;
  }
}

// ============================================================================
// Choked Flow Display Constraint Operator
// ============================================================================

/**
 * ChokedFlowDisplayOperator - Updates display flags for choked flow
 *
 * This constraint operator runs AFTER rate operators and sets conn.isChoked
 * and conn.machNumber on the actual state (not a clone) so the debug panel
 * can display them.
 *
 * This is needed because FlowMomentumRateOperator works on cloned state,
 * so any properties it sets are lost when the clone is discarded.
 */
export class ChokedFlowDisplayOperator implements ConstraintOperator {
  name = 'ChokedFlowDisplay';

  applyConstraints(state: SimulationState): SimulationState {
    for (const conn of state.flowConnections) {
      const fromNode = state.flowNodes.get(conn.fromNodeId);
      const toNode = state.flowNodes.get(conn.toNodeId);
      if (!fromNode || !toNode) continue;

      // The momentum step that applied (or declined) the sonic cap is the
      // authority on choking: it judged the bound against the very state it
      // capped from. The implicit solver runs on the real state and leaves its
      // verdict in conn.debug, so adopt it. Re-deriving here instead compares a
      // start-of-step cap against an end-of-step bound and disagrees by a few
      // tenths of a percent - enough to blink the flag on and off every step on
      // a connection that is sitting exactly on its ceiling.
      if (conn.debug) {
        conn.isChoked = conn.debug.isChoked ?? false;
        conn.machNumber = conn.debug.machNumber ?? 0;
        continue;
      }

      // No verdict recorded (explicit momentum path - it runs on RK stage
      // clones that are discarded), so re-derive from the accepted state.
      const choke = computeChokeLimit(conn, computeConnectionHydraulics(state, conn, fromNode, toNode));
      conn.machNumber = choke.m_dot_choked > 0
        ? Math.abs(conn.massFlowRate) / choke.m_dot_choked
        : 0;
      conn.isChoked = conn.machNumber >= 1;
    }

    return state;
  }

  reset(): void {}
}

/**
 * Split a rod or tube surface into the share standing in liquid and the
 * share standing in gas, from the flow node's own liquid level.
 *
 * Module level because the oxidation operator needs exactly the same split:
 * the part of a fuel rod under water reacts with water, the part above it
 * reacts with whatever gas is in the room. Two different answers to "how
 * much of this rod is wet" would be two different rods.
 */
export function effectiveSurfaceAreas(
  conn: ConvectionConnection,
  flowNode: FlowNode
): { liquidArea: number; vaporArea: number } {
  const coolant = coolantOf(flowNode);
  const phase = flowNode.fluid.phase;
  if (conn.tubeHeight === undefined || conn.tubeBottomElevation === undefined) {
    if (phase === 'liquid') return { liquidArea: conn.surfaceArea, vaporArea: 0 };
    if (phase === 'vapor') return { liquidArea: 0, vaporArea: conn.surfaceArea };
    if (flowNode.layers?.both) {
      const wet = flowNode.layers.both.lower.volume / flowNode.volume;
      return { liquidArea: conn.surfaceArea * wet, vaporArea: conn.surfaceArea * (1 - wet) };
    }
    // Two-phase without geometry: split by liquid volume fraction
    const quality = flowNode.fluid.quality ?? 0;
    const rho_f = coolant.saturatedLiquidDensity(flowNode.fluid.temperature);
    const rho_g = coolant.saturatedVaporDensity(flowNode.fluid.temperature);
    const liquidVolFrac =
      ((1 - quality) / rho_f) / ((1 - quality) / rho_f + quality / rho_g);
    return {
      liquidArea: conn.surfaceArea * liquidVolFrac,
      vaporArea: conn.surfaceArea * (1 - liquidVolFrac),
    };
  }

  if (phase === 'liquid') return { liquidArea: conn.surfaceArea, vaporArea: 0 };
  if (phase === 'vapor') return { liquidArea: 0, vaporArea: conn.surfaceArea };

  const tubeBottom = conn.tubeBottomElevation;

  const both = flowNode.layers?.both;
  if (both) {
    const wet = Math.max(0, Math.min(1, (levelOf(flowNode, both.lower.volume) - tubeBottom) / conn.tubeHeight));
    return { liquidArea: conn.surfaceArea * wet, vaporArea: conn.surfaceArea * (1 - wet) };
  }

  // Rods in sections stand in the FROTH: bubbles swell the water up over them.
  // At each height the water touches the share of the rods it fills of the
  // room there, and steam has the rest. Rods near boiling do not notice (the
  // share touched carries their heat a degree or two hotter). Rods too hot to
  // wet do: they give thin froth less than clear water, by the 1 - void that
  // is usual on the critical heat flux and on film boiling at low flow
  // (Griffith; RELAP5). So water blown high up a hot rack does not touch
  // more rod for being spread thinner. Bundles in one piece still go by the
  // still-water level.
  if (conn.risingGas) {
    const wet = 1 - meanVoid(nodeVoidProfile(flowNode), tubeBottom, tubeBottom + conn.tubeHeight);
    return { liquidArea: conn.surfaceArea * wet, vaporArea: conn.surfaceArea * (1 - wet) };
  }
  const quality = flowNode.fluid.quality ?? 0;
  const liquidMass = flowNode.fluid.mass * (1 - quality);
  const liquidVolume = liquidMass / coolant.saturatedLiquidDensity(flowNode.fluid.temperature);
  const liquidLevel = calculateLiquidLevelWithObstructions(flowNode, liquidVolume);

  let submergedFraction: number;
  if (liquidLevel <= tubeBottom) {
    submergedFraction = 0;
  } else if (liquidLevel >= tubeBottom + conn.tubeHeight) {
    submergedFraction = 1;
  } else {
    submergedFraction = (liquidLevel - tubeBottom) / conn.tubeHeight;
  }

  return {
    liquidArea: conn.surfaceArea * submergedFraction,
    vaporArea: conn.surfaceArea * (1 - submergedFraction),
  };
}

// ============================================================================
// Zirconium oxidation constants
// ============================================================================

const ZR_MOLAR_MASS = 0.09122;     // kg/mol
const ZR_DENSITY = 6500;           // kg/m3
export const H2O_MOLAR_MASS = 0.018015;   // kg/mol
const R_GAS_J = 8.314;             // J/mol-K

/**
 * Zirconium metal and zirconia as reaction participants. Zr is an element in
 * its reference state, and both are solids whose nodes carry their sensible
 * energy on a cp integral anchored at T_REF, so only zirconia's formation
 * enthalpy is non-zero.
 */
const ZR_METAL: ReactionParticipant =
  { moles: 1, formationEnthalpy: 0, storedEnergyAtRef: 0 };
/** Monoclinic ZrO2, CODATA. */
const ZIRCONIA: ReactionParticipant =
  { moles: 1, formationEnthalpy: -1100600, storedEnergyAtRef: 0 };

/**
 * Zr + 2 H2O -> ZrO2 + 2 H2, per mol Zr (J), DERIVED from formation
 * enthalpies rather than quoted.
 *
 * This comes out near 617 kJ/mol, where this model previously carried the
 * widely-quoted 586. 586 cannot be reconciled with the formation enthalpies
 * of monoclinic zirconia and gaseous water, so one of the two is describing
 * something else - a different zirconia phase, or the heat at reaction
 * temperature rather than at T_REF. Deriving it is the point of this
 * machinery: the number now agrees with Zr + O2 and with the water that the
 * graphite operator consumes, which three independent constants did not.
 */
export const STEAM_REACTION_ENTHALPY = reactionEnergyRelease(
  [ZR_METAL, waterVaporParticipant(2)],
  [ZIRCONIA, gasParticipant('H2', 2)]);

/**
 * Zr + O2 -> ZrO2, per mol Zr (J). Derived; comes out at 1100.6 kJ/mol
 * against the 1096 this model used to carry (262 kcal/mol - Benjamin et al.,
 * NUREG/CR-0649 Section 3.2), a 0.4% difference. Nearly twice the steam
 * reaction, which is the whole reason a DRY rack is worse than a steaming one.
 */
export const AIR_REACTION_ENTHALPY = reactionEnergyRelease(
  [ZR_METAL, gasParticipant('O2', 1)],
  [ZIRCONIA]);

/**
 * Oxide already on the metal when a run starts, as METAL thickness consumed
 * (m). A parabolic law is singular at zero thickness and cladding is never
 * bare: spent fuel carries 15-20 um of waterside corrosion oxide out of the
 * reactor, and Benjamin et al. used 1.5 um as the conservative value for
 * their spent-fuel heat-up calculations. 1 um of metal is about 1.6 um of
 * oxide, so this is that conservative choice.
 */
const INITIAL_OXIDE_THICKNESS = 1e-6;

/**
 * Zr + steam parabolic constant, d(X^2)/dt in m2/s with X the metal
 * thickness consumed.
 *
 * Baker-Just (1962), the conservative licensing correlation:
 *   (m/A)^2 = 3.33e7 * t * exp(-45500/(R T)),  m/A in mg Zr/cm2, R cal/mol-K.
 * Converting mg Zr/cm2 to metres of metal (1.53846e-6 m per mg/cm2 at 6500
 * kg/m3) squares to 2.36686e-12, so A = 2.36686e-12 * 3.33e7 = 7.8817e-5.
 *
 * NOTE: the previous code carried 3.33e-3 m2/s here, having converted
 * "33.3 cm2/s" to m2/s by 1e-4. That is not what the correlation's constant
 * means - its units are (mg/cm2)^2/s - and it made this reaction 42x too
 * fast in k, i.e. 6.5x too fast in rate. Fixed together with the air
 * reaction below, because two rate laws that are meant to run in parallel
 * have to be on the same footing to be compared at all.
 */
function steamParabolicConstant(T: number): number {
  return 7.8817e-5 * Math.exp(-190372 / (R_GAS_J * T));
}

/**
 * Zr + air parabolic constant, same units.
 *
 * Benjamin et al., NUREG/CR-0649 (Sandia, 1979), Fig. 6: three fitted
 * branches of 2W dW/dt = K0 exp(-Ea/RT) with W in mg O2/cm2 and Ea in
 * cal/mol. One mg of O2 per cm2 corresponds to 4.3857e-6 m of metal
 * (M_Zr/M_O2 = 2.8507, over 6500 kg/m3), so d(X^2)/dt = 1.9235e-11 K0
 * exp(-Ea/RT), and Ea x 4.184 puts the exponent in J/mol.
 *
 * The two breakpoints are the source's, not ours, and it says what they
 * are: the alpha/beta change in the Zr-O solid solution at 920 C, and the
 * monoclinic-to-tetragonal change in ZrO2 at 1155 C. The first pair join
 * continuously (they agree to 0.1% at 1193 K, which is how the fit was
 * made); the third branch steps UP by about 5x at 1428 K. That step is the
 * correlation's own and is reproduced rather than smoothed away - but it is
 * nearly invisible in a fire, where above ~1100 C it is the oxygen supply
 * and not the kinetics that governs.
 */
function airParabolicConstant(T: number): number {
  if (T <= 1193.15) return 2.2120e-8 * Math.exp(-114391 / (R_GAS_J * T));   // <= 920 C
  if (T <= 1428.15) return 1.1079e-3 * Math.exp(-221710 / (R_GAS_J * T));   // <= 1155 C
  return 1.1926e-6 * Math.exp(-121658 / (R_GAS_J * T));                     // above
}

/**
 * Chemical power (W) released by each cladding node's oxidation, from the
 * last rate evaluation. For displays only - the flames the grid view draws
 * over a burning rack scale with it - never for physics.
 */
const lastOxidationPower = new Map<string, number>();

export function getCladdingOxidationPower(): ReadonlyMap<string, number> {
  return lastOxidationPower;
}

// ============================================================================
// Cladding Oxidation Rate Operator
// ============================================================================

/**
 * Cladding Oxidation Rate Operator
 *
 * Zirconium burns in anything that carries oxygen. Two reactions run in
 * PARALLEL on the same metal, each on its own oxidant's partial pressure -
 * there is no regime switch anywhere in here, because a rack half in steam
 * and half in air is doing both at once:
 *
 *   Zr + 2 H2O -> ZrO2 + 2 H2    586 kJ/mol Zr   (and hydrogen)
 *   Zr +   O2  -> ZrO2          1096 kJ/mol Zr   (and nothing to burn later)
 *
 * The air reaction releases nearly twice the heat per mole of metal and,
 * above ~900 C, runs faster as well. That combination is what makes a
 * DRAINED spent fuel pool - racks standing in open air with no water left to
 * boil - a worse place than a flooded one, and it is why this operator has
 * to see the node's gas composition rather than assume steam.
 *
 * ## Rate law
 *
 * Both reactions grow a protective oxide, so both are parabolic in the
 * thickness of metal already consumed, X:
 *
 *     d(X^2)/dt = k(T)      =>      dX/dt = k(T) / (2 X)
 *
 * X starts at a real pre-existing film rather than zero (spent cladding
 * carries 15-20 um of waterside corrosion oxide out of the reactor;
 * Benjamin et al. used 1.5 um as the conservative value, which is what
 * INITIAL_OXIDE_THICKNESS is). Without it the parabolic law is singular at
 * t = 0.
 *
 * ## Oxidant supply, in series with the kinetics
 *
 * Growing the oxide consumes oxidant, and the oxidant has to arrive through
 * the gas. Those are two resistances in series, so the flux is their
 * harmonic mean:
 *
 *     J = 1 / ( 1/J_kinetic + 1/J_transport ),   J_transport = h_m * C_bulk
 *
 * exactly as the graphite oxidation operator does it. Nothing switches:
 * when the gas is rich the kinetics govern, when the gas is thin the
 * boundary layer governs, and when the oxygen is gone C_bulk is zero and so
 * is the rate. OXYGEN STARVATION IS NOT A RULE HERE - it is what this
 * expression does on its own. So is ignition: nothing in this file knows
 * about an ignition temperature. A rack ignites when the heat this releases
 * outruns what the rack can lose, which is a property of the heat balance,
 * not of the rate law.
 *
 * Benjamin et al. did the same thing with a min() of the two rates and the
 * heat/mass-transfer analogy for the transport term; the harmonic mean is
 * the smooth version of that min.
 *
 * ## Where the surface is
 *
 * The submerged part of a rack sits against liquid water: unlimited steam
 * supply at the surface, so it is purely kinetics-limited, and no oxygen.
 * The emerged part sits in the node's gas and reacts with whatever is in
 * it. The split is the same liquid-level split the convection model uses.
 *
 * ## Constants and their sources
 *
 * STEAM - Baker-Just (1962), the conservative licensing correlation:
 *   (m/A)^2 = 3.33e7 t exp(-45500/RT), m/A in mg Zr/cm2, R in cal/mol-K.
 *
 * AIR - Benjamin et al., "Spent Fuel Heatup Following Loss of Water During
 * Storage", NUREG/CR-0649 (Sandia, 1979), Section 3.2 and Figure 6 - the
 * study this whole scenario comes from. Three fitted branches:
 *   2W dW/dt = K0 exp(-Ea/RT), W in mg O2/cm2, Ea in cal/mol,
 *   K0 = 1.15e3, Ea = 27340   (T <= 920 C)
 *   K0 = 5.76e7, Ea = 52990   (920 C < T <= 1155 C)
 *   K0 = 6.20e4, Ea = 29077   (T > 1155 C)
 *
 * Both are converted here to metal-recession form, d(X^2)/dt in m2/s. See
 * docs/zircaloy-air-oxidation.md for the arithmetic.
 *
 * NOT MODELLED: nitriding as a separate reaction. Benjamin's constants are
 * fitted to Zircaloy in AIR, so the nitrogen's effect on the oxide is inside
 * them; what is missing is the separate ZrN inventory and its re-oxidation,
 * and the breakaway transition that KIT's later work resolves.
 */
export class CladdingOxidationRateOperator implements RateOperator {
  name = 'CladdingOxidation';

  computeRates(state: SimulationState): StateRates {
    const rates = createZeroRates();
    for (const [id, node] of state.thermalNodes) {
      if (node.oxidation) lastOxidationPower.set(id, 0);
      const r = claddingReaction(state, id);
      if (!r) continue;
      // An oxidant this step has too little of is shared out once the stage's
      // supply is known (starved-oxidant.ts)
      const plan = r.coolant.starvedOxidant;
      bookCladdingReaction(rates, state, id, plan?.steam ? 0 : r.steam.rate, plan?.O2 ? 0 : r.O2.rate);
    }
    return rates;
  }
}

/** A surface using up one oxidant: mol/s of steam or of O2. */
export interface OxidantUse {
  rate: number;
  /** The most the part of it in the gas could use, however much there were. */
  most: number;
  /** And per mol the node holds, where there is hardly any, 1/s. */
  perMol: number;
}

export interface MetalReaction {
  coolant: FlowNode;
  steam: OxidantUse;
  O2: OxidantUse;
}

/** The gas at a hot metal surface, as a source of steam and oxygen. */
export interface OxidantGas {
  ncg: GasComposition;
  T: number;
  P: number;
  /** m3 the gas fills. */
  volume: number;
  /** mol/m3 in that. */
  C_steam: number;
  C_O2: number;
  steamMoles: number;
  /** Whether there is any gas at all. */
  present: boolean;
  density: number;
  viscosity: number;
  /** kg/s in and out of the node by every path. */
  massFlow: number;
}

/** What `node` holds for hot metal to react with. Cladding and steel both ask
 *  here, so two metals in one node see one gas. */
export function oxidantGas(state: SimulationState, node: FlowNode): OxidantGas {
  const ncg = node.fluid.ncg ?? emptyGasComposition();
  const T = node.fluid.temperature;
  const P = node.fluid.pressure;
  const quality = node.fluid.quality ?? 0;
  // `quality` is the non-liquid fraction (1 for vapour, 0 for liquid, x
  // in between) and `iceFraction` is the solid riding with the gas below
  // the triple point, so their difference is the vapour fraction in every
  // phase - no branch, and sub-triple ice no longer counts as steam.
  // (Only steam gives up oxygen: other liquids' vapour is no oxidant)
  const steamVaporMass = !coolantOf(node).oxidises ? 0 : node.fluid.mass *
    (quality - (node.fluid.iceFraction ?? 0));
  const steamMoles = Math.max(0, steamVaporMass / H2O_MOLAR_MASS);

  // Bulk concentrations of the two oxidants IN THE GAS SPACE, straight
  // from the inventory that is actually there. Taking them from the
  // node's pressure instead would let a node that has boiled itself down
  // to a few grams still supply steam at its last known pressure - the
  // reaction would consume steam the node does not have. Reading the
  // moles makes consumption first order in what is present, so depletion
  // is a smooth exponential run-down and starvation needs no rule
  // (the graphite oxidation operator does the same thing for the same
  // reason).
  // The gas space the mixture solve left (nodeGasVolume), the same room
  // every partial pressure is priced over - not the volume minus the
  // liquid's mass over a density fit
  const volume = node.fluid.phase === 'vapor'
    ? node.volume
    : Math.max(0, Math.min(node.volume, nodeGasVolume(node)));
  const C_steam = volume > 0 ? steamMoles / volume : 0;
  const C_O2 = volume > 0 ? Math.max(0, ncg.O2 ?? 0) / volume : 0;

  let massFlow = 0;
  for (const fc of state.flowConnections) {
    if (fc.fromNodeId === node.id || fc.toNodeId === node.id) {
      massFlow += Math.abs(fc.massFlowRate);
    }
  }
  const rho_g = nodeVaporDensity(node);
  // Does this node HAVE a gas phase? A liquid-full node (quality 0) with no
  // non-condensables - an ordinary subcooled PWR coolant node - has none,
  // and there is then nothing for an oxidant to be transported through.
  // Both bulk concentrations above are already zero in that case, so the
  // dry-surface flux was always zero and the answer was never wrong; but
  // the code went on to compute a Reynolds number for the gas anyway, and
  // once the zero-mole fallback became loud that is what it was shouting
  // about.
  const nGasPhase = steamMoles + totalMoles(ncg);
  // The whole vapour phase, not just the non-condensables. Steam is one of
  // the two oxidants and `steamMoles` above is where its concentration and
  // its diffusivity both come from, so the viscosity that sets Re - and through Sh the mass-transfer coefficient
  // that limits the steam reaction - has to be the viscosity of the same
  // gas. Asking the NCG alone meant that an uncovered core boiled down to
  // steam priced its Reynolds number off the non-condensables it no longer
  // had.
  const mu_g = nGasPhase > 0 ? nodeVaporViscosity(node, T) : 0;
  return {
    ncg, T, P, volume, C_steam, C_O2, steamMoles, present: nGasPhase > 0,
    density: rho_g, viscosity: mu_g, massFlow,
  };
}

/**
 * How fast an oxidant crosses the gas film to a surface `diameter` across, in
 * a passage of `passageArea`, m/s: the same Sherwood correlation the graphite
 * operator uses, Sh = 2 + 0.6 Re^0.5 Sc^(1/3). The leading 2 is the stagnant
 * limit, so oxidant still reaches a rod with every pump dead - which is the
 * condition a drained pool runs in.
 */
export function oxidantTransport(
  gas: OxidantGas, species: 'H2O' | 'O2', diameter: number, passageArea: number,
): number {
  // No gas phase, no gas-phase mass transfer. Exact, not a guard: the
  // film this coefficient describes does not exist.
  if (!gas.present) return 0;
  if (!(diameter > 0) || !(gas.T > 0) || !(gas.P > 0)) return 0;
  const { density: rho, viscosity: mu } = gas;
  const velocity = passageArea > 0 && rho > 0 ? gas.massFlow / (rho * passageArea) : 0;
  const Re = mu > 0 ? (rho * velocity * diameter) / mu : 0;
  const D = diffusivityInMixture(species, gas.ncg, gas.steamMoles, gas.T, gas.P);
  const Sc = mu > 0 && rho > 0 ? mu / (rho * D) : 1;
  const Sh = 2 + 0.6 * Math.sqrt(Math.max(0, Re)) * Math.cbrt(Math.max(1e-6, Sc));
  return (Sh * D) / diameter;
}

/** Series (harmonic) combination of a kinetic and a transport flux. */
export function seriesFlux(jKin: number, jTransport: number): number {
  return jKin > 0 && jTransport > 0 ? 1 / (1 / jKin + 1 / jTransport) : 0;
}

/** How fast a cladding node reacts with what is around it; undefined for one
 *  that cannot. */
export function claddingReaction(state: SimulationState, id: string): MetalReaction | undefined {
  const node = state.thermalNodes.get(id)!;
  const ox = node.oxidation;
  if (!ox || ox.oxidizedFraction >= 1 || ox.totalZrMass <= 0) return undefined;

  const T = node.temperature;
  const coolantNode = state.flowNodes.get(ox.associatedCoolantNode);
  if (!coolantNode) {
    throw new Error(
      `[CladdingOxidation] Node '${id}' names coolant node ` +
      `'${ox.associatedCoolantNode}', which does not exist. Both the oxidant ` +
      `supply and the hydrogen release depend on it; there is no default.`
    );
  }

  // --- Where the surface is -----------------------------------------
  // The convection connection carries the rod geometry and the same
  // liquid-level split the heat transfer uses.
  const conn = state.convectionConnections.find(c => c.thermalNodeId === id);
  if (!conn) {
    throw new Error(
      `[CladdingOxidation] Cladding node '${id}' has no convection connection, ` +
      `so there is no rod geometry and no liquid level to say which part of it ` +
      `stands in water. A clad node without one is a build error.`
    );
  }
  // What has melted and run off took its surface and its metal with it
  // (corium.ts); `oxidizedFraction` is of the metal still here.
  const built = node.builtMass ?? node.initialMass;
  const left = built ? node.mass / built : 1;
  // (Rubble keeps the faces it had as rods.)
  const wetted = effectiveSurfaceAreas({ ...conn, surfaceArea: conn.builtArea ?? conn.surfaceArea }, coolantNode);
  const liquidArea = wetted.liquidArea * left, vaporArea = wetted.vaporArea * left;
  const rodDiameter = conn.characteristicDiameter ?? coolantNode.hydraulicDiameter;

  // --- Oxide thickness already grown --------------------------------
  const X = Math.max(node.characteristicLength * ox.oxidizedFraction,
    INITIAL_OXIDE_THICKNESS);
  // Metal left to attack: the core shrinks as the oxide eats inward.
  const remaining = Math.sqrt(Math.max(0, 1 - ox.oxidizedFraction));
  if (remaining <= 0) return undefined;

  /** Oxide-limited metal recession velocity (m/s) for a rate constant. */
  const recession = (k: number) => (k * remaining) / (2 * X);

  const gas = oxidantGas(state, coolantNode);
  const passageArea = conn.flowPassageArea ?? coolantNode.flowArea;
  const h_H2O = oxidantTransport(gas, 'H2O', rodDiameter, passageArea);
  const h_O2 = oxidantTransport(gas, 'O2', rodDiameter, passageArea);

  // --- The two reactions ---------------------------------------------
  // mol Zr/s consumed by each, kept separate because their heats differ
  // by a factor of two.
  const molPerArea = (v: number) => (ZR_DENSITY * v) / ZR_MOLAR_MASS; // mol Zr/(m2 s)

  // Steam: on the wetted surface it is kinetics all the way (there is a
  // whole pool of water against it, where water is what the pool is of); on the dry surface it competes for
  // whatever steam shares the gas.
  const vSteam = recession(steamParabolicConstant(T));
  const jZrSteamKin = coolantOf(coolantNode).oxidises ? molPerArea(vSteam) : 0;
  const molZrSteam =
    jZrSteamKin * liquidArea +
    seriesFlux(2 * jZrSteamKin, h_H2O * gas.C_steam) / 2 * vaporArea;

  // Air: only where the metal is actually in the gas.
  const vAir = recession(airParabolicConstant(T));
  const jZrAirKin = molPerArea(vAir);
  const molZrAir = seriesFlux(jZrAirKin, h_O2 * gas.C_O2) * vaporArea;

  if (!Number.isFinite(molZrSteam + molZrAir)) {
    throw new Error(`[CladdingOxidation] '${id}' reacts at ${molZrSteam} + ${molZrAir} mol Zr/s ` +
      `(T=${T} K, gas ${gas.T} K, ${gas.P} Pa)`);
  }
  const reach = gas.volume > 0 ? vaporArea / gas.volume : 0;
  return {
    coolant: coolantNode,
    steam: { rate: 2 * molZrSteam, most: 2 * jZrSteamKin * vaporArea, perMol: h_H2O * reach },
    O2: { rate: molZrAir, most: jZrAirKin * vaporArea, perMol: h_O2 * reach },
  };
}

/**
 * Metal at `T` taking up the oxygen of `molH2O` mol/s of steam and of `molO2`
 * mol/s of O2: what that does to the gas it stands in, the steam taken at
 * `steamEnergy` J/kg. Returns what the metal gets from the gases themselves,
 * W - to go with the reaction heat, which is the metal's business.
 */
export function bookOxygenUptake(
  rates: StateRates, coolantNode: FlowNode, T: number, molH2O: number, molO2: number, steamEnergy?: number,
): number {
  const T_gas = coolantNode.fluid.temperature;
  const coolantRates = rates.flowNodes.get(coolantNode.id)
    || { dMass: 0, dEnergy: 0 };
  if (!coolantRates.dNcg) coolantRates.dNcg = emptyGasComposition();

  // The sensible streams the reaction drags across the metal/coolant
  // boundary. Same accounting as graphite oxidation, and for the same
  // reason: a flow node reads its temperature back as U/(n Cv), so moles
  // created without energy arrive at absolute zero and cool the node that
  // made them, while heat that should have left on the product gas stays
  // on the metal instead.
  let sensibleIn = 0;   // W the consumed oxidant brings to the metal
  let sensibleOut = 0;  // W the products carry away from it

  // Steam side: a mol of H2 out per mol of H2O in. The water leaves
  // the node's mass, so it has to carry its energy explicitly; the
  // hydrogen joins the non-condensables, where the combustion operator
  // can find it, and is born on the metal at the METAL's temperature.
  coolantRates.dNcg.H2 += molH2O;
  const steamMassRate = molH2O * H2O_MOLAR_MASS;
  coolantRates.dMass -= steamMassRate;
  if (steamMassRate !== 0) {
    sensibleIn += steamMassRate * (steamEnergy ?? steamSpecificEnergy(coolantNode));
  }
  sensibleOut += molH2O * speciesEnergy('H2', T);

  // Air side: the O2 goes in and nothing comes back out - the
  // oxide is a solid. The node loses moles, its pressure falls, and it
  // pulls more air in through whatever opening it has. That is the draft
  // a fire feeds on, and it is not written anywhere; it is just Dalton.
  // The oxygen ends up IN the oxide, so its energy goes to the metal
  // rather than staying behind to warm the gas that lost it.
  coolantRates.dNcg.O2 -= molO2;
  sensibleIn += molO2 * speciesEnergy('O2', T_gas);

  coolantRates.dEnergy += sensibleOut - sensibleIn;
  if (coolantNode.fluid.phase === 'two-phase') {
    // The steam used up, and what the hot hydrogen gives the gas on cooling
    coolantRates.dGasSteam = (coolantRates.dGasSteam ?? 0) - steamMassRate;
    coolantRates.dGasHeat = (coolantRates.dGasHeat ?? 0) +
      molH2O * (speciesEnergy('H2', T) - speciesEnergy('H2', T_gas));
  }
  rates.flowNodes.set(coolantNode.id, coolantRates);
  return sensibleIn - sensibleOut;
}

/** Put cladding `id` using `molH2O` and `molO2` mol/s on the books, the steam
 *  taken at `steamEnergy` J/kg. */
export function bookCladdingReaction(
  rates: StateRates, state: SimulationState, id: string, molH2O: number, molO2: number,
  steamEnergy?: number,
): void {
  if (molH2O === 0 && molO2 === 0) return;
  const node = state.thermalNodes.get(id)!;
  const ox = node.oxidation!;
  const coolantNode = state.flowNodes.get(ox.associatedCoolantNode)!;
  const left = node.initialMass ? node.mass / node.initialMass : 1;
  const molZrSteam = molH2O / 2, molZrAir = molO2;
  const dm_Zr_dt = (molZrSteam + molZrAir) * ZR_MOLAR_MASS;   // kg/s

  const nodeRates = rates.thermalNodes.get(id) || { dTemperature: 0 };
  nodeRates.dOxidizedFraction = (nodeRates.dOxidizedFraction ?? 0) + dm_Zr_dt / (ox.totalZrMass * left);

  const heat = molZrSteam * STEAM_REACTION_ENTHALPY + molZrAir * AIR_REACTION_ENTHALPY;
  const sensible = bookOxygenUptake(rates, coolantNode, node.temperature, molH2O, molO2, steamEnergy);

  // The metal pays the difference out of the reaction heat, so the books
  // close on the chemical release alone. Unlike graphite there is no
  // third stream: the metal keeps its mass (the oxide forms in place and
  // `oxidizedFraction` tracks it), so nothing leaves it carrying sensible
  // energy that the integrator would otherwise discard.
  const netHeat = heat + sensible;
  nodeRates.dTemperature += netHeat / nodeHeatCapacity(node);
  rates.thermalNodes.set(id, nodeRates);
  lastOxidationPower.set(id, (lastOxidationPower.get(id) ?? 0) + netHeat);
}

// ============================================================================
// Fission Product Release Rate Operator
// ============================================================================

/**
 * Fission Product Release Rate Operator ("meltdown!")
 *
 * Overheated fuel lets go of its inventory by GRAIN DIFFUSION, class by class:
 * ORNL-Booth, the model MELCOR's own best practice uses, with a diffusivity
 * scaling per class (fission-products.ts has the numbers, where they come from
 * and what they leave out). Each fuel ledger carries how far that diffusion
 * has got - one dimensionless D*t/a^2 - and every class reads its own release
 * off the same curve, stretched by its scaling factor: caesium and the noble
 * gas at face value, iodine and tellurium at 0.64, the alkaline earths at
 * 4e-4, the noble metals 0.0025, cerium and the lanthanides 4e-8, which is to
 * say never.
 *
 * What the operator hands the solver is a FRACTIONAL rate against the
 * inventory that is actually in the fuel (boothShedding: F'/(1-F)), not the
 * absolute dF/dt. The two integrate to the same curve for fuel that sits
 * still, and the fractional form is what lets relocated fuel, a spilled heap
 * and newly failed TRISO particles join the pool without the books having to
 * remember where each part of it is on its own curve. The approximation that
 * buys: a particle that fails late releases at the rate the population has
 * reached, not from the start of its own curve.
 *
 * Below ~1600 K the curve gives nothing on accident timescales (1% in 20
 * minutes at 1600 K, 20% at 2000 K, half the caesium in 23 minutes at 2200 K,
 * all of it in minutes at melting), so release still tracks damage severity
 * with no discrete "clad failure" or "melt" event - except for the GAP, which
 * is a real event: the 5% of the noble gas, iodine and caesium that sat at the
 * grain boundaries and in the rod gap comes out as the cladding opens
 * (rod-burst.ts, GAP_SHARE, and NUREG-1465's gap release phase). The curve
 * starts at the point where that same 5% has diffused out, so it is not
 * released twice.
 *
 * Released moles enter the associated coolant node's NCG as their own classes
 * and from there ride the ordinary NCG transport - out breaks, through valves,
 * into containment, to the environment (tracked in state.environmentalRelease
 * when they cross a boundary node). The aerosol is booked with the count of
 * particles it arrives as (AeroN, at the source size in aerosol.ts); what it
 * does once it is airborne - settle, clump - is AerosolSizeOperator's.
 *
 * TRISO fuel (fissionProducts.trisoDefectFraction set) adds a barrier in
 * front of this: only failed or as-manufactured-defective particles expose
 * their inventory to these kernel kinetics; intact particles hold it all.
 * The failed fraction comes from the consumed particle life (triso.ts).
 */
export class FissionProductReleaseOperator implements RateOperator {
  name = 'FissionProductRelease';

  computeRates(state: SimulationState): StateRates {
    const rates = createZeroRates();

    // Nodes that are somebody else's release location (a heap shell, an
    // ex-vessel debris bed) are not fuel nodes in their own right: they are
    // handled as locations of the node that owns them, and now that inventory
    // travels with the kernels they hold a non-zero ledger, which is what used
    // to keep them out of this loop.
    const isLocation = new Set<string>();
    for (const [, n] of state.thermalNodes) {
      for (const loc of n.meltLocations ?? []) isLocation.add(loc.nodeId);
    }

    for (const [id, node] of state.thermalNodes) {
      const fp = node.fissionProducts;
      if (!fp) continue;
      if (isLocation.has(id)) continue;
      // Not `fp.nobleGas <= 0 && fp.volatile <= 0`: once inventory travels
      // with the kernels, a core that has spilled all its pebbles holds none
      // itself while its heap shells hold all of it, and skipping here would
      // orphan them. The equivalent test is made over every ledger below,
      // after the locations are known.
      if (!fp.associatedCoolantNode) continue;

      // FP inventory stays booked on the fuel node through relocation (so
      // per-node initial-inventory fractions keep meaning), but physically
      // it is distributed over the in-core fuel, the in-vessel corium pool,
      // and the ex-vessel debris bed in proportion to fuel-oxide mass. Each
      // location outgasses at ITS OWN temperature into the gas space it
      // actually sits in: fuel and pool into the core coolant, ex-vessel
      // debris straight into the containment atmosphere.
      const locations: Array<{
        T: number; oxide: number; target: string;
        /** Node whose own trisoDamage this location ages, when it has one. */
        damageNodeId?: string;
        /** Kernel of the particles here; absent for fuel that is not TRISO. */
        kernel?: TrisoKernel;
        /** Consumed particle life AT this location. */
        damage: number;
        /**
         * Node whose `fissionProducts` ledger holds the inventory THIS
         * location draws on. A location with its own record (a spilled heap
         * shell) owns its inventory, because the kernels carried it out of the
         * core with them; one without (the in-vessel pool, the ex-vessel
         * debris) still draws on the fuel node's, which is what makes those
         * two cases come out exactly as they did before.
         */
        ledgerId: string;
        /** The part of that ledger this fuel node answers for: all of it,
         *  unless several cells of a core have spilled onto the same heap. */
        ledgerShare: number;
      }> = [
        {
          T: node.temperature, oxide: node.mass, target: fp.associatedCoolantNode,
          damageNodeId: id, kernel: fp.trisoKernel, damage: fp.trisoDamage ?? 0, ledgerId: id,
          ledgerShare: 1,
        },
      ];
      for (const loc of node.meltLocations ?? []) {
        const melt = state.thermalNodes.get(loc.nodeId);
        if (melt && melt.mass > 2) {
          // A location that carries its own fissionProducts record (a spilled
          // heap shell does) ages its own particles; one that does not falls
          // back to the fuel node's integral.
          const own = melt.fissionProducts;
          locations.push({
            T: melt.temperature,
            oxide: meltOxideFrom(state, node, melt),
            target: loc.releaseTo ?? fp.associatedCoolantNode,
            damageNodeId: own ? loc.nodeId : undefined,
            kernel: own?.trisoKernel ?? fp.trisoKernel,
            damage: own?.trisoDamage ?? fp.trisoDamage ?? 0,
            ledgerId: own ? loc.nodeId : id,
            ledgerShare: own ? meltShareFrom(state, node, melt) : 1,
          });
        }
      }
      const oxideTotal = locations.reduce((s, l) => s + l.oxide, 0);
      if (oxideTotal <= 0) continue;

      // One ledger per node that holds inventory: the fuel node, plus any
      // location carrying its own fissionProducts record. Locations sharing a
      // ledger (the fuel node's own kernels, an in-vessel pool, ex-vessel
      // debris) share it by oxide mass exactly as they always did.
      const ledgers = new Map<string, {
        /** mol of each class in this ledger, what its intact TRISO still
         *  holds, and the difference: what may actually be released. */
        held: FpMoles; sealed: FpMoles; avail: FpMoles;
        /** mol of each class the ledger started with - the Booth curve is a
         *  fraction OF THAT, and the gap release is a fraction of it too. */
        initial: FpMoles;
        oxide: number;
        /** How far grain diffusion has got for this ledger's fuel. */
        booth: number;
      }>();
      for (const loc of locations) {
        let g = ledgers.get(loc.ledgerId);
        if (!g) {
          const owner = loc.ledgerId === id ? node : state.thermalNodes.get(loc.ledgerId);
          const ofp = owner?.fissionProducts;
          if (!ofp) {
            throw new Error(
              `[FissionProductRelease] location '${loc.ledgerId}' of fuel node '${id}' ` +
              `was chosen as an inventory ledger but carries no fissionProducts record.`
            );
          }
          g = {
            held: {}, sealed: {}, avail: {}, initial: {}, oxide: 0,
            booth: ofp.booth ?? BOOTH_GAP,
          };
          for (const sp of FP_SPECIES) {
            g.held[sp] = (ofp.inventory[sp] ?? 0) * loc.ledgerShare;
            g.sealed[sp] = 0;
            g.avail[sp] = 0;
            // A spilled heap shell has no `initial` of its own - its kernels
            // carried their share out of the core - so the reference for how
            // much of a class it started with is the core's, by its share.
            g.initial[sp] = ((ofp.initial ?? fp.initial)?.[sp] ?? 0) * loc.ledgerShare;
          }
          ledgers.set(loc.ledgerId, g);
        }
        g.oxide += loc.oxide;
      }

      // TRISO fuel: the inventory of every intact particle is sealed behind
      // its SiC. Intact particles still hold their whole initial inventory,
      // so what the kernel-release kinetics below may act on is only the
      // remainder - the inventory of failed particles not yet released.
      // Particle life is consumed at the kernel temperature (triso.ts).
      if (fp.trisoDefectFraction !== undefined) {
        if (fp.initial === undefined) {
          throw new Error(
            `[FissionProductRelease] TRISO fuel node '${id}' has no initial inventory - ` +
            `the sealed (intact-particle) share is measured against it.`
          );
        }
        // Particle life is consumed at the temperature the particles are
        // ACTUALLY at, which is not the core's once some of them have been
        // spilled. A heap of pebbles on the building floor can sit hundreds of
        // K above a drained core, and sicDamageRate is Arrhenius, so the hot
        // fraction runs away from the cold one.
        //
        // Each location therefore ages its OWN integral, on its own node, so
        // the spilled particles can fail while the core's stay intact - a
        // single population-average integral cannot express that, because
        // failure is a threshold in the damage of an individual particle and
        // averaging the damage is not the same as averaging the failures.
        for (const loc of locations) {
          if (!loc.damageNodeId) continue;
          if (!loc.kernel) {
            throw new Error(
              `[FissionProductRelease] TRISO fuel at '${loc.damageNodeId}' does not say what its ` +
              `kernels are (trisoKernel) - particle life cannot be aged without it.`
            );
          }
          const r = rates.thermalNodes.get(loc.damageNodeId) || { dTemperature: 0 };
          r.dTrisoDamage = (r.dTrisoDamage ?? 0) + loc.ledgerShare * sicDamageRate(loc.T, loc.kernel);
          rates.thermalNodes.set(loc.damageNodeId, r);
        }
        // The sealed share is then per location too: what is still behind
        // intact SiC is measured against the inventory the kernels AT that
        // location hold. Spent per unit kernel mass, which is the quantity the
        // pebbles are uniform in, so the reference for a location of oxide
        // mass m is sigma*m - the same as the old oxide-mass share, written so
        // that each ledger can take only its own part of it.
        for (const loc of locations) {
          const intactHere =
            1 - trisoFailedFraction(loc.damage, fp.trisoDefectFraction);
          const g = ledgers.get(loc.ledgerId)!;
          for (const sp of FP_SPECIES) {
            g.sealed[sp]! += (fp.initial[sp] ?? 0) / oxideTotal * loc.oxide * intactHere;
          }
        }
      }
      // What each ledger can actually release: its own inventory less what its
      // own intact particles still hold. THIS is the per-location inventory -
      // before it, every location drew on one pool, so failing the particles
      // in a hot heap freed inventory that the cold core could then release at
      // its own temperature, and a release anywhere drew down what was
      // available everywhere.
      for (const g of ledgers.values()) {
        for (const sp of FP_SPECIES) g.avail[sp] = g.held[sp]! - g.sealed[sp]!;
      }
      if (![...ledgers.values()].some(g => FP_SPECIES.some(sp => g.avail[sp]! > 0))) continue;

      // What was loose in rods that have burst comes out whatever the fuel's
      // temperature: the gap inventory, which only the gap-bearing classes have
      // (fission-products.ts, GAP_BEARING).
      const gap = (node.rodBundle?.gapOwed ?? 0) / GAP_TIME;
      /** mol/s off each ledger, per class (negative), and how fast each
       *  ledger's grain diffusion is progressing. */
      const dPerLedger = new Map<string, FpMoles>();
      const dBoothPerLedger = new Map<string, number>();
      for (const loc of locations) {
        // Below ~1000 K the diffusion rate is nothing on any timescale this
        // model runs on - skip the map churn, not a behavioral threshold
        const fromGap = loc.ledgerId === id && loc.damageNodeId === id ? gap : 0;
        if ((loc.T < 1000 && !(fromGap > 0)) || loc.oxide <= 0) continue;
        const targetNode = state.flowNodes.get(loc.target);
        if (!targetNode) continue;

        // Share within the location's OWN ledger, so a heap shell releases
        // from the inventory its own kernels carried out of the core and from
        // nothing else.
        const g = ledgers.get(loc.ledgerId)!;
        const share = g.oxide > 0 ? loc.oxide / g.oxide : 0;
        // How fast this location is working its way along the diffusion curve.
        // The ledger's own progress advances at the oxide-weighted mean of its
        // locations' rates, which is the right average for a rate that is
        // linear in inventory (unlike TRISO failure, where the threshold is in
        // the individual particle and averaging is not allowed).
        const dBooth = share * boothRate(loc.T);
        dBoothPerLedger.set(loc.ledgerId, (dBoothPerLedger.get(loc.ledgerId) ?? 0) + dBooth);

        const dThis = dPerLedger.get(loc.ledgerId) ?? {};
        const targetRates = rates.flowNodes.get(loc.target) || { dMass: 0, dEnergy: 0 };
        if (!targetRates.dNcg) targetRates.dNcg = emptyGasComposition();
        let releasedMoles = 0;   // mol/s of everything, for the energy it carries
        let releasedAerosol = 0; // kg/s of it that is aerosol, for the particle count
        for (const sp of FP_SPECIES) {
          const avail = g.avail[sp]!;
          if (!(avail > 0)) continue;
          // Grain diffusion: the fraction of what is still in the fuel that
          // comes out per second, on this class's stretch of the curve.
          const scale = CLASS_SCALE[sp];
          const shed = avail * boothShedding(scale * g.booth) * scale * dBooth;
          // The gap: a share of what the class STARTED with, emptying over
          // GAP_TIME once the cladding opens, and only for the classes that
          // have a gap inventory at all.
          const fromGapHere = GAP_BEARING[sp]
            ? Math.min(avail, g.initial[sp] ?? 0) * fromGap
            : 0;
          const out = shed + fromGapHere;
          if (!(out > 0)) continue;
          dThis[sp] = (dThis[sp] ?? 0) - out;
          targetRates.dNcg[sp] += out;
          releasedMoles += out;
          if (sp !== 'Xe') releasedAerosol += out * GAS_PROPERTIES[sp].molecularWeight;
        }
        dPerLedger.set(loc.ledgerId, dThis);
        targetRates.dNcg.AeroN += releasedAerosol * AEROSOL_MOL_PER_KG;
        // Releases arrive carrying their thermal energy at the receiving
        // node's temperature (keeps the NCG energy balance consistent)
        const Cv_Xe = 12.47; // J/mol-K, monatomic
        targetRates.dEnergy += releasedMoles * Cv_Xe * targetNode.fluid.temperature;
        rates.flowNodes.set(loc.target, targetRates);
      }

      // Each ledger is debited on its own node, so what a heap shell releases
      // comes off the shell's inventory and not the core's.
      for (const [ledgerId, d] of dPerLedger) {
        const thermalRates = rates.thermalNodes.get(ledgerId) || { dTemperature: 0 };
        const into = thermalRates.dFp ??= {};
        let any = false;
        for (const sp of FP_SPECIES) {
          const x = d[sp];
          if (x === undefined || x === 0) continue;
          into[sp] = (into[sp] ?? 0) + x;
          any = true;
        }
        if (any) rates.thermalNodes.set(ledgerId, thermalRates);
      }
      for (const [ledgerId, dBooth] of dBoothPerLedger) {
        if (!(dBooth > 0)) continue;
        const thermalRates = rates.thermalNodes.get(ledgerId) || { dTemperature: 0 };
        thermalRates.dBooth = (thermalRates.dBooth ?? 0) + dBooth;
        rates.thermalNodes.set(ledgerId, thermalRates);
      }
    }

    return rates;
  }
}
