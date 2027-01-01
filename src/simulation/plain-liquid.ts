/**
 * Molten salts and heavy metals: liquids that stay far from boiling.
 *
 * Each is a handful of published fits (density, heat capacity, conductivity,
 * viscosity, the speed of sound) and everything else follows from them in
 * closed form, so that energy, pressure and volume agree with one another. The
 * vapour is an ideal gas in equilibrium with the liquid, with one latent heat:
 * the slope of ln P over 1/T. There is next to none of it, and it is here so
 * that a part-full tank is the same kind of node whatever it holds.
 *
 * Boiling these is not modelled, nor is freezing them: below its freezing
 * point there is no state, and the run stops. Ranges and sources are in
 * docs/liquid-metal-and-salt-coolants.md.
 */
import type { Coolant } from './coolant';
import {
  mixtureCp, mixtureViscosity, totalMass, totalMoles, R_GAS, type GasComposition,
} from './gas-properties';
import type { WaterState } from './water-properties';

export interface PlainLiquid {
  id: string;
  name: string;
  /** kg/mol, of its vapour. */
  molarMass: number;
  /** K. */
  freezes: number;
  /** K, the top of the fits; the dome is carried on to here and no further. */
  top: number;
  /** kg/m3: [0] - [1]·T. */
  density: [number, number];
  /** J/kg-K: [0] + [1]·T + [2]·T² + [3]/T². */
  cp: [number, number, number, number];
  /** m/s: [0] - [1]·T. Gives the stiffness, rho·c². */
  sound: [number, number];
  /** Pa: [0]·exp(-[1]/T). */
  vapour: [number, number];
  breaksDown?: Coolant['breaksDown'];
  conductivity(T: number): number;
  viscosity(T: number): number;
  surfaceTension(T: number): number;
}

/** A liquid's vapour, where nothing better is known: a monatomic gas of hard
 *  spheres this wide (m). It is a trace wherever it is used. */
const VAPOUR_DIAMETER = 4.5e-10;
const BOLTZMANN = 1.380649e-23, AVOGADRO = 6.02214076e23;

export function plainLiquid(d: PlainLiquid): Coolant {
  const M = d.molarMass, Rv = R_GAS / M, { freezes: T0, top } = d, [A, B] = d.vapour, latent = B * Rv;
  const [c0, c1, c2, c3] = d.cp;
  const cp = (T: number): number => c0 + c1 * T + c2 * T * T + c3 / (T * T);
  const H = (T: number): number => c0 * T + c1 * T * T / 2 + c2 * T ** 3 / 3 - c3 / T;
  const H0 = H(T0);
  /** Energy from nought at the freezing point, J/kg. */
  const uf = (T: number): number => H(T) - H0;
  const rhof = (T: number): number => d.density[0] - d.density[1] * T;
  const expands = (T: number): number => d.density[1] / rhof(T);
  const P = (T: number): number => A * Math.exp(-B / T);
  const rhog = (T: number): number => P(T) / (Rv * T);
  const ufg = (T: number): number => latent - Rv * T;
  const ug = (T: number): number => uf(T) + ufg(T);
  const cvg = 1.5 * Rv, cpg = 2.5 * Rv;
  const Tsat = (p: number): number => B / Math.log(A / p);
  const K = (T: number): number => rhof(T) * (d.sound[0] - d.sound[1] * T) ** 2;

  /** Temperature of saturated liquid holding u. */
  const Tof = (u: number): number => {
    let T = T0 + u / cp(T0);
    for (let i = 0; i < 30; i++) {
      const step = (uf(T) - u) / cp(T);
      T -= step;
      if (Math.abs(step) < 1e-12 * T) break;
    }
    return T;
  };
  /** K of warming per unit of squeeze with no heat let out. */
  const warming = (T: number): number => expands(T) * K(T) * T / (rhof(T) * cp(T));
  const made = (T: number, p: number, v: number, phase: WaterState['phase'], quality: number, u: number): WaterState =>
    ({ temperature: T, pressure: p, density: 1 / v, phase, quality, iceFraction: 0, specificEnergy: u });

  function calculateState(mass: number, internalEnergy: number, volume: number): WaterState {
    const u = internalEnergy / mass, v = volume / mass;
    if (!(mass > 0) || !(volume > 0) || !isFinite(u)) {
      throw new Error(`[${d.name}] no state for ${mass} kg, ${internalEnergy} J in ${volume} m³`);
    }
    if (u < -1e-6 * cp(T0)) {
      throw new Error(`[${d.name}] colder than its freezing point, ${(T0 - 273.15).toFixed(0)} °C, by ${(-u / cp(T0)).toFixed(2)} K. ` +
        `Freezing ${d.name} is not modelled.`);
    }
    const Ts = u < uf(top) ? Tof(u) : top, vf = 1 / rhof(Ts);
    if (Ts < top && vf >= v) {
      const y = vf / v - 1;
      return made(Ts + warming(Ts) * y, P(Ts) + K(Ts) * y, v, 'liquid', 0, u);
    }
    if (Ts >= top && rhog(top) * v < 1) {
      throw new Error(`[${d.name}] hotter than its properties are known to, ${top} K (${u} J/kg at ${v} m³/kg)`);
    }
    // Where it would be dry: saturated vapour of this volume
    let lo = T0, hi = top;
    for (let i = 0; i < 60; i++) { const T = 0.5 * (lo + hi); if (rhog(T) * v < 1) lo = T; else hi = T; }
    const dry = hi;
    if (u >= ug(dry) || rhog(T0) * v >= 1) {
      const T = Math.max(1, dry + (u - ug(dry)) / cvg);
      return made(T, Rv * T / v, v, 'vapor', 1, u);
    }
    const wet = (T: number): number => (v - 1 / rhof(T)) / (1 / rhog(T) - 1 / rhof(T));
    lo = T0; hi = dry;
    let T = Math.min(hi, Math.max(lo, Ts));
    for (let i = 0; i < 100; i++) {
      const x = wet(T), off = uf(T) + x * ufg(T) - u;
      if (off > 0) hi = T; else lo = T;
      let next = T - off / (cp(T) + x * ufg(T) * (B / (T * T)) - x * Rv);
      if (!(next > lo && next < hi)) next = 0.5 * (lo + hi);
      const moved = Math.abs(next - T);
      T = next;
      if (moved < 1e-13 * T) break;
    }
    return made(T, P(T), v, 'two-phase', wet(T), u);
  }

  const vaporViscosity = (T: number): number =>
    5 / 16 * Math.sqrt(Math.PI * (M / AVOGADRO) * BOLTZMANN * T) / (Math.PI * VAPOUR_DIAMETER ** 2);
  const vaporConductivity = (T: number): number => 15 / 4 * Rv * vaporViscosity(T);

  return {
    id: d.id, name: d.name, molarMass: M,
    criticalTemperature: top, criticalPressure: P(top), triplePoint: T0,
    slopeCentreTop: top - 1, slopeTop: top - 0.5,
    flashing: { from: T0, to: top - 0.5, step: (top - 0.5 - T0) / Math.round((top - 0.5 - T0) / 2) },
    densest: rhof(T0), coldest: T0, oxidises: false, boilingCurve: false,
    ...(d.breaksDown ? { breaksDown: d.breaksDown } : {}),

    calculateState,
    modelMinSpecificEnergy: () => 0,
    modelMinPressure: () => 0,
    minimumSpecificEnergy: () => 0,
    distanceToSaturationLine: (u, v) => {
      const Ts = Tof(u), vf = 1e6 / rhof(Ts);
      return { distance: vf - v * 1e6, v_mLkg: v * 1e6, u_kJkg: u / 1000, P_sat_closest: P(Ts), v_f_closest: vf };
    },
    liquidAt: (T, p) => {
      let Ts = T, y = 0;
      for (let i = 0; i < 20; i++) { y = Math.max(0, (p - P(Ts)) / K(Ts)); Ts = T - warming(Ts) * y; }
      return { specificEnergy: uf(Ts), density: rhof(Ts) * (1 + y) };
    },
    superheatedFromTP: (T, p) => {
      if (!(p < P(T))) return null;
      const Ts = Math.max(T0, Tsat(p));
      return { temperature: T, pressure: p, specificVolume: Rv * T / p, specificEnergy: ug(Ts) + cvg * (T - Ts) };
    },
    energyFromTemperature: (T, phase, x = 0) => phase === 'liquid' ? uf(T) : phase === 'vapor' ? ug(T) : uf(T) + x * ufg(T),

    saturationPressure: P, saturationTemperature: Tsat,
    saturatedLiquidDensity: rhof, saturatedVaporDensity: rhog, saturatedLiquidEnergy: uf, saturatedVaporEnergy: ug,
    latentInternalEnergy: ufg, heatOfVaporization: () => latent,

    liquidSaturationTemperature: Tof,
    liquidOverpressure: (Ts, y) => K(Ts) * y,
    liquidOverpressureRise: (Ts, _y, more) => K(Ts) * more,
    liquidOverpressureSlope: Ts => K(Ts),
    liquidSqueeze: (Ts, over) => over / K(Ts),
    liquidSlopes: (u, v) => {
      const Ts = Tof(u), y = Math.max(0, 1 / rhof(Ts) / v - 1), k = K(Ts), stiffness = (1 + y) * k;
      const dK = (K(Ts + 0.5) - K(Ts - 0.5));
      const dPdu = (P(Ts) * B / Ts ** 2 + k * expands(Ts) * (1 + y) + dK * y) / cp(Ts);
      return { stiffness, rhoC2: stiffness + (P(Ts) + k * y) * v * dPdu, dPdu, cv: cp(Ts) / (1 + warming(Ts) * expands(Ts) * (1 + y)) };
    },
    bulkModulus: T_C => K(T_C + 273.15),

    liquidCv: cp, vaporCv: () => cvg, solidCv: () => cp(T0), liquidSpecificHeat: cp, effectiveSpecificHeat: s => s.phase === 'vapor' ? cvg : cp(s.temperature),
    surfaceTension: d.surfaceTension, liquidViscosity: d.viscosity, liquidThermalConductivity: d.conductivity, liquidThermalExpansivity: expands,

    vaporConductivity, vaporViscosity, vaporCpMolar: () => 2.5 * R_GAS, vaporCp: () => cpg, vaporGamma: () => 5 / 3,
    thinVaporEnergy: T => ug(T0) + cvg * (T - T0),
    mixedGamma: (ncg: GasComposition, n, T) => {
      const g = totalMoles(ncg), c = (g * mixtureCp(ncg, T) + n * 2.5 * R_GAS) / (g + n);
      return c / (c - R_GAS);
    },
    mixedViscosity: (ncg, n, _rho, T) => {
      const g = ncg ? totalMoles(ncg) : 0;
      return g > 0 ? (g * mixtureViscosity(ncg!, T) + n * vaporViscosity(T)) / (g + n) : vaporViscosity(T);
    },
    diffusivity: (ncg, _n, T, p) => {
      // Chapman-Enskog for hard spheres, against gas of the mixture's mean mass
      const Mg = totalMass(ncg) / totalMoles(ncg), width = 0.5 * (VAPOUR_DIAMETER + 3.5e-10);
      return 3 / 8 * Math.sqrt(BOLTZMANN * T * AVOGADRO * (1 / M + 1 / Mg) / (2 * Math.PI)) * BOLTZMANN * T / (p * width ** 2);
    },
  };
}

/** Solar salt, 60/40 by weight sodium and potassium nitrate: Zavoico,
 *  SAND2001-2100. Its vapour pressure is a stand-in, next to nothing: it breaks
 *  down (from about 600 °C) long before it would boil. */
export const NITRATE = plainLiquid({
  id: 'nitrate', name: 'nitrate salt', molarMass: 0.0916, freezes: 511.15, top: 1100,
  density: [2090 + 0.636 * 273.15, 0.636],
  cp: [1443 - 0.172 * 273.15, 0.172, 0, 0],
  sound: [2400, 1],
  vapour: [1e10, 25000],
  breaksDown: { above: 873.15, how: 'it breaks down into nitrite and oxides, giving off oxygen and nitrogen oxides, and attacks steel much faster' },
  conductivity: T => 0.443 + 1.9e-4 * (T - 273.15),
  viscosity: T => nitrateViscosity(Math.min(T, 873.15) - 273.15),
  surfaceTension: T => 0.1329 - 6.25e-5 * (T - 273.15),
});
function nitrateViscosity(t: number): number {
  return (22.714 - 0.120 * t + 2.281e-4 * t * t - 1.474e-7 * t ** 3) * 1e-3;
}

/** Lead and lead-bismuth eutectic: OECD/NEA handbook, 2015. */
export const LEAD = plainLiquid({
  id: 'lead', name: 'lead', molarMass: 0.2072, freezes: 600.6, top: 2500,
  density: [11441, 1.2795],
  cp: [176.2, -4.923e-2, 1.544e-5, -1.524e6],
  sound: [1953, 0.246],
  vapour: [5.76e9, 22131],
  conductivity: T => 9.2 + 0.011 * T,
  viscosity: T => 4.55e-4 * Math.exp(1069 / T),
  surfaceTension: T => Math.max(0, 0.5259 - 1.13e-4 * T),
});
export const LEAD_BISMUTH = plainLiquid({
  id: 'lead-bismuth', name: 'lead-bismuth', molarMass: 0.2082, freezes: 398, top: 2500,
  density: [11065, 1.293],
  cp: [164.8, -3.94e-2, 1.25e-5, -4.56e5],
  sound: [1855, 0.212],
  vapour: [1.22e10, 22552],
  conductivity: T => 3.284 + 1.617e-2 * T - 2.305e-6 * T * T,
  viscosity: T => 4.94e-4 * Math.exp(754.1 / T),
  surfaceTension: T => Math.max(0, 0.4485 - 7.99e-5 * T),
});

/** Lithium fluoride and beryllium fluoride, 2:1. Density and conductivity as
 *  Romatoski and Hu recommend (2017); heat capacity, viscosity and vapour are
 *  from memory of the same literature, and its stiffness is a guess at the
 *  speed of sound: 2 to 20% at best. */
export const FLIBE = plainLiquid({
  id: 'flibe', name: 'FLiBe', molarMass: 0.033, freezes: 732, top: 2000,
  density: [2413, 0.488],
  cp: [2386, 0, 0, 0],
  sound: [3400, 0],
  vapour: [1.3e11, 23950],
  conductivity: () => 1.1,
  viscosity: T => 1.16e-4 * Math.exp(3755 / T),
  surfaceTension: T => Math.max(0, 0.2958 - 1.2e-4 * T),
});
