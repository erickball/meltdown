/**
 * Pipe runs that keep out of solid equipment.
 *
 * The plan route (grid-geometry.ts) steers a run round footprints, but it
 * knows nothing of height, and lifting it (liftRoute) can stand its plumb leg
 * inside the very vessel it came out of, or carry a leg through something
 * that stands higher than the route's planner could tell. The 2.5D and 3D
 * views pass every lifted run through `clearRun`: one that is clear is drawn
 * as it was laid, and one that is not is laid again in three dimensions.
 *
 * What a run has to keep out of:
 *  - every solid component it does not join, at the pipe's full width;
 *  - the two it does join, once it has left the nozzle.
 * What it may pass through:
 *  - whatever holds either end: a line out of a vessel in a containment has
 *    to cross both. (A line with both ends in one vessel stays inside it.)
 *  - a solid one of its nozzles is already buried in, which no route avoids.
 *
 * The new run leaves each nozzle the way it points until it is clear of its
 * component, and between those two points takes the cheapest square route
 * along the faces of what is in the way (A* over the lines those faces,
 * nozzles and the plan route make). It keeps to the plan route where it can,
 * so the views still show the same piping, and runs low rather than high.
 *
 * Coordinates are absolute (terrain included), in metres. Pure geometry.
 */
import type { PlantComponent, Point } from '../types';
import { type Point3, simplify3 } from './pipe-run-3d';

/** A convex solid belonging to a component. Cylinders have any axis (a unit vector); boxes stand square to the plan. */
export type Solid = { owner: string } & (
  | { kind: 'cylinder'; base: Point3; axis: Point3; length: number; radius: number }
  /** Half of a 2:1 ellipsoidal head: centred on the end of its shell, bulging along `axis`. */
  | { kind: 'head'; centre: Point3; axis: Point3; radius: number }
  | { kind: 'box'; lo: Point3; hi: Point3 }
);

export interface RunRequest {
  /** The run as laid: nozzle to nozzle. */
  path: Point3[];
  /** Outside radius of the pipe. */
  radius: number;
  /** Which way each nozzle points out of its component (null: a pipe's loose end, which points nowhere in particular). */
  fromDir: Point3 | null;
  toDir: Point3 | null;
  from: string;
  to: string;
  /** Everything that holds either end. */
  holders: ReadonlySet<string>;
  /** The vessel both ends are in, which the run may not leave. */
  room: string | null;
  /** The plan route the run follows where it can. */
  plan: Point[];
  /** Height of the ground at a plan point. */
  ground: (p: Point) => number;
}

const EPS = 1e-6;
/** Daylight between a re-laid run and what it goes round (m), beyond half its own radius. */
const GAP_M = 0.1;
/** Metres of pipe a bend is worth, so runs are straight where they can be (the plan search's own BEND_PENALTY). */
const BEND_COST = 1.5;
/** A metre laid off the plan route costs this much more than one on it. */
const OFF_PLAN = 1.5;
/** Extra cost of a level metre per metre of height, so a line comes down off a tall vessel to run low, as liftRoute lays it. */
const HEIGHT_COST = 0.02;
/** A level metre underground costs this many times one above it. */
const BURIED = 4;
/** Overlap that is only two surfaces meeting (m). */
const TOUCH_M = 0.02;

const AXES = ['x', 'y', 'z'] as const;
const at = (p: Point3, d: Point3, t: number): Point3 => ({ x: p.x + d.x * t, y: p.y + d.y * t, z: p.z + d.z * t });
const minus = (a: Point3, b: Point3): Point3 => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
const dot = (a: Point3, b: Point3): number => a.x * b.x + a.y * b.y + a.z * b.z;

type Span = [number, number] | null;

/** Where a + b t + c t^2 <= 0 (c >= 0). */
function below(c: number, b: number, a: number): Span {
  if (c < 1e-12) {
    if (Math.abs(b) < 1e-12) return a <= 0 ? [-Infinity, Infinity] : null;
    return b > 0 ? [-Infinity, -a / b] : [-a / b, Infinity];
  }
  const disc = b * b - 4 * c * a;
  if (disc <= 0) return null;
  const s = Math.sqrt(disc);
  return [(-b - s) / (2 * c), (-b + s) / (2 * c)];
}

/** Where the line p + d t is inside a solid grown by `grow` on every side (negative: shrunk). */
function within(s: Solid, grow: number, p: Point3, d: Point3): Span {
  let lo = -Infinity, hi = Infinity;
  const clip = (q: Span): boolean => {
    if (!q) return false;
    lo = Math.max(lo, q[0]); hi = Math.min(hi, q[1]);
    return lo < hi;
  };
  if (s.kind === 'box') {
    for (const k of AXES) {
      if (!clip(below(0, d[k], p[k] - s.hi[k] - grow)) || !clip(below(0, -d[k], s.lo[k] - grow - p[k]))) return null;
    }
    return [lo, hi];
  }
  const q = minus(p, s.kind === 'head' ? s.centre : s.base);
  const os = dot(q, s.axis), ds = dot(d, s.axis);
  const o2 = dot(q, q) - os * os, od = dot(q, d) - os * ds, d2 = Math.max(0, dot(d, d) - ds * ds);
  const r = s.radius + grow;
  if (r <= 0) return null;
  if (s.kind === 'cylinder') {
    if (!clip(below(d2, 2 * od, o2 - r * r)) || !clip(below(0, ds, os - s.length - grow)) || !clip(below(0, -ds, -os - grow))) return null;
    return [lo, hi];
  }
  const h = s.radius / 2 + grow;
  if (h <= 0) return null;
  const k = (r * r) / (h * h);
  if (!clip(below(d2 + k * ds * ds, 2 * (od + k * os * ds), o2 + k * os * os - r * r)) || !clip(below(0, -ds, -os))) return null;
  return [lo, hi];
}

const STILL: Point3 = { x: 0, y: 0, z: 0 };
const holds = (s: Solid, grow: number, p: Point3): boolean => within(s, grow, p, STILL) !== null;

/** The part of the leg p -> q inside a grown solid, as distances along it (null: none, or only a touch). */
function crossing(s: Solid, grow: number, p: Point3, q: Point3): Span {
  const d = minus(q, p), L = Math.hypot(d.x, d.y, d.z);
  if (L < EPS) return null;
  const w = within(s, grow, p, { x: d.x / L, y: d.y / L, z: d.z / L });
  if (!w) return null;
  const lo = Math.max(0, w[0]), hi = Math.min(L, w[1]);
  return hi - lo > EPS ? [lo, hi] : null;
}

/** How far a solid can be grown, up to `most`, before it reaches a point (0 if the point is in it). */
function clearanceAt(s: Solid, p: Point3, most: number): number {
  if (!holds(s, most, p)) return most;
  let lo = 0, hi = most;
  if (holds(s, lo, p)) return 0;
  for (let i = 0; i < 12; i++) { const m = (lo + hi) / 2; if (holds(s, m, p)) hi = m; else lo = m; }
  return lo;
}

const extents = new WeakMap<Solid, Box>();

/** The box a solid grown by `grow` fits in. */
function extent(s: Solid, grow: number): Box {
  let e = extents.get(s);
  if (!e) { e = extentOf(s); extents.set(s, e); }
  const { lo, hi } = e;
  return { lo: { x: lo.x - grow, y: lo.y - grow, z: lo.z - grow }, hi: { x: hi.x + grow, y: hi.y + grow, z: hi.z + grow } };
}

function extentOf(s: Solid): Box {
  const lo = { x: 0, y: 0, z: 0 }, hi = { x: 0, y: 0, z: 0 };
  for (const k of AXES) {
    if (s.kind === 'box') { lo[k] = s.lo[k]; hi[k] = s.hi[k]; continue; }
    // An end disc reaches r sqrt(1 - u^2) along an axis it is tilted from by u
    const u = s.axis[k], disc = s.radius * Math.sqrt(Math.max(0, 1 - u * u));
    const c0 = s.kind === 'head' ? s.centre[k] : s.base[k], c1 = c0 + u * (s.kind === 'head' ? s.radius / 2 : s.length);
    lo[k] = Math.min(c0, c1) - disc; hi[k] = Math.max(c0, c1) + disc;
  }
  return { lo, hi };
}

interface Box { lo: Point3; hi: Point3 }
interface Obstacle extends Box { solid: Solid; grow: number }

function obstacle(solid: Solid, grow: number): Obstacle {
  return { solid, grow, ...extent(solid, grow) };
}

function meets(o: Obstacle, p: Point3, q: Point3): boolean {
  for (const k of AXES) if (Math.max(p[k], q[k]) <= o.lo[k] || Math.min(p[k], q[k]) >= o.hi[k]) return false;
  return crossing(o.solid, o.grow, p, q) !== null;
}

/** Whether the first leg of a run comes out of a component without going back in through its surface. */
function leavesCleanly(own: Solid[], p: Point3, q: Point3): boolean {
  const L = Math.hypot(q.x - p.x, q.y - p.y, q.z - p.z);
  return own.every(s => {
    const c = crossing(s, -TOUCH_M, p, q);
    // Starting inside is a nozzle drawn on the component's centre plane: it must be out by the end of the leg
    return !c || (c[0] < EPS && c[1] < L - EPS);
  });
}

function solidsFor(solids: Solid[], r: RunRequest): { own: [Solid[], Solid[]]; others: Solid[] } {
  const a = r.path[0], b = r.path[r.path.length - 1];
  const own: [Solid[], Solid[]] = [[], []], others: Solid[] = [];
  for (const s of solids) {
    if (r.holders.has(s.owner)) continue;
    if (s.owner === r.from) own[0].push(s);
    else if (s.owner === r.to) own[1].push(s);
    else if (!holds(s, 0, a) && !holds(s, 0, b)) others.push(s);
  }
  return { own, others };
}

/** Whether a solid grown by `grow` could reach any of a run. */
function near(s: Solid, path: Point3[], grow: number): boolean {
  const e = extent(s, grow);
  return AXES.every(k => path.some(p => p[k] >= e.lo[k]) && path.some(p => p[k] <= e.hi[k]));
}

/** Whether a run, as laid, keeps out of everything it should. */
export function runIsClear(solids: Solid[], r: RunRequest): boolean {
  const { path, radius } = r, n = path.length - 1;
  const { own, others } = solidsFor(solids.filter(s => near(s, path, radius)), r);
  if (!leavesCleanly(own[0], path[0], path[1]) || !leavesCleanly(own[1], path[n], path[n - 1])) return false;
  // As near as its ends are, a run may be: a nozzle beside a solid cannot stand off from it
  const room = (s: Solid, p: Point3, q: Point3) => Math.max(0, Math.min(clearanceAt(s, p, radius), clearanceAt(s, q, radius)) - EPS);
  const clear = (list: Solid[], from: number, to: number) => list.every(s => {
    if (to <= from) return true;
    const o = obstacle(s, room(s, path[from], path[to]));
    for (let i = from; i < to; i++) if (meets(o, path[i], path[i + 1])) return false;
    return true;
  });
  return clear(others, 0, n) && clear(own[0], 1, n) && clear(own[1], 0, n - 1);
}

/**
 * A run with something done to it for looks (its jogs eased), if that has not
 * put it through anything; else the run itself.
 */
export function ifClear(solids: Solid[], r: RunRequest, eased: Point3[]): Point3[] {
  return runIsClear(solids, { ...r, path: eased }) ? eased : r.path;
}

/** The point a nozzle's riser reaches when it is `grow` clear of the component it comes out of. */
function standOff(own: Solid[], p: Point3, dir: Point3 | null, grow: number): Point3 {
  if (!dir) return p;
  let t = 0;
  for (let again = true; again;) {
    again = false;
    for (const s of own) {
      const w = within(s, grow, p, dir);
      if (w && w[0] <= t + EPS && w[1] > t + EPS) { t = w[1] + EPS; again = true; }
    }
  }
  return at(p, dir, Math.max(t, grow));
}

/** Runs laid again, by what they were asked for, each with the part of the plant it was worked out from. */
const known = new Map<string, { hull: Box; around: string; way: Point3[] | null }>();
const KNOWN_MOST = 500;

/** Every solid that reaches into a box, as text. */
function around(solids: Solid[], hull: Box): string {
  return JSON.stringify(solids.filter(s => {
    const e = extent(s, 0);
    return AXES.every(k => e.lo[k] <= hull.hi[k] && e.hi[k] >= hull.lo[k]);
  }));
}

/**
 * The run to draw: as laid when that is clear, else laid again round what is
 * in its way. Null when there is no way round (a nozzle walled in on every
 * side); the caller says so and draws it as laid.
 *
 * While a part is dragged this is asked every frame for every run, and most
 * have not changed: a run laid again is kept for as long as it is asked for
 * in the same terms and nothing within reach of the search has moved.
 */
export function clearRun(solids: Solid[], r: RunRequest): Point3[] | null {
  if (r.path.length < 2 || runIsClear(solids, r)) return r.path;
  const mm = (p: Point3 | Point) => AXES.map(k => (k in p ? Math.round((p as Point3)[k] * 1000) : 0));
  const a = r.path[0], b = r.path[r.path.length - 1];
  const key = JSON.stringify([r.from, r.to, r.room, [...r.holders], r.radius, r.fromDir, r.toDir, r.path.map(mm), r.plan.map(mm), r.ground(a), r.ground(b)]);
  const kept = known.get(key);
  if (kept && kept.around === around(solids, kept.hull)) return kept.way;
  const hull: Box = { lo: { x: Infinity, y: Infinity, z: Infinity }, hi: { x: -Infinity, y: -Infinity, z: -Infinity } };
  const way = lay(solids, r, hull);
  if (known.size >= KNOWN_MOST) known.clear();
  known.set(key, { hull, around: around(solids, hull), way });
  return way;
}

function lay(solids: Solid[], r: RunRequest, hull: Box): Point3[] | null {
  // On lines along the outer faces of what is in the way; where that leaves
  // no way, along those of every piece of it (the gap between a pump and its
  // pipework). With daylight round it if there is room for that, else just clear
  for (const pieces of [false, true]) for (const stand of [1.5 * r.radius + GAP_M, r.radius]) {
    const way = layClear(solids, r, stand, pieces, hull);
    if (way) return way;
  }
  return null;
}

/** A run laid at least `stand` (from its centreline) off everything, where its nozzles are that far off themselves. */
function layClear(solids: Solid[], r: RunRequest, stand: number, pieces: boolean, hull: Box): Point3[] | null {
  const { own, others } = solidsFor(solids, r);
  const a = r.path[0], b = r.path[r.path.length - 1];
  const a1 = standOff(own[0], a, r.fromDir, stand), b1 = standOff(own[1], b, r.toDir, stand);

  const mine = [...own[0], ...own[1]];
  const all = [...others, ...mine].flatMap(s => {
    const grow = Math.min(clearanceAt(s, a1, stand), clearanceAt(s, b1, stand)) - EPS;
    // A riser that stands inside a neighbour cannot be helped by any route from its end
    return grow > 0 ? [obstacle(s, grow)] : [];
  });
  const room = r.room ? solids.filter(s => s.owner === r.room) : [];
  const walls = room.map(s => extent(s, -r.radius));
  const inRoom = (p: Point3) => room.length === 0 || room.some(s => holds(s, -r.radius, p));

  // Lines to lay it on: the faces of what the run as laid hits, and of more
  // only as the search runs into it
  const laid = [a, a1, ...r.path, b1, b];
  const owners = new Set(all.filter(o => mine.includes(o.solid) || laid.some((p, i) => i > 0 && meets(o, laid[i - 1], p))).map(o => o.solid.owner));
  for (;;) {
    const faces: Box[] = [];
    for (const id of owners) {
      const of = all.filter(o => o.solid.owner === id);
      if (pieces) { faces.push(...of); continue; }
      const lo = { x: Infinity, y: Infinity, z: Infinity }, hi = { x: -Infinity, y: -Infinity, z: -Infinity };
      for (const o of of) for (const k of AXES) { lo[k] = Math.min(lo[k], o.lo[k]); hi[k] = Math.max(hi[k], o.hi[k]); }
      if (of.length > 0) faces.push({ lo, hi });
    }
    // (none outside the room, but the nozzles' own)
    const within = walls.length === 0 ? faces : faces.map(f => {
      const lo = { ...f.lo }, hi = { ...f.hi };
      for (const k of AXES) {
        lo[k] = Math.max(lo[k], Math.min(...walls.map(w => w.lo[k])));
        hi[k] = Math.min(hi[k], Math.max(...walls.map(w => w.hi[k])));
      }
      return { lo, hi };
    });
    const blockers = new Set<string>();
    const way = search(a1, b1, a, b, r, all, within, inRoom, blockers, hull, stand);
    if (way) return simplify3([a, ...way, b]);
    const more = [...blockers].filter(id => !owners.has(id));
    if (more.length === 0) return null;
    for (const id of more) owners.add(id);
  }
}

function search(
  a: Point3, b: Point3, a0: Point3, b0: Point3, r: RunRequest,
  all: Obstacle[], faces: Box[], inRoom: (p: Point3) => boolean, blockers: Set<string>, hull: Box, stand: number,
): Point3[] | null {
  // The lines the run may lie on
  const lines = { x: [a.x, b.x], y: [a.y, b.y], z: [a.z, b.z] };
  for (const p of r.plan) { lines.x.push(p.x); lines.y.push(p.y); }
  const floor = Math.min(a.z, b.z, r.ground(a) + r.radius, r.ground(b) + r.radius);
  for (const o of faces) for (const k of AXES) for (const v of [o.lo[k] - EPS, o.hi[k] + EPS]) if (k !== 'z' || v >= floor) lines[k].push(v);
  const [xs, ys, zs] = AXES.map(k => lines[k].sort((p, q) => p - q).filter((v, i, list) => i === 0 || v - list[i - 1] > 1e-5));
  [xs, ys, zs].forEach((list, i) => {
    hull.lo[AXES[i]] = Math.min(hull.lo[AXES[i]], list[0] - stand);
    hull.hi[AXES[i]] = Math.max(hull.hi[AXES[i]], list[list.length - 1] + stand);
  });
  const nx = xs.length, ny = ys.length, nz = zs.length;
  const index = (list: number[], v: number) => list.findIndex(q => Math.abs(q - v) <= 1.1e-5);
  const point = (n: number): Point3 => ({ x: xs[n % nx], y: ys[Math.floor(n / nx) % ny], z: zs[Math.floor(n / (nx * ny))] });
  const nodeOf = (p: Point3) => index(xs, p.x) + nx * (index(ys, p.y) + ny * index(zs, p.z));
  const start = nodeOf(a), goal = nodeOf(b);

  const onPlan = (p: Point3, q: Point3): boolean => {
    const x = (p.x + q.x) / 2, y = (p.y + q.y) / 2;
    return r.plan.some((v, i) => {
      if (i === 0) return false;
      const u = r.plan[i - 1];
      return Math.abs(p.y - q.y) < EPS
        ? Math.abs(u.y - v.y) < 1e-4 && Math.abs(y - u.y) < 1e-4 && x > Math.min(u.x, v.x) && x < Math.max(u.x, v.x)
        : Math.abs(u.x - v.x) < 1e-4 && Math.abs(x - u.x) < 1e-4 && y > Math.min(u.y, v.y) && y < Math.max(u.y, v.y);
    });
  };
  const step = [1, nx, nx * ny], size = [nx, ny, nz], N = nx * ny * nz;
  /** What stands in the leg one line up each axis from a node: 1 + its index in `all`. */
  const blocked = new Uint16Array(3 * N);
  const lists = [xs, ys, zs];
  all.forEach((o, which) => {
    // The lines inside its box, and the one short of it on each axis
    const lo: number[] = [], hi: number[] = [];
    for (let i = 0; i < 3; i++) {
      const list = lists[i], k = AXES[i];
      lo.push(list.findIndex(v => v > o.lo[k]));
      let last = list.length - 1;
      while (last >= 0 && list[last] >= o.hi[k]) last--;
      hi.push(last);
      if (lo[i] < 0) return;
    }
    for (let axis = 0; axis < 3; axis++) {
      const from = [...lo];
      from[axis] = Math.max(0, lo[axis] - 1);
      const to = [...hi];
      to[axis] = Math.min(size[axis] - 2, hi[axis]);
      for (let k = from[2]; k <= to[2]; k++) for (let j = from[1]; j <= to[1]; j++) for (let i = from[0]; i <= to[0]; i++) {
        const n = i + nx * (j + ny * k), key = 3 * n + axis;
        if (blocked[key] === 0 && meets(o, point(n), point(n + step[axis]))) blocked[key] = which + 1;
      }
    }
  });
  /** Cost of the leg one line up an axis from a node, worked out when first asked for. */
  const legs = new Float64Array(3 * N).fill(-1);
  const legCost = (n: number, axis: number): number => {
    const key = n * 3 + axis;
    if (legs[key] >= 0) return legs[key];
    let cost = Infinity;
    if (blocked[key] > 0) blockers.add(all[blocked[key] - 1].solid.owner);
    else {
      const p = point(n), q = point(n + step[axis]);
      if (inRoom(p) && inRoom(q)) {
        const L = lists[axis][[n % nx, Math.floor(n / nx) % ny, Math.floor(n / (nx * ny))][axis] + 1] - p[AXES[axis]];
        cost = axis === 2 ? L : L * ((onPlan(p, q) ? 1 : OFF_PLAN) + HEIGHT_COST * (p.z - floor)
          + (p.z < Math.min(r.ground(p), r.ground(q)) - EPS ? BURIED : 0));
      }
    }
    legs[key] = cost;
    return cost;
  };

  // A* over (node, heading): headings 0..5 are +x -x +y -y +z -z
  const heading = (p: Point3, q: Point3): number => {
    const d = minus(q, p);
    for (let i = 0; i < 3; i++) if (Math.abs(d[AXES[i]]) > EPS) return 2 * i + (d[AXES[i]] > 0 ? 0 : 1);
    return -1;
  };
  const leave = heading(a0, a), arrive = heading(b, b0);
  const best = new Float64Array(6 * N).fill(Infinity), from = new Int32Array(6 * N).fill(-1);
  const guess = (n: number) => { const p = point(n); return Math.abs(p.x - b.x) + Math.abs(p.y - b.y) + Math.abs(p.z - b.z); };
  const heap: Array<{ k: number; s: number; g: number }> = [];
  const push = (s: number, g: number, prev: number) => {
    if (g >= best[s] - 1e-9) return;
    best[s] = g; from[s] = prev;
    heap.push({ k: g + guess(Math.floor(s / 6)), s, g });
    for (let i = heap.length - 1; i > 0;) { const p = (i - 1) >> 1; if (heap[p].k <= heap[i].k) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; }
  };
  const pop = () => {
    const top = heap[0], last = heap.pop()!;
    if (heap.length > 0) {
      heap[0] = last;
      for (let i = 0;;) {
        let m = i;
        for (const c of [2 * i + 1, 2 * i + 2]) if (c < heap.length && heap[c].k < heap[m].k) m = c;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]]; i = m;
      }
    }
    return top;
  };
  for (let h = 0; h < 6; h++) if (leave < 0 || h === leave) push(start * 6 + h, 0, -1);
  while (heap.length > 0) {
    const { s, g } = pop();
    if (g > best[s] + 1e-9) continue;
    const n = Math.floor(s / 6), h = s % 6;
    if (n === goal) {
      if (arrive < 0 || h === arrive) {
        const out: Point3[] = [];
        for (let k = s; k >= 0; k = from[k]) out.push(point(Math.floor(k / 6)));
        return out.reverse();
      }
      if (h !== (arrive ^ 1)) push(n * 6 + arrive, g + BEND_COST, s);
    }
    const i = [n % nx, Math.floor(n / nx) % ny, Math.floor(n / (nx * ny))];
    for (let nh = 0; nh < 6; nh++) {
      if (nh === (h ^ 1)) continue;   // a pipe does not turn back on itself
      const axis = nh >> 1, up = (nh & 1) === 0;
      if (up ? i[axis] + 1 >= size[axis] : i[axis] === 0) continue;
      const m = up ? n + step[axis] : n - step[axis];
      const cost = legCost(up ? n : m, axis);
      if (cost < Infinity) push(m * 6 + nh, g + cost + (nh === h ? 0 : BEND_COST), s);
    }
  }
  return null;
}

/** Whether the end of a pipe of outside radius `radius` is in the body of a component, or up against it. */
export function meetsBody(solids: Solid[], id: string, p: Point3, radius: number): boolean {
  return solids.some(s => s.owner === id && holds(s, radius, p));
}

/** What a component is in, innermost first. */
function containers(components: ReadonlyMap<string, PlantComponent>, c: PlantComponent): PlantComponent[] {
  const out: PlantComponent[] = [];
  for (let up = c.containedBy; up;) {
    const holder = components.get(up);
    if (!holder || out.includes(holder)) break;
    out.push(holder);
    up = holder.containedBy;
  }
  return out;
}

/** Everything that holds either end of a line. */
export function holdersOf(components: ReadonlyMap<string, PlantComponent>, a: PlantComponent, b: PlantComponent): Set<string> {
  return new Set([...containers(components, a), ...containers(components, b)].map(c => c.id));
}

/** The innermost vessel both ends of a line are in (a building is not one: lines come and go through its walls). */
export function sharedRoom(components: ReadonlyMap<string, PlantComponent>, a: PlantComponent, b: PlantComponent): string | null {
  const other = containers(components, b);
  return containers(components, a).find(c => c.type !== 'building' && other.includes(c))?.id ?? null;
}
