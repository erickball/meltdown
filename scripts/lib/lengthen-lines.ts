import { ConstructionManager } from '../../src/construction/construction-manager';
import { shortConnections } from '../../src/construction/connection-length';
import type { Connection, PlantComponent, PlantState } from '../../src/types';

/**
 * For the preset generators: makes every line that cannot reach between its ends
 * as long as it has to be, to the next 0.1 m. One that states no length is half
 * of the pipe it joins, and lengthens that pipe. Changes what it is given.
 */
export function lengthenLines(components: [string, PlantComponent][], connections: Connection[]): void {
  const plant = { components: new Map(components), connections } as unknown as PlantState;
  const upTo = (m: number) => Math.ceil(m * 10 - 1e-6) / 10;
  const lengthen = (connection: Connection, span: number): void => {
    if (connection.length !== undefined) { connection.length = Math.max(connection.length, upTo(span)); return; }
    const line = [connection.fromComponentId, connection.toComponentId].map(id => plant.components.get(id)).find(c => c?.type === 'pipe');
    if (line?.type !== 'pipe') throw new Error(`${connection.fromPortId} -> ${connection.toPortId} states no length and joins no pipe`);
    const length = Math.max(line.length, upTo(2 * span));
    for (const port of line.ports ?? []) if (port.position.x === line.length) port.position.x = length;
    line.length = length;
  };
  // As written, and as the app stands it: loading turns pumps and valves to face
  // their piping, which moves their ends
  const loaded = () => {
    const { components: own, ...rest } = structuredClone(plant);
    const copy = { components: new Map() } as unknown as PlantState;
    const manager = new ConstructionManager(copy);   // empties the plant it is given
    Object.assign(copy, rest);
    for (const [id, component] of own) copy.components.set(id, component);
    manager.normalizeLoadedPlant();
    return shortConnections(copy).map(s => ({ connection: connections[copy.connections.indexOf(s.connection)], span: s.span }));
  };
  for (const { connection, span } of [...shortConnections(plant), ...loaded()]) lengthen(connection, span);
  const left = [...shortConnections(plant), ...loaded()];
  if (left.length > 0) throw new Error(`Still too short: ${left.map(s => s.connection.fromPortId).join(', ')}`);
}
