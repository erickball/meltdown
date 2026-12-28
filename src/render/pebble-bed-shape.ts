/**
 * The shape a pebble bed is drawn with, shared by the 2.5D and 3D views.
 *
 * Pebbles are dropped in at the middle of the top, so they lie in a cone at
 * their angle of repose; at the bottom the floor funnels them into a defuel
 * chute that runs down out of the vessel. The simulation has the bed as a
 * plain cylinder (innerDiameter by activeFuelHeight), with a chute only in
 * what a break lower down can let out (operators/pebble-spill.ts). DRAWING
 * ONLY: nothing the simulation computes reads this.
 *
 * The cones hold what the simulated cylinder holds: the straight part is
 * shorter than activeFuelHeight by just what the heap and the hopper contain.
 * Only the pebbles standing in the chute are extra (a few percent).
 *
 * Heights are metres above the nominal bottom of the bed (the bottom of the
 * simulated cylinder), radii metres from its axis.
 */
import { PEBBLE_REPOSE_ANGLE } from '../simulation';

/** Slope of the hopper floor from the horizontal, as HTR-PM's is: steeper than the pebbles' repose, so they roll. */
const HOPPER_ANGLE = 30 * Math.PI / 180;
/** Bore of the chute in pebble diameters: wide enough that pebbles do not bridge across it. */
const CHUTE_BORE_PEBBLES = 8;

export interface PebbleBedShape {
  radius: number;
  chuteRadius: number;
  /** Bottom of the chute. */
  chuteBottom: number;
  /** Where the hopper meets the chute. */
  hopperBottom: number;
  /** Where the hopper meets the straight side. */
  hopperTop: number;
  /** Where the as-built heap meets the side. */
  shoulder: number;
  /** The as-built heap's peak. */
  apex: number;
}

/** `floor` is the height the chute runs down to (negative: below the bed), `chuteBore` its bore where it is a pipe with one. */
export function pebbleBedShape(radius: number, height: number, pebbleDiameter: number, floor: number, chuteBore = CHUTE_BORE_PEBBLES * pebbleDiameter): PebbleBedShape {
  if (!(radius > 0) || !(height > 0) || !(pebbleDiameter > 0) || !Number.isFinite(floor)) {
    throw new Error(`[pebbleBedShape] radius ${radius} m, height ${height} m, pebbles ${pebbleDiameter} m, chute floor ${floor} m`);
  }
  const chuteRadius = Math.min(chuteBore, radius) / 2;
  // A bed wider than it is tall has no room for cones this steep: flatten both alike
  const flatten = Math.min(1, height / radius);
  const heap = radius * Math.tan(PEBBLE_REPOSE_ANGLE) * flatten;
  const hopper = (radius - chuteRadius) * Math.tan(HOPPER_ANGLE) * flatten;
  const k = chuteRadius / radius;
  /** Height of plain cylinder holding what the hopper does. */
  const hopperHolds = hopper * (1 + k + k * k) / 3;
  // The hopper dips below the nominal bottom by what it narrows, unless there is no room under the bed
  const hopperTop = Math.max(hopperHolds, floor + hopper);
  const shoulder = hopperTop + height - hopperHolds - heap / 3;
  const hopperBottom = hopperTop - hopper;
  return { radius, chuteRadius, chuteBottom: Math.min(floor, hopperBottom), hopperBottom, hopperTop, shoulder, apex: shoulder + heap };
}

/** Smallest a pebble is drawn, px, and the most of them drawn across a bed's section. */
const MIN_DRAWN_PX = 5, MAX_DRAWN = 1200;

/**
 * Diameter (m) the 2.5D view draws a bed's pebbles at, with `pxPerMeter` at
 * the bed: life size, unless that is too small to see or would take too many
 * of them. The pebbles in its chute, falling out of a break and lying in a
 * heap are the same ones, and are drawn at this size too.
 */
export function drawnPebbleDiameter(s: PebbleBedShape, pebbleDiameter: number, pxPerMeter: number): number {
  const area = 2 * s.radius * (s.apex - s.hopperBottom);
  return Math.max(pebbleDiameter, MIN_DRAWN_PX / pxPerMeter, Math.sqrt(area / (MAX_DRAWN * 0.866)));
}

/** Inside radius of the space the pebbles stand in at height z (0 below the chute). */
export function bedRadiusAt(s: PebbleBedShape, z: number): number {
  if (z >= s.hopperTop) return s.radius;
  if (z >= s.hopperBottom) return s.chuteRadius + (s.radius - s.chuteRadius) * (z - s.hopperBottom) / (s.hopperTop - s.hopperBottom);
  return z >= s.chuteBottom ? s.chuteRadius : 0;
}

/** Volume of pebbles when the heap's peak is at `apex` (the heap keeps its slope as the bed goes down). */
function volumeBelow(s: PebbleBedShape, apex: number): number {
  const slope = (s.apex - s.shoulder) / s.radius;
  const N = 400, top = Math.min(apex, s.apex), dz = (top - s.chuteBottom) / N;
  if (!(dz > 0)) return 0;
  let v = 0;
  for (let i = 0; i < N; i++) {
    const z = s.chuteBottom + (i + 0.5) * dz;
    const r = Math.min(bedRadiusAt(s, z), (apex - z) / slope);
    v += Math.PI * r * r * dz;
  }
  return v;
}

/**
 * Height of the heap's peak with `fill` of the as-built pebbles left. A bed
 * draining from below goes down as one body with its surface unchanged while
 * it is deep, so the cone is simply lowered. `below` is what a pipe under the
 * chute holds (m3), which is the last to run out. More than the as-built
 * pebbles (a full bed is, by rounding: its mass and its burn-off are
 * integrated apart) lift the heap up the straight side.
 */
export function bedApexAt(s: PebbleBedShape, fill: number, below = 0): number {
  if (!(fill >= 0 && fill < Infinity)) throw new Error(`[pebbleBedShape] bed fill fraction ${fill}`);
  if (fill >= 1) return s.apex + (fill - 1) * (volumeBelow(s, s.apex) + below) / (Math.PI * s.radius * s.radius);
  const want = fill * (volumeBelow(s, s.apex) + below) - below;
  if (want <= 0) return s.chuteBottom;
  let lo = s.chuteBottom, hi = s.apex;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (volumeBelow(s, mid) < want) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

/** How full the pipe under the chute is, holding `below` m3, with `fill` of the as-built pebbles left. */
export function chutePipeFillAt(s: PebbleBedShape, fill: number, below: number): number {
  return Math.min(1, fill * (volumeBelow(s, s.apex) + below) / below);
}

/** A length of the bed: heights and the radius at each. */
export interface BedPiece { from: number; to: number; radiusFrom: number; radiusTo: number }

/**
 * The bed with the heap's peak at `apex`, bottom to top: what is left in the
 * chute, the hopper and the straight side, each up to where the surface meets
 * the wall, and the heap from there. A piece with nothing in it has no length.
 */
export function bedPieces(s: PebbleBedShape, apex: number): { chute: BedPiece; hopper: BedPiece; side: BedPiece; heap: BedPiece } {
  const slope = (s.apex - s.shoulder) / s.radius;
  // Where the surface meets the wall: on the side, else on the hopper, else in the chute, else it is a heap on the chute's floor
  let meets = apex - slope * s.radius;
  if (meets < s.hopperTop) {
    const widens = (s.radius - s.chuteRadius) / (s.hopperTop - s.hopperBottom);
    meets = (apex - slope * (s.chuteRadius - widens * s.hopperBottom)) / (1 + slope * widens);
    if (!(meets >= s.hopperBottom)) meets = Math.max(s.chuteBottom, apex - slope * s.chuteRadius);
  }
  const piece = (from: number, to: number, radiusFrom: number, radiusTo: number): BedPiece => {
    if (meets >= to) return { from, to, radiusFrom, radiusTo };
    const top = Math.max(from, meets);
    return { from, to: top, radiusFrom, radiusTo: radiusFrom + (radiusTo - radiusFrom) * (top - from) / (to - from) };
  };
  return {
    chute: piece(s.chuteBottom, s.hopperBottom, s.chuteRadius, s.chuteRadius),
    hopper: piece(s.hopperBottom, s.hopperTop, s.chuteRadius, s.radius),
    side: { from: s.hopperTop, to: Math.max(s.hopperTop, meets), radiusFrom: s.radius, radiusTo: s.radius },
    heap: { from: meets, to: Math.max(meets, apex), radiusFrom: Math.max(0, (apex - meets) / slope), radiusTo: 0 },
  };
}

/** Height of the pebbles' surface at radius r, with the heap's peak at `apex`. */
export function bedSurfaceAt(s: PebbleBedShape, apex: number, r: number): number {
  return apex - Math.abs(r) * (s.apex - s.shoulder) / s.radius;
}
