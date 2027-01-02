/**
 * A core worked out in parts (src/simulation/core-regions.ts and
 * operators/region-neutronics.ts): against Monte Carlo, against a core in one
 * piece, and as a plant runs.
 *
 *   npx tsx scripts/test-core-regions.ts
 *
 * The Monte Carlo cases are lattice-benchmarks/regions: mk.py writes cases.json,
 * mc.py runs them.
 */
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { test, assert, assertBetween, report, buildSimFromPlantJson } from './lib/sim-harness';
import { collapse, collapseSpectrum, cutAt, makeMesh, Multiplication, settle, type FewGroup } from '../src/simulation/core-regions';
import { equivalentSphere, wholeCore } from '../src/simulation/core-leakage';
import { plainMaterial, solveCell, type CellMaterial } from '../src/simulation/lattice-cell';
import { latticeReactivity } from '../src/simulation/lattice';
import { bankPosition, solveRegions } from '../src/simulation/operators/region-neutronics';
import { deserializeSimulationState, serializeSimulationState } from '../src/simulation/serialization';
import type { RodBank, SimulationState } from '../src/simulation/types';

const HERE = path.dirname(fileURLToPath(import.meta.url)), CASES = path.join(HERE, 'lattice-benchmarks', 'regions');
const sum = (x: ArrayLike<number>): number => Array.from(x).reduce((a, b) => a + b, 0);
const pcm = (x: number): string => `${(1e5 * x).toFixed(1)} pcm`;

// --- Against Monte Carlo ----------------------------------------------------

interface Case {
  radius: number; height: number; reflector?: number; axial?: number[]; radial?: number[]; map: string[][];
  materials: Record<string, CellMaterial>;
}
/** pcm k may be off by; the RBMK-sized core's own graphite and fuel, without an edge, are 770 off. */
const WITHIN: Record<string, number> = { 'rbmk-even': 1100, 'rbmk-void-bottom': 1100 }, USUALLY = 350;
/** Share of the core's power that an eighth of its height may be off by. */
const EIGHTH_WITHIN = 0.03;
const cases = JSON.parse(fs.readFileSync(path.join(CASES, 'cases.json'), 'utf-8')) as Record<string, Case>;
for (const [name, c] of Object.entries(cases)) test(`${name}: as Monte Carlo has it`, () => {
  const mc = JSON.parse(fs.readFileSync(path.join(CASES, `mc-${name}.json`), 'utf-8')) as { k: [number, number]; f: number[][] };
  const cells = Object.fromEntries(Object.entries(c.materials).filter(([k]) => k !== 'reflector')
    .map(([k, material]) => [k, solveCell({ shape: 'sphere', zones: [{ outer: 1, material }] }).smeared]));
  const thickness = c.reflector ?? 0, outside = thickness > 0 ? plainMaterial(c.materials.reflector, thickness) : undefined;
  const whole = wholeCore(cells.a, equivalentSphere(c.radius, c.height), outside && { thickness, material: outside }, false);
  const few = Object.fromEntries(Object.entries(cells).map(([k, s]) => [k, collapse(s, s.flux.map((x, g) => x * whole.flux[g] / cells.a.flux[g]))]));
  const around = outside && collapse(outside, whole.outside!);
  const mesh = makeMesh(c.radius, c.height, [0, ...(c.axial ?? []), 1], [0, ...(c.radial ?? []), 1], thickness);
  const K = new Multiplication(mesh, mesh.places.map((p): FewGroup => typeof p === 'object' ? few[c.map[p.level][p.ring]] : around!), collapseSpectrum(cells.a.chi));
  const { k, shape } = settle(x => K.apply(x), mesh.share);
  const off = 1 / mc.k[0] - 1 / k;
  assert(Math.abs(off) * 1e5 < (WITHIN[name] ?? USUALLY), `k ${k} is ${pcm(off)} from ${mc.k[0]}`);
  const eighths = new Array(8).fill(0);
  shape.forEach((x, p) => {
    if (!mesh.share[p]) return;
    const i = Math.floor(p / mesh.rings), a = mesh.z[i] / c.height * 8, b = mesh.z[i + 1] / c.height * 8;
    for (let e = 0; e < 8; e++) eighths[e] += x * Math.max(0, Math.min(b, e + 1) - Math.max(a, e)) / (b - a);
  });
  mc.f.forEach((row, e) => assert(Math.abs(eighths[e] - sum(row)) < EIGHTH_WITHIN, `eighth ${e + 1} makes ${eighths[e]} of the power, not ${sum(row)}`));
});

test('a slice as thin as you like changes nothing', () => {
  const cell = solveCell({ shape: 'sphere', zones: [{ outer: 1, material: cases['bed-even'].materials.a }] }).smeared, few = collapse(cell, cell.flux);
  const mesh = makeMesh(120, 400, [0, 0.3, 1], [0, 1], 0), chi = collapseSpectrum(cell.chi);
  const k = (at: number[]): number => { const cut = cutAt(mesh, at).mesh, K = new Multiplication(cut, cut.places.map(() => few), chi); return settle(x => K.apply(x), cut.share).k; };
  const edge = mesh.z[7];
  for (const d of [1e-3, -1e-3, 1e-2]) assert(Math.abs(k([edge + d]) - k([])) < 1e-6, `${k([edge + d])} and not ${k([])}`);
});

// --- As a plant -------------------------------------------------------------

/** The PWR with its reactivity out of its lattice, cut up, and its rods in these banks. */
function build(axialNodes: number, radialRings: number, more: object = {}) {
  const plant = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'src', 'presets', 'pwr.json'), 'utf-8'));
  const core = plant.components.find(([id]: [string]) => id === 'cb-1')[1];
  for (const k of ['fuelTempCoeff', 'coolantTempCoeff', 'coolantDensityCoeff']) delete core[k];
  Object.assign(core, { enrichment: 0.03, axialNodes, radialRings }, more);
  return buildSimFromPlantJson(plant);
}
type Sim = ReturnType<typeof build>;
const rho = (s: SimulationState, position = s.neutronics.controlRodPosition, more: Partial<RodBank>[] = []): number => {
  const n = s.neutronics, r = n.regions!;
  return solveRegions({ ...n, controlRodPosition: position, regions: { ...r, banks: r.banks.map((b, i) => ({ ...b, ...more[i] })) } }, s, Infinity).rho;
};
const advance = (sim: Sim, secs: number): void => { for (let i = 0; i < secs; i++) { sim.state = sim.solver.advance(sim.state, 1).state; sim.state.pendingEvents = []; } };
const TWO: RodBank[] = [{ name: 'A' }, { name: 'B' }];
const one = build(4, 2), two = build(4, 2, { rodBanks: TWO }), turns = build(4, 2, { rodBanks: [{ travel: [0, 0.6] }, { travel: [0.4, 1] }] });

test('cut up or not, it is the same core', () => {
  const n = one.state.neutronics, at = one.state.flowNodes.get('cb-1')!.fluid, fuel = one.state.thermalNodes.get('cb-1-fuel-z1r1')!;
  const whole = latticeReactivity(n.latticeParams!, { fuelTemp: fuel.temperature, coolantDensity: at.mass / one.state.flowNodes.get('cb-1')!.volume, coolantTemp: at.temperature });
  assertBetween(1e5 * (rho(one.state, 1) + n.poisonWorth! - whole), -60, 60, 'pcm between them, rods out');
});

test('it starts critical, in balance, with all its power shared out', () => {
  for (const sim of [one, two, turns]) {
    const n = sim.state.neutronics;
    assert(Math.abs(n.reactivity) < 2e-7, `starts at ${pcm(n.reactivity)}`);
    assertBetween(sum(Object.values(n.cellShares!).map(c => c.power)), 1 - 1e-9, 1 + 1e-9, 'of the power');
    const made = solveRegions(n, sim.state, 0.001).made!;
    assertBetween(sum(made) * n.promptNeutronLifetime / (n.power / n.nominalPower), 1 - 2e-3, 1 + 2e-3, 'of the power its precursors hold');
  }
});

test('rods are worth what the design says, and most where the power is', () => {
  const s = one.state;
  assertBetween(rho(s, 1) - rho(s, 0), 0.09 - 1e-6, 0.09 + 1e-6, 'worth');
  const first = rho(s, 1) - rho(s, 0.95), middle = rho(s, 0.3) - rho(s, 0.25);
  assert(first > 0 && middle > 5 * first, `the first twentieth takes ${pcm(first)}, one further in ${pcm(middle)}`);
});

test('nothing jumps as a rod end goes past an edge', () => {
  // Going out past the middle each step gives less than the last, by no more than one step of the mesh makes of the curve
  const at = Array.from({ length: 41 }, (_, i) => rho(one.state, 0.5 + i * 0.0025)), slope = at.slice(1).map((x, i) => x - at[i]);
  slope.forEach((x, i) => assert(x > 0 && (i === 0 || (x / slope[i - 1] > 0.7 && x / slope[i - 1] < 1.02)), `step ${i} gives ${pcm(x)} after ${pcm(slope[i - 1])}`));
});

test('two banks among each other are one when they move as one, and not otherwise', () => {
  const s = two.state;
  assert(Math.abs(rho(s, 0.4) - rho(one.state, 0.4)) < 1e-7, `${pcm(rho(s, 0.4))} and ${pcm(rho(one.state, 0.4))}`);
  const apart = rho(s, 0, [{ stuckAt: 0.7 }, { stuckAt: 0.1 }]), swapped = rho(s, 0, [{ stuckAt: 0.1 }, { stuckAt: 0.7 }]);
  assert(Math.abs(apart - swapped) < 1e-7, 'it matters which of two like banks is further in');
  assert(rho(s, 0.1) < apart && apart < rho(s, 0.7), 'two banks apart are not between both in and both out');
  const t = turns.state.neutronics.regions!.banks;
  assert(bankPosition(t[0], 0.5) > 0.8 && bankPosition(t[1], 0.5) < 0.2 && bankPosition(t[0], 0) === 0 && bankPosition(t[1], 1) === 1, 'banks in turn are not where they should be');
});

test('rods from below push the power up, and rods in the middle push it out', () => {
  const s = build(4, 2, { rodBanks: [{ fromBelow: true }] }).state, shares = s.neutronics.cellShares!;
  assert(shares['cb-1-fuel-z4r1'].power > 3 * shares['cb-1-fuel-z1r1'].power, 'the power is not at the top');
  const out = (r: RodBank[]): number => { const c = build(4, 2, { rodBanks: r }).state.neutronics.cellShares!; return ['z1r2', 'z2r2', 'z3r2', 'z4r2'].reduce((t, k) => t + c[`cb-1-fuel-${k}`].power, 0); };
  assert(out([{ rings: [1, 0] }]) > out([{}]) + 0.03, 'the power has not moved out');
});

test('half the core losing its water moves the power to the other half', () => {
  const sim = build(4, 1), s = sim.state, n = s.neutronics, top = s.flowNodes.get('cb-1-z4')!, before = solveRegions(n, s, 0.001);
  const dry = { ...s, flowNodes: new Map(s.flowNodes).set('cb-1-z4', { ...top, fluid: { ...top.fluid, mass: top.fluid.mass * 0.3 } }) };
  const after = solveRegions(n, dry, 0.001);
  assert(after.rho < before.rho, 'a PWR gains by losing water');
  const upper = (x: Float64Array): number => sum(x.slice(x.length * 3 / 4 | 0)) / sum(x);
  assert(upper(after.made!) < upper(before.made!), 'the dry end makes more than before');
});

test('with a bank stuck out a scram takes less, but shuts it down', () => {
  const tripped = (banks: RodBank[]): SimulationState => {
    const sim = build(4, 1, { rodBanks: banks });
    sim.state.neutronics.controlRodPosition = 0;
    advance(sim, 3);
    return sim.state;
  };
  const all = tripped(TWO).neutronics, stuck = tripped([{}, { stuckAt: 1 }]).neutronics;
  assert(all.reactivity < stuck.reactivity - 0.02 && stuck.reactivity < 0, `${pcm(all.reactivity)} and ${pcm(stuck.reactivity)}`);
  assert(all.power < stuck.power && stuck.power < 0.3 * 0.05 * stuck.nominalPower, `${all.power} and ${stuck.power} W`);
});

test('it runs steadily, and its precursors stay in step', () => {
  const sim = build(4, 2), P = sim.state.neutronics.power;
  delete (sim.state.components as { controllers?: unknown }).controllers;
  advance(sim, 3);
  const n = sim.state.neutronics;
  assertBetween(n.power / P, 0.9, 1.1, 'of the power it started at');
  assertBetween(sum(n.regions!.precursors) / n.precursorConcentration, 1 - 1e-9, 1 + 1e-9, 'of its precursors');
});

test('past prompt critical it runs away, and its own heat stops it', () => {
  const sim = build(4, 2), n = sim.state.neutronics;
  n.controlRodPosition = 1;     // 2500 pcm, at once
  let peak = 0;
  for (let i = 0; i < 20; i++) { sim.state = sim.solver.advance(sim.state, 0.05).state; peak = Math.max(peak, sim.state.neutronics.power / n.nominalPower); }
  const after = sim.state.neutronics;
  assert(peak > 5, `it only got to ${peak} times its power`);
  assert(after.power / n.nominalPower < peak / 3 && after.reactivity < after.delayedNeutronFraction, `after ${sim.state.time} s it is still at ${after.power / n.nominalPower}, ${pcm(after.reactivity)}`);
  assertBetween(sum(after.regions!.precursors) / after.precursorConcentration, 1 - 1e-9, 1 + 1e-9, 'of its precursors');
  assert(after.regions!.precursors.every(x => x >= 0), 'there are fewer than no precursors somewhere');
});

test('from a save it goes on exactly as it was', () => {
  const sim = build(4, 2, { rodBanks: TWO });
  advance(sim, 3);
  const save = JSON.stringify(serializeSimulationState(sim.state));
  const on = (state: SimulationState): SimulationState => { const fresh = build(4, 2, { rodBanks: TWO }); fresh.state = state; advance(fresh, 3); return fresh.state; };
  const kept = on(structuredClone(sim.state)), loaded = on(deserializeSimulationState(JSON.parse(save)));
  assert(kept.neutronics.power === loaded.neutronics.power, `${kept.neutronics.power} W and ${loaded.neutronics.power} W`);
  kept.neutronics.regions!.precursors.forEach((x, i) => assert(x === loaded.neutronics.regions!.precursors[i], `precursors at ${i}`));
});

test('banks that make no sense are refused', () => {
  const refused = (more: object, axial = 4): void => { let ok = false; try { build(axial, 1, more); } catch { ok = true; } assert(ok, `took ${JSON.stringify(more)}`); };
  refused({ rodBanks: [] }); refused({ rodBanks: [{ share: 0.5 }, {}] }); refused({ rodBanks: [{ share: 0.5 }, { share: 0.4 }] });
  refused({ rodBanks: [{ rings: [0.5, 0.5] }] }); refused({ rodBanks: [{ travel: [0.6, 0.4] }] }); refused({ rodBanks: [{ stuckAt: 2 }] });
  refused({ rodBanks: [{}] }, 1);
});

report('core regions');
