/**
 * The 3D view: turns a Scene3DModel (types.ts) into three.js meshes and owns
 * the camera, lights, ground and sky.
 *
 * This and picture.ts, which it uses, are the only files that import
 * three.js; the app loads them lazily
 * (`await import('./scene3d/view3d')`) so the library stays out of the main
 * bundle.
 *
 * AXES. The model is x east, y north, z up (metres). three.js is y up. The one
 * place the change happens is `toThree` / `setThree`: model (x, y, z) ->
 * three (x, z, -y). That map is a proper rotation, so windings and normals
 * built in model terms keep their sense.
 *
 * MESHES. One mesh and one material per part, so `setColors` only writes
 * colours into materials it already has. A see-through part (opacity < 1:
 * nothing the model makes today) is one double-sided mesh with depth
 * writes off.
 *
 * CUTAWAY. A part the model flags `cutaway` (a shell with things inside)
 * is drawn opaque and double-sided with a wedge removed: a sector about the
 * vertical line through its own centre, `cutawayDeg` wide, whose bisector
 * points at the camera. The removal is a fragment discard (installPartShader)
 * driven by uniforms - the wedge width and the eye are shared, the axis is
 * per part - so turning the camera or the slider never rebuilds anything.
 * The wedge points at an eye set back behind the camera along its heading
 * (cutEye) rather than at the camera itself, so it never swings round when
 * the camera passes over a shell's axis. A thick wall (a building, a core
 * barrel: anything with `wall`) would read as two sheets with a gap at the
 * cut, so its two cut faces are real geometry - the wall's section, turned
 * about the axis each frame to lie on the wedge's two faces; so are a slab's
 * (`solid`: a building's floors and roof). A pool's walls are cut and its
 * floor is not (`basin`); where they line a hole in the ground, the cut
 * shows the earth behind them. The sun sees every shell closed
 * (sunshade.ts). The pieces of a
 * ring (`cutawayWhole`) are hidden whole instead while their centre is in
 * the wedge. Picking ignores a hit in a shell's wedge.
 *
 * A machine lying along a shaft (`cutawayShaft`: a turbine's casing) is
 * opened the same way about the shaft instead, along its whole length: the
 * wedge is the sector of the width set, seen along the shaft, that faces an
 * eye set back behind the camera along its line of sight.
 *
 * A pipe or duct is opened the same way about its own centreline, by a slot
 * along its whole length (pipework.ts).
 *
 * A cut shell wears its own material (steel, concrete) outside and shows
 * what it holds - the live fluid colour - only on its inside, seen through
 * the wedge: the back of a thin shell, the inner skin of a thick wall.
 *
 * LIQUID. A shell that shows a level is painted in the liquid's colour
 * below it (on its inside, by world height) and gets a translucent liquid
 * surface across its inside at that height: for upright bodies of
 * revolution the section of the drawn inner surface, for horizontal
 * cylinders and boxes their plan section, cut by the shell's wedge like the
 * shell. Other shapes (tilted shells, horizontal cones, hollow horizontal
 * drums) show the painted level only.
 *
 * FILL. A cylinder the model packs with rods, coiled tubes or pebbles
 * (`fill`) is one plain cylinder: the fragment shader works out, from each
 * point's place in the solid, whether it is in a rod or between two, and
 * darkens the gaps and tilts the lighting normal so each rod, tube or
 * pebble shades as a round thing (FILL_GLSL). The pattern is at true size.
 * Where it is too fine for the screen it fades to its own average, and
 * fuel-assembly outlines, drawn at least a pixel wide, take over.
 *
 * LIGHT. One sun, which casts the shadows (sunshade.ts says where), and the sky: a small picture of
 * our own sky and ground (skyLight) lights every surface from all round and
 * is what bare metal reflects. Metal parts are drawn as metal only where
 * they show their own surface (a shell's outside, a motor); a surface
 * painted in its fluid's colour stays matt, so the colour reads as the
 * legend's. picture.ts adds contact shading and puts the result on screen.
 *
 * WATER in the open - the sea, a pool - is water.ts's.
 *
 * CONCRETE carries the marks of its casting: form panels, tie holes,
 * blotches, rain streaks (concrete.ts). The ground is sand (sand.ts).
 *
 * DEPTH. A site runs to a ground ring thousands of metres out while a valve
 * can be inspected from a metre away, so the renderer uses a logarithmic
 * depth buffer and sets near/far every frame from the camera's distance to
 * its target.
 *
 * KEYS. While the view is visible, held arrow keys pan the orbit target
 * along the ground relative to the camera's heading (Up = away from the
 * camera), at a rate proportional to the camera's distance, for exactly as
 * long as each key was down: a key's held time is banked on release and
 * spent at the next render, so the same press covers the same ground at 5
 * frames a second as at 60 (a tap between two slow frames still moves).
 * Keys typed into a text field, or pressed while something (a dialog)
 * covers the middle of the view, are left alone; a focused slider or
 * checkbox does not keep them, and pressing in the view takes focus off
 * the toolbar.
 *
 * CONTROLS. OrbitControls runs undamped, so a drag or wheel acts in full on
 * the next frame however slow frames are. It ignores the wheel while it
 * believes a drag is going on and ignores a press from a pointer it thinks
 * it is still tracking, so a release it never saw (the window lost focus
 * mid-drag) would leave it dead: the view resets its pointer state when the
 * window blurs or is hidden, when the view is hidden, and when a press,
 * wheel or move arrives that shows no button is down after all.
 */
import * as THREE from 'three';
import { zoomStep } from './zoom';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { Picture } from './picture';
import { ductGeometry, installPathShader, tubeGeometry } from './pipework';
import { installConcrete } from './concrete';
import { installSand } from './sand';
import { BED_ATTR, FOAM_VOID, Immersion, WaterClock, immersion, installImmersion, installPool, installPuddle, installSea } from './water';
import { COLORS } from '../colors';
import { installSheeting } from './sheeting';
import { BreakSpray } from './spray';
import { PebbleSpillView } from './pebble-spill';
import { SlabDebrisView } from './slab-debris';
import type { PlacedSlab } from '../slab-break';
import type { PebbleSpill3D } from './pebble-marks';
import { SpillPools } from './spill-pools';
import type { SpillMark } from '../spill-marks';
import type { CylinderShape } from './pebble-levels';
import { Flames } from './flames';
import { GroundStream } from './stream';
import type { Runoff } from '../runoff';
import { SignBoards } from './sign-boards';
import { GaugePosts } from './gauge-posts';
import type { Gauge3D } from './gauges';
import type { ScreenContent } from './controller-display';
import type { BreakMark3D } from './break-marks';
import type { Fire3D } from './fires';
import { MeltFall, type Melt3D } from './melt';
import { SunShade, castOutdoorsOnly, installSunShade, roomsOf } from './sunshade';
import { MAX_SPECKS, SPECK_GLSL, SpeckUniforms, setSpecks, speckUniforms, writeMix } from './specks';
import type {
  BoxPart, CylinderPart, Fill3D, Ground3D, GroundHole3D, Material3D, Part3D, PartColor, Scene3DModel,
  Solid3D, SolidsPart, SurfacePart, Vec3,
} from './types';
import { CYL_SEGMENTS } from './types';
import type { TerrainSpec } from '../../terrain-types';
import type { TerrainModel } from '../../simulation/terrain';

export interface Pick3D { partId: string; componentId?: string; connectionKey?: string }

// ---------------------------------------------------------------------------
// Palette: chosen to sit with the 2.5D view (colors.ts steel, the desert
// ground and sky of isometric.ts, terrain-3d.ts's height tint and water).

interface MaterialLook {
  color: string; roughness: number; metalness: number;
  /** The finish where the part shows its own surface rather than a live fluid colour. */
  bare?: { roughness: number; metalness: number };
}

// Metalness kept low where a live colour is painted on: most steel parts
// carry a fluid colour that has to read as the same colour the 2.5D view
// paints, and metal takes its look from what it reflects
const MATERIAL_LOOKS: Record<Material3D, MaterialLook> = {
  steel: { color: '#8a9aab', roughness: 0.45, metalness: 0.08, bare: { roughness: 0.38, metalness: 0.7 } },
  machinery: { color: '#6f8291', roughness: 0.5, metalness: 0.08, bare: { roughness: 0.42, metalness: 0.5 } },
  concrete: { color: '#bdb6a8', roughness: 0.9, metalness: 0 },
  structure: { color: '#b08d4f', roughness: 0.7, metalness: 0.2 },
  electrical: { color: '#62756a', roughness: 0.6, metalness: 0.15 },
  sheeting: { color: '#9aa9ad', roughness: 0.55, metalness: 0.25 },
  porcelain: { color: '#8c5b45', roughness: 0.25, metalness: 0 },
  dark: { color: '#20262b', roughness: 0.3, metalness: 0.1 },
  fuel: { color: '#c47a3a', roughness: 0.6, metalness: 0.1 },
  graphite: { color: COLORS.graphite, roughness: 0.75, metalness: 0.05 },
  water: { color: '#265e96', roughness: 0.15, metalness: 0 },
};

/** The outside of pipes and ducts: brighter than a vessel's steel, as jacketed or galvanised pipe is, so a run stands out from what it passes. */
const PIPE_COLOR = '#b9c2c9';

/** Sky at the zenith and at the horizon (isometric.ts sky gradient); the horizon colour is also the haze. */
const SKY_TOP = '#a8c8e8';
const SKY_HORIZON = '#d8e8f0';
/** Sunlight, and the sky's light on everything (a factor on the sky's own drawn brightness). */
const SUN_INTENSITY = 3.5;
const SKY_INTENSITY = 0.45;
/** Flat desert ground (isometric.ts mid sand). */
const SAND = '#d9c590';
/** Earth cut through, at the sides of a hole. */
const EARTH = '#8a6f4d';
/** The top edge of a hole's sides follows the ground in steps of this (m). */
const EARTH_STEP_M = 0.5;
/** Highlight: an emissive tint added to the selected parts, and their edge lines. */
const HIGHLIGHT_TINT = new THREE.Color('#0f6a8a');
const HIGHLIGHT_EDGE = '#20e0ff';

/** Toward the sun, model axes: high in the south-east, so shadows fall north-west and the default (south-west) view sees lit faces. */
const TO_SUN_MODEL: Vec3 = (() => {
  const elevation = 50 * Math.PI / 180;
  const azimuth = 140 * Math.PI / 180; // from north, clockwise
  return {
    x: Math.sin(azimuth) * Math.cos(elevation),
    y: Math.cos(azimuth) * Math.cos(elevation),
    z: Math.sin(elevation),
  };
})();

/** Default viewing direction (from target toward camera), model axes: from the south-south-west, about 28 degrees up. */
const VIEW_FROM_MODEL: Vec3 = { x: -0.4, y: -1, z: 0.57 };
/** frameAll leaves this much room round the plant (a factor on the fitting distance). */
const FRAME_MARGIN = 1.06;

/** The ground runs out to at least this far from the plant (m), so it meets the haze rather than ending. */
const GROUND_MIN_REACH = 5000;
/** ...or this many plant radii, whichever is further. */
const GROUND_REACH_RADII = 30;
/** Flat ground: cells across, and the power that crowds them toward the plant (cells of a few metres there, hundreds far out). */
const GROUND_CELLS = 64;
const GROUND_SPREAD = 3;
/** Haze starts and becomes total at these multiples of the plant radius (the radius taken as at least HAZE_MIN_RADIUS). */
const HAZE_NEAR_RADII = 3;
const HAZE_FAR_RADII = 28;
const HAZE_MIN_RADIUS = 60;
/** Shadow map texels; a 300 m plant gets ~10 cm texels. */
const SHADOW_MAP_SIZE = 4096;
/** Camera never closer to its target than this (m): a small valve still fills the screen. */
const MIN_ORBIT_DISTANCE = 0.05;
/** The camera's eye is kept this far above the ground under it (m). */
const EYE_CLEARANCE = 0.05;
/** Held arrow keys pan the orbit target this many camera-to-target distances per second. */
const KEY_PAN_RATE = 2.4;
/**
 * Longest stretch of key-holding one render spends (s): far longer than any
 * slow frame (a heavy plant renders at a few frames a second), short enough
 * that a key held across a stall does not throw the camera off the site.
 */
const KEY_PAN_MAX_DT = 1;
/** Wheel zoom: the eye's distance is multiplied by this per 100 px of wheel (a mouse notch: 10%, as the 2.5D view zooms). */
const WHEEL_ZOOM_PER_100PX = 0.9;
/** A line of wheel (deltaMode 1) in px, as browsers that report lines mean it. */
const WHEEL_LINE_PX = 16;
/**
 * A touchpad pinch arrives as ctrl+wheel with deltaY about -100 ln(spread
 * ratio); times this, the zoom follows the fingers (spreading them to
 * double the gap halves the eye's distance: 0.9^6.9 = 0.48).
 */
const PINCH_GAIN = 10;
/** The point under the cursor is kept for a wheel gesture while the cursor moves under this (px). */
const WHEEL_ANCHOR_SLOP_PX = 3;
/** Zooming in stops this far from the surface zoomed toward (m): nearer, a notch is millimetres, and backing off again takes as many. */
const ZOOM_NEAREST = 0.25;
/** With nothing at all under the cursor or in the middle of the view, a zoom step is measured from at least this share of the plant's radius. */
const ZOOM_REACH_IN_SKY = 0.1;

/** Cutaway wedge width when nothing has set it (degrees). */
export const DEFAULT_CUTAWAY_DEG = 110;
/** Height given for the floor where there is none (a hole in the ground with no floor listed): far below everything, and finite for the shader. */
const NO_FLOOR = -1e4;
/** Turns a second a rotor at rated speed is shown making: slow enough to see the blades, which at 3600 rpm would be a blur. */
const SHOWN_TURNS_PER_S = 0.25;
/** Specks repeat after this long (s): a whole number of their changes, small enough for the shader to count in. */
const SPECK_CYCLE_S = 997;
/** Time constant with which a shown rotor takes up a change of speed (s). */
const SPIN_UP_S = 1.5;
/** The longest step a rotor is turned in one frame (s): past half the spacing of its blades it would seem to run backwards. */
const SPIN_STEP_MAX_S = 0.04;
/** A pipe's slot is this much narrower than the wedge in a vessel, so its steel still shows both sides of it (degrees; closed below that). */
const PIPE_CUT_LESS_DEG = 25;
/**
 * The wedge points at an eye this many camera-to-target distances behind
 * the camera along its heading (see CUTAWAY in the file comment).
 */
const CUT_EYE_SETBACK = 1;
/** A cut wall's section faces are drawn in the wall's resting colour times this, so the cut reads as a cut. */
const CUT_FACE_SHADE = 0.8;
/** Opacity of the liquid surface inside a shell that shows a level. */
const LIQUID_SURFACE_OPACITY = 0.45;
/**
 * A liquid surface is kept this far (m) off the floor and the roof of what
 * holds it: a film of water on a containment floor would otherwise lie in the
 * plane of the ground and flicker with it. In a small shell, a hundredth of
 * its height.
 */
const LEVEL_CLEARANCE = 0.02;
/** Outline points of a liquid surface's curved edges. */
const LIQUID_ARC_STEPS = 12;
/** Arrow key -> pan direction: x screen-right, y away from the camera. */
/** Input types that are not typed into: with one focused the arrow keys still pan the 3D view. */
const NON_TEXT_INPUTS = new Set(['range', 'checkbox', 'radio', 'button', 'submit', 'reset', 'color', 'file', 'image', 'hidden']);
const KEY_PAN_DIRS: Record<string, { x: number; y: number }> = {
  ArrowLeft: { x: -1, y: 0 }, ArrowRight: { x: 1, y: 0 }, ArrowUp: { x: 0, y: 1 }, ArrowDown: { x: 0, y: -1 },
};

const DOME_STEPS = 12;

// ---------------------------------------------------------------------------
// Axes

function toThree(v: Vec3): THREE.Vector3 {
  return new THREE.Vector3(v.x, v.z, -v.y);
}

function unitThree(v: Vec3, what: string): THREE.Vector3 {
  const t = toThree(v);
  const len = t.length();
  if (!(len > 0) || !Number.isFinite(len)) throw new Error(`View3D: ${what} has no direction (${JSON.stringify(v)})`);
  return t.divideScalar(len);
}

function checkFinite(v: Vec3, what: string): void {
  if (!Number.isFinite(v.x) || !Number.isFinite(v.y) || !Number.isFinite(v.z)) {
    throw new Error(`View3D: ${what} is not a finite point (${JSON.stringify(v)})`);
  }
}

// ---------------------------------------------------------------------------
// Geometry builders. Each returns a geometry in three's axes, world placed.

/**
 * Per-vertex flag, 1 on a surface that faces a shell's inside (a thick
 * wall's inner skin). A cut shell shows what it holds there and its own
 * material everywhere else (see CUTAWAY in the file comment).
 */
const INSIDE_ATTR = 'aInside';

/** A point of a revolved profile: radius, height along the axis, and the outward normal in the (r, h) plane. */
interface ProfilePoint { r: number; h: number; nr: number; nh: number }

/**
 * Revolve profile strips about local +Y. Normals are smooth within a strip
 * and sharp between strips. A strip walked so that its normal is to the
 * right of the direction of travel in (r, h) - (dh, -dr) - faces outward,
 * the LatheGeometry convention whose winding this copies.
 */
function revolve(strips: ProfilePoint[][], segments: number, insideStrip?: boolean[]): THREE.BufferGeometry {
  const positions: number[] = [];
  const inside: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  for (const [k, strip] of strips.entries()) {
    if (strip.length < 2) continue;
    const n = strip.length;
    const start = positions.length / 3;
    const isInside = insideStrip?.[k] ? 1 : 0;
    for (let i = 0; i <= segments; i++) {
      const phi = (i / segments) * Math.PI * 2;
      const s = Math.sin(phi), c = Math.cos(phi);
      for (let j = 0; j < n; j++) {
        const p = strip[j];
        positions.push(p.r * s, p.h, p.r * c);
        const len = Math.hypot(p.nr, p.nh);
        normals.push((p.nr / len) * s, p.nh / len, (p.nr / len) * c);
        uvs.push(i / segments, j / (n - 1));
        inside.push(isInside);
      }
    }
    for (let i = 0; i < segments; i++) {
      for (let j = 0; j < n - 1; j++) {
        const a = start + j + i * n;
        const b = a + n;
        const c = b + 1;
        const d = a + 1;
        indices.push(a, b, d, c, d, b);
      }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setIndex(indices);
  g.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  g.setAttribute(INSIDE_ATTR, new THREE.Float32BufferAttribute(inside, 1));
  return g;
}

/**
 * Quarter of a 2:1 ellipsoidal head of base radius R on the plane h = h0,
 * bulging toward `sign` (+1 up, -1 down), scaled by `depthRadius/2` in h. Walked
 * from the rim to the pole when `rimFirst`, else pole to rim. `outward`
 * flips the normal for an inner (concave) surface.
 */
function domeStrip(R: number, depthRadius: number, h0: number, sign: number, rimFirst: boolean, outward: boolean): ProfilePoint[] {
  const pts: ProfilePoint[] = [];
  const depth = depthRadius / 2;
  for (let k = 0; k <= DOME_STEPS; k++) {
    const t = (k / DOME_STEPS) * (Math.PI / 2);
    const cos = Math.cos(t), sin = Math.sin(t);
    // Gradient of (r/R)^2 + (h/depth)^2: (r/R^2, h/depth^2) ~ (cos/R, sin/depth)
    const nr = cos / R, nh = (sign * sin) / depth;
    pts.push({ r: R * cos, h: h0 + sign * depth * sin, nr: outward ? nr : -nr, nh: outward ? nh : -nh });
  }
  if (!rimFirst) pts.reverse();
  return pts;
}

function line(r0: number, h0: number, r1: number, h1: number, flip: boolean): ProfilePoint[] {
  // Normal to the right of travel (dh, -dr); `flip` for a segment walked the other way round
  let nr = h1 - h0, nh = -(r1 - r0);
  if (flip) { nr = -nr; nh = -nh; }
  return [{ r: r0, h: h0, nr, nh }, { r: r1, h: h1, nr, nh }];
}

/**
 * A cylinder part's mesh, plus its profile in the axis's own (r, h) frame:
 * `strips` walked as revolved (outer surface base -> end, then for a hollow
 * shell the inner surface end -> base with the rims), `innerFrom` the first
 * inner strip (= strips.length when not hollow).
 */
interface CylinderBuild {
  geometry: THREE.BufferGeometry;
  open: boolean;
  hollow: boolean;
  strips: ProfilePoint[][];
  innerFrom: number;
}

function cylinderGeometry(p: CylinderPart, segments = CYL_SEGMENTS): CylinderBuild {
  checkFinite(p.base, `cylinder ${p.id} base`);
  const R0 = p.radius;
  const R1 = p.radiusEnd ?? p.radius;
  const L = p.length;
  if (!(R0 >= 0) || !(R1 >= 0) || !(L >= 0) || !(R0 > 0 || R1 > 0)) {
    throw new Error(`View3D: cylinder ${p.id} has bad size (radius ${R0}, radiusEnd ${R1}, length ${L})`);
  }
  const capBase = p.capBase ?? 'flat';
  const capEnd = p.capEnd ?? 'flat';
  const open = capBase === 'open' || capEnd === 'open';
  const bore = p.bore;
  if (bore && (capBase !== 'open' || capEnd !== 'open' || p.wall !== undefined || bore.length < 2 || !(bore[0].h >= 0) || !(bore[bore.length - 1].h <= L)
      || bore.some((q, k) => !(q.r > 0) || !(q.r < Math.min(R0, R1)) || (k > 0 && q.h < bore[k - 1].h)))) {
    throw new Error(`View3D: cylinder ${p.id} has a bad bore ${JSON.stringify(bore)} (radius ${R0}, ${R1}, length ${L}; both ends must be open)`);
  }
  const hollow = !!bore || (open && p.wall !== undefined && p.wall > 0);

  // Outer surface, walked base -> end (normals outward)
  const strips: ProfilePoint[][] = [];
  const jBase = p.joint?.below ?? 0, jEnd = p.joint?.above ?? 0;   // what is buried in a joint is not drawn
  if (capBase === 'flat') strips.push(line(0, 0, R0 - (hollow ? 0 : jBase), 0, false));
  else if (capBase === 'dome') strips.push(domeStrip(R0, R0, 0, -1, false, true));
  strips.push(line(R0, 0, R1, L, false));
  if (capEnd === 'flat') strips.push(line(R1 - (hollow ? 0 : jEnd), L, 0, L, false));
  else if (capEnd === 'dome') strips.push(domeStrip(R1, R1, L, 1, true, true));
  const innerFrom = strips.length;
  const rims = new Set<number>();

  if (bore) {
    // As below: across the top, down the hollow, across the bottom. An end
    // the hollow does not reach is a whole disc.
    const first = bore[0], last = bore[bore.length - 1];
    const across = (...q: [number, number, number, number]) => { rims.add(strips.length); strips.push(line(...q, false)); };
    across(R1, L, last.h < L ? 0 : last.r, L);
    if (last.h < L) strips.push(line(0, last.h, last.r, last.h, false));
    for (let k = bore.length - 1; k > 0; k--) strips.push(line(bore[k].r, bore[k].h, bore[k - 1].r, bore[k - 1].h, false));
    if (first.h > 0) strips.push(line(first.r, first.h, 0, first.h, false));
    across(first.h > 0 ? 0 : first.r, 0, R0, 0);
  } else if (hollow) {
    const w = p.wall!;
    const r0 = R0 - w, r1 = R1 - w;
    if (!(r0 > 0) || !(r1 > 0)) {
      throw new Error(`View3D: cylinder ${p.id} wall ${w} m is not less than its radius (${R0}, ${R1})`);
    }
    if ((capBase === 'dome' && !(R0 > 2 * w)) || (capEnd === 'dome' && !(R1 > 2 * w))) {
      throw new Error(`View3D: cylinder ${p.id} wall ${w} m is too thick for its domed head (radius ${R0}, ${R1})`);
    }
    // Inner surface, walked end -> base (normals inward = toward the axis)
    // with a rim across each open end. A closed end of a hollow shell gets
    // an inner floor (flat) or inner head (dome) set in by the wall.
    const rAt = (h: number) => r0 + (r1 - r0) * (L > 0 ? h / L : 0);
    let hTop = L, hBottom = 0;
    if (capEnd === 'open') { if (jEnd < w) { rims.add(strips.length); strips.push(line(R1 - jEnd, L, r1, L, false)); } }
    else if (capEnd === 'flat') hTop = L - w;
    if (capBase === 'flat') hBottom = w;
    if (!(hTop > hBottom)) throw new Error(`View3D: cylinder ${p.id} wall ${w} m leaves no inside (length ${L})`);
    if (capEnd === 'flat') strips.push(line(0, hTop, rAt(hTop), hTop, false));
    else if (capEnd === 'dome') strips.push(domeStrip(r1, R1 - 2 * w, L, 1, false, false));
    strips.push(line(rAt(hTop), hTop, rAt(hBottom), hBottom, false));
    if (capBase === 'flat') strips.push(line(rAt(hBottom), hBottom, 0, hBottom, false));
    else if (capBase === 'dome') strips.push(domeStrip(r0, R0 - 2 * w, 0, -1, true, false));
    if (capBase === 'open' && jBase < w) { rims.add(strips.length); strips.push(line(r0, 0, R0 - jBase, 0, false)); }
  }

  // The inner skin faces what the shell holds; the rims across open ends are wall
  const insideStrip = strips.map((_, k) => k >= innerFrom && !rims.has(k));
  let drawn = strips;
  if (p.floorAt !== undefined) {
    if (hollow || open || capBase !== 'flat' || !(p.floorAt > 0 && p.floorAt < L)) {
      throw new Error(`View3D: cylinder ${p.id} floorAt ${p.floorAt}: only for a closed, flat-based one, within its length (${L})`);
    }
    // Not part of the shell's profile (which the liquid's section is read off): only drawn
    drawn = [...strips, line(R0 + (R1 - R0) * p.floorAt / L, p.floorAt, 0, p.floorAt, false)];
    insideStrip.push(true);
  }
  const g = revolve(drawn, segments, insideStrip);
  const axis = unitThree(p.axis, `cylinder ${p.id} axis`);
  g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), axis));
  g.translate(...toThree(p.base).toArray());
  return { geometry: g, open: open && !hollow, hollow, strips, innerFrom };
}

/** True when a model axis is straight up. */
function isUp(a: Vec3): boolean {
  return Math.abs(a.x) < 1e-9 && Math.abs(a.y) < 1e-9 && a.z > 0;
}

/**
 * The section of a hollow upright shell's wall on a half-plane from its
 * axis: the closed outline its profile strips walk (outer surface up, inner
 * surface down, the rims and the axis closing it), filled, in a local frame
 * with x = radius, y = height above the base. Turned about the axis it is
 * the face a cut through the wall shows.
 */
function wallSectionGeometry(strips: ProfilePoint[][], what: string): THREE.BufferGeometry {
  const loop: THREE.Vector2[] = [];
  for (const s of strips) {
    for (const q of s) {
      const last = loop[loop.length - 1];
      if (!last || Math.abs(last.x - q.r) > 1e-9 || Math.abs(last.y - q.h) > 1e-9) loop.push(new THREE.Vector2(q.r, q.h));
    }
  }
  if (loop.length > 1 && loop[0].distanceTo(loop[loop.length - 1]) < 1e-9) loop.pop();
  const tris = THREE.ShapeUtils.triangulateShape(loop, []);
  if (loop.length < 3 || tris.length === 0) throw new Error(`View3D: ${what}: its wall section did not triangulate (${loop.length} points)`);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(loop.flatMap(v => [v.x, v.y, 0]), 3));
  g.setIndex(tris.flat());
  g.computeVertexNormals();
  return g;
}

/**
 * A triangle fan of `n` outline points round a centre point, positions
 * written later (LiquidSurface.place). Convex outlines only.
 */
function fanGeometry(n: number): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  const pos = new THREE.Float32BufferAttribute(new Float32Array((n + 1) * 3), 3);
  pos.setUsage(THREE.DynamicDrawUsage);
  g.setAttribute('position', pos);
  const normals: number[] = [];
  for (let k = 0; k <= n; k++) normals.push(0, 1, 0);
  g.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  const idx: number[] = [];
  for (let k = 0; k < n; k++) idx.push(n, k, (k + 1) % n);
  g.setIndex(idx);
  return g;
}

/**
 * The inside of a shell at a world height, as a convex plan outline (three
 * axes: [x, z] pairs) - or null where the shell has no inside at that
 * height. Built for the shapes whose section is plain; null from the
 * factory for the rest.
 */
type SectionAt = (y: number) => Array<[number, number]> | null;

function liquidSection(part: Part3D, cyl: CylinderBuild | null): { n: number; at: SectionAt } | null {
  if (part.shape === 'cylinder' && cyl && isUp(part.axis)) {
    // Upright body of revolution: the drawn inner surface's radius at that
    // height (outer surface for a closed shell), from the very profile the
    // mesh was revolved from, at the mesh's own angles so the edge meets it
    const strips = cyl.hollow ? cyl.strips.slice(cyl.innerFrom) : cyl.strips.slice(0, cyl.innerFrom);
    const base = toThree(part.base);
    const n = CYL_SEGMENTS;
    return {
      n,
      at: (y) => {
        const h = y - base.y;
        let r = -1;
        for (const s of strips) {
          for (let k = 1; k < s.length; k++) {
            const a = s[k - 1], b = s[k];
            if (a.h === b.h) continue;   // a floor, a roof, a rim
            const lo = Math.min(a.h, b.h), hi = Math.max(a.h, b.h);
            if (h < lo || h > hi) continue;
            const rr = a.r + (b.r - a.r) * (h - a.h) / (b.h - a.h);
            if (rr > r) r = rr;
          }
        }
        if (!(r > 0)) return null;
        const out: Array<[number, number]> = [];
        for (let i = 0; i < n; i++) {
          const phi = (i / n) * Math.PI * 2;
          out.push([base.x + r * Math.sin(phi), base.z + r * Math.cos(phi)]);
        }
        return out;
      },
    };
  }
  if (part.shape === 'cylinder' && cyl && !cyl.hollow && Math.abs(part.axis.z) < 1e-9
      && (part.radiusEnd === undefined || part.radiusEnd === part.radius)) {
    // Horizontal drum: a band of half-width c along the length, closed by
    // the plan section of each end - a half-ellipse c/2 deep for a 2:1
    // head, straight across for a flat end
    const R = part.radius, L = part.length;
    const ax = part.axis.x, ay = part.axis.y;
    const an = Math.hypot(ax, ay);
    const ux = ax / an, uy = ay / an;   // along, model plan
    const vx = -uy, vy = ux;            // across
    const zAxis = part.base.z;
    const m = LIQUID_ARC_STEPS;
    const n = 2 * (m + 1);
    const plan = (s: number, t: number): [number, number] => {
      const x = part.base.x + ux * s + vx * t, y = part.base.y + uy * s + vy * t;
      return [x, -y];
    };
    return {
      n,
      at: (y) => {
        const dz = y - zAxis;
        if (!(Math.abs(dz) < R)) return null;
        const c = Math.sqrt(R * R - dz * dz);
        const out: Array<[number, number]> = [];
        // Far end, +c round to -c; then the base end, -c round to +c
        for (const [s0, dir, cap] of [[L, 1, part.capEnd], [0, -1, part.capBase]] as const) {
          for (let k = 0; k <= m; k++) {
            const th = (k / m) * Math.PI;   // 0 .. pi
            const t = dir * c * Math.cos(th);
            const s = s0 + (cap === 'dome' ? dir * (c / 2) * Math.sin(th) : 0);
            out.push(plan(s, t));
          }
        }
        return out;
      },
    };
  }
  if (part.shape === 'box') {
    const w = part.wall ?? 0;
    const hx = part.size.x / 2 - w, hy = part.size.y / 2 - w;
    const z0 = part.center.z - part.size.z / 2 + (part.openBase ? 0 : w);
    const z1 = part.center.z + part.size.z / 2;
    const yaw = part.yaw ?? 0;
    const c = Math.cos(yaw), s = Math.sin(yaw);
    const corners = [[-hx, -hy], [hx, -hy], [hx, hy], [-hx, hy]].map(([lx, ly]) => {
      const x = part.center.x + c * lx - s * ly, y = part.center.y + s * lx + c * ly;
      return [x, -y] as [number, number];
    });
    return { n: 4, at: (y) => (y > z0 && y < z1 ? corners : null) };
  }
  return null;
}

/** Take the lower and/or upper face off a box geometry (three's axes: the faces across y). */
function dropEnds(g: THREE.BufferGeometry, lower: boolean, upper: boolean): void {
  if (!lower && !upper) return;
  const nrm = g.getAttribute('normal');
  keepFaces(g, i => !((lower && nrm.getY(i) < -0.5) || (upper && nrm.getY(i) > 0.5)));
}

/** Drop the triangles of a flat-faced geometry whose first vertex `keep` refuses. */
function keepFaces(g: THREE.BufferGeometry, keep: (vertex: number) => boolean): void {
  const idx = g.getIndex()!, kept: number[] = [];
  for (let i = 0; i < idx.count; i += 3) {
    if (keep(idx.getX(i))) kept.push(idx.getX(i), idx.getX(i + 1), idx.getX(i + 2));
  }
  g.setIndex(kept);
}

function boxGeometry(p: BoxPart): THREE.BufferGeometry {
  checkFinite(p.center, `box ${p.id} center`);
  const sx = p.size.x, sy = p.size.y, sz = p.size.z;
  if (!(sx > 0) || !(sy > 0) || !(sz > 0)) throw new Error(`View3D: box ${p.id} has bad size ${JSON.stringify(p.size)}`);
  let g: THREE.BufferGeometry;
  if (p.wall !== undefined) {
    const w = p.wall;
    const floor = p.openBase ? 0 : w;
    if (!(w > 0) || 2 * w >= sx || 2 * w >= sy || floor >= sz) {
      throw new Error(`View3D: box ${p.id} wall ${w} m does not fit its size ${JSON.stringify(p.size)}`);
    }
    // Two full-length walls along x, two inset walls along y, standing on the floor slab if there is
    // one. Built in model (x, y, z) about the centre.
    const wallH = sz - floor;
    const wallZ = floor / 2;
    const pieces: Array<[number, number, number, number, number, number]> = [
      [0, sy / 2 - w / 2, wallZ, sx, w, wallH],
      [0, -sy / 2 + w / 2, wallZ, sx, w, wallH],
      [sx / 2 - w / 2, 0, wallZ, w, sy - 2 * w, wallH],
      [-sx / 2 + w / 2, 0, wallZ, w, sy - 2 * w, wallH],
    ];
    if (floor > 0) pieces.push([0, 0, -sz / 2 + floor / 2, sx, sy, floor]);
    // Walls whose ends are buried in a joint are drawn without them
    const { below = 0, above = 0 } = p.joint ?? {};
    if ((below > 0 && (floor > 0 || below < w)) || (above > 0 && above < w)) {
      throw new Error(`View3D: box ${p.id} joint ${JSON.stringify(p.joint)} is not the full thickness of its ${w} m walls`);
    }
    const geoms = pieces.map(([cx, cy, cz, bx, by, bz]) => {
      const b = new THREE.BoxGeometry(bx, bz, by);
      dropEnds(b, below > 0, above > 0);
      b.translate(cx, cz, -cy);
      return b;
    });
    g = merge(geoms, `box ${p.id}`);
    // A face on the box's outer boundary is wall seen from outside; every
    // other face (the walls' inner sides, the floor's top) faces the inside
    const pos = g.getAttribute('position'), nrm = g.getAttribute('normal');
    const half = [sx / 2, sz / 2, sy / 2];
    const inside = new Float32Array(pos.count);
    for (let i = 0; i < pos.count; i++) {
      const out = pos.getX(i) * nrm.getX(i) + pos.getY(i) * nrm.getY(i) + pos.getZ(i) * nrm.getZ(i);
      const edge = half[0] * Math.abs(nrm.getX(i)) + half[1] * Math.abs(nrm.getY(i)) + half[2] * Math.abs(nrm.getZ(i));
      inside[i] = out < edge - w / 2 ? 1 : 0;
    }
    g.setAttribute(INSIDE_ATTR, new THREE.Float32BufferAttribute(inside, 1));
    if (p.skin) keepFaces(g, i => inside[i] > 0.5);
  } else if (p.skin) {
    g = new THREE.BoxGeometry(sx, sz, sy);
    const nrm = g.getAttribute('normal');
    keepFaces(g, i => nrm.getY(i) < -0.5);
  } else {
    g = new THREE.BoxGeometry(sx, sz, sy);
    const { below = 0, above = 0 } = p.joint ?? {};
    if (below > 0 || above > 0) {
      // An end face in a joint is only drawn inside it
      dropEnds(g, below > 0, above > 0);
      const geoms = [g];
      for (const [inset, up] of [[below, -1], [above, 1]] as const) {
        if (!(inset > 0)) continue;
        if (2 * inset >= Math.min(sx, sy)) throw new Error(`View3D: box ${p.id} joint ${inset} m leaves nothing of its face`);
        const f = new THREE.PlaneGeometry(sx - 2 * inset, sy - 2 * inset);
        f.rotateX(-up * Math.PI / 2);
        f.translate(0, up * sz / 2, 0);
        geoms.push(f);
      }
      g = merge(geoms, `box ${p.id}`);
    }
  }
  g.rotateY(p.yaw ?? 0);
  g.translate(...toThree(p.center).toArray());
  return g;
}

/** Plain boxes as one mesh, written straight into its arrays: a pool's racks are thousands of them, slow to make one by one and merge. */
function plainBoxes(id: string, boxes: Array<{ center: Vec3; size: Vec3 }>): THREE.BufferGeometry {
  const unit = new THREE.BoxGeometry(1, 1, 1).toNonIndexed();
  const at = unit.getAttribute('position').array, up = unit.getAttribute('normal').array, n = at.length;
  const positions = new Float32Array(n * boxes.length), normals = new Float32Array(n * boxes.length);
  boxes.forEach(({ center: c, size: q }, k) => {
    checkFinite(c, `box ${id}[${k}] center`);
    if (!(q.x > 0) || !(q.y > 0) || !(q.z > 0)) throw new Error(`View3D: box ${id}[${k}] has bad size ${JSON.stringify(q)}`);
    for (let i = 0; i < n; i += 3) {
      positions[k * n + i] = c.x + at[i] * q.x;
      positions[k * n + i + 1] = c.z + at[i + 1] * q.z;
      positions[k * n + i + 2] = -c.y + at[i + 2] * q.y;
    }
    normals.set(up, k * n);
  });
  unit.dispose();
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  return g;
}

/** A `block` solid: flat faces, each with its own corners. */
function blockGeometry(s: Extract<Solid3D, { kind: 'block' }>, id: string): THREE.BufferGeometry {
  for (const p of [...s.lower, ...s.upper]) checkFinite(p, `block ${id} corner`);
  const lo = s.lower.map(toThree), hi = s.upper.map(toThree);
  const faces = [[lo[3], lo[2], lo[1], lo[0]], hi, ...[0, 1, 2, 3].map(i => [lo[i], lo[(i + 1) % 4], hi[(i + 1) % 4], hi[i]])];
  // (A bent face is two triangles, each flat)
  const g = new THREE.BufferGeometry().setFromPoints(faces.flatMap(([a, b, c, d]) => [a, b, c, a, c, d]));
  g.computeVertexNormals();
  return g;
}

/** The middle of some solids, in plan. */
function solidsMiddle(p: SolidsPart): Vec3 {
  const at = p.solids.flatMap(s => s.kind === 'block' ? s.lower : s.kind === 'box' || s.kind === 'ring' ? [s.center] : s.kind === 'plate' ? s.outline : [s.base]);
  return { x: at.reduce((n, q) => n + q.x, 0) / at.length, y: at.reduce((n, q) => n + q.y, 0) / at.length, z: 0 };
}

/** Many plain solids as one mesh. */
function solidsGeometry(p: SolidsPart): THREE.BufferGeometry {
  if (p.solids.length === 0) throw new Error(`View3D: part ${p.id} has no solids`);
  const boxes = p.solids.filter((s): s is Extract<Solid3D, { kind: 'box' }> => s.kind === 'box');
  if (boxes.length === p.solids.length) return plainBoxes(p.id, boxes);
  const geoms = p.solids.flatMap((s, i): THREE.BufferGeometry[] => {
    const id = `${p.id}[${i}]`;
    switch (s.kind) {
      case 'cylinder': return [cylinderGeometry({ id, material: p.material, shape: 'cylinder', base: s.base, axis: s.axis,
        length: s.length, radius: s.radius, radiusEnd: s.radiusEnd }, s.sides).geometry];
      case 'ring': {
        checkFinite(s.center, `ring ${id}`);
        const tubeEnd = s.tubeEnd ?? s.tube;
        if (!(s.tube > 0) || !(tubeEnd > 0) || !(s.radius > Math.max(s.tube, tubeEnd))) {
          throw new Error(`View3D: bad ring ${id} (radius ${s.radius}, tube ${s.tube} to ${tubeEnd})`);
        }
        const g = new THREE.TorusGeometry(s.radius, s.tube, s.tubeEnd ? 16 : 8, s.tubeEnd ? 48 : 32);   // about z
        if (s.tubeEnd !== undefined) {
          // Each vertex stands off the bar's middle by its normal: move it out to the radius there
          const pos = g.getAttribute('position'), nor = g.getAttribute('normal'), uv = g.getAttribute('uv');
          for (let v = 0; v < pos.count; v++) {
            const grow = (tubeEnd - s.tube) * uv.getX(v);
            pos.setXYZ(v, pos.getX(v) + grow * nor.getX(v), pos.getY(v) + grow * nor.getY(v), pos.getZ(v) + grow * nor.getZ(v));
          }
        }
        g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), unitThree(s.axis, `ring ${id} axis`)));
        g.translate(...toThree(s.center).toArray());
        return [g];
      }
      case 'box': return [boxGeometry({ id, material: p.material, shape: 'box', center: s.center, size: s.size })];
      case 'plate': {
        s.outline.forEach(q => checkFinite(q, `plate ${id}`));
        if (!(s.thickness > 0)) throw new Error(`View3D: plate ${id} thickness ${s.thickness}`);
        const g = new THREE.ExtrudeGeometry(new THREE.Shape(s.outline.map(q => new THREE.Vector2(q.x, q.y))),
          { depth: s.thickness, bevelEnabled: false });
        g.rotateX(-Math.PI / 2);   // model (x, y, z) -> three (x, z, -y)
        g.translate(0, s.outline[0].z, 0);
        return [g];
      }
      case 'block': return [blockGeometry(s, id)];
      case 'blades': {
        checkFinite(s.base, `blades ${id}`);
        const span = s.outerRadius - s.innerRadius;
        if (!(span > 0) || !(s.chord > 0) || !(s.thickness > 0) || !(s.count >= 1)) throw new Error(`View3D: bad blades ${id} ${JSON.stringify(s)}`);
        const turn = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), unitThree(s.axis, `blades ${id} axis`));
        const at = toThree(s.base);
        return Array.from({ length: s.count }, (_, k) => {
          // Made with the axis up and the blade standing out along z
          const g = new THREE.BoxGeometry(s.thickness, s.chord, span);
          g.rotateZ(s.stagger);
          g.translate(0, 0, s.innerRadius + span / 2);
          g.rotateY((k / s.count) * 2 * Math.PI);
          g.applyQuaternion(turn);
          g.translate(at.x, at.y, at.z);
          return g;
        });
      }
    }
  });
  // Merging wants the same attributes in every piece, and all of them indexed or none
  const plain = geoms.map(g => {
    const q = g.index ? g.toNonIndexed() : g;
    if (q !== g) g.dispose();
    for (const name of Object.keys(q.attributes)) if (name !== 'position' && name !== 'normal') q.deleteAttribute(name);
    return q;
  });
  return merge(plain, `solids ${p.id}`);
}

function surfaceGeometry(p: SurfacePart): THREE.BufferGeometry {
  if (p.outline.length < 3) throw new Error(`View3D: surface ${p.id} outline has ${p.outline.length} points`);
  for (const v of p.outline) checkFinite(v, `surface ${p.id} outline point`);
  const z = p.outline[0].z;
  const shape = new THREE.Shape(p.outline.map(v => new THREE.Vector2(v.x, v.y)));
  const g = new THREE.ShapeGeometry(shape);
  // Shape lies in the model plan (x east, y north) with normal +z: rotate it into three's axes, then lift
  g.rotateX(-Math.PI / 2);
  g.translate(0, z, 0);
  return g;
}

function merge(geoms: THREE.BufferGeometry[], what: string): THREE.BufferGeometry {
  if (geoms.length === 1) return geoms[0];
  const merged = mergeGeometries(geoms, false);
  for (const g of geoms) g.dispose();
  if (!merged) throw new Error(`View3D: could not merge the pieces of ${what}`);
  return merged;
}

// ---------------------------------------------------------------------------
// Ground

/** Ground height (model z) at a plan point: bilinear between cell centres, held at the edges (terrainHeightAt's rule). */
function terrainHeight(spec: TerrainSpec, x: number, y: number): number {
  const fx = (x - spec.origin.x) / spec.cellSize;
  const fy = (y - spec.origin.y) / spec.cellSize;
  const ix = Math.min(spec.cols - 1, Math.max(0, fx));
  const iy = Math.min(spec.rows - 1, Math.max(0, fy));
  const i0 = Math.floor(ix), j0 = Math.floor(iy);
  const i1 = Math.min(spec.cols - 1, i0 + 1), j1 = Math.min(spec.rows - 1, j0 + 1);
  const tx = ix - i0, ty = iy - j0;
  const h = (i: number, j: number) => spec.heights[j * spec.cols + i];
  return (h(i0, j0) * (1 - tx) + h(i1, j0) * tx) * (1 - ty) + (h(i0, j1) * (1 - tx) + h(i1, j1) * tx) * ty;
}

/** Far beyond the map's own cells the ground (and an open sea) goes on in rings this many wide. */
const TERRAIN_RINGS = 24;
/**
 * How far out each ring stands. Each is wider than the last by the same
 * factor: one ring kilometres wide would show stripes, as one flat quad does
 * (buildGround).
 */
function ringReaches(cellSize: number, reach: number): number[] {
  return Array.from({ length: TERRAIN_RINGS }, (_, k) => cellSize * (reach / cellSize) ** (k / (TERRAIN_RINGS - 1)));
}

/** A sea: the water body's sheet, on the ground's own grid, knowing the ground's height under it (water.ts). */
function seaGeometry(p: SurfacePart, spec: TerrainSpec, reach: number): THREE.BufferGeometry {
  const xsAll = p.outline.map(q => q.x), ysAll = p.outline.map(q => q.y), z = p.outline[0].z;
  const open = p.openSides ?? {};
  const linesOf = (lo: number, hi: number, o: number, n: number, below?: true, above?: true): number[] => {
    const first = o, last = o + (n - 1) * spec.cellSize;
    const at = [lo, ...Array.from({ length: n }, (_, k) => o + k * spec.cellSize).filter(v => v > lo && v < hi), hi];
    const out = ringReaches(spec.cellSize, reach);
    return [...(below ? out.map(d => first - d).reverse().filter(v => v < lo) : []), ...at, ...(above ? out.map(d => last + d).filter(v => v > hi) : [])];
  };
  const xs = linesOf(Math.min(...xsAll), Math.max(...xsAll), spec.origin.x, spec.cols, open.west, open.east);
  const ys = linesOf(Math.min(...ysAll), Math.max(...ysAll), spec.origin.y, spec.rows, open.south, open.north);
  const positions: number[] = [], normals: number[] = [], bed: number[] = [], indices: number[] = [];
  for (const y of ys) for (const x of xs) {
    positions.push(x, z, -y);
    normals.push(0, 1, 0);
    bed.push(terrainHeight(spec, x, y));
  }
  for (let j = 0; j < ys.length - 1; j++) for (let i = 0; i < xs.length - 1; i++) {
    const a = j * xs.length + i, c = a + xs.length;
    indices.push(a, a + 1, c + 1, a, c + 1, c);
  }
  const g = new THREE.BufferGeometry();
  g.setIndex(indices);
  g.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  g.setAttribute(BED_ATTR, new THREE.Float32BufferAttribute(bed, 1));
  return g;
}

/**
 * The water standing in one hollow of the ground: a flat sheet at height 0
 * (moved to where it stands) on the ground's own triangles, so its edge is
 * the true waterline. Only triangles with a corner of this hollow under
 * water are part of it - lower ground over the ridge is not - so they are
 * sorted by that corner's height (`lows`): the first so many are wet.
 */
function puddleGeometry(land: TerrainModel, basin: number, reach: number): { geometry: THREE.BufferGeometry; lows: number[] } {
  const { origin, cellSize, cols, rows, heights } = land.spec;
  const out = ringReaches(cellSize, reach), R = TERRAIN_RINGS;
  const at = (o: number, n: number, k: number) => k < R ? o - out[R - 1 - k] : k < R + n ? o + (k - R) * cellSize : o + (n - 1) * cellSize + out[k - R - n];
  const cellOf = (i: number, j: number) => Math.max(0, Math.min(rows - 1, j - R)) * cols + Math.max(0, Math.min(cols - 1, i - R));
  const positions: number[] = [], normals: number[] = [], bed: number[] = [];
  const vertexOf = new Map<number, number>();
  const nx = cols + 2 * R, ny = rows + 2 * R;
  const vertex = (i: number, j: number): number => {
    const key = j * nx + i;
    let v = vertexOf.get(key);
    if (v === undefined) {
      vertexOf.set(key, v = bed.length);
      positions.push(at(origin.x, cols, i), 0, -at(origin.y, rows, j));
      normals.push(0, 1, 0);
      bed.push(heights[cellOf(i, j)]);
    }
    return v;
  };
  const tris: Array<{ low: number; v: number[] }> = [];
  for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) {
    // (split as terrainMesh splits them)
    for (const tri of [[[i, j], [i + 1, j], [i + 1, j + 1]], [[i, j], [i + 1, j + 1], [i, j + 1]]]) {
      let low = Infinity;
      for (const [a, b] of tri) { const c = cellOf(a, b); if (land.basinOf[c] === basin) low = Math.min(low, heights[c]); }
      if (low < Infinity) tris.push({ low, v: tri.map(([a, b]) => vertex(a, b)) });
    }
  }
  tris.sort((a, b) => a.low - b.low);
  const geometry = new THREE.BufferGeometry();
  geometry.setIndex(tris.flatMap(t => t.v));
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geometry.setAttribute(BED_ATTR, new THREE.Float32BufferAttribute(bed, 1));
  return { geometry, lows: tris.map(t => t.low) };
}

/** The beach: ground up to this far over the sea is bare sand, and by the second height it has its usual colour (m). */
const BEACH_TO = [1.2, 4.5];

/** `seas`: the heights open seas stand at. */
function terrainMesh(spec: TerrainSpec, reach: number, seas: number[]): THREE.Mesh {
  const { origin, cellSize, cols, rows, heights } = spec;
  if (heights.length !== cols * rows) {
    throw new Error(`View3D: terrain has ${heights.length} heights for ${cols} x ${rows} cells`);
  }
  // Vertices at the cell centres, plus rings carried far out at the edge
  // heights (terrain-3d.ts's mesh has one)
  const RINGS = TERRAIN_RINGS;
  const out = ringReaches(cellSize, reach);
  const lineOf = (o: number, n: number) => [
    ...out.map(d => o - d).reverse(),
    ...Array.from({ length: n }, (_, k) => o + k * cellSize),
    ...out.map(d => o + (n - 1) * cellSize + d),
  ];
  const xs = lineOf(origin.x, cols), ys = lineOf(origin.y, rows);
  const nx = xs.length, ny = ys.length;
  let hMin = Infinity, hMax = -Infinity;
  for (const h of heights) { if (h < hMin) hMin = h; if (h > hMax) hMax = h; }
  const span = Math.max(1, hMax - hMin);
  const positions: number[] = [];
  const colours: number[] = [];
  const c = new THREE.Color(), beach = new THREE.Color('#e3d3a4');
  for (let j = 0; j < ny; j++) {
    const cj = Math.max(0, Math.min(rows - 1, j - RINGS));
    for (let i = 0; i < nx; i++) {
      const ci = Math.max(0, Math.min(cols - 1, i - RINGS));
      const h = heights[cj * cols + ci];
      positions.push(xs[i], h, -ys[j]);
      // terrain-3d.ts groundColour's height tint (valley green to hilltop tan) over sand; the light does the slope shading
      const t = (h - hMin) / span;
      c.setRGB(
        ((70 + 140 * t) * 0.5 + 217 * 0.5) / 255,
        ((125 + 45 * t) * 0.5 + 197 * 0.5) / 255,
        ((55 + 55 * t) * 0.5 + 144 * 0.5) / 255,
        THREE.SRGBColorSpace,
      );
      for (const sea of seas) c.lerp(beach, 1 - THREE.MathUtils.smoothstep(h - sea, BEACH_TO[0], BEACH_TO[1]));
      colours.push(c.r, c.g, c.b);
    }
  }
  const indices: number[] = [];
  for (let j = 0; j < ny - 1; j++) {
    for (let i = 0; i < nx - 1; i++) {
      const v00 = j * nx + i, v10 = v00 + 1, v01 = v00 + nx, v11 = v01 + 1;
      // Counter-clockwise seen from above in the plan: faces up
      indices.push(v00, v10, v11, v00, v11, v01);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setIndex(indices);
  g.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(colours, 3));
  g.computeVertexNormals();
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 1, metalness: 0 });
  const mesh = new THREE.Mesh(g, m);
  mesh.receiveShadow = true;
  return mesh;
}

/**
 * Cut plan rectangles out of the ground (model axes): fragments over them
 * are discarded, so a pool sunk into the ground is open to the sky with
 * exactly its own outline, whatever the terrain's cell size.
 */
function installHoleShader(mat: THREE.Material, holes: GroundHole3D[]): void {
  // In three's axes a plan rectangle is x in [x0, x1], z in [-y1, -y0]
  const rects = holes.map(h => {
    if (![h.x0, h.y0, h.x1, h.y1].every(Number.isFinite) || !(h.x1 > h.x0) || !(h.y1 > h.y0)) {
      throw new Error(`View3D: bad ground hole ${JSON.stringify(h)}`);
    }
    return new THREE.Vector4(h.x0, -h.y1, h.x1, -h.y0);
  });
  const round = holes.map(h => h.round ? 1 : 0);
  const n = rects.length;
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uHoles = { value: rects };
    shader.uniforms.uHoleRound = { value: round };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vHolePlan;')
      .replace('#include <project_vertex>', '#include <project_vertex>\nvHolePlan = (modelMatrix * vec4(transformed, 1.0)).xz;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\nuniform vec4 uHoles[${n}];\nuniform float uHoleRound[${n}];\nvarying vec2 vHolePlan;`)
      .replace('void main() {', `void main() {\n  for (int i = 0; i < ${n}; i++) {\n    vec4 h = uHoles[i];\n    vec2 q = abs(2.0 * vHolePlan - h.xy - h.zw) / (h.zw - h.xy);\n    if (uHoleRound[i] > 0.5 ? dot(q, q) < 1.0 : max(q.x, q.y) < 1.0) discard;\n  }`);
  };
  mat.customProgramCacheKey = () => `scene3d-holes-${n}`;
}

// ---------------------------------------------------------------------------

interface PartRecord {
  part: Part3D;
  meshes: THREE.Mesh[];
  /** Materials that take the part's live colour. */
  materials: THREE.MeshStandardMaterial[];
  rest: THREE.Color;
  translucent: boolean;
  /**
   * A part that shows a liquid level: the level's world height and colour
   * (shader uniforms), the part's height span, and the liquid surface laid
   * across its inside (absent for shapes with no plain section).
   */
  level?: { uniforms: LevelUniforms; minY: number; maxY: number;
    /** On the clear liquid, and on the froth over it. */
    surfaces?: { liquid: LiquidSurface; froth: LiquidSurface } };
  cut?: CutRecord;
  specks?: SpeckUniforms;
  bundle?: BundleUniforms;
  /** On stored fuel: the share of it that has melted away. */
  gone?: { value: number };
  /** On a pool's water: what it tells the parts that stand in it. */
  wet?: Immersion;
  /** The size it is drawn at now, where that is not as the model has it (setShapes). */
  shape?: CylinderShape;
  /** A rotor's speed as shown now (fraction of rated). */
  shownSpeed?: number;
}

interface LevelUniforms { uLevelY: { value: number }; uLiquid: { value: THREE.Color };
  /** Steam carried down into the liquid: what it is then a mixture of (none: clear). */
  uLiquidSpeck: { value: THREE.Vector4[] }; uLiquidSpecks: { value: number };
  /** Froth from the liquid's top up to here, and what it is a mixture of. */
  uFrothY: { value: number }; uFroth: { value: THREE.Color }; uFrothSpeck: { value: THREE.Vector4[] }; uFrothSpecks: { value: number } }

function levelUniforms(): LevelUniforms {
  return { uLevelY: { value: NO_LEVEL }, uLiquid: { value: new THREE.Color() },
    uLiquidSpeck: { value: Array.from({ length: MAX_SPECKS }, () => new THREE.Vector4()) }, uLiquidSpecks: { value: 0 }, uFrothY: { value: NO_LEVEL }, uFroth: { value: new THREE.Color() },
    uFrothSpeck: { value: Array.from({ length: MAX_SPECKS }, () => new THREE.Vector4()) }, uFrothSpecks: { value: 0 } };
}

/** The colour of a mixture held in uniforms `list` (`count` of them; none: `plain`) at `world`. */
const mixGlsl = (list: string, count: string, plain: string) => `
  if (${count} < 1) return ${plain};
  vec2 pick = speckPick(world);
  vec3 c = ${list}[0].rgb;
  for (int i = 1; i < ${MAX_SPECKS}; i++) if (i < ${count} && pick.x >= ${list}[i - 1].w) c = ${list}[i].rgb;
  return mix(c, ${plain}, pick.y);`;

/** What stands at a height in a shell showing a level: liquid, froth on it, else what is above them. */
const LEVEL_GLSL = `
uniform float uLevelY; uniform vec3 uLiquid; uniform vec4 uLiquidSpeck[${MAX_SPECKS}]; uniform int uLiquidSpecks;
uniform float uFrothY; uniform vec3 uFroth; uniform vec4 uFrothSpeck[${MAX_SPECKS}]; uniform int uFrothSpecks;
vec3 frothColor(vec3 world) {${mixGlsl('uFrothSpeck', 'uFrothSpecks', 'uFroth')}
}
vec3 liquidColor(vec3 world) {${mixGlsl('uLiquidSpeck', 'uLiquidSpecks', 'uLiquid')}
}
vec3 leveled(vec3 above, vec3 world) {
  return world.y < uLevelY ? liquidColor(world) : world.y < uFrothY ? frothColor(world) : above;
}
`;

/** The cutaway state shared by every cut part: the eye the wedges face and cos of the half-width (> 1: closed). */
interface CutShared { uCutEye: { value: THREE.Vector2 }; uCutEye3: { value: THREE.Vector3 }; uCutCos: { value: number };
  /** The same for pipes' slots. */
  uPathCos: { value: number } }

interface CutRecord {
  /** Three-axes plan point (x, z) of the vertical line the wedge is about (a shader uniform's value). */
  axis: THREE.Vector2;
  /** A wedge about a horizontal line instead: a point on it and its direction (three axes). */
  shaft?: { point: THREE.Vector3; dir: THREE.Vector3 };
  /** Only what is above this height is cut (a basin's walls, not its floor). */
  above?: number;
  /** A part hidden whole: its own centre (three x, z), tested against the wedge. Otherwise cut per fragment. */
  wholeAt?: THREE.Vector2;
  /** A thick wall's or a slab's two section faces (one per side of the wedge), turned about the axis each frame. */
  faces: Array<{ mesh: THREE.Mesh; side: 1 | -1; reshape?: (dx: number, dz: number) => void }>;
  faceMaterial?: THREE.MeshStandardMaterial;
}

interface LiquidSurface { mesh: THREE.Mesh; material: THREE.MeshStandardMaterial; n: number; at: SectionAt }

/** Plan circles a liquid surface is left out of: (x, z, radius) and the heights each spans. */
interface SurfaceHoles { uHole: { value: THREE.Vector3[] }; uHoleSpan: { value: THREE.Vector2[] } }

/** World height that puts the level under everything: no liquid shown. */
const NO_LEVEL = -1e30;

/**
 * The part's shader additions:
 *  - level: paint everything below a world-space horizontal plane in the
 *    liquid's colour - the stratified level the 2.5D view draws, on any
 *    shell shape and orientation, inside and out;
 *  - cut: discard what lies in the wedge about the vertical line through
 *    `axis` that faces the shared eye (see CUTAWAY in the file comment).
 * Both test the fragment's world position, so they need no geometry.
 */
function installPartShader(mat: THREE.MeshStandardMaterial, level: LevelUniforms | undefined,
                           cut: { shared: CutShared; axis: { value: THREE.Vector2 }; shaft?: { point: THREE.Vector3; dir: THREE.Vector3 }; closed?: boolean; above?: number; shell?: { value: THREE.Color }; shellFinish?: { value: THREE.Vector2 } } | undefined,
                           fill?: { spec: Fill3D; uniforms: FillUniforms; slice?: SliceUniforms }, specks?: SpeckUniforms, bundle?: BundleUniforms, holes?: SurfaceHoles): void {
  if (level && !specks) throw new Error('View3D: a level belongs to a part in a fluid\'s colour');
  if (bundle && !(fill && specks)) throw new Error('View3D: gaps and bands belong to a fill in a fluid\'s colour');
  if (!level && !cut && !fill && !specks && !holes) return;
  const shell = cut?.shell;
  mat.onBeforeCompile = (shader) => {
    let fragDecl = 'varying vec3 vPartWorld;';
    let fragMain = '';
    let vertDecl = 'varying vec3 vPartWorld;';
    let vertMain = 'vPartWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;';
    if (shell) {
      shader.uniforms.uShell = shell;
      shader.uniforms.uShellFinish = cut!.shellFinish!;
      fragDecl += '\nuniform vec3 uShell;\nuniform vec2 uShellFinish;\nvarying float vPartInside;';
      vertDecl += `\nattribute float ${INSIDE_ATTR};\nvarying float vPartInside;`;
      vertMain += `\nvPartInside = ${INSIDE_ATTR};`;
    }
    if (cut?.shaft) {
      shader.uniforms.uCutEye3 = cut.shared.uCutEye3;
      shader.uniforms.uCutCos = cut.shared.uCutCos;
      shader.uniforms.uCutPoint = { value: cut.shaft.point };
      shader.uniforms.uCutDir = { value: cut.shaft.dir };
      fragDecl += '\nuniform vec3 uCutEye3;\nuniform float uCutCos;\nuniform vec3 uCutPoint;\nuniform vec3 uCutDir;';
      // The same test as below, on what is left of the two offsets across the shaft
      fragMain = '\n  vec3 cutD = vPartWorld - uCutPoint;\n  cutD -= uCutDir * dot(cutD, uCutDir);\n' +
        '  vec3 cutE = uCutEye3 - uCutPoint;\n  cutE -= uCutDir * dot(cutE, uCutDir);\n' +
        '  if (dot(cutD, cutE) > uCutCos * length(cutD) * length(cutE)) discard;';
    } else if (cut) {
      shader.uniforms.uCutEye = cut.shared.uCutEye;
      shader.uniforms.uCutCos = cut.shared.uCutCos;
      shader.uniforms.uCutAxis = cut.axis;
      fragDecl += '\nuniform vec2 uCutEye;\nuniform float uCutCos;\nuniform vec2 uCutAxis;';
      if (cut.above !== undefined) {
        shader.uniforms.uCutAbove = { value: cut.above };
        fragDecl += '\nuniform float uCutAbove;';
      }
      const where = cut.above === undefined ? '' : 'vPartWorld.y > uCutAbove && ';
      // In the wedge when the angle between (fragment - axis) and (eye - axis)
      // is under the half-width; on the axis itself (either length 0) never
      fragMain = '\n  vec2 cutD = vPartWorld.xz - uCutAxis;\n  vec2 cutE = uCutEye - uCutAxis;\n' +
        (cut.closed
          // The section face that closes this cut covers part of a pixel at its edge, and a discard takes
          // whole ones: kept a pixel further, the two leave no gap for the sky to show through as dashes
          ? `  float cutIn = dot(cutD, cutE) / max(length(cutD) * length(cutE), 1e-9) - uCutCos;\n  if (${where}cutIn > min(fwidth(cutIn), 0.02)) discard;`
          : `  if (${where}dot(cutD, cutE) > uCutCos * length(cutD) * length(cutE)) discard;`);
    }
    if (holes) {
      const n = holes.uHole.value.length;
      Object.assign(shader.uniforms, holes);
      fragDecl += `\nuniform vec3 uHole[${n}];\nuniform vec2 uHoleSpan[${n}];`;
      fragMain += `\n  for (int i = 0; i < ${n}; i++) if (vPartWorld.y > uHoleSpan[i].x && vPartWorld.y < uHoleSpan[i].y && distance(vPartWorld.xz, uHole[i].xy) < uHole[i].z) discard;`;
    }
    if (fill?.slice) {
      Object.assign(shader.uniforms, fill.slice);
      fragDecl += '\nuniform vec3 uSliceAcross;\nuniform vec2 uSliceSpan;';
      // The slices of one cylinder have the same faces, so each pixel belongs to exactly one of them
      fragMain += '\n  float sliceAt = dot(vPartWorld, uSliceAcross);\n  if (sliceAt < uSliceSpan.x || sliceAt >= uSliceSpan.y) discard;';
    }
    if (specks) {
      Object.assign(shader.uniforms, specks);
      fragDecl += SPECK_GLSL;
    }
    if (level) {
      Object.assign(shader.uniforms, level);
      fragDecl += LEVEL_GLSL;
    }
    if (fill) {
      Object.assign(shader.uniforms, fill.uniforms);
      fragDecl += fillGlsl(fill.spec);
      if (bundle) {
        Object.assign(shader.uniforms, bundle);
        fragDecl += BUNDLE_GLSL;
      }
    }
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${vertDecl}`)
      .replace('#include <project_vertex>', `#include <project_vertex>\n${vertMain}`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${fragDecl}`)
      .replace('void main() {', `void main() {${fragMain}`);
    // The material's colour is the contents' (the space's); the liquid's
    // below the level. A cut shell shows them on its inside only - a thin
    // shell's back, a thick wall's inner skin - and its own wall outside
    const paint = (bundle ? 'diffuseColor.rgb = bandColor(specked(diffuseColor.rgb, vPartWorld), vPartWorld, dot(vPartWorld - uFillO, uFillA));\n' : specks ? 'diffuseColor.rgb = specked(diffuseColor.rgb, vPartWorld);\n' : '') + (level ? 'diffuseColor.rgb = leveled(diffuseColor.rgb, vPartWorld);' : '')
      + (shell ? '\nif (gl_FrontFacing && vPartInside < 0.5) diffuseColor.rgb = uShell;' : '');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <color_fragment>', `#include <color_fragment>\n${paint}`);
    if (shell) {
      // ...with its own finish (roughness, metalness) there too
      shader.fragmentShader = shader.fragmentShader.replace('#include <metalnessmap_fragment>', `#include <metalnessmap_fragment>
if (gl_FrontFacing && vPartInside < 0.5) { roughnessFactor = uShellFinish.x; metalnessFactor = uShellFinish.y; }`);
    }
    if (fill) {
      // Once the surface normal is known (and before any lighting): darken
      // the gaps and tilt the normal by the offset from the nearest centre,
      // a dome over each rod or pebble. (normal is in view space; the
      // pattern is worked in world space)
      shader.fragmentShader = shader.fragmentShader.replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
  {
    gFillN = normalize((vec4(normal, 0.0) * viewMatrix).xyz);
    fillSample(vPartWorld - uFillO);
    ${bundle ? `diffuseColor.rgb = mix(gapColor(vPartWorld) * ${GAP_LIGHT.toFixed(2)}, diffuseColor.rgb, gFillIn);` : 'diffuseColor.rgb *= gFillShade;'}
    vec3 fillB = gFillN * sqrt(max(1.0 - dot(gFillTilt, gFillTilt), 0.04)) + gFillTilt;
    normal = normalize((viewMatrix * vec4(fillB, 0.0)).xyz);
  }`);
    }
  };
  const fillKey = !fill ? '' : fill.spec.kind === 'rods' ? `F-rods-${fill.spec.lattice}` : `F-${fill.spec.kind}`;
  mat.customProgramCacheKey = () => `scene3d-part-${level ? 'L' : ''}${cut ? cut.shaft ? 'X' : `${cut.closed ? 'CF' : 'C'}${cut.above === undefined ? '' : 'A'}` : ''}${shell ? 'S' : ''}${specks ? 'M' : ''}${bundle ? 'B' : ''}${holes ? `H${holes.uHole.value.length}` : ''}${fill?.slice ? 'W' : ''}${fillKey}`;
}

/** The gaps between rods, tubes and pebbles are drawn this dark (a factor on the part's colour). */
const FILL_GAP_SHADE = 0.22;
/** Fuel-assembly outlines are drawn this dark. */
const FILL_GROUP_SHADE = 0.4;
/** A pebble's centre is shifted off its lattice point by up to this fraction of the pitch, each way. */
const FILL_PEBBLE_JITTER = 0.22;

/** Most lengths of different fluid a bundle's tubes are divided into (PartColor.bands). */
const MAX_BANDS = 3;

/**
 * What a tube bundle shows beyond one colour: bands of different fluid along
 * its tubes, and between the tubes what is in the shell round them - its
 * colour, specks and liquid level as they stand on the shell (`shell`: that
 * part's own uniforms, copied over each time the colours change).
 */
interface BundleUniforms {
  uBandCount: { value: number };
  /** Along the axis from the base (m): where each band ends. */
  uBandTo: { value: number[] };
  uBandPlain: { value: THREE.Color[] };
  uBandSpeck: { value: THREE.Vector4[] };
  uBandSpecks: { value: number[] };
  uGapPlain: { value: THREE.Color };
  uGapSpeck: { value: THREE.Vector4[] };
  uGapSpecks: { value: number };
  uLevelY: LevelUniforms['uLevelY']; uLiquid: LevelUniforms['uLiquid'];
  uLiquidSpeck: LevelUniforms['uLiquidSpeck']; uLiquidSpecks: LevelUniforms['uLiquidSpecks'];
  uFrothY: LevelUniforms['uFrothY']; uFroth: LevelUniforms['uFroth']; uFrothSpeck: LevelUniforms['uFrothSpeck']; uFrothSpecks: LevelUniforms['uFrothSpecks'];
}

function bundleUniforms(): BundleUniforms {
  const list = (n: number) => Array.from({ length: n }, () => new THREE.Vector4());
  return {
    uBandCount: { value: 0 }, uBandTo: { value: new Array(MAX_BANDS).fill(0) }, uBandPlain: { value: Array.from({ length: MAX_BANDS }, () => new THREE.Color()) },
    uBandSpeck: { value: list(MAX_BANDS * MAX_SPECKS) }, uBandSpecks: { value: new Array(MAX_BANDS).fill(0) },
    uGapPlain: { value: new THREE.Color(0, 0, 0) }, uGapSpeck: { value: list(MAX_SPECKS) }, uGapSpecks: { value: 0 },
    ...levelUniforms(),
  };
}

/** What is between the tubes is seen in the shade of them. */
const GAP_LIGHT = 0.8;

const BUNDLE_GLSL = `${LEVEL_GLSL}
uniform int uBandCount; uniform float uBandTo[${MAX_BANDS}]; uniform vec3 uBandPlain[${MAX_BANDS}];
uniform vec4 uBandSpeck[${MAX_BANDS * MAX_SPECKS}]; uniform int uBandSpecks[${MAX_BANDS}];
uniform vec3 uGapPlain; uniform vec4 uGapSpeck[${MAX_SPECKS}]; uniform int uGapSpecks;
vec3 bandColor(vec3 plain, vec3 world, float along) {
  if (uBandCount < 1) return plain;
  int k = 0;
  for (int i = 0; i < ${MAX_BANDS - 1}; i++) if (i < uBandCount - 1 && along > uBandTo[i]) k = i + 1;
  vec3 own = uBandPlain[k];
  if (uBandSpecks[k] < 1) return own;
  vec2 pick = speckPick(world);
  int at = k * ${MAX_SPECKS};
  vec3 c = uBandSpeck[at].rgb;
  for (int i = 1; i < ${MAX_SPECKS}; i++) if (i < uBandSpecks[k] && pick.x >= uBandSpeck[at + i - 1].w) c = uBandSpeck[at + i].rgb;
  return mix(c, own, pick.y);
}
vec3 gapSpace(vec3 world) {${mixGlsl('uGapSpeck', 'uGapSpecks', 'uGapPlain')}
}
vec3 gapColor(vec3 world) { return leveled(gapSpace(world), world); }
`;

/** A part's slice (PartBase.slice): the direction across it and the span kept, as world distances along that. */
interface SliceUniforms { uSliceAcross: { value: THREE.Vector3 }; uSliceSpan: { value: THREE.Vector2 } }

function sliceUniforms(part: CylinderPart): SliceUniforms | undefined {
  if (!part.slice) return undefined;
  const { from, to } = part.slice;
  if (!(from < to)) throw new Error(`View3D: part ${part.id} is sliced from ${from} to ${to}`);
  const across = unitThree(part.slice.across, `cylinder ${part.id} slice`);
  const at = toThree(part.base).dot(across);
  return { uSliceAcross: { value: across }, uSliceSpan: { value: new THREE.Vector2(at + from, at + to) } };
}

interface FillUniforms {
  uFillO: { value: THREE.Vector3 }; uFillA: { value: THREE.Vector3 };
  uFillU: { value: THREE.Vector3 }; uFillV: { value: THREE.Vector3 };
  /** pitch, radius, then per kind: rods (groupPitch or 0, bendFrom), coil (innerRadius, rise). */
  uFillP: { value: THREE.Vector4 };
  /** Assemblies: the share of the rods that has melted away. */
  uFillGone: { value: number };
}

function fillUniforms(part: { id: string; base: Vec3; axis: Vec3 }, fill: Fill3D): FillUniforms {
  if (!(fill.pitch > 0) || !(fill.diameter > 0)) {
    throw new Error(`View3D: part ${part.id} fill has pitch ${fill.pitch}, diameter ${fill.diameter}`);
  }
  const a = unitThree(part.axis, `cylinder ${part.id} axis`);
  // Across the axis: east where that is across it (a U-bend then turns over east-west), else north
  const east = new THREE.Vector3(1, 0, 0);
  const u = (Math.abs(a.dot(east)) < 0.9 ? east : new THREE.Vector3(0, 0, -1)).clone();
  u.addScaledVector(a, -u.dot(a)).normalize();
  const v = new THREE.Vector3().crossVectors(a, u);
  let p3 = 0, p4 = 0;
  if (fill.kind === 'rods') { p3 = fill.groupPitch ?? 0; p4 = fill.bendFrom ?? 1e30; }
  else if (fill.kind === 'assemblies') { p3 = fill.groupPitch; p4 = fill.across; }
  else if (fill.kind === 'coil') {
    if (!(fill.innerRadius >= 0) || !(fill.rise > 0)) throw new Error(`View3D: part ${part.id} coil inner radius ${fill.innerRadius}, rise ${fill.rise}`);
    p3 = fill.innerRadius; p4 = fill.rise;
  }
  return {
    uFillO: { value: toThree((fill.kind === 'pebbles' && fill.origin) || part.base) }, uFillA: { value: a }, uFillU: { value: u }, uFillV: { value: v },
    uFillP: { value: new THREE.Vector4(fill.pitch, fill.diameter / 2, p3, p4) },
    uFillGone: { value: 0 },
  };
}

/**
 * The fill pattern. fillSample sets gFillShade (a factor on the colour) and
 * gFillTilt (the offset from the nearest rod's centre line, or pebble's
 * centre, in radii: what the normal is tilted by) for the fragment at q
 * (world, relative to the cylinder's base).
 */
function fillGlsl(fill: Fill3D): string {
  const head = `
uniform vec3 uFillO; uniform vec3 uFillA; uniform vec3 uFillU; uniform vec3 uFillV;
uniform vec4 uFillP;
uniform float uFillGone;
float gFillShade = 1.0;
float gFillIn = 1.0;   // the share of what is seen here that is rod, not gap
vec3 gFillTilt = vec3(0.0);
vec3 gFillN = vec3(0.0, 1.0, 0.0);
// One round thing of radius r seen at offset w (world) from its centre, px the pixel's size:
// 'fade' (0..1) is how far the pattern has gone too fine to draw, 'cover' the share of the section things fill.
// Only the offset ALONG the surface counts, so the things nearest a face show whole against it
// (full-width rods down a bundle's side) rather than as the slivers the face would slice them into
void fillRound(vec3 w, float r, float px, float fade, float cover) {
  vec3 t = w - gFillN * dot(w, gFillN);
  float d = length(t);
  float inside = 1.0 - smoothstep(r - 0.5 * px, r + 0.5 * px, d);
  gFillIn = mix(inside, cover, fade);
  gFillShade = mix(${FILL_GAP_SHADE.toFixed(3)}, 1.0, gFillIn);
  gFillTilt = (t / r) * inside * (1.0 - fade);
}
float fillCell(float x, float p) { return x - (floor(x / p) + 0.5) * p; }
`;
  const fade = 'float px = length(fwidth(q));\n  float fade = smoothstep(0.2, 0.6, px / p);';
  if (fill.kind === 'rods') {
    const nearest = fill.lattice === 'square'
      ? 'vec2 d = vec2(fillCell(a, p), fillCell(b, p));\n  float cover = 0.7854 * r * r / (p * p) * 4.0;'
      : `float py = p * 1.7320508;
  vec2 d1 = vec2(fillCell(a, p), fillCell(b, py));
  vec2 d2 = vec2(fillCell(a + 0.5 * p, p), fillCell(b + 0.5 * py, py));
  vec2 d = dot(d1, d1) < dot(d2, d2) ? d1 : d2;
  float cover = 3.1416 * r * r / (p * py) * 2.0;`;
    return head + `
void fillSample(vec3 q) {
  float p = uFillP.x, r = uFillP.y, g = uFillP.z;
  float h = dot(q, uFillA), a = dot(q, uFillU), b = dot(q, uFillV);
  vec3 ea = uFillU;
  float hb = 2.0 * (h - uFillP.w);
  if (hb > 0.0) {
    // In the bends a rod keeps its distance from the bend's centre line (flattened 2:1 along the axis)
    vec3 across = a * uFillU + 2.0 * hb * uFillA;
    ea = normalize(across) * (a < 0.0 ? -1.0 : 1.0);
    a = (a < 0.0 ? -1.0 : 1.0) * length(vec2(a, hb));
  }
  ${fade}
  ${nearest}
  fillRound(d.x * ea + d.y * uFillV, r, px, fade, min(cover, 1.0));
  if (g > 0.0) {
    // Group outlines: at least a pixel wide, gone once a group is only a few pixels
    float e = min(abs(a - g * floor(a / g + 0.5)), abs(b - g * floor(b / g + 0.5)));
    float lw = max(0.5 * (p - 2.0 * r), 0.7 * px);
    float line = (1.0 - smoothstep(lw, lw + px, e)) * (1.0 - smoothstep(0.12, 0.3, px / g));
    gFillShade *= mix(1.0, ${FILL_GROUP_SHADE.toFixed(3)}, line);
  }
}
`;
  }
  if (fill.kind === 'assemblies') {
    return head + `
void fillSample(vec3 q) {
  float p = uFillP.x, r = uFillP.y, g = uFillP.z, n = uFillP.w;
  // From a corner of this square's own bundle, so its rods sit whole within it
  float a = fillCell(dot(q, uFillU), g) + 0.5 * n * p, b = fillCell(dot(q, uFillV), g) + 0.5 * n * p;
  ${fade}
  if (uFillGone > 0.0) {
    // The rod seen is the one just inside the face. They go one by one, and unevenly along their length
    vec3 in_ = q - 0.5 * p * gFillN;
    vec2 rod = floor(vec2(dot(in_, uFillU), dot(in_, uFillV)) / p);
    float own = fract(sin(dot(rod, vec2(12.9898, 78.233))) * 43758.5453);
    if (own + 0.12 * sin(dot(q, uFillA) * 17.0 + own * 40.0) * min(1.0, 5.0 * uFillGone) < uFillGone) discard;
  }
  fillRound(fillCell(a, p) * uFillU + fillCell(b, p) * uFillV, r, px, fade, 0.7);
}
`;
  }
  if (fill.kind === 'coil') {
    return head + `
void fillSample(vec3 q) {
  float p = uFillP.x, r = uFillP.y, rin = uFillP.z, rise = uFillP.w;
  float h = dot(q, uFillA), x = dot(q, uFillU), y = dot(q, uFillV);
  float rad = length(vec2(x, y));
  if (rad < rin) return;   // the central column: plain
  vec3 er = (x * uFillU + y * uFillV) / rad;
  float layer = floor((rad - rin) / p);
  float rl = rin + (layer + 0.5) * p;
  // Whole turns of pitch per circuit, so the winding closes on itself; alternate layers wound opposite ways
  float starts = max(1.0, floor(6.2831853 * rl * rise / p + 0.5));
  float hand = mod(layer, 2.0) < 0.5 ? 1.0 : -1.0;
  float s = h + hand * atan(y, x) * starts * p / 6.2831853;
  ${fade}
  fillRound((rad - rl) * er + fillCell(s, p) * uFillA, r, px, fade, min(3.1416 * r * r / (p * p), 1.0));
}
`;
  }
  return head + `
vec3 fillHash(vec3 c) {
  vec3 k = fract(c * vec3(0.1031, 0.1030, 0.0973));
  k += dot(k, k.yxz + 33.33);
  return fract((k.xxy + k.yxx) * k.zyx);
}
void fillSample(vec3 q) {
  float p = uFillP.x, r = uFillP.y;
  vec3 loc = vec3(dot(q, uFillU), dot(q, uFillA), dot(q, uFillV)) / p;
  vec3 cell = floor(loc);
  vec3 best = vec3(0.0);
  float bestD = 1e9;
  for (int i = -1; i <= 1; i++) for (int j = -1; j <= 1; j++) for (int k = -1; k <= 1; k++) {
    vec3 c = cell + vec3(float(i), float(j), float(k));
    vec3 w = loc - (c + 0.5 + (fillHash(c) - 0.5) * ${(2 * FILL_PEBBLE_JITTER).toFixed(3)});
    float d = dot(w, w);
    if (d < bestD) { bestD = d; best = w; }
  }
  ${fade}
  vec3 w = (best.x * uFillU + best.y * uFillA + best.z * uFillV) * p;
  fillRound(w, r, px, fade, 0.8);
}
`;
}

/** Is a plan position (model axes) within a rectangle, or the ellipse that fills it? */
/**
 * The cut earth round a hole, from the ground's edge down to `to`, facing
 * into the hole (so it is never seen from outside, through the lining).
 * Null where the ground is nowhere above that.
 */
function earthSides(h: GroundHole3D, to: number, grade: (x: number, y: number) => number): THREE.BufferGeometry | null {
  if (h.round) throw new Error(`View3D: earth sides are for rectangular holes, not ${JSON.stringify(h)}`);
  const positions: number[] = [], normals: number[] = [], indices: number[] = [];
  // Anticlockwise from above: the inside is on the left
  const corners = [[h.x0, h.y0], [h.x1, h.y0], [h.x1, h.y1], [h.x0, h.y1]];
  corners.forEach(([ax, ay], k) => {
    const [bx, by] = corners[(k + 1) % 4];
    const len = Math.hypot(bx - ax, by - ay), n = Math.max(1, Math.ceil(len / EARTH_STEP_M));
    const nx = -(by - ay) / len, ny = (bx - ax) / len;
    const start = positions.length / 3;
    for (let i = 0; i <= n; i++) {
      const x = ax + (bx - ax) * i / n, y = ay + (by - ay) * i / n;
      positions.push(x, to, -y, x, Math.max(to, grade(x, y)), -y);
      normals.push(nx, 0, -ny, nx, 0, -ny);
      if (i === n) continue;
      const v = start + 2 * i;
      indices.push(v, v + 1, v + 2, v + 1, v + 3, v + 2);
    }
  });
  if (!positions.some((y, i) => i % 3 === 1 && y > to)) return null;
  const g = new THREE.BufferGeometry();
  g.setIndex(indices);
  g.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  return g;
}

function inPlan(h: GroundHole3D, x: number, y: number): boolean {
  const u = (2 * x - h.x0 - h.x1) / (h.x1 - h.x0), v = (2 * y - h.y0 - h.y1) / (h.y1 - h.y0);
  return h.round ? Math.hypot(u, v) <= 1 : Math.abs(u) <= 1 && Math.abs(v) <= 1;
}

export class View3D {
  private readonly container: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera: THREE.PerspectiveCamera;
  private readonly controls: OrbitControls;
  private readonly sun: THREE.DirectionalLight;
  private readonly indoorSun: THREE.DirectionalLight;
  private sunShade: SunShade = { rooms: { plan: [], span: [], round: [] }, uToSun: { value: new THREE.Vector3(0, 1, 0) }, uSunDepthPerM: { value: 0 } };
  private readonly picture: Picture;
  private skyLight: THREE.WebGLRenderTarget;
  private readonly sky: THREE.Mesh;
  private readonly raycaster = new THREE.Raycaster();

  /** Everything built from the current model (parts and ground); replaced wholesale by setModel. */
  private modelGroup = new THREE.Group();
  private parts = new Map<string, PartRecord>();
  private pickables: THREE.Mesh[] = [];
  private signs: SignBoards | null = null;
  private readonly gauges = new GaugePosts();
  /** Farthest across the plan any building's room reaches (m). */
  private widestRoom = 0;
  private model: Scene3DModel | null = null;
  private groundAt: (x: number, y: number) => number = () => 0;
  /** Is there a pit here, where the ground is not drawn? */
  private overHole: (x: number, y: number) => boolean = () => false;
  /** Plant radius and how far out the ground runs, for the camera's far plane. */
  private radius = 1;
  private reach = GROUND_MIN_REACH;

  /** Water standing on the ground, by hollow: made when a hollow first holds some. */
  private readonly puddles = new Map<number, { mesh: THREE.Mesh; lows: number[] }>();
  /** The breaks, by the node that burst. */
  private readonly breaks = new Map<string, BreakSpray>();
  private readonly pools = new SpillPools();
  private readonly pebbles = new PebbleSpillView(h => {
    const mat = new THREE.MeshStandardMaterial({ roughness: MATERIAL_LOOKS.fuel.roughness, metalness: MATERIAL_LOOKS.fuel.metalness });
    const spec: Fill3D = { kind: 'pebbles', pitch: h.pitch, diameter: h.diameter };
    installPartShader(mat, undefined, undefined, { spec, uniforms: fillUniforms({ id: h.id, base: h.base, axis: { x: 0, y: 0, z: 1 } }, spec) });
    installSunShade(mat, this.sunShade, 'plain');
    return mat;
  });
  private readonly rubble = new SlabDebrisView(() => {
    const look = MATERIAL_LOOKS.concrete;
    const mat = new THREE.MeshStandardMaterial({ color: look.color, roughness: look.roughness, metalness: look.metalness, flatShading: true });
    installSunShade(mat, this.sunShade, 'plain');
    return mat;
  });
  private readonly fires = new Map<string, Flames>();
  private readonly melts = new Map<string, MeltFall>();
  /** Water running over the ground, by the connection it comes out of. */
  private readonly streams = new Map<string, GroundStream>();
  private readonly waterClock: WaterClock = { uWaterTime: { value: 0 } };
  private insets = { left: 0, top: 0, right: 0, bottom: 0 };
  private lastColors: Map<string, PartColor> | null = null;
  private highlighted = new Set<string>();
  private highlightLines: THREE.LineSegments[] = [];
  private readonly highlightLineMaterial = new THREE.LineBasicMaterial({ color: HIGHLIGHT_EDGE });
  private visible = true;
  private disposed = false;
  /**
   * Frees what the last model was drawn with, once the new one has been.
   * three.js drops a shader with the last material using it, so freed any
   * sooner, every shader is made again: seconds, in the middle of an accident.
   */
  private retired: Array<() => void> = [];
  private readonly scratch = new THREE.Color();
  private readonly scratchEmissive = new THREE.Color();
  /** Cutaway wedge width (degrees) and the uniforms every cut shell shares. */
  private cutawayDeg = DEFAULT_CUTAWAY_DEG;
  private readonly cutShared: CutShared = { uCutEye: { value: new THREE.Vector2() }, uCutEye3: { value: new THREE.Vector3() }, uCutCos: { value: 2 }, uPathCos: { value: 2 } };
  /** World size of a pixel at unit distance (specks.ts). */
  private lastSpin = performance.now();
  private readonly speckShared = { uPixel: { value: 1e-3 }, uSpeckTime: { value: 0 } };
  /** The cut state wants redoing even if the camera has not moved (new model, new width). */
  private cutDirty = true;
  /**
   * Arrow keys held down, each with the time (performance.now, ms) from
   * which its holding has not yet been spent on panning; and the seconds of
   * holding banked by keys released since the last render.
   */
  private readonly keysHeld = new Map<string, number>();
  private readonly keysBanked = new Map<string, number>();
  private readonly onKeyDown = (e: KeyboardEvent) => this.keyDown(e);
  private readonly onKeyUp = (e: KeyboardEvent) => this.keyUp(e);
  private readonly onBlur = () => { this.dropKeys(); this.resetControls(); };
  private readonly onVisibility = () => { if (document.hidden) { this.dropKeys(); this.resetControls(); } };
  /** The controls' `state` when no drag is going on (three.js's _STATE.NONE). */
  private readonly controlsIdleState: number;
  /** The ground's mesh, for finding the point under the cursor. */
  private groundMesh: THREE.Mesh | null = null;
  private jolt = { x: 0, y: 0 };
  /** The point a wheel gesture zooms about, kept while the cursor stays put (a touchpad sends dozens of events a second). */
  private wheelAnchor: { x: number; y: number; point: THREE.Vector3; eye: THREE.Vector3; target: THREE.Vector3; ahead: boolean } | null = null;
  private readonly onWheel = (e: WheelEvent) => this.wheelZoom(e);
  private readonly onPointerDownFirst = (e: PointerEvent) => {
    // A press in the view takes the keyboard away from the toolbar (a slider
    // or checkbox keeps focus after use), so the arrow keys then pan only
    const a = document.activeElement;
    if (a instanceof HTMLElement && a !== document.body && !this.container.contains(a)) a.blur();
    // A new gesture's first pointer while the controls still think a drag is
    // on: they missed its release, and would ignore this press and the wheel
    if (e.isPrimary && !this.controlsIdle()) this.resetControls();
  };
  private readonly onPointerMoveFirst = (e: PointerEvent) => {
    // A mouse with no button down cannot be dragging
    if (e.pointerType === 'mouse' && e.buttons === 0 && !this.controlsIdle()) this.resetControls();
  };

  constructor(container: HTMLElement) {
    this.container = container;
    this.canvas = document.createElement('canvas');
    Object.assign(this.canvas.style, {
      position: 'absolute', left: '0', top: '0', width: '100%', height: '100%', display: 'block', touchAction: 'none',
    });
    const probe = this.canvas.getContext('webgl2', { antialias: false, powerPreference: 'high-performance' });
    if (!probe) {
      throw new Error('3D view: this browser could not create a WebGL2 context (WebGL disabled, unsupported, or the GPU is blocklisted).');
    }
    container.appendChild(this.canvas);
    try {
      this.renderer = new THREE.WebGLRenderer({
        canvas: this.canvas, context: probe, antialias: false, logarithmicDepthBuffer: true,
      });
      this.picture = new Picture(this.renderer);   // smooths edges itself: the canvas need not
    } catch (e) {
      this.canvas.remove();
      throw new Error(`3D view: could not start WebGL: ${e instanceof Error ? e.message : String(e)}`);
    }
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap; // r187: PCFSoftShadowMap is gone; PCF is filtered (soft) already
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;

    this.camera = new THREE.PerspectiveCamera(45, 1, 0.1, 1000);
    this.controls = new OrbitControls(this.camera, this.canvas);
    // Undamped: a drag acts in full on the next frame, however far apart frames are
    this.controls.enableDamping = false;
    // The wheel (and a touchpad's scroll and pinch) is ours (wheelZoom): the
    // container takes it before the controls see it. A touchscreen pinch
    // stays with the controls, dollying toward the orbit target - their
    // zoom-to-cursor re-aims the camera at low angles, which ours does not
    this.controls.zoomToCursor = false;
    // Dragging right swings the camera the other way round the plant from
    // three.js's default (which turns the plant like a grabbed turntable);
    // dragging up, likewise. Touch orbit takes the same sign
    this.controls.rotateSpeed = -1;
    this.controls.screenSpacePanning = false; // pan along the ground
    this.controls.minDistance = MIN_ORBIT_DISTANCE;
    this.controls.maxPolarAngle = Math.PI / 2 - 0.02; // never look up from below the target
    this.controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.PAN };
    this.controls.touches = { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN };

    this.sun = new THREE.DirectionalLight('#fff1dc', SUN_INTENSITY);
    this.sun.castShadow = true;
    // The sun and the plant stand still, so the shadows are drawn only when
    // what casts them changes: a new model, or the cutaway hiding a part
    this.sun.shadow.autoUpdate = false;
    this.sun.shadow.mapSize.set(SHADOW_MAP_SIZE, SHADOW_MAP_SIZE);
    // The same sun as it shines indoors: no light of its own, only its shadow map (sunshade.ts).
    // The shader reads the two maps by number, in the order added here
    this.indoorSun = new THREE.DirectionalLight('#ffffff', 0);
    this.indoorSun.castShadow = true;
    this.indoorSun.shadow.autoUpdate = false;
    this.indoorSun.shadow.mapSize.set(SHADOW_MAP_SIZE, SHADOW_MAP_SIZE);
    for (const light of [this.sun, this.indoorSun]) this.scene.add(light, light.target);

    // Sky: a gradient sphere that follows the eye, horizon colour to zenith colour
    const skyGeo = new THREE.SphereGeometry(1, 32, 16);
    const top = new THREE.Color(SKY_TOP), horizon = new THREE.Color(SKY_HORIZON);
    const skyCol: number[] = [];
    const pos = skyGeo.getAttribute('position');
    for (let k = 0; k < pos.count; k++) {
      const y = pos.getY(k);
      const t = Math.pow(Math.max(0, y), 0.6);
      const col = horizon.clone().lerp(top, t);
      skyCol.push(col.r, col.g, col.b);
    }
    skyGeo.setAttribute('color', new THREE.Float32BufferAttribute(skyCol, 3));
    this.sky = new THREE.Mesh(skyGeo, new THREE.MeshBasicMaterial({
      vertexColors: true, side: THREE.BackSide, fog: false, depthWrite: false,
    }));
    this.sky.renderOrder = -1e9;
    this.sky.frustumCulled = false;
    this.scene.add(this.sky);
    this.scene.background = new THREE.Color(SKY_HORIZON);
    this.skyLight = skyLight(this.renderer, skyGeo);
    this.scene.environment = this.skyLight.texture;
    // A graphics reset empties the pictures drawn once and kept: draw them again
    this.canvas.addEventListener('webglcontextrestored', () => {
      if (this.disposed) return;
      this.skyLight.dispose();
      this.skyLight = skyLight(this.renderer, skyGeo);
      this.scene.environment = this.skyLight.texture;
      this.redrawShadows();
    });
    this.scene.environmentIntensity = SKY_INTENSITY;
    this.scene.fog = new THREE.Fog(SKY_HORIZON, 100, 1000);
    this.scene.add(this.modelGroup, this.gauges.group, this.pebbles.group, this.pools.group, this.rubble.group);

    this.controlsIdleState = (this.controls as unknown as { state: number }).state;

    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.onBlur);
    document.addEventListener('visibilitychange', this.onVisibility);
    // Capture phase on the container: these run before the controls' own listeners on the canvas
    container.addEventListener('pointerdown', this.onPointerDownFirst, true);
    container.addEventListener('pointermove', this.onPointerMoveFirst, true);
    container.addEventListener('wheel', this.onWheel, { capture: true, passive: false });

    this.resize();
  }

  setModel(model: Scene3DModel): void {
    this.assertLive();
    const first = this.model === null;
    // Build the new scene completely before dropping the old one, so a bad model leaves the old picture standing
    const group = new THREE.Group();
    const parts = new Map<string, PartRecord>();
    const pickables: THREE.Mesh[] = [];
    let signs: SignBoards | null = null;
    const { terrain, flat } = model.ground;
    /** The highest surface under a pipe: one its top (`reach` over its centreline) stands clear of. */
    const under = (reach: number) => (p: Vec3): number => {
      let z = model.ground.holes?.some(h => inPlan(h, p.x, p.y)) ? NO_FLOOR : terrain ? terrainHeight(terrain, p.x, p.y) : flat ? flat.z : NO_FLOOR;
      for (const f of model.ground.floors ?? []) if (f.z > z && f.z < p.z + reach && inPlan(f, p.x, p.y)) z = f.z;
      return z;
    };
    this.sunShade = { ...this.sunShade, rooms: roomsOf(model.parts) };
    this.pebbles.clear();   // their shade goes by the rooms
    this.freeRetired();   // (a model that was never drawn)
    this.retired.push(this.rubble.clear());
    if (model.parts.some(p => p.building && p.solid)) this.rubble.prepare();
    this.reach = Math.max(GROUND_MIN_REACH, GROUND_REACH_RADII * this.framingSphere(model).radius);
    // What stands in a pool shares its water's height and colour
    const pools = new Map(model.parts.flatMap((p): Array<[string, Immersion]> => {
      if (p.shape !== 'surface' || !p.levelRange) return [];
      const xs = p.outline.map(q => q.x), ys = p.outline.map(q => q.y);
      return [[p.id, immersion(new THREE.Vector4(Math.min(...xs), -Math.max(...ys), Math.max(...xs), -Math.min(...ys)), p.levelRange.bottom)]];
    }));
    try {
      for (const part of model.parts) {
        if (parts.has(part.id)) throw new Error(`View3D: duplicate part id "${part.id}"`);
        const rec = this.buildPart(part, under, terrain, pools);
        if (!rec) continue;
        parts.set(part.id, rec);
        for (const m of rec.meshes) { group.add(m); pickables.push(m); }
        for (const f of rec.cut?.faces ?? []) { group.add(f.mesh); pickables.push(f.mesh); }
        if (rec.level?.surfaces) group.add(rec.level.surfaces.liquid.mesh, rec.level.surfaces.froth.mesh);
      }
      unshadeContents(parts);
      this.buildGround(model.ground, model, group);
      signs = new SignBoards(model.signs ?? [], m => installSunShade(m, this.sunShade, 'plain'));
      for (const m of signs.meshes) { group.add(m); pickables.push(m); }
    } catch (e) {
      signs?.dispose();
      disposeObject(group);
      throw e;
    }

    this.clearHighlightLines();
    const old = this.modelGroup, oldSigns = this.signs;
    this.scene.remove(old);
    this.retired.push(() => { disposeObject(old); oldSigns?.dispose(); });
    this.signs = signs;
    this.gauges.clear();
    this.modelGroup = group;
    this.puddles.clear();   // (they went with the old group)
    this.parts = parts;
    this.pickables = pickables;
    this.widestRoom = 0;
    for (const { part, meshes } of parts.values()) {
      if (!part.building || part.solid) continue;
      const size = meshes[0].geometry.boundingBox!.getSize(new THREE.Vector3());
      this.widestRoom = Math.max(this.widestRoom, Math.hypot(size.x, size.z));
    }
    this.model = model;
    this.scene.add(group);
    this.cutDirty = true;

    this.fitLightsAndHaze();
    // Keep the selection where its parts still exist
    if (this.highlighted.size > 0) this.rebuildHighlightLines();
    this.applyColors();
    if (first) this.frameAll();
  }

  /**
   * Move what moves, once a frame: the specks of mixed fluids, and the rotors: `speeds` by component, fractions of rated
   * speed (one not listed is at rest); null while the plant's clock is
   * stopped, which stops them where they are. A change of speed is taken up
   * over a second or two, as a heavy rotor would.
   */
  animate(speeds: Map<string, number> | null): void {
    const now = performance.now();
    const passed = (now - this.lastSpin) / 1000, dt = Math.min(SPIN_STEP_MAX_S, passed);
    this.lastSpin = now;
    if (!speeds) return;
    this.waterClock.uWaterTime.value += passed;
    for (const s of this.streams.values()) s.move(passed);
    this.speckShared.uSpeckTime.value = (this.speckShared.uSpeckTime.value + passed) % SPECK_CYCLE_S;
    for (const rec of this.parts.values()) {
      const s = rec.part.spin;
      if (!s || !rec.part.componentId) continue;
      const was = rec.shownSpeed ?? 0;
      const speed = was + ((speeds.get(rec.part.componentId) ?? 0) - was) * (1 - Math.exp(-dt / SPIN_UP_S));
      rec.shownSpeed = speed;
      const mesh = rec.meshes[0];
      const point = toThree(s.point), axis = unitThree(s.axis, `rotor ${rec.part.id} axis`);
      mesh.quaternion.premultiply(new THREE.Quaternion().setFromAxisAngle(axis, dt * speed * SHOWN_TURNS_PER_S * 2 * Math.PI)).normalize();
      // The mesh is built in place: turn it about the shaft, not the origin
      mesh.position.copy(point).sub(point.clone().applyQuaternion(mesh.quaternion));
    }
  }

  /**
   * The water standing on the ground: the height of its surface by hollow
   * (terrain-3d.ts basinSurfaces). Declared water bodies are parts of the
   * model and are skipped here.
   */
  setPuddles(surfaces: Map<number, number>): void {
    const ground = this.model?.ground, land = ground?.drainage;
    if (!land) return;
    for (const [id, p] of this.puddles) if (!surfaces.has(id)) p.mesh.visible = false;
    for (const [id, z] of surfaces) {
      if (land.basins[id].water) continue;
      if (!Number.isFinite(z)) throw new Error(`View3D: water standing in hollow ${id} at height ${z}`);
      let p = this.puddles.get(id);
      if (!p) {
        const { geometry, lows } = puddleGeometry(land, id, this.reach);
        const look = MATERIAL_LOOKS.water;
        const mat = new THREE.MeshStandardMaterial({ color: look.color, roughness: look.roughness, metalness: look.metalness, transparent: true });
        // The ground is open over a sunken pool or a pit: no water lies across the opening
        if (ground.holes && ground.holes.length > 0) installHoleShader(mat, ground.holes);
        installPuddle(mat, this.waterClock);
        installSunShade(mat, this.sunShade, 'plain');
        const mesh = new THREE.Mesh(geometry, mat);
        mesh.receiveShadow = true;
        mesh.renderOrder = -1;   // as the sea is
        this.modelGroup.add(mesh);
        this.puddles.set(id, p = { mesh, lows });
      }
      let wet = 0;
      for (let hi = p.lows.length; wet < hi;) { const mid = (wet + hi) >> 1; if (p.lows[mid] < z) wet = mid + 1; else hi = mid; }
      p.mesh.position.y = z;
      p.mesh.geometry.setDrawRange(0, 3 * wet);
      p.mesh.visible = wet > 0;
    }
  }

  /** The cracks in the plant and what comes out of them (break-marks.ts), once a frame. */
  setBreaks(marks: BreakMark3D[]): void {
    for (const [id, b] of this.breaks) if (!marks.some(m => m.id === id)) { b.dispose(); this.breaks.delete(id); }
    for (const m of marks) {
      let b = this.breaks.get(m.id);
      if (!b) { this.breaks.set(m.id, b = new BreakSpray()); this.scene.add(b.group); }
      b.update(m, this.waterClock.uWaterTime.value);
    }
  }

  /** Cylinders that stand otherwise than the model has them, as they do now (pebble-levels.ts), once a frame. */
  setShapes(shapes: Map<string, CylinderShape>): void {
    let outlined = false;
    for (const [id, now] of shapes) {
      const rec = this.parts.get(id);
      if (rec?.part.shape !== 'cylinder' || rec.level || rec.cut) throw new Error(`View3D: part ${id} is no plain cylinder to reshape`);
      const was = rec.shape ?? rec.part;
      if (was.length === now.length && was.radius === now.radius && (was.radiusEnd ?? was.radius) === (now.radiusEnd ?? now.radius)
        && was.base.x === now.base.x && was.base.y === now.base.y && was.base.z === now.base.z) continue;
      rec.shape = now;
      const mesh = rec.meshes[0];
      mesh.geometry.dispose();
      // (nothing left of it: a shape with no faces, for the picker and the outline too)
      mesh.geometry = now.length > 0 ? cylinderGeometry({ ...rec.part, ...now }).geometry
        : new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute([], 3));
      outlined ||= this.highlighted.has(id);
    }
    if (outlined) this.rebuildHighlightLines();
  }

  /** Fuel pebbles falling out of the breaks and the heaps they lie in (pebble-marks.ts), once a frame. */
  setPebbleSpill(spill: PebbleSpill3D): void {
    this.pebbles.update(spill, this.waterClock.uWaterTime.value);
  }

  /** Salt and metal lying on floors (../spill-marks.ts), once a frame. */
  setSpills(marks: SpillMark[], breaks: BreakMark3D[]): void {
    this.pools.update(marks, breaks);
  }

  /** The pieces and dust of floor slabs that gave way (slab-break.ts), once a frame. */
  setSlabDebris(debris: PlacedSlab[]): void {
    if (this.rubble.update(debris, (c, p) => this.inWedge(new THREE.Vector2(c.x, -c.y), p.x, -p.y))) this.redrawShadows();
  }

  /** What is burning (fires.ts), once a frame. */
  setFires(fires: Fire3D[]): void {
    for (const [id, f] of this.fires) if (!fires.some(k => k.id === id)) { f.dispose(); this.fires.delete(id); }
    for (const k of fires) {
      let f = this.fires.get(k.id);
      if (!f) { this.fires.set(k.id, f = new Flames()); this.scene.add(f.group); }
      f.update(k, this.waterClock.uWaterTime.value);
    }
  }

  /** Melted fuel falling into its pool (melt.ts), once a frame. */
  setMelts(melts: Melt3D[]): void {
    for (const [id, m] of this.melts) if (!melts.some(k => k.id === id)) { m.dispose(); this.melts.delete(id); }
    for (const k of melts) {
      let m = this.melts.get(k.id);
      if (!m) { this.melts.set(k.id, m = new MeltFall()); this.scene.add(m.group); }
      m.update(k, this.waterClock.uWaterTime.value);
    }
  }

  /** The water running over the ground to where it stands (../runoff.ts), once a frame. */
  setRunoff(streams: Runoff[]): void {
    for (const [id, s] of this.streams) if (!streams.some(r => r.id === id)) { s.dispose(); this.streams.delete(id); }
    const spec = this.model?.ground.terrain;
    if (!spec) return;
    for (const r of streams) {
      let s = this.streams.get(r.id);
      if (!s) {
        this.streams.set(r.id, s = new GroundStream(mat => installSunShade(mat, this.sunShade, 'plain')));
        this.scene.add(s.mesh);
      }
      s.update(r, spec);
    }
  }

  /** What the controllers' screens say (null: dark); asked for as often as they are written, of those near enough to read. */
  setScreens(content: (controllerId: string) => ScreenContent[] | null): void {
    this.signs?.writeScreens(p => this.project(p)?.perMetre ?? null, content);
  }

  /** The gauges standing on the plant (none: put away). */
  setGauges(gauges: Gauge3D[]): void {
    this.gauges.set(gauges, p => this.project(p)?.perMetre ?? null, (p, id) => this.surfaceUnder(p, id));
  }

  /**
   * Where a point of the model is in the last picture drawn: px from the
   * view's top-left corner, and how many px a metre is there. Null when it
   * is not in front of the eye.
   */
  project(p: Vec3): { x: number; y: number; perMetre: number } | null {
    const w = this.container.clientWidth, h = this.container.clientHeight;
    const v = toThree(p).applyMatrix4(this.camera.matrixWorldInverse), away = -v.z;
    if (!(away > this.camera.near)) return null;
    v.applyMatrix4(this.camera.projectionMatrix);
    return { x: (v.x + 1) / 2 * w, y: (1 - v.y) / 2 * h, perMetre: this.camera.projectionMatrix.elements[5] * h / 2 / away };
  }

  setColors(colors: Map<string, PartColor>): void {
    this.lastColors = colors;
    this.applyColors();
  }

  setHighlight(target: { componentId?: string; connectionKey?: string } | null): void {
    this.highlighted.clear();
    if (target && (target.componentId !== undefined || target.connectionKey !== undefined)) {
      for (const [id, rec] of this.parts) {
        const p = rec.part;
        if ((target.componentId !== undefined && p.componentId === target.componentId)
          || (target.connectionKey !== undefined && p.connectionKey === target.connectionKey)) {
          this.highlighted.add(id);
        }
      }
    }
    this.rebuildHighlightLines();
    this.applyColors();
  }

  /**
   * Look at the whole model from the default direction, from just far
   * enough that every corner of its bounding box is inside the part of the
   * view the insets leave open.
   */
  frameAll(): void {
    if (!this.model) return;
    const { center, corners } = this.framingBox(this.model);
    const w = this.container.clientWidth, h = this.container.clientHeight;
    const ins = this.usableInsets(w, h);
    const tanHalf = Math.tan((this.camera.fov * Math.PI) / 360);
    const tanV = tanHalf * (h > 0 ? (h - ins.top - ins.bottom) / h : 1);
    const tanH = tanHalf * this.camera.aspect * (w > 0 ? (w - ins.left - ins.right) / w : 1);
    const dir = unitThree(VIEW_FROM_MODEL, 'view direction');
    const forward = dir.clone().negate();
    const right = new THREE.Vector3().crossVectors(forward, new THREE.Vector3(0, 1, 0)).normalize();
    const up = new THREE.Vector3().crossVectors(right, forward);
    let dist = MIN_ORBIT_DISTANCE * 4;
    for (const p of corners) {
      const q = p.clone().sub(center);
      const along = q.dot(dir);
      dist = Math.max(dist, along + Math.abs(q.dot(right)) / tanH, along + Math.abs(q.dot(up)) / tanV);
    }
    dist *= FRAME_MARGIN;
    this.controls.target.copy(center);
    this.camera.position.copy(center).addScaledVector(dir, dist);
    this.controls.maxDistance = Math.max(dist * 4, this.radius * 10);
    this.keepAboveGround();
    this.controls.update();
  }

  /**
   * Screen edges (px) covered by the page's own panels. The picture is
   * centred in what they leave open (a shifted projection, so orbiting and
   * picking stay consistent), and frameAll fits the plant into it.
   */
  setInsets(insets: { left?: number; top?: number; right?: number; bottom?: number }): void {
    this.insets = { left: insets.left ?? 0, top: insets.top ?? 0, right: insets.right ?? 0, bottom: insets.bottom ?? 0 };
    for (const v of Object.values(this.insets)) {
      if (!(v >= 0) || !Number.isFinite(v)) throw new Error(`View3D: bad inset ${JSON.stringify(insets)}`);
    }
    this.resize();
  }

  resize(): void {
    if (this.disposed) return;
    const w = this.container.clientWidth, h = this.container.clientHeight;
    this.renderer.setPixelRatio(window.devicePixelRatio || 1);
    if (w > 0 && h > 0) {
      this.renderer.setSize(w, h, false);
      this.speckShared.uPixel.value = 2 * Math.tan((this.camera.fov * Math.PI) / 360) / h;
      this.picture.resize();
      this.camera.aspect = w / h;
      this.offsetPicture(w, h);
      this.camera.updateProjectionMatrix();
    }
  }

  /** Shift the picture into what the panels leave open, and by the ground's jolt. */
  private offsetPicture(w: number, h: number): void {
    const ins = this.usableInsets(w, h);
    const x = (ins.right - ins.left) / 2 - this.jolt.x, y = (ins.bottom - ins.top) / 2 - this.jolt.y;
    if (x || y) this.camera.setViewOffset(w, h, x, y, w, h);
    else this.camera.clearViewOffset();
  }

  /**
   * Ground motion: the picture stands this far (px, right and down) from its
   * place until told otherwise. The projection moves, not the camera, so what
   * is written over the picture (project) and picking move with it, and the
   * orbit is where it was once it is over.
   */
  setJolt(x: number, y: number): void {
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error(`View3D: bad jolt ${x}, ${y}`);
    if (x === this.jolt.x && y === this.jolt.y) return;
    this.jolt = { x, y };
    const w = this.container.clientWidth, h = this.container.clientHeight;
    if (!(w > 0 && h > 0)) return;
    this.offsetPicture(w, h);
    this.camera.updateProjectionMatrix();
  }

  /** The insets, or none when they would leave no view at all (a tiny window). */
  private usableInsets(w: number, h: number): { left: number; top: number; right: number; bottom: number } {
    const i = this.insets;
    return i.left + i.right < w / 2 && i.top + i.bottom < h / 2 ? i : { left: 0, top: 0, right: 0, bottom: 0 };
  }

  render(): void {
    if (!this.visible || this.disposed) return;
    this.applyKeyPan();
    this.controls.update();
    this.keepAboveGround();
    // Near/far from how far the eye is from what it looks at; the log depth buffer keeps the range usable
    const dist = this.camera.position.distanceTo(this.controls.target);
    this.camera.near = dist * 1e-3;
    this.camera.far = this.reach * 1.5 + dist * 2;
    this.camera.updateProjectionMatrix();
    this.sky.position.copy(this.camera.position);
    this.sky.scale.setScalar(this.camera.far * 0.9);
    this.updateCutaway();
    this.gauges.face(this.camera);
    this.picture.render(this.scene, this.camera);
    this.freeRetired();
  }

  private freeRetired(): void {
    for (const free of this.retired) free();
    this.retired = [];
  }

  /** Darken corners and the places parts stand on or close to each other (costs graphics time). */
  setContactShading(on: boolean): void {
    this.picture.contactShading = on;
  }

  /** Width of the wedge cut out of every cutaway shell, degrees (0 = closed shells, 180 = the near half gone). */
  setCutawayAngle(degrees: number): void {
    if (!Number.isFinite(degrees) || degrees < 0 || degrees >= 360) {
      throw new Error(`View3D: cutaway angle ${degrees} (want 0 to under 360 degrees)`);
    }
    this.cutawayDeg = degrees;
    this.cutDirty = true;
  }

  getCutawayAngle(): number {
    return this.cutawayDeg;
  }

  /**
   * Point every wedge at the eye: the shared uniforms, each thick wall's
   * section faces, and the ring pieces hidden whole. Cheap (a few numbers per cut part), so done every frame.
   */
  private updateCutaway(): void {
    const half = (this.cutawayDeg / 2) * Math.PI / 180;
    const open = half > 0;
    // The eye the wedges face: behind the camera along its heading. The
    // heading is the plan part of forward + up, which is the way "into the
    // screen" along the ground at any tilt (looking straight down, forward
    // has no plan part and up has all of it)
    const fwd = this.camera.getWorldDirection(new THREE.Vector3());
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(this.camera.quaternion);
    const hx = fwd.x + up.x, hz = fwd.z + up.z;
    const hn = Math.hypot(hx, hz);
    const setback = CUT_EYE_SETBACK * this.camera.position.distanceTo(this.controls.target);
    const eye = this.cutShared.uCutEye.value;
    // From inside a building it stands right outside, behind: going up to a
    // wall to read what is on it must not turn the wedge onto that wall
    const back = Math.max(setback, this.widestRoom);
    const ex = this.camera.position.x - (hn > 0 ? (hx / hn) * back : 0);
    const ez = this.camera.position.z - (hn > 0 ? (hz / hn) * back : 0);
    const cosHalf = open ? Math.cos(half) : 2;   // over 1: nothing is ever in the wedge
    const eye3 = this.cutShared.uCutEye3.value;
    const e3 = this.camera.position.clone().addScaledVector(fwd, -setback);
    if (!this.cutDirty && eye.x === ex && eye.y === ez && eye3.equals(e3) && this.cutShared.uCutCos.value === cosHalf) return;
    this.cutDirty = false;
    eye.set(ex, ez);
    eye3.copy(e3);
    this.cutShared.uCutCos.value = cosHalf;
    const slot = this.cutawayDeg - PIPE_CUT_LESS_DEG;
    this.cutShared.uPathCos.value = slot > 0 ? Math.cos(slot / 2 * Math.PI / 180) : 2;
    this.signs?.hideCut((part, p) => {
      const cut = this.parts.get(part)?.cut;
      return !!cut && this.isCutAway(cut, p);
    });
    const c = Math.cos(half), s = Math.sin(half);
    for (const rec of this.parts.values()) {
      const cut = rec.cut;
      if (!cut) continue;
      if (cut.wholeAt) {
        const shown = !(open && this.inWedge(cut.axis, cut.wholeAt.x, cut.wholeAt.y));
        if (shown !== rec.meshes[0].visible) this.redrawShadows();
        rec.meshes[0].visible = shown;
        continue;
      }
      if (cut.shaft) {
        const { point, dir } = cut.shaft;
        const e = e3.clone().sub(point);
        e.addScaledVector(dir, -e.dot(dir));
        const facing = open && e.length() > 0;
        for (const f of cut.faces) {
          f.mesh.visible = facing;
          if (!facing) continue;
          // The section's own axes: x out from the shaft on this face of the wedge, y along it
          const out = e.clone().normalize().applyAxisAngle(dir, f.side * half);
          f.mesh.quaternion.setFromRotationMatrix(
            new THREE.Matrix4().makeBasis(out, dir, new THREE.Vector3().crossVectors(out, dir)));
        }
        continue;
      }
      let dx = ex - cut.axis.x, dz = ez - cut.axis.y;
      const n = Math.hypot(dx, dz);
      for (const f of cut.faces) f.mesh.visible = open && n > 0;
      if (!open || !(n > 0)) continue;
      dx /= n; dz /= n;
      for (const f of cut.faces) {
        // This face of the wedge: the bisector turned by +-half
        const fx = dx * c - f.side * dz * s, fz = f.side * dx * s + dz * c;
        f.mesh.rotation.y = Math.atan2(-fz, fx);
        f.reshape?.(fx, fz);
      }
    }
  }

  /** Is the plan point (three x, z) inside the wedge about `axis`? (The shader's test.) */
  private inWedge(axis: THREE.Vector2, x: number, z: number): boolean {
    const cosHalf = this.cutShared.uCutCos.value;
    if (cosHalf > 1) return false;
    const eye = this.cutShared.uCutEye.value;
    const dx = x - axis.x, dz = z - axis.y, ex = eye.x - axis.x, ez = eye.y - axis.y;
    return dx * ex + dz * ez > cosHalf * Math.hypot(dx, dz) * Math.hypot(ex, ez);
  }

  /** Is a point (three axes) in the wedge that opens this part? */
  private isCutAway(cut: CutRecord, p: THREE.Vector3): boolean {
    if (cut.above !== undefined && !(p.y > cut.above)) return false;
    if (!cut.shaft) return this.inWedge(cut.axis, p.x, p.z);
    const cosHalf = this.cutShared.uCutCos.value;
    if (cosHalf > 1) return false;
    const { point, dir } = cut.shaft;
    const d = p.clone().sub(point), e = this.cutShared.uCutEye3.value.clone().sub(point);
    d.addScaledVector(dir, -d.dot(dir));
    e.addScaledVector(dir, -e.dot(dir));
    return d.dot(e) > cosHalf * d.length() * e.length();
  }

  pick(point: { x: number; y: number }): Pick3D | null {
    const w = this.container.clientWidth, h = this.container.clientHeight;
    if (!(w > 0 && h > 0) || this.pickables.length === 0) return null;
    this.camera.updateMatrixWorld();
    this.updateCutaway();   // the wedges as they face this camera
    this.raycaster.setFromCamera(new THREE.Vector2((point.x / w) * 2 - 1, -(point.y / h) * 2 + 1), this.camera);
    const hits = this.raycaster.intersectObjects(this.pickables, false);
    if (hits.length === 0) return null;
    const rec = this.chooseHit(hits);
    if (!rec) return null;
    const out: Pick3D = { partId: rec.part.id };
    if (rec.part.componentId !== undefined) out.componentId = rec.part.componentId;
    if (rec.part.connectionKey !== undefined) out.connectionKey = rec.part.connectionKey;
    return out;
  }

  /** Plan position (model x, y) of the drawn surface or ground under a point (px from the view's top-left corner); null over the sky. */
  planPointAt(point: { x: number; y: number }): { x: number; y: number } | null {
    const p = this.pointUnder(point.x, point.y, Infinity);
    return p && { x: p.x, y: -p.z };
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    this.canvas.style.display = visible ? 'block' : 'none';
    this.controls.enabled = visible;
    // Hidden mid-drag, the controls may never see the release
    this.resetControls();
    this.dropKeys();
  }

  /** Move the eye toward (factor > 1) or away from (factor < 1) what the middle of the view looks at. */
  zoomBy(factor: number): void {
    if (!(factor > 0) || !Number.isFinite(factor)) throw new Error(`View3D: zoom factor ${factor}`);
    this.zoomAbout(this.pointAhead(), 1 / factor);
  }

  /** Scale the eye's distance from the point P by s, within the distance limits and over the ground (zoomStep). */
  private zoomAbout(P: THREE.Vector3, s: number): void {
    if (!this.model) return;
    const eye = this.camera.position, target = this.controls.target;
    const { eye: e, target: t } = zoomStep(eye, target, P, s, {
      nearest: ZOOM_NEAREST,
      minDistance: this.controls.minDistance,
      maxDistance: this.controls.maxDistance,
      center: this.framingSphere(this.model).center,
      clearance: EYE_CLEARANCE,
      ground: (x, z) => this.groundAt(x, -z),
    });
    eye.set(e.x, e.y, e.z);
    target.set(t.x, t.y, t.z);
    this.controls.update();
  }

  /**
   * What to zoom about when the cursor is on nothing: what the middle of the
   * view looks at, or with nothing there either, a point ahead. Never just
   * the orbit target, which may be a hand's breadth from the eye: steps
   * toward it would shrink to nothing.
   */
  private pointAhead(): THREE.Vector3 {
    const eye = this.camera.position, target = this.controls.target;
    const dir = target.clone().sub(eye).normalize();
    this.raycaster.set(eye, dir);
    return this.pointAlongRay()
      ?? eye.clone().addScaledVector(dir, Math.max(eye.distanceTo(target), ZOOM_REACH_IN_SKY * this.radius));
  }

  /**
   * Wheel: a mouse wheel, a touchpad's two-finger scroll, or its pinch
   * (ctrl+wheel). Zooms about the point under the cursor; with nothing
   * there (sky) or only the far ground, about what is ahead. Taken from
   * the controls, so it acts whatever they think a pointer is doing, and
   * never left to the browser (a pinch would zoom the page).
   */
  private wheelZoom(e: WheelEvent): void {
    e.preventDefault();
    e.stopPropagation();
    if (!this.visible || this.disposed) return;
    if (e.buttons === 0 && !this.controlsIdle()) this.resetControls();
    let dy = e.deltaY;
    if (e.deltaMode === 1) dy *= WHEEL_LINE_PX;
    else if (e.deltaMode === 2) dy *= this.container.clientHeight || 800;
    if (e.ctrlKey) dy *= PINCH_GAIN;
    if (!Number.isFinite(dy) || dy === 0) return;
    const s = Math.pow(WHEEL_ZOOM_PER_100PX, -dy / 100);
    const r = this.container.getBoundingClientRect();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    // The point found for this gesture stays its centre while the cursor
    // stays put and nothing but this zoom has moved the camera: a point
    // zoomed about stays under the cursor, so looking again would find the
    // same point - unless the turning cutaway uncovers something else
    let a = this.wheelAnchor;
    const eye = this.camera.position, target = this.controls.target;
    // (A point ahead is not under the cursor, so something may come under it.)
    // (moved: by more than rounding - each frame's controls update recomputes the eye)
    const still = (p: THREE.Vector3, q: THREE.Vector3) => p.distanceTo(q) <= 1e-9 * (1 + eye.distanceTo(target));
    if (!a || Math.hypot(x - a.x, y - a.y) > WHEEL_ANCHOR_SLOP_PX || !still(a.eye, eye) || !still(a.target, target)
      || a.ahead) {
      const under = this.pointUnder(x, y);
      a = { x, y, point: under ?? this.pointAhead(), eye: new THREE.Vector3(), target: new THREE.Vector3(), ahead: under === null };
      this.wheelAnchor = a;
    }
    this.zoomAbout(a.point, s);
    a.eye.copy(eye);
    a.target.copy(target);
  }

  /** The drawn surface (or ground) under a view point, px; null for sky or anything beyond `reach` (see pointAlongRay). */
  private pointUnder(x: number, y: number, reach?: number): THREE.Vector3 | null {
    const w = this.container.clientWidth, h = this.container.clientHeight;
    if (!(w > 0 && h > 0)) return null;
    this.camera.updateMatrixWorld();
    this.updateCutaway();
    this.raycaster.setFromCamera(new THREE.Vector2((x / w) * 2 - 1, -(y / h) * 2 + 1), this.camera);
    return this.pointAlongRay(reach);
  }

  /** The height at which a line straight down from a point meets a component; null if it misses it. */
  private surfaceUnder(p: Vec3, componentId: string): number | null {
    const own = this.pickables.filter(o => this.parts.get(o.userData.partId as string)?.part.componentId === componentId && !o.userData.cutFace);
    this.raycaster.set(new THREE.Vector3(p.x, p.z + 0.05, -p.y), new THREE.Vector3(0, -1, 0));
    return this.raycaster.intersectObjects(own, false)[0]?.point.y ?? null;
  }

  /** The nearest drawn surface (or ground) along the raycaster's ray; null for nothing, or only what lies beyond `reach` (m; by default, beyond the whole plant). */
  private pointAlongRay(reach?: number): THREE.Vector3 | null {
    if (!this.model) return null;
    let best: number = Infinity;
    const hits = this.raycaster.intersectObjects(this.pickables, false);
    const hit = this.chooseHitIntersection(hits);
    if (hit) best = hit.distance;
    if (this.groundMesh) {
      // (the ground is not drawn over a pit: look on through it)
      const g = this.raycaster.intersectObject(this.groundMesh, false).find(q => !this.overHole(q.point.x, -q.point.z));
      if (g && g.distance < best) best = g.distance;
    }
    const { center, radius } = this.framingSphere(this.model);
    if (!(best < (reach ?? this.raycaster.ray.origin.distanceTo(center) + radius))) return null;
    return this.raycaster.ray.at(best, new THREE.Vector3());
  }

  /** Are the controls between drags (not rotating, panning or dollying)? */
  private controlsIdle(): boolean {
    return (this.controls as unknown as { state: number }).state === this.controlsIdleState;
  }

  /**
   * Forget any pointer the controls are tracking (a release they missed):
   * disconnect and reconnect them, which is three.js's own reset of their
   * pointer list, drag state and listeners.
   */
  private resetControls(): void {
    if (this.disposed) return;
    this.controls.disconnect();
    this.controls.connect(this.canvas);
  }

  /** Eye and orbit target, model axes (x east, y north, z up). */
  getCamera(): { eye: Vec3; target: Vec3 } {
    const fromThree = (v: THREE.Vector3): Vec3 => ({ x: v.x, y: -v.z, z: v.y });
    return { eye: fromThree(this.camera.position), target: fromThree(this.controls.target) };
  }

  /** Put the eye at `eye` looking at `target`, model axes. */
  setCamera(eye: Vec3, target: Vec3): void {
    checkFinite(eye, 'camera eye');
    checkFinite(target, 'camera target');
    this.camera.position.copy(toThree(eye));
    this.controls.target.copy(toThree(target));
    this.keepAboveGround();
    this.controls.update();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('blur', this.onBlur);
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.container.removeEventListener('pointerdown', this.onPointerDownFirst, true);
    this.container.removeEventListener('pointermove', this.onPointerMoveFirst, true);
    this.container.removeEventListener('wheel', this.onWheel, true);
    this.dropKeys();
    this.controls.dispose();
    this.setBreaks([]);
    this.pools.clear();
    this.pebbles.clear();
    this.freeRetired();
    this.rubble.clear()();
    this.setFires([]);
    this.setMelts([]);
    this.setRunoff([]);
    this.gauges.dispose();
    this.signs?.dispose();
    this.clearHighlightLines();
    this.highlightLineMaterial.dispose();
    disposeObject(this.scene);
    this.skyLight.dispose();
    this.picture.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    this.canvas.remove();
    this.parts.clear();
    this.pickables = [];
    this.model = null;
  }

  // -------------------------------------------------------------------------

  private assertLive(): void {
    if (this.disposed) throw new Error('View3D: used after dispose()');
  }

  private buildPart(part: Part3D, under: (reach: number) => (p: Vec3) => number, terrain: TerrainSpec | undefined, pools: Map<string, Immersion>): PartRecord | null {
    let geometry: THREE.BufferGeometry | null;
    let open = false;
    let cylBuild: CylinderBuild | null = null;
    switch (part.shape) {
      case 'cylinder': {
        cylBuild = cylinderGeometry(part);
        geometry = cylBuild.geometry;
        open = cylBuild.open;
        break;
      }
      case 'box': geometry = boxGeometry(part); break;
      case 'tube': geometry = tubeGeometry(part, under(part.radius)); break;
      case 'duct': geometry = ductGeometry(part, under(0)); break;
      case 'solids': geometry = solidsGeometry(part); break;
      case 'surface':
        if (part.waterBody && !terrain) throw new Error(`View3D: water ${part.id} is part of a terrain the model has none of`);
        geometry = part.waterBody ? seaGeometry(part, terrain!, this.reach) : surfaceGeometry(part);
        open = !part.waterBody;
        break;
      default:
        throw new Error(`View3D: unknown part shape "${(part as { shape: unknown }).shape}" (part ${(part as { id: unknown }).id})`);
    }
    if (!geometry) return null; // a tube with no length: nothing to draw
    const look = MATERIAL_LOOKS[part.material];
    if (!look) throw new Error(`View3D: unknown material "${part.material}" (part ${part.id})`);
    const rest = new THREE.Color(look.color);
    const opacity = part.opacity ?? 1;
    if (!(opacity > 0 && opacity <= 1)) throw new Error(`View3D: part ${part.id} has opacity ${opacity}`);
    const translucent = opacity < 1;
    if (translucent && part.cutaway) throw new Error(`View3D: part ${part.id} is both see-through and cut away`);
    let level: PartRecord['level'];
    if (part.showsLevel) {
      geometry.computeBoundingBox();
      const bb = geometry.boundingBox!;
      level = {
        uniforms: levelUniforms(),
        minY: bb.min.y, maxY: bb.max.y,
      };
    }
    const cut = part.cutaway ? this.cutRecord(part, cylBuild) : undefined;
    const perFragmentCut = cut && !cut.wholeAt ? { shared: this.cutShared, axis: { value: cut.axis }, shaft: cut.shaft, closed: cut.faces.length > 0, above: cut.above } : undefined;
    // The shell itself is drawn in its own material outside, its contents' colours inside
    const bare = look.bare ?? look;
    const shellCut = perFragmentCut && {
      ...perFragmentCut, shell: { value: rest }, shellFinish: { value: new THREE.Vector2(bare.roughness, bare.metalness) },
    };
    if (shellCut && !geometry.getAttribute(INSIDE_ATTR)) {
      // A thin shell: no inner skin of its own, its inside is its back
      geometry.setAttribute(INSIDE_ATTR, new THREE.Float32BufferAttribute(new Float32Array(geometry.getAttribute('position').count), 1));
    }
    const finish = part.color ? look : bare;
    const skin = part.shape === 'box' && !!part.skin;
    const mat = new THREE.MeshStandardMaterial({
      color: rest, roughness: finish.roughness, metalness: finish.metalness,
      // A thin cut shell is seen from inside through its wedge. A thick wall
      // or a slab is not - its section faces close the cut - and drawing its
      // backs would let them show as dashes along the seams between a
      // building's walls and slabs
      side: open || translucent || (perFragmentCut && !cut!.faces.length && !skin) ? THREE.DoubleSide : THREE.FrontSide,
      transparent: translucent, opacity, depthWrite: !translucent,
    });
    geometry.computeBoundingBox();
    const extent = geometry.boundingBox!.getSize(new THREE.Vector3());
    // A part's blocks are at most a fifth of its narrowest way across
    const narrow = part.shape === 'tube' ? 2 * part.radius : Math.min(extent.x, extent.y, extent.z);
    const specks = part.color && part.color.kind !== 'fuel' && part.shape !== 'surface' ? speckUniforms(Math.max(narrow, 1e-3) / 5, this.speckShared) : undefined;
    const bundle = part.gapsShow ? bundleUniforms() : undefined;
    if (part.slice && !(part.shape === 'cylinder' && part.fill)) throw new Error(`View3D: part ${part.id} is sliced but is no cylinder with a fill`);
    const fill = part.shape === 'cylinder' && part.fill ? { spec: part.fill, uniforms: fillUniforms(part, part.fill), slice: sliceUniforms(part) }
      : part.shape === 'solids' && part.fill ? { spec: part.fill.fill,
        uniforms: fillUniforms({ id: part.id, base: part.fill.base, axis: { x: 0, y: 0, z: 1 } }, part.fill.fill) } : undefined;
    if (part.shape === 'tube' || part.shape === 'duct') {
      if (part.cutaway || part.showsLevel || translucent) throw new Error(`View3D: part ${part.id} is a pipe: opened by its own slot, with no cutaway, level or see-through of its own`);
      installPathShader(mat, { uCutEye3: this.cutShared.uCutEye3, uCutCos: this.cutShared.uPathCos,
        uPathRadius: { value: part.shape === 'tube' ? part.radius : Math.max(...part.sections.map(q => Math.max(q.halfWidth, q.halfHeight))) }, ...specks!,
        uShell: { value: new THREE.Color(PIPE_COLOR) }, uShellFinish: { value: new THREE.Vector2(bare.roughness, bare.metalness) } }, CUT_FACE_SHADE);
    } else {
      installPartShader(mat, level?.uniforms, shellCut, fill, specks, bundle);
    }
    const mesh = new THREE.Mesh(geometry, mat);
    if (part.material === 'concrete') installConcrete(mat, part, geometry.boundingBox!, !!shellCut && !part.solid);
    if (part.material === 'sheeting') installSheeting(mat);
    if (part.under) {
      const wet = pools.get(part.under);
      if (!wet) throw new Error(`View3D: part ${part.id} stands in ${part.under}, which is no pool's water`);
      installImmersion(mat, wet, this.waterClock);
    }
    if (part.shape === 'surface' && part.waterBody) {
      installSea(mat, this.waterClock);
      mat.transparent = true;
      // Before the other see-through things: it writes depth, so it does not paint over one in front of it
      mesh.renderOrder = -1;
    } else if (part.shape === 'surface' && part.levelRange) installPool(mat, this.waterClock, pools.get(part.id)!);
    installSunShade(mat, this.sunShade, !shellCut || (part.shape === 'box' && part.basin) ? 'plain' : !part.building ? 'vessel' : part.solid ? 'plain' : 'wall');
    mesh.castShadow = part.material !== 'water' && !translucent && !skin;   // what it coats casts the shadow
    mesh.receiveShadow = true;
    if (part.building) castOutdoorsOnly(mesh, this.indoorSun.shadow.camera);
    mesh.userData.partId = part.id;
    const rec: PartRecord = { part, meshes: [mesh], materials: [mat], rest, translucent, level, cut, specks, bundle, wet: pools.get(part.id), gone: part.shape === 'solids' ? fill?.uniforms.uFillGone : undefined };
    if (level) {
      const sec = liquidSection(part, cylBuild);
      const around = part.levelAround;
      const holes: SurfaceHoles | undefined = around && {
        uHole: { value: around.map(h => new THREE.Vector3(h.x, -h.y, h.radius)) }, uHoleSpan: { value: around.map(h => new THREE.Vector2(h.bottom, h.top)) } };
      const surface = (sec: { n: number; at: SectionAt }): LiquidSurface => {
        const surfMat = new THREE.MeshStandardMaterial({
          roughness: 0.2, metalness: 0, side: THREE.DoubleSide,
          transparent: true, opacity: LIQUID_SURFACE_OPACITY, depthWrite: false,
        });
        // Cut with its shell: water left standing across the wedge would hang in the air where the wall was
        installPartShader(surfMat, undefined, perFragmentCut, undefined, undefined, undefined, holes);
        const surf = new THREE.Mesh(fanGeometry(sec.n), surfMat);
        surf.visible = false;
        surf.frustumCulled = false;   // its geometry moves with the level
        surf.castShadow = false;
        surf.receiveShadow = false;
        surf.userData.liquidSurface = true;   // not picked: a click goes through to what it covers
        return { mesh: surf, material: surfMat, n: sec.n, at: sec.at };
      };
      if (sec) level.surfaces = { liquid: surface(sec), froth: surface(sec) };
    }
    return rec;
  }

  /** How a cut part is cut: the wedge's axis and, for a thick upright wall or a slab, its section faces. */
  private cutRecord(part: Part3D, cyl: CylinderBuild | null): CutRecord {
    if (part.cutawayShaft) return this.shaftCutRecord(part, cyl);
    let centre: Vec3;
    if (part.shape === 'cylinder') {
      centre = isUp(part.axis) ? part.base
        : { x: part.base.x + part.axis.x * part.length / 2, y: part.base.y + part.axis.y * part.length / 2, z: 0 };
    } else if (part.shape === 'box') {
      centre = part.center;
    } else if (part.shape === 'solids' && part.cutawayWhole) {
      centre = solidsMiddle(part);
    } else {
      throw new Error(`View3D: part ${part.id} is a ${part.shape} - only cylinders and boxes can be cut away`);
    }
    const own = new THREE.Vector2(centre.x, -centre.y);
    if (part.cutawayWhole) {
      const c = part.cutawayCentre;
      if (!c || !Number.isFinite(c.x) || !Number.isFinite(c.y)) {
        throw new Error(`View3D: part ${part.id} is hidden whole by the cutaway but has no finite cutawayCentre`);
      }
      return { axis: new THREE.Vector2(c.x, -c.y), wholeAt: own, faces: [] };
    }
    const axis = part.cutawayCentre ? new THREE.Vector2(part.cutawayCentre.x, -part.cutawayCentre.y) : own;
    const rec: CutRecord = { axis, faces: [] };
    const basin = part.shape === 'box' && !!part.basin;
    if (basin) {
      if (part.shape !== 'box' || part.wall === undefined || part.openBase) throw new Error(`View3D: part ${part.id} is a basin without walls and a floor`);
      // (A millimetre over the floor's top, which is its own)
      rec.above = part.center.z - part.size.z / 2 + part.wall + 1e-3;
    }
    const look = MATERIAL_LOOKS[part.material];
    const faceMat = () => {
      rec.faceMaterial ??= new THREE.MeshStandardMaterial({
        color: new THREE.Color(look.color).multiplyScalar(CUT_FACE_SHADE),
        roughness: look.roughness, metalness: look.metalness, side: THREE.DoubleSide,
      });
      return rec.faceMaterial;
    };
    if (part.solid && (part.cutawayCentre || (part.shape === 'cylinder' ? !isUp(part.axis) || cyl?.hollow || cyl?.open : part.shape !== 'box' || part.wall !== undefined))) {
      throw new Error(`View3D: part ${part.id} is a cut solid, but not a closed upright cylinder or a plain box cut about its own centre`);
    }
    if (part.shape === 'cylinder' && (cyl?.hollow || part.solid) && cyl && isUp(part.axis) && !part.cutawayCentre) {
      // Upright thick wall or slab: its section, turned onto each face of the wedge
      const g = wallSectionGeometry(cyl.strips, `cylinder ${part.id}`);
      for (const side of [1, -1] as const) {
        const m = new THREE.Mesh(side === 1 ? g : g.clone(), faceMat());
        m.position.copy(toThree(part.base));
        rec.faces.push({ mesh: m, side });
      }
    } else if (part.shape === 'box' && !part.skin && (part.wall !== undefined || part.solid) && !part.cutawayCentre) {
      // Walled box or slab: where each face of the wedge leaves the inner and outer
      // walls depends on its direction, so the section is redrawn as it turns
      const w = part.wall, hz = part.size.z / 2;
      const floor = w === undefined || part.openBase ? 0 : w;
      const hx = part.size.x / 2, hy = part.size.y / 2;
      const yaw = part.yaw ?? 0;
      const quads = floor > 0 && !basin ? 2 : 1;
      for (const side of [1, -1] as const) {
        const g = new THREE.BufferGeometry();
        const pos = new THREE.Float32BufferAttribute(new Float32Array(quads * 4 * 3), 3);
        pos.setUsage(THREE.DynamicDrawUsage);
        g.setAttribute('position', pos);
        const nrm: number[] = [];
        for (let k = 0; k < quads * 4; k++) nrm.push(0, 0, 1);
        g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
        const idx: number[] = [];
        for (let q = 0; q < quads; q++) idx.push(4 * q, 4 * q + 1, 4 * q + 2, 4 * q, 4 * q + 2, 4 * q + 3);
        g.setIndex(idx);
        const m = new THREE.Mesh(g, faceMat());
        m.position.copy(toThree(part.center));
        m.frustumCulled = false;
        const reshape = (dx: number, dz: number) => {
          // The face's direction in the box's own plan axes (model: x east, y north = -three z)
          const mx = dx, my = -dz;
          const lx = Math.cos(yaw) * mx + Math.sin(yaw) * my;
          const ly = -Math.sin(yaw) * mx + Math.cos(yaw) * my;
          const reach = (ax: number, ay: number) => Math.min(
            Math.abs(lx) > 1e-12 ? ax / Math.abs(lx) : Infinity, Math.abs(ly) > 1e-12 ? ay / Math.abs(ly) : Infinity);
          const tOut = reach(hx, hy), tIn = w === undefined ? 0 : reach(hx - w, hy - w);
          const rects: Array<[number, number, number, number]> = [
            [tIn, tOut, -hz + floor, hz],                  // wall, or the slab right through
          ];
          if (quads > 1) rects.push([0, tOut, -hz, -hz + floor]);
          let k = 0;
          for (const [t0, t1, z0, z1] of rects) {
            for (const [t, z] of [[t0, z0], [t1, z0], [t1, z1], [t0, z1]]) pos.setXYZ(k++, t, z, 0);
          }
          pos.needsUpdate = true;
        };
        rec.faces.push({ mesh: m, side, reshape });
      }
    }
    for (const f of rec.faces) {
      f.mesh.userData.partId = part.id;
      f.mesh.userData.cutFace = true;
      f.mesh.castShadow = false;
      f.mesh.receiveShadow = false;   // inside the closed shell the sun sees
    }
    return rec;
  }

  /** A part opened along a shaft: the wedge's line and, for a hollow cylinder on it, its wall's section on each face. */
  private shaftCutRecord(part: Part3D, cyl: CylinderBuild | null): CutRecord {
    const s = part.cutawayShaft!;
    checkFinite(s.point, `part ${part.id} cutaway shaft`);
    const point = toThree(s.point), dir = unitThree(s.axis, `part ${part.id} cutaway shaft`);
    if (part.cutawayWhole || part.cutawayCentre || part.solid || part.showsLevel) {
      throw new Error(`View3D: part ${part.id} is opened along a shaft, which does not go with cutawayWhole, cutawayCentre, solid or showsLevel`);
    }
    const rec: CutRecord = { axis: new THREE.Vector2(point.x, point.z), shaft: { point, dir }, faces: [] };
    if (part.shape !== 'cylinder' || !cyl?.hollow) return rec;
    const base = toThree(part.base);
    const off = base.clone().sub(point);
    off.addScaledVector(dir, -off.dot(dir));
    if (off.length() > 1e-6 * (1 + base.length()) || unitThree(part.axis, `cylinder ${part.id} axis`).distanceTo(dir) > 1e-6) {
      throw new Error(`View3D: hollow part ${part.id} does not lie along the shaft it is opened about`);
    }
    const look = MATERIAL_LOOKS[part.material];
    rec.faceMaterial = new THREE.MeshStandardMaterial({
      color: new THREE.Color(look.color).multiplyScalar(CUT_FACE_SHADE),
      roughness: look.roughness, metalness: look.metalness, side: THREE.DoubleSide,
    });
    const g = wallSectionGeometry(cyl.strips, `cylinder ${part.id}`);
    for (const side of [1, -1] as const) {
      const mesh = new THREE.Mesh(side === 1 ? g : g.clone(), rec.faceMaterial);
      mesh.position.copy(base);
      mesh.userData.partId = part.id;
      mesh.userData.cutFace = true;
      rec.faces.push({ mesh, side });
    }
    return rec;
  }

  private buildGround(ground: Ground3D, model: Scene3DModel, group: THREE.Group): void {
    const sphere = this.framingSphere(model);
    this.radius = sphere.radius;
    let mesh: THREE.Mesh;
    if (ground.terrain) {
      const spec = ground.terrain;
      mesh = terrainMesh(spec, this.reach, model.parts.flatMap(p => p.shape === 'surface' && p.openSides ? [p.outline[0].z] : []));
      group.add(mesh);
      this.groundAt = (x, y) => terrainHeight(spec, x, y);
    } else if (ground.flat) {
      const f = ground.flat;
      const cx = (f.x0 + f.x1) / 2, cy = (f.y0 + f.y1) / 2;
      const span = Math.max(Math.abs(f.x1 - f.x0), Math.abs(f.y1 - f.y0)) + 2 * this.reach;
      // Finely divided round the plant and coarsely far out. As one quad
      // kilometres wide, depth interpolated across it is rough by millimetres
      // close up, which the contact shading would draw as stripes
      const g = new THREE.PlaneGeometry(2, 2, GROUND_CELLS, GROUND_CELLS);
      const at = g.getAttribute('position');
      const spread = (t: number) => Math.sign(t) * Math.abs(t) ** GROUND_SPREAD * span / 2;
      for (let i = 0; i < at.count; i++) at.setXY(i, spread(at.getX(i)), spread(at.getY(i)));
      g.computeBoundingSphere();
      g.rotateX(-Math.PI / 2);
      g.translate(cx, f.z, -cy);
      mesh = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color: SAND, roughness: 1, metalness: 0 }));
      mesh.receiveShadow = true;
      group.add(mesh);
      const z = f.z;
      this.groundAt = () => z;
    } else {
      throw new Error('View3D: model.ground has neither terrain nor flat');
    }
    const holes = ground.holes ?? [], floors = ground.floors ?? [];
    this.overHole = (x, y) => holes.some(h => inPlan(h, x, y));
    // In a pit, what the camera stays above is the pit's lowest floor
    const grade = this.groundAt;
    this.groundAt = (x, y) => {
      const z = grade(x, y);
      if (!this.overHole(x, y)) return z;
      const below = floors.filter(f => f.z < z && inPlan(f, x, y)).map(f => f.z);
      return below.length > 0 ? Math.min(...below) : z;
    };
    if (ground.holes && ground.holes.length > 0) installHoleShader(mesh.material as THREE.Material, ground.holes);
    installSand(mesh.material as THREE.Material);
    installSunShade(mesh.material as THREE.Material, this.sunShade, 'plain');
    this.groundMesh = mesh;
    for (const h of holes) {
      if (h.earthTo === undefined) continue;
      const g = earthSides(h, h.earthTo, grade);
      if (!g) continue;
      const sides = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color: EARTH, roughness: 1, metalness: 0 }));
      installSand(sides.material);
      group.add(sides);
    }
  }

  /** The box the camera frames (three axes): its centre and eight corners. */
  private framingBox(model: Scene3DModel): { center: THREE.Vector3; corners: THREE.Vector3[] } {
    const { min, max } = this.framingBounds(model);
    const corners: THREE.Vector3[] = [];
    for (const x of [min.x, max.x]) for (const y of [min.y, max.y]) for (const z of [min.z, max.z]) corners.push(toThree({ x, y, z }));
    return { center: toThree(min).add(toThree(max)).multiplyScalar(0.5), corners };
  }

  /** The sphere round the framed box (lights, haze, far plane). */
  private framingSphere(model: Scene3DModel): { center: THREE.Vector3; radius: number } {
    const { min, max } = this.framingBounds(model);
    const a = toThree(min), b = toThree(max);
    const center = a.clone().add(b).multiplyScalar(0.5);
    // A model of one point still needs a size to frame
    const radius = Math.max(a.distanceTo(b) / 2, MIN_ORBIT_DISTANCE * 4);
    return { center, radius };
  }

  /** What the camera frames: the model's bounds, or with no parts, the ground's extent (model axes). */
  private framingBounds(model: Scene3DModel): { min: Vec3; max: Vec3 } {
    let min = model.bounds.min, max = model.bounds.max;
    const finite = [min.x, min.y, min.z, max.x, max.y, max.z].every(Number.isFinite) && model.parts.length > 0;
    if (!finite) {
      const g = model.ground;
      if (g.flat) {
        min = { x: g.flat.x0, y: g.flat.y0, z: g.flat.z };
        max = { x: g.flat.x1, y: g.flat.y1, z: g.flat.z };
      } else if (g.terrain) {
        const t = g.terrain;
        const hs = t.heights;
        let lo = Infinity, hi = -Infinity;
        for (const h of hs) { if (h < lo) lo = h; if (h > hi) hi = h; }
        min = { x: t.origin.x, y: t.origin.y, z: lo };
        max = { x: t.origin.x + (t.cols - 1) * t.cellSize, y: t.origin.y + (t.rows - 1) * t.cellSize, z: hi };
      } else {
        throw new Error('View3D: model has no finite bounds and no ground to frame');
      }
    }
    return { min, max };
  }

  private redrawShadows(): void {
    this.sun.shadow.needsUpdate = true;
    this.indoorSun.shadow.needsUpdate = true;
  }

  private fitLightsAndHaze(): void {
    if (!this.model) return;
    const { center, radius } = this.framingSphere(this.model);
    const toSun = unitThree(TO_SUN_MODEL, 'sun direction');
    const texel = (2 * radius) / SHADOW_MAP_SIZE;
    for (const sun of [this.sun, this.indoorSun]) {
      sun.target.position.copy(center);
      sun.position.copy(center).addScaledVector(toSun, radius * 2);
      const cam = sun.shadow.camera;
      cam.left = -radius; cam.right = radius; cam.top = radius; cam.bottom = -radius;
      cam.near = radius * 0.5;
      cam.far = radius * 3.5;
      cam.updateProjectionMatrix();
      sun.shadow.bias = -0.0002;
      sun.shadow.normalBias = texel * 1.5;
      sun.shadow.radius = 3;
    }
    this.sunShade.uToSun.value.copy(toSun);
    this.sunShade.uSunDepthPerM.value = 1 / (radius * 3.5 - radius * 0.5);
    this.redrawShadows();
    const hazeR = Math.max(radius, HAZE_MIN_RADIUS);
    const fog = this.scene.fog as THREE.Fog;
    fog.near = hazeR * HAZE_NEAR_RADII;
    fog.far = hazeR * HAZE_FAR_RADII;
  }

  private applyColors(): void {
    const colors = this.lastColors;
    for (const [id, rec] of this.parts) {
      const c = colors?.get(id);
      const col = this.scratch, em = this.scratchEmissive;
      if (c) {
        col.setRGB(c.r, c.g, c.b, THREE.SRGBColorSpace);
        em.copy(col).multiplyScalar(c.glow);
      } else {
        col.copy(rec.rest);
        em.setRGB(0, 0, 0);
      }
      if (this.highlighted.has(id)) em.add(HIGHLIGHT_TINT);
      if (rec.specks) setSpecks(rec.specks, c?.mix);
      if (rec.gone) rec.gone.value = 1 - (c?.left ?? 1);
      for (const m of rec.materials) {
        m.color.copy(col);
        m.emissive.copy(em);
      }
      if (rec.cut?.faceMaterial) {
        // The wall's section keeps the wall's own colour; it only takes the highlight
        if (this.highlighted.has(id)) rec.cut.faceMaterial.emissive.copy(HIGHLIGHT_TINT);
        else rec.cut.faceMaterial.emissive.setRGB(0, 0, 0);
      }
      if (rec.part.shape === 'surface') {
        // A pool's or a sea's water standing at its live height
        const z = c?.surfaceZ;
        if (z !== undefined && !Number.isFinite(z)) throw new Error(`View3D: part ${id} surface height ${z}`);
        const lift = z === undefined ? 0 : z - rec.part.outline[0].z;
        for (const m of rec.meshes) m.position.y = lift;
        if (rec.wet) {
          rec.wet.uWetY.value = rec.part.outline[0].z + lift;
          const boil = c?.boil;
          rec.wet.uWetSplit.value = boil?.at ?? NO_LEVEL;
          rec.wet.uWetVoid.value.set(boil?.below ?? 0, boil?.above ?? 0);
          // Foam hides what is under it from the contact shading too, which goes by depth
          const under = !boil ? 0 : boil.at < rec.wet.uWetY.value - 0.01 ? boil.above : boil.below;
          for (const m of rec.materials) m.depthWrite = under >= FOAM_VOID;
        }
      }
      if (rec.level) {
        const liq = c?.liquid, froth = c?.froth;
        const u = rec.level.uniforms, { minY, maxY, surfaces } = rec.level;
        const at = (fraction: number) => {
          if (!(fraction >= 0 && fraction <= 1)) throw new Error(`View3D: part ${id} level fraction ${fraction}`);
          return minY + fraction * (maxY - minY);
        };
        u.uLevelY.value = liq ? at(liq.fraction) : NO_LEVEL;
        if (liq) u.uLiquid.value.setRGB(liq.r, liq.g, liq.b, THREE.SRGBColorSpace);
        u.uLiquidSpecks.value = writeMix(u.uLiquidSpeck.value, 0, liq?.mix);
        u.uFrothY.value = froth ? at(froth.to) : NO_LEVEL;
        if (froth) u.uFroth.value.setRGB(froth.r, froth.g, froth.b, THREE.SRGBColorSpace);
        u.uFrothSpecks.value = writeMix(u.uFrothSpeck.value, 0, froth?.mix);
        if (surfaces) {
          const off = Math.min(LEVEL_CLEARANCE, 0.01 * (maxY - minY));
          const clear = (y: number) => minY + off + (y - minY) * (1 - 2 * off / (maxY - minY));
          // Each surface is as plain to see as the step in vapour share across
          // it: a bubbly froth has a clear top, a mist's hardly shows
          this.placeSurface(surfaces.liquid, liq && clear(u.uLevelY.value), u.uLiquid.value, Math.max(0, (froth ? froth.vapour : 1) - (liq?.vapour ?? 0)));
          this.placeSurface(surfaces.froth, froth && froth.to < 1 ? clear(u.uFrothY.value) : undefined, u.uFroth.value, froth ? 1 - froth.vapour : 0);
        }
      }
    }
    // Bundles last: what shows between their tubes is their shell's colour, set above
    for (const [id, rec] of this.parts) {
      const u = rec.bundle;
      if (!u) continue;
      const shell = this.parts.get(rec.part.gapsShow!), c = colors?.get(id);
      if (!shell?.specks || !shell.level) throw new Error(`View3D: ${id} stands in ${rec.part.gapsShow}, which is not a shell showing a fluid`);
      u.uGapPlain.value.copy(shell.materials[0].color);
      u.uGapSpeck.value = shell.specks.uSpeck.value;
      u.uGapSpecks.value = shell.specks.uSpeckCount.value;
      const v = shell.level.uniforms;
      u.uLevelY.value = v.uLevelY.value;
      u.uLiquid.value.copy(v.uLiquid.value);
      u.uLiquidSpeck.value = v.uLiquidSpeck.value;
      u.uLiquidSpecks.value = v.uLiquidSpecks.value;
      u.uFrothY.value = v.uFrothY.value;
      u.uFroth.value.copy(v.uFroth.value);
      u.uFrothSpeck.value = v.uFrothSpeck.value;
      u.uFrothSpecks.value = v.uFrothSpecks.value;
      const bands = c?.bands ?? [];
      if (bands.length > MAX_BANDS) throw new Error(`View3D: ${id} has ${bands.length} bands`);
      u.uBandCount.value = bands.length;
      bands.forEach((b, i) => {
        u.uBandTo.value[i] = b.upTo * (rec.part as CylinderPart).length;
        u.uBandPlain.value[i].setRGB(b.r, b.g, b.b, THREE.SRGBColorSpace);
        u.uBandSpecks.value[i] = writeMix(u.uBandSpeck.value, i * MAX_SPECKS, b.mix);
      });
    }
  }

  /** Lay a surface across a shell at world height y (skipped when it has not moved; undefined: there is none), `shown` of the way to its full opacity. */
  private placeSurface(surf: LiquidSurface, y: number | undefined, colour: THREE.Color, shown: number): void {
    if (y === undefined) { surf.mesh.visible = false; surf.mesh.userData.y = undefined; return; }
    surf.material.color.copy(colour);
    surf.material.opacity = LIQUID_SURFACE_OPACITY * shown;
    if (surf.mesh.userData.y === y) return;
    surf.mesh.userData.y = y;
    const outline = surf.at(y);
    if (!outline) { surf.mesh.visible = false; return; }
    if (outline.length !== surf.n) throw new Error(`View3D: liquid section gave ${outline.length} points, expected ${surf.n}`);
    const pos = surf.mesh.geometry.getAttribute('position') as THREE.BufferAttribute;
    let cx = 0, cz = 0;
    outline.forEach(([x, z], k) => { pos.setXYZ(k, x, y, z); cx += x; cz += z; });
    pos.setXYZ(surf.n, cx / surf.n, y, cz / surf.n);
    pos.needsUpdate = true;
    surf.mesh.visible = true;
  }

  private clearHighlightLines(): void {
    for (const l of this.highlightLines) {
      l.parent?.remove(l);
      l.geometry.dispose();
    }
    this.highlightLines = [];
  }

  private rebuildHighlightLines(): void {
    this.clearHighlightLines();
    for (const id of this.highlighted) {
      const rec = this.parts.get(id);
      if (!rec) { this.highlighted.delete(id); continue; }
      const edges = new THREE.EdgesGeometry(rec.meshes[0].geometry, 25);
      const lines = new THREE.LineSegments(edges, this.highlightLineMaterial);
      lines.renderOrder = 1e9;
      lines.userData.highlight = true;
      this.modelGroup.add(lines);
      this.highlightLines.push(lines);
    }
  }

  /**
   * The part the ray picks: the nearest drawn surface it meets. A hit in a
   * cut shell's wedge is on nothing (that wall is not drawn); a ring piece
   * hidden by the wedge is not there; a see-through part loses to anything
   * solid behind it.
   */
  private chooseHit(hits: THREE.Intersection[]): PartRecord | null {
    const hit = this.chooseHitIntersection(hits);
    return hit ? this.parts.get(hit.object.userData.partId as string) ?? null : null;
  }

  private chooseHitIntersection(hits: THREE.Intersection[]): THREE.Intersection | null {
    let seeThrough: THREE.Intersection | null = null;
    for (const hit of hits) {
      if (!hit.object.visible) continue;
      const rec = this.parts.get(hit.object.userData.partId as string);
      if (!rec) continue;
      const cut = rec.cut;
      if (cut && !cut.wholeAt && !hit.object.userData.cutFace && this.isCutAway(cut, hit.point)) continue;
      if (rec.translucent) { seeThrough ??= hit; continue; }
      return hit;
    }
    return seeThrough;
  }

  private keyDown(e: KeyboardEvent): void {
    if (!(e.key in KEY_PAN_DIRS) || !this.visible || this.disposed) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (this.keysBlocked(e)) return;
    // Timed by the event's own time stamp (when the key went down, not when a
    // busy frame let the page see it), on performance.now's clock
    if (!this.keysHeld.has(e.key)) this.keysHeld.set(e.key, eventTime(e));
    e.preventDefault();   // no page scroll, and a focused slider does not move as well
  }

  private keyUp(e: KeyboardEvent): void {
    const since = this.keysHeld.get(e.key);
    if (since === undefined) return;
    this.keysHeld.delete(e.key);
    // Bank the holding not yet spent: spent at the next render, so a tap between two slow frames still pans
    this.keysBanked.set(e.key, (this.keysBanked.get(e.key) ?? 0) + Math.max(0, eventTime(e) - since) / 1000);
  }

  /** Forget held keys (their release may never arrive: focus went elsewhere, the view was hidden). */
  private dropKeys(): void {
    this.keysHeld.clear();
    this.keysBanked.clear();
  }

  /**
   * Arrow keys belong to whatever has them otherwise: a field being typed
   * in (a text or number box, a text area, a drop-down, editable text), or
   * anything standing over the middle of the view (a modal dialog and its
   * backdrop). A focused slider, checkbox or button does not keep them.
   */
  private keysBlocked(e: KeyboardEvent): boolean {
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return true;
    if (t && t.tagName === 'INPUT' && !NON_TEXT_INPUTS.has((t as HTMLInputElement).type)) return true;
    const r = this.canvas.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return true;
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    // An overlay that lets the pointer through (pointer-events: none, as the app's 2D legend canvas) is
    // never returned by elementFromPoint, so it does not count
    return top !== null && top !== this.canvas && !this.container.contains(top);
  }

  /** Pan the orbit target (and the eye with it) along the ground while arrow keys are held. */
  private applyKeyPan(): void {
    if (this.keysHeld.size === 0 && this.keysBanked.size === 0) return;
    const now = performance.now();
    // Each key's holding since it was last spent (capped: see KEY_PAN_MAX_DT)
    const held = new Map(this.keysBanked);
    this.keysBanked.clear();
    for (const [k, since] of this.keysHeld) {
      held.set(k, (held.get(k) ?? 0) + (now - since) / 1000);
      this.keysHeld.set(k, now);
    }
    let sx = 0, sy = 0, longest = 0;
    for (const [k, t] of held) {
      const dt = Math.min(KEY_PAN_MAX_DT, t);
      sx += KEY_PAN_DIRS[k].x * dt; sy += KEY_PAN_DIRS[k].y * dt;
      longest = Math.max(longest, dt);
    }
    const n = Math.hypot(sx, sy);
    if (n === 0) return;   // opposite keys cancel
    // Two keys at once go diagonally no faster than one alone
    const dt = Math.min(n, longest);
    sx /= n; sy /= n;
    // Away from the camera along the ground; looking straight down, the screen's up instead
    const forward = new THREE.Vector3();
    this.camera.getWorldDirection(forward);
    forward.y = 0;
    if (forward.lengthSq() < 1e-6) {
      forward.set(0, 1, 0).applyQuaternion(this.camera.quaternion);
      forward.y = 0;
    }
    forward.normalize();
    const right = new THREE.Vector3().crossVectors(forward, new THREE.Vector3(0, 1, 0));
    const dist = this.camera.position.distanceTo(this.controls.target);
    const step = KEY_PAN_RATE * dist * dt;
    const move = forward.multiplyScalar(sy * step).addScaledVector(right, sx * step);
    this.controls.target.add(move);
    this.camera.position.add(move);
  }

  /** Keep the orbit target on or above the ground, and the eye above the ground under it. */
  private keepAboveGround(): void {
    const t = this.controls.target;
    const gt = this.groundAt(t.x, -t.z);
    if (t.y < gt) t.y = gt;
    const c = this.camera.position;
    const gc = this.groundAt(c.x, -c.z) + EYE_CLEARANCE;
    if (c.y < gc) c.y = gc;
  }
}

/**
 * When an input event happened, on performance.now's clock: its time stamp
 * (which modern browsers give on that clock), or now when it has none.
 */
function eventTime(e: Event): number {
  const t = e.timeStamp;
  const now = performance.now();
  return t > 0 && t <= now ? t : now;
}

/**
 * The light from all round: our sky over sunlit sand, as three's prefiltered
 * environment. Made from the drawn sky's own geometry, so what metal
 * reflects is the sky on the screen.
 */
function skyLight(renderer: THREE.WebGLRenderer, skyGeo: THREE.BufferGeometry): THREE.WebGLRenderTarget {
  const around = new THREE.Scene();
  const sky = new THREE.Mesh(skyGeo, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide }));
  sky.scale.setScalar(50);
  const ground = new THREE.Mesh(new THREE.CircleGeometry(49.9, 48).rotateX(-Math.PI / 2).translate(0, -0.5, 0),
    new THREE.MeshBasicMaterial({ color: new THREE.Color(SAND).multiplyScalar(0.7) }));
  around.add(sky, ground);
  const maker = new THREE.PMREMGenerator(renderer);
  const target = maker.fromScene(around, 0.01);
  maker.dispose();
  sky.material.dispose();
  ground.geometry.dispose();
  ground.material.dispose();
  return target;
}

/**
 * The sun sees a cut shell closed, so what it holds would lie in its shade.
 * A part that is mostly in one component's shells (at least half of the box
 * round it: a turbine's rotor lies in a casing of two sections and runs on
 * to the generator) takes no shadow.
 */
function unshadeContents(parts: Map<string, PartRecord>): void {
  const boxes = [...parts.values()].map(rec => {
    const box = rec.meshes[0].geometry.boundingBox!.clone();
    return { rec, box, volume: volumeOf(box) };
  });
  const shells = boxes.filter(({ rec }) => rec.cut && !rec.cut.wholeAt && !rec.part.building && !rec.part.solid && rec.part.shape === 'cylinder');
  for (const { rec, box, volume } of boxes) {
    if (rec.part.building || !(volume > 0)) continue;
    const held = new Map<string | undefined, number>();
    for (const s of shells) {
      // A shell is not in one smaller than itself (a vessel in its own nozzle ring)
      if (s.rec === rec || (rec.cut && s.volume < volume)) continue;
      const id = s.rec.part.componentId;
      held.set(id, (held.get(id) ?? 0) + volumeOf(box.clone().intersect(s.box)));
    }
    if (Math.max(0, ...held.values()) >= volume / 2) rec.meshes[0].receiveShadow = false;
  }
}

function volumeOf(b: THREE.Box3): number {
  if (b.isEmpty()) return 0;
  const s = b.getSize(new THREE.Vector3());
  return s.x * s.y * s.z;
}

function disposeObject(root: THREE.Object3D): void {
  root.traverse(obj => {
    const m = obj as THREE.Mesh;
    if (m.geometry) m.geometry.dispose();
    const mat = m.material as THREE.Material | THREE.Material[] | undefined;
    if (Array.isArray(mat)) mat.forEach(x => x.dispose());
    else if (mat && !(obj as THREE.LineSegments).userData.highlight) mat.dispose();
  });
}
