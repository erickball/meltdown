/**
 * The most a stream can carry through a throat: homogeneous equilibrium
 * critical flow (HEM).
 *
 * The stream speeds up at constant entropy from rest at the opening. At each
 * pressure p on the way down it has given up h0 - h(p), so it passes
 *
 *   G(p) = rho(p) sqrt(2 (h0 - h(p))),
 *
 * which rises, peaks and falls again as the fluid thins faster than it speeds
 * up. The peak is the critical flux and where it stands is the critical
 * pressure: a lower pressure beyond the throat cannot draw any more. Steam,
 * water and gas move together at one temperature (homogeneous), and water
 * flashes and steam condenses as the pressure asks (equilibrium).
 *
 * One path serves every stream:
 *   water below its boiling point   gives up v (P0 - Psat) before it flashes
 *   dry steam or gas                follows p v^gamma until it would condense;
 *                                   if the peak comes first that is the
 *                                   ideal-gas result
 *   anything wet                    is in equilibrium from the start
 *
 * What it leaves out: in a throat a few centimetres long water has no time to
 * flash and passes more than this (Henry-Fauske), up to twice as much when
 * saturated. A break has that and also a pipe behind it; HEM is the usual
 * choice for those longer than about 0.1 m.
 */
import type { Coolant } from './coolant';
import { R_GAS } from './gas-properties';

export interface Stream {
  /** The liquid, and what flashes from it. */
  coolant: Coolant;
  /** Pressure it starts from, at rest at the opening, Pa. */
  P0: number;
  /** Pressure its vapour space stands at (steam plus gas), Pa: P0 less the
   *  head over the opening. Not used when there is no vapour in it. */
  P: number;
  T: number;             // K
  /** Its density if it is dry, kg/m3 (wet, it follows from T and the shares). */
  rho: number;
  /** Shares of its mass: water (zero when it is dry), and gas that does not
   *  condense. The rest is steam. */
  water: number;
  gas: number;
  /** The gas: moles per kg of it, and its molar heat capacity at constant pressure. */
  gasMolesPerKg: number;
  gasCp: number;
  /** Cp/Cv of the steam and gas together. */
  gamma: number;
}

export interface CriticalFlow {
  G: number;             // kg/m2 s
  P: number;             // Pa, at the throat
  /** What it gives up getting there, J/kg. */
  drop: number;
  /** Its specific volume at the start, m3/kg. */
  v0: number;
}

interface Line { coolant: Coolant; low: number; step: number; lnP: Float64Array; vf: Float64Array; vg: Float64Array; uf: Float64Array; hg: Float64Array; sf: Float64Array; sg: Float64Array }
const lines = new Map<Coolant, Line>();

/** The saturation line with its entropies, which the steam tables do not carry:
 *  ds = (du + p dv)/T along the water, and h_fg/T across. Below the triple
 *  point the condensed phase is ice, and the interval holding that point
 *  carries the heat of fusion. */
function saturationLine(coolant: Coolant): Line {
  const have = lines.get(coolant);
  if (have) return have;
  const { from: T_LOW, to: T_HIGH, step: STEP } = coolant.flashing, T_TRIPLE = coolant.triplePoint;
  const N = Math.round((T_HIGH - T_LOW) / STEP) + 1;
  const make = (): Float64Array => new Float64Array(N);
  const l: Line = { coolant, low: T_LOW, step: STEP, lnP: make(), vf: make(), vg: make(), uf: make(), hg: make(), sf: make(), sg: make() };
  for (let i = 0; i < N; i++) {
    const T = T_LOW + i * STEP, P = coolant.saturationPressure(T);
    l.lnP[i] = Math.log(P);
    l.vf[i] = 1 / coolant.saturatedLiquidDensity(T);
    l.vg[i] = 1 / coolant.saturatedVaporDensity(T);
    l.uf[i] = coolant.saturatedLiquidEnergy(T);
    l.hg[i] = coolant.saturatedVaporEnergy(T) + P * l.vg[i];
    const before = i - 1;
    // (Measured from the coldest ice; only differences are used)
    l.sf[i] = i === 0 ? 0 : l.sf[before] + (l.uf[i] - l.uf[before] +
      0.5 * (P + Math.exp(l.lnP[before])) * (l.vf[i] - l.vf[before])) /
      (T - STEP < T_TRIPLE && T > T_TRIPLE ? T_TRIPLE : T - STEP / 2);
    l.sg[i] = l.sf[i] + (l.hg[i] - l.uf[i] - P * l.vf[i]) / T;
  }
  lines.set(coolant, l);
  return l;
}

const read = (a: Float64Array, q: number): number => {
  const i = Math.min(a.length - 2, Math.max(0, Math.floor(q)));
  return a[i] + (a[i + 1] - a[i]) * (q - i);
};
const place = (l: Line, T: number): number => (T - l.low) / l.step;

/** Where on the line the pressure is exp(lnP). */
function placeOfPressure(l: Line, lnP: number): number {
  let lo = 0, hi = l.lnP.length - 1;
  if (lnP <= l.lnP[0]) return 0;
  if (lnP >= l.lnP[hi]) return hi;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (l.lnP[m] <= lnP) lo = m; else hi = m; }
  return lo + (lnP - l.lnP[lo]) / (l.lnP[hi] - l.lnP[lo]);
}

const GOLDEN = (Math.sqrt(5) - 1) / 2;

/**
 * The peak of G on the equilibrium path from temperature T0, with `steam` and
 * `gas` of each kg vapour (the rest water). It has come down to there from
 * rest `head` Pa higher, or by giving up `given` J/kg.
 */
function equilibriumPeak(
  coolant: Coolant, T0: number, steam: number, gas: number, gasMolesPerKg: number, gasCp: number, head: number, given: number,
): CriticalFlow {
  const l = saturationLine(coolant), T_LOW = l.low, STEP = l.step;
  const water = 1 - gas, n = gas * gasMolesPerKg;
  const q0 = place(l, T0), Ps0 = Math.exp(read(l.lnP, q0));
  const vapour0 = steam * read(l.vg, q0);
  const Pgas0 = n > 0 ? n * R_GAS * T0 / vapour0 : 0;
  const P0 = Ps0 + Pgas0, v0 = (water - steam) * read(l.vf, q0) + vapour0;
  const entropy = (q: number, T: number, x: number, Pgas: number): number =>
    (water - x) * read(l.sf, q) + x * read(l.sg, q) + (n > 0 ? n * (gasCp * Math.log(T) - R_GAS * Math.log(Pgas)) : 0);
  const enthalpy = (q: number, T: number, x: number, P: number): number =>
    (water - x) * (read(l.uf, q) + P * read(l.vf, q)) + x * read(l.hg, q) + n * gasCp * T;
  const s0 = entropy(q0, T0, steam, Pgas0), h0 = enthalpy(q0, T0, steam, P0);

  const at = (P: number): CriticalFlow => {
    let q = placeOfPressure(l, Math.log(P)), x: number, T: number;
    if (n > 0) {
      // The gas has some of the pressure and the steam the rest. The more the
      // gas has, the colder the mixture, the less steam and the less entropy.
      // Sought on the gas's share itself, from the least it can have (all the
      // water steam) to everything, so that a trace of gas is no harder.
      let steamy = Math.log(P * n / (n + water / coolant.molarMass)), gassy = Math.log(P);
      x = water;
      const over = (lnPgas: number): number => {
        const Pgas = Math.exp(lnPgas);
        q = Pgas < P ? placeOfPressure(l, Math.log(P - Pgas)) : 0;
        const Tz = T_LOW + q * STEP;
        x = Math.min(water, n * R_GAS * Tz / Pgas / read(l.vg, q));
        return entropy(q, Tz, x, Pgas) - s0;
      };
      let high = over(steamy);
      if (high > 0) {
        let low = over(gassy), side = 0;
        // First where it would be if the gas took nothing from the water, then
        // false position (Illinois), and the middle whenever that is slow
        const qP = placeOfPressure(l, Math.log(P)), sf = read(l.sf, qP);
        const alone = Math.min(water, Math.max(1e-12, (s0 - sf) / (read(l.sg, qP) - sf)));
        let m = Math.log(n * R_GAS * (T_LOW + qP * STEP) / alone / read(l.vg, qP));
        for (let i = 0; low < 0; i++) {
          if (!(m > steamy && m < gassy)) m = 0.5 * (steamy + gassy);
          const o = over(m);
          if (Math.abs(o) < 1e-6 || gassy - steamy < 1e-12 * Math.abs(m)) break;
          if (i > 200) throw new Error(`[CriticalFlow] no split of ${P} Pa between gas and steam: entropy off by ${o} J/kg-K`);
          if (o > 0) { steamy = m; high = o; if (side > 0) low *= 0.5; side = 1; }
          else { gassy = m; low = o; if (side < 0) high *= 0.5; side = -1; }
          m = i % 4 === 3 ? 0.5 * (steamy + gassy) : steamy + (gassy - steamy) * high / (high - low);
        }
      }
    } else {
      const sf = read(l.sf, q);
      x = Math.min(1, Math.max(0, (s0 - sf) / (read(l.sg, q) - sf)));
    }
    T = T_LOW + q * STEP;
    const drop = Math.max(0, given + head * v0 + h0 - enthalpy(q, T, x, P));
    const v = (water - x) * read(l.vf, q) + x * read(l.vg, q);
    return { G: Math.sqrt(2 * drop) / v, P, drop, v0 };
  };

  // One peak: golden section on ln P. Steam alone never peaks below 0.4 of the
  // pressure it starts at, and water with a little gas in it goes on speeding
  // up until it is about to boil.
  const top = Math.log(P0);
  let a = top + Math.log(0.4 * Ps0 / P0), b = top;
  let c = b - GOLDEN * (b - a), d = a + GOLDEN * (b - a), fc = at(Math.exp(c)), fd = at(Math.exp(d));
  while (b - a > 1e-3) {
    if (fc.G >= fd.G) { b = d; d = c; fd = fc; c = b - GOLDEN * (b - a); fc = at(Math.exp(c)); }
    else { a = c; c = d; fc = fd; d = a + GOLDEN * (b - a); fd = at(Math.exp(d)); }
  }
  const best = fc.G > fd.G ? fc : fd, start = at(P0);
  return start.G > best.G ? start : best;
}

/** The critical flux of a stream, and the pressure at its throat. */
export function criticalFlow(s: Stream): CriticalFlow {
  const steam = Math.max(0, 1 - s.water - s.gas), { coolant } = s, { from: T_LOW, to: T_HIGH } = coolant.flashing;
  if (s.water > 0 && s.T < T_HIGH) {
    const T = Math.max(T_LOW, s.T);
    const boils = s.water < 1 ? s.P : coolant.saturationPressure(T);
    // Salt or metal far from boiling: nothing in it can flash, and it goes as
    // fast as the pressure drives it. (At the 1e-11 Pa of a salt near freezing
    // the vapour is 1e15 m³/kg, and rounding in the share of it choked a full
    // pipe to a fiftieth, from one moment to the next. Liquid water is never
    // under 600 Pa)
    if (s.water === 1 && boils < 1) {
      const v0 = 1 / coolant.saturatedLiquidDensity(T), drop = Math.max(0, s.P0 - boils) * v0;
      return { G: Math.sqrt(2 * drop) / v0, P: boils, drop, v0 };
    }
    return equilibriumPeak(coolant, T, steam, s.gas, s.gasMolesPerKg, s.gasCp, Math.max(0, s.P0 - boils), 0);
  }
  // Dry, or too near the critical point for steam and water to differ
  const { gamma } = s, k = gamma / (gamma - 1), Pv = s.P0 / s.rho;
  const Tt = 2 / (gamma + 1);
  const ideal: CriticalFlow = {
    G: Math.sqrt(gamma * s.P0 * s.rho) * Math.pow(Tt, (gamma + 1) / (2 * (gamma - 1))),
    P: s.P0 * Math.pow(Tt, k), drop: k * Pv * (1 - Tt), v0: 1 / s.rho,
  };
  const steamMoles = steam / coolant.molarMass;
  const share = steamMoles > 0 ? steamMoles / (steamMoles + s.gas * s.gasMolesPerKg) : 0;
  /** How far past condensing the steam is with the temperature down to r of T. */
  const past = (r: number): number => share * s.P0 * Math.pow(r, k) - coolant.saturationPressure(r * s.T);
  if (!(share > 0) || !(Tt * s.T > T_LOW) || !(s.T < T_HIGH) || !(past(Tt) > 0)) return ideal;
  let lo = Tt, hi = 1;
  if (past(1) < 0) {
    for (let i = 0; i < 40; i++) { const m = 0.5 * (lo + hi); if (past(m) > 0) lo = m; else hi = m; }
  }
  return { ...equilibriumPeak(coolant, hi * s.T, steam, s.gas, s.gasMolesPerKg, s.gasCp, 0, k * Pv * (1 - hi)), v0: 1 / s.rho };
}
