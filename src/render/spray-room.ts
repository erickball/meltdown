/**
 * The space a spray comes out into, so that it can be drawn staying inside it.
 *
 * What a break or an open nozzle discharges to is the simulation's own answer
 * (the node at the far end of its flow path): a room of a building, a vessel,
 * the shell round a tube bundle, or the open air, which has no walls. A drop
 * that reaches a wall of that space goes no further out: it runs down the wall
 * to the floor, or to the water standing on it.
 *
 * This is the half the 2.5D view uses, on screen; the 3D view finds the same
 * space among its solids (scene3d/break-marks.ts).
 */
import type { PlantState, PlantComponent, BuildingComponent, Point } from '../types';
import { buildingRooms, type BuildingRoom } from '../simulation/building-rooms';
import { isHxShellNodeId, isHxTubeNodeId } from '../simulation';

/** The component a node is the inside of, and which of its rooms where it is a building. Null: no component's (the open air). */
export interface NodeSpace {
  component: PlantComponent;
  room?: BuildingRoom;
}

export function nodeSpace(plant: PlantState, nodeId: string): NodeSpace | null {
  for (const [id, c] of plant.components) {
    const own = (c as { simNodeId?: string }).simNodeId ?? id;
    if (c.type === 'building') {
      const b = c as BuildingComponent;
      const rooms = buildingRooms({
        elevation: b.elevation ?? 0, height: b.height, floors: b.floors, floorThickness: b.floorThickness, label: b.label || id,
      });
      const room = rooms.find(r => (r.suffix ? `${id}${r.suffix}` : own) === nodeId);
      if (room) return { component: c, room };
    } else if (own === nodeId || (c.type === 'heatExchanger' && ((nodeId.startsWith(`${id}-shell`) && isHxShellNodeId(nodeId)) || (nodeId.startsWith(`${id}-tube`) && isHxTubeNodeId(nodeId))))
      || (c.type === 'crossVessel' && (nodeId === `${id}-annulus` || nodeId === `${id}-inner`))) {
      return { component: c };
    }
  }
  return null;
}

/** A space as it is drawn on a 2D screen. */
export interface ScreenRoom {
  /**
   * For what leaves (x, y) along (dx, dy): how many of (dx, dy) it is to the
   * wall, and the screen height of the floor (or the water on it) under the
   * path, by how many of them it has gone.
   */
  limits(x: number, y: number, dx: number, dy: number): { reach: number; floor: (gone: number) => number };
  /** The outline of the space as drawn, as closed loops wound the same way. Nothing of the spray is drawn outside it. */
  outline: Point[][];
}

/** Where a ray from inside a convex outline leaves it: how many of (dx, dy) away, by which edge, and how far along that. Null when it never meets it. */
export function outlineExit(poly: Point[], x: number, y: number, dx: number, dy: number): { t: number; edge: number; along: number } | null {
  let best: { t: number; edge: number; along: number } | null = null;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    const ex = b.x - a.x, ey = b.y - a.y, det = dx * ey - dy * ex;
    if (det === 0) continue;
    const t = ((a.x - x) * ey - (a.y - y) * ex) / det, along = ((a.x - x) * dy - (a.y - y) * dx) / det;
    if (t >= 0 && along >= 0 && along <= 1 && (!best || t > best.t)) best = { t, edge: i, along };
  }
  return best;
}

/** The smallest convex outline round some points. */
export function convexHull(points: Point[]): Point[] {
  const p = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  const half = (pts: Point[]): Point[] => {
    const h: Point[] = [];
    for (const q of pts) {
      while (h.length > 1 && (h[h.length - 1].x - h[h.length - 2].x) * (q.y - h[h.length - 2].y)
        - (h[h.length - 1].y - h[h.length - 2].y) * (q.x - h[h.length - 2].x) <= 0) h.pop();
      h.push(q);
    }
    h.pop();
    return h;
  };
  return [...half(p), ...half(p.reverse())];
}

/**
 * A space seen in perspective: its plan `around` (points in order round it)
 * and its bottom, top and water level, through the view's own projection.
 * `from` is the plan point the spray leaves over and `y` where on screen it
 * does, which between them say how high it is.
 */
export function projectedRoom(
  around: Point[], bottom: number, top: number, surface: number, from: Point, y: number,
  project: (p: Point, elevation: number) => Point
): ScreenRoom {
  const y0 = project(from, 0).y, perMetre = y0 - project(from, 1).y;
  // Seen from straight above heights do not show, and any will do
  const height = perMetre !== 0 ? (y0 - y) / perMetre : bottom;
  const level = around.map(p => project(p, height)), floor = around.map(p => project(p, surface));
  const under = project(from, surface).y;
  return {
    limits: (x, y, dx, dy) => {
      const hit = outlineExit(level, x, y, dx, dy);
      // Already at the wall, or in it
      if (!hit) return { reach: 0, floor: () => under };
      const a = floor[hit.edge], b = floor[(hit.edge + 1) % floor.length];
      const foot = a.y + (b.y - a.y) * hit.along;
      return { reach: hit.t, floor: gone => hit.t > 0 ? under + (foot - under) * Math.min(1, gone / hit.t) : foot };
    },
    outline: [convexHull([...around.map(p => project(p, bottom)), ...around.map(p => project(p, top))])],
  };
}

/** A vessel drawn upright from the front: its inside as a rectangle, with round ends where it has them, filled with water by `level` (0-1). */
export function uprightRoom(
  box: { x: number; y: number; w: number; h: number }, wall: number, round: { top: boolean; bottom: boolean }, level: number
): ScreenRoom {
  const inset = Math.min(wall, box.w / 2, box.h / 2);
  const x0 = box.x + inset, x1 = box.x + box.w - inset, y0 = box.y + inset, y1 = box.y + box.h - inset;
  const R = (x1 - x0) / 2, cx = (x0 + x1) / 2;
  const rise = Math.min(R, (y1 - y0) / (round.top && round.bottom ? 2 : 1));
  const arc = (cy: number, up: number): Point[] => Array.from({ length: 17 }, (_, i) => {
    const a = Math.PI * i / 16;
    return { x: cx - up * R * Math.cos(a), y: cy - up * rise * Math.sin(a) };
  });
  const poly = [
    ...(round.top ? arc(y0 + rise, 1) : [{ x: x0, y: y0 }, { x: x1, y: y0 }]),
    ...(round.bottom ? arc(y1 - rise, -1) : [{ x: x1, y: y1 }, { x: x0, y: y1 }]),
  ];
  const surface = y1 - level * (y1 - y0);
  return {
    limits: (x, y, dx, dy) => ({ reach: outlineExit(poly, x, y, dx, dy)?.t ?? 0, floor: () => surface }),
    outline: [poly],
  };
}

/** A pipe, from the run it is drawn as: what is sprayed in at an end stays between its walls. */
export function pipeRoom(run: Array<{ x: number; y: number; w: number }>): ScreenRoom {
  const outline: Point[][] = [];
  for (let i = 1; i < run.length; i++) {
    const a = run[i - 1], b = run[i], len = Math.hypot(b.x - a.x, b.y - a.y);
    if (!(len > 0)) continue;
    const nx = -(b.y - a.y) / len, ny = (b.x - a.x) / len;
    outline.push([
      { x: a.x + nx * a.w / 2, y: a.y + ny * a.w / 2 }, { x: b.x + nx * b.w / 2, y: b.y + ny * b.w / 2 },
      { x: b.x - nx * b.w / 2, y: b.y - ny * b.w / 2 }, { x: a.x - nx * a.w / 2, y: a.y - ny * a.w / 2 },
    ]);
  }
  return {
    limits: (x, y, dx, dy) => {
      const last = run[run.length - 1];
      const end = Math.hypot(run[0].x - x, run[0].y - y) <= Math.hypot(last.x - x, last.y - y) ? run[0] : last;
      const length = run.slice(1).reduce((l, b, i) => l + Math.hypot(b.x - run[i].x, b.y - run[i].y), 0);
      return { reach: length / Math.hypot(dx, dy), floor: gone => y + dy * gone + end.w / 2 };
    },
    outline,
  };
}
