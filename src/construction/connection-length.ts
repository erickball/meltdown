// How short a connection may be. A line between two points cannot be shorter
// than the straight line between them, across the plan and up, and the solver
// takes a connection's length at its word: its friction and its inertia are
// those of the length stated. Height matters most, because gravity acts over
// all of it on only as much fluid as the length holds: a 6 m line spanning
// 24 m of head swung a water column four times too fast, and which way the
// loop settled came to depend on the step size (2026-12-30).
//
// One rule for everything that states a length - the connection dialogs, the
// construction manager, and the check made of a plant that was loaded.

import type { Connection, PlantComponent, PipeComponent, PlantState, Point } from '../types';
import { componentFootprint, distanceToPolyline, pointAlongRoute } from '../render/grid-geometry';
import { getComponentSize } from '../render/component-size';
import { unstatedConnectionLength, unstatedFlowArea } from './unstated-connection';
import { terrainHeightAt } from '../simulation/terrain';
import { iceCondenserPortElevation, iceCondenserPortKind } from '../ice-condenser-geometry';
import { jetPumpPortElevation, jetPumpPortKind } from '../jet-pump-geometry';
import { separatorOpening, separatorPortKind } from '../separator-geometry';

/** The parts of a connection the rule reads. */
export type ConnectionSpan = Pick<Connection,
  'fromComponentId' | 'fromPortId' | 'toComponentId' | 'toPortId' |
  'fromElevation' | 'toElevation' | 'flowArea' | 'length'>;

type Plant = Pick<PlantState, 'components' | 'terrain'>;

/** A connection laid shorter than the distance between its ends. */
export interface ShortConnection {
  connection: Connection;
  /** m - its length: the stated one, or what it borrows from the pipes it joins */
  length: number;
  /** m - straight-line distance between its two ends */
  span: number;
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
  if (component.type === 'jetPump') elevation ??= jetPumpPortElevation(component, jetPumpPortKind(component.id, portId));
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

/** Where on the plan an end can be: along a line, or anywhere in a rectangle or a disc. */
type PlanEnd =
  | { points: Point[] }
  | { center: Point; halfWidth: number; halfDepth: number }
  | { center: Point; radius: number };

/** Upright cylinders: a nozzle stands on whichever side faces what it is piped to. */
const UPRIGHT_CYLINDERS = new Set(['tank', 'vessel', 'reactorVessel', 'coreBarrel', 'iceCondenser']);

function planEnd(component: PlantComponent, portId: string, ownRun: boolean): PlanEnd {
  const center = component.position;
  if (component.type === 'pipe') {
    const pipe = component as PipeComponent;
    const angle = pipe.rotation ?? 0;
    const end = pipe.endPosition ??
      { x: center.x + pipe.length * Math.cos(angle), y: center.y + pipe.length * Math.sin(angle) };
    const run = pipe.route && pipe.route.length >= 2 ? pipe.route : [center, end];
    // As for its height: anywhere along the pipe, or from the middle of it
    return { points: ownRun ? run : [pointAlongRoute(run, 0.5).point] };
  }
  const width = getComponentSize(component).width;
  if (UPRIGHT_CYLINDERS.has(component.type) || (component as { shape?: string }).shape === 'cylinder') {
    return { center, radius: width / 2 };
  }
  const halfDepth = componentFootprint(component).d / 2;
  // Buildings and pools are entered anywhere; the ports of a machine are drawn
  // from the front, which says how far along it they are but not how deep
  if (component.type === 'building' || component.type === 'pool') return { center, halfWidth: width / 2, halfDepth };
  const across = component.ports?.find(p => p.id === portId)?.position.x ?? 0;
  return { center: { x: center.x + across, y: center.y }, halfWidth: 0, halfDepth };
}

/** m - how far a point is from the nearest an end can be to it. */
function distanceToEnd(p: Point, end: PlanEnd): number {
  if ('points' in end) return end.points.length > 1 ? distanceToPolyline(p, end.points)
    : Math.hypot(p.x - end.points[0].x, p.y - end.points[0].y);
  const dx = Math.abs(p.x - end.center.x), dy = Math.abs(p.y - end.center.y);
  if ('radius' in end) return Math.max(0, Math.hypot(dx, dy) - end.radius);
  return Math.hypot(Math.max(0, dx - end.halfWidth), Math.max(0, dy - end.halfDepth));
}

/** The straight pieces an end is made of: a line's own, a rectangle's sides, a disc's centre. */
function piecesOf(end: PlanEnd): Point[][] {
  if ('points' in end) return end.points.length > 1 ? end.points.slice(1).map((p, i) => [end.points[i], p]) : [end.points];
  if ('radius' in end) return [[end.center]];
  const { center: c, halfWidth: w, halfDepth: d } = end;
  const corners = [[-w, -d], [w, -d], [w, d], [-w, d]].map(([x, y]) => ({ x: c.x + x, y: c.y + y }));
  return corners.map((p, i) => [p, corners[(i + 1) % 4]]);
}

function cross(a: Point[], b: Point[]): boolean {
  if (a.length < 2 || b.length < 2) return false;
  const side = (p: Point, q: Point, r: Point) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  return side(a[0], a[1], b[0]) * side(a[0], a[1], b[1]) < 0 && side(b[0], b[1], a[0]) * side(b[0], b[1], a[1]) < 0;
}

/** m - the least distance across the plan between two ends; 0 where one is inside the other. */
function planGap(a: PlanEnd, b: PlanEnd): number {
  const pa = piecesOf(a), pb = piecesOf(b);
  if (pa.some(s => pb.some(t => cross(s, t)))) return 0;
  // Apart, the nearest pair of points has a corner of one or the other in it
  const from = (pieces: Point[][], own: PlanEnd, other: PlanEnd) => Math.min(...pieces.flat().map(p =>
    Math.max(0, distanceToEnd(p, other) - ('radius' in own ? own.radius : 0))));
  return Math.min(from(pa, a, b), from(pb, b, a));
}

/** m - straight-line distance a connection has to span, across the plan and up. */
export function connectionSpan(plant: Plant, span: ConnectionSpan): number {
  const from = plant.components.get(span.fromComponentId), to = plant.components.get(span.toComponentId);
  if (!from || !to) return 0;
  const ownRun = span.length !== undefined;
  return Math.hypot(connectionRise(plant, span),
    planGap(planEnd(from, span.fromPortId, ownRun), planEnd(to, span.toPortId, ownRun)));
}

/**
 * m - the shortest this connection may be. Ends are stated at the centre of
 * an opening, so two openings within a bore of each other are touching.
 */
export function minConnectionLength(plant: Plant, span: ConnectionSpan): number {
  const area = span.flowArea ?? unstatedFlowArea(
    plant.components.get(span.fromComponentId), plant.components.get(span.toComponentId));
  const bore = Math.sqrt(4 * area / Math.PI);
  const distance = connectionSpan(plant, span);
  return distance > bore ? distance : 0;
}

/** Why a connection may not have the length it states, or null if it may. */
export function connectionLengthRefusal(plant: Plant, span: ConnectionSpan): string | null {
  if (span.length === undefined) return null;
  const min = minConnectionLength(plant, span);
  // Lengths are typed and shown to the centimetre
  return span.length >= min - 0.01 ? null
    : `${span.length.toFixed(2)} m is too short: its ends are ${min.toFixed(2)} m apart ` +
      `(${connectionRise(plant, span).toFixed(2)} m of that in height). ` +
      `Make it at least ${(Math.ceil(min * 100) / 100).toFixed(2)} m.`;
}

/** Every connection in the plant that is shorter than the distance it spans, worst first. */
export function shortConnections(plant: Plant & Pick<PlantState, 'connections'>): ShortConnection[] {
  const found: ShortConnection[] = [];
  for (const connection of plant.connections) {
    const length = connection.length ?? unstatedConnectionLength(
      plant.components.get(connection.fromComponentId), plant.components.get(connection.toComponentId));
    const span = minConnectionLength(plant, connection);
    if (length < span - 0.01) found.push({ connection, length, span });
  }
  return found.sort((a, b) => (b.span - b.length) - (a.span - a.length));
}
