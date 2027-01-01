/**
 * Finding x = g(x) by trying it: Anderson's method, a secant in many dimensions.
 *
 * Putting g(x) back in for x (Picard) only settles where g moves less than x does.
 * Where it moves more, each pass lands further off than the one before, on
 * alternate sides. But how g moved between passes says how it responds to x, and
 * the next guess can be where that response puts the answer.
 *
 * Of the changes between the last passes, the combination is found that would
 * have cancelled most of what is left (least squares), and the next guess is g
 * less the same combination of its changes. With no pass to go by that is Picard.
 */
const MEMORY = 6;
/** A change that is this nearly a combination of the others says nothing new. */
const INDEPENDENT = 1e-8;

export class FixedPoint {
  private xs: number[][] = [];
  private gs: number[][] = [];

  /** Forget the passes so far: x is not the same quantities any more. */
  restart(): void { this.xs = []; this.gs = []; }

  /** The next x to try, `g` having come of `x`. Each x counts by its `weight`. */
  next(x: number[], g: number[], weight: number[]): number[] {
    this.xs.push(x.slice()); this.gs.push(g.slice());
    if (this.xs.length > MEMORY + 1) { this.xs.shift(); this.gs.shift(); }
    const last = this.xs.length - 1, out = g.slice();
    const off = (k: number): number[] => this.xs[k].map((v, i) => (this.gs[k][i] - v) * weight[i]);
    const dot = (a: number[], b: number[]): number => a.reduce((s, v, i) => s + v * b[i], 0);
    const now = off(last);
    let rest = now.slice();
    // Newest change first; each is made independent of the ones already taken
    // (Gram-Schmidt), with the change of g that goes with it
    const taken: { f: number[]; g: number[] }[] = [];
    for (let k = last; k > 0; k--) {
      const before = off(k - 1), after = k === last ? now : off(k);
      let f = after.map((v, i) => v - before[i]), dg = this.gs[k].map((v, i) => v - this.gs[k - 1][i]);
      const size = dot(f, f);
      for (const t of taken) {
        const share = dot(f, t.f);
        f = f.map((v, i) => v - share * t.f[i]);
        dg = dg.map((v, i) => v - share * t.g[i]);
      }
      const left = Math.sqrt(dot(f, f));
      if (!(left * left > INDEPENDENT * size)) continue;
      f = f.map(v => v / left); dg = dg.map(v => v / left);
      taken.push({ f, g: dg });
      const share = dot(rest, f);
      rest = rest.map((v, i) => v - share * f[i]);
      for (let i = 0; i < out.length; i++) out[i] -= share * dg[i];
    }
    return out;
  }
}
