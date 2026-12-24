/**
 * How fast the phases of a two-phase node settle apart (calculateSeparation).
 *
 * Bubbles rise through water at about 0.25 m/s and drops fall through air at
 * several m/s. The model has one law for both, on the density of what is round
 * the particle; when it used the liquid's density everywhere, a blowdown's
 * water hung in the containment atmosphere instead of raining out.
 *
 * Run: npx tsx scripts/test-phase-settling.ts
 */
import { test, assert, assertBetween, report } from './lib/sim-harness';
import type { FlowNode } from '../src/simulation/types';
import { calculateSeparation } from '../src/simulation/operators/connection-hydraulics';
import { saturatedLiquidDensity, saturatedVaporDensity, saturationPressure } from '../src/simulation/water-properties';
import { emptyGasComposition } from '../src/simulation/gas-properties';

const HEIGHT = 10, VOLUME = 1000;

/** A node at saturation: `liquid` of its volume is water, the rest steam plus any gas. */
function node(T: number, liquid: number, gas: { N2?: number } = {}): FlowNode {
  const mL = saturatedLiquidDensity(T) * VOLUME * liquid;
  const mV = saturatedVaporDensity(T) * VOLUME * (1 - liquid);
  return {
    id: 'n', label: 'n', volume: VOLUME, height: HEIGHT, elevation: 0,
    hydraulicDiameter: 1, flowArea: 1,
    fluid: {
      temperature: T, pressure: saturationPressure(T), phase: 'two-phase',
      mass: mL + mV, quality: mV / (mL + mV), internalEnergy: 0,
      ncg: { ...emptyGasComposition(), ...gas }, gasVolume: VOLUME * (1 - liquid),
    },
  } as unknown as FlowNode;
}

/**
 * The drift speed behind a separation. The flow is small enough that vapour
 * churning the surface contributes nothing, so sep = L/(L + h), L = u M/mdot.
 */
function driftSpeed(n: FlowNode): number {
  const mdot = n.fluid.mass / 100;  // a residence time of 100 s

  const sep = calculateSeparation(n, mdot);
  return sep / (1 - sep) * HEIGHT / 100;
}

/** Moles of nitrogen that make `bar` of partial pressure over the gas space. */
const n2 = (bar: number, T: number, liquid: number) => bar * 1e5 * VOLUME * (1 - liquid) / (8.314 * T);

test('A few bubbles in water rise at the speed of a bubble', () => {
  assertBetween(driftSpeed(node(373.15, 0.999)), 0.22, 0.27, 'bubble rise speed at 1 atm (m/s)');
});

test('A little water in a building full of air falls at the speed of rain', () => {
  const T = 312;
  assertBetween(driftSpeed(node(T, 3e-4, { N2: n2(1, T, 3e-4) })), 5, 9, 'drop fall speed in air (m/s)');
});

test('Drops fall slower through dense gas than through thin gas', () => {
  const T = 312, thin = driftSpeed(node(T, 1e-4, { N2: n2(1, T, 1e-4) }));
  const dense = driftSpeed(node(T, 1e-4, { N2: n2(40, T, 1e-4) }));
  // Terminal speed goes as one over the root of the gas's density
  assertBetween(thin / dense, 4.5, 7, 'fall speed at 1 bar over that at 40 bar');
});

test('Settling speeds up smoothly as a node empties, with no void at which it jumps', () => {
  let last = driftSpeed(node(373.15, 0.999));
  for (let i = 1; i <= 400; i++) {
    const liquid = 0.999 * Math.pow(1e-4, i / 400);
    const u = driftSpeed(node(373.15, liquid));
    assert(u > last, `drift should rise as liquid falls to ${liquid.toExponential(2)}: ${last} -> ${u} m/s`);
    assert(u / last < 1.03, `drift jumped ${last} -> ${u} m/s at liquid fraction ${liquid.toExponential(2)}`);
    last = u;
  }
});

test('Near the critical point nothing settles', () => {
  const far = driftSpeed(node(600, 0.5)), near = driftSpeed(node(646.5, 0.5));
  assert(near < 0.35 * far, `drift should vanish towards the critical point: ${far} m/s at 600 K, ${near} m/s at 646.5 K`);
});

report('Phase settling');
