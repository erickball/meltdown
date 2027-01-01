/**
 * The gas in a pebble bed (operators/bed-gas.ts): it carries heat across the
 * bed as far as it flows, and no further.
 *
 * Usage: npx tsx scripts/test-bed-gas.ts
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { buildSimFromFile } from './lib/sim-harness';
import { convectionPairHeat, makeConvectionNodeProps } from '../src/simulation/operators/rate-operators';
import { bedGasCoupling } from '../src/simulation/operators/bed-gas';
import { applyStiffConvection, clearStiffConvection } from '../src/simulation/operators/stiff-convection';
import { ConvectionRateOperator } from '../src/simulation/operators/rate-operators';
import type { SimulationState } from '../src/simulation/types';

function assert(ok: boolean, what: string): void { if (!ok) throw new Error(what); }
let failed = 0;
function test(name: string, run: () => void): void {
  try { run(); console.log(`  ok  ${name}`); } catch (e) { failed++; console.log(`FAIL  ${name}\n      ${(e as Error).message}`); }
}

const here = path.dirname(fileURLToPath(import.meta.url));
const preset = JSON.parse(fs.readFileSync(path.join(here, '../src/presets/xe100.json'), 'utf8'));
const core = preset.components.map((c: any) => Array.isArray(c) ? c[1] : c).find((c: any) => c.id === 'cb-1');
core.axialNodes = 2; core.radialRings = 3;
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bed-gas-')), 'plant.json');
fs.writeFileSync(file, JSON.stringify(preset));
const state = buildSimFromFile(file).state as SimulationState;
fs.rmSync(path.dirname(file), { recursive: true });

const GAS = 'cb-1', gas = state.flowNodes.get(GAS)!;
const bed = makeConvectionNodeProps(state).beds.get(GAS)!;
const running = state.flowConnections.map(c => c.massFlowRate);
const flow = (part: number): void => state.flowConnections.forEach((c, i) => { c.massFlowRate = part * running[i]; });
const temperatures = (T: number[]): void => bed.surfaces.forEach((s, i) => { state.thermalNodes.get(s.thermalNodeId)!.temperature = T[i]; });
const heats = (): number[] => {
  const cache = makeConvectionNodeProps(state);
  return cache.beds.get(GAS)!.surfaces.map(s => convectionPairHeat(state, s, cache));
};
const area = bed.surfaces.map(s => s.surfaceArea), total = area.reduce((a, b) => a + b);
const mean = (T: number[]): number => T.reduce((s, t, i) => s + t * area[i], 0) / total;

test('a level is its three rings and the reflector', () => {
  assert(bed.surfaces.length === 4 && bed.links.length === 3, `${bed.surfaces.map(s => s.id)}`);
});

const spread = [1300, 1200, 1100, 800];
test('gas standing still carries nothing from one surface to another', () => {
  flow(0); temperatures(spread); gas.fluid.temperature = mean(spread);
  const q = heats();
  assert(q.every(x => Math.abs(x) < 1), `${q.map(x => x.toFixed(1))} W with the gas at the surfaces' mean`);
});

test('surfaces and gas all at one temperature, nothing flowing, is no heat', () => {
  temperatures([1000, 1000, 1000, 1000]); gas.fluid.temperature = 1000;
  const q = heats();
  assert(q.every(x => x === 0), `${q}`);
});

test('it still warms and cools with them', () => {
  temperatures(spread); gas.fluid.temperature = mean(spread) - 50;
  const q = heats();
  q.forEach((x, i) => assert(x > 0 && Math.abs(x / q[0] - area[i] / area[0]) < 1e-6, `${q}`));
});

test('flow carries heat across, more the more there is', () => {
  let last = 0;
  for (const part of [0.001, 0.01, 0.1, 1]) {
    flow(part); gas.fluid.temperature = mean(spread);
    const q = heats();
    assert(q[0] > last && q[3] < 0, `at ${part} of full flow: ${q}`);
    last = q[0];
  }
});

test('with everything at one temperature it is each surface\'s own film', () => {
  flow(1); temperatures([1000, 1000, 1000, 1000]); gas.fluid.temperature = 950;
  const q = heats(), cache = makeConvectionNodeProps(state);
  cache.beds.clear();
  bed.surfaces.slice(0, 3).forEach((s, i) => {
    const alone = convectionPairHeat(state, s, cache);
    assert(Math.abs(q[i] / alone - 1) < 0.05, `${s.id}: ${q[i]} W, film alone ${alone} W`);
  });
});

test('the slopes are symmetric, and none of it runs away', () => {
  for (const part of [0, 0.01, 1]) {
    flow(part); temperatures(spread);
    const cache = makeConvectionNodeProps(state), k = bedGasCoupling(state, cache.beds.get(GAS)!, cache);
    k.forEach((row, i) => row.forEach((x, j) => assert(Math.abs(x - k[j][i]) <= 1e-9 * Math.abs(k[0][0]), `K${i}${j} ${x} ${k[j][i]}`)));
    for (const x of [[1, 0, 0, 0], [1, -1, 0, 0], [0, 0, 1, -1], [3, -1, -1, -1]]) {
      const e = k.reduce((s, row, i) => s + x[i] * row.reduce((r, y, j) => r + y * x[j], 0), 0);
      assert(e > -1e-9 * k[0][0], `${x} at flow ${part}: ${e}`);
    }
  }
});

test('a long step holds each surface to a duty that settles the gas and moves no more', () => {
  // Gas far off the surfaces, nothing flowing, 60 s: it comes to their mean,
  // each paying its share, however stiff
  flow(0); temperatures(spread); gas.fluid.temperature = mean(spread);
  clearStiffConvection(state);
  const k0 = new ConvectionRateOperator().computeRates(state);
  const stamped = applyStiffConvection(state, k0, 60);
  assert(stamped > 0, 'no pair was taken as stiff');
  const duty = bed.surfaces.map(s => state.convectionConnections.find(c => c.id === s.id)!.implicitDuty!);
  clearStiffConvection(state);
  assert(duty.every(Number.isFinite), `${duty}`);
  assert(Math.abs(duty.reduce((a, b) => a + b)) < 5, `the gas was given ${duty.reduce((a, b) => a + b)} W`);
  assert(duty.every(d => Math.abs(d) < 5), `heat crossed the still gas: ${duty}`);
});

console.log(failed ? `\n${failed} failed` : '\nAll passed');
process.exit(failed ? 1 : 0);
