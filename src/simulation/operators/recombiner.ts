/**
 * Passive autocatalytic recombiners: hydrogen and carbon monoxide burning on a
 * catalyst, with no flame and no power, in gas that the heat of it draws up
 * through the box.
 *
 * THE RATE. What one unit draws in and what it takes out of it are the NIS
 * correlation that MELCOR's PAR package uses by default (Fischer; SAND2015-6692,
 * PAR package reference manual, Eqs. 2.2 and 2.3):
 *
 *     R = eta rho_H2 Q,   Q = a C^b,   eta = 0.85, a = 0.67 m3/s, b = 0.307
 *
 * with C the mole fraction of hydrogen. At 1.5 bar and 60 C that is 3.3 kg/h in
 * 4% hydrogen and 8.2 in 8%, where the APR1400's large (AREVA) units are put at
 * 4.0 and 8.0 (ML17363A257), so one law serves for both makes. It has no
 * threshold in it. Above about 5% it is past what it was tested at.
 *
 * STARTING. MELCOR brings Q up to a C^b over a fixed time. Here that is the
 * catalyst warming up. The draught comes of the catalyst being hotter than the
 * room, and in steady operation that excess is in proportion to the hydrogen
 * (below), so the same law is written on it:
 *
 *     Q = a (dT / K)^b,   K = dT/C in steady operation.
 *
 * The heat the gas carries out of the top is the same flow's, so the two balance
 * at dT = K C and nowhere else, where Q is a C^b again. A catalyst at the room's
 * temperature draws nothing, and is started by the hydrogen that diffuses to it.
 * One left hot by gas that has gone goes on drawing until it has cooled.
 *
 * HOW HOT. A catalyst that takes all the hydrogen that reaches it is hotter than
 * the gas leaving it, because hydrogen diffuses faster than heat (Reinecke et
 * al., Nucl. Eng. Des. 230 (2004) 49, Eq. 6):
 *
 *     dT = Le^(-2/3) C H / cp,   Le = 0.28 for hydrogen in air.
 *
 * That is at the leading edge, 2.3 times the rise of gas burnt outright. Further
 * up there is less hydrogen and warmer gas: for 85% taken out on the way the
 * mean is 1.6 times. Measured edges are cooler than this for what they radiate
 * and conduct away: 560 C in 4% hydrogen at 70 C (the same paper) is 0.64 of it,
 * and about 900 C where dry gas of 5.5% was lit (OECD/NEA THAI, as the abstracts
 * and summaries of it have it) is 0.9. So CATALYST_HEATING = 1.2, the mean of a
 * catalyst as a whole: its one node cannot have an edge. This is the loosest
 * number here.
 *
 * LIGHTING THE ROOM. Nothing here does: the catalyst is a hot solid the gas
 * touches, and the combustion operator looks at those. That puts ignition in dry
 * air near 6% (THAI: 5.5; the BMC and KALI tests: 7 and up), and higher in steam.
 *
 * SHORT OF OXYGEN the catalyst can only burn what oxygen reaches it. The vendor
 * formulas take the lesser of H2 and 2 O2, and 0.6 of that where there is less O2
 * than H2; here the two limits are blended, so nothing switches.
 *
 * CARBON MONOXIDE goes at about half the efficiency hydrogen does (Nucl. Eng.
 * Des. 2013, S002954931300575X: "smaller by a factor of ~2"), and does not start
 * a cold catalyst. It does not poison this one: that is seen in little oxygen on
 * a cool catalyst, and no rate for it was found. Nor do iodine, smoke or spray.
 *
 * WHERE THE HEAT GOES. Burning heats the catalyst, and the catalyst the gas,
 * through an ordinary convection pair whose film is the draught above
 * (rate-operators.ts, pairHeatWithFaceAt).
 */

import { requireWater } from '../coolant';
import { SimulationState, ConvectionConnection, FlowNode } from '../types';
import { RateOperator, StateRates, createZeroRates } from '../rk45-solver';
import {
  emptyGasComposition, totalMoles, mixtureCp, steamInGasCpMolar, diffusivityInMixture, speciesEnergy,
  gasParticipant, reactionEnergyRelease, GAS_PROPERTIES, R_GAS, M_H2O_KG_PER_MOL,
} from '../gas-properties';
import { waterVaporParticipant } from '../graphite';
import { nodeGasVolume } from '../mixture-properties';
import { CATALYST_HEIGHT } from '../../recombiner-geometry';
import { steamSpecificEnergy } from './connection-hydraulics';
import { effectiveSurfaceAreas, nodeHeatCapacity } from './rate-operators';

/** m3/s drawn through a large unit, at a mole fraction of 1; its exponent; and the share of the hydrogen in it that burns. */
export const PAR_FLOW = 0.67, PAR_EXPONENT = 0.307, PAR_EFFICIENCY = 0.85;
/** The same share of carbon monoxide, over hydrogen's. */
const CO_SHARE = 0.5;
/** What oxygen can burn, for the hydrogen it is enough for, when there is too little of it. */
const OXYGEN_SHARE = 0.6;
/** The catalyst's temperature over the room's, for the rise of the gas burnt outright. */
const CATALYST_HEATING = 1.2;
/** m2 across the foot of a large unit: its draught at 4% over the 0.5-0.8 m/s it is measured at. */
const INLET_AREA = 0.4;
/**
 * kg of catalyst sheets and frame to warm in a large unit. Set by how soon
 * REKO-3's sheets were warm in 4% hydrogen (the 2004 paper, Fig. 4: most of the
 * way in 5 to 8 minutes), not weighed. MELCOR's half hour is for one make, with
 * cartridges of pellets.
 */
export const CATALYST_MASS = 80;
/** m2 of it wetted, when it is under water. */
export const CATALYST_AREA = 12;

/** J/mol on the scale nodes keep their energy on. */
const RELEASE_H2 = reactionEnergyRelease([gasParticipant('H2', 1), gasParticipant('O2', 0.5)], [waterVaporParticipant(1)]);
const RELEASE_CO = reactionEnergyRelease([gasParticipant('CO', 1), gasParticipant('O2', 0.5)], [gasParticipant('CO2', 1)]);

export const catalystNodeId = (componentId: string): string => `${componentId}-catalyst`;
export const catalystConvectionId = (componentId: string): string => `convection-${catalystNodeId(componentId)}`;

/** What the gas a unit stands in does with it. */
interface Inlet {
  /** mol/m3 of gas, steam and all, and mole fractions. */
  c: number; h2: number; co: number; o2: number;
  /** J/mol-K of it. */
  cp: number;
  /** J/mol each burns to at the gas's temperature. */
  heatH2: number; heatCO: number;
  /** K of catalyst per mole fraction of hydrogen, in steady operation with oxygen to spare. */
  K: number;
  /** 0-1: the share of what could burn that there is oxygen for. */
  fed: number;
  /** m3/s of gas that gives its hydrogen up to a large unit by diffusion alone. */
  seep: number;
}

/** (undefined where there is no gas) */
function inletOf(node: FlowNode): Inlet | undefined {
  const f = node.fluid;
  if (f.phase === 'liquid' || !f.ncg) return undefined;
  const ncg = f.ncg, T = f.temperature, V = nodeGasVolume(node);
  const steam = f.mass * (f.phase === 'vapor' ? 1 : (f.quality ?? 0) - (f.iceFraction ?? 0)) / M_H2O_KG_PER_MOL;
  const dry = totalMoles(ncg), n = dry + steam;
  if (!(n > 0) || !(V > 0)) return undefined;
  const c = n / V, h2 = ncg.H2 / n, co = ncg.CO / n, o2 = ncg.O2 / n;
  const cp = (dry * mixtureCp(ncg, T) + steam * steamInGasCpMolar(T)) / n;
  const o2Energy = speciesEnergy('O2', T) / 2;
  // What is left once what is made holds what it does at the gas's temperature
  const heatH2 = RELEASE_H2 + speciesEnergy('H2', T) + o2Energy - M_H2O_KG_PER_MOL * steamSpecificEnergy(node);
  const heatCO = RELEASE_CO + speciesEnergy('CO', T) + o2Energy - speciesEnergy('CO2', T);
  const wants = h2 + CO_SHARE * co, has = 2 * OXYGEN_SHARE * o2;
  return {
    c, h2, co, o2, cp, heatH2, heatCO, K: CATALYST_HEATING * heatH2 / cp,
    fed: has > 0 ? Math.pow(1 + Math.pow(wants / has, 4), -1 / 4) : 0,
    seep: diffusivityInMixture('H2', ncg, steam, T, c * R_GAS * T) * INLET_AREA / (CATALYST_HEIGHT / 2),
  };
}

/** m3/s a large unit draws with its catalyst `dT` K off the room's temperature. (A cold one sinks gas through itself.) */
const draught = (dT: number, K: number): number => PAR_FLOW * Math.pow(Math.abs(dT) / K, PAR_EXPONENT);

/** Heat (W) `capacity` large units' catalyst gives the gas with its face at `T_face`, the `exposed` share of it out of the water. */
export function catalystHeatToGas(capacity: number, node: FlowNode, T_face: number, exposed: number): number {
  const gas = exposed > 0 ? inletOf(node) : undefined;
  if (!gas) return 0;
  const dT = T_face - node.fluid.temperature;
  return capacity * exposed * PAR_EFFICIENCY * gas.c * draught(dT, gas.K) * gas.cp * dT / CATALYST_HEATING;
}

export interface RecombinerReading {
  /** mol/s */
  h2: number; co: number;
  /** W into the catalyst, and on into the gas */
  heat: number; toGas: number;
  /** m3/s, all units */
  flow: number;
  /** K, and the room's */
  catalyst: number; room: number;
  roomId: string;
}

/** kg/h of hydrogen that `capacity` large units take out once warm, of gas at 1.5 bar and 60 C with a mole fraction `h2` of it and oxygen to spare. */
export function ratedRemoval(capacity: number, h2: number): number {
  const density = h2 * 1.5e5 / (R_GAS * 333.15) * GAS_PROPERTIES.H2.molecularWeight;
  return 3600 * capacity * PAR_EFFICIENCY * density * PAR_FLOW * h2 ** PAR_EXPONENT;
}

/** What a recombiner is doing; null where the simulation has none (one standing outdoors). */
export function recombinerReading(state: SimulationState, componentId: string): RecombinerReading | null {
  const conn = state.convectionConnections.find(c => c.id === catalystConvectionId(componentId));
  return conn ? readingOf(state, conn) : null;
}

function readingOf(state: SimulationState, conn: ConvectionConnection): RecombinerReading {
  const catalyst = state.thermalNodes.get(conn.thermalNodeId), node = state.flowNodes.get(conn.flowNodeId);
  if (!catalyst?.recombiner || !node) {
    throw new Error(`[Recombiner] '${conn.id}' names '${conn.thermalNodeId}' and '${conn.flowNodeId}', and they are not a catalyst and its room.`);
  }
  const T = catalyst.temperature, room = node.fluid.temperature;
  const out: RecombinerReading = { h2: 0, co: 0, heat: 0, toGas: 0, flow: 0, catalyst: T, room, roomId: node.id };
  const exposed = effectiveSurfaceAreas(conn, node).vaporArea / (CATALYST_AREA * catalyst.recombiner.capacity);
  const gas = exposed > 0 ? inletOf(node) : undefined;
  if (!gas) return out;
  requireWater(node, 'the steam a recombiner makes');
  const units = catalyst.recombiner.capacity * exposed;
  const Q = units * draught(T - room, gas.K), burns = PAR_EFFICIENCY * gas.fed * gas.c;
  out.flow = Q;
  out.h2 = burns * gas.h2 * (Q + units * gas.seep);
  out.co = burns * CO_SHARE * gas.co * Q;
  out.heat = out.h2 * gas.heatH2 + out.co * gas.heatCO;
  out.toGas = catalystHeatToGas(catalyst.recombiner.capacity, node, T, exposed);
  return out;
}

export class RecombinerRateOperator implements RateOperator {
  name = 'Recombiner';

  computeRates(state: SimulationState): StateRates {
    const rates = createZeroRates();
    for (const conn of state.convectionConnections) {
      const catalyst = state.thermalNodes.get(conn.thermalNodeId);
      if (!catalyst?.recombiner) continue;
      const node = state.flowNodes.get(conn.flowNodeId)!;
      const r = readingOf(state, conn);
      let room = rates.flowNodes.get(node.id);
      if (!room) rates.flowNodes.set(node.id, room = { dMass: 0, dEnergy: 0 });
      // (said even when nothing burns: steam it raises from over the water is not bubbles)
      if (node.fluid.phase === 'two-phase') room.dGasHeat = (room.dGasHeat ?? 0) + r.toGas;
      if (!(r.h2 + r.co > 0)) continue;

      const ncg = room.dNcg ??= emptyGasComposition(), steam = r.h2 * M_H2O_KG_PER_MOL;
      ncg.H2 -= r.h2;
      ncg.CO -= r.co;
      ncg.CO2 += r.co;
      ncg.O2 -= (r.h2 + r.co) / 2;
      room.dMass += steam;
      // All of the release, less what went into the catalyst
      room.dEnergy += r.h2 * RELEASE_H2 + r.co * RELEASE_CO - r.heat;
      if (node.fluid.phase === 'two-phase') room.dGasSteam = (room.dGasSteam ?? 0) + steam;

      const solid = rates.thermalNodes.get(catalyst.id) ?? { dTemperature: 0 };
      solid.dTemperature += r.heat / nodeHeatCapacity(catalyst);
      rates.thermalNodes.set(catalyst.id, solid);
    }
    return rates;
  }

  /** A step well inside the time the draught takes to go through the room's gas, as for a flame (combustion.ts). */
  getMaxStableDt(state: SimulationState): number {
    const through = new Map<string, number>();
    for (const conn of state.convectionConnections) {
      if (!state.thermalNodes.get(conn.thermalNodeId)?.recombiner) continue;
      through.set(conn.flowNodeId, (through.get(conn.flowNodeId) ?? 0) + readingOf(state, conn).flow);
    }
    let dt = Infinity;
    for (const [id, Q] of through) {
      const node = state.flowNodes.get(id)!;
      if (Q > 0) dt = Math.min(dt, 0.3 * nodeGasVolume(node) / Q);
    }
    return dt;
  }
}
