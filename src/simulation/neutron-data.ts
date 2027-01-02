/**
 * Cross sections of each nuclide in 51 energy groups (ENDF/B-VIII.0), from
 * neutron-data.json, which scripts/build-neutron-data.py makes.
 *
 * A nuclide's cross sections depend on its temperature, which widens its
 * resonances, and on its background: what else there is to hit for each atom of
 * it, in barns. The more there is of it, the more its own resonances shade it.
 * Between the tabulated temperatures this goes by the square root. Between
 * backgrounds it is a cubic in their logarithm that never overshoots, and above
 * the highest it runs out to infinity as one over the background.
 */
import raw from './neutron-data.json';

interface RawNuclide {
  awr: number; potential: number; temps: number[]; sigma0: number[];
  capture: number[][][]; fission?: number[][][]; elastic: number[][][]; total: number[][][];
  nu?: number[]; chi?: number[]; beta?: number; lambda?: number;
  scatter: number[][][]; multiplied?: number[]; p1: number[][];
}

/** Upper edge of each group, eV, fastest first; one more for the bottom of the last. */
export const GROUP_ENERGY: readonly number[] = (raw as unknown as { groups: number[] }).groups;
export const GROUPS = GROUP_ENERGY.length - 1;

/** Cross sections at one temperature and background, barns. */
export interface Microscopic {
  capture: Float64Array; fission: Float64Array; total: Float64Array;
  /** What resonance shading takes off the scattering that stays in its group. */
  shaded: Float64Array;
  /** Elastic scattering with nothing shading it. */
  elastic: Float64Array;
  /** From g to h at [g * GROUPS + h]. */
  scatter: Float64Array; p1: Float64Array;
}

export interface Nuclide {
  name: string; awr: number; potential: number; sigma0: number[]; fissionable: boolean;
  /** The part of its potential scattering that is background to others' resonances, barns by group. */
  clears: Float64Array;
  nu: Float64Array; chi: Float64Array; multiplied: Float64Array; beta: number; lambda: number;
  /** Where each row of `scatter` starts and how long it is, over all temperatures. */
  first: Int32Array; length: Int32Array;
  /** `background` by group. */
  at(temperature: number, background: Float64Array): Microscopic;
}

const G = GROUPS;

/**
 * How much of its scattering a nucleus of this mass counts for in the background, by
 * group. Hydrogen knocks a neutron clear of a resonance at one blow. A heavy nucleus
 * takes so little of its energy that off a wide resonance it is often still inside.
 * The table is for U-238's resonances, and is used for all.
 */
export function clearing(awr: number): Float64Array {
  const { awr: masses, share } = (raw as unknown as { clearing: { awr: number[]; share: number[][] } }).clearing;
  const [i, w] = between(masses.map(Math.log), Math.log(awr), false), j = Math.min(i + 1, masses.length - 1);
  return Float64Array.from({ length: G }, (_, g) => (1 - w) * share[i][g] + w * share[j][g]);
}

const known = new Map<string, Nuclide>();

export function nuclide(name: string): Nuclide {
  let n = known.get(name);
  if (!n) known.set(name, n = build(name));
  return n;
}

function build(name: string): Nuclide {
  const r = (raw as unknown as { nuclides: Record<string, RawNuclide> }).nuclides[name];
  if (!r) throw new Error(`[Lattice] there are no cross sections for '${name}' in neutron-data.json`);
  const vec = (a?: number[]) => a ? Float64Array.from(a) : new Float64Array(G);
  const first = new Int32Array(G).fill(G), last = new Int32Array(G).fill(-1);
  for (const t of r.scatter) t.forEach((row, g) => {
    first[g] = Math.min(first[g], row[0]); last[g] = Math.max(last[g], row[0] + row.length - 2);
  });
  const dense = r.scatter.map(t => {
    const m = new Float64Array(G * G);
    t.forEach((row, g) => { for (let i = 1; i < row.length; i++) m[g * G + row[0] + i - 1] = row[i]; });
    return m;
  });
  const roots = r.temps.map(Math.sqrt);
  const [capture, elastic, total] = [r.capture, r.elastic, r.total].map(x => curves(r.sigma0, x));
  const fission = r.fission && curves(r.sigma0, r.fission);
  let lastT = NaN, lastScatter = dense[0], lastP1 = new Float64Array(G);

  return {
    name, awr: r.awr, potential: r.potential, sigma0: r.sigma0, fissionable: !!r.fission,
    clears: clearing(r.awr).map(s => s * r.potential),
    nu: vec(r.nu), chi: vec(r.chi), multiplied: vec(r.multiplied), beta: r.beta ?? 0, lambda: r.lambda ?? 0,
    first, length: Int32Array.from(first, (f, g) => last[g] - f + 1),
    at(temperature, background) {
      if (!(temperature > 0 && background.every(b => b >= 0))) {
        throw new Error(`[Lattice] no cross sections for ${name} at ${temperature} K with a background of ${background.find(b => !(b >= 0))} barns`);
      }
      // Past the hottest table, resonances go on widening as before; what warms slow
      // neutrons (bound atoms) is held, for by then there is no liquid left to do it
      const [t, wt] = between(roots, Math.sqrt(temperature), r.sigma0.length > 1);
      const look = (c: Curves) => {
        const out = new Float64Array(G), t1 = Math.min(t + 1, c.length - 1);
        addCurve(c[t], r.sigma0, background, 1 - wt, out);
        if (wt > 0) addCurve(c[t1], r.sigma0, background, wt, out);
        return out;
      };
      const bare = new Float64Array(G), shaded = look(elastic), t1 = Math.min(t + 1, r.temps.length - 1);
      for (let g = 0; g < G; g++) {
        bare[g] = (1 - wt) * r.elastic[t][0][g] + wt * r.elastic[t1][0][g];
        shaded[g] = bare[g] - shaded[g];
      }
      if (temperature !== lastT) {
        const [t, wt] = between(roots, Math.sqrt(temperature), false), t1 = Math.min(t + 1, dense.length - 1);
        const m = new Float64Array(G * G), p1 = new Float64Array(G);
        for (let i = 0; i < m.length; i++) m[i] = (1 - wt) * dense[t][i] + wt * dense[t1][i];
        for (let g = 0; g < G; g++) p1[g] = (1 - wt) * r.p1[t][g] + wt * r.p1[t1][g];
        lastT = temperature; lastScatter = m; lastP1 = p1;
      }
      return {
        capture: look(capture), fission: fission ? look(fission) : new Float64Array(G), total: look(total),
        elastic: bare, shaded, scatter: lastScatter, p1: lastP1,
      };
    },
  };
}

/** Values and slopes at the tabulated backgrounds: [temperature], then [s * GROUPS + g]. */
type Curves = Array<{ y: Float64Array; slope: Float64Array }>;

/** Where background s sits along a curve: log, with infinity one unit past the highest finite one. */
const along = (sigma0: number[], s: number) => s ? -Math.log(sigma0[s] / sigma0[1]) : -1;

/** Fritsch and Carlson's slopes, which keep a cubic from overshooting its points. */
function curves(sigma0: number[], table: number[][][]): Curves {
  const S = sigma0.length, x = sigma0.map((_, s) => along(sigma0, s));
  return table.map(rows => {
    const y = new Float64Array(S * G), slope = new Float64Array(S * G);
    for (let s = 0; s < S; s++) y.set(rows[s], s * G);
    for (let g = 0; g < G; g++) {
      const rise = (s: number) => (y[(s + 1) * G + g] - y[s * G + g]) / (x[s + 1] - x[s]);
      for (let s = 1; s < S; s++) {
        if (s === S - 1) { slope[s * G + g] = rise(s - 1); continue; }
        const a = rise(s - 1), b = rise(s), ha = x[s] - x[s - 1], hb = x[s + 1] - x[s];
        slope[s * G + g] = a * b > 0 ? 3 * (ha + hb) / ((2 * hb + ha) / a + (hb + 2 * ha) / b) : 0;
      }
    }
    return { y, slope };
  });
}

/**
 * Add `weight` of a curve at a background. Below the lowest tabulated one, an all
 * but pure lump of the nuclide, it stays there: less background shades no more.
 */
function addCurve(c: Curves[number], sigma0: number[], background: Float64Array, weight: number, out: Float64Array): void {
  const S = sigma0.length, { y, slope } = c;
  for (let g = 0; g < G; g++) {
    const b = background[g];
    if (S === 1) { out[g] += weight * y[g]; continue; }
    if (b >= sigma0[1]) {
      const w = sigma0[1] / b;
      out[g] += weight * ((1 - w) * y[g] + w * y[G + g]);
      continue;
    }
    let s = 1;
    while (s < S - 1 && b < sigma0[s + 1]) s++;
    const i = s * G + g, j = i + G;
    if (s === S - 1) { out[g] += weight * y[i]; continue; }
    const h = Math.log(sigma0[s] / sigma0[s + 1]), t = Math.log(sigma0[s] / b) / h, u = 1 - t;
    out[g] += weight * (u * u * (1 + 2 * t) * y[i] + t * t * (3 - 2 * t) * y[j] + h * t * u * (u * slope[i] - t * slope[j]));
  }
}

/** The tabulated temperature before x and how far to the next; past either end, the end, or on in a straight line. */
function between(xs: number[], x: number, onward: boolean): [number, number] {
  const n = xs.length;
  if (n === 1) return [0, 0];
  if (x <= xs[0]) return [0, 0];
  for (let i = 0; i < n - 1; i++) if (x < xs[i + 1]) return [i, (x - xs[i]) / (xs[i + 1] - xs[i])];
  return onward ? [n - 2, (x - xs[n - 2]) / (xs[n - 1] - xs[n - 2])] : [n - 1, 0];
}
