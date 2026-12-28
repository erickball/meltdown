/**
 * A floor slab, or a pool's cover, that has given way, as something to draw: the torn rim left
 * round the hole, the pieces of what was in the hole, and the dust.
 *
 * ONE description for all three views, in metres in the building's own frame
 * (x east and y north from its centre, z the elevation its floors are given
 * in). Each view only projects it.
 *
 * The simulation says which slab went, when, which way it was pushed and by
 * how much (BurstState.neighbourFaces). Everything here follows from that and
 * the burst state's seed, as a function of the time since: a rewind puts the
 * slab back, and a paused plant holds its debris in the air.
 *
 * Which way it went is told twice, because the pieces cannot tell it for
 * long: whatever is thrown up comes back down through the hole. The rim stays
 * bent the way it was pushed, with its bars pulled out after it.
 *
 * This is DECORATION. The simulation opens the slab's whole area and models
 * no debris; the rim is left so that there is a hole to see, and the pieces
 * hit nothing but the building.
 */
import type { BuildingComponent, PlantComponent, PoolComponent } from '../types';
import type { SimulationState } from '../simulation';
import { buildingRooms } from '../simulation/building-rooms';
import { slabConnectionId } from '../simulation/operators/burst-operator';
import { poolCoverId } from '../simulation/rack-sections';

const G = 9.81;
const CONCRETE_DENSITY = 2400;
/** The hole reaches this share of the way from the middle to the walls, give or take. */
const HOLE_REACH = 0.76, HOLE_RAGGED = 0.12;
/** Width of a tongue of the rim along the wall, m, and the fewest to a side. */
const TONGUE_M = 2.6, TONGUES_MIN = 3;
/** How far a tongue's tip is bent out of the slab, as a share of its length. */
const BEND = 0.65;
/** Pieces across the hole. */
const PIECES_ACROSS = 6;
/** How long the dust hangs, s. */
const DUST_S = 9;
const PUFFS = 22;

export interface P3 { x: number; y: number; z: number }

/** A tongue of the rim: from the wall in to the torn edge, bent on the way. */
export interface Tongue {
  /** Its two edges, each from the wall to the tip: points on the slab's lower face. */
  edges: [[P3, P3, P3], [P3, P3, P3]];
  /** Reinforcing bars pulled out of its torn end, as polylines. */
  bars: P3[][];
}

interface Piece {
  from: P3;
  size: P3;
  /** Plan direction and speed it is thrown sideways, and when it stops going that way. */
  dir: { x: number; y: number };
  drift: number;
  driftEnds: number;
  /** Upward speed it leaves with (negative: down). */
  vz: number;
  /** When it meets the ceiling and where; from then it falls from rest. */
  ceiling?: { t: number; z: number };
  lands: { t: number; z: number };
  /** Plan bearing of the level line it tumbles about, and the angle it comes to rest at (after whole turns). */
  about: number;
  turned: number;
}

export interface BrokenSlab {
  buildingId: string;
  /** The room under it: `slab<index>` in the 3D model. */
  index: number;
  /** The flow path through the hole, which runs from the room below to the one above. */
  flowId: string;
  /** Its lower and upper face. */
  bottom: number;
  top: number;
  /** Which way it was pushed: up, down, or 0 in a run recorded before that was kept. */
  way: 1 | -1 | 0;
  /** Seconds since it went. */
  age: number;
  /** Half the clear room, across and deep. */
  half: { x: number; y: number };
  tongues: Tongue[];
  /** The torn edge in plan, all the way round. */
  hole: Array<{ x: number; y: number }>;
  pieces: Piece[];
  /** The floor its pieces fall to, the floor of the room right below, and the ceiling above. */
  floorBelow: number;
  roomBelow: number;
  ceilingAbove: number;
  speed: number;
  seed: number;
  /** A pool's cover, not a building's floor: its pieces' temperature (K), which glow when it is high enough. */
  coverK?: number;
}

/** A slab with the plan position of its building's centre and the ground's height there. */
export interface PlacedSlab { slab: BrokenSlab; x: number; y: number; ground: number }

/** Where a piece is: its middle, its size before turning, and its turn (radians) about the level line at plan bearing `about`. */
export interface PieceNow extends P3 { size: P3; about: number; angle: number }
export interface Puff extends P3 { r: number; alpha: number }

function hash(n: number): number {
  const x = Math.sin(n * 91.7 + 47.3) * 21374.1234;
  return x - Math.floor(x);
}

function inside(poly: Array<{ x: number; y: number }>, x: number, y: number): boolean {
  let odd = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if ((a.y > y) !== (b.y > y) && x < (b.x - a.x) * (y - a.y) / (b.y - a.y) + a.x) odd = !odd;
  }
  return odd;
}

/** The inside of the walls in plan, as points all the way round, counter-clockwise. */
function wallPoints(round: boolean, hx: number, hy: number): Array<{ x: number; y: number }> {
  if (round) {
    const n = Math.max(12, Math.round(2 * Math.PI * hx / TONGUE_M));
    return Array.from({ length: n }, (_, k) => ({ x: hx * Math.cos(2 * Math.PI * k / n), y: hy * Math.sin(2 * Math.PI * k / n) }));
  }
  const corners = [[-hx, -hy], [hx, -hy], [hx, hy], [-hx, hy]];
  return corners.flatMap(([ax, ay], k) => {
    const [bx, by] = corners[(k + 1) % 4];
    const n = Math.max(TONGUES_MIN, Math.round(Math.hypot(bx - ax, by - ay) / TONGUE_M));
    return Array.from({ length: n }, (_, i) => ({ x: ax + (bx - ax) * i / n, y: ay + (by - ay) * i / n }));
  });
}

type Shape = Omit<BrokenSlab, 'age' | 'coverK'>;

function shapeOf(o: { buildingId: string; index: number; flowId: string; round: boolean; hx: number; hy: number; bottom: number; top: number;
                      floorBelow: number; roomBelow: number; ceilingAbove: number; way: 1 | -1 | 0; differential: number; seed: number }): Shape {
  const { hx, hy, bottom, top, way, seed } = o;
  const thick = top - bottom;
  // The pressure drives it through about its own thickness before the gas
  // gets round it: work p t on a mass rho t, whatever the thickness
  const speed = way === 0 ? 0 : Math.sqrt(2 * o.differential / CONCRETE_DENSITY);

  const wall = wallPoints(o.round, hx, hy);
  const hole: Array<{ x: number; y: number }> = [];
  const tongues = wall.map((a, k): Tongue => {
    const b = wall[(k + 1) % wall.length], s = seed + k * 7.13;
    const bend = way * BEND * (0.75 + 0.5 * hash(s + 1));
    const edges = [a, b].map((w, i) => {
      const reach = HOLE_REACH + HOLE_RAGGED * (hash(s + 2 + i) - 0.5) * 2;
      hole.push({ x: w.x * reach, y: w.y * reach });
      const length = (1 - reach) * Math.hypot(w.x, w.y);
      // Cantilevered from the wall: most of the bend is toward the tip
      return [0, 0.5, 1].map(u => {
        const f = 1 - (1 - reach) * u;
        return { x: w.x * f, y: w.y * f, z: bottom + bend * length * u * u };
      }) as [P3, P3, P3];
    }) as Tongue['edges'];
    const bars = [0.25, 0.7].map((across, i) => {
      const mix = (p: P3, q: P3): P3 => ({ x: p.x + (q.x - p.x) * across, y: p.y + (q.y - p.y) * across, z: p.z + (q.z - p.z) * across });
      const mid = mix(edges[0][1], edges[1][1]), tip = mix(edges[0][2], edges[1][2]);
      const run = Math.hypot(tip.x - mid.x, tip.y - mid.y), inX = (tip.x - mid.x) / run, inY = (tip.y - mid.y) / run;
      const long = run * (1 + 0.9 * hash(s + 5 + i));
      const at: P3 = { ...tip, z: tip.z + thick * (0.3 + 0.4 * hash(s + 8 + i)) };
      const line = [at];
      // Pulled out after what it was cast in, so it turns further the same way
      for (const lean of [0.9, 1.25]) {
        const p = line[line.length - 1];
        const up = way === 0 ? -0.3 : way * Math.sin(lean), flat = Math.cos(lean);
        line.push({ x: p.x + inX * long * 0.5 * flat, y: p.y + inY * long * 0.5 * flat, z: p.z + up * long * 0.5 });
      }
      return line;
    });
    return { edges, bars };
  });

  const cell = Math.max(2 * HOLE_REACH * Math.max(hx, hy) / PIECES_ACROSS, thick);
  const nx = Math.max(1, Math.round(2 * hx / cell)), ny = Math.max(1, Math.round(2 * hy / cell));
  const cx = 2 * hx / nx, cy = 2 * hy / ny;
  const pieces: Piece[] = [];
  for (let i = 0; i < nx; i++) for (let j = 0; j < ny; j++) {
    const x = -hx + (i + 0.5) * cx, y = -hy + (j + 0.5) * cy;
    if (!inside(hole, x, y)) continue;
    const s = seed + 300 + (i * ny + j) * 5.31;
    const size = { x: cx * (0.65 + 0.3 * hash(s)), y: cy * (0.65 + 0.3 * hash(s + 1)), z: thick };
    const off = Math.hypot(x / hx, y / hy), turn = 2 * Math.PI * hash(s + 2);
    const outward = Math.hypot(x, y) > 1e-6 ? { x: x / Math.hypot(x, y), y: y / Math.hypot(x, y) } : { x: Math.cos(turn), y: Math.sin(turn) };
    // Thrown fastest from the middle, where the slab has bowed the most
    const vz = way * speed * (1 - 0.35 * off * off) * (0.7 + 0.5 * hash(s + 3));
    const rests = (hash(s + 4) - 0.5) * 0.8;
    const halfRest = (thick * Math.cos(rests) + Math.max(size.x, size.y) * Math.abs(Math.sin(rests))) / 2;
    // It stops against the walls
    const reach = Math.max(size.x, size.y) / 2;
    const clear = Math.max(0, Math.min(
      outward.x !== 0 ? (hx - reach - Math.sign(outward.x) * x) / Math.abs(outward.x) : Infinity,
      outward.y !== 0 ? (hy - reach - Math.sign(outward.y) * y) / Math.abs(outward.y) : Infinity));
    const drift = speed * (way > 0 ? 0.1 + 0.3 * hash(s + 5) : 0.12 * hash(s + 5));

    const z0 = (bottom + top) / 2;
    const under = o.ceilingAbove - Math.hypot(thick, reach);
    const rise = vz > 0 ? vz * vz / (2 * G) : 0;
    const ceiling = rise > 0 && under > z0 && z0 + rise > under
      ? { t: (vz - Math.sqrt(vz * vz - 2 * G * (under - z0))) / G, z: under } : undefined;
    /** When it comes down past a height. */
    const downTo = (z: number) => ceiling ? ceiling.t + Math.sqrt(2 * Math.max(0, ceiling.z - z) / G)
      : (vz + Math.sqrt(Math.max(0, vz * vz + 2 * G * (z0 - z)))) / G;
    let driftEnds = drift > 0 ? clear / drift : 0;
    let land = o.floorBelow + halfRest;
    if (vz > 0) {
      // Back at the slab: through the hole, or down on what is left of the rim
      const onRim = top + halfRest;
      const t = z0 + rise > onRim ? downTo(onRim) : 0;
      driftEnds = Math.min(driftEnds, t > 0 ? t : downTo(z0));
      if (t > 0 && !inside(hole, x + outward.x * drift * driftEnds, y + outward.y * drift * driftEnds)) land = onRim;
    }
    const t = downTo(land);
    const turns = Math.round((hash(s + 6) - 0.5) * 3);
    pieces.push({ from: { x, y, z: z0 }, size, dir: outward, drift, driftEnds: Math.min(driftEnds, t), vz, ...(ceiling ? { ceiling } : {}),
      lands: { t, z: land }, about: Math.PI * hash(s + 7), turned: rests + 2 * Math.PI * turns });
  }
  return { buildingId: o.buildingId, index: o.index, flowId: o.flowId, bottom, top, way, half: { x: hx, y: hy }, tongues, hole, pieces,
    floorBelow: o.floorBelow, roomBelow: o.roomBelow, ceilingAbove: o.ceilingAbove, speed, seed };
}

/** What a break looks like does not change once it has happened; only its age does. */
const shapes = new Map<string, { key: string; shape: Shape }>();

/** A pool's cover once it has fallen in: its pieces come down on the racks. */
function brokenCover(p: PoolComponent, sim: SimulationState): BrokenSlab[] {
  const bs = sim.burstStates?.get(p.id), face = bs?.neighbourFaces?.find(f => f.poolCover);
  if (!bs || !face?.failed || !face.failure) return [];
  const side = p.side || 12, half = side / 2 - (p.wallThickness || 1.5), rim = (p.elevation ?? 0) + (p.depth || 12);
  const rack = (p.elevation ?? 0) + (p.wallThickness || 1.5) + p.rackBottomElevation + p.rackHeight;
  const o = { buildingId: p.id, index: 0, flowId: slabConnectionId(bs.nodeId, face.neighbourNodeId), round: false, hx: half, hy: half,
    bottom: rim, top: rim + (p.coverThickness ?? 0), floorBelow: rack, roomBelow: rack, ceilingAbove: Infinity,
    way: (face.failure.towardNeighbour ? 1 : -1) as 1 | -1, differential: face.failure.differential, seed: bs.breakSizeSeed };
  // (All through: the pieces show every side)
  const first = poolCoverId(p.id);
  let heat = 0, mass = 0;
  for (const n of sim.thermalNodes.values()) if (n.id === first || n.id.startsWith(`${first}-`)) { heat += n.mass * n.temperature; mass += n.mass; }
  return [{ ...remembered(o), age: Math.max(0, sim.time - face.failure.time), ...(mass > 0 ? { coverK: heat / mass } : {}) }];
}

function remembered(o: Parameters<typeof shapeOf>[0]): Shape {
  const key = Object.values(o).join(), id = `${o.buildingId}:${o.index}`;
  let made = shapes.get(id);
  if (made?.key !== key) shapes.set(id, made = { key, shape: shapeOf(o) });
  return made!.shape;
}

/** The slabs of a building that have given way, lowest first; or a pool's cover. */
export function brokenSlabs(c: PlantComponent, sim: SimulationState | null): BrokenSlab[] {
  if (!sim?.burstStates) return [];
  if (c.type === 'pool') return brokenCover(c as PoolComponent, sim);
  const b = c as BuildingComponent;
  if (c.type !== 'building' || !b.floors?.length) return [];
  let rooms: ReturnType<typeof buildingRooms> | null = null;
  const out: BrokenSlab[] = [];
  const gone = (nodeId: string) => !!sim.burstStates!.get(nodeId)?.neighbourFaces?.some(f => f.failed);
  for (const bs of sim.burstStates.values()) {
    if (bs.componentId !== b.id) continue;
    for (const face of bs.neighbourFaces ?? []) {
      if (!face.failed) continue;
      rooms ??= buildingRooms({ elevation: b.elevation ?? 0, height: b.height, floors: b.floors, floorThickness: b.floorThickness, label: b.id });
      const i = rooms.findIndex(r => `${b.id}${r.suffix}` === bs.nodeId);
      const below = rooms[i], above = rooms[i + 1];
      if (!below?.slabAbove || !above) {
        // (The floors were edited under a running plant; the rebuild that follows puts it right)
        continue;
      }
      // Debris falls to the first floor that is still there. (If a floor it
      // has come to rest on goes later, it is drawn at the bottom at once.)
      let lands = i;
      while (lands > 0 && gone(`${b.id}${rooms[lands - 1].suffix}`)) lands--;
      const round = b.shape === 'cylinder';
      const hx = (round ? b.diameter || 40 : b.width || 40) / 2, hy = (round ? b.diameter || 40 : b.length || 40) / 2;
      const f = face.failure;
      const o = { buildingId: b.id, index: below.index, flowId: slabConnectionId(bs.nodeId, face.neighbourNodeId), round, hx, hy, bottom: below.top, top: below.top + below.slabAbove.thickness,
        floorBelow: rooms[lands].bottom, roomBelow: below.bottom, ceilingAbove: above.top, way: f ? (f.towardNeighbour ? 1 : -1) as 1 | -1 : 0 as const,
        differential: f?.differential ?? 0, seed: bs.breakSizeSeed };
      out.push({ ...remembered(o), age: f ? Math.max(0, sim.time - f.time) : Infinity });
    }
  }
  return out.sort((p, q) => p.index - q.index);
}

/** Whether a flow path is the hole a failed slab left, rather than a break in something's wall. */
export function isSlabFlow(conn: SimulationState['flowConnections'][number], sim: SimulationState): boolean {
  const source = conn.burstSourceNodeId ? sim.burstStates?.get(conn.burstSourceNodeId) : undefined;
  return !!source?.neighbourFaces?.some(f => slabConnectionId(source.nodeId, f.neighbourNodeId) === conn.id);
}

/** Changes when a slab breaks (or a rewind mends it), not as its pieces fly. */
export function brokenSlabKey(slabs: readonly BrokenSlab[]): string {
  return slabs.map(s => `${s.buildingId}:${s.index}:${s.way}:${s.speed}:${s.seed}`).join('|');
}

/** Where a broken slab's pieces are now. */
export function piecesNow(s: BrokenSlab): PieceNow[] {
  return s.pieces.map(p => {
    const t = Math.min(s.age, p.lands.t);
    const gone = p.drift * Math.min(t, p.driftEnds);
    const z = s.age >= p.lands.t ? p.lands.z
      : p.ceiling && t > p.ceiling.t ? p.ceiling.z - G * (t - p.ceiling.t) ** 2 / 2
      : p.from.z + p.vz * t - G * t * t / 2;
    return { x: p.from.x + p.dir.x * gone, y: p.from.y + p.dir.y * gone, z, size: p.size, about: p.about,
      angle: p.lands.t > 0 ? p.turned * t / p.lands.t : p.turned };
  });
}

/** The dust it throws the way it went, thinning out over some seconds. */
export function dustNow(s: BrokenSlab): Puff[] {
  if (!(s.age < DUST_S) || s.way === 0) return [];
  const gone = s.age / DUST_S;
  const from = s.way > 0 ? s.top : s.bottom, room = s.way > 0 ? s.ceilingAbove - s.top : s.bottom - s.roomBelow;
  const size = Math.min(s.half.x, s.half.y);
  return Array.from({ length: PUFFS }, (_, k) => {
    const u = s.seed + 900 + k * 3.77;
    const a = 2 * Math.PI * hash(u), r0 = Math.sqrt(hash(u + 1)) * HOLE_REACH;
    // Fast at first, then hanging in the air
    const slowed = 1 - Math.exp(-2.5 * s.age * (0.6 + 0.8 * hash(u + 2)));
    const r = Math.min(size * (0.14 + 0.3 * slowed), room / 2);
    const travel = Math.min(s.speed * 0.9, room - 2 * r) * slowed * (0.3 + 0.7 * hash(u + 3));
    return {
      x: Math.cos(a) * r0 * (s.half.x - r), y: Math.sin(a) * r0 * (s.half.y - r), z: from + s.way * (r + travel), r,
      alpha: 0.5 * Math.min(1, s.age / 0.15) * (1 - gone) ** 1.5,
    };
  });
}
