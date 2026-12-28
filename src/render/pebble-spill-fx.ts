/**
 * Pebble-spill effects: the stream of fuel pebbles pouring out of a break in a
 * pebble bed, and the heap they pile up into where they land.
 *
 * Nothing here decides anything about the spill. The simulation's own
 * `pebbleSpillFlows` gives the discharge (Beverloo through the torn opening)
 * and `pebbleHeapStates` gives each heap's cone at the angle of repose - the
 * same cone its cooling is computed from - so what is drawn is what the model
 * is doing, at the view's own metres-to-pixels:
 *
 *   - the number of pebbles in flight is the discharge divided by the mass of
 *     one pebble, times how long one takes to fall, so a 0.2 m chute shear
 *     pours a steady stream and a jammed hole (an opening under ~1.5 pebble
 *     diameters passes gas but no pebbles) draws nothing at all;
 *   - they leave at the discharge's own velocity, W / (rho_bulk A), which for
 *     granular flow is a slow dribble rather than a jet, and fall under
 *     gravity onto the floor of the region they are landing in;
 *   - the heap grows as a cone at the real angle of repose, and both the
 *     falling pebbles and the heap are drawn in the same temperature colour
 *     the bed itself uses, so a spilled core that is heating up under its own
 *     decay heat glows the way the bed would.
 *
 * The pebbles are drawn at the size they are in the core, which is larger than
 * life where a real one would be too small to see (pebble-bed-shape.ts
 * drawnPebbleDiameter). The heap's cone and the falling column's width are
 * real, since their size is information; the column's lower limit of one
 * pebble across is the drawn pebble, so the chain of pebbles sits inside it.
 *
 * The heap sits under the component the pebbles came out of rather than in the
 * middle of the room, so the pile is where the break is.
 */

import { getFuelColor } from './colors';
import { parseColor } from './incandescence';
import { PEBBLE_BED_VOID_FRACTION, PebbleSpillFlow, PebbleHeapState } from '../simulation';

const G = 9.81;
/** Enough to read as a stream; a full chute shear only wants ~60 at a time. */
const MAX_PEBBLES_DRAWN = 240;
/**
 * The rim round a pebble or a heap: its own colour, darkened.
 *
 * Not a fixed near-black. A 1 px rim is a negligible part of a big cone but
 * most of a small one, so a fixed dark rim turned a heap into a grey wedge the
 * moment the camera pulled back - the heap stopped looking like hot graphite
 * and started looking like the outline colour. Shading its own colour instead
 * means that whatever the rim covers, the thing still reads as pebbles at the
 * temperature they are.
 */
export function pebbleRimColor(css: string): string {
  const c = parseColor(css);
  const k = 0.55;
  return `rgb(${Math.round(c.r * k)}, ${Math.round(c.g * k)}, ${Math.round(c.b * k)})`;
}

/** Deterministic per-pebble noise, so a stream does not shimmer between frames. */
function hash(n: number): number {
  const x = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return x - Math.floor(x);
}

/** One pebble discharge, placed in the current view. */
export interface PebbleStream {
  /** Where the pebbles leave the component. */
  x: number;
  y: number;
  /** Direction they leave in (radians, screen coordinates). */
  angle: number;
  /** Screen y of what they land on: the floor, or the heap there. */
  floorY: number;
  /** Screen pixels per metre at the break. */
  pxPerMeter: number;
  /** kg/s of pebbles. */
  massFlow: number;
  /** m/s through the opening. */
  speed: number;
  /** Mass of one pebble, kg. */
  pebbleMass: number;
  /** Diameter the pebbles are drawn at, m. */
  drawnDiameter: number;
  /** Diameter of the hole they are coming out of, m - the stream's width. */
  orificeDiameter: number;
  /** Temperature colour of the pebbles coming out. */
  color: string;
  seed: number;
}

/** One heap of spilled pebbles, placed in the current view. */
export interface PebbleHeapMark {
  /** Centre of the cone's base. */
  x: number;
  /** Screen y of the floor the cone stands on. */
  floorY: number;
  /** Half-width and height of the cone on screen. */
  radiusPx: number;
  heightPx: number;
  /** Diameter on screen the pebbles in the cone are drawn at. */
  pebbleDiameterPx: number;
  /** Temperature colour of the heap. */
  color: string;
  seed: number;
}

/**
 * Mass of one pebble. The bed's bulk density is the pebble density times the
 * packed solid fraction, so this is the pebble the simulation's own mass flow
 * is made of - the stream cannot drift out of step with the drain rate.
 */
export function pebbleMass(bulkDensity: number, pebbleDiameter: number): number {
  const solidDensity = bulkDensity / (1 - PEBBLE_BED_VOID_FRACTION);
  return solidDensity * (Math.PI / 6) * Math.pow(pebbleDiameter, 3);
}

/**
 * Where a region's floor is on screen and how wide it is, for a heap standing
 * on it or a stream landing on it.
 */
export interface RegionFloor {
  /** Screen y of the floor. */
  y: number;
  /** Horizontal extent of the region on screen. */
  x0: number;
  x1: number;
  pxPerMeter: number;
}

/** How long one pebble is in the air, s: the fall from the hole, at the launch velocity's own downward component. */
function flightTime(s: PebbleStream): number {
  const drop = Math.max(0, (s.floorY - s.y) / s.pxPerMeter);
  const vy = s.speed * Math.sin(s.angle);
  return (Math.sqrt(vy * vy + 2 * G * drop) - vy) / G;
}

/**
 * Place every pebble discharge and every heap in the current view.
 *
 * `floorOf` gives the region a spill lands in; `breakAt` the opening the
 * pebbles leave through (break-fx's anchor, so the stream starts at the crack
 * the view already drew); `sourceAt` the screen x of whatever the pebbles came
 * out of; `drawnDiameter` the size (m) that bed's pebbles are drawn at. A spill whose region the view is not drawing is skipped - there is
 * nowhere to put it.
 *
 * A heap piles up under the HOLE it fell out of, not under the middle of the
 * vessel: pebbles land where the stream puts them. It falls back to the source
 * component only if the view cannot place that hole.
 */
export function collectPebbleSpill(
  flows: PebbleSpillFlow[],
  heaps: PebbleHeapState[],
  bedTemperature: (bedMatrixNodeId: string) => number | undefined,
  floorOf: (regionNodeId: string) => RegionFloor | null,
  breakAt: (breakNodeId: string) => { x: number; y: number; angle: number } | null,
  sourceAt: (sourceMatrixNodeId: string) => number | null,
  drawnDiameter: (bedMatrixNodeId: string) => number,
): { streams: PebbleStream[]; heapMarks: PebbleHeapMark[] } {
  const streams: PebbleStream[] = [];
  for (let i = 0; i < flows.length; i++) {
    const f = flows[i];
    if (!(f.massFlow > 0)) continue;
    const floor = floorOf(f.regionNodeId);
    const hole = breakAt(f.breakNodeId);
    if (!floor || !hole) continue;
    const T = bedTemperature(f.bedMatrixNodeId);
    // Granular discharge velocity: the mass flow through the orifice's own
    // area at the bed's bulk density. Slow, which is what a draining hopper
    // looks like.
    const area = (Math.PI / 4) * f.orificeDiameter * f.orificeDiameter;
    streams.push({
      x: hole.x,
      y: hole.y,
      angle: hole.angle,
      floorY: floor.y,
      pxPerMeter: floor.pxPerMeter,
      massFlow: f.massFlow,
      speed: f.massFlow / (f.bulkDensity * area),
      pebbleMass: pebbleMass(f.bulkDensity, f.pebbleDiameter),
      drawnDiameter: drawnDiameter(f.bedMatrixNodeId),
      orificeDiameter: f.orificeDiameter,
      color: getFuelColor(T ?? 300),
      seed: i * 97.3,
    });
  }

  const heapMarks: PebbleHeapMark[] = [];
  for (let i = 0; i < heaps.length; i++) {
    const h = heaps[i];
    const floor = floorOf(h.regionNodeId);
    if (!floor) continue;
    const radiusPx = h.radius * floor.pxPerMeter;
    const landing = h.fedByBreakNodeId ? breakAt(h.fedByBreakNodeId)?.x : undefined;
    const centre = landing ?? sourceAt(h.sourceMatrixNodeId) ?? (floor.x0 + floor.x1) / 2;
    heapMarks.push({
      // Kept within the room it is in: a pile cannot stand through a wall
      x: Math.min(Math.max(centre, floor.x0 + radiusPx), floor.x1 - radiusPx),
      floorY: floor.y,
      radiusPx,
      heightPx: h.height * floor.pxPerMeter,
      pebbleDiameterPx: drawnDiameter(h.sourceMatrixNodeId) * floor.pxPerMeter,
      // The SURFACE temperature, not the pile's mean: the outside of the heap
      // is the only part anything can see glowing, and with the shells it can
      // sit well below the middle.
      color: getFuelColor(h.surfaceTemperature),
      seed: i * 53.7,
    });
  }

  // Pebbles land on the pile that is there already, at its height where they come down
  for (const s of streams) {
    const x = s.x + Math.cos(s.angle) * s.speed * flightTime(s) * s.pxPerMeter;
    const floorY = s.floorY;
    for (const h of heapMarks) {
      if (h.floorY !== floorY || Math.abs(x - h.x) >= h.radiusPx) continue;
      s.floorY = Math.min(s.floorY, floorY - h.heightPx * (1 - Math.abs(x - h.x) / h.radiusPx));
    }
  }

  return { streams, heapMarks };
}

/**
 * Draw one heap: the cone it makes, with pebbles over its face so it reads as
 * loose spheres rather than a solid wedge. A heap holding only the factory's
 * seed mass is a few centimetres across and comes out as nothing, so there is
 * no test anywhere for whether a spill has started.
 */
export function drawPebbleHeap(ctx: CanvasRenderingContext2D, h: PebbleHeapMark): void {
  if (!(h.radiusPx >= 1 && h.heightPx >= 1)) return;
  const apexY = h.floorY - h.heightPx;
  const d = h.pebbleDiameterPx, r = d / 2;
  // Rims in the heap's own colour, darkened - at a distance the rim is most of
  // a small cone, and a fixed dark one turned the whole heap into the outline
  // colour instead of hot graphite
  const rim = pebbleRimColor(h.color);

  ctx.save();
  ctx.strokeStyle = rim;
  ctx.lineWidth = 1;
  // The cone, drawn in by `inset` from its sloping sides
  const slope = h.heightPx / h.radiusPx;
  const cone = (inset: number) => {
    ctx.beginPath();
    ctx.moveTo(h.x - h.radiusPx + inset / slope, h.floorY);
    ctx.lineTo(h.x, apexY + inset);
    ctx.lineTo(h.x + h.radiusPx - inset / slope, h.floorY);
    ctx.closePath();
    ctx.fill();
  };
  if (d >= h.heightPx) {
    // Lower than one pebble: only the cone has a size to show
    ctx.fillStyle = h.color;
    cone(0);
    ctx.stroke();
    ctx.restore();
    return;
  }

  // As the bed in the core is drawn: the gaps in shade to a radius under the
  // surface, and every pebble whose centre is in the cone on the same hex
  // pitch with the same jitter, standing on the floor
  ctx.beginPath();
  ctx.rect(h.x - h.radiusPx - d, apexY - d, 2 * (h.radiusPx + d), h.heightPx + d);
  ctx.clip();
  ctx.fillStyle = rim;
  cone(r);
  ctx.fillStyle = h.color;
  const across = Math.ceil(h.radiusPx / d) + 1;
  let row = 0;
  for (let cy = h.floorY - r; cy > apexY; cy -= d * 0.866, row++) {
    for (let col = -across; col <= across; col++) {
      const cx = h.x + col * d + (row % 2) * r;
      const jx = (hash(h.seed + row * 31.4 + col * 7.7) - 0.5) * r * 0.6;
      const jy = (hash(h.seed + row * 17.3 + col * 23.1) - 0.5) * r * 0.4;
      if (h.floorY - cy - jy > h.heightPx - Math.abs(cx + jx - h.x) * slope) continue;
      ctx.beginPath();
      ctx.arc(cx + jx, cy + jy, r * 0.95, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }
  ctx.restore();
}

/**
 * The falling stream's cross-section where it has reached speed `v`, having
 * left a `orificeDiameter` hole at `v0`.
 *
 * Continuity first: the same mass flow through a faster stream needs less
 * cross-section, so A v = A0 v0 and D = D0 sqrt(v0/v). That is why a pouring
 * stream of water tapers.
 *
 * But a stream of 60 mm spheres cannot neck below 60 mm. Once continuity
 * would ask for less than one pebble across, the stream has run out of
 * cross-section to give up and satisfies the mass flow the only way left to
 * it: GAPS, with the pebbles strung further and further apart as they
 * accelerate. So the diameter stops at one pebble and the stream goes sparse
 * instead, `fill` being how densely packed it still is (1 while continuity
 * governs). A long drop therefore ends in a thin, broken chain of pebbles
 * rather than an ever-thinner solid rod.
 *
 * Exported for testing.
 */
export function fallingColumnSection(
  orificeDiameter: number, pebbleDiameter: number, v0: number, v: number,
): { diameter: number; fill: number } {
  if (!(v > 0) || !(v0 > 0)) return { diameter: 0, fill: 0 };
  const continuity = orificeDiameter * Math.sqrt(v0 / v);
  const diameter = Math.max(pebbleDiameter, continuity);
  // Area it would want over the area it has: 1 until it is one pebble wide
  const fill = Math.min(1, (continuity / diameter) ** 2);
  return { diameter, fill };
}

/**
 * The falling column of pebbles itself, as opposed to the individual pebbles
 * in it: the body of material between the hole and the floor.
 *
 * It starts as wide as the hole and NECKS DOWN as it falls, by continuity
 * (fallingColumnSection), until it is one pebble across - after which it goes
 * sparse instead, and is drawn fainter in proportion. So a full-bore chute
 * shear pours a thick column that tapers and breaks up into a thin chain by
 * the time it reaches the floor, and a nearly jammed hole draws a faint
 * thread. Both fall out of the discharge, with nothing to set.
 *
 * Every dimension in it is real - the width is the orifice's, at the view's
 * own metres-to-pixels. That is what carries a spill at a zoom where the
 * pebbles themselves are sub-pixel, without drawing anything bigger than it
 * is.
 */
function drawFallingColumn(
  ctx: CanvasRenderingContext2D,
  s: PebbleStream,
  flight: number
): void {
  const ppm = s.pxPerMeter;
  const v0 = s.speed;
  if (!(v0 > 0)) return;
  const dx = Math.cos(s.angle), dy = Math.sin(s.angle);

  // Walk the trajectory, taking the stream's own section at each step
  const STEPS = 20;
  type Rib = { lx: number; ly: number; rx: number; ry: number; fill: number };
  const ribs: Rib[] = [];
  for (let i = 0; i <= STEPS; i++) {
    const tau = (i / STEPS) * flight;
    const px = s.x + dx * v0 * tau * ppm;
    const py = s.y + dy * v0 * tau * ppm + 0.5 * G * tau * tau * ppm;
    const vx = v0 * dx;
    const vyr = v0 * dy + G * tau;
    const v = Math.hypot(vx, vyr);
    if (!(v > 0)) continue;
    // The one-pebble lower limit is the DRAWN pebble, so the chain of pebbles
    // still sits inside its own column. The width itself is the real orifice.
    const sec = fallingColumnSection(
      s.orificeDiameter, s.drawnDiameter, v0, v);
    const w = sec.diameter * ppm;
    const nx = -vyr / v, ny = vx / v;   // normal to the path
    ribs.push({
      lx: px + nx * w / 2, ly: py + ny * w / 2,
      rx: px - nx * w / 2, ry: py - ny * w / 2,
      fill: sec.fill,
    });
  }
  if (ribs.length < 2) return;

  // Segment by segment, so the stream can fade as it breaks up
  ctx.save();
  ctx.fillStyle = s.color;
  for (let i = 0; i + 1 < ribs.length; i++) {
    const a = ribs[i], b = ribs[i + 1];
    ctx.globalAlpha = 0.55 * 0.5 * (a.fill + b.fill);
    ctx.beginPath();
    ctx.moveTo(a.lx, a.ly);
    ctx.lineTo(b.lx, b.ly);
    ctx.lineTo(b.rx, b.ry);
    ctx.lineTo(a.rx, a.ry);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
}

/**
 * Draw one stream of pebbles falling out of a break onto the floor below.
 *
 * The count is the discharge's own pebbles per second times the time one takes
 * to fall, so the stream thins out as the bed empties and the Beverloo rate
 * tails off, and stops dead when the opening jams. `timeMs` animates it.
 *
 * The pebbles are drawn over the COLUMN they make (see drawFallingColumn),
 * which is what keeps a spill legible once the camera is far enough back that
 * a pebble is a few pixels.
 */
export function drawPebbleStream(
  ctx: CanvasRenderingContext2D,
  s: PebbleStream,
  timeMs: number
): void {
  const ppm = s.pxPerMeter;
  if (!(s.massFlow > 0) || !(ppm > 0) || !(s.pebbleMass > 0)) return;

  const flight = flightTime(s);
  if (!(flight > 0)) return;

  const perSecond = s.massFlow / s.pebbleMass;
  const count = Math.min(MAX_PEBBLES_DRAWN, Math.round(perSecond * flight));
  if (count < 1) return;

  const r = s.drawnDiameter * ppm / 2;
  const dx = Math.cos(s.angle), dy = Math.sin(s.angle);
  const t = timeMs / 1000;

  drawFallingColumn(ctx, s, flight);

  ctx.save();
  ctx.fillStyle = s.color;
  ctx.strokeStyle = pebbleRimColor(s.color);
  ctx.lineWidth = 1;
  for (let k = 0; k < count; k++) {
    const seed = s.seed + k * 13.37;
    // Each pebble gets its own phase in the stream, so they come out as a
    // ragged dribble rather than in lockstep
    const tau = ((t / flight + hash(seed)) % 1) * flight;
    // Pebbles leave the opening across its width, not all from one point, so
    // the ribbon is as wide as the hole really is
    const spread = (hash(seed + 1) - 0.5) * s.orificeDiameter * ppm;
    const px = s.x + dx * s.speed * tau * ppm - dy * spread;
    const py = s.y + dy * s.speed * tau * ppm + dx * spread + 0.5 * G * tau * tau * ppm;
    ctx.beginPath();
    ctx.arc(px, py, r, 0, Math.PI * 2);
    ctx.fill();
    if (r > 2) ctx.stroke();
  }
  ctx.restore();
}

/** Draw every heap, then every stream falling onto them. */
export function drawPebbleSpill(
  ctx: CanvasRenderingContext2D,
  spill: { streams: PebbleStream[]; heapMarks: PebbleHeapMark[] },
  timeMs: number
): void {
  for (const h of spill.heapMarks) drawPebbleHeap(ctx, h);
  for (const s of spill.streams) drawPebbleStream(ctx, s, timeMs);
}
