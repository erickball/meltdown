/**
 * What the player types into a component's dialog reaches the simulation.
 * Each of these was once stored on the component and then ignored, or
 * replaced by a fixed value on the way.
 *
 *   npx tsx scripts/test-design-inputs.ts
 */
import { test, assert, assertBetween, report, buildSimFromFile, buildSimFromPlantJson, run } from './lib/sim-harness';
import { condenserDuty } from '../src/simulation/operators/condenser';
import { applyScenarioAction } from '../src/simulation/scenario';
import { emptyGasComposition } from '../src/simulation/gas-properties';
import { pathExchange } from '../src/simulation';
import { ConstructionManager } from '../src/construction/construction-manager';
import { componentDefinitions } from '../src/construction/component-config';
import { createSimulationFromPlant } from '../src/simulation';
import { loadSpecFor, pumpMotorRatedW } from '../src/simulation/electrical-rules';
import { connectionFrictionPassages } from '../src/simulation/operators/connection-hydraulics';
import { applyScriptedBurst } from '../src/simulation/operators/burst-operator';
import { ROUGHNESS_COMMERCIAL_STEEL, passageFriction } from '../src/simulation/pipe-friction';
import { pebbleBedNusselt } from '../src/simulation/graphite';
import { solidSpecificHeat, solidThermalConductivity } from '../src/simulation/solid-properties';
import { deriveNeutronics } from '../src/simulation/lattice';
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
  const rated = loadSpecFor(p.part(id), new Map())!.ratedW;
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
  for (const [fuelMaterial, K, other] of [
    ['metal', 1405, {}], ['UO2', 2800, {}], ['metal', 913, { plutoniumPct: 100 }], ['UO2', 3320, { thoriumPct: 100 }],
  ] as const) {
    const p = plant();
    const rv = p.add('reactor-vessel');
    const core: Record<string, unknown> = {};
    for (const o of componentDefinitions['core'].options) if (o.type !== 'calculated') core[o.name] = o.default;
    const done = p.manager.addCoreToContainer(rv, { ...core, fuelMaterial, ...other });
    assert(done.success, `core refused: ${done.error}`);
    const built = p.build(), nodes = built.thermalNodes;
    const fuel = nodes.get(`${rv}-core-fuel`)!, melt = nodes.get(`${rv}-core-corium`)!;
    assert(Math.abs(fuel.meltingPoint! - K) < 0.5, `${fuelMaterial} fuel melts at ${fuel.meltingPoint} K`);
    assert(melt.meltingPoint === fuel.meltingPoint, `${fuelMaterial} melt freezes at ${melt.meltingPoint} K`);
    const pins = built.thermalConnections.find(c => c.rodConduction)!.rodConduction!;
    assert(pins.fuelMaterial === fuel.conductivityModel || JSON.stringify(pins.fuelMaterial) === JSON.stringify(fuel.conductivityModel), 'the pins conduct as other than what they are made of');
  }
});

test('a core is made of the fuel the dialog asks for', () => {
  const p = plant(), rv = p.add('reactor-vessel'), core: Record<string, unknown> = {};
  for (const o of componentDefinitions['core'].options) if (o.type !== 'calculated') core[o.name] = o.default;
  const fuelled = (fields: Record<string, unknown>) => {
    const done = p.manager.addCoreToContainer(rv, { ...core, ...fields });
    assert(done.success, `core refused: ${done.error}`);
    const built = p.build();
    return { n: built.neutronics, fuel: built.thermalNodes.get(`${rv}-core-fuel`)! };
  };
  const uranium = fuelled({});
  const mox = fuelled({ enrichmentPct: 0.25, plutoniumPct: 8 });
  assertBetween(mox.n.delayedNeutronFraction / uranium.n.delayedNeutronFraction, 0.45, 0.65, 'delayed neutrons, MOX over uranium');
  // 8% of 24% of it is Pu-240, at a million a second per kg
  assertBetween(mox.n.spontaneousFissionSource! / uranium.n.spontaneousFissionSource!, 2000, 3000, 'its own neutrons, MOX over uranium');
  const bred = fuelled({ enrichmentPct: 0, thoriumPct: 97, uranium233Pct: 3 });
  assertBetween(bred.n.delayedNeutronFraction, 0.0025, 0.0035, 'delayed neutrons from U-233');
  assertBetween(bred.fuel.mass / uranium.fuel.mass, 0.90, 0.93, 'mass of thorium oxide over uranium oxide');
  // ...and uranium again leaves nothing of it behind
  const again = fuelled({});
  assert(again.n.delayedNeutronFraction === uranium.n.delayedNeutronFraction && again.fuel.mass === uranium.fuel.mass, 'a core put back to uranium is not what it was');
  const refused = p.manager.addCoreToContainer(rv, { ...core, plutoniumPct: 60, thoriumPct: 50 });
  assert(!refused.success && /110%/.test(refused.error!), `60% plutonium and 50% thorium: ${refused.error}`);
});

test('pebbles are filled with the fuel asked for', () => {
  const tank = (fields: Record<string, unknown>) => {
    const p = plant(), rv = p.add('reactor-vessel'), core: Record<string, unknown> = {};
    for (const o of componentDefinitions['core'].options) if (o.type !== 'calculated') core[o.name] = o.default;
    const done = p.manager.addCoreToContainer(rv, { ...core, fuelForm: 'pebbles', pebbleCount: 100000, ...fields });
    assert(done.success, `core refused: ${done.error}`);
    return p.build();
  };
  const metalLeft = tank({ fuelMaterial: 'metal', enrichmentPct: 10 }), oxide = tank({ enrichmentPct: 10 });
  assert(metalLeft.neutronics.delayedNeutronFraction === oxide.neutronics.delayedNeutronFraction, 'kernels are oxide whatever the rods would have been');
  const bred = tank({ enrichmentPct: 0, uranium233Pct: 8, thoriumPct: 92 });
  assertBetween(bred.neutronics.delayedNeutronFraction, 0.0025, 0.0035, 'delayed neutrons from U-233 in pebbles');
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
    const pump = [...p.build().components.pumps.values()].find(x => !x.closedLoop)!;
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
  // (nor did anything once know of rings on a steel shell)
  const ringed = [0, 3].map(ringSpacing => {
    const p = plant(), id = p.add('building', { steelForm: 'plate', steelFraction: 1, wallThickness: 0.04, ringSpacing: 5 });
    p.manager.updateComponent(id, { ringSpacing });
    assert(p.part(id).ringSpacing === ringSpacing, 'ring spacing edit ignored');
    return estimatePlantComponentCost(p.part(id))!.total;
  });
  assert(ringed[1] > ringed[0], `rings cost nothing: ${ringed}`);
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

test('a core is cut up, and its rods divided, as the dialog says', () => {
  const p = plant(), rv = p.add('reactor-vessel'), core = `${rv}-core`;
  const put = (fields: Record<string, unknown>) => p.manager.addCoreToContainer(rv, coreFields({ diameter: 2.4, ...fields }));
  const rodBanks = [{ name: 'A', travel: [0, 0.6] }, { travel: [0.4, 1], rings: [0.25, 0.75] }];
  const done = put({ axialNodes: 3, radialRings: 2, rodBanks });
  assert(done.success, `core refused: ${done.error}`);
  const n = p.build().neutronics;
  assert(n.regions!.cells.length === 6, `${n.regions!.cells.length} parts`);
  assert(n.regions!.banks.length === 2 && n.regions!.banks[0].name === 'A', 'its banks');

  // Fields it is not given stay; another cut drops what was stated for the old one
  p.part(core).axialBounds = [0.2, 0.5];
  const { axialNodes: _, radialRings: __, rodBanks: ___, ...rest } = coreFields({ diameter: 2.4 });
  assert(p.manager.addCoreToContainer(rv, rest).success && p.part(core).axialNodes === 3 && p.part(core).rodBanks.length === 2 && p.part(core).axialBounds, 'kept');
  assert(put({ axialNodes: 4, radialRings: 2, rodBanks }).success && !p.part(core).axialBounds, 'bounds of three levels on four');

  // Banks that do not fit the rings, or with a field emptied, are refused and change nothing
  for (const bad of [[{ rings: [1] }], [{ share: 0.5 }, { share: 0.4 }], [{ stuckAt: null }], [{ travel: [null, 1] }]]) {
    const no = put({ axialNodes: 2, radialRings: 2, rodBanks: bad });
    assert(!no.success && no.error && p.part(core).axialNodes === 4, `${JSON.stringify(bad)} was taken`);
  }

  // A controller on a core that is cut up reads its bottom level: say so, and leave it a level to read
  p.state.components.set('pid', { id: 'pid', type: 'controller', label: 'Rods', sensor: { kind: 'node-temperature', targetId: core } } as never);
  assert(put({ axialNodes: 5, radialRings: 1 }).note?.startsWith('Rods now reads'), 'nothing said of the controller');
  p.part('pid').sensor.targetId = `${core}-z5`;
  assert(put({ axialNodes: 3, radialRings: 1 }).error?.startsWith('Rods reads'), 'its level was taken away');
  p.part('pid').sensor.targetId = core;

  assert(put({}).success && p.part(core).rodBanks === undefined && p.part(core).axialNodes === undefined, 'one piece again');
  assert(!p.build().neutronics.regions, 'simulated as one');
  const tank = p.add('tank', { height: 12, diameter: 4, volume: Math.PI * 4 * 12 }, 30);
  assert(!p.manager.addCoreToContainer(tank, coreFields({ diameter: 3, height: 4, axialNodes: 2 })).success, 'a core in a tank cannot be cut');
});

/** A core of the given fields in a tank of water, built. */
function coreIn(core: Record<string, unknown>) {
  const p = plant();
  const id = p.add('tank', { height: 12, diameter: 4, volume: Math.PI * 4 * 12, initialLevel: 100 });
  assert(p.manager.addCoreToContainer(id, coreFields({ diameter: 3, height: 4, ...core })).success, 'core refused');
  return { id, p, state: p.build() };
}

test('a core asked to start shut down does', () => {
  const { id, p, state } = coreIn({ startCritical: false, initialRodPosition: 0 });
  const n = state.neutronics;
  assert(n.reactivity < 0, `reactivity ${n.reactivity}`);
  assertBetween(n.power, 1e-3, 1e4, 'W of fission, from its source');
  assert(n.decayHeatPools!.every(q => q === 0), 'it has run at no power, so it has no decay heat');
  assert(state.thermalNodes.get(`${id}-fuel`)!.temperature === p.part(id).fluid.temperature, 'its fuel stands at the water\'s temperature');
  // and stays there
  const sim = buildSimFromPlantJson({ components: [...p.state.components], connections: [] } as never);
  const before = sim.state.neutronics.power;
  run(sim, 5, 0.5);
  assertBetween(sim.state.neutronics.power / before, 0.9, 1.1, 'power after 5 s over power at the start');
  assert(coreIn({}).state.neutronics.power === coreIn({}).state.neutronics.nominalPower, 'one started critical is at full power');
});

test('fuel takes up room in the vessel that holds it', () => {
  const { id, p, state } = coreIn({});
  const rods = p.part(id).actualFuelRodCount * Math.PI * 0.00475 ** 2 * 4;
  assertBetween((Math.PI * 4 * 12 - state.flowNodes.get(id)!.volume) / rods, 0.999, 1.001, 'water displaced over rods');
  const bed = coreIn({ fuelForm: 'pebbles', pebbleDiameter: 60, pebbleCount: 100000, reflectorThickness: 0.5 });
  const pebbles = 1e5 * Math.PI / 6 * 0.06 ** 3, reflector = Math.PI * (2 * 2 - 1.5 * 1.5) * 4;
  assertBetween((Math.PI * 4 * 12 - bed.state.flowNodes.get(bed.id)!.volume) / (pebbles + reflector), 0.999, 1.001, 'over pebbles and reflector');
});

test('graphite makes for long-lived neutrons, and leaves little for the coolant to feed back', () => {
  const water = coreIn({}).state.neutronics;
  const pebbles = coreIn({ fuelForm: 'pebbles', pebbleDiameter: 60, pebbleCount: 100000, enrichmentPct: 8.5 }).state.neutronics;
  assertBetween(water.promptNeutronLifetime, 1e-5, 4e-5, 's in water');
  assertBetween(pebbles.promptNeutronLifetime, 1e-4, 2e-3, 's in graphite');
  // (that bed stands in water; the same one in gas)
  const dry = deriveNeutronics({ ...pebbles.latticeParams!, refModeratorDensity: 0.05 }).coolantTempCoeff;
  assert(Math.abs(dry) < 0.05 * Math.abs(water.coolantTempCoeff), `warmer coolant: ${dry} /K in gas, ${water.coolantTempCoeff} in water`);
});

test("a pebble bed resists and cools as the KTA rules' beds do", () => {
  // Xe-100 at its design flow: 78.6 kg/s of helium at 750 K and 60 bar, 2.4 m across
  const G = 78.6 / (Math.PI * 1.2 ** 2), mu = 3.8e-5, d = 0.06, rho = 3.85;
  const bed = [{ length: 8.9, flowArea: Math.PI * 1.2 ** 2, hydraulicDiameter: d, pebbleDiameter: d }];
  const dP = (w: number) => passageFriction(bed, w, rho, mu);
  const e = 0.39, Re = G * d / mu, ReB = Re / (1 - e);
  const psi = 320 / ReB + 6 / ReB ** 0.1;
  assertBetween(dP(78.6).dP / (psi * (1 - e) / e ** 3 * 8.9 / d * G * G / (2 * rho)), 0.99, 1.01, 'pressure drop over KTA 3102.3');
  const at = dP(78.6);
  assertBetween((dP(79).dP - dP(78.2).dP) / 0.8 / at.slope, 0.999, 1.001, 'its slope');
  assertBetween(dP(2e-4).dP / dP(1e-4).dP, 1.99, 2.01, 'creeping flow: twice the flow, twice the drop');
  // 200 MW through the surface of 220,000 pebbles: a film of a few tens of kelvin
  const film = 200e6 / (220000 * Math.PI * d * d) / (pebbleBedNusselt(Re, 0.66) * 0.3 / d);
  assertBetween(film, 15, 40, 'K between pebble and helium at full power');
});

test('cold gas over a hot pebble bed cannot sink through it as through an open hole', () => {
  const sim = buildSimFromFile('src/presets/xe100.json');
  const line = sim.state.flowConnections.find(c => c.fromNodeId === 'rv-1' && c.toNodeId === 'cb-1')!;
  line.massFlowRate = 0;
  const flow = (c: typeof line) => pathExchange(sim.state, c)!.volumeFlow;
  const packed = flow(line), open = flow({ ...line, frictionPassages: [] });
  assertBetween(packed / open, 0.01, 0.3, `${packed} m3/s through the bed over ${open} without it`);
});

test("a core's rods resist the flow through them once, and a hole in the barrel carries its part", () => {
  const { state } = buildSimFromFile('src/presets/pwr.json'), core = state.flowNodes.get('cb-1')!;
  const among = (id: string) => state.flowConnections.find(c => c.id === id)!.frictionPassages!.filter(p => p.amongRods);
  const halves = [...among('flow-rv-1-cb-1'), ...among('flow-cb-1-pipe-cb-1-hx-1')];
  // 38,000 rods of 9.5 mm in 3.1 m, 3.66 m long: 4.85 m2 between them, 17 mm across
  const A = Math.PI * 1.55 ** 2 - 38000 * Math.PI * 0.0095 ** 2 / 4, D = 4 * A / (38000 * Math.PI * 0.0095 + Math.PI * 3.1);
  const dP = (passages: typeof halves, w: number, rho: number, mu: number) => passageFriction(passages, w, rho, mu).dP;
  const v = 4500 / 720 / A, f = 0.184 * (720 * v * D / 9e-5) ** -0.2;   // (McAdams, smooth)
  assertBetween(dP(halves, 4500, 720, 9e-5) / (f * 3.66 / D * 720 * v * v / 2), 0.93, 1.1, 'over the pressure drop by McAdams, water at power');
  // Steam creeping up: twice the flow, twice the drop
  assertBetween(dP(halves, 0.2, 2, 2.5e-5) / dP(halves, 0.1, 2, 2.5e-5), 1.99, 2.01, 'laminar');
  const hole = (elevation: number) => {
    applyScriptedBurst(state, 'cb-1', { area: 0.5, elevation });
    return state.flowConnections.find(c => c.id === 'break-cb-1')!.frictionPassages;
  };
  const { bottom, top } = core.fuelPassage!;
  assertBetween(hole(top + 2)![0].length, 1.829, 1.831, 'm of rods below a hole over the core');
  assertBetween(hole(bottom + 2.745)![0].length, 0.914, 0.916, 'm, half way up the upper half');
  assert(hole((bottom + top) / 2) === undefined, 'a hole at the middle has the lines carry all of it');
});

test('a condenser stops condensing when its cooling water pumps do, and comes back with them', () => {
  const sim = buildSimFromFile('src/presets/pwr.json');
  const shell = () => sim.state.flowNodes.get('condenser-1')!, duty = () => condenserDuty(shell(), sim.state);
  run(sim, 5, 0.5);
  const before = duty(), pressure = shell().fluid.pressure;
  assert(before > 1e8, `${before} W at power`);
  applyScenarioAction(sim.state, { kind: 'pump', id: 'condenser-1', running: false });
  run(sim, 2, 0.5);
  assertBetween(sim.state.components.pumps.get('condenser-1')!.effectiveSpeed, 0.2, 0.9, 'speed 2 s into the coastdown');
  run(sim, 58, 0.5);
  assert(shell().fluid.pressure > 3 * pressure, `${shell().fluid.pressure} Pa in the shell, from ${pressure}`);
  sim.state.components.pumps.get('condenser-1')!.effectiveSpeed = 0;
  assert(duty() === 0, 'no water, no duty');
  applyScenarioAction(sim.state, { kind: 'pump', id: 'condenser-1', running: true, speed: 1 });
  run(sim, 12, 0.5);
  assert(duty() > before, 'hotter steam against the full flow again');
});

test('air in a condenser gets in the way of its steam, smoothly', () => {
  const sim = buildSimFromFile('src/presets/pwr.json');
  run(sim, 2, 0.5);   // steam flowing
  const node = sim.state.flowNodes.get('condenser-1')!, clean = condenserDuty(node, sim.state);
  const steam = node.fluid.mass * node.fluid.quality / 0.018015;
  // The same steam at the same temperature, with gas making up this share of the moles
  const share = (y: number, gas: 'N2' | 'H2') => condenserDuty({ ...node, fluid: { ...node.fluid,
    ncg: { ...emptyGasComposition(), [gas]: steam * y / (1 - y) }, pressure: node.fluid.pressure / (1 - y) } }, sim.state) / clean;
  assertBetween(share(1e-6, 'N2'), 0.9999, 1, 'a trace of air');
  let last = 1;
  for (const y of [0.01, 0.1, 0.3, 0.5, 0.8, 0.95]) {
    const now = share(y, 'N2');
    assert(now < last, `more air, less duty: ${now} at ${y}, ${last} before`);
    assert(share(y, 'H2') > now, 'steam diffuses through hydrogen faster than through air');
    last = now;
  }
  assert(last < 0.1, `${last} of its duty in 95% air`);
});

report('Design inputs');
