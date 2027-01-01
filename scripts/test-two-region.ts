/**
 * The two-region vessel on its own (src/simulation/two-region.ts; for one in a
 * plant see test-layered-vessel.ts): squeezed by an insurge, emptied, filled
 * solid and drained, and stirred from not at all to thoroughly.
 *
 * Usage: npx tsx scripts/test-two-region.ts
 */
import { WATER } from '../src/simulation/coolant';
import { test, assert, assertBetween, report } from './lib/sim-harness';
import { Rig, type Ports } from './lib/two-region-vessel';
import { saturatedSteam, saturatedWater, type Stuff, type Vessel } from '../src/simulation/two-region';
import { solveMixtureState } from '../src/simulation/mixture-properties';
import { createGasComposition, mixtureEnergy } from '../src/simulation/gas-properties';
import { saturatedLiquidEnthalpy, saturationPressure, saturationTemperature } from '../src/simulation/water-properties';

const V = 51, AREA = 3.7, T0 = saturationTemperature(155e5);
const surge = { W: 130, h: saturatedLiquidEnthalpy(saturationPressure(563)) };
const pressurizer = (ports: (t: number, v: Vessel) => Ports, tol?: number): Rig =>
  new Rig(V, AREA, saturatedWater(28, T0), saturatedSteam(V - 28, T0), ports, tol);
const single = (r: Rig): number => solveMixtureState(r.mass, r.energy, r.volume, undefined, 600, WATER).pressure;
function booksClose(r: Rig, m0: number, U0: number): void {
  assert(Math.abs(r.mass - m0 - r.net.m) < 1e-10 * m0, `mass off by ${r.mass - m0 - r.net.m} kg`);
  assert(Math.abs(r.energy - U0 - r.net.U) < 1e-10 * U0, `energy off by ${r.energy - U0 - r.net.U} J`);
}

test('an insurge squeezes the steam as if it were alone', () => {
  const r = pressurizer(() => ({ floorIn: surge })).run(30);
  const s: Stuff = saturatedSteam(V - 28, T0), n = 2000, d = (r.v.upper.V - (V - 28)) / n;
  let U = s.U, room = V - 28;
  const P = (e: number, x: number): number => solveMixtureState(s.m, e, x, undefined, 620, WATER).pressure;
  for (let i = 0; i < n; i++) { U -= P(U - P(U, room) * d / 2, room + d / 2) * d; room += d; }
  assertBetween(r.v.P / P(U, room), 0.999, 1.001, 'pressure over that of the steam squeezed on its own');
  assert(r.v.P > 185e5 && single(r) < 155e5, `${r.v.P} Pa, and one node ${single(r)} Pa`);
});

test('an outsurge from saturation is what equilibrium makes it', () => {
  const r = pressurizer(() => ({ floorOut: 0.2 })).run(30);
  assertBetween(r.v.P / single(r), 0.999, 1.001, 'pressure over one node\'s');
});

test('stirred harder and harder it goes over into one node', () => {
  const off = [0, 0.01, 0.1, 1, 100].map(stirring => {
    const r = pressurizer(() => ({ stirring, floorIn: surge })).run(30);
    return r.v.P / single(r) - 1;
  });
  for (let i = 1; i < off.length; i++) assert(off[i] <= off[i - 1] + 1e-5, `further from one node with more stirring: ${off}`);
  assert(off[4] < 1e-4, `thoroughly stirred it is ${off[4]} off one node`);
});

for (const stirring of [0, 0.1, 3]) {
  test(`filled solid, drained and left to flash, stirred at ${stirring} m3/s`, () => {
    const r = pressurizer((t, v) => ({
      stirring,
      ...(t < 250 ? { floorIn: surge, roofOut: Math.max(0, (v.P - 165e5) / 5e5) * 0.2 } : t < 900 ? { floorOut: 0.1 } : {}),
    }));
    const m0 = r.mass, U0 = r.energy;
    r.run(250);
    assert(r.v.upper.m === 0 && r.v.lower.V === V, `not solid: ${r}`);
    let P = r.v.P;
    r.run(900, x => { assert(x.v.P < P * 1.01, `pressure rose while draining, ${P} to ${x.v.P} Pa: ${x}`); P = x.v.P; });
    assert(r.v.upper.V > 0.95 * V, `not drained: ${r}`);
    r.run(1000);
    booksClose(r, m0, U0);
    assert(r.steps < 3000, `${r.steps} steps`);
  });
}

test('nitrogen over an accumulator expands as gas on its own does', () => {
  const N = createGasComposition({ N2: 1 }), n = 41e5 * 11 / (8.31446 * 306);
  const r = new Rig(40, 7, { m: 29 * 994, U: 29 * 994 * 137e3 }, { m: 0.3, U: 0.3 * 2.42e6 + n * mixtureEnergy(N, 306), gas: createGasComposition({ N2: n }) },
    () => ({ floorOut: 0.3 }));
  const P0 = r.v.P, V0 = r.v.upper.V;
  r.run(60);
  assertBetween(Math.log(P0 / r.v.P) / Math.log(r.v.upper.V / V0), 1.37, 1.42, 'exponent');
});

report('Two Regions');
