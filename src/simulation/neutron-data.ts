/**
 * Cross sections of each nuclide in 44 energy groups (ENDF/B-VIII.0), from
 * neutron-data.json, which scripts/build-neutron-data.py makes.
 *
 * A nuclide's cross sections depend on its temperature, which widens its
 * resonances, and on its background: what else there is to hit for each atom of
 * it, in barns. The more there is of it, the more its own resonances shade it.
 * Between the tabulated points this goes by the square root of temperature and
 * the logarithm of the background.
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
  capture: Float64Array; fission: Float64Array;
  /** What resonance shading leaves of the scattering. */
  elasticScale: Float64Array;
  /** From g to h at [g * GROUPS + h]. */
  scatter: Float64Array; p1: Float64Array;
}

export interface Nuclide {
  name: string; awr: number; potential: number; sigma0: number[]; fissionable: boolean;
  nu: Float64Array; chi: Float64Array; multiplied: Float64Array; beta: number; lambda: number;
  /** Where each row of `scatter` starts and how long it is, over all temperatures. */
  first: Int32Array; length: Int32Array;
  at(temperature: number, background: number): Microscopic;
}

const G = GROUPS;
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
  const roots = r.temps.map(Math.sqrt), logs = r.sigma0.map(Math.log);
  let lastT = NaN, lastScatter = dense[0], lastP1 = new Float64Array(G);

  return {
    name, awr: r.awr, potential: r.potential, sigma0: r.sigma0, fissionable: !!r.fission,
    nu: vec(r.nu), chi: vec(r.chi), multiplied: vec(r.multiplied), beta: r.beta ?? 0, lambda: r.lambda ?? 0,
    first, length: Int32Array.from(first, (f, g) => last[g] - f + 1),
    at(temperature, background) {
      if (!(temperature > 0 && background >= 0)) {
        throw new Error(`[Lattice] no cross sections for ${name} at ${temperature} K with a background of ${background} barns`);
      }
      const [t, wt] = between(roots, Math.sqrt(temperature));
      const [s, ws] = between(logs, Math.log(background));
      const look = (table: number[][][]) => {
        const out = new Float64Array(G);
        const t1 = Math.min(t + 1, table.length - 1), s1 = Math.min(s + 1, table[0].length - 1);
        const a = table[t][s], b = table[t][s1], c = table[t1][s], d = table[t1][s1];
        for (let g = 0; g < G; g++) out[g] = (1 - wt) * ((1 - ws) * a[g] + ws * b[g]) + wt * ((1 - ws) * c[g] + ws * d[g]);
        return out;
      };
      const elasticScale = look(r.elastic);
      for (let g = 0; g < G; g++) elasticScale[g] /= (1 - wt) * r.elastic[t][0][g] + wt * r.elastic[Math.min(t + 1, r.temps.length - 1)][0][g];
      if (temperature !== lastT) {
        const t1 = Math.min(t + 1, dense.length - 1), m = new Float64Array(G * G), p1 = new Float64Array(G);
        for (let i = 0; i < m.length; i++) m[i] = (1 - wt) * dense[t][i] + wt * dense[t1][i];
        for (let g = 0; g < G; g++) p1[g] = (1 - wt) * r.p1[t][g] + wt * r.p1[t1][g];
        lastT = temperature; lastScatter = m; lastP1 = p1;
      }
      return {
        capture: look(r.capture), fission: r.fission ? look(r.fission) : new Float64Array(G),
        elasticScale, scatter: lastScatter, p1: lastP1,
      };
    },
  };
}

/**
 * The tabulated point before x and how far to the next. Past either end it stays
 * at the end: the data are no wider, and a background beyond them (1e10 barns, or
 * an all but pure metal) changes nothing more.
 */
function between(xs: number[], x: number): [number, number] {
  const n = xs.length;
  if (n === 1) return [0, 0];
  const up = xs[1] > xs[0] ? 1 : -1;
  if (up * x <= up * xs[0]) return [0, 0];
  for (let i = 0; i < n - 1; i++) if (up * x < up * xs[i + 1]) return [i, (x - xs[i]) / (xs[i + 1] - xs[i])];
  return [n - 1, 0];
}
