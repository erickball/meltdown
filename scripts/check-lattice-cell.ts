/**
 * k of every case in lattice-benchmarks/cases.json by src/simulation/lattice-cell.ts,
 * beside the Monte Carlo answers in references.json.
 *
 *   npx tsx scripts/check-lattice-cell.ts [words in the case name ...] [--detail]
 *
 * Fails if any is further off than docs/core-physics.md says they are.
 */
import * as fs from 'fs';
import { plainMaterial, solveCell, type Cell, type CellResult, type CellMaterial, type CellZone } from '../src/simulation/lattice-cell';
import { equivalentSphere, wholeCore } from '../src/simulation/core-leakage';
import { cylinderK } from '../src/simulation/core-regions';
import { GROUP_ENERGY } from '../src/simulation/neutron-data';

const here = new URL('./lattice-benchmarks/', import.meta.url);
const read = (f: string) => fs.existsSync(new URL(f, here)) ? JSON.parse(fs.readFileSync(new URL(f, here), 'utf8')) : {};
interface Case {
  name: string; materials: Record<string, CellMaterial>;
  finite?: { shape: 'sphere' | 'cylinder'; radius: number; height?: number; material: string; reflector?: { material: string; thickness: number } };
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
  console.log(`  ${name}: Dancoff at 6.7 eV ${r.dancoff.map(x => x[GROUP_ENERGY.indexOf(9.877)].toFixed(3)).join(' ')}, beta ${r.smeared.beta.toFixed(5)}; absorbed (model - reference)`);
  for (const [n, a] of Object.entries(r.absorbed)) {
    const bands = [0, 0, 0, 0], ref = refs[name]?.absorptionByEnergy[n];
    a.forEach((x, g) => { bands[band(g)] += x / all; });
    console.log('   ' + n.padEnd(11) + bands.map((b, i) => `${(1e5 * b).toFixed(0).padStart(7)} (${ref ? (1e5 * (b - ref[i])).toFixed(0) : '-'})`).join(' '));
  }
}

const words = process.argv.slice(2).filter(a => !a.startsWith('--')), detail = process.argv.includes('--detail');
const refs = read('references.json') as Record<string, { k: number; sigma: number; absorptionByEnergy: Record<string, number[]> }>;
/** How far off k may be, pcm; and a change from one case to another, pcm or this share of it. */
const K_WITHIN = 1550, CHANGE_WITHIN = 360, CHANGE_SHARE = 0.22;
/** Kinds known to be worse than that, k and a change of it in pcm, with the reasons in docs/core-physics.md. */
const KNOWN_WORSE: Record<string, { k: number; change: number }> = {
  'odd-pwr-sodium': { k: 2600, change: CHANGE_WITHIN },
  'fuel-mox': { k: 1700, change: 450 },
  'fuel-ball': { k: 5000, change: 1900 },
};
/** There to check the Monte Carlo against an experiment: it has a nuclide the model does not. */
const NOT_FOR_MODEL = ['godiva'];
const wrong: string[] = [];
let compared = 0;
const first = new Map<string, [number, number | undefined]>();
console.log('case'.padEnd(34) + '   model     ref   pcm   | change from the first of its kind: model, ref');
for (const c of read('cases.json') as Case[]) {
  if (NOT_FOR_MODEL.includes(c.name) || (words.length && !words.some(w => c.name.includes(w)))) continue;
  const t0 = performance.now();
  let k: number;
  try {
    const r = solveCell(c.finite ? { shape: 'sphere', zones: [{ outer: 1, material: c.materials[c.finite.material] }] } : toCell(c));
    k = r.kInf;
    if (c.finite) {
      const f = c.finite, R = f.shape === 'sphere' ? f.radius : equivalentSphere(f.radius, f.height!);
      const reflector = f.reflector && { thickness: f.reflector.thickness, material: plainMaterial(c.materials[f.reflector.material], f.reflector.thickness) };
      const core = wholeCore(r.smeared, R, reflector);
      k = reflector ? cylinderK(r.smeared, f.radius, f.height!, reflector) : core.k;      // (as lattice.ts does)
      if (detail) console.log(`  ${c.name}: k-infinity ${r.kInf.toFixed(4)}, generation time ${core.generationTime.toExponential(2)} s`);
    }
    if (detail) tally(c.name, r);
  } catch (e) {
    console.log(c.name.padEnd(34) + ' ' + (e as Error).message);
    if (refs[c.name]) wrong.push(`${c.name}: no answer, ${(e as Error).message}`);
    continue;
  }
  const ms = performance.now() - t0, ref = refs[c.name]?.k, rho = (x: number) => 1e5 * (1 - 1 / x);
  const family = c.name.split('/')[0].replace(/^(finite|infinite)$/, c.name), base = first.get(family) ?? [k, ref];
  if (!first.has(family)) first.set(family, base);
  const f = (x: number | undefined, d = 0) => x === undefined || Number.isNaN(x) ? '     -' : x.toFixed(d).padStart(6);
  if (ref) {
    compared++;
    const off = rho(k) - rho(ref);
    if (Math.abs(off) > (KNOWN_WORSE[family]?.k ?? K_WITHIN)) wrong.push(`${c.name}: k is ${off.toFixed(0)} pcm off`);
    if (base[1]) {
      const model = rho(k) - rho(base[0]), real = rho(ref) - rho(base[1]);
      if (Math.abs(model - real) > Math.max(KNOWN_WORSE[family]?.change ?? CHANGE_WITHIN, CHANGE_SHARE * Math.abs(real))) wrong.push(`${c.name}: a change of ${model.toFixed(0)} pcm is ${real.toFixed(0)} in Monte Carlo`);
    }
  }
  console.log(`${c.name.padEnd(34)} ${k.toFixed(4)}  ${f(ref, 4)} ${f(ref && rho(k) - rho(ref))}   | ${f(rho(k) - rho(base[0]))} ${f(ref && base[1] && rho(ref) - rho(base[1]))}   ${ms.toFixed(0)} ms`);
}
if (!words.length && compared < 30) wrong.push(`only ${compared} cases have a reference to compare with`);
if (wrong.length) { console.log('\n' + wrong.join('\n')); process.exit(1); }
console.log(`\nAll ${compared} cases with a Monte Carlo reference are within bounds`);
