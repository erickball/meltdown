/**
 * k of a whole core from its stirred-up cells (lattice-cell.ts), with the
 * neutrons that leak out of it and those a reflector sends back.
 *
 * Diffusion in all 51 groups, outward through a sphere of core and a shell of
 * reflector. The sphere is the one that leaks as the cylinder does: the same
 * buckling, (pi/R)^2 = (2.405/a)^2 + (pi/h)^2. So what is where in the core is
 * not in this, only how much gets out of it.
 *
 * The groups and the rings are solved all at once (a block for each ring), so a
 * hundred tons of graphite takes no longer to settle than a bucket of water.
 */
import { GROUPS, GROUP_ENERGY } from './neutron-data';
import type { Smeared } from './lattice-cell';

/** cm */
export function equivalentSphere(radius: number, height: number): number {
  return Math.PI / Math.sqrt((2.405 / radius) ** 2 + (Math.PI / height) ** 2);
}

/** Seconds per cm of travel: 1/v averaged over the group, for a flux as 1/E down to 0.05 eV and as E below. */
const SLOWNESS = Array.from({ length: GROUPS }, (_, g) => {
  const top = GROUP_ENERGY[g], low = Math.max(GROUP_ENERGY[g + 1], 1e-5);
  let sum = 0, weight = 0;
  for (let i = 0; i < 40; i++) {
    const E = low * (top / low) ** ((i + 0.5) / 40), w = E > 0.05 ? 1 : (E / 0.05) ** 2 * Math.exp(2 - 2 * E / 0.05);
    sum += w / (1.383e6 * Math.sqrt(E)); weight += w;
  }
  return sum / weight;
});

const RINGS_CORE = 14, RINGS_REFLECTOR = 10;

export interface CoreResult {
  k: number;
  /** s: how much reactivity an absorber of 1/v takes, per 1/s of it. */
  generationTime: number;
  /** The flux in each group, over the core and over the reflector; to scale with each other. */
  flux: Float64Array; outside?: Float64Array;
}

/** k of a sphere of core `radius` cm with `reflector` round it; the generation time only if `timed`. */
export function wholeCore(core: Smeared, radius: number, reflector?: { thickness: number; material: Smeared }, timed = true): CoreResult {
  const { k, flux, outside } = solveSphere(core, radius, reflector, 0);
  if (!timed) return { k, generationTime: NaN, flux, outside };
  // Give every neutron one chance in 1/rate seconds of vanishing, and see what that costs
  const rate = 10;
  const less = solveSphere(core, radius, reflector, rate, k).k;
  return { k, generationTime: (1 / less - 1 / k) / rate, flux, outside };
}

function solveSphere(
  core: Smeared, radius: number, reflector: { thickness: number; material: Smeared } | undefined, rate: number, guess?: number,
): { k: number; flux: Float64Array; outside?: Float64Array } {
  const G = GROUPS, edges = [0], stuff: Smeared[] = [];
  for (let i = 1; i <= RINGS_CORE; i++) { edges.push(radius * i / RINGS_CORE); stuff.push(core); }
  if (reflector && reflector.thickness > 0) for (let i = 1; i <= RINGS_REFLECTOR; i++) {
    // thinnest against the core, where the flux of slow neutrons peaks
    edges.push(radius + reflector.thickness * (i / RINGS_REFLECTOR) ** 1.5); stuff.push(reflector.material);
  }
  const N = stuff.length, size = (r: number) => 4 / 3 * Math.PI * r ** 3;
  const volume = stuff.map((_, i) => size(edges[i + 1]) - size(edges[i]));
  const width = stuff.map((_, i) => edges[i + 1] - edges[i]);
  // Flow out of ring i through its outer face, per unit of (flux here - flux there)
  const join = stuff.map((s, i) => {
    const area = 4 * Math.PI * edges[i + 1] ** 2, out = new Float64Array(G);
    for (let g = 0; g < G; g++) {
      const here = width[i] / 2 * 3 * s.transport[g];
      // past the outside there is nothing: 0.7104 mean free paths to where the flux would reach nought
      out[g] = area / (here + (i < N - 1 ? width[i + 1] / 2 * 3 * stuff[i + 1].transport[g] : 3 * 0.7104));
    }
    return out;
  });
  const blockOf = (i: number, over: number): Float64Array => {
    const s = stuff[i], V = volume[i], A = new Float64Array(G * G);
    for (let g = 0; g < G; g++) {
      for (let h = 0; h < G; h++) A[g * G + h] = -V * (s.scatter[h * G + g] + s.chi[g] * s.production[h] * over);
      A[g * G + g] += V * (s.transport[g] + rate * SLOWNESS[g]) + join[i][g] + (i ? join[i - 1][g] : 0);
    }
    return A;
  };
  // Inverse iteration with a k a little above the answer taken into the matrix: a few rounds do it
  let flux: Float64Array[] = stuff.map((_, i) => new Float64Array(G).fill(i < RINGS_CORE ? Math.sin(Math.PI * (i + 0.5) / (RINGS_CORE + 1)) / (i + 0.5) : 0));
  let k = guess ?? 0;
  if (!k) {
    let made = 0, lost = 0;     // as if none leaked
    for (let g = 0; g < G; g++) { made += core.flux[g] * core.production[g]; lost += core.flux[g] * core.absorption[g]; }
    k = made / lost;
  }
  const shift = guess ? guess * 1.02 : k * 1.02;
  // Forward elimination, keeping each ring's factors
  const inverse: Float64Array[] = [];
  for (let i = 0; i < N; i++) {
    const A = blockOf(i, 1 / shift);
    if (i) {
      const before = inverse[i - 1];
      for (let g = 0; g < G; g++) for (let h = 0; h < G; h++) A[g * G + h] -= join[i - 1][g] * before[g * G + h] * join[i - 1][h];
    }
    inverse.push(invert(A, G));
  }
  const fissions = (f: Float64Array[]) => f.map((x, i) => {
    let s = 0;
    for (let g = 0; g < G; g++) s += x[g] * stuff[i].production[g];
    return s * volume[i];
  });
  let source = fissions(flux), total = source.reduce((a, b) => a + b, 0);
  source = source.map(s => s / total);
  for (let round = 0; ; round++) {
    if (round > 200) throw new Error(`[Lattice] the neutrons in a core have not settled (k ${k})`);
    const q = stuff.map((s, i) => Float64Array.from(s.chi, c => c * source[i]));
    for (let i = 1; i < N; i++) {
      const y = times(inverse[i - 1], q[i - 1], G);
      for (let g = 0; g < G; g++) q[i][g] += join[i - 1][g] * y[g];
    }
    flux = new Array(N);
    for (let i = N - 1; i >= 0; i--) {
      if (i < N - 1) for (let g = 0; g < G; g++) q[i][g] += join[i][g] * flux[i + 1][g];
      flux[i] = times(inverse[i], q[i], G);
    }
    const made = fissions(flux);
    total = made.reduce((a, b) => a + b, 0);
    // (M - F/shift) flux = source, so source = F flux / total and 1/k = 1/shift + 1/total
    const next = 1 / (1 / shift + 1 / total), settled = Math.abs(next - k) < 1e-8;
    k = next;
    source = made.map(s => s / total);
    if (settled) {
      const over = (from: number, to: number): Float64Array => {
        const sum = new Float64Array(G);
        for (let i = from; i < to; i++) for (let g = 0; g < G; g++) sum[g] += flux[i][g] * volume[i];
        return sum;
      };
      return { k, flux: over(0, RINGS_CORE), outside: N > RINGS_CORE ? over(RINGS_CORE, N) : undefined };
    }
  }
}

function times(A: Float64Array, x: Float64Array, n: number): Float64Array {
  const out = new Float64Array(n);
  for (let r = 0; r < n; r++) { let s = 0; for (let c = 0; c < n; c++) s += A[r * n + c] * x[c]; out[r] = s; }
  return out;
}

function invert(A: Float64Array, n: number): Float64Array {
  const B = new Float64Array(n * n);
  for (let i = 0; i < n; i++) B[i * n + i] = 1;
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(A[r * n + c]) > Math.abs(A[p * n + c])) p = r;
    if (p !== c) for (let k = 0; k < n; k++) {
      let t = A[c * n + k]; A[c * n + k] = A[p * n + k]; A[p * n + k] = t;
      t = B[c * n + k]; B[c * n + k] = B[p * n + k]; B[p * n + k] = t;
    }
    const d = 1 / A[c * n + c];
    for (let k = 0; k < n; k++) { A[c * n + k] *= d; B[c * n + k] *= d; }
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = A[r * n + c];
      if (f === 0) continue;
      for (let k = c; k < n; k++) A[r * n + k] -= f * A[c * n + k];
      for (let k = 0; k < n; k++) B[r * n + k] -= f * B[c * n + k];
    }
  }
  return B;
}
