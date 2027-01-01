/**
 * Critical flow of steam, water and wet mixtures (critical-flow.ts).
 *
 * Checked against things it was not built from: the peak of rho sqrt(2 dh)
 * along an expansion integrated as dh = v dP on the property surface (no
 * entropy anywhere in it), Napier's rule for steam nozzles, the closed form
 * for helium, and Bernoulli for water that stays water. Then that it has no
 * jumps, and that a hole in a vessel passes it.
 *
 * Usage: npx tsx scripts/test-critical-flow.ts
 */
import { WATER } from '../src/simulation/coolant';
import { buildSim, run, test, assert, assertBetween, report } from './lib/sim-harness';
import { criticalFlow, type Stream } from '../src/simulation/critical-flow';
import { stateAtPh } from '../src/simulation/turbine-expansion';
import {
  saturatedLiquidDensity, saturatedLiquidEnthalpy, saturatedVaporDensity, saturatedVaporEnthalpy, saturationPressure,
  saturationTemperature,
} from '../src/simulation/water-properties';
import type { Connection, PlantComponent } from '../src/types';

const wet = (P: number, x: number, P0 = P): Stream => {
  const T = saturationTemperature(P);
  return {
    coolant: WATER, P0, P, T, rho: 1 / ((1 - x) / saturatedLiquidDensity(T) + x / saturatedVaporDensity(T)),
    water: 1 - x, gas: 0, gasMolesPerKg: 0, gasCp: 0, gamma: 1.2,
  };
};
const flux = (s: Stream): number => criticalFlow(s).G;

/** The peak by marching h down the isentrope, dh = v dP. */
function marched(P0: number, x: number): number {
  const h0 = (1 - x) * saturatedLiquidEnthalpy(P0) + x * saturatedVaporEnthalpy(P0);
  let P = P0, h = h0, v = stateAtPh(P0, h0).v, best = 0;
  while (P > 0.3 * P0) {
    const next = P * 0.998, dP = next - P;
    const hNext = h + 0.5 * (v + stateAtPh(next, h + v * dP).v) * dP;
    P = next; h = hNext; v = stateAtPh(P, h).v;
    best = Math.max(best, Math.sqrt(2 * (h0 - h)) / v);
  }
  return best;
}

test('Wet and saturated water agree with the expansion marched on the tables', () => {
  for (const bar of [5, 70, 150]) {
    for (const x of [0.02, 0.1, 0.4, 0.9]) {
      const G = flux(wet(bar * 1e5, x)), ref = marched(bar * 1e5, x);
      assertBetween(G / ref, 0.98, 1.02, `${bar} bar x=${x}: ${G.toFixed(0)} against ${ref.toFixed(0)} kg/m2s`);
    }
  }
});

test('Dry saturated steam follows Napier', () => {
  // W[lb/s] = P[psia] A[in2] / 70: G = P / 70 in SI, times 14.24
  for (const bar of [10, 35, 70]) {
    const napier = bar * 1e5 / 6894.76 / 70 * 0.45359 / 6.4516e-4;
    assertBetween(flux(wet(bar * 1e5, 1)) / napier, 0.93, 1.05, `${bar} bar`);
  }
});

test('Helium has its closed form, and cold water Bernoulli down to where it boils', () => {
  const g = 5 / 3, P0 = 6e6, T = 620, rho = P0 * 0.0040026 / (8.31446 * T);
  const he = criticalFlow({ coolant: WATER, P0, P: P0, T, rho, water: 0, gas: 1, gasMolesPerKg: 1 / 0.0040026, gasCp: 20.786, gamma: g });
  assertBetween(he.G / (0.5625 * rho * Math.sqrt(g * P0 / rho)), 0.9999, 1.0001, 'helium flux');
  const T20 = 293.15, d = saturatedLiquidDensity(T20);
  const cold: Stream = { ...wet(1e5, 0), P0: 1e6, P: 1e6, T: T20, rho: d, water: 1 };
  assertBetween(flux(cold) / Math.sqrt(2 * d * (1e6 - saturationPressure(T20))), 0.999, 1.001, 'cold water flux');
});

test('No jump anywhere from water to wet to dry steam, or as gas mixes in', () => {
  const near = (a: number, b: number, what: string): void =>
    assert(Math.abs(a / b - 1) < 0.01, `${what}: ${a.toFixed(1)} against ${b.toFixed(1)} kg/m2s`);
  for (const bar of [0.05, 1, 70, 155]) {
    const P = bar * 1e5;
    near(flux(wet(P, 1e-7)), flux(wet(P, 0)), `${bar} bar, the first steam`);
    near(flux(wet(P, 1 - 1e-7)), flux(wet(P, 1)), `${bar} bar, the last water`);
    near(flux({ ...wet(P, 1), T: saturationTemperature(P) + 0.01 }), flux(wet(P, 1)), `${bar} bar, just superheated`);
    near(flux(wet(P, 0, P * (1 + 1e-7))), flux(wet(P, 0)), `${bar} bar, just subcooled`);
    // (A flooded vessel keeps 1e-8 mol of the air it once held)
    for (const x of [1, 0.5, 1e-3]) {
      for (const gas of [1e-18, 1e-12, 1e-6]) {
        near(flux({ ...wet(P, x), gas, gasMolesPerKg: 1 / 0.02896, gasCp: 29.2 }), flux(wet(P, x)), `${bar} bar x=${x}, ${gas} of gas`);
      }
    }
    let last = flux(wet(P, 0));
    for (let i = 1; i <= 400; i++) {
      const G = flux(wet(P, (i / 400) ** 3));
      assert(G < last * 1.001 && G > last * 0.8, `${bar} bar: ${last.toFixed(1)} then ${G.toFixed(1)} at x=${(i / 400) ** 3}`);
      last = G;
    }
  }
  // Air with more and more steam in it, through where the throat starts to condense some
  const T = 350, gamma = 1.39;
  let last = 0;
  for (let i = 0; i <= 400; i++) {
    const Ps = saturationPressure(T) * i / 400, Pa = 3e5 - Ps;
    const a = Pa / (8.31446 * T) * 0.02896, s = Ps / (8.31446 * T) * 0.018015;
    const G = flux({ coolant: WATER, P0: 3e5, P: 3e5, T, rho: a + s, water: 0, gas: a / (a + s), gasMolesPerKg: 1 / 0.02896, gasCp: 29.2, gamma });
    if (i > 0) assert(Math.abs(G / last - 1) < 0.01, `humid air: ${last.toFixed(1)} then ${G.toFixed(1)} at ${i / 4}% humidity`);
    last = G;
  }
});

const vessel = (id: string, volume: number, pressure: number, fill: number): [string, PlantComponent] => {
  const height = 10, width = 2 * Math.sqrt(volume / (Math.PI * height));
  return [id, {
    id, type: 'tank', label: id, position: { x: 0, y: 0 }, rotation: 0, elevation: 0, pressureRating: 500,
    width, height, wallThickness: 0.1, fillLevel: fill,
    ports: [
      { id: `${id}-top`, position: { x: 0, y: -height / 2 }, direction: 'both' },
      { id: `${id}-bottom`, position: { x: 0, y: height / 2 }, direction: 'both' },
    ],
    fluid: {
      temperature: saturationTemperature(pressure), pressure, phase: fill > 0 ? 'two-phase' : 'vapor',
      quality: fill > 0 ? 0.01 : 1, flowRate: 0,
    },
  } as unknown as PlantComponent];
};

test('A hole in a boiling vessel passes the critical flux of what it draws', () => {
  for (const [z, x, what] of [[1, 0, 'under water'], [9.5, 1, 'in the steam']] as const) {
    const area = 1e-3;
    const sim = buildSim([vessel('hp', 100, 7e6, 0.6), vessel('dump', 5000, 1e5, 0)], [{
      fromComponentId: 'hp', fromPortId: 'hp-top', toComponentId: 'dump', toPortId: 'dump-top',
      flowArea: area, length: 0.3, resistanceCoeff: 0.5, fromElevation: z, toElevation: z, breakDischargeCoeff: 1,
    } as Connection]);
    run(sim, 1);
    const P = sim.state.flowNodes.get('hp')!.fluid.pressure;
    const head = x === 0 ? saturatedLiquidDensity(saturationTemperature(P)) * 9.81 * 5 : 0;
    const flow = sim.state.flowConnections.find(c => c.id === 'flow-hp-dump')!;
    assertBetween(flow.massFlowRate / (area * flux(wet(P, x, P + head))), 0.97, 1.03, `${what}: ${flow.massFlowRate.toFixed(2)} kg/s`);
    assert(flow.isChoked === true, `${what}: not marked as choked`);
  }
});

report('Critical Flow');
