/**
 * k of one repeating cell of a core, whatever it is made of.
 *
 * A cell is zones one inside another (rings of a cylinder, or shells of a
 * sphere), each of some material, and any zone may have lumps standing in it:
 * fuel pins, coated grains, absorber rods. Materials are atoms per barn-cm at a
 * temperature, looked up in neutron-data.json (ENDF/B-VIII.0 in 44 energy
 * groups). Nothing here knows what a PWR or a CANDU is, and there is no constant
 * fitted to one: what voiding does, for instance, comes out of where neutrons
 * slow down and how far the pins then shade each other.
 *
 * HOW
 * Neutrons are followed from collision to collision. P(i to j), the chance that
 * one starting in part i has its next collision in part j, comes from straight
 * lines drawn through the zones. At the cell's edge a neutron comes back in at
 * random (a white boundary), standing for the cell next door.
 *
 * Lumps are not drawn. To a neutron crossing the zone they are a mixture with its
 * material, each counting for less than its atoms by the chance E that a neutron
 * born in the lump gets out without hitting anything: a black pin is no blacker
 * than its surface. One born in a lump first has to get out of it, with that same
 * E. Both directions then agree, V S P(i to j) = V S P(j to i), as they must. So
 * lumps stand at random in this model, which pins do not quite.
 *
 * RESONANCES. Atoms in a lump shade those behind them from the energies they
 * absorb best, so the cross section of each nuclide depends on what else there is
 * per atom of it: the "background". A lump adds its surface to that, as an extra
 * cross section 1/(mean chord), less the part of the surface that looks at other
 * lumps (the Dancoff factor), which is found by making the lumps black and asking
 * how many neutrons leaving one end in another.
 *
 * LEFT OUT: how one nuclide's resonances shade another's; scattering with a
 * preferred direction, but for the transport correction; the corners of a square
 * cell.
 */

import { nuclide, GROUPS, GROUP_ENERGY, type Nuclide } from './neutron-data';

export interface CellMaterial {
  /** K */
  temperature: number;
  /** atoms/(barn cm), by the names in neutron-data.json */
  nuclides: Record<string, number>;
}

/** Things standing in a zone: pins (cylinders as long as the cell) or grains (spheres). */
export interface CellLumps {
  shape: 'pin' | 'grain';
  /** How many in this zone: per cell, for pins of a cylindrical cell or grains of a spherical one. */
  count: number;
  /** Layers from the middle out. The first is what shades itself; the rest count as part of the zone. */
  radii: Array<{ outer: number; material: CellMaterial }>;
}

export interface CellZone {
  /** cm */
  outer: number;
  material: CellMaterial;
  lumps?: CellLumps[];
}

export interface Cell {
  shape: 'cylinder' | 'sphere';
  /** From the middle out. The last one's radius is the cell's. */
  zones: CellZone[];
}

export interface CellResult {
  /** Neutrons made for each one absorbed, in an endless lattice of these cells. */
  kInf: number;
  /** The cell stirred into one material, flux-weighted: what the core as a whole sees. */
  smeared: Smeared;
  /** Dancoff factor of each self-shading lump or zone, in the order they were given. */
  dancoff: number[];
  /** What absorbed and made neutrons, per neutron made, by nuclide. */
  absorbed: Record<string, number>;
}

/** Cross sections of the whole cell, 1/cm, by group. */
export interface Smeared {
  flux: Float64Array;
  transport: Float64Array;
  absorption: Float64Array;
  production: Float64Array;
  fission: Float64Array;
  /** scatter[g * GROUPS + h]: from g to h. Counts both neutrons of an (n,2n). */
  scatter: Float64Array;
  chi: Float64Array;
  /** Neutrons per fission that come late, per neutron made, and how fast (1/s). */
  beta: number;
  lambda: number;
}

// --- Bickley functions ------------------------------------------------------
// Ki_n(x) = integral over 0..pi/2 of exp(-x/sin t) sin^(n-1) t dt: how a beam
// thins crossing something long, averaged over how steeply it goes.

const KI_STEP = 0.02, KI_END = 30;
const KI3 = bickleyTable(3), KI2 = bickleyTable(2);

function bickleyTable(n: number): Float64Array {
  const N = Math.round(KI_END / KI_STEP) + 2, out = new Float64Array(N);
  const M = 400;   // the integrand and all its derivatives vanish at one end and are even at the other
  for (let m = 0; m < M; m++) {
    const s = Math.sin(((m + 0.5) / M) * Math.PI / 2), w = Math.pow(s, n - 1) * Math.PI / 2 / M;
    for (let i = 0; i < N; i++) out[i] += w * Math.exp(-i * KI_STEP / s);
  }
  return out;
}

function ki3(x: number): number {
  if (x >= KI_END) return 0;
  const i = Math.floor(x / KI_STEP), t = x / KI_STEP - i, u = 1 - t;
  // Cubic through both ends with the right slopes, Ki3' = -Ki2
  return u * u * (1 + 2 * t) * KI3[i] + t * t * (3 - 2 * t) * KI3[i + 1]
    - KI_STEP * t * u * (u * KI2[i] - t * KI2[i + 1]);
}

// --- Lines through zones ----------------------------------------------------

const GAUSS_X = [0.9602898564975363, 0.7966664774136267, 0.5255324099163290, 0.1834346424956498];
const GAUSS_W = [0.1012285362903763, 0.2223810344533745, 0.3137066458778873, 0.3626837833783620];

interface Lines {
  /** Innermost zone each line crosses, its weight, and half its length in every zone. */
  inner: number[]; weight: number[]; half: Float64Array[];
}

/** Lines across the cell, closer together where they graze a zone's edge. */
function drawLines(shape: Cell['shape'], radii: number[]): Lines {
  const out: Lines = { inner: [], weight: [], half: [] };
  for (let k = 0; k < radii.length; k++) {
    const a = k ? radii[k - 1] : 0, b = radii[k];
    for (const sign of [-1, 1]) for (let q = 0; q < 4; q++) {
      // y = b - (b-a) t^2 takes out the square root at the zone's edge
      const t = (1 + sign * GAUSS_X[q]) / 2, y = b - (b - a) * t * t;
      const dy = GAUSS_W[q] / 2 * 2 * t * (b - a);
      const half = new Float64Array(radii.length);
      let before = 0;
      for (let i = k; i < radii.length; i++) {
        const s = Math.sqrt(radii[i] * radii[i] - y * y);
        half[i] = s - before;
        before = s;
      }
      out.inner.push(k); out.half.push(half);
      out.weight.push(shape === 'cylinder' ? 2 * dy : 2 * Math.PI * y * dy);
    }
  }
  return out;
}

/**
 * P[i*n + j]: the chance that a neutron born evenly through zone i next collides
 * in zone j, for zones of cross section `sigma`, the cell's edge sending it back.
 */
function zoneProbabilities(
  shape: Cell['shape'], lines: Lines, volume: number[], surface: number, sigma: Float64Array, P: Float64Array,
): void {
  const n = volume.length;
  // S[i][j] = V_i sigma_i P(i to j), before the edge; the same either way round
  const S = new Float64Array(n * n);
  // One way along a line: thick(0) is a neutron that has crossed nothing
  const f = shape === 'cylinder' ? ki3 : (x: number) => Math.exp(-x);
  const f0 = f(0);
  const tau = new Float64Array(n);
  for (let l = 0; l < lines.inner.length; l++) {
    const k = lines.inner[l], w = lines.weight[l], half = lines.half[l];
    for (let i = k; i < n; i++) tau[i] = half[i] * sigma[i];
    for (let i = k; i < n; i++) {
      // Within one pass of zone i (the middle one is passed once, both halves together)
      const own = i === k ? 2 * tau[i] : tau[i];
      S[i * n + i] += (i === k ? 1 : 2) * w * (own - (f0 - f(own)));
      // From one side of i through the middle to its other side
      if (i > k) {
        let gap = 0;
        for (let m = k; m < i; m++) gap += 2 * tau[m];
        S[i * n + i] += w * (f(gap) - 2 * f(gap + tau[i]) + f(gap + 2 * tau[i]));
      }
      let near = 0;
      for (let j = i + 1; j < n; j++) {
        // Outward from i's near side to j, and from its far side across the middle
        let across = near;
        for (let m = k; m < i; m++) across += 2 * tau[m];
        let v: number;
        if (i === k) {
          v = f(near) - f(near + 2 * tau[i]) - f(near + tau[j]) + f(near + 2 * tau[i] + tau[j]);
        } else {
          v = f(near) - f(near + tau[i]) - f(near + tau[j]) + f(near + tau[i] + tau[j]);
          const far = across + tau[i];
          v += f(far) - f(far + tau[i]) - f(far + tau[j]) + f(far + tau[i] + tau[j]);
        }
        S[i * n + j] += w * v;
        near += tau[j];
      }
    }
  }
  for (let i = 0; i < n; i++) for (let j = 0; j < i; j++) S[i * n + j] = S[j * n + i];
  // What does not collide reaches the edge, and comes back in spread evenly
  const out = new Float64Array(n);
  let crossing = 0;
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let j = 0; j < n; j++) sum += S[i * n + j];
    out[i] = volume[i] * sigma[i] - sum;       // V_i sigma_i P(i to edge)
    crossing += 4 * out[i] / surface;          // chance that one coming in collides at all
  }
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let j = 0; j < n; j++) {
      P[i * n + j] = S[i * n + j] + out[i] * (4 * out[j] / surface) / crossing;
      sum += P[i * n + j];
    }
    for (let j = 0; j < n; j++) P[i * n + j] /= sum;
  }
}

/** Chance that a neutron born evenly in a lump gets out without a collision. */
function escape(shape: 'pin' | 'grain', radius: number, sigma: number): number {
  const x = sigma * radius;
  if (shape === 'grain') {
    if (x < 0.02) return 1 - 0.75 * x + 0.4 * x * x;
    return 3 / (8 * x * x * x) * (2 * x * x - 1 + (1 + 2 * x) * Math.exp(-2 * x));
  }
  // Carlvik's two terms for a cylinder, good to about 1%
  const c = 2 * x;
  return 1 - c * (2 / (c + 2) - 1 / (c + 3));
}

// --- The cell ---------------------------------------------------------------

/** One thing a neutron can collide in: a zone's own material, or the core or a coat of its lumps. */
interface Part {
  zone: number;
  volume: number;
  material: CellMaterial;
  nuclides: Array<{ of: Nuclide; density: number }>;
  /** A self-shading lump, and its mean chord (4 V / S), cm. */
  lump?: { shape: 'pin' | 'grain'; radius: number };
  chord: number;
  shades: boolean;
}

function partsOf(cell: Cell): { parts: Part[]; radii: number[]; zoneVolume: number[]; surface: number } {
  const parts: Part[] = [], radii = cell.zones.map(z => z.outer), zoneVolume: number[] = [];
  const size = (r: number) => cell.shape === 'cylinder' ? Math.PI * r * r : 4 / 3 * Math.PI * r ** 3;
  const resolve = (m: CellMaterial) => Object.entries(m.nuclides)
    .filter(([, d]) => d !== 0).map(([name, density]) => ({ of: nuclide(name), density }));
  const shading = (m: CellMaterial) => resolve(m).some(x => x.of.sigma0.length > 1);
  cell.zones.forEach((zone, z) => {
    const inner = z ? cell.zones[z - 1].outer : 0;
    if (!(zone.outer > inner)) throw new Error(`[Lattice] zone ${z + 1} of a cell ends at ${zone.outer} cm, inside the one before it (${inner} cm)`);
    const volume = size(zone.outer) - size(inner);
    zoneVolume.push(volume);
    let taken = 0;
    for (const lumps of zone.lumps ?? []) {
      const each = (r: number) => lumps.shape === 'pin' ? Math.PI * r * r : 4 / 3 * Math.PI * r ** 3;
      if (lumps.shape === 'grain' && cell.shape === 'cylinder') throw new Error('[Lattice] grains need a spherical cell');
      if (lumps.shape === 'pin' && cell.shape === 'sphere') throw new Error('[Lattice] pins need a cylindrical cell');
      lumps.radii.forEach((layer, i) => {
        const from = i ? lumps.radii[i - 1].outer : 0;
        const v = lumps.count * (each(layer.outer) - each(from));
        taken += v;
        parts.push({
          zone: z, volume: v, material: layer.material, nuclides: resolve(layer.material),
          ...(i === 0 ? { lump: { shape: lumps.shape, radius: layer.outer } } : {}),
          chord: i === 0 ? (lumps.shape === 'pin' ? 2 : 4 / 3) * layer.outer : 2 * (layer.outer - from),
          shades: shading(layer.material),
        });
      });
    }
    if (!(taken < volume)) throw new Error(`[Lattice] what stands in zone ${z + 1} of a cell fills ${(100 * taken / volume).toFixed(0)}% of it, leaving no room for the material between`);
    const area = cell.shape === 'cylinder' ? 2 * Math.PI * (zone.outer + inner) : 4 * Math.PI * (zone.outer ** 2 + inner ** 2);
    parts.push({
      zone: z, volume: volume - taken, material: zone.material, nuclides: resolve(zone.material),
      chord: 4 * volume / area, shades: shading(zone.material),
    });
  });
  const R = radii[radii.length - 1];
  return { parts, radii, zoneVolume, surface: cell.shape === 'cylinder' ? 2 * Math.PI * R : 4 * Math.PI * R * R };
}

/** Chances between parts, from those between zones and out of lumps. P[i*n + j]. */
function partProbabilities(
  cell: Cell, geo: ReturnType<typeof partsOf>, lines: Lines, sigma: Float64Array, P: Float64Array,
): void {
  const { parts, zoneVolume, surface } = geo, n = parts.length, nz = zoneVolume.length;
  const E = new Float64Array(n), smeared = new Float64Array(nz), Z = new Float64Array(nz * nz);
  for (let i = 0; i < n; i++) {
    const p = parts[i];
    E[i] = p.lump ? escape(p.lump.shape, p.lump.radius, sigma[i]) : 1;
    smeared[p.zone] += p.volume * sigma[i] * E[i] / zoneVolume[p.zone];
  }
  zoneProbabilities(cell.shape, lines, zoneVolume, surface, smeared, Z);
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
    const q = parts[j];
    P[i * n + j] = E[i] * Z[parts[i].zone * nz + q.zone] * q.volume * sigma[j] * E[j] / (zoneVolume[q.zone] * smeared[q.zone])
      + (i === j ? 1 - E[i] : 0);
  }
}

/** Solve A x = b for several b at once, in place. A is n x n, B is n x m. */
function solve(A: Float64Array, B: Float64Array, n: number, m: number): void {
  for (let c = 0; c < n; c++) {
    let pivot = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(A[r * n + c]) > Math.abs(A[pivot * n + c])) pivot = r;
    if (pivot !== c) {
      for (let k = 0; k < n; k++) { const t = A[c * n + k]; A[c * n + k] = A[pivot * n + k]; A[pivot * n + k] = t; }
      for (let k = 0; k < m; k++) { const t = B[c * m + k]; B[c * m + k] = B[pivot * m + k]; B[pivot * m + k] = t; }
    }
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = A[r * n + c] / A[c * n + c];
      if (f === 0) continue;
      for (let k = c; k < n; k++) A[r * n + k] -= f * A[c * n + k];
      for (let k = 0; k < m; k++) B[r * m + k] -= f * B[c * m + k];
    }
  }
  for (let r = 0; r < n; r++) for (let k = 0; k < m; k++) B[r * m + k] /= A[r * n + r];
}

/** Cross sections of each part, 1/cm. */
interface PartSigma {
  transport: Float64Array; total: Float64Array; absorption: Float64Array; fission: Float64Array; production: Float64Array;
  /** From g to h, the transport correction already taken from g to g. */
  scatter: Float64Array;
  absorbedBy: Map<string, Float64Array>;
  /** Neutrons made by each thing that fissions, 1/cm. */
  makers: Array<{ of: Nuclide; production: Float64Array }>;
}

/** What a neutron sees of everything but resonances, 1/cm: for the background. */
const potentialOf = (p: Part) => p.nuclides.reduce((s, x) => s + x.density * x.of.potential, 0);

/**
 * How much of its surface each self-shading part has to itself: the black-lump
 * limit of the chance of leaving it and not ending in another like it.
 */
function dancoffFactors(cell: Cell, geo: ReturnType<typeof partsOf>, lines: Lines): number[] {
  const { parts } = geo, n = parts.length, sigma = new Float64Array(n), P = new Float64Array(n * n);
  const fuel = parts.map(p => p.nuclides.some(x => x.of.fissionable));
  return parts.map((p, i) => {
    if (!p.shades) return 0;
    const like = parts.map((_, j) => j === i || (fuel[i] && fuel[j]));
    parts.forEach((q, j) => { sigma[j] = like[j] ? 1e4 / q.chord : potentialOf(q); });
    partProbabilities(cell, geo, lines, sigma, P);
    let leaves = 0;
    for (let j = 0; j < n; j++) if (!like[j]) leaves += P[i * n + j];
    return 1 - leaves * sigma[i] * p.chord;
  });
}

const BELL = 1.16;

function partSigma(p: Part, dancoff: number): PartSigma {
  const G = GROUPS;
  const out: PartSigma = {
    transport: new Float64Array(G), total: new Float64Array(G), absorption: new Float64Array(G),
    fission: new Float64Array(G), production: new Float64Array(G), scatter: new Float64Array(G * G), absorbedBy: new Map(), makers: [],
  };
  const potential = potentialOf(p);
  const surface = BELL * (1 - dancoff) / (1 + (BELL - 1) * dancoff) / p.chord;
  for (const { of, density } of p.nuclides) {
    const background = (potential - density * of.potential + (p.shades ? surface : 0)) / density;
    const x = of.at(p.material.temperature, background);
    const absorbed = new Float64Array(G);
    for (let g = 0; g < G; g++) {
      const a = density * (x.capture[g] + x.fission[g] - of.multiplied[g]);
      absorbed[g] = a;
      out.absorption[g] += a;
      out.fission[g] += density * x.fission[g];
      out.production[g] += density * x.fission[g] * of.nu[g];
      const scale = x.elasticScale[g];
      let sum = 0;
      for (let h = of.first[g]; h < of.first[g] + of.length[g]; h++) {
        const s = density * x.scatter[g * G + h] * scale;
        sum += s;
        out.scatter[g * G + h] += s;
      }
      const forward = density * x.p1[g] * scale;
      out.scatter[g * G + g] -= forward;
      out.total[g] += a + sum;
      out.transport[g] += a + sum - forward;
    }
    out.absorbedBy.set(of.name, absorbed);
    if (of.fissionable) out.makers.push({ of, production: x.fission.map((f, g) => density * f * of.nu[g]) });
  }
  return out;
}

/** Everything about a cell that depends only on what it is made of, then k. */
export function solveCell(cell: Cell): CellResult {
  const geo = partsOf(cell), { parts } = geo, n = parts.length, G = GROUPS;
  const lines = drawLines(cell.shape, geo.radii);
  const dancoff = dancoffFactors(cell, geo, lines);
  const xs = parts.map((p, i) => partSigma(p, dancoff[i]));

  // Flux in each part for a neutron started in each, group by group. Scattering
  // that stays in its group is solved outright.
  const P = new Float64Array(n * n), sigma = new Float64Array(n);
  const response: Float64Array[] = [];
  for (let g = 0; g < G; g++) {
    for (let i = 0; i < n; i++) sigma[i] = xs[i].transport[g];
    for (let i = 0; i < n; i++) if (!(sigma[i] > 0)) {
      throw new Error(`[Lattice] part ${i + 1} of the cell has a transport cross section of ${sigma[i]} /cm in group ${g + 1}`);
    }
    partProbabilities(cell, geo, lines, sigma, P);
    // V_j sigma_j flux_j = sum_i P(i to j) (q_i + V_i scatter_gg,i flux_i)
    const A = new Float64Array(n * n), B = new Float64Array(n * n);
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      A[j * n + i] = (i === j ? parts[j].volume * sigma[j] : 0) - P[i * n + j] * parts[i].volume * xs[i].scatter[g * G + g];
      B[j * n + i] = P[i * n + j];
    }
    solve(A, B, n, n);
    response.push(B);
  }

  const flux = new Float64Array(G * n), q = new Float64Array(n);
  // Fission neutrons: how many start in each part with each energy, one in all
  const born = new Float64Array(G * n);
  const setBorn = () => {
    born.fill(0);
    let total = 0;
    for (let i = 0; i < n; i++) for (const { of, production } of xs[i].makers) {
      let made = 0;
      for (let g = 0; g < G; g++) made += flux[g * n + i] * parts[i].volume * production[g];
      total += made;
      for (let g = 0; g < G; g++) born[g * n + i] += made * of.chi[g];
    }
    if (total > 0) for (let i = 0; i < born.length; i++) born[i] /= total;
    return total;
  };
  flux.fill(1);
  if (!(setBorn() > 0)) throw new Error('[Lattice] nothing in this cell can fission');

  let k = 0;
  for (let outer = 0, done = false; !done; outer++) {
    if (outer > 200) throw new Error(`[Lattice] the flux in a cell has not settled after ${outer} rounds (k ${k})`);
    // Down the energies, and round again for those that gain energy from warm atoms
    for (let round = 0; ; round++) {
      let worst = 0;
      for (let g = 0; g < G; g++) {
        for (let i = 0; i < n; i++) {
          let s = born[g * n + i];
          const scatter = xs[i].scatter, v = parts[i].volume;
          for (let h = 0; h < G; h++) {
            if (h !== g) s += v * scatter[h * G + g] * flux[h * n + i];
          }
          q[i] = s;
        }
        const R = response[g];
        for (let j = 0; j < n; j++) {
          let f = 0;
          for (let i = 0; i < n; i++) f += R[j * n + i] * q[i];
          // in neutrons, out of the one that started: what is too few to matter need not settle
          worst += Math.abs(f - flux[g * n + j]) * parts[j].volume * xs[j].transport[g];
          flux[g * n + j] = f;
        }
      }
      // All that are absorbed were born: scale the warm groups to it, which is
      // what the rounds are slowest to find
      rebalance(xs, parts, flux, born, n);
      if (worst < 1e-7) break;
      if (round > 2000) throw new Error(`[Lattice] slow neutrons in a cell have not settled (${worst})`);
    }
    const made = setBorn();
    done = Math.abs(made - k) < 1e-7;
    k = made;
  }

  const smeared = smear(xs, parts, flux, n, born);
  const absorbed: Record<string, number> = {};
  for (let i = 0; i < n; i++) for (const [name, a] of xs[i].absorbedBy) {
    let s = 0;
    for (let g = 0; g < G; g++) s += a[g] * flux[g * n + i] * parts[i].volume;
    absorbed[name] = (absorbed[name] ?? 0) + s;
  }
  return { kInf: k, smeared, dancoff, absorbed };
}

/** First group that scattering can lift a neutron out of. */
const WARM = GROUP_ENERGY.findIndex(e => e <= 4.0);

/** Scale the flux below 4 eV so that what goes in there is what is absorbed there. */
function rebalance(xs: PartSigma[], parts: Part[], flux: Float64Array, born: Float64Array, n: number): void {
  let into = 0, lost = 0;
  for (let i = 0; i < n; i++) {
    const { scatter, absorption } = xs[i], v = parts[i].volume;
    for (let g = 0; g < GROUPS; g++) {
      const f = flux[g * n + i] * v;
      if (g < WARM) for (let h = WARM; h < GROUPS; h++) into += f * scatter[g * GROUPS + h];
      else {
        lost += f * absorption[g];
        for (let h = 0; h < WARM; h++) lost += f * scatter[g * GROUPS + h];
      }
    }
  }
  for (let g = WARM; g < GROUPS; g++) for (let i = 0; i < n; i++) into += born[g * n + i];
  if (!(into > 0 && lost > 0)) return;
  const scale = into / lost;
  for (let g = WARM; g < GROUPS; g++) for (let i = 0; i < n; i++) flux[g * n + i] *= scale;
}

function smear(xs: PartSigma[], parts: Part[], flux: Float64Array, n: number, born: Float64Array): Smeared {
  const G = GROUPS, V = parts.reduce((s, p) => s + p.volume, 0);
  const out: Smeared = {
    flux: new Float64Array(G), transport: new Float64Array(G), absorption: new Float64Array(G), production: new Float64Array(G),
    fission: new Float64Array(G), scatter: new Float64Array(G * G), chi: new Float64Array(G), beta: 0, lambda: 0,
  };
  for (let g = 0; g < G; g++) {
    for (let i = 0; i < n; i++) {
      const f = flux[g * n + i] * parts[i].volume, x = xs[i];
      out.flux[g] += f / V;
      out.transport[g] += f * x.transport[g]; out.absorption[g] += f * x.absorption[g];
      out.production[g] += f * x.production[g]; out.fission[g] += f * x.fission[g];
      for (let h = 0; h < G; h++) out.scatter[g * G + h] += f * x.scatter[g * G + h];
      out.chi[g] += born[g * n + i];
    }
    const f = out.flux[g] * V;
    out.transport[g] /= f; out.absorption[g] /= f; out.production[g] /= f; out.fission[g] /= f;
    for (let h = 0; h < G; h++) out.scatter[g * G + h] /= f;
  }
  let made = 0, late = 0, slow = 0;
  for (let i = 0; i < n; i++) for (const { of, production } of xs[i].makers) {
    let m = 0;
    for (let g = 0; g < G; g++) m += flux[g * n + i] * parts[i].volume * production[g];
    made += m; late += m * of.beta; slow += m * of.beta / of.lambda;
  }
  out.beta = late / made; out.lambda = late / slow;
  return out;
}

/** Seconds per cm of travel, by group: 1/v at the middle of the group, by lethargy. */
const SLOWNESS = Array.from({ length: GROUPS }, (_, g) =>
  1 / (1.383e6 * Math.sqrt(Math.sqrt(GROUP_ENERGY[g] * Math.max(GROUP_ENERGY[g + 1], GROUP_ENERGY[g] / 20)))));

/**
 * A lump of stirred-up material leaking at B2: in each group the neutrons that
 * drift out are D B2 of the flux, with D = 1/(3 sigma_transport). Its k, and the
 * time from one fission's neutrons to the next's, s, when something that does not
 * care about their energy holds it at k = 1.
 */
export function smearedCore(s: Smeared, B2: number): { k: number; generationTime: number } {
  const G = GROUPS, A = new Float64Array(G * G), b = new Float64Array(G);
  for (let g = 0; g < G; g++) {
    for (let h = 0; h < G; h++) if (h !== g) A[g * G + h] = -s.scatter[h * G + g];
    // removal: transport less what stays, both with the same correction in them
    A[g * G + g] = s.transport[g] - s.scatter[g * G + g] + B2 / (3 * s.transport[g]);
    b[g] = s.chi[g];
  }
  solve(A, b, G, 1);
  let k = 0, inFlight = 0;
  for (let g = 0; g < G; g++) { k += b[g] * s.production[g]; inFlight += b[g] * SLOWNESS[g]; }
  return { k, generationTime: inFlight / k };
}
