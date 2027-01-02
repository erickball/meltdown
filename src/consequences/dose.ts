/**
 * Dose to someone standing in one place for a while: from the cloud, from the
 * ground, from breathing the plume, and from breathing what the wind lifts back
 * off the ground (the pathways of MACCS's EARLY module, Theory Manual ch. 3).
 *
 * Coefficients are FGR 12's (outside) and FGR 13's (breathed in): adults, 1 um
 * particles, dissolving in the lung at the rate the element is taken to -
 * fast for the halogens and alkali metals, ICRP's default for the rest. See
 * scripts/build-dose-data.py.
 *
 * dose-data.json also carries fatalPerBq, FGR 13's own lifetime cancer risk
 * per becquerel inhaled, averaged over everyone who breathes a plume. Nothing
 * here uses it: it is the independent check on the adult-dose-times-risk-
 * per-sievert road this model and MACCS take, and what it says is that the two
 * agree to better than 1.4 either way outside the actinides and the
 * short-lived iodines (scripts/test-consequences.ts has the numbers).
 */
import data from './dose-data.json';
import { meanWhileDecaying, nuclideIndex, NUCLIDES, type Activities } from './decay';
import { sectorShares, type Plume, type RingPassage, type Site } from './plume';

export const ORGANS = ['effective', 'marrow', 'bone', 'breast', 'lung', 'thyroid', 'liver', 'colon', 'stomach', 'pancreas'] as const;
export type Organ = typeof ORGANS[number];
export const ACUTE_ORGANS = ['marrow', 'lung', 'stomach'] as const;
export type AcuteOrgan = typeof ACUTE_ORGANS[number];
export const PATHWAYS = ['cloud', 'ground', 'inhaled', 'resuspended'] as const;
export type Pathway = typeof PATHWAYS[number];

/**
 * A dose is a row of numbers: lifetime dose to each of ORGANS (Sv), then what
 * each of ACUTE_ORGANS takes soon enough to do early harm (Gy), then the
 * effective dose by each of PATHWAYS.
 */
export const COLUMNS = ORGANS.length + ACUTE_ORGANS.length + PATHWAYS.length;
export const column = (o: Organ): number => ORGANS.indexOf(o);
export const acuteColumn = (o: AcuteOrgan): number => ORGANS.length + ACUTE_ORGANS.indexOf(o);
export const pathwayColumn = (p: Pathway): number => ORGANS.length + ACUTE_ORGANS.length + PATHWAYS.indexOf(p);

/** How much of the outdoor dose gets to someone. */
export interface Shielding { cloud: number; ground: number; inhaled: number }

/** NUREG/CR-7009 Table 4-14, SOARCA Surry. `normal` is a week's mix of indoors
 *  and out; `outside` is no protection at all. */
export const SHIELDING = {
  outside: { cloud: 1, ground: 1, inhaled: 1 },
  normal: { cloud: 0.68, ground: 0.26, inhaled: 0.46 },
  sheltering: { cloud: 0.6, ground: 0.2, inhaled: 0.33 },
  driving: { cloud: 1, ground: 0.5, inhaled: 0.98 },
} as const satisfies Record<string, Shielding>;

const BREATHING = 2.66e-4;                 // m3/s (NUREG/CR-7009, BRRATE)
const RESUSPENSION = 1e-4;                 // 1/m, air over ground (RESCON)
const RESUSPENSION_HALF_LIFE = 182000;     // s (RESHAF)

/** Coefficients as rows of [nuclide, COLUMNS numbers]. */
type Table = ReadonlyArray<readonly [number, Float64Array]>;
const { CLOUD, GROUND, BREATHED } = (() => {
  if (data.columns.join() !== ORGANS.join()) throw new Error('[Consequences] dose-data.json has other organs than dose.ts');
  type Row = { cloud: number[]; ground: number[]; inhaled?: number[]; acute?: Record<AcuteOrgan, number> };
  const rows = Object.entries(data.dose as unknown as Record<string, Row>);
  const outside = (kind: 'cloud' | 'ground'): Table => rows.map(([name, d]) => {
    const c = new Float64Array(COLUMNS);
    c.set(d[kind]);
    for (const o of ACUTE_ORGANS) c[acuteColumn(o)] = d[kind][column(o)];
    c[pathwayColumn(kind)] = d[kind][0];
    return [nuclideIndex(name), c] as const;
  });
  return {
    CLOUD: outside('cloud'), GROUND: outside('ground'),
    BREATHED: rows.flatMap(([name, d]) => {
      if (!d.inhaled || !d.acute) return [];
      const c = new Float64Array(COLUMNS);
      c.set(d.inhaled);
      for (const o of ACUTE_ORGANS) c[acuteColumn(o)] = d.acute[o];
      return [[nuclideIndex(name), c] as const];
    }) as Table,
  };
})();
const HAS_DOSE = new Set(GROUND.map(([i]) => i));

function weigh(table: Table, activity: Activities, times = 1): Float64Array {
  const out = new Float64Array(COLUMNS);
  for (const [i, c] of table) {
    const a = activity[i] * times;
    if (a !== 0) for (let k = 0; k < COLUMNS; k++) out[k] += a * c[k];
  }
  return out;
}

/**
 * How much of the dose of an endless cloud a finite one gives, by its size
 * sqrt(sy sz) and by the distance to its axis in those sizes: MACCS Theory
 * Manual Table 3-1, for 0.7 MeV gammas. Beyond five sizes it is taken as
 * nothing, and below 3 m the first row shrinks with the size.
 */
const CLOUD_SIZES = [0, 3, 10, 20, 30, 50, 100, 200, 400, 1000];
const CLOUD_FACTORS = [
  [0, 0, 0, 0, 0, 0],
  [0.020, 0.018, 0.011, 0.007, 0.005, 0.004],
  [0.074, 0.060, 0.036, 0.020, 0.015, 0.011],
  [0.150, 0.120, 0.065, 0.035, 0.024, 0.016],
  [0.220, 0.170, 0.088, 0.046, 0.029, 0.017],
  [0.350, 0.250, 0.130, 0.054, 0.028, 0.013],
  [0.560, 0.380, 0.150, 0.045, 0.016, 0.004],
  [0.760, 0.511, 0.150, 0.024, 0.004, 0.001],
  [0.899, 0.600, 0.140, 0.014, 0.001, 0.001],
  [0.951, 0.600, 0.130, 0.011, 0.001, 0.001],
];
export function finiteCloud(size: number, distance: number): number {
  const far = distance / size;
  if (!(far < 5)) return 0;
  const s = Math.min(size, 1000);
  let row = 1;
  while (CLOUD_SIZES[row] < s) row++;
  const along = (r: number[]) => { const i = Math.floor(far); return r[i] + (far - i) * (r[i + 1] - r[i]); };
  const t = (s - CLOUD_SIZES[row - 1]) / (CLOUD_SIZES[row] - CLOUD_SIZES[row - 1]);
  return (1 - t) * along(CLOUD_FACTORS[row - 1]) + t * along(CLOUD_FACTORS[row]);
}

/** One puff over one ring, worked down to dose per unit of exposure. */
interface Passage {
  at: RingPassage;
  /** By direction, as `Field.directions`. */
  cloud: Float64Array;       // what the cloud term is multiplied by
  shareOfPlume: Float64Array;
  cloudDose: Float64Array;   // full passage, outdoors
  breathedDose: Float64Array;
  /** Doses from the ground over [0, t] after the plume has gone, by t. */
  after: Map<number, { ground: Float64Array; resuspended: Float64Array }>;
}

/** Every plume over the grid, ready to be asked what anyone gets. */
export class Field {
  /** Directions doses are worked out in: finer than the sectors, because early
   *  harm goes as a high power of dose and an average would hide the middle. */
  readonly directions: number;
  private readonly passages: Passage[][];   // [ring][puff]
  private readonly width: number[];         // m, one direction's arc at each ring
  private readonly area: number[];          // m2

  constructor(plumes: readonly Plume[], site: Site, fine = 3) {
    const n = this.directions = site.sectors * fine;
    const edges = [site.inner, ...site.rings];
    this.width = site.rings.map((to, r) => Math.PI * (edges[r] + to) / n);
    this.area = site.rings.map((to, r) => Math.PI * (to ** 2 - edges[r] ** 2) / n);
    this.passages = site.rings.map((to, r) => plumes.map(plume => {
      const at = plume.rings[r], radius = (edges[r] + to) / 2;
      for (const a of [at.air, at.ground]) a.forEach((x, i) => {
        // A noble gas's solid daughters are on the list, and so is barium-137m
        if (x !== 0 && !HAS_DOSE.has(i)) throw new Error(`[Consequences] no dose coefficients for ${NUCLIDES[i].name}`);
      });
      const shareOfPlume = sectorShares(plume, at.sigmaY, radius, n);
      const mean = shareOfPlume.map(s => s / this.width[r]);
      let cloud = mean, cloudDose = weigh(CLOUD, at.air);
      if (!at.mixed) {
        // Gammas come from the whole cloud, overhead too: from the air on the
        // plume's axis, times how much of the sky it fills
        const size = Math.sqrt(at.sigmaY * at.sigmaZ), peak = 1 / (Math.sqrt(2 * Math.PI) * at.sigmaY);
        cloudDose = weigh(CLOUD, at.axis);
        cloud = shareOfPlume.map((_, k) => {
          let off = Math.abs(k * 360 / n - plume.toward) % 360;
          if (off > 180) off = 360 - off;
          return peak * finiteCloud(size, Math.hypot(off * Math.PI / 180 * radius, plume.height));
        });
      }
      const breathedDose = weigh(BREATHED, at.air, BREATHING);
      breathedDose[pathwayColumn('inhaled')] = breathedDose[0];
      return { at, cloud, shareOfPlume, cloudDose, breathedDose, after: new Map() };
    }));
  }

  /** When the first plume gets to a ring. */
  firstArrival(ring: number): number {
    return Math.min(...this.passages[ring].map(p => p.at.arrive));
  }

  /**
   * Adds to `into` (directions x COLUMNS) the dose from being in `ring` from
   * `from` to `to`. A plume is taken to be over the whole ring from when it
   * reaches the middle until its tail does.
   */
  addDose(into: Float64Array, ring: number, from: number, to: number, shield: Shielding): void {
    for (const p of this.passages[ring]) this.addPassage(into, p, ring, from, to, shield);
  }

  /** The same from one plume alone, `puff` being its place in the list. */
  addDoseOf(puff: number, into: Float64Array, ring: number, from: number, to: number, shield: Shielding): void {
    this.addPassage(into, this.passages[ring][puff], ring, from, to, shield);
  }

  private addPassage(into: Float64Array, p: Passage, ring: number, from: number, to: number, shield: Shielding): void {
    if (!(to > p.at.arrive) || !(to > from)) return;
    const { arrive, depart } = p.at, length = depart - arrive;
    const share = Math.max(0, Math.min(to, depart) - Math.max(from, arrive)) / length;
    // What lies on the ground builds up steadily as the plume goes over...
    const a = Math.min(Math.max(from - arrive, 0), length), b = Math.min(to - arrive, length);
    const during = (b * b - a * a) / (2 * length);
    const laid = this.groundRate(p);
    // ...then decays, and settles in too firmly to be lifted
    const t1 = Math.max(from - depart, 0), t2 = Math.max(to - depart, 0);
    const early = this.after(p, t1), late = this.after(p, t2);

    const perCloud = new Float64Array(COLUMNS), perMetre = new Float64Array(COLUMNS), perArea = new Float64Array(COLUMNS);
    for (let k = 0; k < COLUMNS; k++) {
      perCloud[k] = share * shield.cloud * p.cloudDose[k];
      perMetre[k] = share * shield.inhaled * p.breathedDose[k];
      perArea[k] = shield.ground * (during * laid[k] + late.ground[k] - early.ground[k])
        + shield.inhaled * (late.resuspended[k] - early.resuspended[k]);
    }
    const width = this.width[ring], area = this.area[ring];
    for (let d = 0, o = 0; d < this.directions; d++, o += COLUMNS) {
      const c = p.cloud[d], s = p.shareOfPlume[d];
      if (c === 0 && s === 0) continue;
      for (let k = 0; k < COLUMNS; k++) into[o + k] += c * perCloud[k] + s * (perMetre[k] / width + perArea[k] / area);
    }
  }

  private groundRate(p: Passage): Float64Array {
    return weigh(GROUND, p.at.ground);
  }

  private after(p: Passage, time: number): { ground: Float64Array; resuspended: Float64Array } {
    const known = p.after.get(time);
    if (known) return known;
    const resuspended = new Float64Array(COLUMNS);
    // The air above the ground thins as it weathers: summed over steps that
    // weathering alone sets, decay being exact within each
    const steps = Math.ceil(time / (RESUSPENSION_HALF_LIFE / 4));
    let ground = this.groundRate(p).fill(0);
    let before = p.at.ground.map(() => 0);
    for (let s = 1; s <= steps; s++) {
      const t = time * s / steps, mid = time * (s - 0.5) / steps;
      const soFar = meanWhileDecaying(p.at.ground, t).map(x => x * t);
      const inStep = soFar.map((x, i) => x - before[i]);
      const lifted = weigh(BREATHED, inStep, BREATHING * RESUSPENSION * 2 ** (-mid / RESUSPENSION_HALF_LIFE));
      for (let k = 0; k < COLUMNS; k++) resuspended[k] += lifted[k];
      before = soFar;
      if (s === steps) ground = weigh(GROUND, soFar);
    }
    resuspended[pathwayColumn('resuspended')] = resuspended[0];
    const made = { ground, resuspended };
    p.after.set(time, made);
    return made;
  }
}
