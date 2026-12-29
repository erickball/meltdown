/** A lone vessel of two regions, stepped with the plant's Dormand-Prince pair. */
import {
  advance, covers, crossing, fold, moles, phasesOf, settle, type Region, type Stuff, type Vessel,
} from '../../src/simulation/two-region';
import { createGasComposition } from '../../src/simulation/gas-properties';

/** kg of water, J, mol of nitrogen: what the rig keeps books of. */
interface Books { m: number; U: number; n: number }
const stuff = (m: number, U: number, n: number): Stuff => ({ m, U, gas: n > 0 ? createGasComposition({ N2: n }) : undefined });

export interface Ports {
  /** kg/s and J/kg pushed in at the floor or at the roof. */
  floorIn?: { W: number; h: number };
  roofIn?: { W: number; h: number };
  /** m3/s drawn at the floor and at the roof, of whatever covers them. */
  floorOut?: number;
  roofOut?: number;
  stirring?: number;
}

const A = [[], [1 / 5], [3 / 40, 9 / 40], [44 / 45, -56 / 15, 32 / 9], [19372 / 6561, -25360 / 2187, 64448 / 6561, -212 / 729],
  [9017 / 3168, -355 / 33, 46732 / 5247, 49 / 176, -5103 / 18656], [35 / 384, 0, 500 / 1113, 125 / 192, -2187 / 6784, 11 / 84]];
const E = [71 / 57600, 0, -71 / 16695, 71 / 1920, -17253 / 339200, 22 / 525, -1 / 40];
const C = [0, 0.2, 0.3, 0.8, 8 / 9, 1, 1];

export class Rig {
  t = 0; steps = 0; refused = 0; dt = 1e-3;
  v: Vessel;
  /** What has gone in less what has come out, for the books. */
  constructor(readonly volume: number, readonly area: number, lower: Stuff, upper: Stuff,
    readonly ports: (t: number, v: Vessel) => Ports, public tol = 1e-4) {
    this.v = settle(lower, upper, volume);
  }
  net: Books = { m: 0, U: 0, n: 0 };

  /** [lower m U n, upper m U n, net in m U n] per second. */
  rates(v: Vessel, t: number): number[] {
    const p = this.ports(t, v), y = new Array<number>(9).fill(0);
    const add = (at: number, s: Books, x: number): void => { y[at] += s.m * x; y[at + 1] += s.U * x; y[at + 2] += s.n * x; };
    // A region of nothing takes no inflow of its own kind to start it: what
    // comes in at the floor is the lower's, at the roof the upper's
    if (p.floorIn) { const s = { m: 1, U: p.floorIn.h, n: 0 }; add(0, s, p.floorIn.W); add(6, s, p.floorIn.W); }
    if (p.roofIn) { const s = { m: 1, U: p.roofIn.h, n: 0 }; add(3, s, p.roofIn.W); add(6, s, p.roofIn.W); }
    const draw = (near: Region, nearAt: number, far: Region, farAt: number, Q: number): void => {
      const share = covers(near.V, this.area);
      for (const [r, at, x] of [[near, nearAt, share], [far, farAt, 1 - share]] as const) {
        if (!(r.V > 0) || !(x > 0)) continue;
        const s = { m: r.m, U: r.U + v.P * r.V, n: moles(r) };
        add(at, s, -Q * x / r.V); add(6, s, -Q * x / r.V);
      }
    };
    if (p.floorOut) draw(v.lower, 0, v.upper, 3, p.floorOut);
    if (p.roofOut) draw(v.upper, 3, v.lower, 0, p.roofOut);
    for (const { up, s, perSecond } of crossing(v, this.area, p.stirring ?? 0)) {
      const x = { m: s.m, U: s.U + v.P * s.V, n: moles(s) };
      add(up ? 0 : 3, x, -perSecond); add(up ? 3 : 0, x, perSecond);
    }
    return y;
  }

  get y(): number[] {
    const { lower: l, upper: u } = this.v;
    return [l.m, l.U, moles(l), u.m, u.U, moles(u), this.net.m, this.net.U, this.net.n];
  }
  private vessel(y: number[]): Vessel | undefined {
    if ([0, 2, 3, 5].some(i => !(y[i] >= 0))) return undefined;
    try { return advance(this.v, stuff(y[0], y[1], y[2]), stuff(y[3], y[4], y[5])); } catch (e) { this.why = String(e).slice(0, 400); return undefined; }
  }
  /** Why the last trial step was refused, if it could not be worked out. */
  why = '';

  step(max: number): void {
    const y0 = this.y;
    const k: number[][] = [];
    for (;;) {
      const dt = Math.min(this.dt, max);
      if (dt < 1e-9) throw new Error(`stuck at t=${this.t}, ${this.why}: ${this}`);
      k.length = 0;
      let v: Vessel | undefined = this.v, y = y0;
      for (let s = 0; s < 7 && v; s++) {
        if (s > 0) {
          y = y0.map((x, i) => x + dt * A[s].reduce((a, c, j) => a + c * k[j][i], 0));
          v = this.vessel(y);
          if (!v) break;
        }
        k.push(this.rates(v, this.t + C[s] * dt));
      }
      let err = Infinity;
      if (v) {
        const size = [0, 1, 2].map(i => Math.abs(y0[i]) + Math.abs(y0[i + 3]) || 1);
        err = 0;
        for (let i = 0; i < 6; i++) err = Math.max(err, Math.abs(dt * E.reduce((a, c, s) => a + c * k[s][i], 0)) / size[i % 3] / this.tol);
      }
      if (v && err <= 1) {
        this.t += dt; this.steps++; this.v = fold(v); this.net = { m: y[6], U: y[7], n: y[8] };
        this.dt = Math.max(this.dt, dt * Math.min(3, 0.9 * Math.pow(Math.max(err, 1e-6), -0.2)));
        if (err > 0.5) this.dt = dt * 0.9 * Math.pow(err, -0.2);
        return;
      }
      this.refused++;
      this.dt = dt * (v ? Math.max(0.2, 0.9 * Math.pow(err, -0.2)) : 0.3);
    }
  }
  run(to: number, each?: (r: Rig) => void): this {
    while (this.t < to - 1e-9) { this.step(to - this.t); each?.(this); }
    return this;
  }
  get mass(): number { return this.v.lower.m + this.v.upper.m; }
  get energy(): number { return this.v.lower.U + this.v.upper.U; }
  toString(): string {
    const s = (r: Region): string => r.state ? `${r.V.toPrecision(4)}m3 ${r.state.temperature.toFixed(1)}K ${r.state.phase} void ${(phasesOf(r).gas.V / r.V).toFixed(4)}` : 'none';
    return `t=${this.t.toFixed(1)} P=${(this.v.P / 1e5).toFixed(2)} bar | ${s(this.v.lower)} | ${s(this.v.upper)} | ${this.steps} steps ${this.refused} refused dt=${this.dt.toExponential(1)}`;
  }
}
