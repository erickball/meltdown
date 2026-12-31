/**
 * What the player types into a component's dialog reaches the simulation.
 * Each of these was once stored on the component and then ignored, or
 * replaced by a fixed value on the way.
 *
 *   npx tsx scripts/test-design-inputs.ts
 */
import { test, assert, assertBetween, report } from './lib/sim-harness';
import { ConstructionManager } from '../src/construction/construction-manager';
import { componentDefinitions } from '../src/construction/component-config';
import { createSimulationFromPlant } from '../src/simulation';
import { loadSpecFor, pumpMotorRatedW } from '../src/simulation/electrical-rules';
import { connectionFrictionPassages } from '../src/simulation/operators/connection-hydraulics';
import { ROUGHNESS_COMMERCIAL_STEEL } from '../src/simulation/pipe-friction';
import { solidSpecificHeat, solidThermalConductivity } from '../src/simulation/solid-properties';
import type { PlantState } from '../src/types';

function plant() {
  const state = { components: new Map(), connections: [] } as unknown as PlantState;
  const manager = new ConstructionManager(state);
  /** Built as the dialog would, from its defaults and the fields given. */
  const add = (type: string, fields: Record<string, unknown> = {}, x = 0): string => {
    const properties: Record<string, unknown> = {};
    for (const o of componentDefinitions[type].options) {
      if (o.type !== 'calculated') properties[o.name] = o.default;
    }
    const id = manager.createComponent({ type, position: { x, y: 0 }, properties: { ...properties, ...fields } } as never);
    assert(id, `could not build a ${type}`);
    return id;
  };
  return { state, manager, add, part: (id: string) => state.components.get(id) as any, build: () => createSimulationFromPlant(state) };
}

test("a pump's efficiency sets its shaft losses and its motor", () => {
  const p = plant();
  const id = p.add('pump', { efficiency: 60, ratedFlow: 1000, ratedHead: 100 });
  assert(p.build().components.pumps.get(id)!.efficiency === 0.6, 'the simulated pump must have the efficiency entered');
  const rated = loadSpecFor(p.part(id))!.ratedW;
  assertBetween(rated / pumpMotorRatedW(1000, 100), 0.85 / 0.6 - 1e-9, 0.85 / 0.6 + 1e-9, 'motor rating over the default pump\'s');
});

test("a pipe's roughness reaches the lines that run through it", () => {
  for (const roughness of [undefined, 0.001]) {
    const p = plant();
    const tank = p.add('tank'), pipe = p.add('pipe', roughness ? { roughness } : {}, 10);
    p.state.connections.push({
      fromComponentId: tank, fromPortId: p.part(tank).ports[0].id, toComponentId: pipe, toPortId: p.part(pipe).ports[0].id,
    } as never);
    const line = p.build().flowConnections.find(c => c.toNodeId === pipe)!;
    const got = connectionFrictionPassages(line)[0].roughness;
    assert(got === (roughness ?? ROUGHNESS_COMMERCIAL_STEEL), `entered ${roughness}, the line has ${got}`);
  }
});

test('metal fuel melts as metal, oxide as oxide, and so do their melts', () => {
  for (const [fuelMaterial, K] of [['metal', 1405], ['UO2', 2800]] as const) {
    const p = plant();
    const rv = p.add('reactor-vessel');
    const core: Record<string, unknown> = {};
    for (const o of componentDefinitions['core'].options) if (o.type !== 'calculated') core[o.name] = o.default;
    const done = p.manager.addCoreToContainer(rv, { ...core, fuelMaterial });
    assert(done.success, `core refused: ${done.error}`);
    const nodes = p.build().thermalNodes;
    const fuel = nodes.get(`${rv}-core-fuel`)!, melt = nodes.get(`${rv}-core-corium`)!;
    assert(fuel.meltingPoint === K, `${fuelMaterial} fuel melts at ${fuel.meltingPoint} K`);
    assert(melt.meltingPoint === K, `${fuelMaterial} melt freezes at ${melt.meltingPoint} K`);
  }
});

test('a wall has the heat capacity and conductivity of the steel picked for it', () => {
  for (const [material, steel] of [['low-alloy-steel', 'carbon-steel'], ['stainless-304', 'stainless-steel'], ['alloy-800h', 'stainless-steel']] as const) {
    const p = plant();
    const tank = p.add('tank', { material }), hx = p.add('heat-exchanger', { material }, 20), rv = p.add('reactor-vessel', { material }, 40);
    const nodes = p.build().thermalNodes;
    for (const id of [`${tank}-wall`, `${hx}-wall`, `${rv}-wall`]) {
      const wall = nodes.get(id)!;
      assert(wall.specificHeatModel === steel && wall.conductivityModel === steel, `${id} of ${material} is ${wall.specificHeatModel}`);
    }
  }
  // (what it is for: k differs 3.5-fold cold, and only carbon steel has the peak near 740 C)
  assert(solidThermalConductivity('carbon-steel', 300) > 3 * solidThermalConductivity('stainless-steel', 300), 'k must differ');
  assert(solidSpecificHeat('carbon-steel', 1010) > 2 * solidSpecificHeat('stainless-steel', 1010), 'cp must differ');
});

test('zero is a value: a shut governor and a pressurizer on the ground', () => {
  const p = plant();
  assert(p.part(p.add('turbine-generator', { governorValve: 0 })).governorValve === 0, 'governor must start shut');
  assert(p.part(p.add('turbine-driven-pump', { governorValve: 0 }, 40)).governorValve === 0, 'pump turbine governor must start shut');
  assert(p.part(p.add('pressurizer', { elevation: 0 }, 80)).elevation === 0, 'pressurizer must stand on the ground');
});

const liquidShare = (n: { volume: number; fluid: { mass: number } }, rhoF: number, rhoG: number) =>
  (n.fluid.mass / n.volume - rhoG) / (rhoF - rhoG);

test('the core region is filled to the vessel\'s level', () => {
  const p = plant();
  const rv = p.add('reactor-vessel', { initialLevel: 90, initialPressure: 1 });
  const node = p.build().flowNodes.get(`${rv}-core`)!;
  assertBetween(liquidShare(node, 958.6, 0.59), 0.899, 0.901, 'liquid share of the core region at 1 bar');
});

test("a vessel edit reaches the core region, and only what was edited", () => {
  const p = plant();
  const rv = p.add('reactor-vessel');
  const core = p.part(`${rv}-core`), bottom = core.elevation - p.part(rv).elevation;
  // As a plant paused mid-run leaves it: the core at its own temperature
  core.fluid.temperature = 590;
  const fields = { initialPressure: p.part(rv).fluid.pressure / 1e5, initialTemperature: p.part(rv).fluid.temperature - 273.15, initialLevel: 100 };

  p.manager.updateComponent(rv, { ...fields, name: 'renamed' });
  assert(core.fluid.temperature === 590 && core.fluid.phase === 'liquid', 'an edit to the name must leave the core alone');

  p.manager.updateComponent(rv, { ...fields, initialPressure: 70, initialLevel: 60, elevation: 10, initialNcg: { N2: 2 } });
  assertBetween(core.elevation, 10 + bottom - 1e-9, 10 + bottom + 1e-9, 'core elevation (m)');
  assert(core.initialNcg.N2 === 2, 'gas must reach the core');
  const nodes = p.build().flowNodes, vessel = nodes.get(rv)!, node = nodes.get(`${rv}-core`)!;
  assertBetween(node.fluid.pressure / vessel.fluid.pressure, 0.999, 1.001, 'core over vessel pressure');
  assertBetween(liquidShare(node, 739.7, 36.5), 0.595, 0.605, 'liquid share of the core region at 70 bar');
});

report('Design inputs');
