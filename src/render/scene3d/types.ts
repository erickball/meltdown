/**
 * The 3D view's scene description.
 *
 * The 3D view is built in two halves that meet here. `scene-model.ts` turns a
 * plant into this description - plain numbers, no DOM, no WebGL, so it runs
 * (and is tested) under Node. `view3d.ts` turns the description into meshes
 * and owns the camera. Nothing in this file may import three.js.
 *
 * Coordinates are the plant's own, in metres: x east, y north (the plan
 * axes every component `position` uses), z up. The renderer does the change
 * of axes to its own convention; nothing upstream of it should.
 */
import type { PebbleBedShape } from '../pebble-bed-shape';
import type { TerrainSpec } from '../../terrain-types';
import type { TerrainModel } from '../../simulation/terrain';

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

/** Flat sides a round part is drawn with. */
export const CYL_SEGMENTS = 48;

/** What a part is made of, as far as its resting appearance goes. */
export type Material3D =
  | 'steel'       // pressure boundary: vessels, pipe, pump casings, valve bodies
  | 'machinery'   // turbine casings, motors, generators, diesels
  | 'concrete'    // buildings, pads, pool walls
  | 'structure'   // scaffold and supports
  | 'electrical'  // buses, transformers, breakers, batteries, switchyard gear
  | 'sheeting'    // profiled steel sheet: a shed's walls and roof
  | 'porcelain'   // high-voltage insulators
  | 'dark'        // glass, rubber, openings: windows, battery cells, a radiator's core
  | 'fuel'        // core / fuel region
  | 'graphite'    // a core's reflector
  | 'water';      // an open water surface (pool, terrain water body)

/**
 * Where a part's live colour comes from. Resolved against the simulation
 * state every frame by `scene-colors.ts`; a part with no source keeps its
 * material's resting colour.
 */
export type ColorSource3D =
  /**
   * Coloured as the fluid in that node. With `tubes`, the node is a heat
   * exchanger's tube bundle: where the simulation divides it into heating,
   * boiling and superheating lengths, the part shows those - or, a header at
   * one `end` of the tubes, the first or last of them.
   */
  | { kind: 'flowNode'; nodeId: string; tubes?: { bundle: number; end?: 'inlet' | 'outlet' } }
  | { kind: 'connection'; connectionId: string }  // coloured as the fluid flowing in that flow connection
  /** Coloured by fuel temperature; `at` is how far up the fuel (0-1), where it is not all at one */
  | { kind: 'fuel'; componentId: string; at?: number }
  /** Baskets of an ice condenser at this level (0 the lowest), by how much ice is left in them */
  | { kind: 'ice'; componentId: string; level: number }
  /** Its own material, glowing at the temperature of that thermal node */
  | { kind: 'solidNode'; nodeId: string };

interface PartBase {
  /** Unique within the scene; stable while the plant is unchanged (the renderer keys meshes and colours by it). */
  id: string;
  /** The plant component this part belongs to (pads and scaffold: the component they carry). */
  componentId?: string;
  /** For a connection's pipe run: the connection, as `fromComponentId:fromPortId>toComponentId:toPortId`. */
  connectionKey?: string;
  material: Material3D;
  color?: ColorSource3D;
  /**
   * Under 1 for a see-through surface (water and the like). Omitted =
   * opaque. Shells with things inside them are not see-through: they are
   * cut away (`cutaway`).
   */
  opacity?: number;
  /**
   * A shell drawn with a wedge cut out of it so what it holds can be seen
   * (buildings, vessels, tanks, heat-exchanger shells, core barrels): the
   * renderer removes a sector about the vertical line through the part's
   * own centre (or `cutawayCentre`), turned toward the camera, of a width
   * the player sets (0 = closed). The model only says WHICH parts are cut.
   */
  cutaway?: true;
  /** With `cutaway`: the plan point the wedge is about, when not the part's own centre (the pieces of a ring). */
  cutawayCentre?: { x: number; y: number };
  /**
   * With `cutaway`: the part is not cut but hidden whole while its own
   * centre lies inside the wedge (one standpipe of a ring of them).
   */
  cutawayWhole?: true;
  /**
   * With `cutaway`: the wedge is about this line (a point on it and its unit
   * direction, across the vertical) instead of a vertical one, so a long
   * machine lying on its side opens along its whole length (a turbine's
   * casing about its shaft).
   */
  cutawayShaft?: { point: Vec3; axis: Vec3 };
  /**
   * With `cutaway`: a building's concrete - a room's walls (an upright shell
   * with a `wall`), or with `solid` a slab or roof. What stands in a room
   * casts its shadow in that room only (sunshade.ts).
   */
  building?: true;
  /** With `building`, on what is left of a floor slab that has gone: the room below it, which now goes up through the slab's thickness. */
  roomBelow?: string;
  /** On a cylinder with a fill: what shows in the gaps between its tubes is the inside of this part (its shell), level and all. */
  gapsShow?: string;
  /**
   * On a cylinder with a fill: only what lies between two planes across this
   * unit direction is drawn, `from` to `to` metres from the axis. Several
   * tube bundles in one shell are the same cylinder of tubes, a slice each.
   */
  slice?: { across: Vec3; from: number; to: number };
  /**
   * With `showsLevel`: upright round things standing in this shell with
   * their own fluid inside (a core barrel in its vessel). The liquid's
   * surface is not laid across them between the heights they span.
   */
  levelAround?: Array<{ x: number; y: number; radius: number; bottom: number; top: number }>;
  /** A rotor: turns about this line while its component's shaft does (view3d.ts setShaftSpeeds). */
  spin?: { point: Vec3; axis: Vec3 };
  /**
   * With `cutaway`, on a closed upright cylinder or a box with no `wall`:
   * concrete all the way through (a floor slab), not a shell - the cut
   * shows its section.
   */
  solid?: true;
  /**
   * How far in from its outer edge this upright part's lower (`below`) and
   * upper (`above`) end face stands against another part's concrete (m): a
   * wall's ends on the slabs it meets, a slab's rim between two walls. The
   * renderer leaves that much of the face out. It can never be seen, and
   * drawn, it shows through as dashes along the joint.
   */
  joint?: { below?: number; above?: number };
  /**
   * The part is the vessel its colour node's water stands in (a tank or
   * vessel shell, a heat exchanger's shell, a condenser): its live colour
   * may carry a liquid level (PartColor.liquid), drawn on it as a
   * horizontal plane in the world - liquid colour below, the colour of the
   * space above it over the rest.
   */
  showsLevel?: boolean;
  /** The part stands in a pool: what of it is under that water surface (a surface part's id) takes on the water's colour with depth. */
  under?: string;
}

/**
 * A cylinder or cone frustum, optionally hollow, optionally with domed ends.
 * Covers vessels, tanks, pipe stubs, pump casings, nozzles, building shells.
 */
export interface CylinderPart extends PartBase {
  shape: 'cylinder';
  /** Centre of the end the cylinder starts from. */
  base: Vec3;
  /** Unit vector from `base` along the cylinder. */
  axis: Vec3;
  /** Length along the axis, excluding any domed heads. */
  length: number;
  /** Outer radius at `base`. */
  radius: number;
  /** Outer radius at the far end; omitted = same as `radius`. */
  radiusEnd?: number;
  /** End treatment at the base / far end. 'dome' is a 2:1 ellipsoidal head standing outside `length`. Default 'flat'. */
  capBase?: 'flat' | 'dome' | 'open';
  capEnd?: 'flat' | 'dome' | 'open';
  /** Wall thickness for an open-ended shell (so it reads as a wall, not a sheet). Ignored for closed cylinders. */
  wall?: number;
  /**
   * Instead of `wall`, on a cylinder with both ends 'open': the hollow in it,
   * as radii at heights along the axis from the base end up, straight between
   * them. It is solid above and below the heights given.
   */
  bore?: Array<{ h: number; r: number }>;
  /**
   * On a closed upright cylinder with a flat base that is cut away: its
   * floor is seen this far above `base` (m). A tank at grade is set into its
   * pad, whose top would otherwise cover the floor, and the water on it.
   */
  floorAt?: number;
  /** What the cylinder is packed with, when it stands for many small things (see Fill3D). */
  fill?: Fill3D;
}

/**
 * A cylinder that stands for a bundle of things too many to draw one by
 * one. The renderer draws them as a pattern worked out from each point's
 * place in the solid, at true size, so any face of the cylinder shows the
 * right section of them: rods end-on are circles and side-on are stripes.
 * All lengths in metres; the pattern is centred on the cylinder's axis.
 *
 *  - rods: straight rods or tubes along the axis on a square or triangular
 *    lattice of `pitch`. `groupPitch` outlines square groups of them (fuel
 *    assemblies). From `bendFrom` (distance along the axis from the base)
 *    on, each rod turns over to its mirror image across the axis, as the
 *    tubes of a U-tube bundle do - flattened to fit under a 2:1 domed end.
 *  - coil: tubes wound round the axis in concentric layers `pitch` apart
 *    from `innerRadius` out (inside it a plain central column), turns
 *    `pitch` apart along the axis, climbing at `rise` (the tangent of the
 *    winding angle), wound opposite ways in alternate layers.
 *  - pebbles: a packed bed of spheres, one per `pitch` cube of the bed,
 *    counted from `origin` (default the part's base): parts of one bed share
 *    it, so the pebbles run on across the joins.
 *  - assemblies: square bundles of `across` x `across` upright rods, one in
 *    the middle of each `groupPitch` square counted from a corner (on a
 *    solids part whose boxes are the bundles).
 */
export type Fill3D =
  | { kind: 'rods'; lattice: 'square' | 'triangular'; pitch: number; diameter: number; groupPitch?: number; bendFrom?: number }
  | { kind: 'coil'; pitch: number; diameter: number; innerRadius: number; rise: number }
  | { kind: 'pebbles'; pitch: number; diameter: number; origin?: Vec3 }
  | { kind: 'assemblies'; pitch: number; diameter: number; groupPitch: number; across: number };

/** A rectangular box, optionally turned about the vertical. */
export interface BoxPart extends PartBase {
  shape: 'box';
  center: Vec3;
  /** Full extents along x, y, z before the turn. */
  size: Vec3;
  /** Turn about +z in radians, counter-clockwise seen from above. Default 0. */
  yaw?: number;
  /**
   * A box with walls of this thickness and a floor as thick, open at the
   * top (a pool). Omitted = solid.
   */
  wall?: number;
  /**
   * A coat on concrete that is another part, in a colour of its own: only
   * what faces the inside is drawn - the inner sides with `wall`, or with
   * `solid` the underside - so the cutaway shows no thickness of it.
   */
  skin?: true;
  /** With `wall`: the four walls only, no floor (a building's room, whose floor and ceiling are parts of their own). */
  openBase?: true;
  /**
   * With `wall` and `cutaway`: a basin open to the sky (a pool). Only its
   * walls are cut - what stands in it stands on its floor - and the sun
   * shines into it, where the inside of a vessel is lit evenly.
   */
  basin?: true;
}

/**
 * A round pipe along a polyline, with elbowed turns: connection runs and
 * pipe components. The renderer draws its steel outside and opens it by a
 * slot along its length, toward the camera and as wide as the cutaway, that
 * shows the live colour on its inside (pipework.ts); it needs no `cutaway`.
 */
export interface TubePart extends PartBase {
  shape: 'tube';
  path: Vec3[];
  /** Outer radius. */
  radius: number;
  /** Wall thickness. */
  wall: number;
  /** How each end meets what it joins: a thickened nozzle standing on a vessel's wall. Omitted: it just ends (on a flange, or another pipe). */
  ends?: { from?: 'nozzle'; to?: 'nozzle' };
  /** It leaves a throttling valve at this end narrower, by this outer radius, and opens out to its own (valve-spool.ts). */
  spool?: { end: 'from' | 'to'; radius: number };
}

/**
 * A duct built up from plate between two openings (a turbine's exhaust):
 * straight between sections that all lie in parallel planes across `axis`,
 * and that may shift sideways, change size, and go from round to square.
 * Opened by a slot as a tube is.
 */
export interface DuctPart extends PartBase {
  shape: 'duct';
  origin: Vec3;
  /** Unit vector the sections are spaced along. */
  axis: Vec3;
  /** Unit vector across it, the way a section's width runs; its height runs along axis x across. */
  across: Vec3;
  /** In order of `s`. */
  sections: DuctSection[];
  /** Stiffening ribs round the outside, by where along the axis they stand. */
  ribs: Array<{ s: number; height: number; thickness: number }>;
}

/** Centre x (across), y (axis x across) and half extents of a duct's outline `s` metres along; `round` 0 = rectangle, 1 = ellipse. */
export interface DuctSection { s: number; x: number; y: number; halfWidth: number; halfHeight: number; round: number }

/** A flat horizontal surface: an open water level in a pool or a terrain water body's polygon. */
export interface SurfacePart extends PartBase {
  shape: 'surface';
  /** Outline, counter-clockwise seen from above; all at the same z. */
  outline: Vec3[];
  /**
   * A pool's water: the surface stands at bottom + level x (top - bottom),
   * the level being its colour node's liquid level (PartColor.surfaceZ).
   */
  levelRange?: { bottom: number; top: number };
  /** A terrain water body (its id): the surface follows the body's live level (PartColor.surfaceZ). */
  waterBody?: string;
  /**
   * With `waterBody`: the sides of the outline's rectangle where the water
   * runs off the edge of the mapped ground. It is open sea there, and drawn
   * on to the horizon (as the ground is, at its edge heights).
   */
  openSides?: { west?: true; east?: true; south?: true; north?: true };
}

/**
 * Many plain solids drawn as one thing, in one material and colour: the
 * detail of a machine (a bladed rotor, a row of bolts) that would be too
 * many parts taken one by one.
 */
export interface SolidsPart extends PartBase {
  shape: 'solids';
  solids: Solid3D[];
  /** The solids are bundles of upright rods, laid out from `base`. */
  fill?: { base: Vec3; fill: Extract<Fill3D, { kind: 'assemblies' }> };
}

/**
 *  - cylinder, box: as the parts of those names, closed and plain. A small
 *    cylinder can be drawn with fewer `sides` than the usual (a bolt: 6).
 *  - ring: a round bar bent into a circle of `radius` (to the bar's middle)
 *    about the axis; `tube` is the bar's own radius. With `tubeEnd` it widens
 *    to that over the one turn (a pump's volute).
 *  - plate: a flat horizontal plate, `thickness` up from its outline (which
 *    is counter-clockwise seen from above, all at one z).
 *  - blades: a ring of `count` flat blades standing out from `innerRadius` to
 *    `outerRadius` about the axis, `chord` wide, set at `stagger` radians to
 *    the axis; `base` is the ring's centre.
 *  - block: a solid with six four-cornered faces that need not be square to
 *    each other (a tongue of torn concrete): the corners of its lower face,
 *    counter-clockwise seen from above, then those of its upper face over them.
 */
export type Solid3D =
  | { kind: 'cylinder'; base: Vec3; axis: Vec3; length: number; radius: number; radiusEnd?: number; sides?: number }
  | { kind: 'ring'; center: Vec3; axis: Vec3; radius: number; tube: number; tubeEnd?: number }
  | { kind: 'box'; center: Vec3; size: Vec3 }
  | { kind: 'plate'; outline: Vec3[]; thickness: number }
  | { kind: 'blades'; base: Vec3; axis: Vec3; innerRadius: number; outerRadius: number; chord: number; thickness: number; stagger: number; count: number }
  | { kind: 'block'; lower: [Vec3, Vec3, Vec3, Vec3]; upper: [Vec3, Vec3, Vec3, Vec3] };

export type Part3D = CylinderPart | BoxPart | TubePart | DuctPart | SurfacePart | SolidsPart;

/** The ground. Either a height field or a flat plane sized to the plant. */
export interface Ground3D {
  /** The terrain's drainage: which hollow each cell runs to, where water left on the ground stands (View3D.setPuddles). */
  drainage?: TerrainModel;
  /** The plant's terrain, if it has one (heights are absolute z, as in the spec). */
  terrain?: TerrainSpec;
  /** With no terrain: the flat ground's z and plan extent. */
  flat?: { z: number; x0: number; y0: number; x1: number; y1: number };
  /** Plan rectangles where the ground is cut away: what is sunk into it (a pool, a basement) is seen from above. */
  holes?: GroundHole3D[];
  /** Level surfaces other than the ground that something may lie on, half sunk in them: pit floors, pads, upper floors. */
  floors?: Floor3D[];
}

/** A plan rectangle (or with `round` the ellipse that fills it) at height z. */
export interface Floor3D extends GroundHole3D { z: number }

/** A plan rectangle, or with `round` the ellipse that fills it. */
export interface GroundHole3D { x0: number; y0: number; x1: number; y1: number; round?: true;
  /** The sides of the hole are drawn as cut earth from the ground down to this height: what is seen where the wall that lines it is cut away. */
  earthTo?: number }

/**
 * A flat board with writing on it, standing upright: a plaque on a wall, or
 * the screen of a controller's desk (whose text is live: controller-display.ts).
 */
export interface Sign3D {
  id: string;
  /** The part it is fixed to: a click on it is a click on that, and where that is cut away it goes too. */
  part: string;
  kind: 'plaque' | 'screen';
  /** Middle of its face, and the plan direction (unit) the face looks. */
  center: Vec3;
  facing: { x: number; y: number };
  width: number;
  height: number;
  /** How far the board goes back from its face (m). */
  depth: number;
  /** A plaque's writing, the first line largest. */
  lines?: string[];
  /** On a screen: the controller, and which of its screens (from the left). */
  shows?: { controllerId: string; screen: 0 | 1 | 2 };
}

/** A pebble core's bed and the pipes it drains through, as built: pebble-levels.ts lowers them as they empty. */
export interface PebbleBed3D {
  coreId: string;
  shape: PebbleBedShape;
  /** What the shape's heights are measured from, on the bed's axis. */
  bottom: Vec3;
  /** Pebbles in a pipe under the bed on its axis, m3: the last to leave. */
  below: number;
  /** Its defuel pipes: the parts drawn as the pebbles in each, from its lower end up. */
  pipes: Array<{ pipeId: string; nodeId: string; volume: number; legs: Array<{ partId: string; baseIsLower: boolean }> }>;
}

export interface Scene3DModel {
  parts: Part3D[];
  /** Pebble cores' beds. */
  beds?: PebbleBed3D[];
  signs?: Sign3D[];
  ground: Ground3D;
  /** Axis-aligned box around every part (not the ground): what the camera frames on entry. */
  bounds: { min: Vec3; max: Vec3 };
}

/** A part's live colour: sRGB components in 0..1 (the renderer converts to its working space). */
export interface PartColor {
  r: number;
  g: number;
  b: number;
  /** Emissive strength 0..1 for glowing-hot parts; 0 when not incandescent. */
  glow: number;
  /** Stored fuel: the share of its rods still standing (all of them when absent). */
  left?: number;
  /**
   * Only on a part that `showsLevel`, holding liquid with a space above it:
   * the liquid fills `fraction` (0..1) of the part's height from its lowest
   * point and has this sRGB colour; r/g/b above are then the space above.
   * The renderer paints the shell's inside below that height in this colour
   * and lays a liquid surface across the shell's inside there. With steam
   * carried down into it, `vapour` is the share of it that is vapour and
   * `mix` what it is specked with.
   */
  liquid?: { fraction: number; r: number; g: number; b: number; vapour?: number; mix?: PartColor['mix'] };
  /**
   * With `showsLevel`: liquid and vapour that have not separated, standing
   * from the top of the liquid (`from`) up to the two-phase level (`to`), as
   * fractions of the part's height. `vapour` is the share of it that is
   * vapour; r/g/b and `mix` are as for the part's own colour, which is then
   * the clear space above.
   */
  froth?: { from: number; to: number; vapour: number; r: number; g: number; b: number; mix?: PartColor['mix'] };
  /**
   * A mixture, drawn as specks of its parts' own colours in proportion to
   * the space each takes up (fractions sum to 1); r/g/b is then its average.
   * With `liquid`, what fills the space above the liquid.
   */
  mix?: Array<{ r: number; g: number; b: number; fraction: number }>;
  /**
   * On a cylinder with a fill: its length divided from the base end into
   * stretches of different fluids, each reaching to `upTo` (0..1, rising, the
   * last 1), instead of the one colour above.
   */
  bands?: Array<{ upTo: number; r: number; g: number; b: number; mix?: PartColor['mix'] }>;
  /** Only on a surface part: the absolute height it stands at now (omitted: where the model put it). */
  surfaceZ?: number;
  /**
   * With `surfaceZ`, on a pool that boils: the share of the water that is
   * vapour, below the absolute height `at` and from there up to the surface.
   */
  boil?: { at: number; below: number; above: number };
}
