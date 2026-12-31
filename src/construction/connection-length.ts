// How short a connection may be. A line between two points cannot be shorter
// than the height between them, and the solver takes a connection's length at
// its word: gravity acts over the full height, on only as much fluid as the
// length holds. A 6 m line spanning 24 m of head swung a water column four
// times too fast, and which way the loop settled came to depend on the step
// size (2026-12-30).
//
// One rule for everything that states a length - the connection dialogs, the
// construction manager, and the check made of a plant that was loaded.

import type { Connection, PlantComponent, PipeComponent, PlantState } from '../types';
import { terrainHeightAt } from '../simulation/terrain';
import { iceCondenserPortElevation, iceCondenserPortKind } from '../ice-condenser-geometry';
import { separatorOpening, separatorPortKind } from '../separator-geometry';

/** The parts of a connection the rule reads. */
export type ConnectionSpan = Pick<Connection,
  'fromComponentId' | 'fromPortId' | 'toComponentId' | 'toPortId' |
  'fromElevation' | 'toElevation' | 'flowArea' | 'length'>;

type Plant = Pick<PlantState, 'components' | 'terrain'>;

/** A connection laid shorter than the height it spans. */
export interface ShortConnection {
  connection: Connection;
  /** m - its length: the stated one, or what it borrows from the pipes it joins */
  length: number;
  /** m - height between its two ends */
  rise: number;
}

/** Lowest and highest point (m, absolute) at which this end can meet its component. */
function endHeights(
  plant: Plant, component: PlantComponent, portId: string, elevation: number | undefined, ownRun: boolean,
): [number, number] {
  const base = terrainHeightAt(plant.terrain, component.position) + (component.elevation ?? 0);
  if (component.type === 'pipe') {
    const pipe = component as PipeComponent;
    const end = terrainHeightAt(plant.terrain, pipe.endPosition ?? pipe.position)
      + (pipe.endElevation ?? pipe.elevation ?? 0);
    // A line with a run of its own leaves the pipe somewhere along it; one
    // without is half of the pipe itself, from the middle of its run
    return ownRun ? [Math.min(base, end), Math.max(base, end)] : [(base + end) / 2, (base + end) / 2];
  }
  if (component.type === 'separator') {
    elevation = separatorOpening(component, separatorPortKind(component.id, portId)).elevation;
  }
  if (component.type === 'iceCondenser') elevation ??= iceCondenserPortElevation(component, iceCondenserPortKind(component.id, portId));
  if (elevation !== undefined) return [base + elevation, base + elevation];
  // Not said: anywhere on the component
  return [base, base + ((component as { height?: number }).height ?? 0)];
}

/** m - height a connection has to span. An end open to the air follows the other. */
export function connectionRise(plant: Plant, span: ConnectionSpan): number {
  const from = plant.components.get(span.fromComponentId), to = plant.components.get(span.toComponentId);
  if (!from || !to) return 0;
  const ownRun = span.length !== undefined;
  const a = endHeights(plant, from, span.fromPortId, span.fromElevation, ownRun);
  const b = endHeights(plant, to, span.toPortId, span.toElevation, ownRun);
  return Math.max(0, a[0] - b[1], b[0] - a[1]);
}

/**
 * m - length of a connection that states none: half of each pipe it joins
 * (it runs from the middle of the pipe, where the pipe's node is, to the
 * joint), or a metre where it joins none.
 */
export function unstatedConnectionLength(from: PlantComponent | undefined, to: PlantComponent | undefined): number {
  const half = (c: PlantComponent | undefined): number => c?.type === 'pipe' ? (c as PipeComponent).length / 2 : 0;
  return half(from) + half(to) || 1;
}

/** m² - flow area of a connection that states none: the bore of the pipe it joins, or 0.1. */
export function unstatedFlowArea(from: PlantComponent | undefined, to: PlantComponent | undefined): number {
  const pipe = [from, to].find(c => c?.type === 'pipe') as PipeComponent | undefined;
  return pipe ? Math.PI * pipe.diameter ** 2 / 4 : 0.1;
}

/**
 * m - the shortest this connection may be. Heights are stated at the centre
 * of an opening, so two openings within a bore of each other are touching.
 */
export function minConnectionLength(plant: Plant, span: ConnectionSpan): number {
  const area = span.flowArea ?? unstatedFlowArea(
    plant.components.get(span.fromComponentId), plant.components.get(span.toComponentId));
  const bore = Math.sqrt(4 * area / Math.PI);
  const rise = connectionRise(plant, span);
  return rise > bore ? rise : 0;
}

/** Why a connection may not have the length it states, or null if it may. */
export function connectionLengthRefusal(plant: Plant, span: ConnectionSpan): string | null {
  if (span.length === undefined) return null;
  const min = minConnectionLength(plant, span);
  // Lengths are typed and shown to the centimetre
  return span.length >= min - 0.01 ? null
    : `${span.length.toFixed(2)} m is too short: its ends are ${min.toFixed(2)} m apart in height. ` +
      `Make it at least ${(Math.ceil(min * 100) / 100).toFixed(2)} m.`;
}

/** Every connection in the plant that is shorter than the height it spans, worst first. */
export function shortConnections(plant: Plant & Pick<PlantState, 'connections'>): ShortConnection[] {
  const found: ShortConnection[] = [];
  for (const connection of plant.connections) {
    const length = connection.length ?? unstatedConnectionLength(
      plant.components.get(connection.fromComponentId), plant.components.get(connection.toComponentId));
    const min = minConnectionLength(plant, connection);
    if (length < min - 0.01) found.push({ connection, length, rise: min });
  }
  return found.sort((a, b) => (b.rise - b.length) - (a.rise - a.length));
}
