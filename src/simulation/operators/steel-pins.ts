/**
 * Fuel pins with steel cladding, as they stand in lead: what becomes of them hot.
 *
 * The gas made in a pin stays in it. Hot steel under that pressure creeps, and
 * splits when its life is used up (Larson and Miller, with the constants the
 * vessel's own steel has). 50 bar, as late in a pin's life, in cladding a tenth
 * of its radius thick lasts months at 950 K, 9 hours at 1100 and 5 seconds at 1400.
 * Pins differ, so they do not all go at once. Each then lets out what had gathered in its gap.
 *
 * There it ends. What molten steel and fuel do in a pool of metal heavier than
 * they are is not modelled, and the run stops when either melts.
 *
 * LEFT OUT: lead eating the steel, which it does above about 820 K unless there is
 * the right trace of oxygen in it; swelling and blocking; fuel washed out of split pins.
 */
import type { SimulationState, ThermalNode } from '../types';
import { LiquidsMeet } from '../coolant';
import { MATERIALS } from '../materials';
import { erfc } from '../triso';
import { creepLife } from './lower-head';
import { GAP_SHARE, GAP_TIME } from './rod-burst';

/** Pa at 620 K, of the gas in a pin late in its life. */
export const STEEL_PIN_PRESSURE = 5e6;
const PIN_REFERENCE_K = 620, STEEL = 'stainless-304';
/** How far pins' lives differ, in powers of ten (a choice). */
const SPREAD = 0.3;
/** Share of the pins split that is worth a word. */
const SAID = 0.01;

/** s that steel cladding lasts at `T` K, its gas at `inside` Pa and the coolant at `outside`. */
export function steelPinLife(T: number, inside: number, outside: number, diameter: number, thickness: number): number {
  const hoop = (inside - outside) * (diameter - thickness) / (2 * thickness);
  return hoop > 0 ? creepLife(hoop / (MATERIALS[STEEL].ultimateMPa * 1e6), T) : Infinity;
}

/** Carry one length of pins on by `dt`. `fuel.rodBundle` is the caller's to change. */
export function ageSteelPins(state: SimulationState, fuel: ThermalNode, clad: ThermalNode, dt: number): void {
  const b = fuel.rodBundle!, node = state.flowNodes.get(b.flowNodeId);
  if (!node) throw new Error(`[SteelPins] core '${b.coreId}' has no flow node '${b.flowNodeId}'.`);
  for (const [n, what] of [[clad, 'cladding'], [fuel, 'fuel']] as const) {
    if (n.meltingPoint !== undefined && n.temperature > n.meltingPoint) {
      throw new LiquidsMeet(`[SteelPins] The ${what} of '${b.coreId}' is melting, at ${(n.temperature - 273.15).toFixed(0)} °C. ` +
        `What molten ${what} does in ${node.fluid.coolant} is not modelled, so the run stops here.`);
    }
  }
  const aged = b.damage + dt / steelPinLife(clad.temperature, b.pinPressure * clad.temperature / PIN_REFERENCE_K, node.fluid.pressure, b.rodDiameter, b.cladThickness);
  const burst = aged > 0 ? Math.max(b.burst, 0.5 * erfc(-Math.log10(aged) / (SPREAD * Math.SQRT2))) : b.burst;
  if (burst > SAID && b.burst <= SAID) {
    (state.pendingEvents ??= []).push({ type: 'liquid-limit', message: `Fuel pins are splitting, with their cladding at ${(clad.temperature - 273.15).toFixed(0)} °C.` });
  }
  fuel.rodBundle = { ...b, damage: aged, burst, gapOwed: b.gapOwed + (burst - b.burst) * GAP_SHARE - b.gapOwed * dt / GAP_TIME };
}
