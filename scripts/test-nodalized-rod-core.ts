/**
 * A core of rods in levels and rings (core-rods.ts) in a whole plant: that it
 * is the same core as in one piece, warms and boils on the way up, and comes
 * down a cell at a time without losing anything.
 *
 *   npx tsx scripts/test-nodalized-rod-core.ts
 */
import * as path from 'path';
import * as fs from 'fs';
import { fileURLToPath } from 'url';
import { test, assert, assertBetween, report, buildSimFromPlantJson } from './lib/sim-harness';
import { RodCollapseOperator, coreShape, rodCells } from '../src/simulation/operators/rod-collapse';
import { CorePlateOperator } from '../src/simulation/operators/core-plate';
import { createFluidState } from '../src/simulation/operators/heat-transfer';
import { solidHeatContent } from '../src/simulation/operators/rate-operators';
import { withInventory, outEnthalpy } from '../src/simulation/operators/flushed-node';
import { saturatedLiquidDensity, saturatedLiquidEnergy, saturatedVaporDensity, saturatedVaporEnergy } from '../src/simulation/water-properties';
import type { FlowConnection, FlowNode, SimulationState, ThermalNode } from '../src/simulation/types';

const PRESETS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'presets');
function build(preset: string, axialNodes = 1, radialRings = 1) {
  const plant = JSON.parse(fs.readFileSync(path.join(PRESETS, `${preset}.json`), 'utf-8'));
  if (axialNodes * radialRings > 1) Object.assign(plant.components.find(([id]: [string]) => id === 'cb-1')[1], { axialNodes, radialRings });
  return buildSimFromPlantJson(plant);
}
type Sim = ReturnType<typeof build>;
const advance = (sim: Sim, secs: number): void => {
  for (let i = 0; i < secs; i++) {
    sim.state = sim.solver.advance(sim.state, 1).state;
    sim.state.pendingEvents = [];
  }
};
const LEVELS = ['cb-1', 'cb-1-z2', 'cb-1-z3', 'cb-1-z4'];
const level = (s: SimulationState, i: number): FlowNode => s.flowNodes.get(LEVELS[i])!;
const cell = (s: SimulationState, what: 'fuel' | 'clad', z: number, r = 1): ThermalNode => s.thermalNodes.get(`cb-1-${what}-z${z}r${r}`)!;
const near = (a: number, b: number, tol: number, what: string): void => assertBetween(a, b - Math.abs(b) * tol, b + Math.abs(b) * tol, what);
const solids = (s: SimulationState): ThermalNode[] => [...s.thermalNodes.values()].filter(n => /^cb-1-(fuel|clad)/.test(n.id));
const sum = <T>(all: Iterable<T>, f: (x: T) => number): number => [...all].reduce((t, x) => t + f(x), 0);

test('it is the same core, however it is divided', () => {
  const one = build('pwr').state, many = build('pwr', 4, 2).state;
  const water = (s: SimulationState) => [...s.flowNodes.values()].filter(n => /^cb-1(-z\d|-plenum|-gap)?$/.test(n.id));
  near(sum(water(many), n => n.volume), sum(water(one), n => n.volume), 1e-9, 'm3 of water');
  for (const what of ['fuel', 'clad']) {
    const of = (s: SimulationState) => solids(s).filter(n => n.id.includes(what));
    assert(of(many).length === 8, `${of(many).length} cells of ${what}`);
    near(sum(of(many), n => n.mass), sum(of(one), n => n.mass), 1e-9, `kg of ${what}`);
  }
  const faces = (s: SimulationState, re: RegExp) => sum(s.convectionConnections.filter(c => re.test(c.id)), c => c.surfaceArea);
  near(faces(many, /^convection-cb-1-z\dr\d$/), faces(one, /^convection-cb-1$/), 1e-9, 'm2 of rods');
  near(faces(many, /^convection-cb-1-wall(?!-outer)/), faces(one, /^convection-cb-1-wall(?!-outer)/), 1e-6, 'm2 of barrel');
  const shares = Object.values(many.neutronics.cellShares!);
  near(sum(shares, x => x.power), 1, 1e-9, 'of the power');
  near(sum(shares, x => x.inventory), 1, 1e-9, 'of the fission products');
  // (A cosine over the height of the fuel and a little water at each end)
  assertBetween(many.neutronics.cellShares!['cb-1-fuel-z2r1'].power / many.neutronics.cellShares!['cb-1-fuel-z1r1'].power, 1.8, 2.8, 'middle over end');
});

test('a PWR core warms on the way up, and costs the pumps no more', () => {
  const one = build('pwr'), many = build('pwr', 4);
  for (const sim of [one, many]) advance(sim, 100);   // (the upper plenum is 8 s behind the rods, and power still rising)
  const flow = (s: SimulationState) => s.flowConnections.find(c => c.toNodeId === 'cb-1')!.massFlowRate;
  near(flow(many.state), flow(one.state), 0.01, 'kg/s');
  for (let i = 1; i < 4; i++) {
    assert(level(many.state, i).fluid.temperature > level(many.state, i - 1).fluid.temperature + 1, `${LEVELS[i]} is no warmer than the one under it`);
  }
  // Each level's water goes straight up through the next, less the bypass the
  // baffle leaks up the gap behind it
  const bypass = many.state.flowConnections.find(c => c.id === 'flow-cb-1-gap-foot')!.massFlowRate;
  assertBetween(bypass / flow(many.state), 0.001, 0.05, 'of the inlet flow goes up the bypass gap');
  for (let i = 1; i < 4; i++) {
    const c = many.state.flowConnections.find(c => c.id === `flow-${LEVELS[i - 1]}-${LEVELS[i]}`)!;
    near(c.massFlowRate, flow(many.state) - bypass, 0.01, `kg/s into ${LEVELS[i]}`);
  }
  assert(cell(many.state, 'fuel', 3).temperature > cell(many.state, 'fuel', 1).temperature + 30, 'the middle of the rods is no hotter than the ends');
});

test('a BWR core boils from the bottom up', () => {
  const sim = build('bwr', 4);
  advance(sim, 60);
  const x = LEVELS.map((_, i) => level(sim.state, i).fluid.quality ?? 0);
  for (let i = 1; i < 4; i++) assert(x[i] > x[i - 1] && level(sim.state, i).fluid.phase === 'two-phase', `steam by level: ${x}`);
});

test('what steam lifts out of a level has no cliffs in it', () => {
  // (A level of the BWR core as it first stuck: 0.6% more energy took the steam
  // in what it sends up from 26% to 51%.)
  const T = 564.3, V = 9.15, area = V / 0.925, m = 1302.6;
  const gasIn = 322.7, waterIn = 1829, made = 235.8;
  const conn = { id: 'up', fromNodeId: 'n', toNodeId: 'x', flowArea: 11.946, hydraulicDiameter: 0.02435, fromElevation: 0.925, massFlowRate: 2149 } as FlowConnection;
  const vf = 1 / saturatedLiquidDensity(T), vg = 1 / saturatedVaporDensity(T), x0 = (V / m - vf) / (vg - vf);
  const end = (id: string, lo: number, hi: number, liquid: number, steam: number) => ({ id, lo, hi, liquid, steam, gas: 0 });
  const was: FlowNode = {
    id: 'n', label: 'n', volume: V, height: 0.925, flowArea: area, hydraulicDiameter: 0.02435, elevation: 0,
    fluid: createFluidState(T, 75.6e5, 'two-phase', x0, V),
    phaseTraffic: { boiling: made, made: [], ends: [end('a', 0, 0.01218, waterIn, 0), end('b', 0, 0.01218, 0, gasIn),
      end('c', 0.91282, 0.925, -1590, 0), end('d', 0.91282, 0.925, 0, -558.5)] },
  } as unknown as FlowNode;
  const U = m * (saturatedLiquidEnergy(T) + x0 * (saturatedVaporEnergy(T) - saturatedLiquidEnergy(T)));
  let last = NaN;
  for (let k = -40; k <= 40; k++) {
    const h = outEnthalpy(withInventory(was, m, U * (1 + k * 5e-4), undefined), { conn, fromEnd: true, flow: 2149 });
    if (k > -40) assert(Math.abs(h - last) < 2e4, `${((h - last) / 1e3).toFixed(0)} kJ/kg at once`);
    last = h;
  }
});

/** The PWR, 4 levels by 2 rings, dry in steam at 4 bar with its rods at `T` K. */
function dry(T: number): SimulationState {
  const s = build('pwr', 4, 2).state;
  for (const id of [...LEVELS, 'cb-1-plenum', 'cb-1-gap', 'rv-1']) {
    const n = s.flowNodes.get(id)!;
    n.fluid = createFluidState(1000, 4e5, 'vapor', 1, n.volume);
  }
  for (const c of s.flowConnections) c.massFlowRate = 0;
  for (const n of solids(s)) n.temperature = T;
  return s;
}
const standing = (s: SimulationState, z: number, r = 1): number => coreShape(s, cell(s, 'fuel', z, r))!.standing;

test('rods over a place that has gone come down, and no others', () => {
  const s = dry(1000);
  cell(s, 'clad', 2).temperature = cell(s, 'fuel', 2).temperature = 2500;
  cell(s, 'clad', 2).oxidation!.oxidizedFraction = 1;
  new RodCollapseOperator().applyConstraints(s, 3600);
  near(standing(s, 1), 1, 1e-6, 'under it');
  for (const z of [2, 3, 4]) near(standing(s, z), 0.5, 1e-6, `level ${z}`);
  for (const z of [1, 2, 3, 4]) near(standing(s, z, 2), 1, 1e-6, `the other ring, level ${z}`);
});

test('rubble runs down into the room under it, and takes all it is with it', () => {
  const s = dry(2500), op = new RodCollapseOperator();
  for (const [i, n] of rodCells(s, 'cb-1').entries()) { n.temperature += 20 * i; }
  for (const n of solids(s)) if (n.oxidation) n.oxidation.oxidizedFraction = 0.9 + 0.01 * Number(n.id.slice(-3, -2));
  const books = () => ({
    mass: sum(solids(s), n => n.mass), built: sum(solids(s), n => n.initialMass ?? n.mass),
    heat: sum(solids(s), n => n.mass * solidHeatContent(n)),
    zirconium: sum(solids(s), n => n.oxidation?.totalZrMass ?? 0), oxide: sum(solids(s), n => (n.oxidation?.totalZrMass ?? 0) * (n.oxidation?.oxidizedFraction ?? 0)),
    gas: sum(solids(s), n => n.fissionProducts?.nobleGas ?? 0), power: sum(Object.values(s.neutronics.cellShares!), x => x.power),
    inventory: sum(Object.values(s.neutronics.cellShares!), x => x.inventory),
  });
  const before = books(), fuel1 = cell(s, 'fuel', 1).mass;
  for (let t = 0; t < 360; t++) op.applyConstraints(s, 60);
  const after = books();
  for (const k of Object.keys(before) as Array<keyof typeof before>) near(after[k], before[k], k === 'heat' ? 1e-4 : 1e-9, k);
  assert(cell(s, 'fuel', 1).mass > 1.2 * fuel1, `${cell(s, 'fuel', 1).mass} kg of fuel at the bottom, ${fuel1} before`);
  assert(cell(s, 'fuel', 4).mass < 0.5 * cell(s, 'fuel', 1).mass, 'the top is as full as the bottom');
  for (const n of rodCells(s, 'cb-1')) assert(coreShape(s, n)!.rubbleHeight <= n.rodBundle!.height * (1 + 1e-6), `${n.id} is heaped over its own top`);
});

test('one plate carries all of it, and all of it goes with the plate', () => {
  const s = dry(1500);
  s.thermalNodes.get('cb-1-plate')!.temperature = 1700;
  new CorePlateOperator().applyConstraints(s, 1);
  for (const n of solids(s)) assert(n.unsupported === true, `${n.id} still stands`);
});

test('rods burst where they are hottest, and only there does it block the way', () => {
  const s = dry(700);
  cell(s, 'clad', 3).temperature = 1150;
  new RodCollapseOperator().applyConstraints(s, 1);
  const b = (z: number, r = 1) => cell(s, 'fuel', z, r).rodBundle!;
  assert(b(3).ballooned > 0.5 && b(3, 2).ballooned < 0.1, `swollen ${b(3).ballooned} and ${b(3, 2).ballooned}`);
  for (const z of [1, 2, 4]) assert(b(z).ballooned < 0.1, `swollen at level ${z} too`);
  const passage = (i: number) => level(s, i).fuelPassage!.passage.formLoss ?? 0;
  assert(passage(2) > 0 && passage(0) === 0, 'the loss is not where the swelling is');
});

test('a divided core melts down in the whole plant', () => {
  const sim = build('pwr', 4, 2), s0 = dry(2300);
  for (const n of solids(s0)) if (n.oxidation) n.oxidation.oxidizedFraction = 0.95;
  // (Only the core's own part of the plant: the rest stands as it is)
  for (const c of s0.flowConnections) if (!/^flow-cb-1/.test(c.id)) c.flowArea = 1e-6;
  s0.neutronics.scrammed = true;
  sim.state = s0;
  const all = (s: SimulationState): number => sum(s.thermalNodes.values(), n => /^cb-1-(fuel|clad|corium|plate)|^rv-1-(debris|corium)/.test(n.id) ? n.mass : 0);
  const before = all(s0);
  for (let i = 0; i < 60; i++) { sim.state = sim.solver.advance(sim.state, 5).state; sim.state.pendingEvents = []; }
  const s = sim.state;
  assert([...s.thermalNodes.values()].every(n => Number.isFinite(n.temperature) && n.temperature > 250 && n.temperature < 4000), 'a temperature is wild');
  // (Oxygen and what has burnt off are not in it)
  near(all(s), before, 0.02, 'kg of core');
});

report('Nodalized rod cores');
