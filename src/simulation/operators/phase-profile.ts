/**
 * Where the steam and the water stand in a two-phase node.
 *
 * Steam that enters below the surface has to rise through the water to reach
 * the steam space, and while it is on its way it is froth. Water that enters
 * above the surface has to fall through the steam, and while it is on its way
 * it is spray. Neither mixes anything beyond its own path: a feedwater ring a
 * hand's breadth over the level wets a hand's breadth of steam, and a riser
 * that lets go of its steam at the top of an annulus froths the water above
 * that point, not below it. So what is in transit at each height follows from
 * what enters where, how fast it drifts, and what sweeps it along:
 *
 *   void in the water     a(z) = S / (S + O + A u)
 *
 *   S   steam entering (or boiling off) below z, m3/s
 *   O   water leaving above z: it takes bubbles with it
 *   u   how fast steam drifts through a mixture of that void (Harmathy, on
 *       the density of the mixture itself)
 *
 * and the same with the phases exchanged for the water in the steam. With no
 * through-flow this is the pool void law S/(S + A u); with a flow much faster
 * than the drift it is the void of the stream itself, i.e. no slip.
 *
 * Carry-under and carryover: water going down faster than bubbles rise takes
 * steam down with it, the share 1 - u/v of what enters it, and steam going up
 * faster than drops fall takes water up by the same rule.
 *
 * The two-phase level is then wherever it has to be for the node to hold the
 * steam it holds, so no profile here can create or lose any.
 *
 * What enters and leaves is the node's PhaseTraffic: phase-traffic.ts updates
 * it once per accepted step, following the flows over the time the phases
 * take to cross the node.
 */
import { coolantOf } from '../coolant';
import type { FlowNode, PhaseTraffic } from '../types';
import { nodeGasVolume } from '../mixture-properties';
import { totalMass as ncgTotalMass, totalMoles } from '../gas-properties';

const g = 9.81;

/**
 * Swirl separators
 *
 * Fixed vanes at the foot of a round barrel set the flow spinning, and the
 * water goes to the wall as in any other node it goes to the floor, only
 * faster: v_t^2/r is tens of g. So a separator's height coordinate is read as
 * the share of its cross-section counted from the wall inwards: "low down" is
 * the film on the wall, "high up" the steam core, and the drain and the steam
 * outlet are openings over the outer and the inner part of it.
 *
 * Settling onto a wall of area pi D L over a mean depth D/4 is the same thing,
 * in that coordinate, as settling down the barrel 4L/D times as fast; gravity
 * still settles along the barrel, and the two add. With no flow there is no
 * swirl, and what is left is a small upright tank.
 */
export function swirlAcceleration(node: FlowNode): number {
  const w = node.swirl;
  if (!w) return 0;
  const tangential = w.speed * w.vaneTangent;
  return tangential * tangential / (w.diameter / 2);
}

/**
 * What a node's own columns weigh with: gravity, and in a spinning barrel the
 * push of the film on the wall. That is a_c over a depth of D/4 where gravity
 * has L, which comes to rho v_t^2/2 from the wall to the axis.
 */
export function columnGravity(node: FlowNode): number {
  if (!node.swirl) return g;
  return g + swirlAcceleration(node) * node.swirl.diameter / (4 * node.height!);
}

/** What the settling speeds depend on, at a node's temperature. */
export interface DriftScales {
  rhoL: number;
  /** All the gas in the vapour space: steam and any air, nitrogen, helium. */
  rhoV: number;
  /** 1.53 (sigma g drho)^(1/4): the drift speed is this over the root of the
   *  density round the particle. */
  k: number;
}

/**
 * Terminal speed of a particle big enough to be distorted by its own drag
 * (Harmathy 1960): surface tension sets its size, so the speed does not
 * depend on the diameter,
 *   u = 1.53 (sigma g drho / rho_c^2)^(1/4)
 * with rho_c the density of what is round it. The one law covers bubbles in
 * water (~0.25 m/s at 1 atm) and drops in gas (~6 m/s in a containment; Ishii
 * & Zuber's constant for drops is 1.41). In between, neither phase is alone
 * round the particle and rho_c is the mixture's own density. Surface tension
 * and density difference both vanish at the critical point, and u with them.
 */
export function driftScales(node: FlowNode): DriftScales {
  const coolant = coolantOf(node);
  const T = node.fluid.temperature;
  const rhoL = coolant.saturatedLiquidDensity(T);
  const gasVolume = nodeGasVolume(node);
  const rhoV = coolant.saturatedVaporDensity(T)
    + (node.fluid.ncg && gasVolume > 0 ? ncgTotalMass(node.fluid.ncg) / gasVolume : 0);
  const drho = rhoL - rhoV;
  if (!(drho > 0)) return { rhoL, rhoV, k: 0 };
  // (see swirlAcceleration for the second term)
  const pull = Math.pow(g, 0.25) + (node.swirl
    ? 4 * node.height! / node.swirl.diameter * Math.pow(swirlAcceleration(node), 0.25) : 0);
  return { rhoL, rhoV, k: 1.53 * Math.pow(coolant.surfaceTension(T) * drho, 0.25) * pull };
}

/** Drift speed through a mixture of the given void. */
export function driftSpeed(s: DriftScales, voidFraction: number): number {
  return s.k / Math.sqrt(s.rhoL + voidFraction * (s.rhoV - s.rhoL));
}

/**
 * A node's plan area by height: constant pieces [z[i], z[i+1]) of area[i].
 * What stands inside it (internalObstructions) takes room out of the heights
 * it spans; the node's volume is what is left.
 */
export function planAreas(node: FlowNode): { z: number[]; area: number[] } {
  const H = node.height ?? Math.cbrt(node.volume);
  const inside = node.internalObstructions;
  if (!inside?.length) return { z: [0, H], area: [node.volume / H] };
  let taken = 0;
  for (const o of inside) taken += o.crossSectionalArea * (Math.min(H, o.topElevation) - Math.max(0, o.bottomElevation));
  const full = (node.volume + taken) / H;
  const z = [0, H, ...inside.flatMap(o => [o.bottomElevation, o.topElevation])]
    .filter(v => v >= 0 && v <= H).sort((a, b) => a - b)
    // (One thing standing on another: 15.9 and 15.899999999999999 are one height)
    .filter((v, i, all) => i === 0 || v > all[i - 1] + 1e-9 * H);
  z[z.length - 1] = H;
  const area = z.slice(1).map((top, i) => {
    const mid = (top + z[i]) / 2;
    let a = full;
    for (const o of inside) if (mid > o.bottomElevation && mid < o.topElevation) a -= o.crossSectionalArea;
    if (!(a > 0)) throw new Error(`[PhaseProfile] ${node.id}: what stands inside it leaves no room ${mid} m up.`);
    return a;
  });
  return { z, area };
}

/** A void profile: straight between heights, with a step wherever one piece
 *  ends at a different void from the next one's start. */
export interface VoidProfile {
  height: number;
  /** The two-phase level: froth below, spray or clear steam above. */
  level: number;
  z0: number[]; z1: number[];
  a0: number[]; a1: number[];
  /** First and second integral of the void at each piece's bottom, and at the top. */
  I: number[]; J: number[];
  /** Everything below `clearTo` is water with no steam in it, everything
   *  above `dryFrom` steam with no water in it (+-Infinity: nowhere). */
  clearTo: number; dryFrom: number;
}

function finishProfile(height: number, level: number, z: number[], lo: number[], hi: number[]): VoidProfile {
  const p: VoidProfile = {
    height, level, z0: [], z1: [], a0: lo, a1: hi, I: [0], J: [0], clearTo: Infinity, dryFrom: -Infinity,
  };
  for (let i = 0; i < lo.length; i++) {
    const h = z[i + 1] - z[i], a = lo[i], b = hi[i];
    p.z0.push(z[i]); p.z1.push(z[i + 1]);
    p.I.push(p.I[i] + 0.5 * (a + b) * h);
    p.J.push(p.J[i] + p.I[i] * h + (2 * a + b) * h * h / 6);
    if ((a > 0 || b > 0) && p.clearTo === Infinity) p.clearTo = z[i];
    if (a < 1 || b < 1) p.dryFrom = z[i + 1];
  }
  if (p.clearTo <= 0) p.clearTo = -Infinity;
  if (p.dryFrom >= height) p.dryFrom = Infinity;
  return p;
}

/** Two layers with a sharp surface between them. */
export function sharpProfile(height: number, level: number): VoidProfile {
  if (level <= 0) return finishProfile(height, 0, [0, height], [1], [1]);
  if (level >= height) return finishProfile(height, height, [0, height], [0], [0]);
  return finishProfile(height, level, [0, level, height], [0, 1], [0, 1]);
}

function integrals(p: VoidProfile, z: number, out: { I: number; J: number }): void {
  let i = 0;
  const n = p.z0.length;
  while (i < n - 1 && z > p.z1[i]) i++;
  const s = z - p.z0[i], h = p.z1[i] - p.z0[i];
  const slope = h > 0 ? (p.a1[i] - p.a0[i]) / h : 0;
  out.I = p.I[i] + p.a0[i] * s + 0.5 * slope * s * s;
  out.J = p.J[i] + p.I[i] * s + 0.5 * p.a0[i] * s * s + slope * s * s * s / 6;
}

/** Mean void between two heights inside the node. */
export function meanVoid(p: VoidProfile, lo: number, hi: number): number {
  const out = { I: 0, J: 0 };
  integrals(p, hi, out);
  const top = out.I;
  integrals(p, lo, out);
  return Math.max(0, Math.min(1, (top - out.I) / (hi - lo)));
}

/**
 * A void profile as a nozzle meets it: waves and slosh move the surface by
 * +-`t`, so the void at a height is the profile's mean over that much of it.
 * The water that would slosh below the floor or above the ceiling stays in
 * the node (the profile is folded back there), so the smearing moves water
 * about and never adds any; and waves are no taller than the vessel.
 */
export class SmearedProfile {
  /** No steam below b1, no water above b2. */
  b1 = 0; b2 = 0;
  private p!: VoidProfile;
  private t = 0;
  private readonly s = { I: 0, J: 0 };

  set(p: VoidProfile, tolerance: number): this {
    this.p = p;
    this.t = Math.min(Math.max(0, tolerance), p.height / 2);
    this.b1 = p.clearTo - this.t;
    this.b2 = p.dryFrom + this.t;
    return this;
  }

  /** Integral of the unsmeared profile, folded at the floor and the ceiling. */
  private fold(z: number, second: boolean): number {
    const { p, s } = this, H = p.height, n = p.I.length - 1;
    if (z < 0) { integrals(p, -z, s); return second ? s.J : -s.I; }
    if (z > H) {
      const x = z - H;
      integrals(p, H - x, s);
      return second ? 2 * p.I[n] * x + s.J : 2 * p.I[n] - s.I;
    }
    integrals(p, z, s);
    return second ? s.J : s.I;
  }

  /** Integral of the void from the floor up to z. */
  integral(z: number): number {
    if (z <= this.b1) return 0;
    const p = this.p, t = this.t;
    if (z >= this.b2) return p.I[p.I.length - 1] - (p.height - z);
    return t > 0 ? (this.fold(z + t, true) - this.fold(z - t, true)) / (2 * t) : this.fold(z, false);
  }

  /**
   * Mean void between two heights. What lies in clear water or dry steam is
   * counted from its own thickness, so only the part between b1 and b2 is a
   * difference of two integrals; and over a piece so short that the difference
   * has lost more digits (~1e-13 m) than the void changes by across it, the
   * void in the middle is the mean. (The bounds take off its last rounding.)
   * Without waves the profile has steps, and there is no such length: a film of
   * water 0.1 um deep on a fan casing's floor was all of what its duct drew or
   * none of it. There the pieces are added up instead.
   */
  mean(zA: number, zB: number): number {
    const lo = Math.min(zA, zB), hi = Math.max(zA, zB);
    if (hi <= this.b1) return 0;
    if (lo >= this.b2) return 1;
    const a = Math.max(lo, this.b1), b = Math.min(hi, this.b2), d = b - a;
    const inner = this.t === 0 && d > 0 ? this.stepped(a, b) / d : d > 1e-7 * this.p.height
      ? Math.max(0, Math.min(1, (this.integral(b) - this.integral(a)) / d)) : this.at(0.5 * (a + b));
    return hi > lo ? (inner * d + (hi - b)) / (hi - lo) : inner;
  }

  /** Integral of the profile as it stands, a piece at a time. */
  private stepped(a: number, b: number): number {
    const p = this.p;
    let sum = 0;
    for (let i = 0; i < p.z0.length; i++) {
      const lo = Math.max(a, p.z0[i]), hi = Math.min(b, p.z1[i]);
      if (!(hi > lo)) continue;
      sum += (hi - lo) * (p.a0[i] + (p.a1[i] - p.a0[i]) * (0.5 * (lo + hi) - p.z0[i]) / (p.z1[i] - p.z0[i]));
    }
    return sum;
  }

  /** The two-phase level, and how far the waves reach to either side of it. */
  get level(): number { return this.p.level; }
  get waves(): number { return this.t; }

  /** Void at z. */
  at(z: number): number {
    if (z <= this.b1) return 0;
    if (z >= this.b2) return 1;
    const p = this.p, t = this.t;
    if (t > 0) return Math.max(0, Math.min(1, (this.fold(z + t, false) - this.fold(z - t, false)) / (2 * t)));
    let i = 0;
    while (i < p.z0.length - 1 && z > p.z1[i]) i++;
    const h = p.z1[i] - p.z0[i];
    return p.a0[i] + (h > 0 ? (p.a1[i] - p.a0[i]) * (z - p.z0[i]) / h : 0);
  }
}

/**
 * Share of the mixture that a dispersed phase takes up when `S` m3/s of it
 * drifts through and T m3/s in all is swept along with it:
 *   x = S / (T + A u(x)),   u = k / sqrt(rho),   rho = rhoC + x (rhoD - rhoC)
 * In w = sqrt(rho) that is a cubic with one positive root whichever phase is
 * the dispersed one.
 */
function holdup(S: number, T: number, A: number, k: number, rhoC: number, rhoD: number): number {
  if (!(S > 0)) return 0;
  const d = rhoC - rhoD;                 // x = (rhoC - w^2) / d
  const c2 = A * k, c1 = S * d - T * rhoC, c0 = -rhoC * c2;
  // f(w) = T w^3 + c2 w^2 + c1 w + c0: negative at 0, one sign change
  let lo = Math.sqrt(Math.min(rhoC, rhoD)), hi = Math.sqrt(Math.max(rhoC, rhoD));
  let w = Math.sqrt(rhoC);
  for (let i = 0; i < 60; i++) {
    const f = ((T * w + c2) * w + c1) * w + c0;
    if (f > 0) hi = w; else lo = w;
    const df = (3 * T * w + 2 * c2) * w + c1;
    let next = w - f / df;
    if (!(next >= lo && next <= hi)) next = 0.5 * (lo + hi);
    if (Math.abs(next - w) <= 1e-13 * w) { w = next; break; }
    w = next;
  }
  return (rhoC - w * w) / d;
}

/**
 * Share taken up by a dispersed phase at each grid point.
 *
 * Index 0 is the end the phase drifts away from (the floor for bubbles, the
 * ceiling for drops). `src[i]` is what enters between that end and point i,
 * `with_[i]` the other phase leaving beyond i (it sweeps the particles the way
 * they are going), `against[i]` the other phase moving the opposite way at i.
 * `through[i]` returns what drifts past i.
 */
function dispersed(
  src: number[], with_: number[], against: number[], A: number[],
  k: number, rhoC: number, rhoD: number, through: number[],
): number[] {
  const n = src.length;
  // Carried backwards: of all that has entered a stream going the other way,
  // the share 1 - u/v goes with it. If the stream slows down further on, what
  // it can no longer hold turns round there.
  const back = new Array<number>(n).fill(0);
  let entered = 0;
  for (let i = n - 1; i >= 0; i--) {
    const add = i < n - 1 ? src[i + 1] - src[i] : 0;
    entered += add;
    const Q = against[i];
    if (!(entered > 0) || !(Q > 0)) continue;
    const speed = (W: number): number => k / Math.sqrt(rhoC + W / (W + Q) * (rhoD - rhoC));
    const share = (W: number): number => entered * Math.max(0, 1 - A[i] * speed(W) / Q);
    if (!(share(0) > 0)) continue;
    let lo = 0, hi = entered;
    for (let j = 0; j < 50; j++) { const m = 0.5 * (lo + hi); if (share(m) > m) lo = m; else hi = m; }
    back[i] = Math.min(hi, (i < n - 1 ? back[i + 1] : 0) + add);
  }
  const out = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const S = Math.max(0, src[i] + back[i] - back[0]);
    through[i] = S;
    const fwd = holdup(S, S + with_[i], A[i], k, rhoC, rhoD);
    const bwd = back[i] > 0 ? back[i] / (back[i] + against[i]) : 0;
    out[i] = 1 - (1 - fwd) * (1 - bwd);
  }
  return out;
}

/** The part of a span lying below z, 0 to 1. */
const below = (z: number, lo: number, hi: number): number => z <= lo ? 0 : z >= hi ? 1 : (z - lo) / (hi - lo);

/** The height `liquid` m3 of still water stands to in a node. */
export function levelOf(node: FlowNode, liquid: number): number {
  const { z, area } = planAreas(node);
  let left = liquid;
  for (let i = 0; i < area.length; i++) {
    const piece = area[i] * (z[i + 1] - z[i]);
    if (left < piece) return z[i] + left / area[i];
    left -= piece;
  }
  return z[z.length - 1];
}

/** How far waves and slosh move a surface to either side of its level, m. */
export const WAVES = 0.1;

const GAUSS_X = [-Math.sqrt(0.6), 0, Math.sqrt(0.6)], GAUSS_W = [5 / 9, 8 / 9, 5 / 9];

/** The last profile worked out from each traffic record: every draw on a
 *  stage asks for the same one. */
const cache = new WeakMap<PhaseTraffic, { V: number; T: number; m: number; p: VoidProfile }>();

/** Where the steam and the water stand in a two-phase node. */
export function nodeVoidProfile(node: FlowNode): VoidProfile {
  const V = node.volume;
  const H = node.height ?? Math.cbrt(V);
  const gas = Math.max(0, Math.min(V, nodeGasVolume(node)));
  if (!(H > 0)) {
    // No height to settle over: one mixture
    const a = gas / V;
    return finishProfile(1, 1, [0, 1], [a], [a]);
  }
  const both = node.layers?.both;
  if (both) {
    // Each region is the same all through
    const level = levelOf(node, both.lower.volume);
    const [a, b] = [both.lower, both.upper].map(r => nodeGasVolume(r) / r.volume);
    return level > 0 && level < H ? finishProfile(H, level, [0, level, H], [a, b], [a, b]) : sharpProfile(H, level);
  }
  const traffic = node.phaseTraffic;
  const still = levelOf(node, V - gas);
  if (!traffic || !(gas > 0) || !(gas < V)) return sharpProfile(H, still);
  const hit = cache.get(traffic);
  if (hit && hit.V === gas && hit.T === node.fluid.temperature && hit.m === node.fluid.mass) return hit.p;
  const p = trafficProfile(node, traffic, H, gas, still);
  cache.set(traffic, { V: gas, T: node.fluid.temperature, m: node.fluid.mass, p });
  return p;
}

/**
 * Steam coming up through the water past each of the heights `at` (rising
 * order), kg/s: what is made below it. What is not made at a known height is
 * made evenly through the still water; where that is steam condensing it takes
 * away what has come up so far, and no more than that.
 */
export function steamRising(traffic: PhaseTraffic, still: number, at: number[], extra = 0): number[] {
  const located = traffic.made ?? [];
  let rest = traffic.boiling + extra;
  for (const m of located) rest -= m.steam;
  const stops = [0, still, ...at];
  for (const m of located) stops.push(m.lo, m.hi);
  stops.sort((a, b) => a - b);
  const made = (z: number): number => {
    let s = rest * below(z, 0, still);
    for (const m of located) s += m.steam * below(z, m.lo, m.hi);
    return s;
  };
  const out: number[] = [];
  let up = 0, was = 0, j = 0;
  for (const z of stops) {
    const now = made(z);
    up = Math.max(0, up + now - was);
    was = now;
    while (j < at.length && at[j] <= z) { out.push(up); j++; }
  }
  return out;
}

function trafficProfile(node: FlowNode, traffic: PhaseTraffic, H: number, gas: number, still: number): VoidProfile {
  const coolant = coolantOf(node);
  const plan = planAreas(node);
  const s = driftScales(node);
  const bulk = gas / node.volume;
  // At the critical point the phases are one fluid
  if (!(s.k > 0)) return finishProfile(H, H, [0, H], [bulk], [bulk]);

  // Moles per m3 of the vapour space: what a mole of steam or gas arriving takes up
  const ncg = node.fluid.ncg;
  const molar = coolant.saturatedVaporDensity(node.fluid.temperature) / coolant.molarMass + (ncg ? totalMoles(ncg) / gas : 0);
  // Water arriving cold, or the pressure rising, condenses steam: first what
  // is arriving, before it gets anywhere.
  let steamIn = 0;
  for (const e of traffic.ends) if (e.steam > 0) steamIn += e.steam;
  const kept = traffic.boiling < 0 && steamIn > 0 ? 1 - Math.min(1, -traffic.boiling / steamIn) : 1;

  const spans: Array<{ lo: number; hi: number; liquid: number; vapour: number }> = [];
  for (const e of traffic.ends) {
    const steam = e.steam > 0 ? e.steam * kept : e.steam;
    spans.push({ lo: e.lo, hi: e.hi, liquid: e.liquid / s.rhoL, vapour: (steam / coolant.molarMass + e.gas) / molar });
  }
  const marks = [0, H];
  for (const e of spans) marks.push(e.lo, e.hi);
  const located = traffic.made ?? [];
  if (located.length > 0) {
    for (const m of located) marks.push(m.lo, 0.5 * (m.lo + m.hi), m.hi);
    for (const f of [0.02, 0.08, 0.2, 0.4, 0.7, 1]) marks.push(f * still);
  } else if (traffic.boiling > 0) {
    // Heat and flashing make steam all through the water
    spans.push({ lo: 0, hi: still, liquid: 0, vapour: traffic.boiling / coolant.molarMass / molar });
    for (const f of [0.02, 0.08, 0.2, 0.4, 0.7, 1]) marks.push(f * still);
  }
  // A step in the plan area is a very short slope, so the profile sees both sides
  const edge = 1e-6 * H;
  for (const b of plan.z.slice(1, -1)) marks.push(b - edge, b + edge);
  const areaAt = (h: number): number => {
    let i = 0;
    while (i < plan.area.length - 1 && h > plan.z[i + 1] + edge) i++;
    const over = h - (plan.z[i + 1] - edge);
    return i < plan.area.length - 1 && over > 0
      ? plan.area[i] + (plan.area[i + 1] - plan.area[i]) * over / (2 * edge) : plan.area[i];
  };
  let z = marks.sort((a, b) => a - b).filter((v, i) => i === 0 || v > marks[i - 1]);
  /** What has entered below, and left below, each height: water and steam, m3/s. */
  const flowsAt = (z: number[]): { inL: number[]; inV: number[]; outL: number[]; outV: number[] } => {
    const inL = new Array<number>(z.length).fill(0), inV = inL.slice(), outL = inL.slice(), outV = inL.slice();
    for (const e of spans) {
      for (let i = 0; i < z.length; i++) {
        const f = below(z[i], e.lo, e.hi);
        if (e.liquid > 0) inL[i] += f * e.liquid; else outL[i] -= f * e.liquid;
        if (e.vapour > 0) inV[i] += f * e.vapour; else outV[i] -= f * e.vapour;
      }
    }
    if (located.length > 0) {
      // (What condensed the steam arriving has been taken off that already)
      const used = traffic.boiling < 0 ? steamIn * (1 - kept) : 0;
      steamRising(traffic, still, z, used).forEach((w, i) => { inV[i] += w / coolant.molarMass / molar; });
    }
    return { inL, inV, outL, outV };
  };
  let flows = flowsAt(z);
  // Where a stream gets fast enough to carry the other phase with it is where
  // the water it cannot lift parts from what it can (`dispersed`), so that
  // height is one of these. Across an opening a hand high the steam goes from
  // none to all it is; with the nearest height wherever the others put it, a
  // core level took all the water entering it up or left it on the floor for a
  // hair of steam.
  const turns: number[] = [];
  const last = z.length - 1;
  for (let i = 0; i < last; i++) {
    const a = areaAt(z[i]), b = areaAt(z[i + 1]), { inL, inV, outL, outV } = flows;
    for (const [q0, q1, rho] of [
      [outL[i] - inL[i], outL[i + 1] - inL[i + 1], s.rhoL],
      [(outV[last] - outV[i]) - (inV[last] - inV[i]), (outV[last] - outV[i + 1]) - (inV[last] - inV[i + 1]), s.rhoV],
    ]) {
      const over0 = q0 - a * s.k / Math.sqrt(rho), over1 = q1 - b * s.k / Math.sqrt(rho);
      if (over0 * over1 >= 0) continue;
      // (On the slow side of it)
      const f = over0 / (over0 - over1) + (over0 < 0 ? -1e-9 : 1e-9);
      const at = z[i] + f * (z[i + 1] - z[i]);
      if (at > z[i] && at < z[i + 1]) turns.push(at);
    }
  }
  if (turns.length > 0) {
    z = [...z, ...turns].sort((a, b) => a - b).filter((v, i, all) => i === 0 || v > all[i - 1]);
    flows = flowsAt(z);
  }
  const { inL, inV, outL, outV } = flows, n = z.length;
  const e = n - 1;
  const A = z.map(areaAt);
  /** Volume of steam over a piece `h` high, the void and the area both straight along it. */
  const held = (h: number, a0: number, a1: number, A0: number, A1: number): number =>
    h * (2 * a0 * A0 + a0 * A1 + a1 * A0 + 2 * a1 * A1) / 6;
  // Bubbles in the water
  const up = new Array<number>(n);
  const aL = dispersed(
    inV, outL.map(v => outL[e] - v), outL.map((v, i) => Math.max(0, v - inL[i])), A, s.k, s.rhoL, s.rhoV, up);
  // Drops in the steam: the same thing the other way up
  const flip = (f: (i: number) => number): number[] => z.map((_, j) => f(e - j));
  const drops = dispersed(
    flip(i => inL[e] - inL[i]), flip(i => outV[i]),
    flip(i => Math.max(0, (outV[e] - outV[i]) - (inV[e] - inV[i]))), flip(i => A[i]), s.k, s.rhoV, s.rhoL, new Array<number>(n));
  // Where the froth would hold more steam than the spray over it, the two are
  // the same mixture and there is no surface between them
  const aV = z.map((_, i) => Math.max(aL[i], 1 - drops[e - i]));

  // The level: where the froth below it and the spray above it hold between
  // them the steam the node holds.
  let IL = 0, IV = 0;
  for (let i = 0; i < e; i++) {
    const h = z[i + 1] - z[i];
    IL += held(h, aL[i], aL[i + 1], A[i], A[i + 1]);
    IV += held(h, aV[i], aV[i + 1], A[i], A[i + 1]);
  }
  // How much more steam the piece from z[i] up to z[i] + x would hold as
  // steam space than as froth
  const more = (i: number, x: number): number => {
    const h = z[i + 1] - z[i], d0 = aV[i] - aL[i];
    return held(x, d0, d0 + (aV[i + 1] - aL[i + 1] - d0) * x / h, A[i], A[i] + (A[i + 1] - A[i]) * x / h);
  };
  /** Where the level stands when the froth under it has displaced `need` m3 of steam. */
  const surfaceAt = (need: number): { i: number; x: number } => {
    let i = 0;
    for (; i < e - 1; i++) {
      const d = more(i, z[i + 1] - z[i]);
      if (d >= need) break;
      need -= d;
    }
    let below_ = 0, above = z[i + 1] - z[i];
    for (let j = 0; j < 60 && above - below_ > 1e-14 * H; j++) {
      const m = 0.5 * (below_ + above);
      if (more(i, m) < need) below_ = m; else above = m;
    }
    return { i, x: 0.5 * (below_ + above) };
  };

  let level: number;
  let heights = z, lo: number[], hi: number[];
  if (gas <= IL) {
    // Not enough steam yet for the bubbles these flows would keep in the
    // water: froth to the ceiling, with what there is
    level = H;
    const a = aL.map(v => v * gas / IL);
    lo = a.slice(0, e); hi = a.slice(1);
  } else if (gas >= IV) {
    // Not enough water for the drops: spray to the floor
    level = 0;
    const f = (node.volume - gas) / (node.volume - IV);
    const a = aV.map(v => 1 - (1 - v) * f);
    lo = a.slice(0, e); hi = a.slice(1);
  } else {
    const { i, x } = surfaceAt(IV - gas);
    const h = z[i + 1] - z[i];
    level = z[i] + x;
    const at = (a: number[]): number => a[i] + (a[i + 1] - a[i]) * x / h;
    heights = [...z.slice(0, i + 1), level, ...z.slice(i + 1)];
    lo = [...aL.slice(0, i + 1), at(aV), ...aV.slice(i + 1, e)];
    hi = [...aL.slice(1, i + 1), at(aL), ...aV.slice(i + 1)];
  }

  // Steam coming up through the surface faster than the Kutateladze flooding
  // velocity (Ku = 3.2) does not let the water it tears off fall back. By the
  // same rule as the drops above, the share 1 - u/v goes with it, and that
  // much of the column is one churned mixture. Steam let in above the surface
  // does not come through it. (Slower steam still throws some spray, which
  // falls back; what little reaches a high outlet is left out.)
  //
  // Waves put the surface now a little higher, now a little lower, so the share
  // is the mean over the places they take it: those reached by moving their own
  // volume of water. Where the froth is nearly as thin as the spray over it that
  // is a long way, and where the two are one mixture there is no surface, and
  // the level goes from one end of it to the other for a hair of steam. Read at
  // the level alone, the share jumped with it and so did every draw.
  const flood = 3.2 * s.k / 1.53 / Math.sqrt(s.rhoV);
  /** Share churned with the surface x up the piece from z[i]. */
  const torn = (i: number, x: number): number => {
    const f = x / (z[i + 1] - z[i]);
    const through = up[i] + (up[i + 1] - up[i]) * f, limit = (A[i] + (A[i + 1] - A[i]) * f) * flood;
    return through > limit ? 1 - limit / through : 0;
  };
  /** Its integral over the steam displaced by a surface rising that far. */
  const tornOver = (i: number, x: number): number => {
    const h = z[i + 1] - z[i];
    let sum = 0;
    for (let g = 0; g < 3; g++) {
      const y = 0.5 * x * (1 + GAUSS_X[g]), f = y / h, d0 = aV[i] - aL[i];
      sum += GAUSS_W[g] * torn(i, y) * (d0 + (aV[i + 1] - aL[i + 1] - d0) * f) * (A[i] + (A[i + 1] - A[i]) * f);
    }
    return 0.5 * x * sum;
  };
  let churned = 0;
  if (up.some((w, i) => w > A[i] * flood)) {
    const all = Math.max(0, IV - IL);
    if (all > 0) {
      const upTo = (q: number): number => {
        const { i, x } = surfaceAt(q);
        let sum = tornOver(i, x);
        for (let j = 0; j < i; j++) sum += tornOver(j, z[j + 1] - z[j]);
        return sum;
      };
      // (Folded back at the floor and the ceiling, as the waves are)
      const q = Math.max(0, Math.min(all, IV - gas));
      const reach = Math.min(all, WAVES * node.volume / H);
      const top = q + reach <= all ? upTo(q + reach) : 2 * upTo(all) - upTo(2 * all - q - reach);
      const bottom = q >= reach ? upTo(q - reach) : -upTo(reach - q);
      churned = (top - bottom) / (2 * reach);
    } else churned = torn(e - 1, z[e] - z[e - 1]);
  }
  const blend = (v: number): number => v + churned * (bulk - v);
  const p = finishProfile(H, level, heights, lo.map(blend), hi.map(blend));
  let total = 0;
  for (let j = 0; j < lo.length; j++) {
    total += held(heights[j + 1] - heights[j], p.a0[j], p.a1[j], areaAt(heights[j]), areaAt(heights[j + 1]));
  }
  if (!(Math.abs(total - gas) <= 1e-6 * node.volume)) {
    throw new Error(`[PhaseProfile] ${node.id}: the void profile holds ${total} m3 of vapour, the node ` +
      `${gas} m3 (level ${level} of ${H} m, froth alone ${IL}, spray alone ${IV}).`);
  }
  return p;
}

/**
 * The profile in three layers, for drawing: up to `liquid`, on to `froth` (the
 * two-phase level), and above it, as fractions of the height, with the mean
 * void of each. The lower two are divided where that shows the profile best.
 */
export function profileLayers(p: VoidProfile): {
  liquid: number; froth: number; liquidVoid: number; frothVoid: number; spaceVoid: number;
} {
  const H = p.height, out = { I: 0, J: 0 };
  const I = (z: number): number => { integrals(p, z, out); return out.I; };
  const meanVoid = (a: number, b: number): number | undefined => b - a > 1e-9 * H ? (I(b) - I(a)) / (b - a) : undefined;
  let split = p.level, best = 0;
  if (Number.isFinite(p.clearTo) && p.clearTo < p.level) split = p.clearTo;
  else if (p.level > 0) {
    for (const z of p.z1) {
      if (z >= p.level) break;
      const a = meanVoid(0, z), b = meanVoid(z, p.level);
      if (a === undefined || b === undefined) continue;
      const gain = z * (p.level - z) * (b - a) * (b - a);   // variance explained
      if (gain > best) { best = gain; split = z; }
    }
  }
  return {
    liquid: split / H, froth: p.level / H,
    liquidVoid: meanVoid(0, split) ?? 0,
    frothVoid: meanVoid(split, p.level) ?? 0,
    spaceVoid: meanVoid(p.level, H) ?? 1,
  };
}

/**
 * The part of an opening (centre `elevation`, `size` high) that stands above
 * the two-phase level, where steam or gas is what surrounds it: 0 to 1. Froth
 * is not that, however much steam is in it: water let into it does not spray.
 */
export function openingAboveLevel(node: FlowNode, elevation: number | undefined, size: number): number {
  if (node.fluid.phase !== 'two-phase') return node.fluid.phase === 'vapor' ? 1 : 0;
  const p = nodeVoidProfile(node), H = p.height;
  const mid = elevation === undefined ? H / 2 : Math.max(0, Math.min(H, elevation));
  const lo = Math.max(0, mid - size / 2), hi = Math.min(H, mid + size / 2);
  return hi > lo ? 1 - below(p.level, lo, hi) : mid > p.level ? 1 : 0;
}

/** How far the phases stand apart: 1 with a sharp surface between clear water
 *  and dry steam, 0 for one mixture throughout. For readouts. */
export function profileSeparation(p: VoidProfile): number {
  const H = p.height, bulk = p.I[p.I.length - 1] / H;
  if (!(bulk > 0 && bulk < 1)) return 1;
  let sq = 0;
  for (let i = 0; i < p.a0.length; i++) {
    const a = p.a0[i], b = p.a1[i];
    sq += (a * a + a * b + b * b) / 3 * (p.z1[i] - p.z0[i]);
  }
  return (sq / H - bulk * bulk) / (bulk * (1 - bulk));
}
