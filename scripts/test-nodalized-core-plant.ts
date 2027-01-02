/**
 * A nodalized pebble core in a whole plant: scripts/test-core-grid.ts and
 * test-core-reflector.ts cover the grid and the reflector on their own, and
 * neither noticed that no plant could be built round one.
 */
import * as path from 'path';
import * as fs from 'fs';
import { fileURLToPath } from 'url';
import { test, assert, assertBetween, report, buildSimFromFile, buildSimFromPlantJson } from './lib/sim-harness';
import { applyScriptedBurst } from '../src/simulation/operators/burst-operator';
import { beverlooMassFlow, bedCells } from '../src/simulation/operators/pebble-spill';
import { coreFuelState, coreGrid } from '../src/simulation/core-grid';
import { HeatGenerationRateOperator, FissionProductReleaseOperator, nodeHeatCapacity } from '../src/simulation/operators/rate-operators';
import { DECAY_HEAT_TOTAL_FRACTION } from '../src/simulation/operators/neutronics';
import { sicDamageRate } from '../src/simulation/triso';
import type { SimulationState } from '../src/simulation/types';

const PRESETS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'presets');

function build(preset: string, grid: Record<string, unknown>) {
  const plant = JSON.parse(fs.readFileSync(path.join(PRESETS, `${preset}.json`), 'utf-8'));
  Object.assign(plant.components.find(([id]: [string]) => id === 'cb-1')[1], grid);
  return buildSimFromPlantJson(plant);
}
type Sim = ReturnType<typeof build>;
const advance = (sim: Sim, secs: number) => {
  for (let i = 0; i < secs; i++) {
    sim.state = sim.solver.advance(sim.state, 1).state;
    sim.state.pendingEvents = [];
  }
};
const gasK = (s: SimulationState) => ['cb-1', 'cb-1-z2', 'cb-1-z3', 'cb-1-z4', 'cb-1-z5'].map(i => s.flowNodes.get(i)!.fluid.temperature);
const GRID = { axialNodes: 5, radialRings: 3 };

test('An Xe-100 with a 5 x 3 core starts at its operating point and stays there', () => {
  const single = buildSimFromFile(path.join(PRESETS, 'xe100.json'));
  const sim = build('xe100', GRID);
  const n = sim.state.neutronics;
  assert(Math.abs(n.reactivity) < 1e-6, `starts critical (rho = ${n.reactivity})`);
  // The same fuel, however it is divided: the source terms are sized from it
  assertBetween(n.irradiatedFuelSource! / single.state.neutronics.irradiatedFuelSource!, 1 - 1e-9, 1 + 1e-9, 'fuel mass seen by the kinetics');
  const outlet = single.state.flowNodes.get('cb-1')!.fluid.temperature;
  advance(sim, 20);
  assertBetween(n.nominalPower / sim.state.neutronics.power, 0.95, 1.05, 'nominal over actual power after 20 s');
  const T = gasK(sim.state);
  assertBetween(T[0] - outlet, -10, 10, 'outlet temperature drift (K)');
  for (let i = 1; i < T.length; i++) assert(T[i] < T[i - 1], `helium warms on its way down (${T.map(x => x.toFixed(0))})`);
  // Every level's convection has to reach the gas of that level, measured from
  // that level's own floor
  for (const c of sim.state.convectionConnections.filter(x => x.thermalNodeId.startsWith('cb-1-clad'))) {
    const h = sim.state.flowNodes.get(c.flowNodeId)!.height!;
    assert(c.tubeBottomElevation! >= -1e-9 && c.tubeBottomElevation! + c.tubeHeight! <= h + 1e-9,
      `${c.id} spans ${c.tubeBottomElevation}..${c.tubeBottomElevation! + c.tubeHeight!} in a ${h} m level`);
  }
});

test('A core that flows upward gets its inlet at the bottom and its outlet at the top', () => {
  const { state } = build('htgr', GRID);
  const into = state.flowConnections.find(c => c.fromNodeId === 'rv-1' && c.toNodeId.startsWith('cb-1'))!;
  const out = state.flowConnections.find(c => c.fromNodeId.startsWith('cb-1') && !c.toNodeId.startsWith('cb-1'))!;
  assert(into.toNodeId === 'cb-1' && out.fromNodeId === 'cb-1-z5', `${into.toNodeId} -> ${out.fromNodeId}`);
  const T = gasK(state);
  for (let i = 1; i < T.length; i++) assert(T[i] > T[i - 1], `helium warms on its way up (${T.map(x => x.toFixed(0))})`);
});

test('A core divided into levels has the one-node bed\'s pressure drop, and no hot end when shut down', () => {
  const drop = (sim: Sim, top: string) => {
    advance(sim, 10);
    const line = sim.state.flowConnections.find(c => c.fromNodeId === 'rv-1' && c.toNodeId.startsWith('cb-1'))!;
    // From the vessel to the duct at the core's foot, less the vessel's own column
    const at = (id: string) => sim.state.flowNodes.get(id)!.fluid.pressure;
    assert(line.toNodeId === top, `the helium enters ${line.toNodeId}`);
    return (at('rv-1') - at('cv-1-inner')) / line.massFlowRate ** 2;
  };
  // (Its power spread evenly: the lower down it is made, the more of the bed is
  // cold helium, which is easier to push through)
  const even = coreGrid({ id: 'cb-1', ...GRID }).cells.map(row => row.map(c => c.volumeFraction));
  assertBetween(drop(build('xe100', { ...GRID, powerShape: even }), 'cb-1-z5') / drop(build('xe100', {}), 'cb-1'), 0.8, 1.2, 'drop over the one-node drop');

  const { state } = build('xe100', { ...GRID, initializeCritical: false, startCritical: false, initialRodPosition: 0 });
  const T = [...gasK(state), ...coreFuelState(state.thermalNodes, 'cb-1')!.nodes.map(n => n.temperature)];
  assert(Math.max(...T) - Math.min(...T) < 1, `one temperature throughout (${T.map(x => x.toFixed(0))})`);
});

test('A nodalized bed spills as one bed, and its heap is counted once', () => {
  const sim = build('xe100', GRID);
  for (const node of sim.state.thermalNodes.values()) delete node.graphiteOxidation; // burning is a real sink
  const bed = [...sim.state.thermalNodes.values()].find(n => n.pebbleBed)!.pebbleBed!;
  assert(bed.cells.length === 15, `one bed of 15 cells (${bed.cells.length})`);
  const vessel = bed.boundaryNodeIds[1];
  const heapFuel = () => bed.heaps.flatMap(h => h.shells.map(s => sim.state.thermalNodes.get(s.fuelNodeId)!));
  const mass = () => bedCells(sim.state, bed).reduce((s, c) => s + c.matrix.mass + c.fuel.mass, 0);
  const kernels = () => coreFuelState(sim.state.thermalNodes, 'cb-1')!.nodes.reduce((s, n) => s + n.mass, 0) +
    heapFuel().reduce((s, n) => s + n.mass, 0);
  const inventory = () => [...coreFuelState(sim.state.thermalNodes, 'cb-1')!.nodes, ...heapFuel()]
    .reduce((s, n) => s + (n.fissionProducts!.inventory.Xe ?? 0), 0);
  const m0 = mass(), k0 = kernels(), i0 = inventory();
  applyScriptedBurst(sim.state, vessel, { area: Math.PI * 0.04, elevation: 0 });
  advance(sim, 6);
  assertBetween((m0 - mass()) / 6 / beverlooMassFlow(bed.bulkDensity, 0.4, bed.pebbleDiameter), 0.98, 1.02, 'drain rate over Beverloo');
  assertBetween(kernels() / k0, 1 - 1e-9, 1 + 1e-9, 'kernel mass in the bed and its heaps');
  assertBetween(inventory() / i0, 1 - 1e-6, 1 + 1e-6, 'noble gas in the bed and its heaps');
  // Every cell gave up the same share
  const left = bedCells(sim.state, bed).reduce((a, c) => a + c.matrix.mass, 0) /
    bedCells(sim.state, bed).reduce((a, c) => a + c.matrix.initialMass!, 0);
  assert(left < 0.9999, `pebbles left the bed (${left})`);
  for (const { matrix } of bedCells(sim.state, bed)) {
    assertBetween(matrix.mass / matrix.initialMass! / left, 1 - 1e-6, 1 + 1e-6, `${matrix.id} drained with the rest`);
  }

  // Fifteen cells feed each shell. The core's heat reaches the solids once...
  const s = sim.state;
  const rates = new HeatGenerationRateOperator().computeRates(s);
  let toSolids = 0;
  for (const [id, r] of rates.thermalNodes) if (/^cb-1-(fuel|heap)/.test(id)) toSolids += r.dTemperature * nodeHeatCapacity(s.thermalNodes.get(id)!);
  const gamma = [...s.thermalNodes.values()].reduce((a, n) => a + (n.gammaShare ?? 0), 0);
  const n = s.neutronics;
  const decay = n.decayHeatPools!.reduce((a, q) => a + q, 0);
  assertBetween(toSolids / ((1 - gamma) * (n.power * (1 - DECAY_HEAT_TOTAL_FRACTION) + decay)), 0.985, 1.015, 'fuel heat deposited over produced');
  // ...and each shell's particles age at one particle's rate, not fifteen's
  const fp = new FissionProductReleaseOperator().computeRates(s);
  const filled = heapFuel().filter(x => x.mass > 2);
  assert(filled.length > 0, 'the heap holds pebbles');
  for (const x of filled) {
    const one = sicDamageRate(x.temperature, x.fissionProducts!.trisoKernel!);
    assertBetween(fp.thermalNodes.get(x.id)!.dTrisoDamage! / one, 1 - 1e-9, 1 + 1e-9, `${x.id} ageing rate`);
  }
});

report('Nodalized Core In A Plant');
