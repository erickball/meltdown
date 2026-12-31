/**
 * The correlations that replaced flat coefficients, pinned against published
 * data and against the constants they replaced.
 *
 *   npx tsx scripts/check-film-correlations.ts
 *
 * Three groups, and each one is here for the same reason: the change these
 * cover is "a constant became a correlation", so the evidence it needs is
 * (a) the correlation reproduces the operating point the constant was chosen
 * for - otherwise the plant moves off its design point for no physical reason
 * - and (b) it does NOT reproduce it anywhere else, because a correlation that
 * agrees with the constant everywhere would be pointless.
 *
 *  1. Chen flow boiling in a tube (tubeFlowBoilingFilm): tens of kW/m2-K at a
 *     165 bar design point, collapsing at low pressure and toward dryout,
 *     and reducing to unsuppressed pool boiling at zero flow.
 *  2. Nusselt film condensation in a tube (tubeFilmCondensation), and the
 *     continuity of the wet-wall flux through saturation.
 *  3. The laminar burning velocity (laminarBurningVelocity): the measured
 *     H2-air curve, the rich-shifted peak, the lean and rich limits, steam and
 *     CO2 inerting ordered by their heat capacities, and the preheat response.
 */

import {
  tubeFlowBoilingFilm, tubeFilmCondensation, tubeBoilingSuperheatForFlux, tubeSubcooledBoilingFilm,
  H_TUBE_BOILING, saturationAtP,
} from '../src/simulation/otsg';
import { tubeSinglePhaseFilm, NU_STILL_TUBE } from '../src/simulation/operators/otsg-operator';
import { tubeSideFilm } from '../src/simulation/steam-transport';
import { liquidSpecificHeat, liquidThermalConductivity } from '../src/simulation/water-properties';
import { laminarBurningVelocity } from '../src/simulation/operators/combustion';
import {
  createGasComposition, reactionEnergyRelease, gasParticipant, T_REF,
} from '../src/simulation/gas-properties';
import { waterVaporParticipant } from '../src/simulation/graphite';

let failures = 0;
function check(ok: boolean, msg: string) {
  if (!ok) { console.log(`  FAIL  ${msg}`); failures++; }
}

// ---------------------------------------------------------------------------
// 1. Chen flow boiling
// ---------------------------------------------------------------------------
// A representative once-through evaporator design point: 165 bar (the steam
// pressure most of this file sweeps around), a 16 mm tube bore, and a high
// mass flux of the order a helical boiler tube carries. The design-point wall
// superheat a factory seeding produces is a few kelvin. These are round
// stand-in numbers, not any particular plant's - the checks below are all
// ratios and orders of magnitude, so nothing here depends on the exact point.
const DESIGN = { P: 165e5, bore: 0.016, G: 1500, x: 0.5, dT: 3.7 };

console.log('\n=== Chen flow boiling in a tube (W/m2-K) ===');
const hDesign = tubeFlowBoilingFilm(
  DESIGN.P, DESIGN.x, DESIGN.G, DESIGN.bore, DESIGN.dT);
console.log(`  design point (165 bar, x 0.5, G 1500, 16 mm, dT 3.7 K): ` +
  `${(hDesign / 1000).toFixed(1)} kW/m2-K   [constant was ${H_TUBE_BOILING / 1000}]`);
// The correlation reads a small multiple of the constant at a design point
// like this, and a settled gas-heated boiler barely moves for it - because
// the shell-side gas is the controlling resistance, exactly as the constants'
// original comment said. So the bar here is "the same order", not "the same
// number": a correlation that disagreed with the constant by ten times would
// mean one of them was wrong, and this one does not.
check(hDesign > 0.5 * H_TUBE_BOILING && hDesign < 3 * H_TUBE_BOILING,
  `Chen should land within 3x of the 25 kW/m2-K the constant asserted, got ` +
  `${(hDesign / 1000).toFixed(1)}`);

// PRESSURE. This has to be compared at a fixed two-phase VELOCITY rather than
// at a fixed mass flux, and the reason is itself worth pinning: the saturated
// vapour at 1 bar is 190 times less dense than at 165, so the same G means a
// 400 m/s two-phase velocity at the low-pressure end - a boiler nobody would
// build, and a convective term the correlation rightly makes enormous. Held at
// a velocity a real boiler tube runs (about 2.9 m/s at x 0.5), the film falls
// by an order of magnitude from 165 bar to 1 bar.
console.log('\n  pressure dependence at equal two-phase velocity (2.9 m/s), x 0.5, dT 3.7 K:');
const byPressure: Array<[number, number]> = [];
for (const bar of [1, 5, 20, 70, 165]) {
  const sat = saturationAtP(bar * 1e5);
  const G = 2.9 / (0.5 * sat.v_g + 0.5 * sat.v_f);
  const h = tubeFlowBoilingFilm(bar * 1e5, 0.5, G, 0.016, 3.7);
  byPressure.push([bar, h]);
  console.log(`    ${bar.toString().padStart(4)} bar (G ${G.toFixed(0).padStart(3)})  ` +
    `${(h / 1000).toFixed(2).padStart(7)} kW/m2-K   (T_sat ${sat.T.toFixed(0)} K)`);
}
const hLow = byPressure[0][1], hHigh = byPressure[byPressure.length - 1][1];
console.log(`    1 bar is ${(100 * hLow / hHigh).toFixed(0)}% of the 165 bar value`);
check(hLow < 0.2 * hHigh,
  `a 1 bar boiler must not get superheater-grade boiling HTC: ${(hLow / 1000).toFixed(2)} ` +
  `kW/m2-K against ${(hHigh / 1000).toFixed(1)} at 165 bar`);
let pressureMonotonic = true, hPrev = 0;
for (const [bar, h] of byPressure) {
  check(h > 0 && Number.isFinite(h), `the film must be finite and positive at ${bar} bar`);
  if (h <= hPrev) pressureMonotonic = false;
  hPrev = h;
}
check(pressureMonotonic,
  'at equal velocity the flow-boiling film must rise monotonically with pressure');

// The NUCLEATE component on its own, which is where almost all of the
// pressure dependence lives: dP_sat/dT climbs by a factor of 45 from 1 bar to
// 165, and Forster-Zuber carries it as dP^0.75. At zero flow the suppression
// factor is 1 and this is the whole film, so the sweep isolates it.
console.log('\n  the nucleate term alone (pool boiling, G = 0), x 0.5, dT 3.7 K:');
const pool: Array<[number, number]> = [];
for (const bar of [1, 5, 20, 70, 165]) {
  const h = tubeFlowBoilingFilm(bar * 1e5, 0.5, 0, 0.016, 3.7);
  pool.push([bar, h]);
  console.log(`    ${bar.toString().padStart(4)} bar  ${(h / 1000).toFixed(2).padStart(7)} kW/m2-K`);
}
const poolSpread = pool[pool.length - 1][1] / pool[0][1];
console.log(`    165 bar is ${poolSpread.toFixed(0)}x the 1 bar value`);
check(poolSpread > 10,
  `nucleate boiling must carry a strong pressure dependence, got ${poolSpread.toFixed(1)}x`);

console.log('\n  quality dependence at 165 bar, G 500, 16 mm, dT 3.7 K:');
const byQuality: Array<[number, number]> = [];
for (const x of [0, 0.1, 0.3, 0.5, 0.7, 0.9, 0.99]) {
  const h = tubeFlowBoilingFilm(165e5, x, 500, 0.016, 3.7);
  byQuality.push([x, h]);
  console.log(`    x ${x.toFixed(2)}  ${(h / 1000).toFixed(1).padStart(6)} kW/m2-K`);
}
// The convective term goes as (1-x)^0.8 while the enhancement rises with x, so
// the product peaks and then collapses - the approach to dryout, which the
// constant could not express at all.
const hMid = byQuality.find(([x]) => x === 0.5)![1];
const hDry = byQuality[byQuality.length - 1][1];
check(hDry < hMid, `the film must collapse toward dryout: ${(hDry / 1000).toFixed(1)} ` +
  `kW/m2-K at x 0.99 against ${(hMid / 1000).toFixed(1)} at x 0.5`);

console.log('\n  zero flow reduces to pool boiling (no suppression):');
const hPool = tubeFlowBoilingFilm(165e5, 0.5, 0, 0.016, 3.7);
const hFlow = tubeFlowBoilingFilm(165e5, 0.5, 500, 0.016, 3.7);
console.log(`    G = 0:    ${(hPool / 1000).toFixed(1)} kW/m2-K` +
  `   G = 500: ${(hFlow / 1000).toFixed(1)} kW/m2-K`);
// A stagnant tube still boils - that is the whole reason the correlation needs
// no stagnation fallback - and it boils HARDER per unit area than a flowing
// one does at the same superheat, because the flow suppresses nucleation.
check(hPool > 0, 'a stagnant tube must still boil (unsuppressed Forster-Zuber)');
check(hPool > hFlow,
  `pool boiling at a given superheat must exceed the suppressed flowing film: ` +
  `${(hPool / 1000).toFixed(1)} vs ${(hFlow / 1000).toFixed(1)} kW/m2-K`);

console.log('\n  the flux is monotonic in superheat, and the inverse inverts:');
let qPrev = -1, monotonic = true;
for (let dT = 0.01; dT < 300; dT *= 1.5) {
  const q = tubeFlowBoilingFilm(165e5, 0.5, 500, 0.016, dT) * dT;
  if (q <= qPrev) monotonic = false;
  qPrev = q;
}
check(monotonic, 'q(dT) = h(dT) dT must increase monotonically - the bisection in ' +
  'tubeBoilingSuperheatForFlux depends on it');
let worstInverse = 0;
for (const flux of [1e4, 1e5, 5e5, 2e6]) {
  const dT = tubeBoilingSuperheatForFlux(flux, 165e5, 0.5, 500, 0.016);
  const back = tubeFlowBoilingFilm(165e5, 0.5, 500, 0.016, dT) * dT;
  worstInverse = Math.max(worstInverse, Math.abs(back - flux) / flux);
  console.log(`    ${(flux / 1e3).toFixed(0).padStart(5)} kW/m2 needs ${dT.toFixed(2)} K ` +
    `of wall superheat`);
}
check(worstInverse < 1e-6,
  `tubeBoilingSuperheatForFlux must invert the film, worst ${worstInverse.toExponential(1)}`);

// ---------------------------------------------------------------------------
// 2. Nusselt film condensation, and continuity through saturation
// ---------------------------------------------------------------------------
console.log('\n=== Nusselt film condensation in a tube (W/m2-K) ===');
for (const bar of [1, 40, 165]) {
  const h = tubeFilmCondensation(bar * 1e5, -10, 1);
  console.log(`    ${bar.toString().padStart(4)} bar, 10 K subcooled, 1 m: ` +
    `${(h / 1000).toFixed(2)} kW/m2-K`);
  check(h > 0 && Number.isFinite(h), `condensation must be finite at ${bar} bar`);
}
// The old treatment priced a condensing wall at the FLOW-BOILING coefficient.
// Nusselt is several times smaller, which is the correction.
const hCond165 = tubeFilmCondensation(165e5, -10, 1);
check(hCond165 < 0.5 * H_TUBE_BOILING,
  `a condensing wall must take far less than the flow-boiling constant it used ` +
  `to be priced at: ${(hCond165 / 1000).toFixed(1)} vs ${H_TUBE_BOILING / 1000} kW/m2-K`);
check(tubeFilmCondensation(165e5, 10, 1) === 0,
  'a wall ABOVE saturation has no condensate film');

console.log('\n  the wet-wall FLUX is continuous through saturation:');
// h diverges as dT -> 0 from the condensing side (h ~ dT^-1/4) and the
// nucleate term vanishes from the boiling side; what has to be continuous is
// the flux, and it has to be zero at the crossing.
for (const dT of [-1, -0.1, -0.01, -1e-4, 1e-4, 0.01, 0.1, 1]) {
  const h = tubeFlowBoilingFilm(165e5, 0.5, 500, 0.016, dT) +
    tubeFilmCondensation(165e5, dT, 1);
  const flux = h * dT;
  console.log(`    dT ${dT.toString().padStart(7)} K  flux ${(flux / 1e3).toFixed(4).padStart(10)} kW/m2`);
  check(Number.isFinite(flux), `the wet-wall flux must be finite at dT = ${dT}`);
}
// Subcooled boiling is Chen's own nucleate term with no net vapour: what the
// boiling film adds at zero quality once the wall passes saturation.
for (const [G, dT] of [[0, 3.7], [500, 3.7], [500, 15], [2000, 8]]) {
  const added = tubeFlowBoilingFilm(165e5, 0, G, 0.016, dT) - tubeFlowBoilingFilm(165e5, 0, G, 0.016, 0);
  const sub = tubeSubcooledBoilingFilm(165e5, G, 0.016, dT);
  check(Math.abs(sub / added - 1) < 1e-9,
    `subcooled boiling at G=${G}, dT=${dT} is ${sub.toFixed(0)}, Chen's nucleate term ${added.toFixed(0)} W/m2-K`);
}
check(tubeSubcooledBoilingFilm(165e5, 500, 0.016, 0) === 0 && tubeSubcooledBoilingFilm(165e5, 500, 0.016, -20) === 0,
  'a wall at or below saturation boils nothing');
check(tubeSubcooledBoilingFilm(165e5, 500, 0.016, 1e-3) * 1e-3 < 1,
  'subcooled boiling comes in from nothing at saturation');

const fluxJustBelow = (tubeFlowBoilingFilm(165e5, 0.5, 500, 0.016, -1e-6) +
  tubeFilmCondensation(165e5, -1e-6, 1)) * -1e-6;
const fluxJustAbove = (tubeFlowBoilingFilm(165e5, 0.5, 500, 0.016, 1e-6)) * 1e-6;
check(Math.abs(fluxJustBelow) < 1 && Math.abs(fluxJustAbove) < 1,
  `the wet-wall flux must vanish at the crossing: ${fluxJustBelow.toExponential(1)} / ` +
  `${fluxJustAbove.toExponential(1)} W/m2`);

// ---------------------------------------------------------------------------
// 3. The single-phase film: forced and still as ONE coefficient
// ---------------------------------------------------------------------------
// What replaced the flat H_TUBE_NATURAL standing branch. The property of the
// combination that matters is not any one value: it is that the two mechanisms
// TRADE OFF as the flow rate moves, smoothly, with no branch - because the duty
// model now hands this one coefficient both of the fluids it touches, and a
// step in it would be a step in the plant's duty.
console.log('\n=== The single-phase tube film, forced (+) still (W/m2-K) ===');
// A representative economizer design point: compressed water around 275 C in
// a 20 mm tube bore at a high mass flux. Round stand-in numbers again - every
// check below is a ratio or a limit, so the exact point does not matter, and
// these are deliberately NOT any particular boiler's: a mass flux quoted to
// four figures is a per-tube flow area divided into a per-bundle flow, which
// for a real machine is design data. Rounded on purpose.
const ECO = { T: 550, rho: 760, bore: 0.020, G: 1500 };
const ecoCp = liquidSpecificHeat(ECO.T), ecoK = liquidThermalConductivity(ECO.T);
const hStill = NU_STILL_TUBE * ecoK / ECO.bore;
const film = (G: number) =>
  tubeSinglePhaseFilm(ECO.T, ECO.rho, ecoCp, ecoK, G, ECO.bore);
console.log(`  still-tube limit (Nu ${NU_STILL_TUBE}, k ${ecoK.toFixed(3)} W/m-K, ` +
  `${(1000 * ECO.bore).toFixed(0)} mm bore): ${hStill.toFixed(1)} W/m2-K` +
  `   [the flat standing branch was 250]`);
check(Math.abs(film(0).full - hStill) < 1e-9,
  `with nothing flowing the film must BE the still-tube limit, got ${film(0).full.toFixed(1)} ` +
  `against ${hStill.toFixed(1)}`);
check(Math.abs(film(0).still - hStill) < 1e-9,
  'the still share reported to the duty model must be that same limit');

console.log('\n  the trade-off across flow, at the economizer\'s own state:');
const sweep: Array<[number, number, number]> = [];
for (const G of [0, 0.1, 1, 10, 50, 200, 1000, ECO.G, 5000]) {
  const h = film(G).full;
  const forced = tubeSideFilm(ECO.T, ECO.rho, ecoCp, G, ECO.bore);
  sweep.push([G, h, forced]);
  console.log(`    G ${G.toFixed(1).padStart(7)} kg/m2-s   h ${h.toFixed(0).padStart(6)}` +
    `   forced alone ${forced.toFixed(0).padStart(6)}   still/h ${(100 * hStill / h).toFixed(1).padStart(5)}%`);
}
// HIGH FLOW: the still term is a conduction floor, so where the stream is
// doing the work the combination has to be the forced correlation and nothing
// else. At the design mass flux the cube root leaves it inside 0.01%.
const [, hDesignFilm, forcedDesign] = sweep.find(([G]) => G === ECO.G)!;
check(Math.abs(hDesignFilm - forcedDesign) < 1e-3 * forcedDesign,
  `at the design mass flux the film must be the forced film: ${hDesignFilm.toFixed(0)} ` +
  `against ${forcedDesign.toFixed(0)} W/m2-K`);
// MONOTONE AND SMOOTH everywhere between the two limits. Monotone because the
// forced term is; smooth in the sense the solver needs - no jump between
// neighbouring flows - which is the whole reason for the cube root rather than
// a max() or a branch at some Reynolds number. (The old pair stepped from the
// flat 4000 to a Reynolds-tapered film at exactly zero flow.)
let monotoneFilm = true, worstJump = 0, hLast = film(0).full;
for (let G = 1e-3; G < 1e4; G *= 1.05) {
  const h = film(G).full;
  if (h < hLast - 1e-12) monotoneFilm = false;
  worstJump = Math.max(worstJump, (h - hLast) / hLast);
  hLast = h;
}
console.log(`    monotone: ${monotoneFilm}, largest step between flows 5% apart: ` +
  `${(100 * worstJump).toFixed(2)}%`);
check(monotoneFilm, 'the combined film must rise monotonically with mass flux');
check(worstJump < 0.1,
  `the film must not jump between neighbouring flows - 5% more flow changed it by ` +
  `${(100 * worstJump).toFixed(1)}%`);
// And it is never below either mechanism alone: the cube root is a combination,
// not an average, so neither contribution can be lost by adding the other.
let dominates = true;
for (const [G, h, forced] of sweep) {
  if (h < forced - 1e-9 || h < hStill - 1e-9) dominates = false;
  if (!(h > 0) || !Number.isFinite(h)) dominates = false;
  void G;
}
check(dominates, 'the combined film must be at least each mechanism on its own, everywhere');

// The SUPERHEAT end of the same tube: dry steam conducts an order of magnitude
// worse than water, so its still film is an order of magnitude smaller - which
// is the half of the old constant's problem a single number could not fix (it
// was ~2x too large for the liquid end and ~13x too large for the steam end).
const SH = { T: 730, rho: 55, bore: 0.016, cp: 3000, k: 0.085 };
const hStillSteam = NU_STILL_TUBE * SH.k / SH.bore;
console.log(`\n  the same limit for superheated steam (k ${SH.k} W/m-K, 16 mm bore): ` +
  `${hStillSteam.toFixed(1)} W/m2-K`);
check(hStillSteam < 0.25 * hStill,
  `steam's still film must be far below water's: ${hStillSteam.toFixed(1)} against ` +
  `${hStill.toFixed(1)} W/m2-K`);
check(Math.abs(tubeSinglePhaseFilm(SH.T, SH.rho, SH.cp, SH.k, 0, SH.bore).full - hStillSteam) < 1e-9,
  'and a stalled superheater must sit on it');

// ---------------------------------------------------------------------------
// 4. Laminar burning velocity
// ---------------------------------------------------------------------------
const DELTA_U = reactionEnergyRelease(
  [gasParticipant('H2', 1), gasParticipant('O2', 0.5)], [waterVaporParticipant(1)]);
const DELTA_U_CO = reactionEnergyRelease(
  [gasParticipant('CO', 1), gasParticipant('O2', 0.5)], [gasParticipant('CO2', 1)]);

/** An H2-air mixture at hydrogen mole fraction x, as the operator sees it. */
function h2Air(x: number, steamFraction = 0, co2Fraction = 0) {
  const dry = 1 - x - steamFraction - co2Fraction;
  return {
    ncg: createGasComposition({
      H2: x, O2: 0.21 * dry, N2: 0.79 * dry, CO2: co2Fraction,
    }),
    steam: steamFraction,
  };
}

console.log('\n=== Laminar burning velocity of H2-air at 298 K (m/s) ===');
console.log('   x_H2    phi    S_L     measured');
// The measured curve this is built from, at the points worth pinning. Konnov
// (2008) / Lewis & von Elbe; 10-15% is the experimental scatter.
const MEASURED: Array<[number, number]> = [
  // x_H2, S_L
  [0.045, 0.13],
  [0.100, 0.40],
  [0.174, 0.95],
  [0.296, 2.10],
  [0.425, 3.05],
  [0.550, 2.50],
  [0.700, 0.80],
];
let worstS = 0;
for (const [x, ref] of MEASURED) {
  const m = h2Air(x);
  const s = laminarBurningVelocity(m.ncg, m.steam, T_REF, DELTA_U, DELTA_U_CO);
  const phi = x / (0.42 * (1 - x));
  const err = Math.abs(s - ref) / ref;
  worstS = Math.max(worstS, err);
  console.log(`  ${(100 * x).toFixed(1).padStart(5)}%  ${phi.toFixed(2).padStart(5)}  ` +
    `${s.toFixed(2).padStart(5)}   ${ref.toFixed(2).padStart(5)}   ${(100 * err).toFixed(0)}%`);
}
check(worstS < 0.35,
  `the correlation must follow the measured curve to within the gap between ` +
  `interpolation nodes, worst ${(100 * worstS).toFixed(0)}%`);

// The complaint that motivated the whole change.
const lean = h2Air(0.05);
const stoich = h2Air(0.296);
const sLean = laminarBurningVelocity(lean.ncg, lean.steam, T_REF, DELTA_U, DELTA_U_CO);
const sStoich = laminarBurningVelocity(stoich.ncg, stoich.steam, T_REF, DELTA_U, DELTA_U_CO);
console.log(`\n  5% H2 burns at ${sLean.toFixed(2)} m/s, stoichiometric at ` +
  `${sStoich.toFixed(2)} m/s - a factor of ${(sStoich / sLean).toFixed(0)}. ` +
  `The constant gave both 3 m/s.`);
check(sStoich / sLean > 8,
  `a barely-flammable cloud must burn far slower than a stoichiometric one, got ` +
  `${(sStoich / sLean).toFixed(1)}x`);

console.log('\n  the peak sits RICH of stoichiometric:');
let best = { x: 0, s: 0 };
for (let x = 0.05; x < 0.72; x += 0.005) {
  const m = h2Air(x);
  const s = laminarBurningVelocity(m.ncg, m.steam, T_REF, DELTA_U, DELTA_U_CO);
  if (s > best.s) best = { x, s };
}
const phiPeak = best.x / (0.42 * (1 - best.x));
console.log(`    peak ${best.s.toFixed(2)} m/s at ${(100 * best.x).toFixed(0)}% H2 (phi ${phiPeak.toFixed(2)})`);
check(phiPeak > 1.4 && phiPeak < 2.4,
  `the H2-air peak is measured near phi 1.7-1.8, got ${phiPeak.toFixed(2)}`);

console.log('\n  both limits fall out of the correlation:');
for (const x of [0.02, 0.035, 0.80, 0.90]) {
  const m = h2Air(x);
  const s = laminarBurningVelocity(m.ncg, m.steam, T_REF, DELTA_U, DELTA_U_CO);
  console.log(`    ${(100 * x).toFixed(1).padStart(5)}% H2: ${s.toFixed(3)} m/s`);
  check(s < 0.12, `outside the flammable range the front must barely move (${(100 * x)}% H2 gave ${s})`);
}

console.log('\n  steam and CO2 inert, and CO2 harder (it is the better heat sink):');
const diluted: Array<[string, number]> = [];
for (const f of [0, 0.2, 0.4, 0.55]) {
  // Hold the H2:air ratio stoichiometric and replace the rest with diluent.
  const steam = h2Air(0.296 * (1 - f), f);
  const co2 = h2Air(0.296 * (1 - f), 0, f);
  const sSteam = laminarBurningVelocity(steam.ncg, steam.steam, 400, DELTA_U, DELTA_U_CO);
  const sCO2 = laminarBurningVelocity(co2.ncg, co2.steam, 400, DELTA_U, DELTA_U_CO);
  diluted.push([`steam ${(100 * f).toFixed(0)}%`, sSteam]);
  console.log(`    ${(100 * f).toFixed(0).padStart(3)}% diluent:  steam ${sSteam.toFixed(2)} m/s   ` +
    `CO2 ${sCO2.toFixed(2)} m/s`);
  if (f > 0) {
    check(sCO2 < sSteam,
      `CO2 must inert harder than steam at ${(100 * f).toFixed(0)}% - its molar heat ` +
      `capacity is larger (${sCO2.toFixed(2)} vs ${sSteam.toFixed(2)} m/s)`);
  }
}
check(diluted[diluted.length - 1][1] < 0.5 * diluted[0][1],
  `55% steam must slow the flame markedly: ${diluted[diluted.length - 1][1].toFixed(2)} ` +
  `against ${diluted[0][1].toFixed(2)} m/s dry`);

console.log('\n  preheat raises the burning velocity:');
for (const T of [298.15, 400, 500, 700]) {
  const m = h2Air(0.296);
  const s = laminarBurningVelocity(m.ncg, m.steam, T, DELTA_U, DELTA_U_CO);
  console.log(`    ${T.toFixed(0).padStart(4)} K: ${s.toFixed(2)} m/s ` +
    `(x${(s / sStoich).toFixed(2)})`);
}
const s500 = laminarBurningVelocity(h2Air(0.296).ncg, 0, 500, DELTA_U, DELTA_U_CO);
// Measured H2-air preheat response is about S_L ~ T^1.7, i.e. 2.4x from 298 to
// 500 K. Deriving it from transport plus reaction rate gives ~2.0 - the
// under-prediction the correlation's comment states.
console.log(`    500/298 ratio ${(s500 / sStoich).toFixed(2)} (measured ~2.4 from S_L ~ T^1.7)`);
check(s500 / sStoich > 1.5 && s500 / sStoich < 3.0,
  `the preheat response must be in the measured range, got ${(s500 / sStoich).toFixed(2)}x`);

console.log('\n  oxygen starvation and a fuel-free gas both give no flame:');
for (const [label, comp] of [
  ['no O2', createGasComposition({ H2: 0.3, N2: 0.7 })],
  ['no fuel', createGasComposition({ O2: 0.21, N2: 0.79 })],
  ['nothing', createGasComposition({})],
] as Array<[string, ReturnType<typeof createGasComposition>]>) {
  const s = laminarBurningVelocity(comp, 0, T_REF, DELTA_U, DELTA_U_CO);
  console.log(`    ${label.padEnd(8)} ${s.toFixed(3)} m/s`);
  check(s === 0, `${label} must give exactly zero burning velocity, got ${s}`);
}

// ---------------------------------------------------------------------------
console.log('');
if (failures > 0) {
  console.log(`FAILED: ${failures} check${failures === 1 ? '' : 's'}`);
  process.exit(1);
}
console.log('check-film-correlations: all checks passed');
