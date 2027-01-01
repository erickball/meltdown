/**
 * k of every case in lattice-benchmarks/cases.json by src/simulation/lattice-cell.ts,
 * beside the Monte Carlo answers in references.json.
 *
 *   npx tsx scripts/check-lattice-cell.ts [words in the case name ...] [--detail]
 */
import * as fs from 'fs';
import { solveCell, type Cell, type CellResult, type CellMaterial, type CellZone } from '../src/simulation/lattice-cell';
import { GROUP_ENERGY } from '../src/simulation/neutron-data';

const here = new URL('./lattice-benchmarks/', import.meta.url);
const read = (f: string) => fs.existsSync(new URL(f, here)) ? JSON.parse(fs.readFileSync(new URL(f, here), 'utf8')) : {};
interface Case {
  name: string; materials: Record<string, CellMaterial>;
  cell?: {
    shape: 'square' | 'hex' | 'sphere'; pitch: number; zones: Array<{ outer: number | null; material: string }>;
    pins?: { layout: Array<{ n: number; r: number; phase: number }>; radii: Array<{ outer: number; material: string }> };
    grains?: { count: number; radii: Array<{ outer: number; material: string }> };
  };
}

/** The benchmark's cell as the model's: the same area in a circle, a ring of the cluster to a zone. */
export function toCell(c: Case): Cell {
  const { shape, pitch, zones, pins, grains } = c.cell!;
  const edge = shape === 'sphere' ? pitch : Math.sqrt(pitch * pitch * (shape === 'hex' ? Math.sqrt(3) / 2 : 1) / Math.PI);
  const mat = (m: string) => c.materials[m];
  const out: CellZone[] = zones.map(z => ({ outer: z.outer ?? edge, material: mat(z.material) }));
  const layers = (r: Array<{ outer: number; material: string }>) => r.map(l => ({ outer: l.outer, material: mat(l.material) }));
  if (grains) out[0].lumps = [{ shape: 'grain', count: grains.count, radii: layers(grains.radii) }];
  if (pins) {
    const rows = pins.layout;
    if (rows.length === 1 && rows[0].n === 1) return { shape: 'cylinder', zones: [...layers(pins.radii), ...out] };
    // Cut the cluster between its rings of pins, each pin having the same share
    const total = rows.reduce((s, r) => s + r.n, 0), R = out[0].outer;
    let n = 0;
    const rings = rows.map(r => {
      n += r.n;
      return { outer: R * Math.sqrt(n / total), material: out[0].material, lumps: [{ shape: 'pin' as const, count: r.n, ring: { radius: r.r, phase: r.phase }, radii: layers(pins.radii) }] };
    });
    return { shape: 'cylinder', zones: [...rings, ...out.slice(1)] };
  }
  return { shape: shape === 'sphere' ? 'sphere' : 'cylinder', zones: out };
}

/** Where the absorptions are: above 0.1 MeV, down to 4 eV, 1 to 4 eV, below; in 1e-5 of them all. */
function tally(name: string, r: CellResult): void {
  const band = (g: number) => [1e5, 4, 1, 0].findIndex(e => Math.sqrt(GROUP_ENERGY[g] * GROUP_ENERGY[g + 1]) >= e);
  const all = Object.values(r.absorbed).reduce((s, a) => s + a.reduce((x, y) => x + y, 0), 0);
  console.log(`  ${name}: Dancoff ${r.dancoff.map(x => x.toFixed(3)).join(' ')}, beta ${r.smeared.beta.toFixed(5)}; absorbed (model - reference)`);
  for (const [n, a] of Object.entries(r.absorbed)) {
    const bands = [0, 0, 0, 0], ref = refs[name]?.absorptionByEnergy[n];
    a.forEach((x, g) => { bands[band(g)] += x / all; });
    console.log('   ' + n.padEnd(11) + bands.map((b, i) => `${(1e5 * b).toFixed(0).padStart(7)} (${ref ? (1e5 * (b - ref[i])).toFixed(0) : '-'})`).join(' '));
  }
}

const words = process.argv.slice(2).filter(a => !a.startsWith('--')), detail = process.argv.includes('--detail');
const refs = read('references.json') as Record<string, { k: number; sigma: number; absorptionByEnergy: Record<string, number[]> }>;
const first = new Map<string, [number, number | undefined]>();
console.log('case'.padEnd(34) + '   model     ref   pcm   | change from the first of its kind: model, ref');
for (const c of read('cases.json') as Case[]) {
  if (!c.cell || (words.length && !words.some(w => c.name.includes(w)))) continue;
  const t0 = performance.now();
  let k: number;
  try {
    const r = solveCell(toCell(c));
    k = r.kInf;
    if (detail) tally(c.name, r);
  } catch (e) { console.log(c.name.padEnd(34) + ' ' + (e as Error).message); continue; }
  const ms = performance.now() - t0, ref = refs[c.name]?.k, rho = (x: number) => 1e5 * (1 - 1 / x);
  const family = c.name.split('/')[0], base = first.get(family) ?? [k, ref];
  if (!first.has(family)) first.set(family, base);
  const f = (x: number | undefined, d = 0) => x === undefined || Number.isNaN(x) ? '     -' : x.toFixed(d).padStart(6);
  console.log(`${c.name.padEnd(34)} ${k.toFixed(4)}  ${f(ref, 4)} ${f(ref && rho(k) - rho(ref))}   | ${f(rho(k) - rho(base[0]))} ${f(ref && base[1] && rho(ref) - rho(base[1]))}   ${ms.toFixed(0)} ms`);
}
