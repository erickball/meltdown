/**
 * Centrifugal pump head curve (affinity-law quadratic).
 *
 * Real pumps do not deliver constant head: head falls off with flow and reaches
 * zero at runout. Constant-head pumps are qualitatively wrong - flow is then
 * limited only by pipe friction (typically ~2x rated flow) and startup produces
 * violent inrush transients that water-hammer small downstream nodes.
 *
 *   H(Q, s) = H_rated * (1.25 * s² - 0.25 * (Q / Q_rated)²)
 *
 * - Shutoff head (Q=0, s=1): 1.25 * H_rated (typical centrifugal: 1.2-1.3x)
 * - Rated point (Q=Q_rated, s=1): exactly H_rated
 * - Runout (H=0, s=1): Q = sqrt(5) * Q_rated ≈ 2.24x rated
 * - Affinity laws: head scales with s², flow with s, so the Q² coefficient is
 *   speed-independent and the curve family is self-similar.
 * - Beyond runout the head continues smoothly negative (the pump becomes an
 *   obstruction) - self-limiting with no clamping.
 * - Reverse flow (Q < 0) meets the shutoff head plus a loss of its own,
 *   H_rated * (Q/Q_rated)²: water forced backwards through an impeller, turning
 *   or not. (Homologous pump data put the head at rated reverse flow through a
 *   stopped impeller near the rated head.) A pump is no check valve: enough
 *   pressure on its discharge does drive flow back through it.
 *
 * The curve holds at ANY speed, zero included. A tripped pump keeps the head
 * of the speed it still has, and one at rest is a loss of a quarter of its
 * rated head at rated flow, which is what flow through a standing impeller
 * costs.
 *
 * POSITIVE DISPLACEMENT pumps have another law altogether. Each turn moves the
 * same volume, so flow is set by speed and hardly at all by pressure: what the
 * pressure does is push a little back through the clearances (slip).
 *
 *   Q/Q_rated = (1 + slip) * s - slip * H/H_rated
 *
 * Nothing on the curve limits the head, so such a pump carries a relief valve
 * from its discharge back to its suction, and so does this one: it lifts at
 * PD_RELIEF_SETTING times the rated head and passes the pump's whole delivery
 * PD_RELIEF_ACCUMULATION above that. The flow is a volume, so with gas in the
 * casing the same turn carries less mass.
 *
 * ELECTROMAGNETIC pumps push a liquid metal with a current through it across a
 * magnetic field. The push falls in a straight line as the metal moves, for its
 * motion through the field makes a voltage against the current:
 *
 *   H/H_rated = 1.65 * s² - 0.55 * s * Q/Q_rated - 0.1 * (Q/Q_rated)²
 *
 * with `s` the share of full voltage and frequency and the last term friction in
 * the duct. So no flow has 1.65 times the rated head and no head 2.3 times the
 * rated flow. (That shape is a choice: machines are built with steeper and with
 * flatter ones.) Nothing turns, so nothing coasts: without power the push is gone
 * at once, and what is left is a pipe.
 */
import { type Coolant } from '../coolant';


const g = 9.81; // m/s²

/** Slip of a positive-displacement pump at its rated head, share of rated flow. */
export const PD_SLIP = 0.05;
/** Relief valve on a positive-displacement pump: setting and accumulation, in rated heads. */
export const PD_RELIEF_SETTING = 1.25;
export const PD_RELIEF_ACCUMULATION = 0.125;

/** Loss of reverse flow through an impeller: rated heads at rated flow. */
export const REVERSE_LOSS = 1.0;

/** An electromagnetic pump: rated heads at no flow, lost by moving through the field, and in the duct. */
const EM_PUSH = 1.65, EM_DRAG = 0.55, EM_DUCT = 0.1;
/** s: how soon its field is gone, and is there again. */
export const EM_FIELD_TIME = 0.2;
/** Of an electromagnetic pump whose maker states none: most of the rest heats the metal. */
export const EM_EFFICIENCY = 0.4;

/** Bearing and seal friction, share of rated torque. It is what finally stops a rotor. */
const DRY_FRICTION = 0.01;

interface PumpLike {
  ratedHead: number;      // m
  ratedFlow: number;      // kg/s
  effectiveSpeed: number; // 0-1
  /** A compressor's head is a pump's read at its volume flow: compressor.ts. */
  pumpType?: 'centrifugal' | 'positive' | 'compressor' | 'electromagnetic';
}

/**
 * A pump's pressure rise as a function of the flow Q through it:
 *   dP(Q) = shutoff - lin*Q - quad*max(0,Q)² + reverseQuad*max(0,-Q)²
 */
export interface PumpLaw {
  shutoff: number;      // Pa
  lin: number;          // Pa/(kg/s)
  quad: number;         // Pa/(kg/s)²
  reverseQuad: number;  // Pa/(kg/s)²
}

/** Liquid density a positive-displacement pump's rated flow and head refer to. */
export function pumpRatingDensity(coolant: Coolant, temperature: number, rho: number): number {
  return temperature < coolant.criticalTemperature ? Math.max(rho, coolant.saturatedLiquidDensity(temperature)) : rho;
}

/**
 * The law at the pump's present speed. `rho` is what the pump holds,
 * `rhoLiquid` the liquid it is rated on (positive displacement only), `factor`
 * what the suction leaves of its capability (pumpHeadFactor). A
 * positive-displacement pump's relief valve makes its law two straight pieces;
 * the one that holds at `massFlowRate` is returned.
 */
export function pumpLaw(
  pump: PumpLike, massFlowRate: number, rho: number, rhoLiquid = rho, factor = 1,
): PumpLaw {
  if (!(pump.ratedFlow > 0)) throw new Error(`[Pump] rated flow ${pump.ratedFlow} kg/s is not a flow`);
  const s = pump.effectiveSpeed;
  if (pump.pumpType === 'positive') {
    const dPRated = pump.ratedHead * rhoLiquid * g;
    const perVolume = rhoLiquid / (rho * pump.ratedFlow);   // rated volumes per kg/s of what it holds
    const swept = (1 + PD_SLIP) * s * factor;
    const atRelief = swept - PD_SLIP * PD_RELIEF_SETTING;   // flow left when the relief lifts
    if (massFlowRate * perVolume >= atRelief) {
      return { shutoff: dPRated * swept / PD_SLIP, lin: dPRated * perVolume / PD_SLIP, quad: 0, reverseQuad: 0 };
    }
    return {
      shutoff: dPRated * (PD_RELIEF_SETTING + PD_RELIEF_ACCUMULATION * atRelief),
      lin: dPRated * perVolume * PD_RELIEF_ACCUMULATION, quad: 0, reverseQuad: 0,
    };
  }
  const gH = pump.ratedHead * rho * g;
  const perFlow2 = 1 / (pump.ratedFlow * pump.ratedFlow);
  if (pump.pumpType === 'electromagnetic') {
    return {
      shutoff: EM_PUSH * s * s * gH * factor, lin: EM_DRAG * s * gH * factor / pump.ratedFlow,
      quad: EM_DUCT * gH * perFlow2, reverseQuad: EM_DUCT * gH * perFlow2,
    };
  }
  return {
    shutoff: 1.25 * s * s * gH * factor,
    lin: 0,
    quad: 0.25 * gH * factor * perFlow2,
    reverseQuad: REVERSE_LOSS * gH * perFlow2,
  };
}

/** Pump differential pressure (Pa) at the given flow and pumped-fluid density. */
export function pumpHeadPressure(
  pump: PumpLike, massFlowRate: number, rho: number, rhoLiquid = rho, factor = 1,
): number {
  const law = pumpLaw(pump, massFlowRate, rho, rhoLiquid, factor);
  const back = Math.max(0, -massFlowRate), ahead = Math.max(0, massFlowRate);
  return law.shutoff - law.lin * massFlowRate - law.quad * ahead * ahead + law.reverseQuad * back * back;
}

/** Head as a fraction of rated head, at the given flow and the pump's present speed. */
export function pumpHeadFraction(pump: PumpLike, massFlowRate: number): number {
  return pumpHeadPressure(pump, massFlowRate, 1) / (pump.ratedHead * g);
}

/** Head with the discharge shut, as a fraction of rated head. */
export function pumpShutoffFraction(pump: PumpLike): number {
  return pumpHeadFraction(pump, 0);
}

/** Whether the pump's drive is turning it: switched on, supplied and dry. */
export function pumpDriven(pump: { running: boolean; flooded?: boolean; powered?: boolean }): boolean {
  return pump.running && !pump.flooded && pump.powered !== false;
}

/**
 * Torque the fluid takes from the shaft, as a share of rated torque (negative
 * when flow drives the impeller round).
 *
 * Centrifugal: quadratic in speed and flow, like the head. Its three
 * coefficients follow from the losses at shutoff, the rated point, and no net
 * work on the fluid at runout. Reverse flow brakes the wheel.
 * Positive displacement: torque is the pressure it works against, plus losses.
 */
function fluidTorque(pump: PumpLike & { efficiency: number }, massFlowRate: number): number {
  const eta = pump.efficiency;
  const s = pump.effectiveSpeed;
  if (pump.pumpType === 'positive') {
    return s > 0 ? eta * pumpHeadFraction(pump, massFlowRate) + (1 - eta) * s : 0;
  }
  const q = massFlowRate / pump.ratedFlow;
  const c = eta / (Math.sqrt(5) - 1);
  return (1 - eta) * s * s + (eta + c) * s * Math.abs(q) - c * q * Math.abs(q);
}

/**
 * Rate of change of speed (1/s) of a rotor nobody is driving: the fluid and the
 * bearings slow it at a rate set by its inertia. A stream strong enough to
 * overcome the bearings turns it like a windmill.
 */
export function coastingRate(
  pump: PumpLike & { efficiency: number; inertiaTime: number }, massFlowRate: number,
  torque = fluidTorque(pump, massFlowRate),
): number {
  if (pump.pumpType === 'electromagnetic') return -pump.effectiveSpeed / EM_FIELD_TIME;
  if (pump.effectiveSpeed > 0) return -(torque + DRY_FRICTION) / pump.inertiaTime;
  return Math.max(0, -torque - DRY_FRICTION) / pump.inertiaTime;
}

/**
 * Rotating inertia of a pump and its motor, kg·m², from shaft power and speed:
 * Thorley's fits to manufacturers' data (Fluid Transients in Pipeline Systems,
 * 1991), P in kW and N in rpm.
 */
export function pumpRotorInertia(shaftPower: number, rpm: number): number {
  const kW = shaftPower / 1000;
  return 1.5e7 * Math.pow(kW / rpm ** 3, 0.9556) + 118 * Math.pow(kW / rpm, 1.48);
}

/**
 * The time rated torque would take to stop the rotor from rated speed (s):
 * I ω² / P. Coastdown to half speed takes about this long.
 */
export function pumpInertiaTime(
  pump: { ratedFlow: number; ratedHead: number; efficiency: number }, rpm: number, flywheelInertia: number,
): number {
  const power = pump.ratedFlow * g * pump.ratedHead / pump.efficiency;
  const omega = 2 * Math.PI * rpm / 60;
  const time = (pumpRotorInertia(power, rpm) + flywheelInertia) * omega * omega / power;
  if (!(time > 0) || !isFinite(time)) {
    throw new Error(`[Pump] No coastdown time from ${power} W at ${rpm} rpm with a ${flywheelInertia} kg·m² flywheel`);
  }
  return time;
}

interface PumpLines {
  connectedFlowPath: string;
  closedLoop?: boolean;
  ratedFlow?: number;
  effectiveSpeed?: number;
  branchFlowPaths?: string[];
}

/** Every discharge line this pump's head drives, main line first. */
export function pumpDischargePaths(pump: PumpLines): string[] {
  const main = pump.connectedFlowPath ? [pump.connectedFlowPath] : [];
  return pump.branchFlowPaths ? [...main, ...pump.branchFlowPaths] : main;
}

/** Whether this pump's head drives the given connection. */
export function pumpDrives(pump: PumpLines, connId: string): boolean {
  return pump.connectedFlowPath === connId
    || (pump.branchFlowPaths !== undefined && pump.branchFlowPaths.includes(connId));
}

/**
 * Net flow through the impeller (kg/s): the sum over its discharge lines.
 * This, not any one line's flow, is what places the pump on its curve - two
 * lines at 50 kg/s each load it exactly as one line at 100 does.
 */
export function pumpDischargeFlow(
  pump: PumpLines,
  connections: ReadonlyArray<{ id: string; massFlowRate: number }>,
): number {
  if (pump.closedLoop) return pump.ratedFlow! * pump.effectiveSpeed!;
  let total = 0;
  for (const id of pumpDischargePaths(pump)) {
    total += connections.find(c => c.id === id)?.massFlowRate ?? 0;
  }
  return total;
}
