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
import { parseColor } from './incandescence';
import { PEBBLE_BED_VOID_FRACTION, PebbleSpillFlow, PebbleHeapState } from '../simulation';

const G = 9.81;
/** Enough to read as a stream; a full chute shear only wants ~60 at a time. */
const MAX_PEBBLES_DRAWN = 240;
/**
 * Spilled pebbles are drawn at twice their real diameter.
 *
 * This is the one deliberate exaggeration in here, and it is small and
 * uniform: pebbles SCALE with the camera, so the stream and the heap keep
 * their proportions against each other and against the plant, but at true
 * size a 60 mm pebble is about a pixel at the zoom the plant is usually looked
 * at, which is too fine to read. Doubling costs a factor of two in apparent
 * pebble size and buys a stream and a heap texture that are legible without
 * going in close.
 *
 * It applies to the pebbles ONLY. The heap's cone, and the width of the
 * falling column, are real dimensions and are drawn at real size - they are
 * the things whose size carries information. (The column's lower limit of one
 * pebble across is drawn at the exaggerated pebble, so the chain of pebbles
 * still sits inside its own column.)
 *
 * The bed inside the core exaggerates more freely still, because there the
 * pebbles are the texture of a solid mass whose extent the core already gives.
 */
const PEBBLE_DRAW_SCALE = 2;
/** Below a pixel a canvas arc fades to nothing, and a spill that is happening
 *  should not disappear altogether. */
const MIN_PEBBLE_DIAMETER_PX = 1;
/**
 * Cap on the pebbles drawn over a heap's face. Past this the heap's pebbles
 * are drawn larger than life so the count stays bounded - the same thinning
 * the core's bed uses, and the cone itself is still exactly its real size.
 */
const MAX_HEAP_PEBBLES_DRAWN = 1200;

/** Diameter a pebble of `d` metres is drawn at, in metres (see PEBBLE_DRAW_SCALE). */
export function drawnPebbleDiameter(d: number): number {
  return d * PEBBLE_DRAW_SCALE;
}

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
      pebbleDiameterPx: drawnPebbleDiameter(h.pebbleDiameter) * floor.pxPerMeter,
      // The SURFACE temperature, not the pile's mean: the outside of the heap
      // is the only part anything can see glowing, and with the shells it can
      // sit well below the middle.
      color: getFuelColor(h.surfaceTemperature),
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
  // Rim in the heap's own colour, darkened - at a distance the rim is most of
  // a small cone, and a fixed dark one turned the whole heap into the outline
  // colour instead of hot graphite
  ctx.strokeStyle = pebbleRimColor(h.color);
  ctx.lineWidth = 1;
  ctx.stroke();

  // Individual pebbles over the cone's face, on the same hex pitch and with
  // the same jitter the bed in the core is drawn with. Thinned only when there
  // would be too many to draw: the cone's own size is never touched, so the
  // heap stays true to scale however far out the camera is - it is the texture
  // on its face that gets coarse.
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
        // Only outline a pebble big enough for the line not to swallow it
        if (r > 2) ctx.stroke();
      }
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
      s.orificeDiameter, drawnPebbleDiameter(s.pebbleDiameter), v0, v);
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
 * a 60 mm pebble is under a pixel. Both are real dimensions; nothing here is
 * inflated to be seen.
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

  const r = Math.max(
    MIN_PEBBLE_DIAMETER_PX, drawnPebbleDiameter(s.pebbleDiameter) * ppm) / 2;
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
