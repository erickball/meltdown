/**
 * The boiling and condensing correlations against published values: worked
 * examples from Incropera & DeWitt (Fundamentals of Heat and Mass Transfer),
 * the textbook formulas on IAPWS properties up to reactor pressure, and
 * Uchida's containment measurements for steam condensing out of air.
 *
 * All three took their latent heat without the work the new steam does making
 * room for itself. That put the boiling crisis 8% low at 1 bar and 12% at 70.
 * Film boiling also took its steam's density at saturation instead of at the film's
 * temperature, 11% high at 1 bar.
 *
 *   npx tsx scripts/test-heat-correlations.ts   (also part of `npm test`)
 */
import * as fs from 'fs';
import { test, assertBetween, report, buildSimFromFile } from './lib/sim-harness';
import { boilingCurve, filmBoilingCoeff, vaporWallHeatTransfer, zuberCriticalHeatFlux } from '../src/simulation/operators/rate-operators';
import { withInventory } from '../src/simulation/operators/flushed-node';
import { emptyGasComposition } from '../src/simulation/gas-properties';
import { saturatedVaporDensity, saturatedVaporEnergy, saturationTemperature } from '../src/simulation/water-properties';
import { rodBundleFactor } from '../src/simulation/factory';
import type { FlowNode } from '../src/simulation/types';

const g = 9.81, SIGMA = 5.67e-8;
interface Saturated { T: number; bar: number; rhoF: number; rhoG: number; hF: number; hG: number; sigma: number; muF: number; kF: number }
interface Film { Tsat: number; bar: number; rho: number; mu: number; k: number; cp: number; rhoF: number; hfg: number }
const ref = JSON.parse(fs.readFileSync('scripts/lib/water-reference.json', 'utf-8')) as { saturation: Saturated[]; film: Film[] };

test('boiling crisis: Zuber, 1 to 200 bar', () => {
  // 1.11 MW/m2 for saturated water at one atmosphere
  assertBetween(zuberCriticalHeatFlux(373.15) / 1e6, 1.09, 1.13, 'at one atmosphere (MW/m2)');
  for (const r of ref.saturation.filter(p => p.T >= 370)) {
    const q = 0.131 * (r.hG - r.hF) * Math.sqrt(r.rhoG) * (r.sigma * g * (r.rhoF - r.rhoG)) ** 0.25;
    assertBetween(zuberCriticalHeatFlux(r.T) / q, 0.99, 1.01, `at ${r.bar.toFixed(0)} bar, of Zuber's`);
  }
  // Cichelli and Bonilla: every liquid peaks near a third of its critical pressure
  const bars = Array.from({ length: 40 }, (_, i) => 5 + 5 * i);
  const flux = bars.map(b => zuberCriticalHeatFlux(saturationTemperature(b * 1e5)));
  assertBetween(bars[flux.indexOf(Math.max(...flux))] / 220.6, 0.28, 0.42, 'the peak, of the critical pressure');
});

test('nucleate boiling: Thom', () => {
  // dT = 22.65 q^0.5 exp(-P / 87 bar), q in MW/m2, well short of the crisis
  for (const bar of [70, 155]) {
    const T = saturationTemperature(bar * 1e5), dT = 0.2 * 22.65 * Math.exp(-bar / 87);
    const q = boilingCurve(T, bar * 1e5, T + dT, 0.01).h_phaseChange * dT / 1e6;
    assertBetween(q / 0.04, 0.95, 1.05, `at ${bar} bar, of Thom's 0.04 MW/m2`);
  }
});

test('the boiling curve peaks at the critical flux, 1 to 200 bar', () => {
  for (const bar of [1, 10, 70, 120, 155, 200]) {
    const T = saturationTemperature(bar * 1e5);
    let peak = 0;
    for (let dT = 0.02; dT < 60; dT += 0.02) peak = Math.max(peak, boilingCurve(T, bar * 1e5, T + dT, 0.01).h_phaseChange * dT);
    assertBetween(peak / zuberCriticalHeatFlux(T), 0.99, 1.01, `at ${bar} bar, of Zuber's`);
  }
});

test('rewetting: a wall is dry past Groeneveld and Stewart, and wets below', () => {
  // T_min 289, 380 and (the way to the critical point) 383 C
  for (const [bar, over] of [[1, 189], [90, 77], [155, 38.7]]) {
    const T = saturationTemperature(bar * 1e5);
    const wetted = (dT: number): number => boilingCurve(T, bar * 1e5, T + dT, 0.01).wettedFraction;
    assertBetween(wetted(1.03 * over), 0, 0, `at ${bar} bar, just past it`);
    assertBetween(wetted(0.7 * over), 0.02, 0.7, `at ${bar} bar, short of it`);
  }
});

test('rod bundles: Presser, on a PWR lattice', () => {
  // P/D 1.33: 0.9217 + 0.1966 - 0.0112
  assertBetween(rodBundleFactor(1.33), 1.105, 1.109, 'over a round tube');
});

test('film boiling: Bromley', () => {
  const radiation = (T: number, wall: number): number => 0.75 * 0.8 * SIGMA * (wall ** 4 - T ** 4) / (wall - T);
  // Incropera's heating element: 6 mm, 255 C, in water at 100 C: 238 W/m2-K by convection
  const T = 373.15, wall = 528.15;
  assertBetween(filmBoilingCoeff(T, wall, 0.006) - radiation(T, wall), 220, 260, 'a 6 mm rod at 255 C (W/m2-K)');
  for (const f of ref.film) {
    const hot = f.Tsat + 300, hfg = f.hfg + 0.4 * f.cp * 300;
    const h = 0.62 * (f.k ** 3 * f.rho * (f.rhoF - f.rho) * g * hfg / (f.mu * 0.01 * 300)) ** 0.25;
    // (The game takes what the film holds over saturation, not cp at its middle: 3% apart at 155 bar)
    assertBetween((filmBoilingCoeff(f.Tsat, hot, 0.01) - radiation(f.Tsat, hot)) / h, 0.99, 1.04, `at ${f.bar} bar, of Bromley's`);
  }
});

const sim = buildSimFromFile('src/presets/pwr.json');
/** 100 m3 of steam, and air with it. */
const space = (T: number, steam: number, air = 0): FlowNode => withInventory({
  id: 'space', label: 'space', volume: 100, height: 5, hydraulicDiameter: 5, flowArea: 20, elevation: 0,
  fluid: { mass: steam, internalEnergy: 0, temperature: T, pressure: 1e5, phase: 'vapor', quality: 1, flowRate: 0 },
} as unknown as FlowNode, steam, steam * saturatedVaporEnergy(T) + air * 717 * T, air > 0
  ? { ...emptyGasComposition(), N2: 0.79 * air / 0.02885, O2: 0.21 * air / 0.02885 } : undefined);

test('condensing pure steam: Nusselt on a vertical plate', () => {
  for (const r of ref.saturation.filter(p => [373.15, 450, 550].includes(p.T))) {
    const node = space(r.T + 0.5, 100 * saturatedVaporDensity(r.T) * 0.998), wall = r.T - 10;
    const h = vaporWallHeatTransfer(node, sim.state, 1, wall).condensation;
    const nusselt = 0.943 * (r.rhoF * (r.rhoF - r.rhoG) * g * (r.hG - r.hF) * r.kF ** 3 / (r.muF * 10)) ** 0.25;
    assertBetween(h / nusselt, 0.95, 1.06, `at ${r.bar.toFixed(1)} bar, of Nusselt's`);
  }
});

// 379 (steam / air)^0.707 W/m2-K, on a plate 0.3 m high. Tagami's fit to the same
// kind of test, 11 + 284 (steam / air), is half of it at one end and a fifth more at the other.
test('condensing steam out of air: Uchida', () => {
  for (const ratio of [0.2, 0.5, 1, 2, 5]) {
    const air = 100, steam = ratio * air;
    let T = 0, lo = 280, hi = 480; // where that much steam is saturated
    for (let i = 0; i < 50; i++) {
      T = (lo + hi) / 2;
      if (saturatedVaporDensity(T) * 100 < steam) lo = T; else hi = T;
    }
    const node = space(T + 1, steam, air);
    const h = vaporWallHeatTransfer(node, sim.state, 0.3, T - 20).total;
    assertBetween(h / (379 * ratio ** 0.707), 0.6, 1.7, `${ratio} kg of steam per kg of air, of Uchida's`);
  }
});

report('heat correlations');
