/**
 * A connection cannot be shorter than the straight line between its ends
 * (src/construction/connection-length.ts): not when it is laid, not when it is
 * edited, and one that arrives in a loaded plant is found.
 *
 *   npx tsx scripts/test-connection-length.ts   (also part of `npm test`)
 */
import * as fs from 'fs';
import { test, assert, report } from './lib/sim-harness';
import { ConstructionManager } from '../src/construction/construction-manager';
import { minConnectionLength, shortConnections } from '../src/construction/connection-length';
import { connectionBore } from '../src/construction/unstated-connection';
import { applyConnectionLengthEdit } from '../src/game/stock';
import type { Connection, PlantComponent, PlantState } from '../src/types';

const FLUID = { temperature: 300, pressure: 2e5, phase: 'liquid', quality: 0, flowRate: 0 };
const make = (id: string, type: string, x: number, elevation: number, rest: object = {}): PlantComponent => ({
  id, type, label: id, position: { x, y: 0 }, rotation: 0, elevation, fluid: FLUID, pressureRating: 50, ...rest,
  ports: ['a', 'b'].map(p => ({ id: `${id}-${p}`, position: { x: 0, y: 0 }, direction: 'both' })),
} as unknown as PlantComponent);
const tank = (id: string, x: number, elevation: number) =>
  make(id, 'tank', x, elevation, { width: 2, height: 4, wallThickness: 0.02, fillLevel: 1 });

function plantOf(components: PlantComponent[], connections: Connection[] = [], terrain?: PlantState['terrain']): PlantState {
  return { components: new Map(components.map(c => [c.id, c])), connections, terrain } as unknown as PlantState;
}
const join = (from: string, to: string, rest: Partial<Connection>): Connection =>
  ({ fromComponentId: from.split('-')[0], fromPortId: from, toComponentId: to.split('-')[0], toPortId: to, ...rest } as Connection);

/** Two tanks one above the other, 10 m apart, and the manager that builds between them. */
function towers() {
  const plant = plantOf([]), manager = new ConstructionManager(plant);
  for (const t of [tank('low', 0, 0), tank('high', 0, 10)]) plant.components.set(t.id, t);
  return { plant, manager };
}

test('a line laid between two heights must be as long as the height', () => {
  const { plant, manager } = towers();
  assert(!manager.createConnection('low-a', 'high-a', 1, 2, 0.001, 10.5), '10.5 m was let span 11 m');
  const why = manager.takeRefusal();
  assert(!!why && why.includes('11.00'), `the refusal does not say how long it must be: ${why}`);
  assert(plant.connections.length === 0, 'the refused line was laid');
  assert(manager.createConnection('low-a', 'high-a', 1, 2, 0.001, 11), `11 m refused: ${manager.takeRefusal()}`);
});

test('an edit is judged at the heights it gives the line, and refused whole', () => {
  const { plant, manager } = towers();
  manager.createConnection('low-a', 'high-a', 4, 0, 0.001, 6);
  const line = plant.connections[0];
  assert(!!line, 'no line to edit');
  assert(!applyConnectionLengthEdit(plant, line, 6, { fromElevation: 0 }).ok, '6 m was let span 10 m');
  assert(!applyConnectionLengthEdit(plant, line, 5).ok, '5 m was let span 6 m');
  assert(line.length === 6, `a refused edit left ${line.length} m`);
  assert(applyConnectionLengthEdit(plant, line, 10, { fromElevation: 0 }).ok, '10 m refused for 10 m');
});

test('the ground under a component counts', () => {
  // Level tanks, but the second stands on ground 6 m higher
  const terrain = { origin: { x: 0, y: 0 }, cellSize: 3, cols: 2, rows: 1, heights: [0, 6] };
  const plant = plantOf([], [], terrain), manager = new ConstructionManager(plant);
  for (const t of [tank('low', 0, 0), tank('high', 3, 0)]) plant.components.set(t.id, t);
  const line = join('low-a', 'high-a', { fromElevation: 0, toElevation: 0, length: 1 });
  // 6 m up and 1 m across, between the tanks' facing sides
  assert(Math.abs(minConnectionLength(plant, line) - Math.hypot(6, 1)) < 1e-9, `${minConnectionLength(plant, line)} m for a 6 m climb`);
  assert(manager.createConnectionWithPipe('low-a', 'high-a', 0.05, 1, 0, 0), 'no pipe laid');
  const laid = [...plant.components.values()].reduce((sum, c) => sum + (c.type === 'pipe' ? c.length : 0), 0);
  assert(laid >= 6, `${laid} m of pipe laid up a 6 m climb`);
});

test('a line off a sloped pipe may leave it at any height along it, a stub hangs from its middle', () => {
  const riser = make('riser', 'pipe', 0, 0, { diameter: 0.2, length: 8, endPosition: { x: 0, y: 0 }, endElevation: 8 });
  const tap = join('riser-b', 'high-a', { toElevation: 0, flowArea: 0.001, length: 2.1 });
  const plant = plantOf([riser, tank('high', 0, 10)], [tap]);
  assert(shortConnections(plant).length === 0, 'a 2.1 m tap from the top of the riser spans 2 m');
  // Without a length it is the upper half of the riser: 4 m, for the 4 m to
  // the top and 2 m more that nothing accounts for
  plant.connections = [{ ...tap, length: undefined }];
  const [stub] = shortConnections(plant);
  assert(!!stub && stub.length === 4 && Math.abs(stub.span - 6) < 1e-9, `found ${JSON.stringify(stub)}`);
});

test('openings within a bore of each other are touching', () => {
  const plant = plantOf([tank('low', 0, 0), tank('high', 0, 4)]);
  const area = Math.PI * 0.3 ** 2 / 4;
  assert(minConnectionLength(plant, join('low-a', 'high-a', { fromElevation: 3.8, toElevation: 0, flowArea: area })) === 0, '0.2 m on a 0.3 m bore');
  assert(minConnectionLength(plant, join('low-a', 'high-a', { fromElevation: 3.5, toElevation: 0, flowArea: area })) > 0.49, '0.5 m on a 0.3 m bore');
});

test('a loaded plant names its short lines, worst first', () => {
  const plant = plantOf([tank('low', 0, 0), tank('high', 3, 10), tank('mid', 6, 5)], [
    join('low-a', 'mid-a', { fromElevation: 0, toElevation: 0, flowArea: 0.001, length: 4 }),
    join('low-b', 'high-a', { fromElevation: 0, toElevation: 0, flowArea: 0.001, length: 2 }),
    join('mid-b', 'high-b', { fromElevation: 0, toElevation: 0, flowArea: 0.001, length: 5.1 }),
  ]);
  const found = shortConnections(plant).map(s => s.connection.toComponentId).join();
  assert(found === 'high,mid', `found ${found}`);
});

test('distance across the plan counts, from the side of a vessel that faces the other end', () => {
  // 2 m wide tanks, centres 3-4-5 times two apart: 8 m between their walls
  const high = tank('high', 6, 3);
  high.position.y = 8;
  const plant = plantOf([]), manager = new ConstructionManager(plant);
  for (const t of [tank('low', 0, 0), high]) plant.components.set(t.id, t);
  const span = Math.hypot(8, 3);
  const line = join('low-a', 'high-a', { fromElevation: 1, toElevation: 1, flowArea: 0.001 });
  assert(Math.abs(minConnectionLength(plant, line) - span) < 1e-9, `${minConnectionLength(plant, line)} m, not ${span}`);
  assert(!manager.createConnection('low-a', 'high-a', 1, 1, 0.001, 8), '8 m was let span 8.54 m');
  assert(manager.createConnection('low-a', 'high-a', 1, 1, 0.001, 8.6), `8.6 m refused: ${manager.takeRefusal()}`);
});

test("a machine's nozzle is where it is drawn along the machine", () => {
  const hx = make('hx', 'heatExchanger', 10, 0, { width: 8, height: 2 });
  hx.ports[0].position.x = -4;
  hx.ports[1].position.x = 4;
  const plant = plantOf([tank('low', 0, 0), hx]);
  const to = (port: string) => minConnectionLength(plant, join('low-a', port, { fromElevation: 1, toElevation: 1, flowArea: 0.001 }));
  assert(Math.abs(to('hx-a') - 5) < 1e-9, `${to('hx-a')} m to the near end`);
  assert(Math.abs(to('hx-b') - 13) < 1e-9, `${to('hx-b')} m to the far end`);
});

test('nothing separates a component from what it stands in', () => {
  const hall = make('hall', 'building', 0, 0, { shape: 'rectangle', width: 40, length: 30, height: 20 });
  const plant = plantOf([hall, tank('in', 15, 0), tank('out', 25, 0)]);
  const to = (port: string) => minConnectionLength(plant, join('hall-a', port, { fromElevation: 1, toElevation: 1, flowArea: 0.001 }));
  assert(to('in-a') === 0, `${to('in-a')} m from a tank to the room it is in`);
  assert(Math.abs(to('out-a') - 4) < 1e-9, `${to('out-a')} m from the wall to a tank 4 m outside it`);
});

test('a tap on a pipe is measured from the nearest point along it', () => {
  const header = make('header', 'pipe', 0, 0, { diameter: 0.2, length: 20, endPosition: { x: 20, y: 0 }, endElevation: 0 });
  const off = tank('off', 10, 0);
  off.position.y = 6;
  const plant = plantOf([header, off]);
  const min = minConnectionLength(plant, join('header-b', 'off-a', { toElevation: 0, flowArea: 0.001, length: 1 }));
  assert(Math.abs(min - 5) < 1e-9, `${min} m from the middle of the header, 5 m away`);
});

test('a line the app lays as pipe is long enough, link by link', () => {
  for (const [y, elevation] of [[0, 3], [12, 3], [12, 25], [30, 40]]) {
    const high = tank('high', 15, elevation);
    high.position.y = y;
    const plant = plantOf([]), manager = new ConstructionManager(plant);
    for (const t of [tank('low', 0, 0), high]) plant.components.set(t.id, t);
    assert(manager.createConnectionWithPipe('low-a', 'high-a', 0.05, 1, 0, 0), 'no pipe laid');
    const short = shortConnections(plant);
    assert(short.length === 0, `${y} m off and ${elevation} m up: ` + short.map(s =>
      `${s.connection.fromPortId} -> ${s.connection.toPortId} is ${s.length.toFixed(2)} m for ${s.span.toFixed(2)}`).join('; '));
  }
});

test('a line that states no size is as wide as the pipe it joins, drawn and run', () => {
  const pipe = make('run', 'pipe', 5, 0, { diameter: 0.9, length: 20, endPosition: { x: 25, y: 0 }, endElevation: 0 });
  const plant = plantOf([tank('t', 0, 0), pipe, tank('u', 40, 0)]);
  const unsaid = join('t-a', 'run-a', { fromElevation: 1, toElevation: 0 });
  assert(Math.abs(connectionBore(unsaid, plant.components) - 0.9) < 1e-12, `${connectionBore(unsaid, plant.components)} m`);
  assert(Math.abs(connectionBore({ ...unsaid, flowArea: 0.01 }, plant.components) - 0.11284) < 1e-5, 'a stated size was not kept');
});

test('no preset or level has a line shorter than its span', () => {
  const plants = ['../src/presets/', '../src/game-mode/levels/'].flatMap(d => {
    const dir = new URL(d, import.meta.url);
    return fs.readdirSync(dir).filter(f => f.endsWith('.json')).map(f => new URL(f, dir));
  });
  assert(plants.length >= 16, `only ${plants.length} plants found`);
  for (const file of plants) {
    const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
    // Loaded as the app loads it, which turns the pumps to face their piping
    const plant = plantOf([]), manager = new ConstructionManager(plant);
    Object.assign(plant, { ...data, components: plant.components });
    for (const [id, component] of data.components) plant.components.set(id, component);
    const asSaved = shortConnections(plant);
    manager.normalizeLoadedPlant();
    const short = [...asSaved, ...shortConnections(plant)];
    assert(short.length === 0, `${file.pathname.split('/').pop()}: ` + short.map(s =>
      `${s.connection.fromComponentId} -> ${s.connection.toComponentId} is ${s.length} m for ${s.span.toFixed(1)} m`).join('; '));
  }
});

report('Connection length');
