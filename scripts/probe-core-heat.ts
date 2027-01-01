/**
 * Where a core's heat goes, at one instant, read off a snapshot written by
 * probe-record.ts.
 *
 *   npx tsx scripts/probe-core-heat.ts <snap.json> [coreId]
 *
 * Prints the temperatures round the core, then every convection pair and
 * every thermal connection carrying more than 10 kW, in MW and grouped by
 * what they join, so a heat balance can be read before and after a change:
 * how much of the decay heat the gas takes off the rods, how much of that
 * the steel round the core takes back out of the gas, and how much goes
 * there by radiation instead.
 */
import * as fs from 'fs';
import { deserializeSimulationState } from '../src/simulation/serialization';
import {
  conductionConductance, convectionPairHeat, makeConvectionNodeProps,
} from '../src/simulation/operators/rate-operators';

const [snapPath, coreId = 'cb-1'] = process.argv.slice(2);
if (!snapPath) {
  console.error('usage: probe-core-heat.ts <snap.json> [coreId]');
  process.exit(2);
}
const state = deserializeSimulationState(JSON.parse(fs.readFileSync(snapPath, 'utf-8')));
const cache = makeConvectionNodeProps(state);
const MW = (w: number): string => (w / 1e6).toFixed(3).padStart(8);
/** Strip the wall-section, core-cell and wall-slice suffixes, so a divided thing groups with its undivided self. */
const stem = (id: string): string => id.replace(/-z\d+r\d+|-s\d+|-z\d+|-[2-9]$/g, '');

console.log(`\n=== ${snapPath}  t=${(state.time / 3600).toFixed(2)} h ===`);
console.log(`fission ${MW(state.neutronics.power)} MW + decay ${MW((state.neutronics.decayHeatPools ?? []).reduce((s, x) => s + x, 0))} MW`);

const hot = [...state.thermalNodes.values()].sort((a, b) => b.temperature - a.temperature);
console.log('hottest solids: ' + hot.slice(0, 6)
  .map(n => `${n.id} ${(n.temperature - 273.15).toFixed(0)}C`).join(', '));
for (const [id, f] of state.flowNodes) {
  if (!id.startsWith(coreId) && id !== 'rv-1') continue;
  console.log(`  gas ${id.padEnd(14)} ${(f.fluid.temperature - 273.15).toFixed(0)}C ${f.fluid.phase.padEnd(10)} ` +
    `${(f.fluid.pressure / 1e5).toFixed(1)} bar  V=${f.volume.toFixed(1)} m3  m=${f.fluid.mass.toFixed(0)} kg`);
}
const plate = state.thermalNodes.get(`${coreId}-plate`);
if (plate) {
  console.log(`  plate ${(plate.temperature - 273.15).toFixed(0)}C, ` +
    `${((plate.corePlate?.creep ?? 0) * 100).toFixed(1)}% of its creep life`);
}

const group = (rows: Array<[string, number]>): void => {
  const by = new Map<string, number>();
  for (const [k, v] of rows) by.set(k, (by.get(k) ?? 0) + v);
  for (const [k, v] of [...by].sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))) {
    if (Math.abs(v) >= 1e4) console.log(`  ${k.padEnd(50)} ${MW(v)}`);
  }
};

// The balance the brief asks for, in one block: what the rods give the gas,
// what the steel round the core takes back out of it, and how much of that
// went to steel beside the bundle rather than above it.
const conv1 = (re: RegExp): number => state.convectionConnections
  .filter(c => re.test(c.id)).reduce((t, c) => t + convectionPairHeat(state, c, cache), 0);
const rad1 = (from: RegExp, to: RegExp): number => state.thermalConnections
  .filter(c => c.radiationCoeff && from.test(c.fromNodeId) && to.test(c.toNodeId))
  .reduce((t, c) => {
    const a = state.thermalNodes.get(c.fromNodeId)!, b = state.thermalNodes.get(c.toNodeId)!;
    return t + conductionConductance(state, c, a, b) * (a.temperature - b.temperature);
  }, 0);
// How much of the barrel's inner-face pickup is steel that stands BESIDE the
// bundle, by where each section is rather than by what washes it: the rest is
// the 6 m of barrel over a PWR core, which is the point at issue.
const bundle = [...state.thermalNodes.values()].find(n => n.rodBundle?.coreId === coreId)?.rodBundle;
const sections = new Map((state.burstStates?.get(coreId)?.wallSections ?? []).map(x => [x.nodeId, x]));
const besideShare = (c: { thermalNodeId: string }): number => {
  const x = sections.get(c.thermalNodeId);
  if (!x || !bundle) return NaN;
  const lo = Math.max(x.bottom, bundle.bottom), hi = Math.min(x.top, bundle.bottom + bundle.height);
  return Math.max(0, hi - lo) / (x.top - x.bottom);
};
console.log('\n-- balance, MW --');
for (const [what, q] of [
  ['rods -> core gas (convection)', conv1(new RegExp(`^convection-${coreId}(-z\\d+r\\d+)?$`))],
  ['core gas -> barrel inner face', -conv1(new RegExp(`^convection-${coreId}-wall(-s\\d)?(-z\\d+)?$`))],
  ['   of that, steel beside the bundle', -state.convectionConnections
    .filter(c => new RegExp(`^convection-${coreId}-wall(-s\\d)?(-z\\d+)?$`).test(c.id))
    .reduce((t, c) => t + convectionPairHeat(state, c, cache) * besideShare(c), 0)],
  ['rods -> baffle (radiation)', rad1(new RegExp(`^${coreId}-clad`), new RegExp(`^${coreId}-baffle`))],
  ['baffle -> barrel (radiation)', rad1(new RegExp(`^${coreId}-baffle`), new RegExp(`^${coreId}-wall`))],
  ['rods -> barrel (radiation)', rad1(new RegExp(`^${coreId}-clad`), new RegExp(`^${coreId}-wall`))],
  ['barrel -> vessel wall (radiation)', rad1(new RegExp(`^${coreId}-wall`), /^rv-1-wall/)],
  ['barrel outer face -> vessel gas', conv1(new RegExp(`^convection-${coreId}-wall-outer`))],
  ['vessel wall -> building', conv1(/^convection-rv-1-wall-outer/)],
  ['rods -> plate (radiation)', rad1(new RegExp(`^${coreId}-clad`), new RegExp(`^${coreId}-plate`))],
] as Array<[string, number]>) console.log(`  ${what.padEnd(40)} ${MW(q)}`);

console.log('\n-- convection, MW (+ = solid into fluid) --');
const conv: Array<[string, number]> = [];
for (const c of state.convectionConnections) {
  const q = convectionPairHeat(state, c, cache);
  if (Math.abs(q) < 1e4) continue;
  console.log(`  ${c.id.padEnd(46)} ${MW(q)}`);
  conv.push([`${stem(c.thermalNodeId)} -> ${stem(c.flowNodeId)}`, q]);
}
console.log('  -- grouped --');
group(conv);

console.log('\n-- conduction and radiation, MW (+ = from -> to) --');
const cond: Array<[string, number]> = [];
for (const c of state.thermalConnections) {
  const a = state.thermalNodes.get(c.fromNodeId), b = state.thermalNodes.get(c.toNodeId);
  if (!a || !b) continue;
  const q = conductionConductance(state, c, a, b) * (a.temperature - b.temperature);
  cond.push([`${stem(c.fromNodeId)} -> ${stem(c.toNodeId)}`, q]);
}
group(cond);
