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

/** A length of some rods: `down` is the part of them that no longer stands there. */
export interface RodLength { b: NonNullable<ThermalNode['rodBundle']>; clad: ThermalNode; node: FlowNode; down: number }

/**
 * Carry burst rods on by `dt`: one set of them, in lengths from the bottom up.
 * The gas is at one pressure all along a rod, and a rod bursts once, where it
 * first can: it swells there, and lets go of what it holds along all of it.
 */
export function burstRods(rods: RodLength[], dt: number): void {
  const total = rods.reduce((s, r) => s + r.b.height, 0);
  const gasT = rods.length === 1 ? rods[0].clad.temperature : rods.reduce((s, r) => s + r.clad.temperature * r.b.height, 0) / total;
  let now = 0, where = rods[0];
  for (const r of rods) {
    const over = r.b.pinPressure * gasT / PIN_REFERENCE_K - r.node.fluid.pressure;
    const hoop = over * (r.b.rodDiameter - r.b.cladThickness) / (2 * r.b.cladThickness);
    const here = hoop > 0 ? 0.5 * erfc((burstTemperature(hoop) - r.clad.temperature) / (SPREAD * Math.SQRT2)) : 0;
    if (here > now) { now = here; where = r; }
  }
  const before = rods[0].b.burst;
  // (rods that come down let go of theirs too)
  const burst = Math.max(before, now, ...rods.map(r => r.down)), more = burst - before;
  if (now > before && (where.clad.oxidation?.oxidizedFraction ?? 0) < BRITTLE) where.b.ballooned += now - before;
  for (const { b } of rods) {
    b.gapOwed += more * GAP_SHARE - b.gapOwed * dt / GAP_TIME;
    b.burst = burst;
  }
}
