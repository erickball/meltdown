/**
 * The game's water against the international steam tables (IAPWS-95): density,
 * energy, heat capacity, stiffness and how the pressure answers heat, for water,
 * steam and saturation, over the range plants run in. The reference is
 * lib/water-reference.json; build-water-reference.py makes it.
 *
 * Pressurized hot water is far off, and that is written down here rather than
 * hidden in a wide limit (SOFT below). The game's water has the temperature of
 * its energy alone, off the saturation line, and carries its pressure as a
 * stretch of the density at that temperature. Real water at 300 C and 155 bar
 * holds less energy than saturated water as hot, so it is a few degrees hotter
 * than the game makes it, and more than twice as stiff. A fix moves these
 * numbers: change them with it.
 *
 *   npx tsx scripts/test-water-iapws.ts   (also part of `npm test`)
 */
import * as fs from 'fs';
import { test, assert, report } from './lib/sim-harness';
import * as Water from '../src/simulation/water-properties';

interface Point { T: number; bar: number; rho: number; u: number; cv: number; stiff: number; grun: number }
interface Saturated { T: number; bar: number; rhoF: number; rhoG: number; hF: number; hG: number; sigma: number; muF: number; kF: number }
const ref = JSON.parse(fs.readFileSync('scripts/lib/water-reference.json', 'utf-8')) as
  { water: Point[]; steam: Point[]; saturation: Saturated[] };

/** A cubic metre holding `rho` kg at `u` J/kg. */
const at = (rho: number, u: number) => Water.calculateState(rho, rho * u, 1);
const within = (what: string, ratio: number, tolerance: number): void =>
  assert(Math.abs(ratio - 1) <= tolerance, `${what} is ${ratio.toFixed(4)} of the tables'`);

/** What the pressure does, by differences: per unit of its mass added at its
 *  own enthalpy (rho c^2), and per J/m3 of heat; and the heat per kelvin. */
function answers(rho: number, u: number, phase: 'liquid' | 'vapor') {
  const s = at(rho, u), share = phase === 'liquid' ? 1e-5 : 3e-4, heat = rho * (phase === 'liquid' ? 40 : 300);
  assert(s.phase === phase, `${rho} kg/m3 at ${(u / 1e3).toFixed(0)} kJ/kg came out ${s.phase}`);
  const more = Water.calculateState(rho * (1 + share), rho * u + share * (rho * u + s.pressure), 1);
  const hotter = Water.calculateState(rho, rho * u + heat, 1);
  return {
    stiff: (more.pressure - s.pressure) / share,
    grun: (hotter.pressure - s.pressure) / heat,
    cv: heat / rho / (hotter.temperature - s.temperature),
  };
}

test('saturation: pressure, densities, latent heat, surface tension', () => {
  for (const r of ref.saturation) {
    const T = r.T;
    within(`${T} K: the pressure`, Water.saturationPressure(T) / r.bar / 1e5, 0.002);
    within(`${T} K: the water's density`, Water.saturatedLiquidDensity(T) / r.rhoF, 0.0005);
    within(`${T} K: the steam's density`, Water.saturatedVaporDensity(T) / r.rhoG, 0.0025);
    within(`${T} K: the heat of vaporization`, Water.heatOfVaporization(T) / (r.hG - r.hF), 0.003);
    within(`${T} K: the surface tension`, Water.surfaceTension(T) / r.sigma, 0.001);
  }
});

test('saturated water: viscosity and conductivity', () => {
  // The viscosity fit runs high toward the critical point: 8% at 590 K, 18% at 620
  for (const r of ref.saturation) {
    within(`${r.T} K: the viscosity`, Water.liquidViscosity(r.T) / r.muF, r.T <= 500 ? 0.01 : r.T <= 590 ? 0.09 : 0.2);
    within(`${r.T} K: the conductivity`, Water.liquidThermalConductivity(r.T) / r.kF, r.T <= 590 ? 0.02 : 0.07);
  }
});

test('steam, from a condenser to a superheater', () => {
  for (const r of ref.steam) {
    const what = `steam at ${r.T} K and ${r.bar} bar`, s = at(r.rho, r.u), a = answers(r.rho, r.u, 'vapor');
    within(`${what}: the pressure`, s.pressure / r.bar / 1e5, 0.001);
    assert(Math.abs(s.temperature - r.T) < 0.5, `${what} reads ${s.temperature.toFixed(2)} K`);
    within(`${what}: the stiffness`, a.stiff / r.stiff, 0.01);
    within(`${what}: the pressure per unit of heat`, a.grun / r.grun, 0.03);
    within(`${what}: the heat capacity`, a.cv / r.cv, 0.04);
  }
});

/** The game's water at the tables' pressure and temperature. */
function water(r: Point): { rho: number; u: number } {
  const u = Water.saturatedLiquidEnergy(r.T);
  let lo = r.rho * 0.97, hi = r.rho * 1.05;
  for (let i = 0; i < 50; i++) {
    const mid = (lo + hi) / 2;
    if (at(mid, u).pressure < r.bar * 1e5) lo = mid; else hi = mid;
  }
  return { rho: (lo + hi) / 2, u };
}

test('water at its temperature and pressure: density and energy', () => {
  for (const r of ref.water) {
    const w = water(r), what = `water at ${r.T} K and ${r.bar} bar`;
    within(`${what}: the density`, w.rho / r.rho, r.bar <= 155 ? 0.003 : 0.025);
    const off = (w.u - r.u) / 1e3;
    assert(off > -0.1 && off < (r.bar <= 155 ? 17 : 45), `${what} holds ${off.toFixed(1)} kJ/kg more than the tables'`);
  }
});

/** Of the tables' value: [K, bar, stiffness, pressure per unit of heat, heat
 *  capacity at constant volume]. */
const SOFT: Array<[number, number, number, number, number]> = [
  [290, 70, 0.972, 0.993, 1.011], [373, 70, 0.873, 0.868, 1.122], [500, 70, 0.666, 0.671, 1.430], [550, 70, 0.585, 0.602, 1.631],
  [290, 155, 0.947, 0.970, 1.018], [373, 155, 0.847, 0.837, 1.125], [500, 155, 0.621, 0.609, 1.432], [550, 155, 0.511, 0.498, 1.636],
  [573, 155, 0.453, 0.445, 1.775], [600, 155, 0.384, 0.408, 2.026],
];
test('water under pressure is as much too soft as it was', () => {
  for (const [T, bar, stiff, grun, cv] of SOFT) {
    const r = ref.water.find(p => p.T === T && p.bar === bar)!, w = water(r), a = answers(w.rho, w.u, 'liquid');
    for (const [what, is, was] of [['stiffness', a.stiff / r.stiff, stiff], ['pressure per unit of heat', a.grun / r.grun, grun],
      ['heat capacity', a.cv / r.cv, cv]] as const) {
      assert(Math.abs(is - was) < 0.02, `water at ${T} K and ${bar} bar: the ${what} is ${is.toFixed(3)} of the tables', and was ${was}`);
    }
  }
});

report('water against IAPWS');
