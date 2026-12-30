/**
 * Which runs are laid as a pipe (src/construction/pipe-rules.ts): those that
 * hold more than a tenth of the smaller thing they join, pumps and valves not
 * counting. And that a run laid as pipes flows like the same run laid direct.
 *
 *   npx tsx scripts/test-pipe-rule.ts   (also part of `npm test`)
 */
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { test, assert, report, buildSim, run } from './lib/sim-harness';
import { ConstructionManager } from '../src/construction/construction-manager';
import { createSimulationFromPlant, setSimulationRandomSeed } from '../src/simulation';
import { portNodeVolume } from '../src/simulation/factory';
import { createsPipe, smallerNeighbourVolume, type RunEnd } from '../src/construction/pipe-rules';
import type { Connection, PlantComponent, PlantState } from '../src/types';

const FLUID = { temperature: 300, pressure: 2e5, phase: 'liquid', quality: 0, flowRate: 0 };
const make = (id: string, type: string, rest: object): PlantComponent => ({
  id, type, label: id, position: { x: 0, y: 0 }, rotation: 0, elevation: 0, fluid: FLUID, pressureRating: 50, ...rest,
  ports: ['in', 'out'].map(p => ({ id: `${id}-${p}`, position: { x: 0, y: 0 }, direction: 'both' })),
} as unknown as PlantComponent);
const tank = (id: string, volume: number) =>
  make(id, 'tank', { width: Math.sqrt(4 * volume / Math.PI / 4), height: 4, wallThickness: 0.02, fillLevel: 1 });
const pump = (id: string) => make(id, 'pump', { diameter: 0.2, running: false, speed: 1, ratedFlow: 5, ratedHead: 20 });
const valve = (id: string) => make(id, 'valve', { diameter: 0.1, valveType: 'gate', opening: 1 });
const plantOf = (components: PlantComponent[], connections: Connection[] = []): PlantState =>
  ({ components: new Map(components.map(c => [c.id, c])), connections }) as unknown as PlantState;
const end = (componentId: string, port: 'in' | 'out'): RunEnd => ({ componentId, portId: `${componentId}-${port}`, elevation: 1 });
const join = (from: string, to: string): Connection =>
  ({ fromComponentId: from, fromPortId: `${from}-out`, toComponentId: to, toPortId: `${to}-in` }) as Connection;
const near = (a: number, b: number) => Math.abs(a - b) < 1e-6 * b;

test('a run is measured against the smaller of the two it joins', () => {
  const plant = plantOf([tank('big', 100), tank('small', 10)]);
  const v = smallerNeighbourVolume(plant, end('big', 'out'), end('small', 'in'));
  assert(near(v, 10), `${v} m3 for the 10 m3 tank`);
  assert(!createsPipe(0.1, 9.9, v), '0.99 m3 beside 10 m3 made a pipe');
  assert(createsPipe(0.1, 10.1, v), '1.01 m3 beside 10 m3 made none');
});

test('a pump does not count, whatever its size', () => {
  const plant = plantOf([tank('a', 20), pump('p'), pump('q')]);
  assert(near(smallerNeighbourVolume(plant, end('a', 'out'), end('p', 'in')), 20), 'the tank should be what counts');
  const v = smallerNeighbourVolume(plant, end('p', 'out'), end('q', 'in'));
  assert(v === Infinity && !createsPipe(0.1, 500, v), 'pump to pump stays direct');
});

test('a valve is looked through, to what is already behind it', () => {
  const plant = plantOf([tank('a', 100), valve('v'), valve('w'), tank('b', 5)]);
  const volume = () => smallerNeighbourVolume(plant, end('a', 'out'), end('v', 'in'));
  assert(near(volume(), 100), 'nothing behind the valve yet');
  plant.connections = [join('v', 'w'), join('w', 'b')];
  assert(near(volume(), 5), `${volume()} m3: the 5 m3 tank behind two valves was missed`);
  plant.connections.push(join('w', 'v'));   // a loop of valves ends
  assert(near(volume(), 5), 'a loop of valves');
});

test('the size is the one the simulation gives the node, for every port in the presets', () => {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/presets');
  let ports = 0;
  for (const file of ['w4loop.json', 'xe100.json', 'bwr.json']) {
    const data = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf-8'));
    const plant = { ...data, components: new Map(data.components) } as PlantState;
    setSimulationRandomSeed(0);
    // Without its lines, valves and controls: a finished build folds valves into their
    // neighbours, which is not part of a neighbour's size
    const parts = [...plant.components].filter(([, c]) => c.type !== 'valve' && c.type !== 'controller').map(([id, c]) => [id, { ...c }] as const);
    const nodes = createSimulationFromPlant({ ...plant, components: new Map(parts), connections: [] } as PlantState).flowNodes;
    const stamps = JSON.stringify([...plant.components]);
    const seen = new Set<string>();
    for (const c of plant.connections) {
      for (const [id, port, z] of [[c.fromComponentId, c.fromPortId, c.fromElevation], [c.toComponentId, c.toPortId, c.toElevation]] as const) {
        const component = plant.components.get(id);
        if (!component || ['valve', 'pump', 'turbine-driven-pump'].includes(component.type) || seen.has(port)) continue;
        seen.add(port);
        const v = portNodeVolume(plant, id, port, z);
        assert([...nodes.values()].some(n => n.id.startsWith(id) && Math.abs(n.volume - v) < 1e-6 * v),
          `${file} ${port}: ${v} m3, and no node of ${id} holds that`);
        ports++;
      }
    }
    assert(JSON.stringify([...plant.components]) === stamps, `${file}: asking changed the plant`);
  }
  assert(ports > 60, `only ${ports} ports compared`);
});

test('a run flows the same laid as one pipe, as a chain of them, or direct', () => {
  const flow = (drop: number, asPipe: boolean): { q: number; pipes: number } => {
    const plant = plantOf([]), manager = new ConstructionManager(plant);
    const water = { ...FLUID, pressure: 3600, phase: 'two-phase', quality: 1e-5 };
    const wide = (id: string, x: number, elevation: number) => make(id, 'tank', {
      width: 30, height: 6, wallThickness: 0.02, fillLevel: 0.6, position: { x, y: 0 }, elevation, fluid: water, initialNcg: { N2: 1 },
    });
    for (const t of [wide('high', 0, drop), wide('low', 40, 0)]) plant.components.set(t.id, t);
    const laid = asPipe ? manager.createConnectionWithPipe('high-out', 'low-in', 0.07, 60, 0.5, 0.5)
      : manager.createConnection('high-out', 'low-in', 0.5, 0.5, 0.07, 60);
    assert(laid, `not laid: ${manager.takeRefusal()}`);
    const sim = buildSim([...plant.components], plant.connections);
    run(sim, 60, 1);
    return {
      q: sim.state.flowConnections.find(c => c.toNodeId === 'low')!.massFlowRate,
      pipes: [...plant.components.values()].filter(c => c.type === 'pipe').length,
    };
  };
  for (const [drop, pipes] of [[2, 1], [14, 3]]) {
    const direct = flow(drop, false), laid = flow(drop, true);
    assert(laid.pipes === pipes, `${laid.pipes} pipes for a ${drop} m drop`);
    assert(direct.q > 50 && Math.abs(laid.q / direct.q - 1) < 0.01,
      `${drop} m drop: ${laid.q.toFixed(1)} kg/s through ${pipes} pipe(s), ${direct.q.toFixed(1)} direct`);
  }
});

report('Pipe rule');
