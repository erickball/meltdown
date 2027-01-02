/**
 * Steam-turbine expansion: stage work and end states.
 *
 * A turbine stage takes steam from (P1, h1) to a lower pressure P2 and hands
 * back the work it did and the state the steam leaves in. Both matter here:
 * the work is the plant's output, and the END STATE is what an extraction
 * line delivers to a feedwater heater, so getting it wrong shows up as a
 * heater that boils its feedwater or does nothing.
 *
 * THE IDEAL EXPANSION, WITHOUT AN ENTROPY TABLE: our property library is
 * built on (u, v) -> (T, P, phase) and carries no entropy, which is all the
 * node physics ever needed. But an isentropic path does not require entropy
 * as a variable - along it,
 *
 *     dh = v dP
 *
 * exactly (Gibbs, with ds = 0). So the ideal end state comes from
 * integrating that down the pressure range, taking v from the REAL property
 * surface at each step through the (P, h) inversion below. Inside the dome
 * that inversion is analytic and outside it is a bracketed bisection, so the
 * path is as good as the steam tables underneath it - and it crosses the
 * saturation line without noticing, which is exactly where a polytropic
 * P*v^n line fails worst (that approximation overstated the available work
 * of a 165 bar -> 0.05 bar expansion by 58%, and its exhaust came out at
 * quality 0.41 against the table's 0.76).
 *
 * The machine's isentropic efficiency is then applied the standard way:
 *
 *     h2 = h1 - eta * (h1 - h2s)
 *
 * so `efficiency` on a turbine component keeps its usual meaning, and the
 * ACTUAL end state (which an extraction line delivers to a feedwater heater,
 * and which the next stage expands from) is recovered from the property
 * surface at (P2, h2).
 *
 * WHAT eta IS: `expandStage` takes it as a bare number and is the primitive
 * every check script and test uses. `expandStageAt` is what the plant uses -
 * it works the stage's own eta out of the design-point peak, the blade-speed
 * ratio and the stage's mean wetness (see turbine-efficiency.ts) and then
 * runs the same expansion.
 *
 * The integration is memoized on quantized inputs: it is a pure function of
 * (P1, h1, P2), a rate operator asks for it several times per solver step
 * with inputs that barely move, and the property calls underneath are the
 * expensive part of the whole model.
 */

import {
  calculateState,
  saturationTemperature,
  saturatedLiquidDensity,
  saturatedVaporDensity,
  saturatedLiquidEnergy,
  saturatedVaporEnergy,
} from './water-properties';
import { bladeSpeedFactor, baumannFactor } from './turbine-efficiency';
import {
  R_GAS, mixtureEnergy, mixtureCp, totalMoles, isentropicGasTemperature, type GasComposition,
} from './gas-properties';

/** Pressure steps per decade of expansion for the dh = v dP integration.
 *  Trapezoidal with one corrector, so the error falls as the step squared;
 *  16 per decade puts a full 165 bar -> 0.05 bar expansion inside 0.5% of
 *  the same integral run 10x finer. */
const STEPS_PER_DECADE = 16;

export interface SteamState {
  P: number;   // Pa
  v: number;   // m3/kg
  u: number;   // J/kg
  h: number;   // J/kg
  T: number;   // K
  quality: number;
  phase: 'liquid' | 'two-phase' | 'vapor';
}

export interface StageResult {
  /** Specific work delivered by the stage (J/kg), >= 0. */
  work: number;
  /** State the steam actually leaves in (after the efficiency haircut). */
  outlet: SteamState;
  /** Ideal end-state enthalpy (J/kg) - diagnostic. */
  hIdeal: number;
}

function stateOf(u: number, v: number): SteamState {
  const s = calculateState(1, u, v);
  return {
    P: s.pressure, v, u, h: u + s.pressure * v,
    T: s.temperature, quality: s.quality, phase: s.phase,
  };
}

/**
 * Enthalpy after an ISENTROPIC expansion from (P1, h1) to P2, by integrating
 * dh = v dP down the pressure range on the real property surface.
 *
 * Trapezoidal in ln P with one corrector step: v varies over orders of
 * magnitude through an expansion, so equal steps in ln P spend resolution
 * where the integrand is actually changing.
 */
export function isentropicEnthalpy(P1: number, h1: number, P2: number): number {
  if (!(P2 < P1)) return h1;
  const decades = Math.log10(P1 / P2);
  const steps = Math.max(4, Math.ceil(STEPS_PER_DECADE * decades));
  const ratio = Math.pow(P2 / P1, 1 / steps);

  let P = P1, h = h1, v = stateAtPh(P1, h1).v;
  for (let i = 0; i < steps; i++) {
    const Pn = i === steps - 1 ? P2 : P * ratio;
    const dP = Pn - P;
    // Predictor with the volume at this end of the step...
    const hPred = h + v * dP;
    // ...then correct with the mean of the two ends
    const vNext = stateAtPh(Pn, hPred).v;
    const hNext = h + 0.5 * (v + vNext) * dP;
    v = stateAtPh(Pn, hNext).v;
    h = hNext;
    P = Pn;
  }
  return h;
}

// The expansion is a pure function of (P1, h1, P2) and a rate operator asks
// for it repeatedly with inputs that barely move between solver stages, so
// results are cached on inputs quantized to 0.1%.
//
// What is cached is the DROP, not the end enthalpy. Quantizing the inlet
// enthalpy to 0.1% is ±2.6 kJ/kg at steam conditions, which is far larger
// than the drop across a stage with a small pressure ratio - so a cached END
// enthalpy borrowed from a neighbouring inlet came back ABOVE the enthalpy it
// was supposed to expand from, an expansion that gains energy. The drop
// varies slowly with inlet enthalpy, so quantizing it is second-order, and
// h1 - drop can never exceed h1.
const isentropicDropCache = new Map<string, number>();
const CACHE_LIMIT = 4096;

export function isentropicEnthalpyCached(P1: number, h1: number, P2: number): number {
  const q = (x: number) => Math.round(Math.log(x) * 1000);
  const key = `${q(P1)}|${q(h1)}|${q(P2)}`;
  let drop = isentropicDropCache.get(key);
  if (drop === undefined) {
    drop = Math.max(0, h1 - isentropicEnthalpy(P1, h1, P2));
    // Plain eviction: the working set is a handful of operating points, and a
    // cache that grows without bound in a long run is a leak, not a cache.
    if (isentropicDropCache.size >= CACHE_LIMIT) isentropicDropCache.clear();
    isentropicDropCache.set(key, drop);
  }
  return h1 - drop;
}

/** The saturation dome at a pressure - the anchor every inversion here uses. */
function dome(P: number) {
  const T = saturationTemperature(P);
  const v_f = 1 / saturatedLiquidDensity(T);
  const v_g = 1 / saturatedVaporDensity(T);
  const u_f = saturatedLiquidEnergy(T);
  const u_g = saturatedVaporEnergy(T);
  return { T, v_f, v_g, u_f, u_g, h_f: u_f + P * v_f, h_g: u_g + P * v_g };
}

/**
 * State at pressure P with specific enthalpy h.
 *
 * The dome decides which branch to take, which is both faster and far more
 * robust than one bisection over the whole isobar: inside the dome the answer
 * is analytic (quality from the enthalpy split), and outside it the dome
 * provides the exact bracket, so no probe is ever handed an impossible
 * (u, v) pair - a vapor-like energy at a liquid-like volume, which is what a
 * naive bracket does and which the property library rightly refuses.
 */
export function stateAtPh(P: number, h: number): SteamState {
  if (!(P > 0 && h > 0)) {
    throw new Error(`[Turbine] stateAtPh: nonsense inputs P=${P} Pa, h=${h} J/kg`);
  }
  const d = dome(P);

  // Wet steam: quality straight from the enthalpy split
  if (h > d.h_f && h < d.h_g) {
    const x = (h - d.h_f) / (d.h_g - d.h_f);
    const v = d.v_f + x * (d.v_g - d.v_f);
    return { P, v, u: h - P * v, h, T: d.T, quality: x, phase: 'two-phase' };
  }

  // Subcooled liquid: v barely moves, so the saturated-liquid volume at this
  // pressure is the state to within far less than the model's own accuracy
  if (h <= d.h_f) {
    return { P, v: d.v_f, u: h - P * d.v_f, h, T: d.T, quality: 0, phase: 'liquid' };
  }

  // Superheated vapor. Search on INTERNAL ENERGY rather than volume, with
  // v = (h - u)/P: that keeps every probe at or above the saturated-vapor
  // energy of the isobar, where a search on volume walks the constant-h line
  // straight out of the vapor region and hands the property library a state
  // it rightly refuses (sub-saturation energy at a huge specific volume).
  //
  // The dense end is exact: u = h - P*v_g puts the probe at v_g with more
  // energy than u_g, which is superheated and above P. From there, marching
  // the energy DOWN grows the volume and drops the pressure, so the first
  // probe below P brackets the answer - and the march never runs far past
  // it, because the answer's volume is a small multiple of v_g.
  // The bracket is exact and needs no searching: at u = u_g the volume is
  // v_g + (h - h_g)/P, which is thinner than saturated vapor and so below P;
  // at u = h - P*v_g the volume is v_g itself with more than u_g of energy,
  // which is above P. Its width is precisely the superheat margin h - h_g, so
  // it collapses onto the dome exactly as the superheat vanishes - a nascent
  // superheat section is saturated vapor, and comes back as such.
  const pAtU = (u: number) => calculateState(1, u, (h - u) / P).pressure;
  let uLo = d.u_g;
  let uHi = h - P * d.v_g;
  for (let i = 0; i < 50; i++) {
    const um = 0.5 * (uLo + uHi);
    if (pAtU(um) > P) uHi = um; else uLo = um;
    if (uHi - uLo < 10) break;
  }
  const u = 0.5 * (uLo + uHi);
  return stateOf(u, (h - u) / P);
}

/**
 * Expand steam from `inlet` to pressure P2 at isentropic efficiency `eta`.
 *
 * Returns zero work (and the inlet state) when there is nothing to expand
 * into - P2 at or above the inlet pressure - so a stage list that runs past
 * the machine's own pressure costs nothing and needs no special-casing.
 */
export function expandStage(inlet: SteamState, P2: number, eta: number): StageResult {
  if (!(P2 > 0) || P2 >= inlet.P) {
    return { work: 0, outlet: inlet, hIdeal: inlet.h };
  }
  const hIdeal = isentropicEnthalpyCached(inlet.P, inlet.h, P2);
  // An expansion that RAISED enthalpy would mean the integration walked off
  // the property surface - worth stopping over, not smoothing away. The
  // tolerance is round-off, not slack: across a pressure ratio of a fraction
  // of a percent the whole drop is a few J/kg, and floating-point noise in
  // the property calls is the same size.
  if (hIdeal > inlet.h * (1 + 1e-9)) {
    throw new Error(
      `[Turbine] expansion from ${(inlet.P / 1e5).toFixed(2)} bar to ${(P2 / 1e5).toFixed(2)} bar ` +
      `raised enthalpy ${(inlet.h / 1e3).toFixed(0)} -> ${(hIdeal / 1e3).toFixed(0)} kJ/kg. ` +
      `The isentropic integration left the property surface.`
    );
  }
  const h2 = inlet.h - eta * (inlet.h - hIdeal);
  return { work: inlet.h - h2, outlet: stateAtPh(P2, h2), hIdeal };
}

/**
 * Wetness of a steam state: the mass fraction that is liquid water.
 *
 * Superheated vapour carries none; a two-phase state carries 1 - quality;
 * and a state that has come out entirely as liquid is all water. Phase, not
 * a threshold on quality, decides - the property library's phase IS the
 * (u, v) test against the dome, and anything else here would be a second,
 * disagreeing definition of where the dome is.
 */
export function stateWetness(s: SteamState): number {
  if (s.phase === 'vapor') return 0;
  if (s.phase === 'liquid') return 1;
  const y = 1 - s.quality;
  if (!(y >= 0 && y <= 1)) {
    throw new Error(
      `[Turbine] two-phase steam at ${(s.P / 1e5).toFixed(3)} bar came back with quality ` +
      `${s.quality}, which is not a fraction - the property surface is inconsistent here.`
    );
  }
  return y;
}

/** What a stage's efficiency is made of, for `expandStageAt`. */
export interface StageEfficiency {
  /** Design-point PEAK isentropic efficiency of this machine's blading. */
  peak: number;
  /**
   * Absolute blade speed of this stage NOW (m/s) - pi D n / 60 times the
   * shaft's speed fraction (`bladeSpeed` in turbine-efficiency.ts).
   */
  bladeSpeed: number;
  /**
   * This stage's own optimum blade-speed ratio nu_opt, from its degree of
   * reaction (`optimumBladeSpeedRatio`).
   */
  optimumRatio: number;
}

/** `StageResult` plus the efficiency the stage was actually worked at. */
export interface StageResultAt extends StageResult {
  /** The isentropic efficiency used - peak x blade-speed factor x Baumann factor. */
  eta: number;
  /** Mean wetness through the stage (0 = dry). */
  meanWetness: number;
  /** The blade-speed-ratio factor alone (1 at the stage's optimum u/c). */
  bladeSpeedFactor: number;
  /** The stage's actual blade-speed ratio nu = u/c, c = sqrt(2 dh_s) - diagnostic. */
  bladeSpeedRatio: number;
}

/** How close the wetness fixed point has to close, as a fraction of eta. */
const WETNESS_FIXED_POINT_TOL = 1e-9;

/**
 * Expand steam from `inlet` to P2 at the efficiency the STAGE ITSELF has:
 * its machine's design-point peak, knocked down by how far its blade-speed
 * ratio u/c sits from its own optimum (set by its geometry and its degree of
 * reaction) and by the water its blades are working in.
 *
 * The wetness term is a fixed point - the mean wetness depends on where the
 * expansion ends, which depends on the efficiency, which depends on the mean
 * wetness - and it is iterated to convergence rather than taken in one pass.
 * That costs almost nothing: the isentropic drop (the expensive part) is
 * computed once, the iteration only re-inverts (P2, h) on the property
 * surface, and the map contracts by a factor of ~30 per step. It throws if it
 * does not close, because that would mean the property surface is doing
 * something the rest of the model does not expect.
 */
export function expandStageAt(inlet: SteamState, P2: number, eff: StageEfficiency): StageResultAt {
  const none = {
    work: 0, outlet: inlet, hIdeal: inlet.h, eta: 0, meanWetness: 0,
    bladeSpeedFactor: 0, bladeSpeedRatio: 0,
  };
  if (!(P2 > 0) || P2 >= inlet.P) return none;
  if (!(eff.peak > 0)) {
    throw new Error(`[Turbine] stage peak efficiency must be positive, got ${eff.peak}`);
  }
  const hIdeal = isentropicEnthalpyCached(inlet.P, inlet.h, P2);
  const drop = inlet.h - hIdeal;
  // No available drop at all: nothing to be efficient about, and the
  // blade-speed ratio is not defined. The pressure ratio is a fraction of a
  // percent and the stage is doing nothing - the same case `expandStage`
  // returns zero work for.
  if (!(drop > 0)) return none;

  const fBlade = bladeSpeedFactor(eff.bladeSpeed, drop, eff.optimumRatio);
  return {
    ...expandAtDryEfficiency(inlet, P2, drop, eff.peak * fBlade), bladeSpeedFactor: fBlade,
    bladeSpeedRatio: eff.bladeSpeed / Math.sqrt(2 * drop),
  };
}

/** Expand steam whose blading makes `etaDry` when dry: the wetness fixed point. */
function expandAtDryEfficiency(
  inlet: SteamState, P2: number, drop: number, etaDry: number,
): StageResult & { eta: number; meanWetness: number } {
  const yIn = stateWetness(inlet);
  let eta = etaDry;
  let meanWetness = 0;
  let converged = false;
  for (let i = 0; i < 50; i++) {
    const trial = stateAtPh(P2, inlet.h - eta * drop);
    meanWetness = 0.5 * (yIn + stateWetness(trial));
    const next = etaDry * baumannFactor(meanWetness);
    const moved = Math.abs(next - eta);
    eta = next;
    if (moved <= WETNESS_FIXED_POINT_TOL * Math.max(1, Math.abs(eta))) { converged = true; break; }
  }
  if (!converged) {
    throw new Error(
      `[Turbine] the wetness correction would not converge for a stage expanding ` +
      `${(inlet.P / 1e5).toFixed(2)} -> ${(P2 / 1e5).toFixed(3)} bar from ${(inlet.h / 1e3).toFixed(0)} kJ/kg ` +
      `(last eta ${eta.toFixed(6)}, mean wetness ${meanWetness.toFixed(4)}). ` +
      `The (P, h) inversion is not behaving monotonically here.`
    );
  }

  const r = expandStage(inlet, P2, eta);
  return { ...r, eta, meanWetness };
}

// ============================================================================
// Streams of steam and gas
// ============================================================================

/**
 * What a turbine is fed: steam, a gas that does not condense, or both.
 *
 * Each expands along its own isentrope at the stream's full pressure and the
 * drops add by mass (Amagat's rule: volumes add at one pressure). That is
 * exact for steam alone and for gas alone, and continuous between. What it
 * leaves out is the heat the two would trade on the way down: a mixture of
 * comparable parts leaves with its steam and its gas at slightly different
 * temperatures. Their energies are right, and the node they arrive in brings
 * them to one temperature.
 */
export interface TurbineStream {
  P: number;                 // Pa
  waterShare: number;        // kg of water per kg of stream
  steam?: SteamState;        // absent when waterShare is 0
  gas?: { moles: GasComposition; T: number };   // moles per kg of STREAM; absent when there is none
  h: number;                 // J per kg of stream, water and gas each on its own scale
}

/** Enthalpy of a gas on its own caloric scale, J. */
export const gasEnthalpy = (moles: GasComposition, T: number): number =>
  mixtureEnergy(moles, T) + totalMoles(moles) * R_GAS * T;

/** A stream at P, from its water share (at hWater J/kg of water) and its gas. */
export function turbineStream(
  P: number, waterShare: number, hWater: number, gas?: { moles: GasComposition; T: number },
): TurbineStream {
  const steam = waterShare > 0 ? stateAtPh(P, hWater) : undefined;
  return {
    P, waterShare, steam, gas,
    h: waterShare * hWater + (gas ? gasEnthalpy(gas.moles, gas.T) : 0),
  };
}

/** The gas temperature at which `moles` carries `enthalpy` J: Newton on a
 *  function whose slope is the heat capacity, exact at once for helium. */
export function gasTemperatureAtEnthalpy(moles: GasComposition, enthalpy: number, guess: number): number {
  const n = totalMoles(moles);
  let T = guess;
  for (let i = 0; i < 40; i++) {
    const step = (gasEnthalpy(moles, T) - enthalpy) / (n * mixtureCp(moles, T));
    T -= step;
    if (!(T > 0)) break;
    if (Math.abs(step) < 1e-10 * T) return T;
  }
  throw new Error(`[Turbine] no temperature found for ${n} mol of gas carrying ${enthalpy} J (from ${guess} K, last ${T} K)`);
}

/** Work a stream could do on its way to P2 at constant entropy, J/kg of stream. */
export function streamIsentropicDrop(s: TurbineStream, P2: number): number {
  if (!(P2 > 0) || P2 >= s.P) return 0;
  return (s.steam ? s.waterShare * (s.steam.h - isentropicEnthalpyCached(s.P, s.steam.h, P2)) : 0)
    + (s.gas ? gasEnthalpy(s.gas.moles, s.gas.T)
      - gasEnthalpy(s.gas.moles, isentropicGasTemperature(s.gas.moles, s.gas.T, P2 / s.P)) : 0);
}

/** Expand a stream at one flat efficiency, wetness and blading aside: the design march. */
export function expandStream(
  s: TurbineStream, P2: number, eta: number,
): { work: number; outlet: TurbineStream } {
  return expandParts(s, P2, eta, steam => expandStage(steam, P2, eta));
}

/** One stage's work on a stream (J/kg of it) and what the stream leaves as. */
export function expandStreamAt(
  s: TurbineStream, P2: number, eff: StageEfficiency,
): { work: number; outlet: TurbineStream } {
  if (!s.gas) {
    if (!s.steam) throw new Error('[Turbine] a stream with neither steam nor gas in it cannot expand');
    const r = expandStageAt(s.steam, P2, eff);
    return { work: r.work, outlet: { P: r.outlet.P, waterShare: 1, steam: r.outlet, h: r.outlet.h } };
  }
  const drop = streamIsentropicDrop(s, P2);
  if (!(drop > 0)) return { work: 0, outlet: s };
  const etaDry = eff.peak * bladeSpeedFactor(eff.bladeSpeed, drop, eff.optimumRatio);

  return expandParts(s, P2, etaDry, steam =>
    expandAtDryEfficiency(steam, P2, steam.h - isentropicEnthalpyCached(s.P, steam.h, P2), etaDry));
}

/** The steam of a stream through `expandSteam`, its gas at `etaGas`. */
function expandParts(
  s: TurbineStream, P2: number, etaGas: number, expandSteam: (steam: SteamState) => StageResult,
): { work: number; outlet: TurbineStream } {
  if (!(P2 > 0) || P2 >= s.P) return { work: 0, outlet: s };
  let steam: SteamState | undefined;
  let work = 0;
  if (s.steam) {
    const r = expandSteam(s.steam);
    steam = r.outlet;
    work += s.waterShare * r.work;
  }
  let gas = s.gas;
  if (s.gas) {
    const h1 = gasEnthalpy(s.gas.moles, s.gas.T);
    const ideal = isentropicGasTemperature(s.gas.moles, s.gas.T, P2 / s.P);
    const gasWork = etaGas * (h1 - gasEnthalpy(s.gas.moles, ideal));
    work += gasWork;
    gas = { moles: s.gas.moles, T: gasTemperatureAtEnthalpy(s.gas.moles, h1 - gasWork, ideal) };
  }
  return { work, outlet: { P: P2, waterShare: s.waterShare, steam, gas, h: s.h - work } };
}

/**
 * Steam flow (kg/s) that makes `shaftPower` (W) from steam arriving dry and
 * saturated at the design inlet pressure and leaving at the exhaust pressure:
 * the machine run through the same expansion the plant uses, with every stage
 * at its optimum blade speed and nothing bled off. Bleeding steam to feedwater
 * heaters takes power off it, and superheated steam adds to it.
 *
 * Saturated is what the flow means elsewhere too: the swallowing limit scales
 * it from saturation temperature at the design pressure.
 *
 * `bleedPressures` are where the casing is divided into stages; any outside
 * the machine's range (0 = none) divide nothing.
 */
export function ratedSteamFlowFor(
  shaftPower: number, inletPressure: number, exhaustPressure: number, peakEfficiency: number,
  bleedPressures: number[] = [],
): number {
  if (!(shaftPower > 0) || !(exhaustPressure > 0) || !(inletPressure > exhaustPressure)) {
    throw new Error(`[Turbine] cannot rate ${(shaftPower / 1e6).toFixed(1)} MW from ` +
      `${(inletPressure / 1e5).toFixed(2)} bar to ${(exhaustPressure / 1e5).toFixed(3)} bar: ` +
      `the power must be positive and the exhaust below the inlet.`);
  }
  let steam = stateAtPh(inletPressure, dome(inletPressure).h_g);
  let work = 0;
  const ends = bleedPressures.filter(P => P > exhaustPressure && P < inletPressure).sort((a, b) => b - a);
  for (const P2 of [...ends, exhaustPressure]) {
    const spouting = Math.sqrt(2 * (steam.h - isentropicEnthalpyCached(steam.P, steam.h, P2)));
    const stage = expandStageAt(steam, P2, { peak: peakEfficiency, bladeSpeed: 0.5 * spouting, optimumRatio: 0.5 });
    work += stage.work;
    steam = stage.outlet;
  }
  return shaftPower / work;
}
