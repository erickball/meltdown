/**
 * Generator for the SPENT FUEL POOL career level's plant JSON.
 *
 * This script is the SOURCE OF TRUTH for
 * `src/game-mode/levels/spent-fuel-pool.json`: the terrain is a 46 x 32 height
 * field (1472 numbers) that nobody should be editing by hand, and the site's
 * elevations only work because every structure stands on a deliberately FLAT
 * bench. Change the map here and re-run:
 *
 *   npx tsx scripts/gen-spent-fuel-pool.ts
 *
 * The site is a hillside with a CUT in it. North of y = 75 m is the upper
 * bench, a flat pad at +13 m with the supply yard on it. South of y = 70 m is
 * the terrace, flat at +6.7 m, and between them a 6.3 m bank. The pool is
 * built into that bank: its rim is level with the bench behind it, and its
 * south face stands bare from the terrace up. The terrace is level with the
 * TOP OF THE FUEL, so that is where a crack in the bare face stops leaking.
 *
 *   x <= 100 m    the bench and, below it, the terrace with the two tanks
 *   100..176 m    the hillside, falling to +2 m
 *   176..218 m    the shore bench, +2.0 m down to +1.4 m
 *   218..234 m    the beach face, +1.4 m down to -2 m
 *   x >=  234 m   the sea floor, falling away offshore from -2 m to -9 m by
 *                 x = 290 m and flat beyond, declared as the water body `sea`
 *                 with its surface at 0 m.
 *
 * What there is to work with, and what each costs:
 *   - THE SEA never runs out. The yard's pump (a vertical wet-pit machine
 *     delivered DRY, its motor on a 6 m column - `pump-service-water-lp` in
 *     component-presets.ts) has to stand IN it to prime, and the tsunami
 *     takes whatever is down there: it runs to +6 m, just under the terrace.
 *   - THE TANKS, PUMPED. The same pump beside a tank on the terrace floods
 *     from it and can use nearly all of it. Safe from the wave, but finite,
 *     and everything above the crack's foot runs straight out again.
 *   - TANK A, UNPUMPED. Its water starts TANK_A.head metres above the pool's
 *     rim, so over the rim only the top slice of it runs in by itself, and
 *     that is not enough however it is timed. Let in low through the pool's
 *     wall, just above the crack's foot, nearly all of it will come - which
 *     is enough if the line is throttled to a trickle and held shut until the
 *     pool has drained to the crack's foot.
 *
 * THE NOISE (added 2026-09-08) exists to stop the site reading as a ramp
 * between two shelves, and it is applied in the two ways that cannot damage
 * any of those numbers:
 *   - a LATERAL warp (the profile is read at x + shift(y)), which bends the
 *     coastline and the contours without changing what heights exist. The
 *     profile is monotone in x on the beach face and the warp's own gradient
 *     is far smaller than 1, so the warped face is monotone too: there are no
 *     closed hollows below sea level to strand dry water.
 *   - a VERTICAL fractal-noise term that fades out below the shore bench
 *     (nothing at or under +2.2 m moves at all) and beside the cut bench, so
 *     the bench stays flat, its lip stays above it, and the shore bench stays
 *     inside the +1.4..+2.0 m band the suction-lift check is measured on.
 * Every one of those invariants is ASSERTED below - if a seed change breaks
 * one, this script throws instead of writing a quietly broken level.
 */

import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { buildTerrainModel, cellAt, terrainHeightAt } from '../src/simulation/terrain';

const OUT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..', 'src', 'game-mode', 'levels', 'spent-fuel-pool.json');

// ---------------------------------------------------------------------------
// Terrain
// ---------------------------------------------------------------------------

const CELL = 5;
/**
 * The SITE: the 59 x 31 cells (x = 0..290, y = 0..150 m) every number and
 * check below is written in. Cell indices in this file are site indices.
 */
const COLS = 59;
const ROWS = 31;
/**
 * Open country round the site on every side, in cells (80 m), so the player
 * has room to look round it. It is the same landscape carried on - the
 * plateau inland, the coast running north and south, the deep sea flat
 * offshore - and none of the site's cells change: they are computed from the
 * same site indices, negative out here.
 */
const MARGIN = 16;
const GRID_COLS = COLS + 2 * MARGIN;
const GRID_ROWS = ROWS + 2 * MARGIN;
/**
 * y is a NORTHING (+y north, up the grid's screen, away from the 2.5D
 * camera). The map was first laid out when the grid drew +y DOWN the screen;
 * when that was turned the right way up (2026-09-12) the level was mirrored
 * about y = 75 m, the line the pool, the sea and every pump test stand on, so
 * it still looks as it did. The noise field is sampled at the mirrored
 * northing (MAP_N - y) so the landscape is the same one, cell for cell.
 */
const MAP_N = (ROWS - 1) * CELL;   // 150 m

/** The upper bench (plan m): flat, the pool's rim level with it. */
const BENCH = { x0: 20, x1: 100, y0: 75, y1: 110 };
const BENCH_HEIGHT = 13.0;
/** The terrace at the pool's foot (plan m): flat, both tanks stand on it. */
const TERRACE = { x0: 35, x1: 100, y0: 20, y1: 70 };
const TERRACE_HEIGHT = 6.7;
/**
 * The leak's puddle stands in a shallow hollow in the terrace, in front of
 * the pool's bare face and clear of the tanks. (A perfectly flat terrace is
 * one basin, and the leak would wet all of it a few centimetres deep.)
 */
const HOLLOW = { x: 58, y: 56, rx: 17, ry: 12 };
const HOLLOW_DEPTH = 0.5;
/** Depth of the hollow at a place: a shallow bowl with a ragged edge, level with the terrace outside it. */
function hollowDepth(x: number, y: number): number {
  const r = Math.hypot((x - HOLLOW.x) / HOLLOW.rx, (y - HOLLOW.y) / HOLLOW.ry) + 0.15 * valueNoise(x, y, 11, 77);
  return HOLLOW_DEPTH * smoothstep(clamp01(1.6 * (1 - r)));
}
const POOL_X = 60, POOL_Y = 72.5;
/**
 * The sea floor: a shelf that shelves gently from the water's edge, then
 * drops away. The sea gets deeper the farther out you go: an intake pump's
 * bowl has to be under water and its motor above it, so where it can stand
 * is a band of the sea floor, not a point. The shelf is kept under ~3.5 m so
 * that anywhere on it a dry pump floods gently enough to prime without
 * slamming its casing (a casing that fills through a 12" line with more
 * than ~0.4 bar behind it hits liquid-solid hard - see the level doc); off
 * the shelf's edge the water is over the motor anyway.
 */
const SEA_FLOOR_EDGE = -2.0;
const SEA_SHELF_DEPTH = -3.5;
const SEA_SHELF_RUN = 28;      // m of gentle shelf past the beach face (x = 234..262)
const SEA_FLOOR_DEEP = -9.0;
const SEA_FLOOR_RUN = 56;      // m from the shelf start to the map's deep water (x = 234..290)
/** The sea tank's base, absolute: half full and 8 m tall puts its surface at 0. */
const SEA_BASE = -4.0;

/** One number that makes the whole landscape repeatable. */
const SEED = 20260908;

function lerp(a: number, b: number, t: number): number { return a + (b - a) * t; }
function clamp01(t: number): number { return t < 0 ? 0 : t > 1 ? 1 : t; }
function smoothstep(t: number): number { return t * t * (3 - 2 * t); }

/** Integer hash -> [0, 1). Deterministic across platforms (32-bit integer maths only). */
function hash2(i: number, j: number, salt: number): number {
  let h = Math.imul(i | 0, 374761393) ^ Math.imul(j | 0, 668265263) ^ Math.imul((salt + SEED) | 0, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** Smooth value noise on a lattice of `period` metres, in [-1, 1]. */
function valueNoise(x: number, y: number, period: number, salt: number): number {
  const fx = x / period, fy = y / period;
  const i = Math.floor(fx), j = Math.floor(fy);
  const tx = smoothstep(fx - i), ty = smoothstep(fy - j);
  const a = hash2(i, j, salt), b = hash2(i + 1, j, salt);
  const c = hash2(i, j + 1, salt), d = hash2(i + 1, j + 1, salt);
  return 2 * (lerp(lerp(a, b, tx), lerp(c, d, tx), ty)) - 1;
}

/** Fractal (several octaves of) value noise, in [-1, 1]. */
function fbm(x: number, y: number, period: number, salt: number, octaves: number): number {
  let sum = 0, amp = 1, norm = 0, p = period;
  for (let o = 0; o < octaves; o++) {
    sum += amp * valueNoise(x, y, p, salt + 31 * o);
    norm += amp;
    amp *= 0.5;
    p *= 0.5;
  }
  return sum / norm;
}

/** The base cross-section: piecewise-linear in x, the level's numbers. */
function profile(x: number): number {
  if (x <= 110) return 14.0;
  if (x <= 176) return lerp(14.0, 2.0, (x - 110) / 66);
  if (x <= 218) return lerp(2.0, 1.4, (x - 176) / 42);
  if (x <= 234) return lerp(1.4, SEA_FLOOR_EDGE, (x - 218) / 16);
  if (x <= 234 + SEA_SHELF_RUN) return lerp(SEA_FLOOR_EDGE, SEA_SHELF_DEPTH, (x - 234) / SEA_SHELF_RUN);
  return lerp(SEA_SHELF_DEPTH, SEA_FLOOR_DEEP, clamp01((x - 234 - SEA_SHELF_RUN) / (SEA_FLOOR_RUN - SEA_SHELF_RUN)));
}

/** Distance from a flat, m (0 on it). */
function distanceTo(f: { x0: number; x1: number; y0: number; y1: number }, x: number, y: number): number {
  return Math.hypot(Math.max(f.x0 - x, x - f.x1, 0), Math.max(f.y0 - y, y - f.y1, 0));
}
const onFlat = (f: { x0: number; x1: number; y0: number; y1: number }, x: number, y: number) => distanceTo(f, x, y) === 0;

/** How much of the noise this place gets: none on or right beside a flat, all of it 32 m out. */
function flatTaper(x: number, y: number): number {
  return clamp01((Math.min(distanceTo(BENCH, x, y), distanceTo(TERRACE, x, y)) - 12) / 20);
}

/** The cross-section through the terrace: high ground inland, the terrace, then down to the shore. */
function terraceProfile(x: number): number {
  if (x <= TERRACE.x0) return lerp(TERRACE_HEIGHT, 14.0, smoothstep(clamp01((TERRACE.x0 - x) / 25)));
  if (x <= TERRACE.x1) return TERRACE_HEIGHT;
  if (x <= 160) return lerp(TERRACE_HEIGHT, 2.0, (x - TERRACE.x1) / 60);
  return Math.min(2.0, profile(x));
}

/**
 * Which cross-section a place belongs to: 1 = the terrace's, 0 = the bench's.
 * One cell wide where the pool is built into the bank, easing out to a broad
 * slope beyond the flats so that the bank runs out into the hillside.
 */
function terraceShare(x: number, y: number): number {
  const width = 5 + Math.max(0, x - TERRACE.x1);
  return smoothstep(clamp01((BENCH.y0 - y) / width));
}

/** Peak lateral wander of the profile, in metres. */
const WARP_AMP = 16;
/** Peak vertical relief added to the open hillside and plateau, in metres. */
const VERT_AMP = 3.0;

/**
 * The warp dies out to seaward as well, so the deep shelf the sea tank stands
 * on is the flat -4 m the level's water surface is measured from.
 */
function warpTaper(x: number): number {
  return 1 - clamp01((x - 218) / 30);
}

/** Ground height (m) at a cell centre. */
function heightAt(col: number, row: number): number {
  const x = col * CELL, y = row * CELL;
  if (onFlat(BENCH, x, y)) return BENCH_HEIGHT;
  if (onFlat(TERRACE, x, y)) return Number((TERRACE_HEIGHT - hollowDepth(x, y)).toFixed(3));

  const damp = flatTaper(x, y);
  const yNoise = MAP_N - y;   // see MAP_N
  // Lateral wander: bends the coastline and every contour with it
  const shift = WARP_AMP * fbm(x * 0.35, yNoise, 95, 3, 2) * warpTaper(x) * damp;
  const base = lerp(profile(x + shift), terraceProfile(x + shift), terraceShare(x, y));
  // Vertical relief: only above the shore bench, so nothing the level's
  // numbers depend on moves
  const amp = VERT_AMP * clamp01((base - 2.2) / 3.0) * damp;
  const h = base + amp * fbm(x, yNoise, 90, 11, 4);
  return Number(h.toFixed(3));
}

const heights: number[] = [];
for (let r = -MARGIN; r < ROWS + MARGIN; r++) {
  for (let c = -MARGIN; c < COLS + MARGIN; c++) heights.push(heightAt(c, r));
}

const terrain = {
  origin: { x: -MARGIN * CELL, y: -MARGIN * CELL },
  cellSize: CELL,
  cols: GRID_COLS,
  rows: GRID_ROWS,
  heights,
  // How fast standing water soaks into the ground, m/s. The model's default
  // (1e-4) drinks a puddle as fast as the crack fills it.
  infiltration: 3e-5,
  waters: [{ id: 'sea', seed: { x: 270, y: 75 }, surface: 0 }],
};

/** Where the water's edge is on a given northing, to the metre. */
function shorelineX(y: number): number {
  let lo = 180, hi = 260;
  for (let k = 0; k < 40; k++) {
    const mid = (lo + hi) / 2;
    if (terrainHeightAt(terrain, { x: mid, y }) > 0) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

// ---------------------------------------------------------------------------
// The site
// ---------------------------------------------------------------------------

/** Pool geometry. The rack top (0.5 + 3.66 m) is the level the fuel needs. */
const POOL_SIDE = 5;
const POOL_DEPTH = 10.5;
const RIM_OPENING = 0.3;                 // m - height of the gap in the rim the pool spills through
const RACK_BOTTOM = 0.5;
const RACK_HEIGHT = 3.66;
/** The pool's floor, absolute: the rim is level with the bench. */
const POOL_FLOOR = BENCH_HEIGHT - POOL_DEPTH;
/** Its `elevation` is above LOCAL ground, and the ground under it is the bank. */
const POOL_ELEVATION = Number((POOL_FLOOR - terrainHeightAt(terrain, { x: POOL_X, y: POOL_Y })).toFixed(4));
/** Where the terrace meets the bare face, m above the pool floor. */
const GRADE_ON_POOL = TERRACE_HEIGHT - POOL_FLOOR;

/** Tank A: how far its water starts above the pool's rim. The slice that will run in without a pump. */
const TANK_A = { width: 6, height: 8, head: 1.0 };
const TANK_A_FILL = (BENCH_HEIGHT + TANK_A.head - TERRACE_HEIGHT) / TANK_A.height;

/** Vapour pressures (Pa) at the initial temperatures, IAPWS to 4 figures. */
const PSAT_45C = 9593;
const PSAT_15C = 1706;
/** The site's outside air (15 C), written into the plant's `ambient`. */
const AMBIENT_K = 288.15;
const PSAT_12C = 1403;

/**
 * Dry air (bar of each species) filling a partial pressure of `pa` pascals,
 * on the same renormalised N2/O2/Ar split the environment node uses. A gas
 * space that is open to the air has to START at the air's pressure, or the
 * line joining them carries a real transient that nobody asked for.
 */
function AIR_TO(pa: number): Record<string, number> {
  const N2 = 0.7808, O2 = 0.2095, AR = 0.0093, SUM = N2 + O2 + AR;
  const bar = pa / 1e5;
  return {
    N2: Number((bar * N2 / SUM).toFixed(5)),
    O2: Number((bar * O2 / SUM).toFixed(5)),
    Ar: Number((bar * AR / SUM).toFixed(5)),
  };
}

/**
 * The sea component stands ON the shelf but is DRAWN as the terrain water
 * body (see `waterBody` below), so its west nozzle is the thing the player
 * sees and drags a pipe to: put that nozzle a couple of metres off the
 * water's edge, and the body of the tank out over the flat shelf where its
 * base is the -4 m the half-full 8 m tank needs to sit at sea level.
 */
const SEA_WIDTH = 34;
const SEA_PORT_X = Math.round(shorelineX(75) + 3);
const SEA_X = SEA_PORT_X + SEA_WIDTH / 2;
/**
 * The sea floor slopes, so the tank's `elevation` (above LOCAL ground, like
 * every component's) is whatever puts its base at SEA_BASE.
 */
const SEA_ELEVATION = Number((SEA_BASE - terrainHeightAt(terrain, { x: SEA_X, y: 75 })).toFixed(3));
/**
 * Where the intake is: 2 m under the surface. A nozzle AT the surface (the
 * old y: 0, mid-height of a half-full tank) drew half air across the
 * interface; the sea's water is drawn from below it.
 */
const SEA_INTAKE_DEPTH = 2;

const components: Array<[string, Record<string, unknown>]> = [
  ['pool', {
    id: 'pool', type: 'pool', label: 'Spent Fuel Pool',
    position: { x: POOL_X, y: POOL_Y }, rotation: 0,
    elevation: POOL_ELEVATION,       // built into the bank: rim level with the bench, south face bare
    side: POOL_SIDE, depth: POOL_DEPTH, wallThickness: 0.6, coverThickness: 0.3,
    fillLevel: 0.8,                  // 8.4 m of water in a 10.5 m basin
    // A whole core, taken out in a hurry a couple of days after shutdown.
    // What the level turns on is how fast the water left below the crack
    // boils away: at 12 MW, ~5 kg/s. (Three days out of the reactor that is
    // the tail of a 3.3 GWt core.)
    fuelPower: 12.0e6, fuelAgeDays: 3,
    assemblyCount: 250, rodsPerAssembly: 264,
    rodDiameter: 9.5, cladThickness: 0.6,
    rackHeight: RACK_HEIGHT, rackBottomElevation: RACK_BOTTOM,
    pressureRating: 2,
    // The make-up nozzles are AT THE RIM, above the water, as a real pool's
    // make-up lines discharge (anti-siphon): a line into the water would be a
    // siphon the moment its pump stopped - a 12" line from a pool ten metres
    // above the sea drains it at ~440 kg/s through an idle pump, which is
    // the very thing that happened in one of Jack's bug reports. Discharging
    // above the water also means a pump has to lift to the rim whatever the
    // level is, so its delivery does not grow as the pool empties.
    ports: [
      { id: 'pool-vent', position: { x: 0, y: -POOL_DEPTH / 2 }, direction: 'both' },
      { id: 'pool-makeup-w', position: { x: -POOL_SIDE / 2, y: -POOL_DEPTH / 2 }, direction: 'both' },
      { id: 'pool-makeup-e', position: { x: POOL_SIDE / 2, y: -POOL_DEPTH / 2 }, direction: 'both' },
    ],
    fluid: { temperature: 318.15, pressure: PSAT_45C, phase: 'two-phase', quality: 0.0001, flowRate: 0 },
    // The pool is open to the sky, so its gas is air at ambient pressure LESS
    // its own vapour partial: N2/O2/Ar summing to 101325 - PSAT_45C. Getting
    // this wrong by even 1.5 kPa leaves the pool 1.5 kPa under the atmosphere
    // it is vented to, and the vent rings like a Helmholtz resonator (+-8 kg/s
    // at t=0, still audible ten minutes later) on the way to equilibrium.
    initialNcg: AIR_TO(101325 - PSAT_45C),
  }],


  ['tank-a', {
    id: 'tank-a', type: 'tank', label: 'Demineralised Water Tank',
    position: { x: 85, y: 58 }, rotation: 0, elevation: 0,
    width: TANK_A.width, height: TANK_A.height, wallThickness: 0.05,
    fillLevel: Number(TANK_A_FILL.toFixed(4)),   // its water stands TANK_A.head over the pool's rim
    pressureRating: 2,
    ports: [
      { id: 'tank-a-out', position: { x: TANK_A.width / 2, y: 0 }, direction: 'both' },
      { id: 'tank-a-vent', position: { x: 0, y: -TANK_A.height / 2 }, direction: 'both' },
    ],
    fluid: { temperature: AMBIENT_K, pressure: PSAT_15C, phase: 'two-phase', quality: 0.0001, flowRate: 0 },
    initialNcg: { N2: 0.786, O2: 0.210 },
  }],
  ['tank-b', {
    id: 'tank-b', type: 'tank', label: 'Fire Water Tank',
    position: { x: 85, y: 32 }, rotation: 0, elevation: 0,
    width: 10, height: 6, wallThickness: 0.05,
    fillLevel: 0.80,                 // 377 m3 of a 471 m3 tank, its surface below the pool's rim
    pressureRating: 2,
    ports: [
      { id: 'tank-b-out', position: { x: 5, y: 0 }, direction: 'both' },
      { id: 'tank-b-vent', position: { x: 0, y: -3 }, direction: 'both' },
    ],
    fluid: { temperature: AMBIENT_K, pressure: PSAT_15C, phase: 'two-phase', quality: 0.0001, flowRate: 0 },
    initialNcg: { N2: 0.786, O2: 0.210 },
  }],

  // The sea, as a component a pump can actually take suction on. It stands on
  // the -4 m shelf, 8 m tall and half full, so its water surface is at 0 m -
  // the sea's own level - and it holds a finite ~7000 t.
  //
  // `waterBody: 'sea'` says its PICTURE is the terrain water body of that
  // name: the views draw no tank, the blue area already painted for the body
  // is the component, and only its nozzle is drawn, at the water's edge. The
  // physics is untouched - this is still an ordinary tank node.
  ['sea', {
    id: 'sea', type: 'tank', label: 'The Sea',
    position: { x: SEA_X, y: 75 }, rotation: 0, elevation: SEA_ELEVATION,
    width: SEA_WIDTH, height: 8, wallThickness: 0.05,
    // The sea is not a 3,600 tonne pond. `volume` overrides the drawn
    // cylinder's own capacity, so the picture stays the size the map has
    // room for while the water in it is effectively unlimited: a 350 kg/s
    // pump running for the whole level draws 10,000 t and takes the surface
    // down 40 cm. Before this it emptied in under three hours, and the pool
    // that depended on it started falling again with nothing on screen to
    // say why.
    volume: 200000,
    fillLevel: 0.5,
    waterBody: 'sea',
    pressureRating: 2,
    ports: [{ id: 'sea-out', position: { x: -SEA_WIDTH / 2, y: SEA_INTAKE_DEPTH }, direction: 'both' }],
    fluid: { temperature: 285.15, pressure: PSAT_12C, phase: 'two-phase', quality: 0.0001, flowRate: 0 },
    initialNcg: { N2: 0.786, O2: 0.210 },
  }],

  ['yard', {
    id: 'yard', type: 'warehouse', label: 'Supply Yard',
    // North of the pool (behind it from the 2.5D camera, which looks north),
    // so the shed does not stand between the player and the water
    position: { x: 60, y: 100 }, rotation: 0, elevation: 0,
    width: 12, depth: 8,
    // Fully specified: the yard hands out ONE pump design and ONE line size,
    // so placing from it asks the player where the part goes, not what it is.
    // The pump is the wet-pit service water machine (120 kg/s at 20 m, dry,
    // motor on a 6 m column): it needs water standing over its bowl, in the
    // sea or beside a tank, and from the sea it lifts to the pool's rim, 13 m
    // up, with head to spare.
    stock: {
      pipeMeters: 480,
      pipeSpec: 'spec-12in-service',
      components: [
        { type: 'pump', design: 'pump-service-water-lp', count: 2 },
        { type: 'valve', design: 'valve-service-water', count: 2 },
      ],
    },
    ports: [],
  }],
];

const connections = [
  // The pool is open to the sky: a flow path from the rim to the air, at the
  // same physical point, so it carries no standing head. It is a
  // wide, shallow gap in the pool's edge, 3.3 m by 0.3 m: a pool filled to the
  // brim spills through it in a thin sheet. (With no height given it was a hole
  // 1.13 m across, reaching half a metre down into the water. Opening the whole
  // 36 m of rim instead trades hot moist air with the sky ten times as fast:
  // the pool runs cooler and the solver takes four times the steps.)
  {
    fromComponentId: 'pool', fromPortId: 'pool-vent',
    toComponentId: 'atmosphere', toPortId: 'environment',
    fromElevation: POOL_DEPTH, fromOpeningHeight: RIM_OPENING,
    flowArea: 1.0, length: 10, resistanceCoeff: 2,
  },
  // The liner crack itself is not a component: the earthquake opens it as a
  // scripted BURST on the pool (see the scenario below), which is the same
  // break machinery a pressure rupture uses.
  //
  // The storage tanks BREATHE. Atmospheric tanks have a vent on the roof, and
  // without one a tank that drains pulls a vacuum over its own water until
  // the gravity feed stops: with the gas priced over the vapour space (as it
  // is since 2026-09-10) an unvented 1000 t tank gave up 250 t and quit.
  {
    fromComponentId: 'tank-a', fromPortId: 'tank-a-vent',
    toComponentId: 'atmosphere', toPortId: 'environment',
    fromElevation: TANK_A.height,
    flowArea: 0.05, length: 3, resistanceCoeff: 2,
  },
  {
    fromComponentId: 'tank-b', fromPortId: 'tank-b-vent',
    toComponentId: 'atmosphere', toPortId: 'environment',
    fromElevation: 6,
    flowArea: 0.05, length: 3, resistanceCoeff: 2,
  },
];

// ---------------------------------------------------------------------------
// The sequence
// ---------------------------------------------------------------------------

// The night's earthquake is history by the time the player arrives (it is
// what took the power out); what happens ON WATCH is the aftershock that
// opens the liner, and it happens early - there is nothing to learn from
// watching an intact pool sit there.
//
// TWENTY SECONDS OF WALL TIME, at the level's own 60x: the player gets long
// enough to look at the plant and find the controls before the liner goes,
// and that is measured in the seconds they actually sit through, not in the
// plant's clock. This number is in SIMULATED seconds, so it is 20 x the
// level's simSpeed. Change `simSpeed` in the LevelDef and this wants
// changing with it.
const QUAKE = 1200;          // s - the aftershock cracks the liner (20 s of wall time at 60x)

/**
 * The tear the aftershock leaves: one long crack down the pool's bare south
 * face, from near the rim to the ground. Its foot is a hand's breadth over the
 * top of the racks, so the leak runs itself out with the fuel just covered,
 * and what is left goes by boiling. The scripted burst's `elevation` is the
 * CENTRE of the opening.
 */
const CRACK_AREA = 0.033;                // m2
const CRACK_BOTTOM = GRADE_ON_POOL + 0.05;   // m above the pool floor - where the wall meets the terrace
const CRACK_TOP = POOL_DEPTH - 1;        // m
const CRACK_OPENING = Number((CRACK_TOP - CRACK_BOTTOM).toFixed(4));
const CRACK_ELEVATION = Number(((CRACK_BOTTOM + CRACK_TOP) / 2).toFixed(4));
const CRACK_BEARING = 180;               // deg - south, over the terrace
// Everything after the quake is written as an offset from it rather than as
// an absolute time, so moving QUAKE moves the whole sequence with it.
//
// FIFTY-FOUR MINUTES between the aftershock and the wave. That is the gap the
// player has to cover with the two site tanks, and it is what makes them a
// real decision rather than a formality: the tsunami is on its way while the
// pool drains, the shore is a death trap until it has been and gone, and a
// pump built down there before it lands is a pump that will be under water
// when it is needed. The warning comes a quarter of an hour before the water
// does - long enough to get off the beach, not long enough to finish
// something down there.
const WAVE_IN = QUAKE + 54 * 60;     // s - the sea starts climbing
const TSUNAMI_WARN = WAVE_IN - 900;  // s - the warning, no physics
/**
 * How high the wave runs, and how fast it comes and goes: up the hillside to
 * just under the terrace, so everything between the sea and the terrace goes
 * and the pool, the tanks and whatever stands beside them do not. A tsunami
 * is a long wave, minutes long, so it stands at the peak briefly and then
 * drains back to sea level inside six minutes. The draining is also what
 * strands the debris it carried up.
 */
const WAVE_PEAK = 6.0;       // m - just below the +6.7 m terrace and its hollow
const WAVE_RISE = 180;       // s - sea level to the peak
const WAVE_HOLD = 120;       // s - held at the peak
const WAVE_FALL = 240;       // s - peak back to sea level
const WAVE_OUT = WAVE_IN + WAVE_RISE + WAVE_HOLD;  // s - it starts falling back
// 8 sim hours: comfortably past the release from a pool nobody feeds.
const LEVEL_END = 28800;     // s - 8 sim hours

const scenario = {
  description:
    'An earthquake cracks the spent fuel pool liner; the tsunami behind it runs half ' +
    'way up the hill and drains back inside ten minutes. Keep the fuel covered for eight hours.',
  events: [
    {
      time: QUAKE,
      message: 'AFTERSHOCK. The pool liner has cracked - level is falling.',
      actions: [
        { kind: 'shake', seconds: 3, amplitude: 16 },
        {
          kind: 'burst', id: 'pool',
          area: CRACK_AREA, elevation: CRACK_ELEVATION, openingHeight: CRACK_OPENING,
          bearing: CRACK_BEARING,
          breachMessage: 'AFTERSHOCK: the pool has split down its south wall, from the rim to the ground. ' +
            'Water is pouring out onto the terrace.',
        },
      ],
    },
    {
      time: TSUNAMI_WARN,
      message: 'Tsunami warning: get off the shore. The wave is about fifteen minutes out.',
      actions: [],
    },
    {
      time: WAVE_IN,
      message: 'THE WAVE IS COMING IN. It is running up the hill - everything below ' +
        'the terrace goes under.',
      actions: [{ kind: 'water-level', id: 'sea', surface: WAVE_PEAK, over: WAVE_RISE }],
    },
    {
      time: WAVE_OUT,
      message: 'The sea is draining back down the hill, and taking half the beach with it.',
      actions: [{ kind: 'water-level', id: 'sea', surface: 0, over: WAVE_FALL }],
    },
  ],
};

// ---------------------------------------------------------------------------
// What the level cannot survive being broken (a bad seed must not ship)
// ---------------------------------------------------------------------------

const problems: string[] = [];
const at = (x: number, y: number) => terrainHeightAt(terrain, { x, y });

// The flats are flat, and everything on them stands on them
for (const [what, x, y, h] of [
  ['tank-a', 85, 58, TERRACE_HEIGHT], ['tank-b', 85, 32, TERRACE_HEIGHT], ['the yard', 60, 100, BENCH_HEIGHT],
  ['the ground at the bare face', POOL_X, POOL_Y - POOL_SIDE / 2, TERRACE_HEIGHT],
] as const) {
  if (Math.abs(at(x, y) - h) > 0.02) problems.push(`${what} stands on ${at(x, y).toFixed(3)} m, not ${h} m`);
}
const poolBase = at(POOL_X, POOL_Y) + POOL_ELEVATION;
if (Math.abs(poolBase - POOL_FLOOR) > 1e-3) problems.push(`the pool floor is at ${poolBase.toFixed(3)} m, not ${POOL_FLOOR}`);
// The bank behind the pool reaches its rim; the crack's foot is over the fuel and at the ground
if (Math.abs(at(POOL_X, POOL_Y + POOL_SIDE / 2) - BENCH_HEIGHT) > 1e-6) problems.push(`the ground behind the pool is ${at(POOL_X, POOL_Y + POOL_SIDE / 2)} m, not the bench`);
const overFuel = CRACK_BOTTOM - RACK_BOTTOM - RACK_HEIGHT;
if (!(overFuel > 0 && overFuel < 0.3)) problems.push(`the crack's foot is ${overFuel.toFixed(2)} m over the racks`);
// Tank A can run into the pool by itself, tank B cannot
if (!(TERRACE_HEIGHT + 0.8 * 6 < BENCH_HEIGHT)) problems.push('tank B stands high enough to run into the pool unpumped');
if (!(TANK_A_FILL < 0.97)) problems.push(`tank A would be ${(100 * TANK_A_FILL).toFixed(0)}% full`);
// The wave stops short of the terrace's lowest ground
if (!(TERRACE_HEIGHT - HOLLOW_DEPTH > WAVE_PEAK)) problems.push(`the terrace's hollow is not above the ${WAVE_PEAK} m wave`);
// The shore bench, where the answer's pump stands, and the bench the trapped
// pump stands on (test-game-levels.ts checks 2 and 3)
if (Math.abs(at(95, 68) - TERRACE_HEIGHT) > 1e-6) problems.push(`the trapped pump's ground is ${at(95, 68)} m, not ${TERRACE_HEIGHT}`);
const shoreH = at(200, 75);
if (!(shoreH >= 1.4 && shoreH <= 2.0)) problems.push(`the shore pump's ground is ${shoreH.toFixed(2)} m, outside 1.4..2.0`);
// The sea tank's base: its half-full 8 m body puts the water at 0 m only if
// the base is at SEA_BASE, wherever the sloping floor under it happens to be
const seaGround = at(SEA_X, 75);
if (Math.abs(seaGround + SEA_ELEVATION - SEA_BASE) > 1e-3) {
  problems.push(`the sea tank's base is at ${(seaGround + SEA_ELEVATION).toFixed(3)} m, not ${SEA_BASE}`);
}
// The sea floor falls away offshore: a wet-pit pump needs a band of it
// between "bowl under water" and "motor under water" (6 m column)
if (!(at(236, 75) > -3 && at(236, 75) < 0)) problems.push(`the water's edge shelf is ${at(236, 75).toFixed(2)} m, not the shallows`);
for (let x = 234; x <= 234 + SEA_SHELF_RUN; x += 2) {
  if (!(at(x, 75) > -3.8)) problems.push(`the shelf at x=${x} is ${at(x, 75).toFixed(2)} m deep - a dry pump slams filling in more than ~3.7 m`);
}
if (!(at(280, 75) < -6)) problems.push(`the sea at x=280 is only ${at(280, 75).toFixed(2)} m deep - the map should get too deep for the pump`);

// Nothing below sea level may drain anywhere but the sea, or it would render
// as a dry hole in the water (and hold a puddle the player cannot reach).
const model = buildTerrainModel(terrain);
// The leak lands in the basin under the pool's centre: that has to be the terrace's hollow
const leakBasin = model.basinOf[cellAt(terrain, { x: POOL_X, y: POOL_Y })];
if (leakBasin !== model.basinOf[cellAt(terrain, { x: 60, y: 50 })]) problems.push("the leak does not run into the terrace's hollow");
const seaBasin = model.basins.find(b => b.water?.id === 'sea');
if (!seaBasin) problems.push('the terrain has no basin carrying the water body `sea`');
else {
  for (let c = 0; c < heights.length; c++) {
    if (heights[c] < 0 && model.basinOf[c] !== seaBasin.id) {
      problems.push(`cell ${c % GRID_COLS - MARGIN},${Math.floor(c / GRID_COLS) - MARGIN} at ${heights[c]} m is below sea level but not in the sea`);
    }
  }
}
if (problems.length > 0) {
  console.error(`\n[gen-spent-fuel-pool] the generated map breaks the level:`);
  for (const p of problems) console.error(`  - ${p}`);
  throw new Error(`${problems.length} terrain invariant(s) violated - fix the profile/noise, do not edit the JSON`);
}

// ---------------------------------------------------------------------------

// The night air on the bench. The storage tanks are seeded at this same
// temperature, so they start in equilibrium with the air their walls see;
// with the model's 20 C default instead, each tank took 4-7 kW through its
// shell from the moment the level loaded.
const ambient = { temperature: AMBIENT_K };

const plant = { components, connections, terrain, scenario, ambient };

fs.writeFileSync(OUT, JSON.stringify(plant, null, 1).replace(/\n/g, '\r\n') + '\r\n');
const hMin = Math.min(...heights), hMax = Math.max(...heights);
console.log(`Wrote ${OUT}`);
console.log(`  terrain ${GRID_COLS} x ${GRID_ROWS} cells of ${CELL} m (the ${COLS} x ${ROWS} site plus ${MARGIN * CELL} m all round); ` +
  `relief ${hMin.toFixed(1)} .. ${hMax.toFixed(1)} m ` +
  `(seed ${SEED}, warp ${WARP_AMP} m, relief noise ${VERT_AMP} m)`);
console.log(`  bench ${BENCH_HEIGHT} m, terrace ${TERRACE_HEIGHT} m, tank A ${(100 * TANK_A_FILL).toFixed(1)}% full, shore at (200,75) ${shoreH.toFixed(2)} m, ` +
  `sea floor ${at(236, 75).toFixed(1)} m at the edge, ${at(290, 75).toFixed(1)} m at x=290`);
console.log(`  shoreline at y=75 is x=${shorelineX(75).toFixed(1)} m; sea nozzle at x=${SEA_PORT_X} ` +
  `(${SEA_INTAKE_DEPTH} m down), body at x=${SEA_X} on ${seaGround.toFixed(2)} m (elevation ${SEA_ELEVATION})`);
console.log(`  rack top at ${(RACK_BOTTOM + RACK_HEIGHT).toFixed(2)} m above the pool floor`);
console.log(`  timeline: quake ${QUAKE} s (3 s of shake), tsunami warning ${TSUNAMI_WARN} s, ` +
  `wave in ${WAVE_IN} s rising to ${WAVE_PEAK} m by ${WAVE_IN + WAVE_RISE} s, ` +
  `falling from ${WAVE_OUT} s, back to sea level ${WAVE_OUT + WAVE_FALL} s, end ${LEVEL_END} s`);
