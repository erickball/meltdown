/**
 * Neutrons in a core whose parts differ: diffusion in a few energy groups over
 * rings and levels, with whatever stands round the core.
 *
 * It answers in terms of K, which turns neutrons born at each point of the mesh
 * into the neutrons their fissions make at each. K's largest eigenvalue is k. The
 * neutrons that delayed ones and a source keep going are a linear solve with the
 * same K. Both come out of one Krylov space, begun from the source, so nothing is
 * remembered from one solve to the next: the same core has the same answer, to
 * the last bit, whatever came before.
 *
 * It is the same all the way round: nothing here can lean to one side.
 */
import { GROUPS, GROUP_ENERGY } from './neutron-data';
import type { Smeared } from './lattice-cell';
import { equivalentSphere, wholeCore } from './core-leakage';

/** eV, where the few groups part. Only the last is thermal. */
const CUTS = [2.231e6, 8.21e5, 1.11e5, 5530, 48.052, 4, 0.625];
export const FEW = CUTS.length + 1;
const OF = Array.from({ length: GROUPS }, (_, g) => CUTS.filter(c => GROUP_ENERGY[g] <= c * 1.0001).length);

/**
 * Cross sections of one material in the few groups, 1/cm, end to end: diffusion
 * coefficient (cm), absorption, production, then scattering from g to h at
 * [3 * FEW + g * FEW + h]. What scatters back up is taken off what goes down.
 */
export type FewGroup = Float64Array;
export const FEW_LENGTH = FEW * (3 + FEW);

/** Averaged over `spectrum`, the flux in each of the many groups. */
export function collapse(s: Smeared, spectrum: ArrayLike<number>): FewGroup {
  const G = GROUPS, out = new Float64Array(FEW_LENGTH), flux = new Float64Array(FEW), S = 3 * FEW;
  for (let g = 0; g < G; g++) {
    const i = OF[g], f = spectrum[g];
    flux[i] += f;
    out[i] += f / (3 * s.transport[g]);
    out[FEW + i] += f * s.absorption[g];
    out[2 * FEW + i] += f * s.production[g];
    for (let h = 0; h < G; h++) if (OF[h] !== i) out[S + i * FEW + OF[h]] += f * s.scatter[g * G + h];
  }
  for (let i = 0; i < FEW; i++) for (let j = i + 1; j < FEW; j++) {
    out[S + i * FEW + j] -= out[S + j * FEW + i];
    out[S + j * FEW + i] = 0;
  }
  for (let i = 0; i < FEW; i++) {
    if (!(flux[i] > 0)) throw new Error(`[CoreRegions] a spectrum with nothing in group ${i + 1} of ${FEW}`);
    for (let k = 0; k < 3; k++) out[k * FEW + i] /= flux[i];
    for (let j = 0; j < FEW; j++) out[S + i * FEW + j] /= flux[i];
  }
  return out;
}

export function collapseSpectrum(chi: ArrayLike<number>): Float64Array {
  const out = new Float64Array(FEW);
  for (let g = 0; g < GROUPS; g++) out[OF[g]] += chi[g];
  return out;
}

// --- The mesh ---------------------------------------------------------------

/** What a point of the mesh is in: a level and ring of the core, or what is round it. */
export type Place = { level: number; ring: number } | 'below' | 'above' | 'beside';

export interface Mesh {
  /** cm, edges. The core is from z = 0 up. */
  r: number[]; z: number[];
  rings: number; levels: number;
  /** [level * rings + ring], from the middle out and the bottom up. */
  places: Place[];
  volume: Float64Array;
  /** Of the core alone, as a share of it. 0 outside. */
  share: Float64Array;
}

/** Steps across and up the core that it is never cut in fewer than, and through what is round it. */
const ACROSS = 9, UP = 20, AROUND = 3;

/** `bounds` from 0 to 1, each stretch cut evenly into steps about 1/n long. */
function cut(bounds: number[], n: number): { edges: number[]; of: number[] } {
  const edges = [0], of: number[] = [];
  for (let i = 0; i + 1 < bounds.length; i++) {
    const a = bounds[i], b = bounds[i + 1], m = Math.max(1, Math.ceil((b - a) * n - 1e-9));
    for (let k = 1; k <= m; k++) { edges.push(k === m ? b : a + (b - a) * k / m); of.push(i); }
  }
  return { edges, of };
}

/** Sizes in cm. `around`: how thick what stands round the core is; 0, nothing does. */
export function makeMesh(radius: number, height: number, levelBounds: number[], ringBounds: number[], around: number): Mesh {
  const across = cut(ringBounds, ACROSS), up = cut(levelBounds, UP);
  const r = across.edges.map(x => x * radius), z = up.edges.map(x => x * height);
  const steps = around > 0 ? Array.from({ length: AROUND }, (_, i) => around * ((i + 1) / AROUND) ** 1.5) : [];
  const rr = [...r, ...steps.map(s => radius + s)], zz = [...steps.map(s => -s).reverse(), ...z, ...steps.map(s => height + s)];
  const rings = rr.length - 1, levels = zz.length - 1, below = steps.length, whole = Math.PI * radius * radius * height;
  const places: Place[] = [], volume = new Float64Array(rings * levels), share = new Float64Array(rings * levels);
  for (let i = 0; i < levels; i++) for (let j = 0; j < rings; j++) {
    const p = i * rings + j, l = i - below;
    places.push(l < 0 ? 'below' : l >= up.of.length ? 'above' : j >= across.of.length ? 'beside' : { level: up.of[l], ring: across.of[j] });
    volume[p] = Math.PI * (rr[j + 1] ** 2 - rr[j] ** 2) * (zz[i + 1] - zz[i]);
    if (typeof places[p] === 'object') share[p] = volume[p] / whole;
  }
  return { r: rr, z: zz, rings, levels, places, volume, share };
}

/**
 * The mesh with an edge at each of `heights` (cm) too, and which point of the old
 * one each of its points is part of. A slice of no thickness changes nothing, so
 * the answer does not jump as a height passes an edge; one thinner than a
 * millionth of the core would only be lost in rounding, and is not made.
 */
export function cutAt(mesh: Mesh, heights: number[]): { mesh: Mesh; part: Int32Array } {
  const J = mesh.rings, z = [mesh.z[0]], of: number[] = [], least = 1e-6 * (mesh.z[mesh.levels] - mesh.z[0]);
  const at = [...heights].sort((a, b) => a - b);
  for (let i = 0; i < mesh.levels; i++) {
    for (const h of at) if (h > z[z.length - 1] + least && h < mesh.z[i + 1] - least) { z.push(h); of.push(i); }
    z.push(mesh.z[i + 1]); of.push(i);
  }
  const levels = of.length, N = levels * J, part = new Int32Array(N), places: Place[] = [], volume = new Float64Array(N), share = new Float64Array(N);
  for (let i = 0; i < levels; i++) for (let j = 0; j < J; j++) {
    const p = i * J + j, q = part[p] = of[i] * J + j, f = (z[i + 1] - z[i]) / (mesh.z[of[i] + 1] - mesh.z[of[i]]);
    places.push(mesh.places[q]); volume[p] = f * mesh.volume[q]; share[p] = f * mesh.share[q];
  }
  return { mesh: { r: mesh.r, z, rings: J, levels, places, volume, share }, part };
}

// --- K ----------------------------------------------------------------------

/** K for a mesh filled with `stuff`, whose fission neutrons are born with `chi`. */
export class Multiplication {
  /** By group: L D L' of its losses and its flow between neighbours. Each row is the band below the diagonal, then 1/D. */
  private factors: Float64Array[] = [];
  /** By point, 1/cm times cm³: made by each group; moved from group h to g at [g * FEW + h]. */
  private made: Float64Array[] = [];
  private moved: Array<Float64Array | undefined> = [];
  private N: number; private W: number;
  constructor(mesh: Mesh, stuff: FewGroup[], private chi: Float64Array) {
    const N = this.N = mesh.volume.length, V = mesh.volume;
    this.W = mesh.rings;
    const of = (k: number): Float64Array => { const out = new Float64Array(N); for (let p = 0; p < N; p++) out[p] = stuff[p][k] * V[p]; return out; };
    for (let g = 0; g < FEW; g++) {
      this.factors.push(factor(losses(mesh, stuff, g), N, this.W, g));
      this.made.push(of(2 * FEW + g));
      for (let h = 0; h < g; h++) this.moved[g * FEW + h] = of(3 * FEW + h * FEW + g);
    }
  }

  /** Solves for one group's flux, in place. The points of `x` start at W, after as many noughts. */
  private solve(g: number, x: Float64Array): void {
    const { N, W } = this, A = this.factors[g], w1 = W + 1;
    for (let p = 0, a = 0; p < N; p++, a += w1) {
      let s = x[p + W];
      for (let k = 0; k < W; k++) s -= A[a + k] * x[p + k];
      x[p + W] = s;
    }
    for (let p = 0; p < N; p++) x[p + W] *= A[p * w1 + W];
    for (let p = N - 1, a = p * w1; p >= 0; p--, a -= w1) {
      const v = x[p + W];
      for (let k = 0; k < W; k++) x[p + k] -= A[a + k] * v;
    }
  }

  /** Neutrons made at each point by `born` at each. */
  apply(born: Float64Array): Float64Array {
    const { N, W, chi } = this, out = new Float64Array(N), flux: Float64Array[] = [];
    for (let g = 0; g < FEW; g++) {
      const x = new Float64Array(N + W), c = chi[g], made = this.made[g];
      if (c) for (let p = 0; p < N; p++) x[p + W] = c * born[p];
      for (let h = 0; h < g; h++) {
        const m = this.moved[g * FEW + h]!, f = flux[h];
        for (let p = 0; p < N; p++) x[p + W] += m[p] * f[p + W];
      }
      this.solve(g, x);
      flux.push(x);
      for (let p = 0; p < N; p++) out[p] += made[p] * x[p + W];
    }
    return out;
  }

  /** The transpose: what neutrons born at each point go on to make, counting those made at each as worth `worth`. */
  applyTransposed(worth: Float64Array): Float64Array {
    const { N, W, chi } = this, out = new Float64Array(N), flux: Float64Array[] = new Array(FEW);
    for (let g = FEW - 1; g >= 0; g--) {
      const x = new Float64Array(N + W), made = this.made[g];
      for (let p = 0; p < N; p++) x[p + W] = made[p] * worth[p];
      for (let h = g + 1; h < FEW; h++) {
        const m = this.moved[h * FEW + g]!, f = flux[h];
        for (let p = 0; p < N; p++) x[p + W] += m[p] * f[p + W];
      }
      this.solve(g, x);
      flux[g] = x;
      for (let p = 0; p < N; p++) out[p] += chi[g] * x[p + W];
    }
    return out;
  }
}

/** What a group loses at each point and passes to the next ring out and the next level up: the diagonal at [W] of each row, neighbours before it. */
function losses(mesh: Mesh, stuff: FewGroup[], g: number): Float64Array {
  const { r, z, rings: J, levels: I, volume } = mesh, W = J, w1 = W + 1, A = new Float64Array(volume.length * w1);
  for (let i = 0; i < I; i++) for (let j = 0; j < J; j++) {
    const p = i * J + j, d = p * w1 + W, x = stuff[p], D = x[g], dz = z[i + 1] - z[i], dr = r[j + 1] - r[j];
    let lost = x[FEW + g];
    for (let h = g + 1; h < FEW; h++) lost += x[3 * FEW + g * FEW + h];
    A[d] += volume[p] * lost;
    const flat = Math.PI * (r[j + 1] ** 2 - r[j] ** 2), side = 2 * Math.PI * r[j + 1] * dz;
    // (nothing comes back from the outside: 0.7104 mean free paths to where the flux would reach nought)
    if (i === 0) A[d] += flat / (dz / 2 / D + 3 * 0.7104);
    if (i === I - 1) A[d] += flat / (dz / 2 / D + 3 * 0.7104);
    else {
      const c = flat / (dz / 2 / D + (z[i + 2] - z[i + 1]) / 2 / stuff[p + J][g]), e = (p + J) * w1 + W;
      A[d] += c; A[e] += c; A[e - J] -= c;
    }
    if (j === J - 1) A[d] += side / (dr / 2 / D + 3 * 0.7104);
    else {
      const c = side / (dr / 2 / D + (r[j + 2] - r[j + 1]) / 2 / stuff[p + 1][g]), e = d + w1;
      A[d] += c; A[e] += c; A[e - 1] -= c;
    }
  }
  return A;
}

function factor(A: Float64Array, N: number, W: number, g: number): Float64Array {
  const w1 = W + 1, D = new Float64Array(N);
  for (let p = 0; p < N; p++) {
    const a = p * w1 + W - p, from = Math.max(0, p - W);
    let d = A[a + p];
    for (let q = from; q < p; q++) {
      const b = q * w1 + W - q;
      let s = A[a + q];
      for (let k = from; k < q; k++) s -= A[a + k] * A[b + k];
      A[a + q] = s;           // still times D
    }
    for (let q = from; q < p; q++) { const s = A[a + q], l = s / D[q]; d -= l * s; A[a + q] = l; }
    if (!(d > 0)) throw new Error(`[CoreRegions] group ${g + 1} loses nothing at point ${p} of the core (${d})`);
    D[p] = d; A[a + p] = 1 / d;
  }
  return A;
}

// --- k, its shape, and what a source keeps going ----------------------------

export interface Settled {
  k: number;
  /** Neutrons made at each point as the core would have them by itself, adding to 1. */
  shape: Float64Array;
  /** Neutrons made at each point with `share` of them born at once, and `source` besides. */
  driven(share: number): Float64Array;
}

const TOLERANCE = 1e-8, LONGEST = 120;
const dot = (a: Float64Array, b: Float64Array): number => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };

/** Arnoldi's method from `apply(source)`, until both k and what `shares` asks to have driven, for that k, have settled. */
export function settle(apply: (x: Float64Array) => Float64Array, source: Float64Array, shares: (k: number) => number[] = () => []): Settled {
  const first = apply(source), size = Math.sqrt(dot(first, first));
  if (!(size > 0) || !isFinite(size)) throw new Error(`[CoreRegions] the source makes no neutrons (${size})`);
  const V = [first.map(x => x / size)], H: number[][] = [];      // H[column][row]
  const combine = (y: number[]): Float64Array => {
    const out = new Float64Array(first.length);
    y.forEach((c, i) => { for (let p = 0; p < out.length; p++) out[p] += c * V[i][p]; });
    return out;
  };
  const least = (share: number): { y: number[]; off: number } => {
    // min | size e1 - (I - share H) y |, by Givens rotations
    const m = H.length, R = H.map((h, c) => h.map((x, r) => (r === c ? 1 : 0) - share * x)), rhs = new Array(m + 1).fill(0);
    rhs[0] = size;
    for (let c = 0; c < m; c++) {
      const a = R[c][c], b = R[c][c + 1], d = Math.hypot(a, b), cs = a / d, sn = b / d;
      for (let k = c; k < m; k++) { const x = R[k][c], y = R[k][c + 1] ?? 0; R[k][c] = cs * x + sn * y; R[k][c + 1] = cs * y - sn * x; }
      const x = rhs[c]; rhs[c] = cs * x; rhs[c + 1] = -sn * x;
    }
    const y = new Array(m).fill(0);
    for (let c = m - 1; c >= 0; c--) { let s = rhs[c]; for (let k = c + 1; k < m; k++) s -= R[k][c] * y[k]; y[c] = s / R[c][c]; }
    return { y, off: Math.abs(rhs[m]) / size };
  };
  let guess: { k: number; z: number[] } | undefined;
  for (let m = 1; ; m++) {
    const w = apply(V[m - 1]), h: number[] = [];
    for (let pass = 0; pass < 2; pass++) for (let i = 0; i < m; i++) {
      const c = dot(w, V[i]);
      h[i] = (h[i] ?? 0) + c;
      for (let p = 0; p < w.length; p++) w[p] -= c * V[i][p];
    }
    const left = Math.sqrt(dot(w, w));
    h.push(left); H.push(h);
    const closed = left < 1e-13 * Math.abs(h[m - 1]);       // nothing new: what there is is exact
    if (closed || (m >= 4 && m % 2 === 0)) {
      guess = largest(H, guess);
      const done = closed || (left * Math.abs(guess.z[m - 1]) < TOLERANCE * guess.k && shares(guess.k).every(s => least(s).off < TOLERANCE));
      if (done) {
        const shape = combine(guess.z), total = shape.reduce((a, b) => a + b, 0);
        return { k: guess.k, shape: shape.map(x => x / total), driven: share => combine(least(share).y) };
      }
    }
    if (m === LONGEST) throw new Error(`[CoreRegions] the neutrons in the core have not settled in ${m} rounds (k ${guess?.k})`);
    V.push(w.map(x => x / left));
  }
}

/** The largest eigenvalue of the square part of H and its vector, from that of a smaller H if there is one. */
function largest(H: number[][], from?: { k: number; z: number[] }): { k: number; z: number[] } {
  const m = H.length, at = (r: number, c: number): number => H[c][r] ?? 0;
  const unit = (x: number[]): number[] => { const s = Math.sqrt(x.reduce((a, b) => a + b * b, 0)); return x.map(v => v / s); };
  const quotient = (x: number[]): number => { let s = 0; for (let r = 0; r < m; r++) for (let c = Math.max(0, r - 1); c < m; c++) s += x[r] * at(r, c) * x[c]; return s; };
  let z: number[];
  if (from) z = [...from.z, ...new Array(m - from.z.length).fill(0)];
  else {
    // H to the 2^14th leaves nothing but the largest
    let B = Array.from({ length: m }, (_, r) => Array.from({ length: m }, (_, c) => at(r, c)));
    for (let n = 0; n < 14; n++) {
      const top = Math.max(...B.flat().map(Math.abs)), next = B.map(row => B.map((_, c) => row.reduce((s, x, k) => s + x / top * B[k][c] / top, 0)));
      B = next;
    }
    const column = B.map(row => row[0]);
    z = column.some(x => x !== 0) ? unit(column) : B.map(row => row[m - 1]);
    z = unit(z);
  }
  let k = quotient(z);
  for (let round = 0; round < 6; round++) {
    const next = unit(solveSmall(Array.from({ length: m }, (_, r) => Array.from({ length: m }, (_, c) => at(r, c) - (r === c ? k : 0))), z));
    const was = k;
    k = quotient(next); z = next;
    if (Math.abs(k - was) < 1e-15 * Math.abs(k)) break;
  }
  return { k, z };
}

function solveSmall(A: number[][], b: number[]): number[] {
  const m = b.length, x = [...b];
  for (let c = 0; c < m; c++) {
    let p = c;
    for (let r = c + 1; r < m; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    [A[c], A[p]] = [A[p], A[c]]; [x[c], x[p]] = [x[p], x[c]];
    if (A[c][c] === 0) A[c][c] = 1e-300;       // (an eigenvalue to the last bit, as it should be)
    for (let r = c + 1; r < m; r++) {
      const f = A[r][c] / A[c][c];
      if (!f) continue;
      for (let k = c; k < m; k++) A[r][k] -= f * A[c][k];
      x[r] -= f * x[c];
    }
  }
  for (let c = m - 1; c >= 0; c--) { for (let k = c + 1; k < m; k++) x[c] -= A[c][k] * x[k]; x[c] /= A[c][c]; }
  const top = Math.max(...x.map(Math.abs));
  return x.map(v => v / top);
}

/**
 * k of a cylinder `radius` by `height` cm, one material all through, in two
 * dimensions. A sphere that leaks as much (core-leakage.ts) is as good where
 * nothing stands round the core. Where something does, what it sends back is not
 * the same all round, and a sphere is 1% out for a tall bed in graphite and 8%
 * for a flat core in lead. It still gives the flux the few groups are averaged over.
 */
export function cylinderK(core: Smeared, radius: number, height: number, reflector: { thickness: number; material: Smeared }): number {
  const { flux, outside } = wholeCore(core, equivalentSphere(radius, height), reflector, false);
  const inside = collapse(core, flux), around = collapse(reflector.material, outside!), mesh = makeMesh(radius, height, [0, 1], [0, 1], reflector.thickness);
  const K = new Multiplication(mesh, mesh.places.map(p => typeof p === 'object' ? inside : around), collapseSpectrum(core.chi));
  return settle(x => K.apply(x), mesh.share).k;
}
