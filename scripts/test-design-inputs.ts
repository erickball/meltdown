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
import { readComponentOption } from '../src/construction/component-properties';
import { isentropicEnthalpy, stateAtPh } from '../src/simulation/turbine-expansion';
import { baumannFactor } from '../src/simulation/turbine-efficiency';
import { saturatedVaporDensity, saturatedVaporEnergy, saturationTemperature } from '../src/simulation/water-properties';
import { buildScene3D } from '../src/render/scene3d/scene-model';
import { estimatePlantComponentCost } from '../src/construction/cost-estimation';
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

/** The core dialog's defaults with the fields given. */
function coreFields(fields: Record<string, unknown> = {}): Record<string, unknown> {
  const core: Record<string, unknown> = {};
  for (const o of componentDefinitions['core'].options) if (o.type !== 'calculated') core[o.name] = o.default;
  return { ...core, ...fields };
}

test('a core narrower than its barrel is simulated at its own diameter', () => {
  const p = plant();
  const rv = p.add('reactor-vessel');
  const done = p.manager.addCoreToContainer(rv, coreFields({ diameter: 2.4 }));
  assert(done.success, `core refused: ${done.error}`);
  const barrel = p.part(p.part(rv).coreBarrelId);
  const rods = barrel.actualFuelRodCount as number, rodArea = Math.PI * 0.0095 ** 2 / 4;
  const state = p.build();
  const passage = state.convectionConnections.find(c => c.thermalNodeId === `${barrel.id}-clad`)!.flowPassageArea!;
  const free = Math.PI * 1.2 ** 2 - rods * rodArea;
  assertBetween(passage, free * 0.9999, free * 1.0001, 'flow area among the rods (m2)');
  const lattice = state.neutronics.latticeParams;
  assert(lattice?.coreDiameter === 2.4, `the lattice has a ${lattice?.coreDiameter} m core`);
});

test('a core in a tank has the height entered, and editing it leaves the tank alone', () => {
  const p = plant();
  const tank = p.add('tank', { height: 12, diameter: 4, volume: Math.PI * 4 * 12 });
  const put = p.manager.addCoreToContainer(tank, coreFields({ diameter: 3, height: 3.5, coreBottomElevation: 1, enrichmentPct: 4 }));
  assert(put.success, `core refused: ${put.error}`);
  const rods = () => p.build().convectionConnections.find(c => c.thermalNodeId === `${tank}-clad`)!;
  assert(rods().tubeHeight === 3.5 && rods().tubeBottomElevation === 1, `rods ${rods().tubeHeight} m tall from ${rods().tubeBottomElevation} m`);

  const c = p.part(tank), bore = c.innerDiameter, before = c.actualFuelRodCount;
  assert(readComponentOption('height', c, 0) === 3.5 && readComponentOption('diameter', c, 0) === 3, 'the dialog must show the core');
  assert(p.manager.updateComponent(tank, coreFields({ diameter: 2, height: 3, coreBottomElevation: 1 })), 'edit refused');
  assert(c.innerDiameter === bore && c.height === 12, `the tank became ${c.innerDiameter} x ${c.height} m`);
  assertBetween(c.actualFuelRodCount / before, 4 / 9 - 1e-3, 4 / 9 + 1e-3, 'rods after over before');
  assert(rods().tubeHeight === 3, 'the shorter rods must be simulated');
  assert(!p.manager.addCoreToContainer(tank, coreFields({ diameter: 3, height: 11.6 })).success, 'a core taller than the tank must be refused');
});

test('a pebble bed narrower than its barrel keeps its reflector around itself', () => {
  const p = plant();
  const rv = p.add('reactor-vessel', { innerDiameter: 6.5, barrelDiameter: 5, barrelThickness: 0.05, height: 14 });
  const count = Math.round(0.6 * Math.PI * 1.5 ** 2 * 5 / (Math.PI / 6 * 0.06 ** 3));
  const done = p.manager.addCoreToContainer(rv, coreFields({ fuelForm: 'pebbles', diameter: 3, height: 5, pebbleCount: count, reflectorThickness: 0.8 }));
  assert(done.success, `core refused: ${done.error}`);
  const barrel = p.part(p.part(rv).coreBarrelId);
  const state = p.build(), node = state.flowNodes.get(barrel.id)!;
  const solid = Math.PI * 5 * (0.6 * 1.5 ** 2 + 2.3 ** 2 - 1.5 ** 2);
  assertBetween(node.volume, barrel.volume - solid - 0.01, barrel.volume - solid + 0.01, 'coolant in the barrel (m3)');
  const wall = state.thermalNodes.get(`${barrel.id}-wall`)!;
  const area = Math.PI * barrel.innerDiameter * barrel.height;
  assertBetween(wall.surfaceArea, area * 0.99, area * 1.01, 'the barrel is the size entered (m2)');
});

test('a turbine makes its rated power on its rated steam', () => {
  for (const [ratedPower, inlet, bleed] of [[1000, 60, 0], [300, 150, 10]]) {
    const p = plant();
    const fields = { ratedPower, inletPressure: inlet, exhaustPressure: 0.05, extraction1Pressure: bleed };
    const id = p.add('turbine-generator', fields);
    const t = p.part(id);
    // Independently: down the casing in even steps, at the mean of the ends
    let P = inlet * 1e5;
    const T = saturationTemperature(P);
    let steam = stateAtPh(P, saturatedVaporEnergy(T) + P / saturatedVaporDensity(T)), work = 0;
    for (const end of [...(bleed ? [bleed * 1e5] : []), 5000]) {
      const drop = steam.h - isentropicEnthalpy(P, steam.h, end);
      const wet = (s: typeof steam) => s.phase === 'two-phase' ? 1 - s.quality : 0;
      let out = steam;
      for (let i = 0, eta = 0.85; i < 30; i++) {
        out = stateAtPh(end, steam.h - eta * drop);
        eta = 0.85 * baumannFactor((wet(steam) + wet(out)) / 2);
      }
      work += steam.h - out.h; steam = out; P = end;
    }
    const MW = t.ratedSteamFlow * work * 0.98 / 1e6;
    assertBetween(MW, ratedPower * 0.995, ratedPower * 1.005, `electrical MW from ${t.ratedSteamFlow.toFixed(0)} kg/s`);
  }
});

test("a turbine's rated flow follows an edit to its duty and nothing else", () => {
  const p = plant();
  const id = p.add('turbine-generator', { ratedPower: 500 }), t = p.part(id);
  t.ratedSteamFlow = 777;   // a design that states its own
  p.manager.updateComponent(id, { name: 'Renamed', ratedPower: 500, turbineEfficiency: 85, exhaustPressure: 0.05 });
  assert(t.ratedSteamFlow === 777, `renaming it re-rated it to ${t.ratedSteamFlow}`);
  p.manager.updateComponent(id, { ratedPower: 1000 });
  const fresh = p.part(p.add('turbine-generator', { ratedPower: 1000 }, 60)).ratedSteamFlow;
  assertBetween(t.ratedSteamFlow / fresh, 1 - 1e-9, 1 + 1e-9, 'edited over newly placed');
});

test('without a baffle, flow slips past a narrow core, and only past a narrow one', () => {
  const passage = (diameter: number, coreBaffle?: boolean) => {
    const p = plant(), rv = p.add('reactor-vessel');
    const done = p.manager.addCoreToContainer(rv, coreFields({ diameter, ...(coreBaffle === undefined ? {} : { coreBaffle }) }));
    assert(done.success, `core refused: ${done.error}`);
    return p.build().convectionConnections.find(c => c.thermalNodeId.endsWith('-clad'))!.flowPassageArea!;
  };
  assert(passage(2.4) === passage(2.4, true), 'a baffle must be the default');
  const open = passage(2.4, false), gap = Math.PI / 4 * (3.35 ** 2 - 2.4 ** 2);
  // The gap's water goes faster than the bundle's, but not many times faster
  assertBetween(open - passage(2.4), gap, 3 * gap, 'extra area the flow has (m2)');
  assert(passage(3.35, false) === passage(3.35, true), 'a core that fills its barrel has no gap');
});

test('the 3D view draws the fuel where and as wide as it is simulated', () => {
  const p = plant();
  const rv = p.add('reactor-vessel'), tank = p.add('tank', { height: 12, diameter: 4, volume: Math.PI * 4 * 12 }, 20);
  for (const id of [rv, tank]) assert(p.manager.addCoreToContainer(id, coreFields({ diameter: 2.4, height: 3 })).success, 'core refused');
  const parts = buildScene3D(p.state).parts;
  for (const id of [p.part(rv).coreBarrelId, tank]) {
    const fuel = parts.find(q => q.id === `${id}:fuel`);
    assert(fuel?.shape === 'cylinder' && fuel.radius === 1.2 && fuel.length === 3, `${id}: fuel drawn as ${JSON.stringify(fuel)}`);
  }
});

test('a core costs about the same in a tank as in a reactor vessel', () => {
  const p = plant();
  const rv = p.add('reactor-vessel'), tank = p.add('tank', { nqa1: true, height: 12, diameter: 4, volume: Math.PI * 4 * 12 }, 20);
  for (const id of [rv, tank]) assert(p.manager.addCoreToContainer(id, coreFields({ diameter: 2.4 })).success, 'core refused');
  const cost = (id: string) => estimatePlantComponentCost(p.part(id))!.total;
  assertBetween(cost(tank) / cost(p.part(rv).coreBarrelId), 0.99, 1.01, 'cost in the tank over cost in the vessel');
});

test("a condenser's tubes are sized at its design pressure, not at whatever it is running at", () => {
  const p = plant();
  const id = p.add('condenser');
  const UA = () => p.build().flowNodes.get(id)!.condenserUA!;
  const built = UA();
  // Edited part-way through a run, with the shell off its design point
  p.part(id).fluid.pressure = 10000;
  assert(p.manager.updateComponent(id, { name: 'C', operatingPressure: readComponentOption('operatingPressure', p.part(id), 0) as number }), 'edit refused');
  assert(UA() === built, `UA went from ${built} to ${UA()}`);
  assert(p.part(id).fluid.pressure === 10000, 'renaming it must not reset the shell pressure');
  // Asked for a higher shell pressure, it needs less surface and starts there
  p.manager.updateComponent(id, { operatingPressure: 0.2 });
  assert(UA() < 0.6 * built, `UA ${UA()} at 0.2 bar`);
  assert(p.part(id).fluid.pressure === 20000, 'it must start at the pressure asked for');
});

test('a condensate pump can clear the steam its condenser makes', () => {
  for (const MW of [150, 2000]) {
    const p = plant();
    p.add('condenser', { coolingCapacity: MW });
    const pump = [...p.build().components.pumps.values()][0];
    assertBetween(pump.ratedFlow * 2.42 / MW, 1, 1.2, `${MW} MW: pump flow over steam made`);
    assert(pump.speed === 1, `set to ${pump.speed} of its rated speed`);
  }
});

test('editing a steam-driven pump re-rates its turbine, renaming it does not', () => {
  const p = plant();
  const id = p.add('turbine-driven-pump'), at = p.part(id).ratedSteamFlow;
  p.build();
  p.part(id).inletFluid.pressure = 2e5;   // tripped
  const shown = readComponentOption('inletPressure', p.part(id), 0) as number;
  assert(shown === 60, `the dialog shows ${shown} bar`);
  p.manager.updateComponent(id, { name: 'P', inletPressure: shown });
  assert(p.part(id).ratedSteamFlow === at && p.part(id).inletFluid.pressure === 2e5, 'renaming changed it');
  p.manager.updateComponent(id, { ratedHead: 1000 });
  assertBetween(p.part(id).ratedSteamFlow / at, 1.999, 2.001, 'steam for twice the head');
});

test('a bigger turbine can open a bigger break', () => {
  const area = (MW: number) => { const p = plant(); const id = p.add('turbine-generator', { ratedPower: MW }); return p.build().flowNodes.get(id)!.flowArea; };
  assert(area(1000) > 2 * area(100), `${area(100)} and ${area(1000)} m2`);
});

test("a building's basemat is as thick as asked, and priced so", () => {
  const cost = [2, 6].map(basematThickness => {
    const p = plant();
    const id = p.add('building', { basematThickness });
    assert(p.part(id).basematThickness === basematThickness, 'not stored');
    p.manager.updateComponent(id, { basematThickness: 5 });
    assert(p.part(id).basematThickness === 5, 'edit ignored');
    return estimatePlantComponentCost({ ...p.part(id), basematThickness })!.total;
  });
  assert(cost[1] > cost[0], 'a thicker one must cost more');
});

report('Design inputs');
