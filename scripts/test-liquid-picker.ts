// The liquid picker in the builder: one part of a circuit changes all of it,
// unlike circuits are not joined, and what is built runs.
//
// Run: npx tsx scripts/test-liquid-picker.ts
import { readFileSync } from 'fs';
import { deserializePlantDesign } from '../src/simulation/serialization';
import { assert, assertBetween, buildSim, report, run, test } from './lib/sim-harness';
import { componentDefinitions } from '../src/construction/component-config';
import { ConstructionManager } from '../src/construction/construction-manager';
import { coolantOf, COOLANTS } from '../src/simulation/coolant';
import { portCoolant } from '../src/simulation/plant-coolants';
import { writeSimulationStateToPlant } from '../src/simulation/resume';
import { getFluidColor, getTwoPhaseColors } from '../src/render/colors';
import { createSimulationFromPlant } from '../src/simulation/factory';
import type { PlantState } from '../src/types';

function builder() {
  const plant: PlantState = { components: new Map(), connections: [], simTime: 0, simSpeed: 1, isPaused: true };
  const m = new ConstructionManager(plant);
  const put = (type: string, x: number, props: Record<string, unknown> = {}): string => {
    const all = Object.fromEntries(componentDefinitions[type].options.filter(o => o.type !== 'calculated').map(o => [o.name, o.default]));
    const id = m.createComponent({ type, name: type, position: { x, y: 0 }, properties: { ...all, ...props } } as never);
    assert(id, `${type} was not built: ${m.takeRefusal()}`);
    return id as string;
  };
  const pipe = (a: string, b: string, zA = 0.3, zB = 0.3): boolean => m.createConnectionWithPipe(a, b, 0.05, 8, zA, zB);
  return { plant, m, put, pipe };
}

/** A part-full tank and a pump round it, through the tubes of an exchanger. */
function saltLoop(coolant: string) {
  const b = builder(), C = COOLANTS[coolant], T = Math.round(C.freezes - 273.15 + 150);
  const tank = b.put('tank', 0, { coolant, initialTemperature: T, initialPressure: 3, volume: 20, diameter: 2.52, pressureRating: 60 });
  const pump = b.put('pump', 12, { coolant, ratedFlow: 0.05 * C.densest, ratedHead: 15 });
  const hx = b.put('heat-exchanger', 24, { tubeCoolant: coolant, tubeCount: 400 });
  assert(b.pipe(`${tank}-right`, `${pump}-inlet`), `tank to pump: ${b.m.takeRefusal()}`);
  const ports = b.plant.components.get(hx)!.ports.filter(p => p.id.includes('tube')).map(p => p.id);
  assert(b.pipe(`${pump}-outlet`, ports[0], 0.3, 0.5), `pump to exchanger: ${b.m.takeRefusal()}`);
  assert(b.pipe(ports[1], `${tank}-left`, 0.5, 0.5), `exchanger to tank: ${b.m.takeRefusal()}`);
  return { ...b, tank, pump, hx, T: T + 273.15 };
}

for (const id of Object.keys(COOLANTS).filter(c => c !== 'water')) {
  test(`${id}: a loop built from the dialogs runs, and comes back from being written out`, () => {
    const b = saltLoop(id);
    const sim = buildSim([...b.plant.components], b.plant.connections);
    for (const n of sim.state.flowNodes.values()) {
      const salt = !n.isBoundary && n.id !== `${b.hx}-shell`;
      assert(coolantOf(n).id === (salt ? id : 'water'), `${n.id} holds ${coolantOf(n).name}`);
      if (salt) assertBetween(n.fluid.temperature, b.T - 1, b.T + 1, `${n.id} starts at the tank's temperature`);
      if (salt) assertBetween(n.fluid.pressure, 2.9e5, 3.1e5, `${n.id} starts at the tank's pressure`);
    }
    run(sim, 5, 0.25);
    writeSimulationStateToPlant(sim.state, b.plant);
    const again = createSimulationFromPlant(b.plant);
    for (const [nid, n] of sim.state.flowNodes) {
      if (n.isBoundary) continue;
      const m = again.flowNodes.get(nid)!;
      assert(m.fluid.coolant === n.fluid.coolant, `${nid} came back as ${m.fluid.coolant}`);
      // (a pump told to match what is upstream does so again)
      if (n.fluid.coolant && nid !== b.pump) assertBetween(m.fluid.pressure - n.fluid.pressure, -1e4, 1e4, `pressure of ${nid}`);
      if (n.fluid.coolant) assertBetween(m.fluid.mass / n.fluid.mass, 0.999, 1.001, `mass of ${nid}`);
    }
  });
}

test('changing one part changes its circuit, and only its side of an exchanger', () => {
  const b = saltLoop('nitrate');
  assert(b.m.updateComponent(b.tank, { coolant: 'lead', initialTemperature: 420, initialPressure: 2 }), `refused: ${b.m.takeRefusal()}`);
  for (const c of b.plant.components.values()) {
    assert(portCoolant(c, 'tube') === 'lead', `${c.id} holds ${portCoolant(c, 'tube')}`);
  }
  assert(portCoolant(b.plant.components.get(b.hx)!, 'shell') === undefined, 'the shell changed too');
  buildSim([...b.plant.components], b.plant.connections);
  assert(b.m.updateComponent(b.hx, { tubeCoolant: 'water' }), `refused: ${b.m.takeRefusal()}`);
  assert([...b.plant.components.values()].every(c => portCoolant(c, 'tube') === undefined), 'not all water again');
  buildSim([...b.plant.components], b.plant.connections);
});

test('a reactor vessel filled with FLiBe takes a core of pebbles, and not one of rods', () => {
  const b = builder(), rest = (type: string): Record<string, unknown> =>
    Object.fromEntries(componentDefinitions[type].options.filter(o => o.type !== 'calculated').map(o => [o.name, o.default]));
  const rv = b.put('reactor-vessel', 0, { coolant: 'flibe', initialTemperature: 560, initialPressure: 2, initialLevel: 92, pressureRating: 10,
    innerDiameter: 3.1, height: 6, barrelDiameter: 2.6, barrelTopGap: 1, barrelBottomGap: 0.5 });
  const core = { ...rest('core'), diameter: 1.9, height: 2.6, thermalPower: 35, pebbleDiameter: 40, pebbleCount: 134000, heavyMetalPerPebble: 1.5,
    enrichmentPct: 19.75, startCritical: true };
  const rods = b.m.addCoreToContainer(rv, { ...core, fuelForm: 'rods' });
  assert(!rods.success && /among fuel rods it has to be/.test(rods.error ?? ''), `rods: ${rods.error}`);
  const pebbles = b.m.addCoreToContainer(rv, { ...core, fuelForm: 'pebbles' });
  assert(pebbles.success, `pebbles: ${pebbles.error}`);
  const sim = buildSim([...b.plant.components], b.plant.connections);
  const cells = [...sim.state.flowNodes.values()].filter(n => n.fluid.coolant === 'flibe');
  assert(cells.length === 2, `${cells.map(n => n.id)} hold salt`);
  for (const n of cells) assertBetween(n.fluid.mass / coolantOf(n).saturatedLiquidDensity(n.fluid.temperature) / n.volume, 0.91, 0.93, `${n.id} starts as full as the dialog says`);
  run(sim, 5, 0.25);
  assert(!b.m.updateComponent(rv, { coolant: 'lead' }) && /FLiBe/.test(b.m.takeRefusal() ?? ''), 'lead went among the pebbles');
  writeSimulationStateToPlant(sim.state, b.plant);
  const again = createSimulationFromPlant(b.plant);
  for (const n of cells) {
    const now = sim.state.flowNodes.get(n.id)!.fluid, back = again.flowNodes.get(n.id)!.fluid;
    assertBetween(back.mass / now.mass, 0.999, 1.001, `mass of ${n.id}`);
    assertBetween(back.temperature - now.temperature, -0.1, 0.1, `temperature of ${n.id}`);
  }
});

test('unlike circuits are not joined, and a circuit with a part that cannot hold it is not changed', () => {
  const b = builder();
  const salt = b.put('tank', 0, { coolant: 'nitrate', initialTemperature: 350, initialPressure: 3 }), water = b.put('tank', 15);
  assert(!b.pipe(`${salt}-right`, `${water}-left`), 'joined');
  const said = b.m.takeRefusal() ?? '';
  assert(/A circuit has one liquid/.test(said), said);
  assert(b.plant.components.size === 2 && b.plant.connections.length === 0, 'a refused pipe was left behind');
  const condenser = b.put('condenser', 30);
  assert(b.pipe(`${water}-right`, b.plant.components.get(condenser)!.ports[0].id), 'water to condenser');
  assert(!b.m.updateComponent(water, { coolant: 'lead' }), 'changed');
  assert(/condenser is only modelled with water/.test(b.m.takeRefusal() ?? ''), 'no reason given');
  assert(portCoolant(b.plant.components.get(water)!, '') === undefined, 'half changed');
});

test('nitrate past 600 °C is warned of, once', () => {
  const b = builder();
  b.put('tank', 0, { coolant: 'nitrate', initialTemperature: 640, initialPressure: 3 });
  b.put('tank', 20, { coolant: 'nitrate', initialTemperature: 650, initialPressure: 3 });
  const sim = buildSim([...b.plant.components], b.plant.connections);
  let state = sim.state;
  for (let i = 0; i < 5; i++) state = sim.solver.advance(state, 0.1).state;      // (run() throws events away)
  const said = (state.pendingEvents ?? []).filter(e => e.type === 'liquid-limit');
  assert(said.length === 1 && /nitrate salt at 640 °C/.test(said[0].message), JSON.stringify(said));
});

test('each is drawn in its own colour, gas above it', () => {
  const seen = new Set<string>();
  for (const c of Object.values(COOLANTS)) {
    const f = { temperature: 750, pressure: 3e5, phase: 'liquid' as const, quality: 0, flowRate: 0, coolant: c.id };
    if (c.id !== 'water') seen.add(getFluidColor(f));
    if (c.id === 'water') continue;
    const two = getTwoPhaseColors({ ...f, phase: 'two-phase', quality: 1e-9 });
    assertBetween(two.quality, 0, 1, 'share of gas');
  }
  assert(seen.size === Object.keys(COOLANTS).length - 1, `${seen.size} colours`);
});

test('a design saved before a gas was added is still drawn', () => {
  const saved = JSON.parse(readFileSync('src/presets/htgr-salt.json', 'utf8'));
  for (const [, c] of saved.components) if (c.fluid?.ncg) c.fluid.ncg = { N2: c.fluid.ncg.N2 };
  const tank = deserializePlantDesign(saved).components.get('hot-tank')!;
  const color = getFluidColor(tank.fluid!);
  assert(/^rgba\(\d+, \d+, \d+, 1\)$/.test(color), color);
});

report('liquid picker');
