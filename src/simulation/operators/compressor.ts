/**
 * Gas compressors.
 *
 * A pump and a compressor are the same machine to Euler's equation: the
 * impeller does so many J on each kilogram, g*H, whatever the fluid is. They
 * part over what that work buys. A liquid's volume does not change, so the
 * pressure rises by rho*g*H; a gas shrinks as it is squeezed, so each kilogram
 * takes less room and the same work goes further. At constant entropy
 *
 *     P2/P1 = (1 + k w rho1/P1)^(1/k),    k = (gamma - 1)/gamma
 *
 * which is rho*g*H again when w is small (a circulator, 1.02:1) and half as
 * much again at 3:1.
 *
 * The other difference is what sets the flow. The blades see a VELOCITY, so a
 * compressor's curve is in volume flow at its inlet. A closed gas cycle is
 * loaded by letting gas out of it: at half the pressure it passes half the
 * mass at the same pressure ratio, which a curve in kg/s cannot do.
 *
 *     w = g H_rated (1.25 s^2 - 0.25 phi^2),   phi = (mdot/rho1) / (mdot_r/rho_r)
 *
 * is the pumps' own head curve (pump-curve.ts), read at the volume flow.
 *
 * SHAFT POWER is the work on the gas that goes through plus the machine's
 * losses, which go as the density and the cube of speed and make up its
 * efficiency at the rated point. All of it ends up in the gas. Past runout
 * (w < 0) the blading is only an obstruction: the pressure it costs is
 * throttled away and gives the shaft nothing back.
 *
 * LEFT OUT: surge. A real machine stalls below about two thirds of its rated
 * flow at speed and its pressure rise collapses in a violent cycle. This curve
 * falls steadily from shutoff, so it is stable all the way.
 * `flowCoefficient` in the duty is what a surge margin is read from.
 */

import { nodeGasVolume } from '../mixture-properties';
import { steamNcgGamma, emptyGasComposition } from '../gas-properties';
import type { FlowConnection, FlowNode, PumpState, SimulationState } from '../types';
import { drawAtEnd } from './connection-hydraulics';
import { coastingRate, pumpDischargeFlow, pumpDischargePaths, REVERSE_LOSS } from './pump-curve';

const G = 9.81;
const M_WATER = 0.018015;

export interface CompressorHead {
  /** Pressure rise at this flow, Pa. */
  dP: number;
  /** The rise as shutoff - quad * mdot^2, tangent to the true one at this flow. */
  shutoff: number;
  quad: number;
  /** What it costs gas blown back through it, Pa per (kg/s)^2, as for a pump. */
  reverseQuad: number;
  /** Work on each kilogram at constant entropy, J/kg (negative past runout). */
  work: number;
  /** Inlet volume flow over rated, at the present speed: 1 is the design point. */
  flowCoefficient: number;
}

/** The compressor's pressure rise on `rho1` drawn from its casing `node`. */
export function compressorHead(
  pump: PumpState, node: FlowNode, rho1: number, massFlow: number,
): CompressorHead {
  const rated = pump.ratedInletDensity;
  if (!(rated! > 0) || !(pump.ratedFlow > 0) || !(rho1 > 0)) {
    throw new Error(
      `[Compressor] '${pump.id}' has rated flow ${pump.ratedFlow} kg/s at ${rated} kg/m3 and draws at ` +
      `${rho1} kg/m3: its curve is in volume flow and needs all three.`);
  }
  const s = pump.effectiveSpeed, gH = pump.ratedHead * G;
  const x = Math.max(0, massFlow) ** 2;
  const perX = 0.25 * gH * (rated! / (rho1 * pump.ratedFlow)) ** 2;
  const work = 1.25 * gH * s * s - perX * x;

  // d(dP)/dw is the density the work is being done at. Only the gas in the
  // casing is squeezed; any water in it is just lifted.
  let dP = rho1 * work, slope = rho1;
  const dry = Math.min(1, Math.max(0, nodeGasVolume(node) / node.volume));
  if (work > 0 && dry > 0) {
    const P1 = node.fluid.pressure, ncg = node.fluid.ncg ?? emptyGasComposition();
    const steam = node.fluid.phase === 'liquid' ? 0
      : node.fluid.mass * (node.fluid.phase === 'vapor' ? 1 : node.fluid.quality) / M_WATER;
    const gamma = steamNcgGamma(ncg, steam, node.fluid.temperature);
    const k = (gamma - 1) / gamma;
    const base = 1 + k * work * rho1 / P1;
    dP += dry * (P1 * (Math.pow(base, 1 / k) - 1) - rho1 * work);
    slope += dry * rho1 * (Math.pow(base, 1 / k - 1) - 1);
  }
  const quad = slope * perX;
  return {
    dP, quad, shutoff: dP + quad * x, work,
    // (perX is a quarter of the rated head over the rated flow squared)
    reverseQuad: REVERSE_LOSS * 4 * rho1 * perX,
    flowCoefficient: s > 0 ? Math.max(0, massFlow) * rated! / (rho1 * pump.ratedFlow * s) : 0,
  };
}

export interface CompressorDuty extends CompressorHead {
  /** Taken off the shaft, W; all of it goes into the gas. */
  shaftPower: number;
  massFlow: number;
  /** The line the head drives. */
  discharge: FlowConnection;
}

/** What a compressor is doing right now, or undefined if nothing is piped to it. */
export function compressorDuty(state: SimulationState, pump: PumpState): CompressorDuty | undefined {
  const discharge = state.flowConnections.find(c => c.id === pumpDischargePaths(pump)[0]);
  const node = discharge && state.flowNodes.get(discharge.fromNodeId);
  if (!discharge || !node) return undefined;
  const massFlow = pumpDischargeFlow(pump, state.flowConnections);
  // The same draw the momentum equation prices the head on
  const turnover = Math.max(pump.effectiveSpeed * pump.ratedFlow, Math.abs(massFlow));
  const rho = drawAtEnd(node, discharge, true, turnover).rho;
  const head = compressorHead(pump, node, rho, massFlow);
  const losses = (1 / pump.efficiency - 1) * pump.ratedFlow * G * pump.ratedHead
    * (rho / pump.ratedInletDensity!) * pump.effectiveSpeed ** 3;
  return {
    ...head, massFlow, discharge,
    shaftPower: Math.max(0, massFlow) * Math.max(0, head.work) + losses,
  };
}

/** coastingRate (1/s) for a compressor or a pump: the gas in a compressor sets
 *  its torque by how dense it is and how much VOLUME goes through. */
export function rotorCoastingRate(state: SimulationState, pump: PumpState): number {
  const flow = pumpDischargeFlow(pump, state.flowConnections);
  if (pump.pumpType !== 'compressor') return coastingRate(pump, flow);
  const duty = pump.effectiveSpeed > 0 ? compressorDuty(state, pump) : undefined;
  const ratedPower = pump.ratedFlow * G * pump.ratedHead / pump.efficiency;
  return coastingRate(pump, flow, duty ? duty.shaftPower / (ratedPower * pump.effectiveSpeed) : 0);
}

/** Compressors bolted to this turbine's shaft. */
export function shaftCompressors(state: SimulationState, turbineId: string): PumpState[] {
  return [...state.components.pumps.values()].filter(p => p.shaftTurbineId === turbineId);
}
