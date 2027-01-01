/**
 * Radioactive decay and ingrowth, solved exactly (Bateman) for the nuclides in
 * nuclide-data.json (ICRP-107; see scripts/build-nuclide-data.py).
 *
 * Everything is in ACTIVITY (Bq). Activities are held in the order of NUCLIDES,
 * parents before daughters, so the decay matrix is triangular.
 */
import data from './nuclide-data.json';

export type NuclideGroup = 'noble' | 'iodine' | 'cesium' | 'tellurium' | 'strontium' | 'barium' |
  'ruthenium' | 'lanthanum' | 'cerium' | 'silver';

export interface Nuclide {
  name: string;
  group: NuclideGroup;
  halfLife: number;                    // s
  lambda: number;                      // 1/s
  daughters: Record<string, number>;   // branching fraction to each
}

export const NUCLIDES: readonly Nuclide[] = Object.entries(
  data as unknown as Record<string, Omit<Nuclide, 'name' | 'lambda'>>,
).map(([name, d]) => ({ name, ...d, lambda: Math.LN2 / d.halfLife }));

const INDEX = new Map(NUCLIDES.map((n, i) => [n.name, i]));

export function nuclideIndex(name: string): number {
  const i = INDEX.get(name);
  if (i === undefined) throw new Error(`[Consequences] '${name}' is not in the nuclide list`);
  return i;
}

/** Activities by nuclide, Bq, in the order of NUCLIDES. */
export type Activities = Float64Array;
export const noActivity = (): Activities => new Float64Array(NUCLIDES.length);

/**
 * Atoms decay as N(t) = C exp(-lambda t) C^-1 N(0). Both C and its inverse are
 * sparse (a nuclide only sees its own ancestors), so each is kept as rows of
 * [column, value].
 */
const { C, INV } = (() => {
  const n = NUCLIDES.length;
  const c = Array.from({ length: n }, () => new Float64Array(n));
  const inv = Array.from({ length: n }, () => new Float64Array(n));
  // feed[i] = [parent, atoms of i made per atom of the parent decaying]
  const feed: Array<Array<[number, number]>> = NUCLIDES.map(() => []);
  NUCLIDES.forEach((p, k) => {
    for (const [d, b] of Object.entries(p.daughters)) {
      const i = nuclideIndex(d);
      if (i <= k) throw new Error(`[Consequences] nuclide-data.json lists ${d} before its parent ${p.name}`);
      feed[i].push([k, b]);
    }
  });
  for (let j = 0; j < n; j++) {
    c[j][j] = 1;
    for (let i = j + 1; i < n; i++) {
      let made = 0;
      for (const [k, b] of feed[i]) made += b * NUCLIDES[k].lambda * c[k][j];
      if (made === 0) continue;
      const gap = NUCLIDES[i].lambda - NUCLIDES[j].lambda;
      if (gap === 0) throw new Error(`[Consequences] ${NUCLIDES[i].name} and ${NUCLIDES[j].name} decay equally fast`);
      c[i][j] = made / gap;
    }
  }
  for (let j = 0; j < n; j++) {
    inv[j][j] = 1;
    for (let i = j + 1; i < n; i++) {
      let s = 0;
      for (let k = j; k < i; k++) s -= c[i][k] * inv[k][j];
      inv[i][j] = s;
    }
  }
  const rows = (m: Float64Array[]) => m.map(r => [...r].flatMap((v, j): Array<[number, number]> => v ? [[j, v]] : []));
  return { C: rows(c), INV: rows(inv) };
})();

/** `time` seconds on, with nothing added. `mean` gives the average over them. */
function evolve(a: Activities, time: number, mean: boolean): Activities {
  if (!(time >= 0)) throw new Error(`[Consequences] cannot decay over ${time} s`);
  const n = a.length;
  const modes = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (const [k, v] of INV[i]) s += v * a[k] / NUCLIDES[k].lambda;
    const z = NUCLIDES[i].lambda * time;
    modes[i] = s * (mean ? (z === 0 ? 1 : -Math.expm1(-z) / z) : Math.exp(-z));
  }
  const out = noActivity();
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (const [k, v] of C[i]) s += v * modes[k];
    out[i] = s * NUCLIDES[i].lambda;
  }
  return out;
}
export const decay = (a: Activities, time: number): Activities => evolve(a, time, false);
export const meanWhileDecaying = (a: Activities, time: number): Activities => evolve(a, time, true);

/**
 * What a core holds after `time` seconds at `power` (as a share of the power
 * `equilibrium` was worked out at), having held `a` before. Fission makes each
 * nuclide at the rate that would hold `equilibrium` steady at full power, so a
 * core that stays there stays put, and one that trips decays from there.
 */
export function irradiate(a: Activities, equilibrium: Activities, power: number, time: number): Activities {
  // Linear: the part that is steady at this power stays, the rest decays away
  const off = a.map((x, i) => x - power * equilibrium[i]);
  return decay(off, time).map((x, i) => x + power * equilibrium[i]);
}
