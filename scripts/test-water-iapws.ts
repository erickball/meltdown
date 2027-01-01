/**
 * The game's water against the international steam tables (IAPWS-95): density,
 * energy, heat capacity, stiffness and how the pressure answers heat, for water,
 * steam and saturation, over the range plants run in. The reference is
 * lib/water-reference.json; build-water-reference.py makes it.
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

test('steam boiled dry warms as it is heated, at every density', () => {
  // Across the saturated-vapour line at a fixed volume. The grid once began 20
  // kJ/kg above the line, and the steam just past it read 0.6 K colder than the
  // mixture just short of it.
  for (let v = 0.006; v < 200; v *= 1.01) {
    let wet = 1.5e6, dry = 2.75e6;
    while (dry - wet > 1e-3) {
      const u = (wet + dry) / 2;
      if (Water.calculateState(1, u, v).phase === 'two-phase') wet = u; else dry = u;
    }
    const T = (u: number) => Water.calculateState(1, u, v).temperature;
    // The dome joins the table's rows by chords and the grid by planes, which
    // part by up to 0.008 K between rows
    const step = T(dry) - T(wet);
    assert(Math.abs(step) < 0.01, `at ${v.toPrecision(4)} m3/kg the temperature steps ${step.toFixed(4)} K where the last water goes`);
    for (let u = wet - 5e3; u < wet + 40e3; u += 1e3) {
      assert(T(u + 1e3) > T(u), `at ${v.toPrecision(4)} m3/kg and ${(u / 1e3).toFixed(1)} kJ/kg, 1 kJ/kg more takes ${T(u).toFixed(4)} K to ${T(u + 1e3).toFixed(4)}`);
    }
  }
});

test('water under pressure, as cold as a sea and as hot as a PWR', () => {
  for (const r of ref.water) {
    const what = `water at ${r.T} K and ${r.bar} bar`, s = at(r.rho, r.u), w = Water.liquidAt(r.T, r.bar * 1e5);
    // The pressure rides on a small stretch of the density, so a saturated
    // density a few thousandths of a per cent out is a bar or two
    assert(Math.abs(s.pressure / 1e5 - r.bar) < 1, `${what} reads ${(s.pressure / 1e5).toFixed(2)} bar`);
    assert(Math.abs(s.temperature - r.T) < 0.1, `${what} reads ${s.temperature.toFixed(2)} K`);
    within(`${what}: the density`, w.density / r.rho, 0.0001);
    assert(Math.abs(w.specificEnergy - r.u) < 300, `${what} holds ${((w.specificEnergy - r.u) / 1e3).toFixed(2)} kJ/kg more than the tables'`);
    const back = at(w.density, w.specificEnergy);
    within(`${what}: the pressure it was made at`, back.pressure / r.bar / 1e5, 1e-4);
    assert(Math.abs(back.temperature - r.T) < 0.001, `${what} made at that temperature reads ${back.temperature.toFixed(4)} K`);
    const a = answers(w.density, w.specificEnergy, 'liquid'), slopes = Water.liquidSlopes(w.specificEnergy, 1 / w.density);
    within(`${what}: the stiffness`, a.stiff / r.stiff, 0.001);
    within(`${what}: the pressure per unit of heat`, a.grun / r.grun, 0.04);
    within(`${what}: the heat capacity`, a.cv / r.cv, 0.003);
    within(`${what}: the stiffness the solver is told`, slopes.rhoC2 / r.stiff, 0.005);
    within(`${what}: the pressure per unit of heat the solver is told`, slopes.dPdu / w.density / r.grun, 0.04);
    within(`${what}: the heat capacity the solver is told`, slopes.cv / r.cv, 0.005);
  }
});

report('water against IAPWS');
