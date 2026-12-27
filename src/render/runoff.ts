/**
 * Water running over the ground, from where it comes out of the plant to
 * where it stands: the way there, how wide it runs and how fast. The numbers
 * are the simulation's (surface-water.ts groundDischarges), and the way is
 * its own drainage (terrain.ts), which is what decides where the water ends
 * up. The simulation puts it there at once; this draws the journey.
 *
 * No three.js here: scene3d/stream.ts draws this in 3D, drawRunoff below on
 * the two flat views.
 */
import type { PlantState, Point } from '../types';
import type { SimulationState } from '../simulation';
import { groundDischarges, basinSurface } from '../simulation/operators/surface-water';
import { breakConnectionId } from '../simulation/operators/burst-operator';
import { cellAt, cellCenter, terrainHeightAt, type TerrainModel } from '../simulation/terrain';
import { TILE_M, componentFootprint } from './grid-geometry';

export interface Runoff {
  /** The connection it comes out of. */
  id: string;
  /** Plan points a short step apart, from the foot of the discharge into the water it joins; it meets that at point `meets`. */
  path: Point[];
  meets: number;
  /** Height of that water's surface. */
  surface: number;
  /** m across, and m/s along. */
  width: number;
  speed: number;
}

/** Points of a path are this far apart, m. */
const STEP_M = 0.5;
/** Corners cut this many times: the drainage goes from cell centre to cell centre. */
const ROUNDINGS = 3;
/**
 * Width of a stream that cuts its own bed in loose ground: Lacey's regime
 * width, 4.8 sqrt(Q) (m, m3/s).
 */
const REGIME_WIDTH = 4.8;
/** Manning's roughness of bare gravelly ground. */
const MANNING_N = 0.03;

/** The way water takes from `from` to the bottom of the basin `basin`. */
function drainPath(model: TerrainModel, from: Point, basin: number): Point[] {
  let cell = cellAt(model.spec, from);
  if (model.basinOf[cell] !== basin) {
    // It comes down past the edge of the basin the simulation puts it in: over to the nearest of that basin's ground
    let best = Infinity;
    for (const c of model.basins[basin].cells) {
      const q = cellCenter(model.spec, c), d = Math.hypot(q.x - from.x, q.y - from.y);
      if (d < best) { best = d; cell = c; }
    }
  } else if (model.down[cell] >= 0) {
    cell = model.down[cell];   // (not back to the middle of the cell it is in)
  }
  let pts = [from];
  for (let c = cell; c >= 0; c = model.down[c]) pts.push(cellCenter(model.spec, c));
  for (let k = 0; k < ROUNDINGS; k++) {
    pts = pts.flatMap((p, i) => {
      if (i === pts.length - 1) return [p];
      const q = pts[i + 1], at = (t: number) => ({ x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t });
      return i === 0 ? [p, at(0.75)] : i === pts.length - 2 ? [at(0.25)] : [at(0.25), at(0.75)];
    });
  }
  const out = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i], n = Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / STEP_M);
    for (let k = 1; k <= n; k++) out.push({ x: a.x + (b.x - a.x) * k / n, y: a.y + (b.y - a.y) * k / n });
  }
  return out;
}

/** Where on the plan a break's water starts over the ground: the foot of the wall it faces. */
function breakFoot(plant: PlantState, sim: SimulationState, connId: string): Point | null {
  for (const bs of sim.burstStates?.values() ?? []) {
    if (!bs.isBurst || breakConnectionId(bs) !== connId) continue;
    const c = plant.components.get(bs.componentId), conn = sim.flowConnections.find(q => q.id === connId);
    if (!c || !conn) return null;
    const f = componentFootprint(c), b = conn.breakDirection ?? 0, dx = Math.cos(b), dy = Math.sin(b);
    const reach =
      TILE_M / 2 * Math.min(f.w / Math.max(1e-9, Math.abs(dx)), f.d / Math.max(1e-9, Math.abs(dy)));
    return { x: c.position.x + dx * reach, y: c.position.y + dy * reach };
  }
  return null;
}

export function groundRunoff(plant: PlantState, sim: SimulationState | null): Runoff[] {
  const model = sim?.terrain;
  if (!model || !sim.surfaceWater) return [];
  const out: Runoff[] = [];
  for (const d of groundDischarges(sim)) {
    if (!(d.volumeFlow > 0)) continue;
    const from = breakFoot(plant, sim, d.connectionId) ?? d.source;
    const surface = basinSurface(sim, d.basin);
    const all = drainPath(model, from, d.basin);
    const ground = all.map(p => terrainHeightAt(model.spec, p));
    // A little way on into the water, where it is lost to sight
    const met = ground.findIndex(h => h < surface);
    if (met === 0) continue;   // it falls straight into it
    const width = REGIME_WIDTH * Math.sqrt(d.volumeFlow);
    // (the grid paints water by whole cells: on until the cell under it is one of them)
    const cellMet = all.findIndex((p, i) => i >= met && model.spec.heights[cellAt(model.spec, p)] < surface);
    const path = met < 0 || cellMet < 0 ? all : all.slice(0, Math.max(cellMet, met) + 1 + Math.ceil(width / STEP_M));
    const last = met < 0 ? all.length - 1 : met;
    const drop = ground[0] - ground[last];
    if (!(drop > 0)) continue;   // on level ground it spreads, and that is the puddle
    let length = 0;
    for (let i = 1; i <= last; i++) length += Math.hypot(all[i].x - all[i - 1].x, all[i].y - all[i - 1].y);
    // Manning's law for a sheet this wide on the mean slope
    const q = d.volumeFlow / width, depth = (q * MANNING_N / Math.sqrt(drop / length)) ** 0.6;
    out.push({ id: d.connectionId, path, meets: last, surface, width, speed: q / depth });
  }
  return out;
}

/** The direction of a path at each of its points (unit). */
export function pathHeadings(path: Point[]): Point[] {
  return path.map((_, i) => {
    const a = path[Math.max(0, i - 1)], b = path[Math.min(path.length - 1, i + 1)];
    const l = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    return { x: (b.x - a.x) / l, y: (b.y - a.y) / l };
  });
}

/** Share of its full width a stream has this far (m) from its start: it gathers from what comes down. */
export function streamSpread(along: number, width: number): number {
  return 0.35 + 0.65 * (1 - Math.exp(-along / width));
}

const hash = (n: number) => { const x = Math.sin(n * 91.7 + 47.3) * 21374.1234; return x - Math.floor(x); };

/** Draw streams on a flat view. `project`: a plan point on the ground to the screen, null where it is out of view. */
export function drawRunoff(ctx: CanvasRenderingContext2D, streams: Runoff[], project: (p: Point) => Point | null, now: number): void {
  for (const s of streams) {
    const heads = pathHeadings(s.path), along = [0];
    for (let i = 1; i < s.path.length; i++) along.push(along[i - 1] + Math.hypot(s.path[i].x - s.path[i - 1].x, s.path[i].y - s.path[i - 1].y));
    /** The screen point `a` of the half width left of the middle, at path point i. */
    const at = (i: number, a: number): Point | null => {
      const w = a * s.width / 2 * streamSpread(along[i], s.width);
      return project({ x: s.path[i].x - heads[i].y * w, y: s.path[i].y + heads[i].x * w });
    };
    ctx.save();
    ctx.fillStyle = 'rgba(70, 130, 175, 0.55)';
    ctx.beginPath();
    for (let i = 1; i < s.path.length; i++) {
      const q = [at(i - 1, -1), at(i, -1), at(i, 1), at(i - 1, 1)];
      if (q.some(p => !p)) continue;
      q.forEach((p, k) => k === 0 ? ctx.moveTo(p!.x, p!.y) : ctx.lineTo(p!.x, p!.y));
      ctx.closePath();
    }
    ctx.fill();
    // Broken water carried along it
    const total = along[along.length - 1], n = Math.ceil(total * s.width * 0.6);
    ctx.strokeStyle = 'rgba(225, 240, 248, 0.8)';
    ctx.lineCap = 'round';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    for (let k = 0; k < n; k++) {
      const gone = (hash(k) * total + s.speed * (0.8 + 0.4 * hash(k + 0.3)) * now / 1000) % total;
      const i = Math.min(s.path.length - 3, Math.floor(gone / total * (s.path.length - 1)));
      if (i < 0) continue;
      const a = 1.7 * hash(k + 0.6) - 0.85, p = at(i, a), q = at(i + 2, a);
      // (between two of the path's points)
      const p1 = at(i + 1, a), t = gone / total * (s.path.length - 1) - i;
      if (!p || !q || !p1) continue;
      const x = p.x + (p1.x - p.x) * t, y = p.y + (p1.y - p.y) * t;
      ctx.moveTo(x, y);
      ctx.lineTo(x + (q.x - p.x) * 0.5, y + (q.y - p.y) * 0.5);
    }
    ctx.stroke();
    ctx.restore();
  }
}
