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
 * The heap sits under the component the pebbles came out of rather than in the
 * middle of the room, so the pile is where the break is.
 */

import { getFuelColor } from './colors';
import { PEBBLE_BED_VOID_FRACTION, PebbleSpillFlow, PebbleHeapState } from '../simulation';

const G = 9.81;
/** Enough to read as a stream; a full chute shear only wants ~60 at a time. */
const MAX_PEBBLES_DRAWN = 240;
/**
 * A spilled pebble is drawn at its REAL diameter, so the stream and the heap
 * keep their true proportions as the camera pulls back - zoomed out, 60 mm
 * pebbles become the hairline trickle a 0.2 m hole really makes beside a heap
 * several metres across. The only floor is a pixel: smaller than that a canvas
 * arc fades to nothing, and a spill that is happening should not disappear
 * altogether.
 *
 * The bed inside the core does NOT do this - it inflates its pebbles to a
 * visible size, because there it is drawing the texture of a solid mass that
 * fills a region whose size is given. Here the size of the thing IS the
 * information.
 */
const MIN_PEBBLE_DIAMETER_PX = 1;
/**
 * Cap on the pebbles drawn over a heap's face. Past this the heap's pebbles
 * are drawn larger than life so the count stays bounded - the same thinning
 * the core's bed uses, and the cone itself is still exactly its real size.
 */
const MAX_HEAP_PEBBLES_DRAWN = 1200;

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
  /** Screen y of the floor they land on. */
  floorY: number;
  /** Screen pixels per metre at the break. */
  pxPerMeter: number;
  /** kg/s of pebbles. */
  massFlow: number;
  /** m/s through the opening. */
  speed: number;
  /** Mass of one pebble, kg. */
  pebbleMass: number;
  /** Pebble diameter, m. */
  pebbleDiameter: number;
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
  /** Pebble diameter on screen, for the pebbles drawn over the cone's face. */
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

/**
 * Place every pebble discharge and every heap in the current view.
 *
 * `floorOf` gives the region a spill lands in; `breakAt` the opening the
 * pebbles leave through (break-fx's anchor, so the stream starts at the crack
 * the view already drew); `sourceAt` the screen x of whatever the pebbles came
 * out of. A spill whose region the view is not drawing is skipped - there is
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
  sourceAt: (sourceMatrixNodeId: string) => number | null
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
      pebbleDiameter: f.pebbleDiameter,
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
      pebbleDiameterPx: h.pebbleDiameter * floor.pxPerMeter,
      color: getFuelColor(h.temperature),
      seed: i * 53.7,
    });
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

  ctx.save();
  ctx.beginPath();
  ctx.moveTo(h.x - h.radiusPx, h.floorY);
  ctx.lineTo(h.x, apexY);
  ctx.lineTo(h.x + h.radiusPx, h.floorY);
  ctx.closePath();
  ctx.fillStyle = h.color;
  ctx.fill();
  ctx.strokeStyle = '#333';
  ctx.lineWidth = 1;
  ctx.stroke();

  // Individual pebbles over the cone's face, at their real size, on the same
  // hex pitch and with the same jitter the bed in the core is drawn with.
  // Thinned only when there would be too many to draw: the cone's own size is
  // never touched, so the heap stays true to scale however far out the camera
  // is - it is the texture on its face that gets coarse.
  const faceAreaPx = h.radiusPx * h.heightPx;
  const d = Math.max(
    h.pebbleDiameterPx,
    Math.sqrt(faceAreaPx / (MAX_HEAP_PEBBLES_DRAWN * 0.866)),
  );
  if (d * 3 < Math.min(h.radiusPx, h.heightPx)) {
    ctx.clip();
    ctx.fillStyle = h.color;
    const r = d / 2;
    let row = 0;
    for (let cy = h.floorY - r; cy > apexY; cy -= d * 0.866, row++) {
      const xStart = h.x - h.radiusPx + (row % 2 === 1 ? r : 0);
      let col = 0;
      for (let cx = xStart + r; cx < h.x + h.radiusPx; cx += d, col++) {
        const jx = (hash(h.seed + row * 31.4 + col * 7.7) - 0.5) * r * 0.6;
        const jy = (hash(h.seed + row * 17.3 + col * 23.1) - 0.5) * r * 0.4;
        ctx.beginPath();
        ctx.arc(cx + jx, cy + jy, r * 0.95, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
    }
  }
  ctx.restore();
}

/**
 * Draw one stream of pebbles falling out of a break onto the floor below.
 *
 * The count is the discharge's own pebbles per second times the time one takes
 * to fall, so the stream thins out as the bed empties and the Beverloo rate
 * tails off, and stops dead when the opening jams. `timeMs` animates it.
 */
export function drawPebbleStream(
  ctx: CanvasRenderingContext2D,
  s: PebbleStream,
  timeMs: number
): void {
  const ppm = s.pxPerMeter;
  if (!(s.massFlow > 0) || !(ppm > 0) || !(s.pebbleMass > 0)) return;

  // How long one pebble is in the air: the fall from the hole to the floor,
  // at the launch velocity's own downward component.
  const drop = Math.max(0, (s.floorY - s.y) / ppm);
  const vy = s.speed * Math.sin(s.angle);
  const flight = (Math.sqrt(vy * vy + 2 * G * drop) - vy) / G;
  if (!(flight > 0)) return;

  const perSecond = s.massFlow / s.pebbleMass;
  const count = Math.min(MAX_PEBBLES_DRAWN, Math.round(perSecond * flight));
  if (count < 1) return;

  const r = Math.max(MIN_PEBBLE_DIAMETER_PX, s.pebbleDiameter * ppm) / 2;
  const dx = Math.cos(s.angle), dy = Math.sin(s.angle);
  const t = timeMs / 1000;

  ctx.save();
  ctx.fillStyle = s.color;
  ctx.strokeStyle = '#333';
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
