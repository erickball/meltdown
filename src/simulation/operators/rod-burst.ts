/**
 * Cladding swelling and bursting under the gas inside it.
 *
 * A rod holds helium and fission gas. While the coolant is at pressure that is
 * held in; once it is not, hot cladding swells and bursts. The temperature that
 * happens at is NUREG-0630's, for slow heating (its constants are from memory):
 *
 *   T = 3960 - 20.4 s - 8.51e6 s / (100 + 2790 s)     C, s the hoop stress in kpsi
 *
 * Rods differ, in burnup and in heat: the part burst is a normal distribution
 * 40 K wide about that (a choice). Cladding that is more than 17% oxide (the
 * limit of 10 CFR 50.46) is too brittle to swell: it cracks.
 *
 * What it does: the gas in the gap comes out, 5% of what the core holds
 * (NUREG-1465), and swollen rods stand in the way of the flow. The blockage is
 * taken as 60% of the passage, all rods at one height, and costs the pressure of
 * that much narrowing suddenly widening again.
 *
 * LEFT OUT: that cladding thins and is attacked from inside where it burst;
 * fuel pieces sliding down into the swelling; spent-fuel racks.
 */
import type { FlowNode, ThermalNode } from '../types';
import { erfc } from '../triso';

/** The gas in rods at 620 K, over the pressure their reactor is rated for: some 100 bar in a PWR, a little under the coolant. */
export const PIN_PRESSURE_SHARE = 0.58;
const PIN_REFERENCE_K = 620;
const SPREAD = 40, BRITTLE = 0.17;
const BLOCKED = 0.6;
/** Velocity heads (of the open bundle) a whole core of swollen rods costs. */
export const BALLOON_LOSS = (BLOCKED / (1 - BLOCKED)) ** 2;
export const GAP_SHARE = 0.05;
/** How long a burst rod takes to let its gas out (s). A choice: rods empty in seconds to minutes. */
export const GAP_TIME = 60;

/** K at which cladding under this hoop stress (Pa) bursts. */
export function burstTemperature(hoop: number): number {
  const s = hoop / 6.895e6;
  return 273.15 + 3960 - 20.4 * s - 8.51e6 * s / (100 + 2790 * s);
}

/** Carry a core's burst rods on by `dt`. */
export function burstRods(b: NonNullable<ThermalNode['rodBundle']>, clad: ThermalNode, node: FlowNode, down: number, dt: number): void {
  const over = b.pinPressure * clad.temperature / PIN_REFERENCE_K - node.fluid.pressure;
  const hoop = over * (b.rodDiameter - b.cladThickness) / (2 * b.cladThickness);
  const now = hoop > 0 ? 0.5 * erfc((burstTemperature(hoop) - clad.temperature) / (SPREAD * Math.SQRT2)) : 0;
  // (rods that come down let go of theirs too)
  const burst = Math.max(b.burst, now, down), more = burst - b.burst;
  if (now > b.burst && (clad.oxidation?.oxidizedFraction ?? 0) < BRITTLE) b.ballooned += now - b.burst;
  b.gapOwed += more * GAP_SHARE - b.gapOwed * dt / GAP_TIME;
  b.burst = burst;
}
