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
 * cross section of about 1/(mean chord), less the part of the surface that looks
 * at other lumps (the Dancoff factor), which is found by making the lumps black
 * and asking how many neutrons leaving one end in another. Where the pins' places
 * are given, that is asked of the pins where they stand, not of pins at random: in
 * a bundle the outer ones have half their surface to themselves.
 *
 * LEFT OUT: how one nuclide's resonances shade another's; scattering with a
 * preferred direction, but for the transport correction; the corners of a square
 * cell.
 */

import { nuclide, GROUPS, GROUP_ENERGY, type Nuclide, type Microscopic } from './neutron-data';

export interface CellMaterial {
  /** K */
  temperature: number;
  /** atoms/(barn cm), by the names in neutron-data.json */
  nuclides: Record<string, number>;
}

/** Things standing in a zone: pins (cylinders as long as the cell) or grains (spheres). */
export interface CellLumps {
  shape: 'pin' | 'grain';
  /** How many in this zone: pins of a cylindrical cell, or grains of a spherical one. Of rods through a
   *  bed of balls, which are longer than any cell: cm of them to a cell. */
  count: number;
  /** Where pins stand, if it is known: evenly round a circle of this radius (cm), the first at this angle. */
  ring?: { radius: number; phase: number };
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
  /** Dancoff factor of each self-shading lump or zone, in the order they were given, by group. */
  dancoff: Float64Array[];
  /** Neutrons each nuclide absorbed, by group, per neutron born. */
  absorbed: Record<string, Float64Array>;
  /** Flux in each part (as the zones and lumps were given, lumps first), by [group * parts + part], per neutron born. */
  flux: Float64Array;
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
  const c = 2 * x, [s, p] = ESCAPE.pin;
  return (c + p) / (c * c + s * c + p);
}

/**
 * The same chance as a fraction of polynomials, (x + p)/(x^2 + s x + p) with x
 * the cross section times the mean chord, which is the form that says how a lump
 * shades its resonances. Pins: Carlvik's, good to 1%. Grains: a fit to the exact
 * answer above, good to 4%.
 */
const ESCAPE = { pin: [5, 6], grain: [4.8, 5.7] } as const;

/**
 * A lump among others, a share `dancoff` of its surface facing them, is then as
 * two backgrounds at once: this share of it, with this many times 1/(mean chord).
 * (Stamm'ler and Abbate, from Carlvik's fraction.)
 */
function surfaces(shape: 'pin' | 'grain', dancoff: number): Array<{ share: number; times: number }> {
  const [s, p] = ESCAPE[shape], b = s - dancoff * (s - p), c = p * (1 - dancoff);
  const root = Math.sqrt(b * b - 4 * c), low = 2 * c / (b + root), high = (b + root) / 2;
  if (!(high > low)) throw new Error(`[Lattice] a lump cannot have ${dancoff} of its surface facing others`);
  const share = (high - (1 - dancoff)) / (high - low);
  return [{ share, times: low }, { share: 1 - share, times: high }];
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
  /** Where its lumps stand, and their outside radius. */
  places?: { at: Array<[number, number]>; outer: number };
  chord: number;
  shades: boolean;
  /** For a coat of a lump, which part its middle is. */
  coats?: number;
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
      const first = parts.length;
      lumps.radii.forEach((layer, i) => {
        const from = i ? lumps.radii[i - 1].outer : 0;
        const v = lumps.count * (each(layer.outer) - each(from));
        taken += v;
        parts.push({
          zone: z, volume: v, material: layer.material, nuclides: resolve(layer.material),
          ...(i === 0 ? { lump: { shape: lumps.shape, radius: layer.outer } } : {}),
          ...(i === 0 && lumps.ring ? { places: places(lumps, inner, zone.outer, z) } : {}),
          // 4 V over the outside surface: what crosses a coat inward meets its far side
          chord: (lumps.shape === 'pin' ? 2 : 4 / 3) * (layer.outer - from * (from / layer.outer) ** (lumps.shape === 'pin' ? 1 : 2)),
          shades: shading(layer.material), ...(i ? { coats: first } : {}),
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

function places(lumps: CellLumps, inner: number, outer: number, zone: number): Part['places'] {
  const { radius, phase } = lumps.ring!, size = lumps.radii[lumps.radii.length - 1].outer;
  if (lumps.shape !== 'pin' || !Number.isInteger(lumps.count)) throw new Error('[Lattice] only whole pins can stand in a ring');
  if (radius < inner || radius > outer) throw new Error(`[Lattice] a ring of pins at ${radius} cm is outside its zone ${zone + 1}, ${inner} to ${outer} cm`);
  const at = Array.from({ length: lumps.count }, (_, i): [number, number] => {
    const a = phase + 2 * Math.PI * i / lumps.count;
    return [radius * Math.cos(a), radius * Math.sin(a)];
  });
  return { at, outer: size };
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
  /** Scattering by each nuclide, 1/cm, before the group's own shape is allowed for. */
  scatterers: Array<{ of: Nuclide; density: number; x: Microscopic }>;
  /** Neutrons made by each thing that fissions, 1/cm. */
  makers: Array<{ of: Nuclide; production: Float64Array }>;
}

/** What gets a neutron clear of a resonance in this group, 1/cm: for the background. */
const clearsOf = (p: Part, g: number) => p.nuclides.reduce((s, x) => s + x.density * x.of.clears[g], 0);

/**
 * How much of its surface each self-shading part has facing others like it: one
 * less the black-lump limit of the chance of leaving it and not ending in another.
 * By group [part][g], since what lies between them stops more in some than in others.
 */
function dancoffFactors(cell: Cell, geo: ReturnType<typeof partsOf>, lines: Lines): Float64Array[] {
  const out = geo.parts.map(() => new Float64Array(GROUPS)), done = new Map<string, number[]>();
  for (let g = 0; g < GROUPS; g++) {
    const same = geo.parts.map(p => clearsOf(p, g)).join();
    let d = done.get(same);
    if (!d) done.set(same, d = dancoffFactorsIn(g, cell, geo, lines));
    d.forEach((x, i) => { out[i][g] = x; });
  }
  return out;
}

function dancoffFactorsIn(g: number, cell: Cell, geo: ReturnType<typeof partsOf>, lines: Lines): number[] {
  const { parts } = geo, n = parts.length, sigma = new Float64Array(n), P = new Float64Array(n * n);
  const fuel = parts.map(p => p.nuclides.some(x => x.of.fissionable));
  const standing = cell.shape === 'cylinder' && parts.some((p, i) => fuel[i] && p.places)
    && parts.every((p, i) => !fuel[i] || p.places || !p.lump) ? standingPins(g, cell, geo, fuel) : undefined;
  const of = (i: number): number => {
    const p = parts[i];
    if (p.coats !== undefined) return of(p.coats);      // it faces what its middle does
    if (standing && fuel[i] && p.places) return standing[i];
    const like = parts.map((q, j) => q.material === p.material || (fuel[i] && fuel[j]));
    parts.forEach((q, j) => { sigma[j] = like[j] ? 1e4 / q.chord : clearsOf(q, g); });
    partProbabilities(cell, geo, lines, sigma, P);
    let leaves = 0;
    for (let j = 0; j < n; j++) if (!like[j]) leaves += P[i * n + j];
    return 1 - leaves * sigma[i] * p.chord;
  };
  return parts.map((p, i) => p.shades ? of(i) : 0);
}

/**
 * The same for fuel pins that have places, by following lines from the surface of
 * one pin in each ring to whatever fuel they meet. Those that reach the cell's
 * edge come back in at random, as often as it takes.
 */
function standingPins(g: number, cell: Cell, geo: ReturnType<typeof partsOf>, fuel: boolean[]): number[] {
  const { parts, radii } = geo, R = radii[radii.length - 1];
  const base = cell.zones.map(() => 0);
  const pins: Array<{ x: number; y: number; black: number; layers: Array<{ outer: number; sigma: number }> }> = [];
  // What each zone is made of between its standing pins; those without places are stirred in
  const room = geo.zoneVolume.slice();
  let index = 0;
  cell.zones.forEach((zone, z) => {
    for (const lumps of zone.lumps ?? []) {
      const own = parts.slice(index, index + lumps.radii.length), at = own[0].places?.at;
      if (at) {
        const size = lumps.radii[lumps.radii.length - 1].outer;
        room[z] -= at.length * Math.PI * size * size;
        const layers = own.map((p, i) => ({ outer: lumps.radii[i].outer, sigma: clearsOf(p, g) }));
        for (const [x, y] of at) pins.push({ x, y, black: fuel[index] ? lumps.radii[0].outer : 0, layers });
      } else for (const p of own) base[z] += p.volume * clearsOf(p, g);
      index += lumps.radii.length;
    }
    base[z] = fuel[index] ? Infinity : (base[z] + parts[index].volume * clearsOf(parts[index], g)) / room[z];
    index++;
  });

  /** From a point along a direction: optical depth to the first fuel or the edge, and which. */
  const follow = (x: number, y: number, dx: number, dy: number, from?: number): { depth: number; fuel: boolean } => {
    const cut = (px: number, py: number, r: number): [number, number] => {
      const b = (x - px) * dx + (y - py) * dy, d = b * b - (x - px) ** 2 - (y - py) ** 2 + r * r;
      if (d <= 0) return [0, 0];
      const s = Math.sqrt(d);
      return [Math.max(0, -b - s), Math.max(0, -b + s)];
    };
    let end = cut(0, 0, R)[1], hit = false;
    pins.forEach((p, i) => {
      if (!p.black || i === from) return;
      const [a, b] = cut(p.x, p.y, p.black);
      if (b > a && a < end) { end = a; hit = true; }
    });
    radii.forEach((r, z) => {
      if (base[z] !== Infinity) return;
      const [a, b] = cut(0, 0, r), [c, d] = z ? cut(0, 0, radii[z - 1]) : [0, 0];
      const enter = d > c && c <= a ? d : a;       // already inside the hole of an annulus: on its far side
      if (b > enter && enter < end) { end = enter; hit = true; }
    });
    const within = ([a, b]: [number, number]) => Math.max(0, Math.min(b, end) - Math.min(a, end));
    // Zones, less the room their pins take up, whose own layers count instead
    let depth = 0, before = 0;
    const zoneAt = (r: number) => radii.findIndex(o => r <= o);
    radii.forEach((r, z) => {
      const len = within(cut(0, 0, r));
      if (base[z] !== Infinity) depth += (len - before) * base[z];
      before = len;
    });
    pins.forEach((p, i) => {
      let inner = 0;
      const own = base[zoneAt(Math.hypot(p.x, p.y))];
      p.layers.forEach((l, k) => {
        const len = within(cut(p.x, p.y, l.outer));
        if (!(i === from && k === 0)) depth += (len - inner) * (l.sigma - own);
        inner = len;
      });
    });
    return { depth, fuel: hit };
  };
  /** Shares of what leaves a surface point, evenly in all directions weighted by how squarely, that meet fuel or the edge. */
  const leave = (x: number, y: number, nx: number, ny: number, from?: number): [number, number] => {
    let meets = 0, edge = 0;
    const M = 16;
    for (let m = 0; m < M; m++) {
      const c = 2 * (m + 0.5) / M - 1, s = Math.sqrt(1 - c * c);    // evenly in the sine is evenly in flow
      const { depth, fuel: f } = follow(x, y, s * nx - c * ny, s * ny + c * nx, from);
      const gets = ki3(depth) / KI3[0] / M;
      if (f) meets += gets; else edge += gets;
    }
    return [meets, edge];
  };
  const around = (px: number, py: number, r: number, sign: number, from?: number): [number, number] => {
    const M = 20, out: [number, number] = [0, 0];
    for (let m = 0; m < M; m++) {
      const a = 2 * Math.PI * (m + 0.5) / M, nx = Math.cos(a), ny = Math.sin(a);
      const [f, e] = leave(px + r * nx, py + r * ny, sign * nx, sign * ny, from);
      out[0] += f / M; out[1] += e / M;
    }
    return out;
  };
  // From the edge inward a hair, so that the line starts inside
  const [back, across] = around(0, 0, R * (1 - 1e-9), -1);
  const out = parts.map(() => 0);
  let first = 0;
  parts.forEach((p, i) => {
    if (!p.places) return;
    if (fuel[i]) {
      const [x, y] = p.places.at[0], [meets, edge] = around(x, y, p.lump!.radius, 1, first);
      out[i] = meets + edge * back / (1 - across);
    }
    first += p.places.at.length;
  });
  return out;
}

/**
 * Cross sections of each nuclide of a part among the others. What the others
 * scatter depends in turn on their own shading, so go round until it holds still.
 */
function shaded(p: Part, dancoff: Float64Array): Array<{ of: Nuclide; density: number; x: Microscopic }> {
  const G = GROUPS, T = p.material.temperature;
  // [group][which of the two]
  const facing = Array.from(dancoff, d => p.shades ? surfaces(p.lump?.shape ?? 'pin', d).map(s => ({ share: s.share, sigma: s.times / p.chord })) : [{ share: 1, sigma: 0 }]);
  const look = (i: number, others: Float64Array): Microscopic => {
    const { of, density } = p.nuclides[i];
    const each = facing[0].map((_, k) => {
      const background = others.map((s, g) => (s + facing[g][k].sigma) / density), x = of.at(T, background);
      // The flux left in the group, in the same approximation the tables are made in
      return { x, flux: background.map((b, g) => facing[g][k].share * (b === Infinity ? 1 : b / (b + x.total[g]))) };
    });
    if (each.length === 1) return each[0].x;
    // (with no end to the fuel nothing is as the second, and nothing may be left to clear the first)
    const [a, b] = each, mix = (u: Float64Array, v: Float64Array) =>
      u.map((w, g) => b.flux[g] === 0 ? w : (w * a.flux[g] + v[g] * b.flux[g]) / (a.flux[g] + b.flux[g]));
    return {
      ...a.x, capture: mix(a.x.capture, b.x.capture), fission: mix(a.x.fission, b.x.fission),
      total: mix(a.x.total, b.x.total), shaded: mix(a.x.shaded, b.x.shaded),
    };
  };
  const shades = p.nuclides.map(n => n.of.sigma0.length > 1);
  const all = Float64Array.from({ length: G }, (_, g) => clearsOf(p, g));
  let xs = p.nuclides.map(({ of, density }, i) => look(i, all.map((s, g) => s - density * of.clears[g])));
  // Each one's total, less the scattering that leaves neutrons where they were
  const stops = (i: number, g: number) => p.nuclides[i].density * (xs[i].total[g] - p.nuclides[i].of.potential + p.nuclides[i].of.clears[g]);
  if (shades.some(Boolean)) for (let round = 0; round < 3; round++) {
    const total = new Float64Array(G);
    xs.forEach((_, i) => { for (let g = 0; g < G; g++) total[g] += stops(i, g); });
    xs = xs.map((x, i) => shades[i] ? look(i, total.map((t, g) => Math.max(0, t - stops(i, g)))) : x);
  }
  return p.nuclides.map((n, i) => ({ ...n, x: xs[i] }));
}

/**
 * Absorption thins the neutrons as they slow down across a group, so fewer are
 * near its bottom than the group's average, and elastic scattering into the next
 * group is from near the bottom. With x = absorption over slowing-down power
 * times the group's width, the flux goes as exp(-x u/U) down the group. A nuclide
 * that takes at most ln(1/alpha) of lethargy in a collision passes on only those
 * within that much of the bottom: heavy ones feel all of this, hydrogen little.
 * Inelastic scattering takes them from anywhere in the group, and feels none.
 * The flux is taken as even over the cell for this, which above 4 eV it nearly is.
 */
function thinAcrossGroups(xs: PartSigma[], parts: Part[]): void {
  const G = GROUPS;
  const middle = Array.from({ length: G }, (_, g) => -Math.log(GROUP_ENERGY[g] * GROUP_ENERGY[g + 1] || GROUP_ENERGY[g] ** 2 / Math.E) / 2);
  for (let g = 0; g < WARM; g++) {
    // Slowing-down power: what leaves, times how far down it goes
    let absorbed = 0, power = 0;
    parts.forEach((p, i) => {
      absorbed += p.volume * xs[i].absorption[g];
      for (let h = g + 1; h < G; h++) power += p.volume * xs[i].scatter[g * G + h] * (middle[h] - middle[g]);
    });
    const U = Math.log(GROUP_ENERGY[g] / GROUP_ENERGY[g + 1]), x = U * absorbed / (power + absorbed);
    if (!(x > 1e-6)) continue;
    const average = -Math.expm1(-x) / x, y = 1 - x / U;
    for (const part of xs) for (const { of, density, x: micro } of part.scatterers) {
      const alpha = ((of.awr - 1) / (of.awr + 1)) ** 2, D = Math.min(U, -Math.log(alpha));
      // exp(-d) - alpha: the share of collisions that lose at least d, times 1 - alpha
      const passed = -Math.expm1(-D) - alpha * D;
      const thinned = Math.exp(-x) * ((Math.abs(y) > 1e-9 ? -Math.expm1(-y * D) / y : D) - alpha * Math.expm1(x * D / U) * U / x);
      const lost = 1 - thinned / (passed * average);
      let leaves = 0;
      for (let h = g + 1; h < of.first[g] + of.length[g]; h++) leaves += micro.scatter[g * G + h];
      if (!(leaves > 0)) continue;
      const elastic = Math.min(1, micro.elastic[g] * passed / ((1 - alpha) * U) / leaves);
      for (let h = g + 1; h < of.first[g] + of.length[g]; h++) {
        const s = density * micro.scatter[g * G + h] * elastic * lost;
        part.scatter[g * G + h] -= s;
        part.scatter[g * G + g] += s;
      }
    }
  }
}

function partSigma(p: Part, dancoff: Float64Array): PartSigma {
  const G = GROUPS;
  const out: PartSigma = {
    transport: new Float64Array(G), total: new Float64Array(G), absorption: new Float64Array(G),
    fission: new Float64Array(G), production: new Float64Array(G), scatter: new Float64Array(G * G), absorbedBy: new Map(), scatterers: [], makers: [],
  };
  for (const { of, density, x } of shaded(p, dancoff)) {
    const absorbed = new Float64Array(G);
    for (let g = 0; g < G; g++) {
      const a = density * (x.capture[g] + x.fission[g] - of.multiplied[g]);
      absorbed[g] = a;
      out.absorption[g] += a;
      out.fission[g] += density * x.fission[g];
      out.production[g] += density * x.fission[g] * of.nu[g];
      let sum = -density * x.shaded[g];
      out.scatter[g * G + g] += sum;
      for (let h = of.first[g]; h < of.first[g] + of.length[g]; h++) {
        const s = density * x.scatter[g * G + h];
        sum += s;
        out.scatter[g * G + h] += s;
      }
      const forward = density * x.p1[g];
      out.scatter[g * G + g] -= forward;
      out.total[g] += a + sum;
      out.transport[g] += a + sum - forward;
    }
    out.scatterers.push({ of, density, x });
    out.absorbedBy.set(of.name, absorbed);
    if (of.fissionable) out.makers.push({ of, production: x.fission.map((f, g) => density * f * of.nu[g]) });
  }
  return out;
}

/** Mean free paths across a zone before it is cut in more than one: the flux is flat in each piece. */
const FLAT = 0.5;

/**
 * Cut thick zones into thinner ones. Neutrons slow down near where they are born:
 * in one wide zone of moderator they would all be spread over it at once.
 */
function split(cell: Cell): Cell {
  const zones: CellZone[] = [];
  cell.zones.forEach((zone, z) => {
    const inner = z ? cell.zones[z - 1].outer : 0;
    let sigma = 0;
    for (const [name, d] of Object.entries(zone.material.nuclides)) sigma += d * nuclide(name).potential;
    // (pins that have places stay together in theirs; rods without are shared out; a bed of grains is taken as one)
    const n = zone.lumps?.some(l => l.ring || l.shape === 'grain') ? 1 : Math.max(1, Math.ceil((zone.outer - inner) * sigma / FLAT));
    const power = cell.shape === 'cylinder' ? 2 : 3, edge = (i: number) => i === n ? zone.outer : inner + (zone.outer - inner) * i / n;
    for (let i = 1; i <= n; i++) {
      const share = (edge(i) ** power - edge(i - 1) ** power) / (zone.outer ** power - inner ** power);
      zones.push({ ...zone, outer: edge(i), lumps: zone.lumps?.map(l => n === 1 ? l : { ...l, count: l.count * share }) });
    }
  });
  return { ...cell, zones };
}

/** Everything about a cell that depends only on what it is made of, then k. */
export function solveCell(given: Cell): CellResult {
  const cell = split(given), geo = partsOf(cell), { parts } = geo, n = parts.length, G = GROUPS;
  const lines = drawLines(cell.shape, geo.radii);
  const dancoff = dancoffFactors(cell, geo, lines);
  const xs = parts.map((p, i) => partSigma(p, dancoff[i]));
  thinAcrossGroups(xs, parts);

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

  /** One pass down groups `from` to `to`; how many neutrons it moved. */
  const pass = (from: number, to: number): number => {
    let moved = 0;
    for (let g = from; g < to; g++) {
      for (let i = 0; i < n; i++) {
        let s = 0;
        const scatter = xs[i].scatter;
        // only warm atoms lift a neutron to a faster group, and only from below 4 eV
        for (let h = 0, last = g < WARM - 1 ? g : G; h < last; h++) if (h !== g) s += scatter[h * G + g] * flux[h * n + i];
        q[i] = born[g * n + i] + s * parts[i].volume;
      }
      const R = response[g];
      for (let j = 0; j < n; j++) {
        let f = 0;
        for (let i = 0; i < n; i++) f += R[j * n + i] * q[i];
        // in neutrons, out of the one that started: what is too few to matter need not settle
        moved += Math.abs(f - flux[g * n + j]) * parts[j].volume * xs[j].transport[g];
        flux[g * n + j] = f;
      }
    }
    return moved;
  };
  let k = 0, lastK = Infinity;
  for (let outer = 0, done = false; !done; outer++) {
    if (outer > 200) throw new Error(`[Lattice] the flux in a cell has not settled after ${outer} rounds (k ${k})`);
    // Down the energies once, then round again among those that gain energy from warm atoms
    let moved = pass(0, G);
    for (let round = 0; ; round++) {
      // All that are absorbed were born: scale the warm groups to it, which is
      // what the rounds are slowest to find
      rebalance(xs, parts, flux, born, n);
      // (no need for better than this round of births deserves)
      if (moved < 1e-7 || (round > 2 && moved < 1e-3 * Math.abs(k - lastK))) break;
      if (round > 2000) throw new Error(`[Lattice] slow neutrons in a cell have not settled (${moved})`);
      moved = pass(WARM - 1, G);
    }
    const made = setBorn();
    done = Math.abs(made - k) < 1e-7;
    lastK = k;
    k = made;
  }

  const smeared = smear(xs, parts, flux, n, born);
  const absorbed: Record<string, Float64Array> = {};
  for (let i = 0; i < n; i++) for (const [name, a] of xs[i].absorbedBy) {
    const sum = absorbed[name] ??= new Float64Array(G);
    for (let g = 0; g < G; g++) sum[g] += a[g] * flux[g * n + i] * parts[i].volume;
  }
  return { kInf: k, smeared, dancoff, absorbed, flux };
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

/** Cross sections of one material by itself, as of a reflector this thick (cm). */
export function plainMaterial(material: CellMaterial, thickness: number): Smeared {
  const geo = partsOf({ shape: 'sphere', zones: [{ outer: thickness, material }] });
  const part = { ...geo.parts[0], chord: 2 * thickness }, x = partSigma(part, new Float64Array(GROUPS));
  return {
    flux: new Float64Array(GROUPS).fill(1), transport: x.transport, absorption: x.absorption, production: x.production,
    fission: x.fission, scatter: x.scatter, chi: new Float64Array(GROUPS), beta: 0, lambda: 0,
  };
}
