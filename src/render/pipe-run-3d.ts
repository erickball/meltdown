/**
 * Pipe runs in the 2.5D view.
 *
 * A run is laid the way the grid view lays it: along the grid's plan route
 * (the same A* route, laned the same way, so the two views show the same
 * piping), with square turns. What the grid cannot show is height, so the
 * plan route is lifted into 3D here: the run leaves each nozzle along the
 * direction the route leaves that footprint in, travels at the LOWER of its
 * two nozzle elevations, and rises (or drops) plumb to the higher nozzle
 * one cell out from that component - the way a line comes down off a tall
 * vessel to run along grade rather than crossing the plant in mid-air.
 *
 * Everything here is pure geometry and canvas drawing; the projection is
 * the caller's.
 */
import { Point } from '../types';
import { TILE_M } from './grid-geometry';
import { hotColor, hotRunBody, heatHalo } from './incandescence';

export interface Point3 {
  x: number;
  y: number;
  z: number;
}

/** A projected vertex of a run: screen position, the pipe's drawn width there (px), and the plan depth it stands at. */
export interface RunVertex {
  x: number;
  y: number;
  w: number;
  /** World plan depth (y) of the vertex - what the painter's sort orders the run against. */
  d: number;
  /** Put here by splitAtDepths to divide the run in depth, so it is not a bend and gets no collar. */
  cut?: boolean;
}

/**
 * A length of a run that stands at one plan depth, so the painter can draw it
 * with the components at that depth. `startsRun` / `endsRun` say whether its
 * ends are the run's own nozzles (which get flanges) or joints with the
 * neighbouring piece (which get an elbow collar, like any other bend).
 */
export interface RunPiece {
  pts: RunVertex[];
  /** Plan depth (y) of the whole piece: larger = farther from the camera. */
  depth: number;
  startsRun: boolean;
  endsRun: boolean;
}

/** Which ends of a piece are the run's own ends (drawPipeRun's `ends`). */
export interface PieceEnds {
  start: boolean;
  end: boolean;
}

const WHOLE_RUN: PieceEnds = { start: true, end: true };

/**
 * Divide a run, in world space, wherever it crosses one of `depths` - the plan
 * depths the painter stands its components at. A leg that travels in depth is
 * cut at each depth it passes through, so no component's depth falls inside
 * any leg: the mean depth runPieces keys a leg by then orders it the same way
 * every component would, and the painter's answer is exact rather than a
 * compromise between the leg's two ends.
 *
 * `depths` need not be sorted. The split is linear in world space, which is
 * exactly where the leg is straight, so the cut lands on the pipe's own line.
 */
export function splitAtDepths(path: Array<Point3 & { bore?: number; cut?: boolean }>, depths: number[]): Array<Point3 & { bore?: number; cut?: boolean }> {
  if (path.length < 2 || depths.length === 0) return path;
  const sorted = [...depths].sort((a, b) => a - b);
  const out: Array<Point3 & { bore?: number; cut?: boolean }> = [path[0]];
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1], b = path[i];
    const lo = Math.min(a.y, b.y), hi = Math.max(a.y, b.y);
    if (hi - lo > EPS) {
      // Every depth strictly inside the leg, taken in the order the leg meets them
      const inside = sorted.filter(d => d > lo + EPS && d < hi - EPS);
      if (b.y < a.y) inside.reverse();
      for (const d of inside) {
        const t = (d - a.y) / (b.y - a.y);
        out.push({ x: a.x + (b.x - a.x) * t, y: d, z: a.z + (b.z - a.z) * t, cut: true,
          ...(a.bore !== undefined && b.bore !== undefined ? { bore: a.bore + (b.bore - a.bore) * t } : {}) });
      }
    }
    out.push(b);
  }
  return out;
}

/**
 * Cut a projected run into pieces at one plan depth each, so the painter can
 * put each piece at its own depth: the length of a line that runs behind a
 * building goes behind it, and the length that comes out in front of it goes
 * in front, which one depth for the whole run cannot express.
 *
 * A leg stands at the mean depth of its two ends - exact for a leg at one
 * depth, and for a leg that travels in depth it is exact too once the run has
 * been cut at the depths it crosses (splitAtDepths), since then no component
 * stands between its ends. Consecutive legs at the same depth - every plumb
 * leg and every lateral one of a route laid on the grid - stay in one piece,
 * so a run across the plant is a handful of pieces, not a leg each.
 */
export function runPieces(pts: RunVertex[]): RunPiece[] {
  if (pts.length < 2) return [];
  const out: RunPiece[] = [];
  for (let i = 1; i < pts.length; i++) {
    const depth = (pts[i - 1].d + pts[i].d) / 2;
    const last = out[out.length - 1];
    if (last && Math.abs(last.depth - depth) < EPS) last.pts.push(pts[i]);
    else out.push({ pts: [pts[i - 1], pts[i]], depth, startsRun: i === 1, endsRun: false });
  }
  out[out.length - 1].endsRun = true;
  return out;
}

const EPS = 1e-6;

/**
 * Two nozzles nearer than this in plan (m) have no run between them to lay:
 * it is the half tile a route steps out of a footprint before it turns, so a
 * route between them could only step out and come back. A pipe component's end
 * drawn on the wall of what it joins is the usual case.
 */
const MET_M = TILE_M / 2;

/**
 * The 3D polyline of a run from nozzle `a` to nozzle `b` along a plan route.
 *
 * `plan` starts on a's footprint edge and ends on b's (grid anchors); the
 * nozzles themselves sit on the component drawings, so each end gets a
 * square jog between the nozzle and the route: out along `aAxis` first,
 * and into b along `bAxis` last (the axis of the footprint side the route
 * leaves by). A route shorter than two points is replaced by a plain
 * dog-leg between the nozzles.
 *
 * `aVertical` / `bVertical` mark a nozzle on the top or bottom of its
 * component (verticalNozzle in grid-geometry), whose plan route starts right
 * where it stands. When it points the way the pipe has to go - up out of a
 * vessel head to a higher partner, down out of a bottom head to a lower one -
 * the plumb leg is that nozzle's own riser, and the run travels at the
 * partner's elevation.
 *
 * Nozzles that already meet (MET_M) are joined directly, whatever the plan
 * route does; ones at the same point give a single point, nothing to draw.
 */
export function liftRoute(
  a: Point3, aAxis: 'x' | 'y', plan: Point[], b: Point3, bAxis: 'x' | 'y',
  aVertical: 'up' | 'down' | null = null, bVertical: 'up' | 'down' | null = null,
): Point3[] {
  if (Math.hypot(b.x - a.x, b.y - a.y) < MET_M) return simplify3([a, b]);
  const route = plan.length >= 2 ? plan : [{ x: a.x, y: a.y }, { x: b.x, y: b.y }];
  const n = route.length - 1;
  const aLow = a.z < b.z;
  // The route vertex the plumb leg stands on: by default one vertex in from
  // the higher end (the cell just outside its footprint, or the middle of a
  // two-point route), so the run travels at the lower nozzle's elevation
  let plumb = aLow ? Math.max(n - 1, Math.min(1, n)) : Math.min(1, n);
  if ((aVertical === 'up' && aLow) || (aVertical === 'down' && !aLow)) plumb = 0;
  else if ((bVertical === 'up' && !aLow) || (bVertical === 'down' && aLow)) plumb = n;

  const out: Point3[] = [a];
  const first = route[0];
  out.push(aAxis === 'x' ? { x: first.x, y: a.y, z: a.z } : { x: a.x, y: first.y, z: a.z });
  for (let i = 0; i <= n; i++) {
    const p = route[i];
    if (i <= plumb) out.push({ x: p.x, y: p.y, z: a.z });
    if (i >= plumb) out.push({ x: p.x, y: p.y, z: b.z });
  }
  const last = route[n];
  out.push(bAxis === 'x' ? { x: last.x, y: b.y, z: b.z } : { x: b.x, y: last.y, z: b.z });
  out.push(b);
  return simplify3(out);
}

/**
 * A pipe component's run: its plan route with the height carried linearly
 * along the plan length from its start elevation to its end elevation, so a
 * sloping line still reads as sloping. A plumb pipe has no plan length: it
 * goes straight from the one height to the other.
 */
export function slopeRoute(plan: Point[], startZ: number, endZ: number): Point3[] {
  let total = 0;
  for (let i = 1; i < plan.length; i++) total += Math.hypot(plan[i].x - plan[i - 1].x, plan[i].y - plan[i - 1].y);
  if (!(total > EPS) && plan.length > 0) {
    return simplify3([{ ...plan[0], z: startZ }, { ...plan[plan.length - 1], z: endZ }]);
  }
  let s = 0;
  const out: Point3[] = [];
  for (let i = 0; i < plan.length; i++) {
    if (i > 0) s += Math.hypot(plan[i].x - plan[i - 1].x, plan[i].y - plan[i - 1].y);
    const t = total > EPS ? s / total : 0;
    out.push({ x: plan[i].x, y: plan[i].y, z: startZ + (endZ - startZ) * t });
  }
  return simplify3(out);
}

/**
 * A cross-vessel's inner pipe carried on inside the vessel it is welded to,
 * from the duct's nozzle to the one it feeds: straight on along the duct's
 * axis (x) to the other nozzle's plan x, then across (y) and up or down (z)
 * only as far as that nozzle is off the duct's line - no turn at all when it
 * sits on it.
 */
export function ductContinuation(duct: Point3, other: Point3): Point3[] {
  return simplify3([duct, { x: other.x, y: duct.y, z: duct.z }, { x: other.x, y: other.y, z: duct.z }, other]);
}

/** Drop repeated vertices and the middle of straight runs (they would draw as elbows). */
export function simplify3(pts: Point3[]): Point3[] {
  const dedup: Point3[] = [];
  for (const p of pts) {
    const q = dedup[dedup.length - 1];
    if (q && Math.abs(p.x - q.x) < EPS && Math.abs(p.y - q.y) < EPS && Math.abs(p.z - q.z) < EPS) continue;
    dedup.push(p);
  }
  if (dedup.length < 3) return dedup;
  const out: Point3[] = [dedup[0]];
  for (let i = 1; i < dedup.length - 1; i++) {
    const p = out[out.length - 1], q = dedup[i], r = dedup[i + 1];
    const u = { x: q.x - p.x, y: q.y - p.y, z: q.z - p.z };
    const v = { x: r.x - q.x, y: r.y - q.y, z: r.z - q.z };
    const cross = Math.hypot(u.y * v.z - u.z * v.y, u.z * v.x - u.x * v.z, u.x * v.y - u.y * v.x);
    const dot = u.x * v.x + u.y * v.y + u.z * v.z;
    const scale = Math.hypot(u.x, u.y, u.z) * Math.hypot(v.x, v.y, v.z);
    if (cross <= EPS * Math.max(1, scale) && dot > 0) continue;
    out.push(q);
  }
  out.push(dedup[dedup.length - 1]);
  return out;
}

/** Point and unit direction half way along a screen polyline. */
export function screenMidpoint(pts: Point[]): { point: Point; dir: Point } {
  let total = 0;
  for (let i = 1; i < pts.length; i++) total += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
  let target = total / 2;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len > EPS && (target <= len || i === pts.length - 1)) {
      const t = Math.min(1, target / len);
      return {
        point: { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t },
        dir: { x: (b.x - a.x) / len, y: (b.y - a.y) / len },
      };
    }
    target -= len;
  }
  return { point: pts[0] ?? { x: 0, y: 0 }, dir: { x: 1, y: 0 } };
}

/**
 * Draw a run the way the grid draws one - dark wall, fluid-coloured body, a
 * sheen along its upper side, collars at the bends, flanges at the ends -
 * with the width following the perspective from vertex to vertex. `halo`,
 * when given, is the colour of a selection halo laid under the whole run.
 * `wallK`, the wall metal's temperature, makes a hot run glow.
 *
 * `ends` marks which ends of `pts` are the run's own nozzles; an end that is
 * a joint with another piece of the same run (runPieces) gets that run's
 * elbow collar instead of a flange. The collar goes on the piece that starts
 * there, so a joint is drawn once however the pieces are ordered.
 */
export function drawPipeRun(
  ctx: CanvasRenderingContext2D, pts: RunVertex[], color: string, halo: string | null,
  wallK?: number, ends: PieceEnds = WHOLE_RUN,
): void {
  if (pts.length < 2) return;

  // Consecutive legs drawn (nearly) the same width share one path, so a run
  // across the plant is a few strokes per pass rather than one per leg
  const groups: Array<{ from: number; to: number; w: number }> = [];
  for (let i = 1; i < pts.length; i++) {
    const w = (pts[i - 1].w + pts[i].w) / 2;
    const g = groups[groups.length - 1];
    if (g && Math.abs(g.w - w) < 0.5) g.to = i;
    else groups.push({ from: i - 1, to: i, w });
  }
  const pass = (widthOf: (w: number) => number) => {
    for (const g of groups) {
      ctx.lineWidth = widthOf(g.w);
      ctx.beginPath();
      ctx.moveTo(pts[g.from].x, pts[g.from].y);
      for (let i = g.from + 1; i <= g.to; i++) ctx.lineTo(pts[i].x, pts[i].y);
      ctx.stroke();
    }
  };

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  if (halo) {
    ctx.strokeStyle = halo;
    pass(w => w + 8);
  }
  const heat = heatHalo(wallK);
  if (heat) {
    ctx.strokeStyle = heat.color;
    pass(w => w + 2 * heat.spread);
  }
  ctx.strokeStyle = hotColor('#2a2e33', wallK);
  pass(w => w + 2);
  ctx.strokeStyle = hotRunBody(color, '#667788', wallK);
  pass(w => w);

  // The detailing below is a pixel or less on a small-bore line - invisible,
  // and more strokes each - so it is drawn only where it can be seen
  if (Math.max(...pts.map(p => p.w)) < 5) { ctx.restore(); return; }

  // Sheen on the side of each leg that faces up (left on a plumb leg)
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    const w = (a.w + b.w) / 2;
    const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    let nx = -(b.y - a.y) / len, ny = (b.x - a.x) / len;
    if (ny > 0 || (Math.abs(ny) < EPS && nx > 0)) { nx = -nx; ny = -ny; }
    ctx.lineWidth = Math.max(1, w * 0.22);
    // Square between two divisions of one straight: round ends would show through each other
    ctx.lineCap = a.cut && b.cut ? 'butt' : 'round';
    ctx.beginPath();
    ctx.moveTo(a.x + nx * w * 0.22, a.y + ny * w * 0.22);
    ctx.lineTo(b.x + nx * w * 0.22, b.y + ny * w * 0.22);
    ctx.stroke();
  }

  // Elbows: a weld collar round the bend. Only a ring - a filled disc the
  // size of a big duct's bore reads as a blob, not a fitting.
  ctx.strokeStyle = 'rgba(28, 31, 35, 0.75)';
  // ...at the bends only: a vertex that merely divides the run in depth
  // (splitAtDepths) is in the middle of a straight length of pipe
  const collars: RunVertex[] = [];
  for (let i = 1; i < pts.length - 1; i++) if (!pts[i].cut) collars.push(pts[i]);
  if (!ends.start && !pts[0].cut) collars.push(pts[0]);
  for (const p of collars) {
    ctx.lineWidth = Math.max(1, p.w * 0.12);
    ctx.beginPath();
    ctx.arc(p.x, p.y, p.w * 0.5 + 1, 0, Math.PI * 2);
    ctx.stroke();
  }

  // Flanges at the nozzles, across the leg that meets them
  ctx.fillStyle = '#4a5058';
  ctx.strokeStyle = '#1c1f23';
  ctx.lineWidth = 1;
  const flanges: RunVertex[][] = [];
  if (ends.start) flanges.push([pts[0], pts[1]]);
  if (ends.end) flanges.push([pts[pts.length - 1], pts[pts.length - 2]]);
  for (const [a, b] of flanges) {
    const dx = b.x - a.x, dy = b.y - a.y;
    const d = Math.hypot(dx, dy) || 1;
    const nx = -dy / d, ny = dx / d;
    const half = a.w * 0.75;
    const thick = Math.max(2, a.w * 0.28);
    ctx.beginPath();
    ctx.moveTo(a.x + nx * half, a.y + ny * half);
    ctx.lineTo(a.x - nx * half, a.y - ny * half);
    ctx.lineTo(a.x - nx * half + dx / d * thick, a.y - ny * half + dy / d * thick);
    ctx.lineTo(a.x + nx * half + dx / d * thick, a.y + ny * half + dy / d * thick);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  }
  ctx.restore();
}
