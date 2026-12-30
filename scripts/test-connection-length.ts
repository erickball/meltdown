/**
 * A connection cannot be shorter than the height between its ends
 * (src/construction/connection-length.ts): not when it is laid, not when it is
 * edited, and one that arrives in a loaded plant is found.
 *
 *   npx tsx scripts/test-connection-length.ts   (also part of `npm test`)
 */
import * as fs from 'fs';
import { test, assert, report } from './lib/sim-harness';
import { ConstructionManager } from '../src/construction/construction-manager';
import { minConnectionLength, shortConnections } from '../src/construction/connection-length';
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

/** Two tanks 10 m apart in height, and the manager that builds between them. */
function towers() {
  const plant = plantOf([]), manager = new ConstructionManager(plant);
  for (const t of [tank('low', 0, 0), tank('high', 3, 10)]) plant.components.set(t.id, t);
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
  assert(Math.abs(minConnectionLength(plant, line) - 6) < 1e-9, `${minConnectionLength(plant, line)} m for a 6 m climb`);
  assert(manager.createConnectionWithPipe('low-a', 'high-a', 0.05, 1, 0, 0), 'no pipe laid');
  const laid = [...plant.components.values()].reduce((sum, c) => sum + (c.type === 'pipe' ? c.length : 0), 0);
  assert(laid >= 6, `${laid} m of pipe laid up a 6 m climb`);
});

test('a line off a sloped pipe may leave it at any height along it, a stub hangs from its middle', () => {
  const riser = make('riser', 'pipe', 0, 0, { diameter: 0.2, length: 8, endPosition: { x: 0, y: 0 }, endElevation: 8 });
  const tap = join('riser-b', 'high-a', { toElevation: 0, flowArea: 0.001, length: 2.1 });
  const plant = plantOf([riser, tank('high', 3, 10)], [tap]);
  assert(shortConnections(plant).length === 0, 'a 2.1 m tap from the top of the riser spans 2 m');
  // Without a length it is the upper half of the riser: 4 m, for the 4 m to
  // the top and 2 m more that nothing accounts for
  plant.connections = [{ ...tap, length: undefined }];
  const [stub] = shortConnections(plant);
  assert(!!stub && stub.length === 4 && Math.abs(stub.rise - 6) < 1e-9, `found ${JSON.stringify(stub)}`);
});

test('openings within a bore of each other are touching', () => {
  const plant = plantOf([tank('low', 0, 0), tank('high', 3, 4)]);
  const area = Math.PI * 0.3 ** 2 / 4;
  assert(minConnectionLength(plant, join('low-a', 'high-a', { fromElevation: 3.8, toElevation: 0, flowArea: area })) === 0, '0.2 m on a 0.3 m bore');
  assert(minConnectionLength(plant, join('low-a', 'high-a', { fromElevation: 3.5, toElevation: 0, flowArea: area })) > 0.49, '0.5 m on a 0.3 m bore');
});

test('a loaded plant names its short lines, worst first', () => {
  const plant = plantOf([tank('low', 0, 0), tank('high', 3, 10), tank('mid', 6, 5)], [
    join('low-a', 'mid-a', { fromElevation: 0, toElevation: 0, flowArea: 0.001, length: 4 }),
    join('low-b', 'high-a', { fromElevation: 0, toElevation: 0, flowArea: 0.001, length: 2 }),
    join('mid-b', 'high-b', { fromElevation: 0, toElevation: 0, flowArea: 0.001, length: 5 }),
  ]);
  const found = shortConnections(plant).map(s => s.connection.toComponentId).join();
  assert(found === 'high,mid', `found ${found}`);
});

test('no preset has a line shorter than its rise', () => {
  const dir = new URL('../src/presets/', import.meta.url);
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));
  assert(files.length >= 13, `only ${files.length} presets found`);
  for (const file of files) {
    const data = JSON.parse(fs.readFileSync(new URL(file, dir), 'utf-8'));
    const short = shortConnections({ ...data, components: new Map(data.components) });
    assert(short.length === 0, `${file}: ` + short.map(s =>
      `${s.connection.fromComponentId} -> ${s.connection.toComponentId} is ${s.length} m for ${s.rise.toFixed(1)} m`).join('; '));
  }
});

report('Connection length');
