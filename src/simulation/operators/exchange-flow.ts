/**
 * Two-way (exchange) flow along one flow path.
 *
 * A connection carries ONE mass flow, so through it a fluid can only go one
 * way at a time. Neither a hole in a wall nor a pipe works like that: when
 * the fluids on its two ends differ in density, the heavy one runs one way
 * while the light one comes back the other - water draining out of a torn
 * tank while air bubbles in over it, cold building air flowing into a vessel
 * under the hot helium leaving it, a helium-filled standpipe slowly trading
 * its contents with the air volume it hangs off.
 *
 * Without this a sealed tank torn below its water line can only lose water
 * as fast as something else makes room for it (it sat in a knife-edge
 * manometer balance, draining at 0.85 kg/s through a 42 cm tear, and any
 * disturbance tipped it into alternating whole-opening slugs of air and
 * water - see xe100-dlofc's RCCS tank before it had a vacuum breaker). And
 * two DEAD-END volumes on one path could never mix at all, however different
 * their contents: zero net flow is the right answer for the momentum
 * equation, and it used to be the end of the story. In reality they overturn,
 * on a timescale of minutes to hours whenever the densities differ - fast
 * enough to matter, and some four orders of magnitude faster than the
 * molecular diffusion that is the only thing left when they do not (that
 * floor is path-diffusion.ts).
 *
 * THE MODEL: layered flow through the path's vertical extent H, of width
 * W = A/H (an area A spread over that extent). Over H the pressure
 * difference between the two ends varies linearly with height at g*drho per
 * metre, crossing zero at a neutral plane z_n. Below it the heavy fluid
 * flows one way, above it the light fluid comes back, each layer by the loss
 * law at its own density:
 *
 *   v_h(z) = Cd sqrt(2 g drho (z_n - z) / rho_h),   z < z_n
 *   v_l(z) = Cd sqrt(2 g drho (z - z_n) / rho_l),   z > z_n
 *
 *   Q_h(z_n) = (2/3) Cd W sqrt(2 g drho / rho_h) [z_n^1.5 - (z_n - H)_+^1.5]
 *   Q_l(z_n) = (2/3) Cd W sqrt(2 g drho / rho_l) [(H - z_n)^1.5 - (-z_n)_+^1.5]
 *
 * At zero net flow and similar densities this is the classic buoyant
 * exchange through a vertical opening, (Cd/3) W sqrt(g' H^3) with
 * g' = g drho / rho (Brown & Solvason); the per-density form keeps it right
 * for water against gas, where the neutral plane sits high and the gas comes
 * in fast through a thin top slice. Since W H^1.5 = A sqrt(H), the capacity
 * is A Cd sqrt(g' H) - the gravity-current scaling - so a thin horizontal
 * slit exchanges far less than a square hole of the same area, and a tall
 * path far more than a flat one.
 *
 * THE VERTICAL EXTENT the buoyancy acts over is the bore ACROSS the path
 * plus the rise ALONG it - one sorting sideways, one overturning - so that
 * one law covers a hole in a wall, a horizontal line and a riser without a
 * regime test, and a hole (dz = 0) lands on exactly the opening model. The
 * rise counts only when the path is upside down, heavy fluid at its top; a
 * riser the right way up is stably stratified and has no exchange at all,
 * which leaves molecular diffusion as the only thing mixing it. See the
 * extent derivation in the body.
 *
 * THE LOSS COEFFICIENT is whichever the connection declares. An opening
 * declares a discharge coefficient; a pipe declares a K-factor, and the two
 * are the same statement: K is defined by dP = K rho v^2/2, so
 * v = sqrt(2 dP/(rho K)) = (1/sqrt(K)) sqrt(2 dP/rho), i.e. Cd = 1/sqrt(K).
 * A pipe's K already carries its length and fittings, so a longer line
 * exchanges more slowly on the same head, and since K grows with length
 * while H grows with rise, a tall line's exchange saturates instead of
 * running away as sqrt(H).
 *
 * TWO THINGS HOLD A GAS-LIQUID INTERFACE that do not apply between fluids
 * of one phase, and both are in series with the law above:
 *
 *  - CAPILLARY RETENTION. A meniscus in a bore D holds up to 4 sigma / D.
 *    Below that head the liquid does not fall at all - a narrow vertical
 *    line full of water over gas just hangs there, which is why a drinking
 *    straw keeps its contents. Subtracted from the buoyancy head, it
 *    reproduces the Rayleigh-Taylor cutoff (a tube narrower than the Taylor
 *    wavelength is stable) without a separate test for it.
 *
 *  - COUNTER-CURRENT FLOODING. Gas coming up a duct against liquid running
 *    down tears at it, and past a point the two cannot pass each other.
 *    Wallis: j_g*^0.5 + j_l*^0.5 = C with j_i* = j_i sqrt(rho_i/(g D drho)),
 *    C = 0.88. At equal counter-current volume flows Q through area A this
 *    solves in closed form,
 *        Q_flood = A C^2 sqrt(g D drho) / (rho_g^0.25 + rho_l^0.25)^2,
 *    and it is far more restrictive than free fall: it, not the head, is
 *    what sets how fast a vertical line drains against its own vent.
 *
 * Both are weighted by how much of this exchange really is gas against
 * liquid (the liquid share of the heavy stream times the vapour share of the
 * light one), so they vanish smoothly for a same-phase density difference -
 * helium against air, hot water against cold - where neither applies.
 * Flooding is weighted once more, by how much of a DUCT the path is - its run
 * measured in bores, L/(L+D). Flooding is the instability of a shared
 * traverse, so it takes a length of pipe for the rising gas to shear at the
 * falling film; a hole in a wall has none, and there the fadeout of the
 * layered law at large net flow already is its flooding limit. See
 * ductLikeness.
 *
 * NET FLOW: the connection's own momentum equation already sets the net flow
 * along the path (pressure-driven, single phase at the donor's density).
 * This module does not touch it. It finds the neutral plane that reproduces
 * that net volume flow, Q_h - Q_l = Q_net, and adds only the COUNTER-CURRENT
 * part, min(Q_h, Q_l), as two equal-volume legs (heavy one way, light the
 * other). As the net flow grows in either direction the neutral plane leaves
 * the extent and the exchange fades to zero - that flooding limit falls out
 * of the same layered law, with nothing added. Equal volumes mean the legs
 * move no net volume along the path, so they leave the pressure balance that
 * sets the net flow alone, and for two rigid dead-end volumes they swap
 * equal volumes at equal pressure - i.e. equal moles of gas - so the trade
 * does not pump one up against the other.
 *
 * LAYERED ENDS. An opening the surface cuts across has water low in it and
 * gas high, and the two do not cross as a blend: the water runs out along the
 * bottom, over a weir, and the gas above it stands against gas. So where
 * either end is layered over the opening the same law is integrated layer by
 * layer (layeredStreams): the pressure difference is piecewise linear in
 * height, with the slope each pair of facing fluids gives it, and every strip
 * moves its own donor's fluid at that strip's density. With one fluid on each
 * side it is the closed form above.
 *
 * What each leg carries is the mix of the strips that run its way, handed on
 * with it (ExchangeLeg.draw) so that it is priced (FlowRateOperator.priceDraw)
 * as exactly the fluid it was sized as, and the pressure
 * solver books the legs as fixed flows so its closure sees their mass and
 * enthalpy. Their throughput is also what the material-Courant ceiling
 * limits the step by (rk45-solver.materialCourantDt): on a dead end the legs
 * are the ONLY transport, so a guard that watched conn.massFlowRate alone
 * would see an idle path and let the step run long enough to turn the node
 * over several times in one go.
 *
 * SCOPE: every path trades - gas against gas, liquid against liquid, warm
 * against cold, and liquid against gas - a hole in a wall and a pipe under
 * the one law, differing only in the geometry each declares. A shut valve or
 * governor stops the exchange with the flow (the trade needs the path open).
 * A check valve passes none, seated or (a simplification) open: see
 * pathExchange.
 * Holes in horizontal surfaces (Epstein's floor/ceiling exchange, where the
 * two streams must share one opening plane rather than stack across it) are
 * not modelled.
 */

import { SimulationState, FlowConnection, FlowNode } from '../types';
import {
  DrawComposition, drawAtEnd, drawCompositionAt, connectionRestriction, throttledFormK, findCheckValveForConnection, drawViscosity,
  nodeLiquidDensity, nodeVaporDensity, openingVoids,
} from './connection-hydraulics';
import { passageFriction, type FrictionPassage } from '../pipe-friction';
import { surfaceTension } from '../water-properties';

const G = 9.81;

/** Wallis counter-current flooding constant, j_g*^0.5 + j_l*^0.5 = C. */
const WALLIS_C = 0.88;

/**
 * How much of a DUCT a path is, 0 (a hole in a wall) to 1 (a pipe).
 *
 * Counter-current flooding is not a property of an opening, it is a property
 * of a shared traverse. Through a hole the two streams are side by side in the
 * one opening plane, each accelerating out of its own reservoir, and what
 * limits the counter-current is the orifice law and where the neutral plane
 * falls - which the layered law already has. In a pipe they have to travel
 * the run TOGETHER, the gas shearing at the liquid surface the whole way, and
 * past a point they cannot pass each other at all. Flooding is the
 * instability of that shared traverse, so what decides whether a path floods
 * is whether it HAS one.
 *
 * The length over which the instability needs to develop is the bore - that
 * is the scale in Wallis's own groups, j* ~ sqrt(rho/(g D drho)), and the
 * interfacial waves that choke the counter-current have the bore for a
 * wavelength. So the measure is the run in bores, L/D, and
 *
 *     ductLikeness = (L/D) / (1 + L/D) = L / (L + D)
 *
 * which is 0 for a hole with no run, a half at one bore of run, and tends to
 * 1 for anything long. One saturating parameter and no fitted constant; the
 * only modelling choice in it is that the transition sits at L ~ D, which is
 * the physical statement that the instability needs about a bore to grow.
 *
 * Wallis itself is length-independent - it is a local criterion for a duct,
 * not something that accumulates along one - so this weights WHETHER the
 * criterion applies, and never makes a long pipe stricter than Wallis.
 */
function ductLikeness(conn: FlowConnection): number {
  const L = conn.length;
  const D = conn.hydraulicDiameter;
  if (!(L > 0)) return 0;
  if (!(D > 0)) return 1;
  return L / (L + D);
}

export interface ExchangeLeg {
  conn: FlowConnection;
  /** true: this leg flows from conn.fromNodeId to conn.toNodeId */
  fromIsDonor: boolean;
  /** kg/s, positive */
  massFlow: number;
  /**
   * What the stream is made of - the very composition its volume was turned
   * into mass with. Whoever moves the leg prices it from this and never from
   * a draw of its own: a draw at the leg's mass flow reaches past the opening
   * (pullThroughVoid) for fluid the leg was not sized on, and then the two
   * legs no longer move equal volumes. At the brim of a full pool that turned
   * a 0.3 m3/s trade into 25 m3/s of air leaving with the water, which the
   * vent's net flow had to suck back in.
   */
  draw: DrawComposition;
}

export interface PathExchange {
  conn: FlowConnection;
  /** m3/s each way */
  volumeFlow: number;
  heavy: ExchangeLeg;
  light: ExchangeLeg;
}

/** Volume flow each way through the extent at neutral plane z (m from its bottom). */
function layerFlows(z: number, H: number, kh: number, kl: number): { Qh: number; Ql: number } {
  const p = (x: number) => (x > 0 ? x * Math.sqrt(x) : 0);
  return {
    Qh: kh * (p(z) - p(z - H)),
    Ql: kl * (p(H - z) - p(-z)),
  };
}

/**
 * The neutral plane at which Q_h - Q_l = qNet, for a qNet the extent can carry
 * (the caller has checked it lies between the two ends). Inside [0, H] that is
 *
 *     kh z^1.5 - kl (H - z)^1.5 = qNet
 *
 * whose left side rises monotonically, with a slope that is zero nowhere: so
 * Newton, falling back to bisection whenever a step would leave the bracket.
 * It lands on the same root as bisecting to the last bit, in about 5 passes.
 */
export function neutralPlane(qNet: number, H: number, kh: number, kl: number): number {
  let lo = 0, hi = H;
  // Start on the chord between the ends' net flows
  const p = H * Math.sqrt(H);
  let z = H * (qNet + kl * p) / ((kh + kl) * p);
  for (let i = 0; i < 100; i++) {
    const sz = Math.sqrt(z), sr = Math.sqrt(H - z);
    const f = kh * z * sz - kl * (H - z) * sr - qNet;
    if (f === 0) return z;
    if (f < 0) lo = z; else hi = z;
    let next = z - f / (1.5 * (kh * sz + kl * sr));
    if (!(next > lo && next < hi)) next = 0.5 * (lo + hi);
    if (Math.abs(next - z) <= 1e-15 * H) return next;
    z = next;
  }
  throw new Error(`[ExchangeFlow] no neutral plane found: qNet=${qNet} m3/s, H=${H} m, kh=${kh}, kl=${kl}.`);
}

/**
 * The least and greatest density any draw from a node can have. A draw is a
 * mix of the node's liquid and its vapour, so it lies between the two; a
 * single-phase node draws only the one. A boiler tube's draw comes off its
 * axial profile instead, and is left unbounded.
 */
function drawDensityBounds(node: FlowNode, out: { lo: number; hi: number }): void {
  if (node.otsg?.lastEval) { out.lo = 0; out.hi = Infinity; return; }
  const phase = node.fluid.phase;
  if (phase === 'vapor') { out.lo = out.hi = nodeVaporDensity(node); return; }
  const rhoL = nodeLiquidDensity(node);
  if (phase === 'liquid') { out.lo = out.hi = rhoL; return; }
  const rhoV = nodeVaporDensity(node);
  out.lo = Math.min(rhoL, rhoV);
  out.hi = Math.max(rhoL, rhoV);
}

/** One fluid's share of an opening. Layers run from the bottom up. */
interface Layer {
  /** Share of the opening's height */
  f: number;
  rho: number;
  /** Mass weights of the node's three draw zones in this layer */
  w: [number, number, number];
  /** Volume shares of water and of gas, for the interfacial limits */
  liquid: number;
  gas: number;
}

/**
 * What stands across an opening, bottom to top. A boiler tube has its
 * sections there; any other two-phase node what its void profile has.
 */
function openingLayers(
  node: FlowNode, comp: DrawComposition,
  elevation: number | undefined, phaseTolerance: number | undefined, opening: number,
): Layer[] {
  const uniform = (): Layer[] => [{
    f: 1, rho: comp.rho, w: [comp.wLiquid, comp.wMixture, comp.wVapor], liquid: comp.fLiquid, gas: comp.fVapor,
  }];
  if (comp.hZone) {
    const f = [comp.fLiquid, comp.fMixture, comp.fVapor];
    // A band this thin is the rounding left over from 1 - fLiquid - fVapor,
    // and its density would be noise over noise.
    const there = [0, 1, 2].filter(k => f[k] > 1e-9);
    if (there.length === 1) return uniform();
    const total = there.reduce((s, k) => s + f[k], 0);
    const w = [comp.wLiquid, comp.wMixture, comp.wVapor];
    return there.map(k => ({
      f: f[k] / total, rho: w[k] * comp.rho / f[k],
      w: [k === 0 ? 1 : 0, k === 1 ? 1 : 0, k === 2 ? 1 : 0],
      liquid: k === 0 ? 1 : 0, gas: k === 2 ? 1 : 0,
    }));
  }
  // (In a separator the water stands on the wall all round the opening, not
  // in the bottom of it: nothing to layer by height)
  if (comp.phase !== 'mixture' || node.swirl) return uniform();
  const layers = openingVoids(node, elevation, phaseTolerance, opening);
  if (layers.length === 1) return uniform();
  const rhoL = nodeLiquidDensity(node), rhoV = nodeVaporDensity(node);
  return layers.map(({ f, gas }) => {
    const rho = gas * rhoV + (1 - gas) * rhoL;
    const wV = gas * rhoV / rho;
    return { f, rho, w: [1 - wV, 0, wV], liquid: 1 - gas, gas };
  });
}

/** One of the two streams through a layered opening. */
interface Stream { Q: number; draw: DrawComposition }

/** Mean of sqrt(d) over the part of a strip where d > 0, times that part's
 *  share of the strip; d runs linearly from d0 to d1. */
function meanRoot(d0: number, d1: number): number {
  if (d0 <= 0 && d1 <= 0) return 0;
  const a = Math.sqrt(Math.max(0, d0)), b = Math.sqrt(Math.max(0, d1));
  const part = d0 > 0 && d1 > 0 ? 1 : Math.max(d0, d1) / Math.abs(d0 - d1);
  return part * (2 / 3) * (a * a + a * b + b * b) / (a + b);
}

/**
 * The two streams through an opening whose ends are layered.
 *
 * d(z) = (P_heavyEnd - P_lightEnd) at height z is piecewise linear: within
 * each strip it falls at g (rho_heavyEnd - rho_lightEnd). One constant is
 * free, and it is the one that gives the net volume flow. Where d > 0 the
 * heavy end's fluid at that height crosses, where d < 0 the light end's does,
 * each at sqrt(2|d|/rho) by its own density.
 *
 * Returns null when no height is left for a counter-current at this net flow.
 */
function layeredStreams(
  heavyLayers: Layer[], lightLayers: Layer[], H: number, CdW: number, qNet: number,
  compHeavy: DrawComposition, compLight: DrawComposition,
): { heavy: Stream; light: Stream } | null {
  // Strips: between every pair of neighbouring layer boundaries of either end
  const strips: Array<{ h: number; i: number; j: number; d0: number; d1: number }> = [];
  let i = 0, j = 0, z = 0, topI = heavyLayers[0].f, topJ = lightLayers[0].f, d = 0;
  let dMin = 0, dMax = 0;
  while (i < heavyLayers.length && j < lightLayers.length) {
    const top = Math.min(topI, topJ);
    const h = (top - z) * H;
    if (h > 0) {
      const d1 = d - G * (heavyLayers[i].rho - lightLayers[j].rho) * h;
      strips.push({ h, i, j, d0: d, d1 });
      d = d1; z = top;
      dMin = Math.min(dMin, d); dMax = Math.max(dMax, d);
    }
    if (topI <= topJ) { i++; if (i < heavyLayers.length) topI += heavyLayers[i].f; }
    else { j++; if (j < lightLayers.length) topJ += lightLayers[j].f; }
  }
  if (!(dMax > dMin)) return null;

  const qHeavy = heavyLayers.map(() => 0), qLight = lightLayers.map(() => 0);
  const net = (c: number): number => {
    qHeavy.fill(0); qLight.fill(0);
    let sum = 0;
    for (const s of strips) {
      const up = CdW * s.h * Math.SQRT2;
      const out = up * meanRoot(s.d0 + c, s.d1 + c) / Math.sqrt(heavyLayers[s.i].rho);
      const back = up * meanRoot(-s.d0 - c, -s.d1 - c) / Math.sqrt(lightLayers[s.j].rho);
      qHeavy[s.i] += out; qLight[s.j] += back;
      sum += out - back;
    }
    return sum;
  };
  // net(c) rises with c. At either end of this range one stream is gone.
  let lo = -dMax, hi = -dMin;
  let fLo = net(lo) - qNet, fHi = net(hi) - qNet;
  if (!(fLo < 0) || !(fHi > 0)) return null;
  // Regula falsi (Illinois), with a bisection whenever two passes have not
  // halved the bracket: net(c) goes as a square root where a strip of like
  // fluids reverses, and the secant alone crawls there.
  let c = 0, side = 0, width = hi - lo;
  for (let n = 0; ; n++) {
    if (n > 200) {
      throw new Error(`[ExchangeFlow] no neutral plane found in a layered opening: qNet=${qNet} m3/s, ` +
        `H=${H} m, bracket ${lo}..${hi} Pa.`);
    }
    c = (lo * fHi - hi * fLo) / (fHi - fLo);
    if (n % 3 === 2) {
      if (hi - lo > 0.5 * width) c = 0.5 * (lo + hi);
      width = hi - lo;
    }
    if (!(c > lo && c < hi)) c = 0.5 * (lo + hi);
    const f = net(c) - qNet;
    if (f === 0 || hi - lo <= 1e-14 * (dMax - dMin) || c === lo || c === hi) break;
    if (f < 0) { lo = c; fLo = f; if (side === -1) fHi *= 0.5; side = -1; }
    else { hi = c; fHi = f; if (side === 1) fLo *= 0.5; side = 1; }
  }
  const stream = (layers: Layer[], q: number[], comp: DrawComposition): Stream => {
    let Q = 0, m = 0;
    const w = [0, 0, 0];
    for (let k = 0; k < layers.length; k++) {
      const mk = q[k] * layers[k].rho;
      Q += q[k]; m += mk;
      for (let s = 0; s < 3; s++) w[s] += mk * layers[k].w[s];
    }
    if (!(Q > 0)) return { Q: 0, draw: comp };
    const wL = w[0] / m, wM = w[1] / m, wV = w[2] / m;
    // Volume shares, for the interfacial limits
    let fL = 0, fV = 0;
    for (let k = 0; k < layers.length; k++) {
      fL += layers[k].liquid * q[k] / Q;
      fV += layers[k].gas * q[k] / Q;
    }
    return { Q, draw: {
      ...comp, phase: wL === 1 ? 'liquid' : wV === 1 ? 'vapor' : 'mixture',
      fLiquid: fL, fMixture: Math.max(0, 1 - fL - fV), fVapor: fV,
      wLiquid: wL, wMixture: wM, wVapor: wV, rho: m / Q,
    } };
  };
  return { heavy: stream(heavyLayers, qHeavy, compHeavy), light: stream(lightLayers, qLight, compLight) };
}

const boundsFrom = { lo: 0, hi: 0 }, boundsTo = { lo: 0, hi: 0 };

/**
 * Whether a path could trade with a given end the heavy one, judged on the
 * density bounds alone - an upper bound on what pathExchange would work out
 * from the draws, so a "no" is certain and a "maybe" settles nothing.
 *
 * With H the extent and C = (2/3) Cd A sqrt(2 g H), a counter-current survives
 * only while the net MASS flow is under
 *   C sqrt(drho rho_h)  running the heavy fluid's way (heavy donor), or
 *   C sqrt(drho rho_l)  running the light fluid's way,
 * (|qNet| < k H^1.5 in the layered law, times the donor's density). Capillary
 * retention only lowers these. Each is taken at the densities that make it
 * largest. A layered end can do better than a uniform one, up to the whole
 * head over the whole opening (1 for 2/3) and with its lightest fluid moving
 * the volume, so a two-phase end is given that much.
 */
function mayTrade(
  heavy: { lo: number; hi: number }, light: { lo: number; hi: number },
  H: number, CdA: number, wHeavyWay: number,
): boolean {
  if (!(H > 0)) return false;
  const dRhoMax = heavy.hi - light.lo;
  if (!(dRhoMax > 0)) return false;
  const donor = wHeavyWay >= 0 ? heavy : light;
  const layered = heavy.hi > heavy.lo || light.hi > light.lo;
  const wMax = CdA * Math.sqrt(2 * G * H * dRhoMax)
    * (layered ? donor.hi / Math.sqrt(donor.lo) : (2 / 3) * Math.sqrt(donor.hi));
  // The margin is for rounding: the bound and the full answer reach the same
  // number by different arithmetic.
  return Math.abs(wHeavyWay) <= wMax * (1 + 1e-9);
}

// Scratch for the draws, consumed within each pathExchange call and never
// retained (a leg takes a copy).
const scratchFrom: DrawComposition = {
  phase: 'mixture', fLiquid: 0, fMixture: 1, fVapor: 0,
  wLiquid: 0, wMixture: 1, wVapor: 0, rho: 0,
};
const scratchTo: DrawComposition = {
  phase: 'mixture', fLiquid: 0, fMixture: 1, fVapor: 0,
  wLiquid: 0, wMixture: 1, wVapor: 0, rho: 0,
};
const scratchNet: DrawComposition = {
  phase: 'mixture', fLiquid: 0, fMixture: 1, fVapor: 0,
  wLiquid: 0, wMixture: 1, wVapor: 0, rho: 0,
};

/**
 * How much slower a buoyancy head (Pa) drives fluid through a path with fuel
 * in it, a bed of pebbles or a bundle of rods, than through its form loss alone (Cd): the speed v at which
 *   head = rho v²/(2 Cd²) + the bed's own loss at v,
 * over the speed without the bed. Taken once, at the two ends' mean density and
 * viscosity. The loss is convex and rising in v, so Newton's method comes down
 * on it from the bed-free speed without overshooting.
 */
function bedShare(
  bed: readonly FrictionPassage[], Cd: number, A: number, head: number, rho: number, mu: number,
): number {
  const free = Cd * Math.sqrt(2 * head / rho);
  let v = free;
  for (let i = 0; i < 50; i++) {
    const { dP, slope } = passageFriction(bed, rho * A * v, rho, mu);
    const step = (rho * v * v / (2 * Cd * Cd) + dP - head) / (rho * v / (Cd * Cd) + slope * rho * A);
    v -= step;
    if (Math.abs(step) < 1e-9 * v) return v / free;
  }
  throw new Error(`[ExchangeFlow] no speed found through the fuel: head ${head} Pa, rho ${rho}, mu ${mu}, Cd ${Cd}.`);
}

/**
 * The exchange along one path, or null when there is none (equal densities,
 * nothing on one end, a shut valve, a check valve, a net flow beyond what the path can carry
 * against a counter-current, or a gas-liquid interface its bore holds up).
 */
export function pathExchange(state: SimulationState, conn: FlowConnection): PathExchange | null {
  const fromNode = state.flowNodes.get(conn.fromNodeId);
  const toNode = state.flowNodes.get(conn.toNodeId);
  if (!fromNode || !toNode) return null;
  const A = conn.flowArea;
  if (!(A > 0)) return null;
  if (!hasContent(fromNode) || !hasContent(toNode)) return null;

  // A shut valve or governor carries no exchange either: the trade needs the
  // path open, and the momentum equation has already decayed the net flow to
  // zero through the same switch.
  const restriction = connectionRestriction(state, conn, toNode);
  if (restriction.valveClosed || restriction.governorClosed) return null;

  // Nor does a check valve. Seated, the disc is a wall to both streams. The
  // net flow cannot say this for us - the two legs cancel, so a line trading
  // water for steam straight through a seated valve reads as no flow at all.
  // (Unguarded, a deaerator drained down its bleed line onto the turbine.)
  //
  // OPEN, passing none is a SIMPLIFICATION (agreed with Erick, 2026-12-23).
  // It is right where the cracking pressure beats the buoyancy head across
  // the bore, g*drho*D - 10 kPa against 3 kPa for water and steam in a 0.3 m
  // line - since the pressure drop is then forward everywhere on the disc. A
  // wide valve with a light flap, barely open, would really let a little
  // back. The disc's lift is not modelled, so there is no honest area to give
  // that trickle, and blocking only the seated state would switch the whole
  // exchange on and off as the net flow hovers about zero.
  if (findCheckValveForConnection(state, conn.id)) return null;

  // The loss coefficient: a break declares a discharge coefficient, a pipe a
  // K-factor, and Cd = 1/sqrt(K) is the same statement (see header). The
  // throttled K is the one the momentum equation uses, so a part-open valve
  // slows the exchange exactly as much as it slows the flow.
  let Cd: number;
  if (conn.isBreakConnection) {
    Cd = conn.breakDischargeCoeff!;
    if (!(Cd > 0)) {
      throw new Error(`[ExchangeFlow] break '${conn.id}' has no discharge coefficient (${conn.breakDischargeCoeff}).`);
    }
  } else {
    // NOT converted to the Reynolds-dependent friction model, deliberately.
    // The three copies of this `|| 10` in the momentum path are gone
    // (connectionFormK, pipe-friction.ts), but a counter-current exchange is
    // the one place the substitution cannot be made yet: its resistance has
    // to be evaluated at the EXCHANGE's own velocity, which is what this Cd
    // is about to be used to compute, not at the connection's net flow -
    // which is near zero in exactly the stratified, nothing-net-flowing case
    // this routine exists for, and would read the laminar branch and shut the
    // exchange off. Closing that loop needs a self-consistent solve for the
    // exchange velocity, which is a separate piece of work. Until then this
    // stays a FORM-loss K with its old default, and the path's wall friction
    // is only felt by the net flow. Fuel in the path is the
    // exception, and is priced below (bedShare): it is most of the resistance.
    const K_base = conn.resistanceCoeff || 10;
    const K_eff = throttledFormK(K_base, restriction);
    if (!(K_eff > 0)) {
      throw new Error(`[ExchangeFlow] path '${conn.id}' has no usable resistance (K=${K_eff}, base=${conn.resistanceCoeff}).`);
    }
    Cd = 1 / Math.sqrt(K_eff);
  }

  const H_opening = conn.fromOpeningHeight ?? conn.toOpeningHeight ?? conn.hydraulicDiameter;
  if (!(H_opening > 0)) {
    throw new Error(`[ExchangeFlow] path '${conn.id}' has no opening height or diameter (${H_opening}).`);
  }

  // === The vertical extent the buoyancy acts over ===
  //
  // Two different geometries contribute to it, and WHICH of them a path has
  // is a matter of how it is hung rather than a regime to test for.
  //
  //  - ACROSS the bore. Two fluids meeting along a horizontal line sort
  //    themselves across it, heavy along the bottom and light back over the
  //    top: the classic lock exchange, over a vertical extent of one bore.
  //    This is the whole of a hole in a wall. It needs the bore to lie
  //    across the gravity vector, so it goes with the run's HORIZONTALITY -
  //    a vertical bore presents a flat interface, which has no extent to
  //    sort across.
  //
  //  - ALONG the run. A rise of |dz| with the HEAVY fluid at its top is
  //    upside down, and overturns through the whole rise - that rise ADDS to
  //    the extent. With the heavy fluid at the bottom the trade would have to
  //    LIFT it, and the rise SUBTRACTS: sorting across the bore moves fluid
  //    between points at one elevation, and it cannot carry the heavy fluid
  //    uphill as well. (Getting that sign wrong lets a sump lock-exchange its
  //    water up a suction line into the dry pump standing above it, where it
  //    flashes - the pump went to 150 K, below the model's ice floor. What a
  //    real suction line does is hold the water part-way up and stand there,
  //    which is the hanging interface in connection-hydraulics.)
  //
  // So the rise is SIGNED, and the extent is what is left of the bore after
  // paying it. One expression covers every orientation: a hole is its bore, a
  // horizontal line is its bore, an upside-down riser is its rise, and a
  // right-way-up riser is nothing at all - leaving molecular diffusion as the
  // only thing that mixes it (path-diffusion.ts). Nothing steps anywhere: the
  // extent is continuous in dz, and it passes through zero rather than
  // switching.
  const dz = conn.elevation || 0;   // + = `to` is the higher end
  // sin/cos of the run's inclination. A path declaring more rise than length
  // is simply vertical (its length is at least its rise, by geometry).
  const sinTheta = conn.length > 0 ? Math.min(1, Math.abs(dz) / conn.length) : 1;
  const cosTheta = Math.sqrt(1 - sinTheta * sinTheta);
  const acrossBore = H_opening * cosTheta, rise = Math.abs(dz);

  // Most paths carry far too much net flow, or slope the wrong way, for
  // anything to run against it, and the density bounds alone show that. Asked
  // before the draws, which are what this routine costs.
  drawDensityBounds(fromNode, boundsFrom);
  drawDensityBounds(toNode, boundsTo);
  const w = conn.massFlowRate;
  if (!mayTrade(boundsFrom, boundsTo, acrossBore + (dz < 0 ? 1 : -1) * rise, Cd * A, w)
    && !mayTrade(boundsTo, boundsFrom, acrossBore + (dz > 0 ? 1 : -1) * rise, Cd * A, -w)) {
    return null;
  }

  // The two ends' contents, each averaged over its own OPENING: the declared
  // height, or the line's bore when none is. (The net flow samples a point
  // when none is declared; two streams side by side need the opening they
  // share.) A film of water on the floor of a pump casing is clear liquid at
  // the nozzle's height, and only the bore says how little of it is wet. The
  // line's climb is no part of it: that is outside the vessel, and averaging
  // over it had a nozzle standing in steam draw the water metres below it.
  const compFrom = drawCompositionAt(
    fromNode, conn.fromElevation, 0, conn.fromPhaseTolerance,
    conn.fromOpeningHeight ?? conn.hydraulicDiameter, scratchFrom);
  const rhoFrom = compFrom.rho;
  const fLiquidFrom = compFrom.fLiquid, fVaporFrom = compFrom.fVapor;
  const compTo = drawCompositionAt(
    toNode, conn.toElevation, 0, conn.toPhaseTolerance,
    conn.toOpeningHeight ?? conn.hydraulicDiameter, scratchTo);
  const rhoTo = compTo.rho;
  const fLiquidTo = compTo.fLiquid, fVaporTo = compTo.fVapor;

  if (!(rhoFrom > 0) || !(rhoTo > 0)) return null;
  const dRho = Math.abs(rhoFrom - rhoTo);
  if (!(dRho > 0)) return null;
  const heavyIsFrom = rhoFrom > rhoTo;
  const rhoH = heavyIsFrom ? rhoFrom : rhoTo;
  const rhoL = heavyIsFrom ? rhoTo : rhoFrom;

  // Now the extent the buoyancy actually acts over: the bore across the path,
  // plus the rise if the path is upside down, less the rise it would have to
  // lift the heavy fluid through if it is not.
  const heavyIsUpper = heavyIsFrom ? dz < 0 : dz > 0;
  const H = acrossBore + (heavyIsUpper ? 1 : -1) * rise;
  if (!(H > 0)) return null;        // nothing left after paying the lift
  const W = A / H;

  // How much of this trade really is gas against liquid: the liquid share of
  // the heavy stream times the vapour share of the light one. The two
  // interfacial limits below apply to that much of it and fade out smoothly
  // for a same-phase density difference, where neither is physical.
  //
  // Read off the AREA fractions, not the mass-flow weights. What the layered
  // geometry is asking is how much of the opening has liquid on one side and
  // gas on the other, which is an area question; a draw can be a third vapour
  // BY MASS and still be essentially all gas by volume (a pump casing at
  // 3.9 kg/m3 reported wVapor = 0.31, so a measure built on the mass weights
  // called it two thirds a liquid-liquid trade and let a 7.6 kg/s leg
  // through).
  const phiInterface = (heavyIsFrom ? fLiquidFrom : fLiquidTo) * (heavyIsFrom ? fVaporTo : fVaporFrom);

  // Capillary retention: a meniscus in this bore holds 4 sigma / D of head,
  // and only the buoyancy head beyond that drives anything. Scales the whole
  // layered law by sqrt of the surviving head fraction (Q goes as sqrt(head)).
  let headFactor = 1;
  if (phiInterface > 0) {
    const T_interface = heavyIsFrom ? fromNode.fluid.temperature : toNode.fluid.temperature;
    const sigma = surfaceTension(T_interface);
    const dP_capillary = phiInterface * 4 * sigma / conn.hydraulicDiameter;
    const dP_buoyancy = dRho * G * H;
    if (!(dP_buoyancy > dP_capillary)) return null;
    headFactor = Math.sqrt(1 - dP_capillary / dP_buoyancy);
  }

  const bed = conn.frictionPassages?.filter(p => p.pebbleDiameter || p.amongRods);
  if (bed?.length) {
    Cd *= bedShare(bed, Cd, A, dRho * G * H, (rhoFrom + rhoTo) / 2,
      (drawViscosity(fromNode, compFrom) + drawViscosity(toNode, compTo)) / 2);
  }

  const kh = (2 / 3) * Cd * W * headFactor * Math.sqrt(2 * G * dRho / rhoH);
  const kl = (2 / 3) * Cd * W * headFactor * Math.sqrt(2 * G * dRho / rhoL);

  // The connection's net volume flow, signed in the heavy fluid's direction
  // of travel (heavy end -> light end), at the density of what it carries:
  // the same draw the momentum solve and the transport give it
  const rhoDonor = w === 0 ? 1
    : drawAtEnd(w > 0 ? fromNode : toNode, conn, w > 0, w, scratchNet).rho;
  const qFromTo = w / rhoDonor;
  const qNet = heavyIsFrom ? qFromTo : -qFromTo;

  const layersFrom = openingLayers(fromNode, compFrom, conn.fromElevation, conn.fromPhaseTolerance,
    conn.fromOpeningHeight ?? conn.hydraulicDiameter);
  const layersTo = openingLayers(toNode, compTo, conn.toElevation, conn.toPhaseTolerance,
    conn.toOpeningHeight ?? conn.hydraulicDiameter);
  let x: number, drawH: DrawComposition, drawL: DrawComposition, phiStreams: number;
  if (layersFrom.length === 1 && layersTo.length === 1) {
    // Q_h - Q_l rises monotonically with z_n; past either end of the extent
    // one layer is gone and nothing runs counter to the other
    const atBottom = layerFlows(0, H, kh, kl);
    const atTop = layerFlows(H, H, kh, kl);
    if (!(qNet > atBottom.Qh - atBottom.Ql) || !(qNet < atTop.Qh - atTop.Ql)) return null;
    const f = layerFlows(neutralPlane(qNet, H, kh, kl), H, kh, kl);
    x = Math.min(f.Qh, f.Ql);
    drawH = { ...(heavyIsFrom ? compFrom : compTo) };
    drawL = { ...(heavyIsFrom ? compTo : compFrom) };
    phiStreams = phiInterface;
  } else {
    const s = layeredStreams(
      heavyIsFrom ? layersFrom : layersTo, heavyIsFrom ? layersTo : layersFrom,
      H, Cd * W * headFactor, qNet,
      heavyIsFrom ? compFrom : compTo, heavyIsFrom ? compTo : compFrom);
    if (!s) return null;
    x = Math.min(s.heavy.Q, s.light.Q);
    drawH = s.heavy.draw;
    drawL = s.light.draw;
    phiStreams = drawH.fLiquid * drawL.fVapor;
  }
  if (!(x > 0)) return null;

  // Counter-current flooding, in series with the layered law (resistances on
  // one head add as 1/Q^2). Wallis at equal counter-current volume flows,
  // weighted by how much of this trade is gas against liquid AND by how much
  // of the path is RUN rather than opening: flooding is a duct phenomenon -
  // it takes a length of pipe for the rising gas to shear at the falling
  // film. A hole in a wall has no run, and for an opening the fadeout of the
  // layered law at large net flow already IS its flooding limit.
  // NOT YET ON FOR PIPES - the gas-against-liquid share of the trade runs
  // only through a declared opening, and a path's same-phase share is
  // unaffected either way. This is a scope limit, not physics, and it is here
  // because the flooding weight below is wrong for a horizontal pipe: it
  // weights by the RISE, which is zero there, so a 15 m line would trade
  // water for air under the bare orifice law as though it were a hole in a
  // wall. That is not a small difference. Every unpiped nozzle the factory
  // opens to the surrounding air is such a path (openLoosePortsToSurroundings),
  // and it made a dry pump's open nozzle pour 126 kg/s of water onto the
  // ground and suck air back in, priming a pump that must stay air-bound
  // (test-pump-placement).
  //
  // The fix is to weight flooding by how DUCT-like the path is - its length
  // against its bore, which is what decides whether the rising gas has a run
  // to shear the falling film along - rather than by its rise. A hole has no
  // run and keeps the orifice law; a pipe gets the Wallis limit. That changes
  // validated break numbers a second time (~8% on the torn tank), so it wants
  // deciding rather than assuming. Same-phase exchange - the dead-end mixing
  // this work is for - is complete and unaffected.
  // An exact test, not a partial scaling: scaling the rate by the same-phase
  // share of the opening leaves a fraction of a WATER-against-gas trade,
  // priced at the liquid's density - 3.1 kg/s on a line whose draws were 80%
  // liquid - and a fifth of a rate that should not be running at all is not a
  // gas-against-gas trade by any reading. For a same-phase pair the heavy
  // draw holds no liquid area at all, so phi is exactly 0 and this is a
  // robust gate rather than a knife edge; where it does bite, the exchange
  const phiFlood = phiStreams * ductLikeness(conn);
  if (phiFlood > 0) {
    const D = conn.hydraulicDiameter;
    const quarter = Math.pow(drawL.rho, 0.25) + Math.pow(drawH.rho, 0.25);
    const qFlood = A * WALLIS_C * WALLIS_C * Math.sqrt(G * D * Math.abs(drawH.rho - drawL.rho)) / (quarter * quarter);
    if (!(qFlood > 0)) return null;
    const ratio = x / qFlood;
    x /= Math.sqrt(1 + phiFlood * ratio * ratio);
    if (!(x > 0)) return null;
  }

  return {
    conn,
    volumeFlow: x,
    heavy: { conn, fromIsDonor: heavyIsFrom, massFlow: x * drawH.rho, draw: drawH },
    light: { conn, fromIsDonor: !heavyIsFrom, massFlow: x * drawL.rho, draw: drawL },
  };
}

function hasContent(node: FlowNode): boolean {
  if (node.isBoundary) return true;
  const n = node.fluid.ncg;
  let moles = 0;
  if (n) for (const k in n) moles += (n as any)[k] ?? 0;
  return node.fluid.mass > 0 || moles > 0;
}

/** Every path's exchange in the state, as legs. */
export function exchangeLegs(state: SimulationState): ExchangeLeg[] {
  const legs: ExchangeLeg[] = [];
  for (const conn of state.flowConnections) {
    const ex = pathExchange(state, conn);
    if (!ex) continue;
    legs.push(ex.heavy, ex.light);
  }
  return legs;
}
