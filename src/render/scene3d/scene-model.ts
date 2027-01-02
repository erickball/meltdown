/**
 * The 3D view's scene model: a plant turned into plain primitives (see
 * types.ts). Pure - no DOM, no three.js - so it runs and is tested under
 * Node.
 *
 * Every number comes from the same conventions the other two views draw
 * with, so the three agree:
 *  - plan position `component.position`; base `getComponentElevation`
 *    above the LOCAL ground (terrainHeightAt at the component's position, as
 *    the simulation and the 2.5D view read it); vertical extent
 *    `getComponentVisualHeight`; drawn width `getComponentSize`; plan
 *    footprint `componentFootprint`.
 *  - pipe runs are the grid's plan routes (GridView.planRuns) lifted into 3D
 *    by the 2.5D view's own `liftRoute` / `slopeRoute` / `ductContinuation`.
 *    Only the nozzles differ: the 2.5D view finds them through its screen
 *    projection, here a nozzle stands on the component's actual surface - a
 *    ray from inside the body, out through the plan side the route leaves by
 *    (or up/down for a nozzle on a head), at the connection's elevation.
 *  - the pads are the 2.5D foundations (foundations.ts).
 *
 * Heights are absolute: terrain height + elevation. A pipe-run vertex is
 * lifted by the ground under that vertex (as the 2.5D view lifts each one),
 * except the two nozzle ends, which ride with their component.
 */
import type {
  PlantComponent, PlantState, Connection, PipeComponent, Port, TankComponent, VesselComponent,
  ReactorVesselComponent, SeparatorComponent, CoreBarrelComponent, ValveComponent, SwitchyardComponent, HeatExchangerComponent,
  TurbineGeneratorComponent, TurbineDrivenPumpComponent, BuildingComponent, CrossVesselComponent,
  PoolComponent, CondenserComponent, WarehouseComponent, Point,
} from '../../types';
import { connectionDrawElevation, generatorSide, radiantRingOf, waterBodyOf } from '../../types';
import type { TerrainSpec } from '../../terrain-types';
import { connectionBore } from '../../construction/unstated-connection';
import { terrainHeightAt, buildTerrainModel, cellCenter as terrainCellCenter } from '../../simulation/terrain';
import { buildingRooms } from '../../simulation/building-rooms';
import type { BrokenSlab } from '../slab-break';
import {
  hxBundleCount, hxTubeNodeId, helicalTubeBank, hxTubeLengthFactor, COIL_R_IN, COIL_R_OUT,
} from '../../simulation/hx-bundles';
import { reactorBarrelExtent, coreCylinder, barrelBore } from '../../reactor-geometry';
import { getComponentElevation } from '../isometric';
import {
  getComponentVisualHeight, flowConnectionIdForPlantConnection, buildingExtent, buildingWallThicknessM, buildingRingsOf,
} from '../components';
import { getComponentSize } from '../component-size';
import { GridView, RunEnds } from '../grid-view';
import {
  PortAnchor, Side, componentFootprint, footprintRect, pipeRoute, crossVesselJoint, sideVector,
  verticalNozzle, portSide, partnerReference,
} from '../grid-geometry';
import { Point3, liftRoute, slopeRoute, ductContinuation } from '../pipe-run-3d';
import { valveSpool } from '../valve-spool';
import { Solid, RunRequest, clearRun, ifClear, meetsBody, holdersOf, sharedRoom } from '../clear-run';
import { buildingFloorUnder, foundationsFor, padMargin, PAD_THICKNESS_M } from './foundations';
import { exhaustDucts, ExhaustDuct } from './exhaust';
import { easeJogs } from './pipe-jogs';
import * as equipment from './equipment';
import { catalystNodeId } from '../../simulation/operators/recombiner';
import { iceBasketPositions, iceCondenserSizes } from '../../ice-condenser-geometry';
import { ICE_LEVELS } from '../../simulation/operators/ice-bed';
import { jetPumpOutline, jetPumpPositions } from '../../jet-pump-geometry';
import { separatorBarrelPositions } from '../../separator-geometry';
import { fuelRacks } from './fuel-racks';
import { poolCoverId, poolWallId } from '../../simulation/rack-sections';
import { bedPieces, bedRadiusAt, pebbleBedShape, type BedPiece, type PebbleBedShape } from '../pebble-bed-shape';
import { chuteUnderBed, chuteVolume, coreOfChute, drawnWithCore } from '../../pebble-chute';
import { stockKey, supplyYard } from './yard';
import { buildingPlaques, controllerSigns } from './signs';
import type {
  Vec3, Part3D, CylinderPart, BoxPart, TubePart, SurfacePart, Material3D, ColorSource3D, PebbleBed3D, Scene3DModel, Ground3D, GroundHole3D, Floor3D, Fill3D, Solid3D,
} from './types';

/** Flat ground with no terrain reaches this far past the plant, as a fraction of the plant's span (and at least FLAT_MARGIN_MIN_M). */
const FLAT_MARGIN_FRACTION = 0.5;
const FLAT_MARGIN_MIN_M = 30;

const UP: Vec3 = { x: 0, y: 0, z: 1 };

/** How far up a separator's barrel its swirl vanes are drawn: clear of whatever its foot stands in. */
const SWIRL_VANE_HEIGHT = 0.5;
const EAST: Vec3 = { x: 1, y: 0, z: 0 };

/**
 * One grid view for the routes, kept between builds: its route cache is what
 * makes a rebuild cheap (the A* search only reruns for runs whose ends or
 * obstacles moved). Its camera is never moved, so the lanes are laid at the
 * default zoom - the 2.5D view lays them at the grid's current zoom, which
 * moves a laned run sideways by a fraction of a pipe width at most.
 */
const grid = new GridView();

// ---------------------------------------------------------------------------
// Building context
// ---------------------------------------------------------------------------

interface Ctx {
  plant: PlantState;
  spec: TerrainSpec | undefined;
  parts: Part3D[];
  /** Per component: the solid primitives its nozzles stand on (a subset of its parts, or pipe tube). */
  bodies: Map<string, Part3D[]>;
  usedIds: Set<string>;
  /** Pebble cores' beds, and the pipes that drain them by core. */
  beds: Array<Omit<PebbleBed3D, 'pipes'>>;
  chutes: Array<PebbleBed3D['pipes'][number] & { coreId: string }>;
  /** Turbines whose exhaust duct goes on from the open end of the casing. */
  axialExhausts: ReadonlySet<string>;
  /** Floor slabs that have given way. */
  broken?: readonly BrokenSlab[];
}

function groundAt(ctx: Ctx, p: Point): number {
  return ctx.spec ? terrainHeightAt(ctx.spec, p) : 0;
}

function add(ctx: Ctx, part: Part3D, body: boolean): Part3D {
  if (ctx.usedIds.has(part.id)) throw new Error(`[scene3d] duplicate part id '${part.id}'`);
  ctx.usedIds.add(part.id);
  ctx.parts.push(part);
  if (body && part.componentId) {
    let list = ctx.bodies.get(part.componentId);
    if (!list) { list = []; ctx.bodies.set(part.componentId, list); }
    list.push(part);
  }
  return part;
}

function addPieces(ctx: Ctx, pieces: equipment.Piece[]): void {
  for (const p of pieces) add(ctx, p.part, p.body);
}

function nodeId(c: PlantComponent): string {
  return c.simNodeId || c.id;
}

function flowNode(id: string): ColorSource3D {
  return { kind: 'flowNode', nodeId: id };
}

interface CylOpts {
  radiusEnd?: number;
  capBase?: 'flat' | 'dome' | 'open';
  capEnd?: 'flat' | 'dome' | 'open';
  wall?: number;
  color?: ColorSource3D;
  cutaway?: boolean;
  showsLevel?: boolean;
  fill?: Fill3D;
  solid?: boolean;
}

function cyl(id: string, componentId: string, material: Material3D, base: Vec3, axis: Vec3,
             length: number, radius: number, o: CylOpts = {}): CylinderPart {
  const p: CylinderPart = { id, componentId, material, shape: 'cylinder', base, axis, length, radius };
  if (o.radiusEnd !== undefined) p.radiusEnd = o.radiusEnd;
  if (o.capBase) p.capBase = o.capBase;
  if (o.capEnd) p.capEnd = o.capEnd;
  if (o.wall !== undefined) p.wall = o.wall;
  if (o.color) p.color = o.color;
  if (o.cutaway) p.cutaway = true;
  if (o.showsLevel) p.showsLevel = true;
  if (o.fill) p.fill = o.fill;
  if (o.solid) p.solid = true;
  return p;
}

/**
 * Fuel assemblies are outlined about this far apart (m): the width of a
 * power-reactor assembly (a 17x17 PWR one is 0.21 m, a BWR one 0.15 m). The
 * plant stores rods, not assemblies, so the outline is this rounded to a
 * whole number of rod pitches - a drawing convention, not plant data.
 */
const ASSEMBLY_WIDTH = 0.2;
/**
 * A tube bundle's radius as a fraction of its shell's: the clearance a
 * helical coil is given in hx-bundles.ts (COIL_R_OUT), used for the
 * straight and U-tube bundles too.
 */
const BUNDLE_RADIUS_FRACTION = COIL_R_OUT;
/**
 * Tubes are drawn this many times too wide, and as far apart, so that there
 * are 25 times fewer of them: at true size a bundle's thousands of tubes are
 * a grey blur from anywhere but inside the shell. A bundle with few tubes is
 * enlarged less, to keep at least so many tubes, or layers of a coil.
 */
const TUBE_ENLARGED = 5, TUBES_LEAST = 30, COIL_LAYERS_LEAST = 3;

/**
 * What a core's fuel cylinder is packed with, at true size. The counts and
 * sizes are the ones createSimulationFromPlant reads, defaults included
 * (simulation/factory.ts): rods spread evenly over the core's cross-section,
 * pebbles over its volume.
 */
function coreFill(cb: CoreBarrelComponent, radius: number, height: number): Fill3D {
  if (cb.fuelForm === 'pebbles') {
    const count = cb.pebbleCount ?? 100000;
    const diameter = (cb.pebbleDiameter ?? 60) / 1000;
    if (!(count > 0) || !(diameter > 0)) throw new Error(`[scene3d] ${cb.id}: ${count} pebbles of ${diameter} m`);
    return { kind: 'pebbles', diameter, pitch: Math.cbrt(Math.PI * radius * radius * height / count) };
  }
  const count = cb.actualFuelRodCount ?? 38000;
  const diameter = cb.rodDiameter ? cb.rodDiameter / 1000 : 0.0095;
  if (!(count > 0) || !(diameter > 0)) throw new Error(`[scene3d] ${cb.id}: ${count} fuel rods of ${diameter} m`);
  const pitch = Math.sqrt(Math.PI * radius * radius / count);
  return {
    kind: 'rods', lattice: 'square', pitch, diameter,
    groupPitch: Math.max(1, Math.round(ASSEMBLY_WIDTH / pitch)) * pitch,
  };
}

/**
 * A pebble bed: its straight part, the heap on it, the hopper under it and
 * the chute down to the pipe that carries it on (chuteUnderBed), else to the
 * inside of the reactor vessel's bottom, else to the barrel's own end at
 * `barrelZ`. `bottom` is the
 * bottom of the cylinder the simulation has.
 */
function addPebbleBed(ctx: Ctx, cb: CoreBarrelComponent, height: number, bottom: Vec3, barrelZ: number): void {
  const id = cb.id, R = coreCylinder(cb).diameter / 2;
  const fill = coreFill(cb, R, height);
  if (fill.kind !== 'pebbles') throw new Error(`[scene3d] ${id}: a pebble bed filled with ${fill.kind}`);
  let vessel: ReactorVesselComponent | undefined;
  for (const v of ctx.plant.components.values()) {
    if (v.type === 'reactorVessel' && (v as ReactorVesselComponent).coreBarrelId === id) vessel = v as ReactorVesselComponent;
  }
  const chute = chuteUnderBed(cb, ctx.plant.connections, ctx.plant.components);
  const floorZ = chute ? groundAt(ctx, chute.pipe.position) + chute.top : vessel ? baseZ(ctx, vessel) + vessel.wallThickness : barrelZ;
  const s = pebbleBedShape(R, height, fill.diameter, floorZ - bottom.z, chute?.pipe.diameter);
  addReflector(ctx, cb, height, bottom, s, fill.diameter);
  ctx.beds.push({ coreId: id, shape: s, bottom, below: chute ? chuteVolume(chute.pipe) : 0 });
  const piece = (name: string, { from, to, radiusFrom: r0, radiusTo: r1 }: BedPiece) => {
    if (!(to > from)) return;
    add(ctx, cyl(`${id}:${name}`, id, 'fuel', { ...bottom, z: bottom.z + from }, UP, to - from, r0, {
      radiusEnd: r1, color: { kind: 'fuel', componentId: id }, fill: { ...fill, origin: bottom },
    }), false);
  };
  const pieces = bedPieces(s, s.apex);
  piece('fuel-chute', pieces.chute);
  piece('fuel-hopper', pieces.hopper);
  piece('fuel-heap', pieces.heap);
  // Last: the power readout stands on the last fuel part (readouts.ts)
  piece('fuel', pieces.side);
  if (s.hopperBottom > s.chuteBottom) {
    const wall = 0.1 * s.chuteRadius;
    add(ctx, cyl(`${id}:chute`, id, 'steel', { ...bottom, z: bottom.z + s.chuteBottom }, UP,
      s.hopperBottom - s.chuteBottom, chuteOuterRadius(s), { capBase: 'open', capEnd: 'open', wall, cutaway: true }), false);
  }
}

/** Outside radius of the pipe a pebble bed's chute is drawn as. */
const chuteOuterRadius = (s: PebbleBedShape): number => 1.15 * s.chuteRadius;

/**
 * The graphite round a core: the core's cylinder grown by the reflector's
 * thickness every way, as the simulation has it, hollow where the fuel is.
 * Round a pebble bed the hollow is the bed's own shape - chute, hopper and
 * side - and the gas space over its heap, as the 2.5D view has it.
 */
function addReflector(ctx: Ctx, core: CoreBarrelComponent, height: number, bottom: Vec3, bed?: PebbleBedShape, pebble = 0): void {
  const t = core.reflectorThickness ?? 0;
  if (!(t > 0)) return;
  const R = coreCylinder(core).diameter / 2, length = height + 2 * t;
  // Heights from the block's own base, `t` under the core
  let bore = [{ h: t, r: R }, { h: t + height, r: R }];
  if (bed) {
    const at = (z: number) => Math.max(0, Math.min(length, z + t));
    const roof = at(bed.apex + 2 * pebble);
    bore = [
      ...(bed.hopperBottom > -t ? [{ h: 0, r: Math.min(R, chuteOuterRadius(bed)) }, { h: at(bed.hopperBottom), r: Math.min(R, chuteOuterRadius(bed)) }] : []),
      { h: at(bed.hopperBottom), r: bedRadiusAt(bed, Math.max(-t, bed.hopperBottom)) },
      { h: at(bed.hopperTop), r: R }, { h: roof, r: R },
    ];
  }
  const block = cyl(`${core.id}:reflector`, core.id, 'graphite', { ...bottom, z: bottom.z - t }, UP, length, R + t,
    { capBase: 'open', capEnd: 'open', cutaway: true });
  block.bore = bore;
  add(ctx, block, false);
}

/** The fuel a component holds, standing on the bottom of the barrel or tank at `floor`. */
function addCore(ctx: Ctx, core: CoreBarrelComponent, floor: Vec3): void {
  if (core.fuelForm !== 'pebbles' && !core.fuelRodCount && !core.actualFuelRodCount) return;
  if (core.activeFuelHeight === undefined) return;
  const { diameter, activeHeight } = coreCylinder(core);
  const bottom = { ...floor, z: floor.z + (core.coreBottomElevation ?? 0) };
  if (core.fuelForm === 'pebbles') return addPebbleBed(ctx, core, activeHeight, bottom, floor.z);
  addReflector(ctx, core, activeHeight, bottom);
  add(ctx, cyl(`${core.id}:fuel`, core.id, 'fuel', bottom, UP, activeHeight, diameter / 2, {
    color: { kind: 'fuel', componentId: core.id }, fill: coreFill(core, diameter / 2, activeHeight),
  }), false);
}

/**
 * A heat exchanger's tube bundle: the cylinder inside the shell the tubes
 * fill, and the pattern they make. `length` is the shell's along its axis.
 * Straight and U-tube bundles are on a triangular lattice that spreads the
 * tubes (two legs each for a U-tube) over the bundle's cross-section; a
 * helical bundle is the coil annulus and tube bank the physics uses.
 */
function hxBundle(hx: HeatExchangerComponent, shellRadius: number, length: number):
    { radius: number; length: number; dome: boolean; fill: Fill3D } {
  const hxType = hx.hxType || 'utube';
  const diameter = hx.tubeOD || 0.022;
  const count = hx.tubeCount;
  if (!(count > 0)) throw new Error(`[scene3d] ${hx.id}: tube count ${count}`);
  if (hxType === 'helical') {
    const bank = helicalTubeBank(hx);
    // Tube length over bundle height is 1 / sin(winding angle)
    const lambda = hxTubeLengthFactor(hx);
    const layers = (COIL_R_OUT - COIL_R_IN) * shellRadius / (bank.pitchRatio * diameter);
    const k = Math.max(1, Math.min(TUBE_ENLARGED, layers / COIL_LAYERS_LEAST));
    return {
      radius: COIL_R_OUT * shellRadius, length, dome: false,
      fill: {
        kind: 'coil', pitch: k * bank.pitchRatio * diameter, diameter: k * diameter,
        innerRadius: COIL_R_IN * shellRadius, rise: 1 / Math.sqrt(lambda * lambda - 1),
      },
    };
  }
  const radius = BUNDLE_RADIUS_FRACTION * shellRadius;
  const legs = hxType === 'utube' ? 2 * count : count;
  const k = Math.max(1, Math.min(TUBE_ENLARGED, Math.sqrt(legs / TUBES_LEAST)));
  const pitch = k * Math.sqrt(Math.PI * radius * radius / (legs * Math.sqrt(3) / 2));
  if (hxType === 'utube') {
    // The bends fill a 2:1 head whose crown is at the shell's own end
    const straight = length - radius / 2;
    if (!(straight > 0)) throw new Error(`[scene3d] ${hx.id}: a ${length} m shell is too short for the U-bends of a ${radius} m bundle`);
    return { radius, length: straight, dome: true, fill: { kind: 'rods', lattice: 'triangular', pitch, diameter: k * diameter, bendFrom: straight } };
  }
  return { radius, length, dome: false, fill: { kind: 'rods', lattice: 'triangular', pitch, diameter: k * diameter } };
}

function box(id: string, componentId: string, material: Material3D, center: Vec3, size: Vec3,
             o: { wall?: number; openBase?: boolean; color?: ColorSource3D; cutaway?: boolean; showsLevel?: boolean; solid?: boolean; basin?: boolean; skin?: boolean } = {}): BoxPart {
  const p: BoxPart = { id, componentId, material, shape: 'box', center, size };
  if (o.wall !== undefined) p.wall = o.wall;
  if (o.color) p.color = o.color;
  if (o.cutaway) p.cutaway = true;
  if (o.showsLevel) p.showsLevel = true;
  if (o.openBase) p.openBase = true;
  if (o.solid) p.solid = true;
  if (o.basin) p.basin = true;
  if (o.skin) p.skin = true;
  return p;
}

/**
 * The domes a vertical vessel of drawn height H and radius R can carry. The
 * contract's dome is a 2:1 ellipsoidal head R/2 deep standing outside the
 * cylinder's length, so each costs R/2 of the height. A vessel too squat
 * for its heads gets flat ends, with a loud error: the drawing would
 * otherwise stand taller than the vessel the physics has.
 */
function domedLength(c: PlantComponent, H: number, R: number, top: boolean, bottom: boolean): { length: number; top: boolean; bottom: boolean } {
  const n = (top ? 1 : 0) + (bottom ? 1 : 0);
  const length = H - n * R / 2;
  if (n > 0 && !(length > 0)) {
    console.error(`[scene3d] ${c.id}: drawn height ${H.toFixed(2)} m cannot hold ${n} head(s) of radius ` +
      `${R.toFixed(2)} m - drawn with flat ends`);
    return { length: H, top: false, bottom: false };
  }
  return { length, top, bottom };
}

// ---------------------------------------------------------------------------
// Components
// ---------------------------------------------------------------------------

/**
 * Absolute z of a component's base (a building's: its cavity floor).
 * Switchyards and warehouses are drawn from the ground plane up whatever
 * their elevation field says, as both other views draw them.
 */
function baseZ(ctx: Ctx, c: PlantComponent): number {
  const G = groundAt(ctx, c.position);
  return c.type === 'switchyard' || c.type === 'warehouse' ? G : G + getComponentElevation(c);
}

/** The height of the floor a component stands over: that of its room in a building, or the ground. */
function floorUnder(ctx: Ctx, c: PlantComponent): number {
  const G = groundAt(ctx, c.position), b = c.containedBy ? ctx.plant.components.get(c.containedBy) : undefined;
  if (b?.type !== 'building') return G;
  const base = groundAt(ctx, b.position), z = baseZ(ctx, c);
  const bottoms = buildingRooms({ elevation: buildingExtent(b).floor, height: b.height, floors: b.floors, floorThickness: b.floorThickness, label: b.label || b.id })
    .map(room => base + room.bottom).filter(bottom => bottom <= z + 1e-9);
  return bottoms.length ? Math.max(...bottoms) : G;
}

/**
 * A building: its rooms and the concrete between and round them, from the
 * same division the simulation makes (buildingRooms).
 *
 *  - `:shell<suffix>`, one per room: the walls round it over its own clear
 *    height, coloured by that room's own node and showing its own level. The
 *    stored width, length, diameter and height are the CLEAR cavity, so the
 *    walls stand outside it, as the 2.5D view draws them.
 *  - `:slab1..n` between rooms and `:roof` on top, full width: concrete,
 *    whatever the rooms hold. A floor given no thickness divides the rooms
 *    but has no concrete to draw.
 *  - a slab that has given way (slab-break.ts) is instead `:slab<n>-rim`, what
 *    of it is built into the walls, and `:slab<n>-torn<k>` with `-bars<k>`,
 *    the bent tongues left round the hole.
 *  - `:base`: under a cavity raised above grade, the concrete holding it up;
 *    under one sunk below grade, its basemat (buildScene3D opens the ground
 *    over it). At grade the ground itself is the floor.
 *
 * Everything but the base is cut away together: a building is drawn to show
 * what stands in it, and plants often put equipment inside one's footprint
 * without declaring it contained.
 */
function addBuilding(ctx: Ctx, b: BuildingComponent, G: number, broken: readonly BrokenSlab[]): void {
  const id = b.id;
  const { x, y } = b.position;
  const t = buildingWallThicknessM(b);
  const { floor, roof } = buildingExtent(b);
  const plan = buildingEnvelope(b);
  const slab = (part: string, bottom: number, thickness: number, cutaway: boolean, joint?: Part3D['joint']) => {
    const o = { cutaway, solid: cutaway };
    const p = add(ctx, plan.round
      ? cyl(`${id}:${part}`, id, 'concrete', { x, y, z: G + bottom }, UP, thickness, plan.w / 2, o)
      : box(`${id}:${part}`, id, 'concrete', { x, y, z: G + bottom + thickness / 2 }, { x: plan.w, y: plan.d, z: thickness }, o), true);
    if (joint) p.joint = joint;
    if (cutaway) p.building = true;
  };

  const rooms = buildingRooms({
    elevation: floor, height: b.height, floors: b.floors, floorThickness: b.floorThickness, label: b.label || id,
  });
  for (const room of rooms) {
    const partId = `${id}:shell${room.suffix}`;
    // One node per room, named as the factory names it; an undivided
    // building keeps its own
    const o = { wall: t, color: flowNode(room.suffix ? `${id}${room.suffix}` : nodeId(b)), cutaway: true, showsLevel: true };
    const walls = add(ctx, plan.round
      ? cyl(partId, id, 'concrete', { x, y, z: G + room.bottom }, UP, room.height, plan.w / 2, { ...o, capBase: 'open', capEnd: 'open' })
      : box(partId, id, 'concrete', { x, y, z: G + (room.bottom + room.top) / 2 }, { x: plan.w, y: plan.d, z: room.height },
        { ...o, openBase: true }), true);
    walls.joint = { below: t, above: t };
    walls.building = true;
    const torn = broken.find(s => s.buildingId === id && s.index === room.index);
    if (torn) addTornSlab(ctx, b, G, torn, plan, t, partId);
    else if (room.slabAbove && room.slabAbove.thickness > 0) {
      slab(`slab${room.index}`, room.top, room.slabAbove.thickness, true, { below: t, above: t });
    }
  }
  slab('roof', roof, t, true, { below: t });
  const rings = buildingRingsOf(b);
  for (let i = 1; i <= (rings?.count ?? 0); i++) {
    const { bay, depth, thickness } = rings!;
    add(ctx, cyl(`${id}:ring${i}`, id, 'steel', { x, y, z: G + floor + i * bay - thickness / 2 }, UP, thickness, plan.w / 2 + depth,
      { wall: depth, cutaway: true, capBase: 'open', capEnd: 'open' }), false).building = true;
  }
  // Whole under the walls: where they are cut away its top is in plain sight
  if (floor > 0) slab('base', 0, floor, false);
  else if (floor < 0) slab('base', floor - t, t, false);
}

/** What is left in place of a slab that has given way. */
function addTornSlab(ctx: Ctx, b: { id: string; position: { x: number; y: number } }, G: number, s: BrokenSlab,
                     plan: ReturnType<typeof buildingEnvelope>, t: number, roomBelow?: string): void {
  const id = b.id, { x, y } = b.position, thick = s.top - s.bottom;
  const o = { wall: t, cutaway: true };
  const rim = add(ctx, plan.round
    ? cyl(`${id}:slab${s.index}-rim`, id, 'concrete', { x, y, z: G + s.bottom }, UP, thick, plan.w / 2, { ...o, capBase: 'open', capEnd: 'open' })
    : box(`${id}:slab${s.index}-rim`, id, 'concrete', { x, y, z: G + (s.bottom + s.top) / 2 }, { x: plan.w, y: plan.d, z: thick }, { ...o, openBase: true }), true);
  rim.joint = roomBelow ? { below: t, above: t } : { below: t };
  if (roomBelow) {
    rim.building = true;
    rim.roomBelow = roomBelow;
  }
  // Each tongue stands in the cutaway or out of it as one piece
  const cut = { cutaway: true as const, cutawayWhole: true as const, cutawayCentre: { x, y } };
  const at = (p: Vec3, up = 0): Vec3 => ({ x: x + p.x, y: y + p.y, z: G + p.z + up });
  s.tongues.forEach(({ edges: [a, c], bars }, k) => {
    add(ctx, { id: `${id}:slab${s.index}-torn${k}`, componentId: id, material: 'concrete', shape: 'solids', ...cut,
      solids: [0, 1].map((i): Solid3D => {
        const ring = [a[i], c[i], c[i + 1], a[i + 1]];
        return { kind: 'block', lower: ring.map(p => at(p)) as [Vec3, Vec3, Vec3, Vec3], upper: ring.map(p => at(p, thick)) as [Vec3, Vec3, Vec3, Vec3] };
      }) }, false);
    add(ctx, { id: `${id}:slab${s.index}-bars${k}`, componentId: id, material: 'steel', shape: 'solids', ...cut,
      solids: bars.flatMap(line => line.slice(1).map((q, i): Solid3D => {
        const p = line[i], length = Math.hypot(q.x - p.x, q.y - p.y, q.z - p.z);
        return { kind: 'cylinder', base: at(p), axis: { x: (q.x - p.x) / length, y: (q.y - p.y) / length, z: (q.z - p.z) / length },
          length, radius: TORN_BAR_RADIUS, sides: 6 };
      })) }, false);
  });
}

/** Reinforcing bars sticking out of a torn slab are drawn this thick (m): about twice a real one, to be seen. */
const TORN_BAR_RADIUS = 0.04;

/** A building's outside plan size: the clear cavity plus the wall each side. */
function buildingEnvelope(b: BuildingComponent): { round: boolean; w: number; d: number } {
  const t = buildingWallThicknessM(b);
  if (b.shape === 'cylinder') {
    const D = (b.diameter || 40) + 2 * t;
    return { round: true, w: D, d: D };
  }
  return { round: false, w: (b.width || 40) + 2 * t, d: (b.length || 40) + 2 * t };
}

/** The turbine's drawn casing, from steam inlet (at = 0) to exhaust (1): outside radius as a share of the exhaust diameter. */
const TURBINE_PROFILE: ReadonlyArray<{ at: number; r: number }> = [
  { at: 0, r: 0.2 }, { at: 0.38, r: 0.24 },     // high-pressure casing
  { at: 0.46, r: 0.36 },                        // the step up
  { at: 0.86, r: 0.5 }, { at: 1, r: 0.5 },      // low-pressure casing, then the exhaust hood
];

/**
 * A turbine-generator lying along x: a stepped casing opened along the
 * shaft by the cutaway, the bladed rotor inside it, and the generator on
 * the shaft beyond the end it is coupled to (generatorEnd).
 *
 * The component gives the length (w), the exhaust diameter (h) and the way
 * the steam flows. The rest is proportion: the casing keeps to the outline
 * the other views draw (40% of the exhaust diameter at the inlet), and the
 * number of blade rows is only what reads well - `stages` counts the
 * steam path's lumps in the physics, not wheels. Bodies the pipes land on
 * are the casing sections themselves.
 */
function addTurbineGenerator(ctx: Ctx, t: TurbineGeneratorComponent, z0: number): void {
  const id = t.id;
  const { width: w, height: h } = getComponentSize(t);
  const sgn = t.orientation !== 'right-left' ? 1 : -1;
  const dir: Vec3 = { x: sgn, y: 0, z: 0 };
  const cy = t.position.y, zs = z0 + h / 2;
  const x0 = t.position.x - sgn * w / 2;
  /** s metres along the shaft from the inlet end, y across, z up from the shaft. */
  const at = (s: number, y = 0, z = 0): Vec3 => ({ x: x0 + sgn * s, y: cy + y, z: zs + z });
  const shaft = { point: at(0), axis: dir };
  const solids = (name: string, material: Material3D, list: Solid3D[], cut = false, spins = false) => {
    const p: Part3D = { id: `${id}:${name}`, componentId: id, material, shape: 'solids', solids: list };
    if (cut) { p.cutaway = true; p.cutawayShaft = shaft; }
    if (spins) p.spin = shaft;
    add(ctx, p, false);
  };
  const slab = (s0: number, s1: number, y: number, dy: number, zLo: number, zHi: number): Solid3D =>
    ({ kind: 'box', center: at((s0 + s1) / 2, y, (zLo + zHi) / 2), size: { x: s1 - s0, y: dy, z: zHi - zLo } });
  const drum = (s0: number, s1: number, radius: number, radiusEnd = radius): Solid3D =>
    ({ kind: 'cylinder', base: at(s0), axis: dir, length: s1 - s0, radius, radiusEnd });

  // Casing: one hollow section per step of the profile
  const wall = 0.03 * h;
  const prof = TURBINE_PROFILE.map(p => ({ s: p.at * w, r: p.r * h }));
  const last = prof.length - 2;
  const radiusAt = (s: number): number => {
    const k = Math.max(1, prof.findIndex(p => p.s >= s));
    const a = prof[k - 1], b = prof[k];
    return a.r + (b.r - a.r) * (s - a.s) / (b.s - a.s);
  };
  for (let k = 0; k <= last; k++) {
    const a = prof[k], b = prof[k + 1];
    const part = cyl(`${id}:casing${k === 0 ? '' : `-${k + 1}`}`, id, 'machinery', at(a.s), dir, b.s - a.s, a.r, {
      radiusEnd: b.r, wall, capBase: k === 0 ? 'flat' : 'open', capEnd: k === last && !ctx.axialExhausts.has(id) ? 'flat' : 'open',
      cutaway: true, color: flowNode(nodeId(t)),
    });
    part.cutawayShaft = shaft;
    // Neighbouring sections meet rim to rim: those faces are never seen
    part.joint = { ...(k > 0 ? { below: wall } : {}), ...(k < last ? { above: wall } : {}) };
    add(ctx, part, true);
  }
  // Ring flanges where the sections are bolted together
  const lip = 0.035 * h, ringT = 0.05 * h;
  prof.slice(1, -1).forEach((p, k) => {
    const s0 = p.s - ringT / 2;
    const r = Math.max(radiusAt(s0), radiusAt(s0 + ringT)) + lip;
    const inner = Math.min(radiusAt(s0), radiusAt(s0 + ringT)) - wall / 2;
    const ring = cyl(`${id}:flange-${k + 1}`, id, 'machinery', at(s0), dir, ringT, r,
      { wall: r - inner, capBase: 'open', capEnd: 'open', cutaway: true });
    ring.cutawayShaft = shaft;
    add(ctx, ring, false);
  });
  // The joint between the casing's halves, at shaft height, with its bolts
  const split: Solid3D[] = [];
  const ledge = 0.05 * h, plateT = 0.05 * h, bolt = 0.03 * h;
  for (const side of [1, -1]) {
    const inner = prof.map(p => at(p.s, side * (p.r - wall / 2), -plateT / 2));
    const outer = prof.map(p => at(p.s, side * (p.r + ledge), -plateT / 2));
    const loop = [...inner, ...outer.reverse()];
    // Counter-clockwise from above: out along the inner edge and back along the outer, on the side to the left of the shaft
    split.push({ kind: 'plate', outline: side * sgn > 0 ? loop : loop.reverse(), thickness: plateT });
    const n = Math.max(4, Math.round(w / (0.16 * h)));
    for (let i = 0; i < n; i++) {
      const s = (i + 0.5) / n * w;
      split.push({ kind: 'box', center: at(s, side * (radiusAt(s) + 0.55 * ledge), plateT / 2 + bolt / 2), size: { x: bolt, y: bolt, z: bolt } });
    }
  }
  solids('split', 'machinery', split, true);

  // Rotor: the shaft on to the generator, a drum in each casing, and its blade rows
  // The generator's own pieces are placed by u, metres beyond the end of the
  // casing it is coupled to. Coupled at the inlet, the shaft stops inside
  // the exhaust hood, whose end is then free for the duct
  const genR = h / 3;
  const atInlet = generatorSide(t) !== sgn;
  const beyond = (u: number): number => atInlet ? -u : w + u;
  const genDrum = (u0: number, u1: number, r: number): Solid3D =>
    atInlet ? drum(-u1, -u0, r) : drum(w + u0, w + u1, r);
  const genSlab = (u0: number, u1: number, y: number, dy: number, zLo: number, zHi: number): Solid3D =>
    atInlet ? slab(-u1, -u0, y, dy, zLo, zHi) : slab(w + u0, w + u1, y, dy, zLo, zHi);
  const genStart = 0.45 * genR, genEnd = 2 * genR;
  const clearance = 0.012 * h;
  const hpHub = 0.12 * h, lpHub = 0.17 * h;
  const rotor: Solid3D[] = [
    atInlet ? drum(-genStart, 0.93 * w, 0.06 * h) : drum(wall * 1.5, w + genStart, 0.06 * h),
    drum(0.03 * w, 0.4 * w, hpHub),
    drum(0.4 * w, 0.47 * w, hpHub, lpHub),
    drum(0.47 * w, 0.87 * w, lpHub),
  ];
  const rows = (from: number, to: number, n: number, hub: number, count: number) => {
    const pitch = (to - from) * w / n;
    for (let i = 0; i < n; i++) {
      const s = from * w + (i + 0.5) * pitch;
      const chord = 0.5 * pitch;
      const tip = Math.min(radiusAt(s - chord / 2), radiusAt(s + chord / 2)) - wall - clearance;
      rotor.push({ kind: 'blades', base: at(s), axis: dir, innerRadius: hub * 0.98, outerRadius: tip, chord,
        thickness: 0.22 * 2 * Math.PI * hub / count, stagger: sgn * 0.6, count });
    }
  };
  rows(0.05, 0.37, 9, hpHub, 44);
  rows(0.49, 0.85, 5, lpHub, 36);
  solids('rotor', 'steel', rotor, false, true);

  // What it stands on: a pedestal under the inlet end, a bearing between turbine and generator, feet under the exhaust
  const floor = z0 - zs;
  solids('pedestals', 'concrete', [
    slab(0.03 * w, 0.03 * w + 0.35 * h, 0, 0.34 * h, floor, -0.15 * h),
    genSlab(0.08 * genR, 0.38 * genR, 0, 0.7 * genR, floor, 0.1 * genR),
  ]);
  solids('feet', 'machinery', [1, -1].flatMap(side => [0.55, 0.88].map(f =>
    slab(f * w, f * w + 0.2 * h, side * 0.42 * h, 0.12 * h, floor, -0.1 * h))));

  // Generator: a ribbed frame on its base, cooler housing and terminals on top, exciter on the end
  const R = 0.86 * genR, body = genEnd - 0.3 * genR - genStart;
  const gen: Solid3D[] = [genDrum(genStart, genStart + body, R)];
  for (let i = 0; i < 6; i++) {
    const s = genStart + (i + 0.5) / 6 * body;
    gen.push(genDrum(s - 0.03 * genR, s + 0.03 * genR, R + 0.07 * genR));
  }
  gen.push(genSlab(genStart, genStart + body, 0, 1.5 * R, floor, -0.55 * R));
  gen.push(genSlab(genStart + 0.12 * body, genStart + 0.6 * body, 0, 0.9 * R, 0.6 * R, 1.2 * R));
  gen.push(genDrum(genStart + body, genEnd, 0.42 * R));
  solids('generator', 'electrical', gen);
  solids('terminals', 'steel', [-0.45, 0, 0.45].map(y => ({
    kind: 'cylinder', base: at(beyond(genStart + 0.8 * body), y * R, 0.7 * R), axis: UP, length: 0.75 * R, radius: 0.07 * R,
  } as Solid3D)));
}

function addComponent(ctx: Ctx, c: PlantComponent): void {
  const G = groundAt(ctx, c.position);
  const z0 = baseZ(ctx, c);
  const H = getComponentVisualHeight(c);
  const size = getComponentSize(c);
  const { x: cx, y: cy } = c.position;
  const id = c.id;

  switch (c.type) {
    case 'tank': {
      const tank = c as TankComponent;
      // A tank that IS a terrain water body is drawn by the terrain section
      // (addTerrainWater), which has already checked the body exists
      if (waterBodyOf(tank)) return;
      const ring = radiantRingOf(tank);
      if (ring) {
        // A bank of standpipes on a circle round its own position, as many
        // as the node's water would fill (components.ts renderStandpipeRing)
        const R = ring.diameter / 2;
        const bore = ring.hydraulicDiameter ?? ring.diameter;
        const od = bore + 2 * ring.thickness;
        const stored = (tank as { volume?: number }).volume;
        const volume = stored !== undefined ? stored : Math.PI * Math.pow(tank.width / 2, 2) * tank.height;
        const perTube = Math.PI / 4 * bore * bore * tank.height;
        const count = Math.max(1, Math.round(volume / perTube));
        // The ring stands round what it cools (a reactor vessel): the
        // cutaway opens it like any shell, a standpipe at a time
        for (let k = 0; k < count; k++) {
          const th = (2 * Math.PI * (k + 0.5)) / count;
          const tube = cyl(`${id}:tube${k}`, id, 'steel', { x: cx + R * Math.cos(th), y: cy + R * Math.sin(th), z: z0 },
            UP, H, od / 2, { color: flowNode(nodeId(c)), cutaway: true });
          tube.cutawayCentre = { x: cx, y: cy };
          tube.cutawayWhole = true;
          add(ctx, tube, false);
        }
        const headerH = 2.5 * od;
        for (const [k, zb] of [[0, z0], [1, z0 + H - headerH]] as const) {
          add(ctx, cyl(`${id}:header${k}`, id, 'steel', { x: cx, y: cy, z: zb }, UP, headerH, R + od / 2,
            { capBase: 'open', capEnd: 'open', wall: od, cutaway: true }), false);
        }
        // Nozzles stand on the ring's outer face / its header tops
        ctx.bodies.set(id, [cyl(`${id}:body`, id, 'steel', { x: cx, y: cy, z: z0 }, UP, H, R + od / 2)]);
        return;
      }
      add(ctx, cyl(`${id}:shell`, id, 'steel', { x: cx, y: cy, z: z0 }, UP, H, size.width / 2,
        { color: flowNode(nodeId(c)), cutaway: true, showsLevel: true }), true);
      return;
    }

    case 'iceCondenser': {
      // The ring in bays, each hidden whole while the cutaway faces it: the
      // plenum's floor and the frame under the baskets, and the baskets a
      // level at a time (fewer and fatter than there are)
      const { innerRadius, outerRadius } = iceCondenserSizes(c);
      const BAYS = 24, span = c.arc * Math.PI / 180, plenum = c.height - c.bedHeight, tall = c.bedHeight / ICE_LEVELS;
      const { at, diameter } = iceBasketPositions(c, 600);
      const bays = Array.from({ length: BAYS }, (): Array<{ x: number; y: number }> => []);
      for (const p of at) {
        const round = Math.atan2(p.x, p.y);          // from north
        bays[Math.min(BAYS - 1, Math.floor((round / span + 0.5) * BAYS))].push(p);
      }
      bays.forEach((baskets, b) => {
        const cut = { cutaway: true as const, cutawayWhole: true as const, cutawayCentre: { x: cx, y: cy } };
        const corner = (r: number, k: number, z: number): Vec3 => {
          const th = ((b + k) / BAYS - 0.5) * span;
          return { x: cx + r * Math.sin(th), y: cy + r * Math.cos(th), z: z0 + z };
        };
        const deck = (z: number, thick: number): Solid3D => {
          const ring = (h: number): [Vec3, Vec3, Vec3, Vec3] => [corner(innerRadius, 1, h), corner(outerRadius, 1, h), corner(outerRadius, 0, h), corner(innerRadius, 0, h)];
          return { kind: 'block', lower: ring(z), upper: ring(z + thick) };
        };
        add(ctx, { id: `${id}:bay${b}-frame`, componentId: id, material: 'steel', shape: 'solids', ...cut,
          solids: [deck(0, 0.2), deck(plenum - 0.2, 0.2)] }, false);
        if (!baskets.length) return;
        for (let k = 0; k < ICE_LEVELS; k++) {
          add(ctx, { id: `${id}:bay${b}-ice${k}`, componentId: id, material: 'steel', shape: 'solids', ...cut, color: { kind: 'ice', componentId: id, level: k },
            solids: baskets.map((p): Solid3D => ({ kind: 'cylinder', base: { x: cx + p.x, y: cy + p.y, z: z0 + plenum + k * tall }, axis: UP, length: tall, radius: diameter / 2, sides: 8 })) }, false);
        }
      });
      ctx.bodies.set(id, [cyl(`${id}:body`, id, 'steel', { x: cx, y: cy, z: z0 }, UP, H, innerRadius)]);
      return;
    }

    case 'jetPump': {
      // Bell, throat and diffuser of each, with its nozzle let into the bell
      const outline = jetPumpOutline(c), wall = 0.03 * c.throatDiameter, nozzles: Solid3D[] = [], bodies: CylinderPart[] = [];
      jetPumpPositions(c).forEach((p, k) => {
        const foot = { x: cx + p.x, y: cy + p.y, z: z0 };
        for (let i = 1; i < outline.length; i++) {
          const lo = outline[i - 1], hi = outline[i];
          add(ctx, cyl(`${id}:pump${k}-${i}`, id, 'steel', { ...foot, z: z0 + lo.z }, UP, hi.z - lo.z, lo.bore / 2,
            { radiusEnd: hi.bore / 2, capBase: 'open', capEnd: 'open', wall, color: flowNode(nodeId(c)) }), false);
        }
        nozzles.push({ kind: 'cylinder', base: { ...foot, z: z0 + H }, axis: { x: 0, y: 0, z: -1 }, length: H - outline[2].z,
          radius: Math.min(0.8 * c.nozzleDiameter, 0.4 * c.throatDiameter), radiusEnd: c.nozzleDiameter / 2 });
        bodies.push(cyl(`${id}:body${k}`, id, 'steel', foot, UP, H, c.outletDiameter / 2));
      });
      add(ctx, { id: `${id}:nozzles`, componentId: id, material: 'machinery', shape: 'solids', solids: nozzles }, false);
      ctx.bodies.set(id, bodies);
      return;
    }

    case 'separator': {
      // The barrels, standing in their bank. Each is whole but for a window
      // on its own axis halfway up, where the vanes that set the flow
      // spinning stand round their hub
      const r = c.barrelDiameter / 2, wall = 0.04 * r, hub = 0.3 * r, chord = 0.8 * r;
      const vanes: Solid3D[] = [];
      separatorBarrelPositions(c.units, c.barrelDiameter).forEach((p, k) => {
        const foot = { x: cx + p.x, y: cy + p.y, z: z0 };
        const mid = { ...foot, z: z0 + SWIRL_VANE_HEIGHT * H };
        const lo = Math.max(0, SWIRL_VANE_HEIGHT * H - chord), hi = Math.min(H, SWIRL_VANE_HEIGHT * H + chord);
        for (const [name, from, to] of [['foot', 0, lo], ['window', lo, hi], ['top', hi, H]] as const) {
          if (!(to > from)) continue;
          add(ctx, cyl(`${id}:barrel${k}-${name}`, id, 'steel', { ...foot, z: z0 + from }, UP, to - from, r,
            { capBase: 'open', capEnd: 'open', wall, color: flowNode(nodeId(c)), ...(name === 'window' ? { cutaway: true as const } : {}) }), false);
        }
        vanes.push(
          { kind: 'cylinder', base: { ...mid, z: mid.z - chord / 2 }, axis: UP, length: chord, radius: hub },
          { kind: 'cylinder', base: { ...mid, z: mid.z + chord / 2 }, axis: UP, length: hub, radius: hub, radiusEnd: 0.1 * hub },
          { kind: 'blades', base: mid, axis: UP, innerRadius: 0.95 * hub, outerRadius: r - wall, chord, thickness: 0.05 * r,
            stagger: c.vaneAngle * Math.PI / 180, count: 8 });
      });
      add(ctx, { id: `${id}:vanes`, componentId: id, material: 'machinery', shape: 'solids', solids: vanes }, false);
      // Nozzles stand on the bank as a whole
      ctx.bodies.set(id, [cyl(`${id}:body`, id, 'steel', { x: cx, y: cy, z: z0 }, UP, H, c.width / 2)]);
      return;
    }

    case 'vessel': {
      const v = c as VesselComponent;
      const R = size.width / 2;
      const d = domedLength(c, H, R, !!v.hasDome, !!v.hasBottom);
      add(ctx, cyl(`${id}:shell`, id, 'steel', { x: cx, y: cy, z: z0 + (d.bottom ? R / 2 : 0) }, UP, d.length, R, {
        capBase: d.bottom ? 'dome' : 'flat', capEnd: d.top ? 'dome' : 'flat',
        color: flowNode(nodeId(c)), cutaway: true, showsLevel: true,
      }), true);
      addCore(ctx, c as unknown as CoreBarrelComponent, { x: cx, y: cy, z: z0 });
      return;
    }

    case 'reactorVessel': {
      const rv = c as ReactorVesselComponent;
      const R = size.width / 2;
      const d = domedLength(c, H, R, true, true);
      const barrel = rv.coreBarrelId ? ctx.plant.components.get(rv.coreBarrelId) : undefined;
      const barrelDrawnApart = !!barrel && !(barrel as { isHydraulicOnly?: boolean }).isHydraulicOnly;
      add(ctx, cyl(`${id}:shell`, id, 'steel', { x: cx, y: cy, z: z0 + (d.bottom ? R / 2 : 0) }, UP, d.length, R, {
        capBase: d.bottom ? 'dome' : 'flat', capEnd: d.top ? 'dome' : 'flat',
        color: flowNode(nodeId(c)), cutaway: true, showsLevel: true,
      }), true);
      if (!barrelDrawnApart) {
        // No core-barrel component of its own to draw: the barrel the
        // vessel's own fields describe (reactor-geometry.ts)
        const ext = reactorBarrelExtent(rv);
        add(ctx, cyl(`${id}:barrel`, id, 'steel', { x: cx, y: cy, z: z0 + ext.bottom }, UP, ext.height,
          Math.max(rv.barrelDiameter, barrel ? barrelBore(barrel) : 0) / 2 + rv.barrelThickness,
          { capBase: 'open', capEnd: 'open', wall: rv.barrelThickness, cutaway: true,
            ...(barrel ? { color: flowNode(nodeId(barrel)), showsLevel: true } : {}) }), false);
        if (barrel) addCore(ctx, barrel as CoreBarrelComponent, { x: cx, y: cy, z: z0 + ext.bottom });
      }
      return;
    }

    case 'coreBarrel': {
      const cb = c as CoreBarrelComponent;
      const Ro = barrelBore(cb) / 2 + cb.thickness;
      add(ctx, cyl(`${id}:barrel`, id, 'steel', { x: cx, y: cy, z: z0 }, UP, H, Ro, {
        capBase: 'open', capEnd: 'open', wall: cb.thickness, color: flowNode(nodeId(c)), cutaway: true, showsLevel: true,
      }), false);
      addCore(ctx, cb, { x: cx, y: cy, z: z0 });
      ctx.bodies.set(id, [cyl(`${id}:body`, id, 'steel', { x: cx, y: cy, z: z0 }, UP, H, Ro)]);
      return;
    }

    case 'pump': {
      // components.ts renderPump, scale s = 1.3 x diameter; the drawing's
      // centre stands at half the visual height (2.2 s) above the base, and
      // its local y runs down: z = centre - y
      const s = ((c as { diameter?: number }).diameter || 0.3) * 1.3;
      // A pump hung inside a vessel (a circulator) has no floor under it for legs
      const holder = c.containedBy ? ctx.plant.components.get(c.containedBy) : undefined;
      addPieces(ctx, (c.type === 'pump' && c.pumpType === 'electromagnetic' ? equipment.electromagneticPump : equipment.pump)(id, { x: cx, y: cy, z: z0 + 1.1 * s }, s, flowNode(nodeId(c)), !holder || holder.type === 'building', (c as { orientation?: string }).orientation === 'right-left' ? -1 : 1));
      return;
    }

    case 'valve': {
      const v = c as ValveComponent;
      const d = v.diameter || 0.2;
      if (v.valveType === 'blowout') {
        // A blowout panel is an opening with a plate across it, not a valve
        // body: a sleeve through the wall, lying ALONG the bore, with the
        // plate as a disc across its throat. The bore direction is the
        // component's rotation, so the panel faces the way it is turned
        // (2.5D and grid draw the same piece from the front).
        const ax = { x: Math.cos(c.rotation), y: Math.sin(c.rotation), z: 0 };
        const zc = z0 + H / 2;
        // The sleeve spans the same length a valve body does, which is what
        // keeps the panel's own nozzles on its surface for the pipe runs
        const len = 1.5 * d * 1.15;
        const R = 0.9 * d;              // outside the bore by the sleeve's wall
        const plateT = 0.12 * d;
        const along = (t: number) => ({ x: cx - ax.x * t / 2, y: cy - ax.y * t / 2, z: zc });
        add(ctx, cyl(`${id}:sleeve`, id, 'steel', along(len), ax, len, R,
          { wall: R - d / 2, capBase: 'open', capEnd: 'open' }), true);
        // The plate itself. It stays drawn after the panel lets go: 3D
        // geometry is rebuilt from the design, not from live state (see
        // GEOMETRY_FIELDS), so what a blown panel shows is its node's
        // colour, the same way a valve body shows whether it is passing gas.
        add(ctx, cyl(`${id}:plate`, id, 'steel', along(plateT), ax, plateT, d / 2,
          { color: flowNode(nodeId(c)) }), true);
        return;
      }
      addPieces(ctx, equipment.valve(v, { x: cx, y: cy, z: z0 + H / 2 }, d, valveLines(ctx, v, d), flowNode(nodeId(c))));
      return;
    }

    case 'heatExchanger': {
      const hx = c as HeatExchangerComponent;
      const w = size.width, h = size.height;
      const hxType = hx.hxType || 'utube';
      const nb = hxBundleCount(hx);
      const tubeNode = (b: number) => b === 0 ? (hx.simNodeId || hxTubeNodeId(id, 0)) : hxTubeNodeId(id, b);
      const tubeColor = (bundle: number, end?: 'inlet' | 'outlet'): ColorSource3D =>
        ({ kind: 'flowNode', nodeId: tubeNode(bundle), tubes: { bundle, ...(end ? { end } : {}) } });
      const shellColor = flowNode(`${id}-shell`);
      const L = hx.plenumLength || 0;
      const horizontal = w > h;
      // The tubes, standing whole inside the cut shell. Bundles sharing a shell
      // are drawn as one cylinder of tubes divided evenly `across` it, each
      // share in its own bundle's colours and in line with that bundle's headers
      const addBundles = (base: Vec3, axis: Vec3, across: Vec3, shellR: number, len: number) => {
        let b: ReturnType<typeof hxBundle>;
        try {
          b = hxBundle(hx, shellR, len);
        } catch (e) {
          // A design the tubes do not fit (the simulation refuses it too): the shell is drawn empty
          console.error(`[scene3d] ${id}: tube bundle not drawn - ${(e as Error).message}`);
          return;
        }
        for (let i = 0; i < nb; i++) {
          const bundle = cyl(`${id}:bundle${i || ''}`, id, 'steel', base, axis, b.length, b.radius,
            { capEnd: b.dome ? 'dome' : 'flat', color: tubeColor(i), fill: b.fill });
          bundle.gapsShow = `${id}:shell`;
          if (nb > 1) bundle.slice = { across, from: shellR * (2 * i / nb - 1), to: shellR * (2 * (i + 1) / nb - 1) };
          add(ctx, bundle, false);
        }
      };
      if (!horizontal) {
        addBundles({ x: cx, y: cy, z: z0 }, UP, EAST, w / 2, h);
        // Upright shell; a U-tube's bend bulges out of the top
        add(ctx, cyl(`${id}:shell`, id, 'steel', { x: cx, y: cy, z: z0 }, UP, h, w / 2, {
          capEnd: hxType === 'utube' ? 'dome' : 'flat', color: shellColor, cutaway: true, showsLevel: true,
        }), true);
        if (L > 0) {
          const rp = w / 2 / nb;
          for (let b = 0; b < nb; b++) {
            const px = cx - w / 2 + (2 * b + 1) * rp;
            add(ctx, cyl(`${id}:plenum-bottom${b}`, id, 'steel', { x: px, y: cy, z: z0 - L }, UP, L, rp,
              { color: tubeColor(b, 'inlet') }), true);
            if (hxType !== 'utube') {
              add(ctx, cyl(`${id}:plenum-top${b}`, id, 'steel', { x: px, y: cy, z: z0 + h }, UP, L, rp,
                { color: tubeColor(b, 'outlet') }), true);
            }
          }
        }
      } else {
        const zAxis = z0 + h / 2;
        addBundles({ x: cx - w / 2, y: cy, z: zAxis }, EAST, { x: 0, y: 0, z: -1 }, h / 2, w);
        add(ctx, cyl(`${id}:shell`, id, 'steel', { x: cx - w / 2, y: cy, z: zAxis }, EAST, w, h / 2, {
          capEnd: hxType === 'utube' ? 'dome' : 'flat', color: shellColor, cutaway: true, showsLevel: true,
        }), true);
        if (L > 0) {
          const rp = h / 2 / nb;
          for (let b = 0; b < nb; b++) {
            const pz = z0 + h - (2 * b + 1) * rp;
            add(ctx, cyl(`${id}:plenum-west${b}`, id, 'steel', { x: cx - w / 2 - L, y: cy, z: pz }, EAST, L, rp,
              { color: tubeColor(b, 'inlet') }), true);
            if (hxType !== 'utube') {
              add(ctx, cyl(`${id}:plenum-east${b}`, id, 'steel', { x: cx + w / 2, y: cy, z: pz }, EAST, L, rp,
                { color: tubeColor(b, 'outlet') }), true);
            }
          }
        }
      }
      return;
    }

    case 'turbine-generator':
      addTurbineGenerator(ctx, c as TurbineGeneratorComponent, z0);
      return;

    case 'turbine-driven-pump': {
      const t = c as TurbineDrivenPumpComponent;
      const w = size.width, h = size.height;
      addPieces(ctx, equipment.turbineDrivenPump(t, w, h, z0, flowNode(nodeId(c)), flowNode(`${id}-pump`)));
      return;
    }

    case 'condenser': {
      const w = size.width, h = size.height;
      add(ctx, box(`${id}:shell`, id, 'steel', { x: cx, y: cy, z: z0 + h / 2 }, { x: w, y: Math.min(w, h), z: h },
        { color: flowNode(nodeId(c)), cutaway: true, showsLevel: true }), true);
      const deep = Math.min(w, h);
      addPieces(ctx, equipment.condenser(c as CondenserComponent, { x: cx - w / 2, y: cy - deep / 2, z: z0 }, { x: w, y: deep, z: h }, G));
      return;
    }

    case 'controller':
    case 'bus':
    case 'transformer':
    case 'breaker':
    case 'battery':
    case 'diesel-generator': {
      // Front-view drawings with no plan depth of their own: as deep as the
      // footprint the grid gives them (the smaller drawn dimension)
      const w = size.width, h = size.height, depth = Math.min(w, h);
      addPieces(ctx, equipment.electrical(c, { x: cx - w / 2, y: cy - depth / 2, z: z0 }, w, depth, h));
      return;
    }

    case 'recombiner':
      addPieces(ctx, equipment.recombiners(c, { x: cx, y: cy, z: z0 }, floorUnder(ctx, c), { kind: 'solidNode', nodeId: catalystNodeId(id) }));
      return;

    case 'switchyard': {
      // Plan-native: width x depth on the ground
      const w = size.width, d = size.height;
      add(ctx, box(`${id}:slab`, id, 'concrete', { x: cx, y: cy, z: G + 0.1 }, { x: w, y: d, z: 0.2 }), true);
      addPieces(ctx, equipment.switchyard(c as SwitchyardComponent, w, d, G + 0.2));
      return;
    }

    case 'warehouse': {
      // Plan-native: width x depth, as tall as getComponentVisualHeight says
      const w = size.width, d = size.height;
      for (const p of supplyYard(c as WarehouseComponent, { x: cx, y: cy, z: G }, w, d, H)) add(ctx, p, p.id === `${id}:shed`);
      return;
    }

    case 'building':
      addBuilding(ctx, c as BuildingComponent, G, ctx.broken ?? []);
      return;

    case 'crossVessel': {
      const cv = c as CrossVesselComponent;
      const L = cv.length || 3;
      const R = (cv.outerDiameter || 1) / 2;
      const a = cv.orientation === 'angled' ? (cv.angle ?? 0) * Math.PI / 180 : 0;
      const axis: Vec3 = { x: Math.cos(a), y: 0, z: Math.sin(a) };
      const centre = { x: cx, y: cy, z: z0 + R };
      const base = { x: centre.x - axis.x * L / 2, y: centre.y, z: centre.z - axis.z * L / 2 };
      add(ctx, cyl(`${id}:shell`, id, 'steel', base, axis, L, R,
        { color: flowNode(`${id}-annulus`), cutaway: true }), true);
      add(ctx, cyl(`${id}:inner`, id, 'steel', base, axis, L, cv.innerDiameter / 2 + cv.innerWallThickness,
        { color: flowNode(`${id}-inner`) }), false);
      return;
    }

    case 'pool': {
      // Concrete box sunk to its depth, under a slab if it has a cover; the water standing in it
      // at its fill level; the racks on the floor where the model puts them
      const p = c as PoolComponent;
      const side = p.side || 12, D = p.depth || 12, t = p.wallThickness || 1.5;
      const under = `${id}:water`;
      add(ctx, box(`${id}:walls`, id, 'concrete', { x: cx, y: cy, z: z0 + D / 2 }, { x: side, y: side, z: D }, { wall: t, cutaway: true, basin: true }), true).under = under;
      const inner = side - 2 * t;
      const floor = z0 + t;
      const z1 = z0 + D, over = floor + p.rackBottomElevation + p.rackHeight, cover = p.coverThickness ?? 0, clear = side - 2 * t;
      if (z1 > over) {
        // The face of the walls over the fuel, as hot as the fuel has made it
        add(ctx, { ...box(`${id}:lining`, id, 'concrete', { x: cx, y: cy, z: (over + z1 - LINING_M) / 2 }, { x: clear - 0.002, y: clear - 0.002, z: z1 - over - LINING_M },
          { wall: LINING_M, openBase: true, skin: true, cutaway: true, color: { kind: 'solidNode', nodeId: poolWallId(id) } }), under }, false);
      }
      const fallen = ctx.broken?.find(s => s.buildingId === id);
      if (fallen) {
        addTornSlab(ctx, p, G, fallen, { round: false, w: side, d: side }, t);
        ctx.parts.find(q => q.id === `${id}:walls`)!.joint = { above: t };
      } else if (cover > 0) {
        add(ctx, box(`${id}:cover`, id, 'concrete', { x: cx, y: cy, z: z1 + cover / 2 }, { x: side, y: side, z: cover }, { cutaway: true, solid: true }), false).joint = { below: t };
        ctx.parts.find(q => q.id === `${id}:walls`)!.joint = { above: t };
        add(ctx, { ...box(`${id}:soffit`, id, 'concrete', { x: cx, y: cy, z: z1 - LINING_M / 2 }, { x: clear - 0.002, y: clear - 0.002, z: LINING_M },
          { cutaway: true, solid: true, skin: true, color: { kind: 'solidNode', nodeId: poolCoverId(id) } }), under }, false);
      }
      const zw = floor + (p.fillLevel ?? 0) * (D - t);
      // Laid at the design fill level; the live level moves it (levelRange)
      add(ctx, {
        id: under, componentId: id, material: 'water', shape: 'surface', opacity: POOL_WATER_OPACITY, color: flowNode(nodeId(c)),
        outline: square(cx, cy, inner / 2, zw), levelRange: { bottom: floor, top: z0 + D },
      } as SurfacePart, false);
      for (const part of fuelRacks(p, { x: cx, y: cy, z: floor }, inner)) add(ctx, { ...part, under }, false);
      return;
    }

    case 'pipe': {
      const pipe = c as PipeComponent;
      const path = pipeComponentPath(ctx, pipe);
      // A defuel chute is full of pebbles, so it is their colour its open side shows
      const core = coreOfChute(pipe, ctx.plant.connections, ctx.plant.components) as CoreBarrelComponent | undefined;
      if (path.length < 2) {
        console.error(`[scene3d] pipe ${id} has a zero-length run - nothing to draw`);
        return;
      }
      add(ctx, {
        id: `${id}:run`, componentId: id, material: 'steel', shape: 'tube', path: easeJogs(path, (pipe.diameter || 0.3) / 2 + pipeWall(pipe)),
        radius: (pipe.diameter || 0.3) / 2 + pipeWall(pipe), wall: pipeWall(pipe), color: core ? { kind: 'fuel', componentId: core.id } : flowNode(nodeId(c)),
      } as TubePart, true);
      if (core?.activeFuelHeight !== undefined) {
        // The pebbles standing in it, seen where the pipe is cut open
        const fill = coreFill(core, coreCylinder(core).diameter / 2, core.activeFuelHeight);
        const upward = path[path.length - 1].z > path[0].z;
        const legs: PebbleBed3D['pipes'][number]['legs'] = [];
        for (let i = 1; i < path.length; i++) {
          const a = path[i - 1], b = path[i], L = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
          add(ctx, cyl(`${id}:pebbles${i}`, id, 'fuel', a, { x: (b.x - a.x) / L, y: (b.y - a.y) / L, z: (b.z - a.z) / L }, L,
            0.98 * pipe.diameter / 2, { color: { kind: 'fuel', componentId: core.id }, fill }), false);
          legs.push({ partId: `${id}:pebbles${i}`, baseIsLower: upward });
        }
        ctx.chutes.push({ coreId: core.id, pipeId: id, nodeId: nodeId(c), volume: chuteVolume(pipe), legs: upward ? legs : legs.reverse() });
      }
      return;
    }

    default:
      throw new Error(`[scene3d] no 3D shape for component type '${(c as { type: string }).type}' (${(c as { id: string }).id})`);
  }
}

function square(cx: number, cy: number, half: number, z: number): Vec3[] {
  return [
    { x: cx - half, y: cy - half, z }, { x: cx + half, y: cy - half, z },
    { x: cx + half, y: cy + half, z }, { x: cx - half, y: cy + half, z },
  ];
}

/** The plan route a pipe component is drawn along: the grid's laned route, else its own. */
let currentRuns: Map<Connection | PipeComponent, Point[]> = new Map();
let currentEnds: Map<Connection, RunEnds> = new Map();

function pipeComponentPath(ctx: Ctx, pipe: PipeComponent): Vec3[] {
  const plan = currentRuns.get(pipe) ?? pipeRoute(pipe);
  const startZ = pipe.elevation ?? 0;
  const rel = slopeRoute(plan, startZ, pipe.endElevation ?? startZ);
  return rel.map(p => ({ x: p.x, y: p.y, z: p.z + groundAt(ctx, p) }));
}

/** The skin of a pool's concrete that is drawn at the temperature of its face (m). */
const LINING_M = 0.03;

/** A pool's own surface hides this much of what is under it; the depth of water does the rest (water.ts installImmersion). */
const POOL_WATER_OPACITY = 0.2;

/**
 * Terrain water bodies as level surfaces. The water is drawn as the
 * rectangle round its basin's cells at the body's declared surface: where
 * the ground inside that rectangle stands higher than the water, the ground
 * covers it, so the visible shoreline is the true waterline. A side where
 * there is water at the very edge of the map is open sea. A tank that IS
 * the body (TankComponent.waterBody) colours it from its node.
 */
function addTerrainWater(ctx: Ctx): void {
  const components = Array.from(ctx.plant.components.values());
  const claimed = new Map<string, PlantComponent>();
  for (const c of components) {
    const body = waterBodyOf(c as never);
    if (!body) continue;
    if (!ctx.spec?.waters?.some(w => w.id === body)) {
      throw new Error(`[scene3d] tank ${c.id} is drawn as terrain water body '${body}', but the plant's terrain has no such body`);
    }
    claimed.set(body, c);
  }
  const spec = ctx.spec;
  if (!spec?.waters?.length) return;
  const model = buildTerrainModel(spec);
  const half = spec.cellSize / 2;
  for (const basin of model.basins) {
    if (!basin.water) continue;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const open: NonNullable<SurfacePart['openSides']> = {};
    for (const cell of basin.cells) {
      const p = terrainCellCenter(spec, cell);
      if (spec.heights[cell] < basin.water.surface) {
        const col = cell % spec.cols, row = Math.floor(cell / spec.cols);
        if (col === 0) open.west = true;
        if (col === spec.cols - 1) open.east = true;
        if (row === 0) open.south = true;
        if (row === spec.rows - 1) open.north = true;
      }
      x0 = Math.min(x0, p.x - half); x1 = Math.max(x1, p.x + half);
      y0 = Math.min(y0, p.y - half); y1 = Math.max(y1, p.y + half);
    }
    const z = basin.water.surface;
    const owner = claimed.get(basin.water.id);
    const part: SurfacePart = {
      id: `water:${basin.water.id}`, material: 'water', shape: 'surface', waterBody: basin.water.id,
      outline: [{ x: x0, y: y0, z }, { x: x1, y: y0, z }, { x: x1, y: y1, z }, { x: x0, y: y1, z }],
    };
    if (Object.keys(open).length > 0) part.openSides = open;
    if (owner) {
      part.componentId = owner.id;
      part.color = flowNode(nodeId(owner));
    }
    add(ctx, part, false);
  }
}

/** Clear space round what stands in a pit, and the pit's lining and kerb (m). */
const PIT_CLEAR_M = 0.8, PIT_WALL_M = 0.25, PIT_KERB_M = 0.12;

/**
 * Pits: what stands on the ground outdoors but below it (a condensate pump
 * set low to keep its suction flooded) stands in a concrete-lined pit, open
 * to the sky. Things whose pits would run into one another share one.
 * Inside a building's basement the basement is the hole.
 */
function addPits(ctx: Ctx, components: PlantComponent[]): Array<GroundHole3D & { floor: number }> {
  const buildings = components.filter(c => c.type === 'building') as BuildingComponent[];
  let pits: Array<{ ids: string[]; x0: number; y0: number; x1: number; y1: number; floor: number; grade: number }> = [];
  for (const [id, f] of foundationsFor(ctx.plant, components)) {
    const c = ctx.plant.components.get(id)!;
    if (!f.onGround || !(f.top < 0) || buildingFloorUnder(buildings, c.position.x, c.position.y, f.top) > -Infinity) continue;
    const m = PIT_CLEAR_M + PIT_WALL_M, G = groundAt(ctx, c.position);
    let pit = { ids: [id], x0: f.rect.x0 - m, y0: f.rect.y0 - m, x1: f.rect.x1 + m, y1: f.rect.y1 + m, floor: G + f.top, grade: G };
    for (let hit; (hit = pits.find(q => q.x0 < pit.x1 && q.x1 > pit.x0 && q.y0 < pit.y1 && q.y1 > pit.y0));) {
      const q = hit;
      pits = pits.filter(p => p !== q);
      pit = { ids: [...q.ids, ...pit.ids], x0: Math.min(q.x0, pit.x0), y0: Math.min(q.y0, pit.y0), x1: Math.max(q.x1, pit.x1), y1: Math.max(q.y1, pit.y1),
        floor: Math.min(q.floor, pit.floor), grade: Math.max(q.grade, pit.grade) };
    }
    pits.push(pit);
  }
  for (const p of pits) {
    const t = PIT_WALL_M, top = p.grade + PIT_KERB_M, low = p.floor - t;
    const block = (x0: number, x1: number, y0: number, y1: number, z0: number, z1: number): Solid3D =>
      ({ kind: 'box', center: { x: (x0 + x1) / 2, y: (y0 + y1) / 2, z: (z0 + z1) / 2 }, size: { x: x1 - x0, y: y1 - y0, z: z1 - z0 } });
    add(ctx, { id: `pit:${p.ids.join('+')}`, componentId: p.ids[0], material: 'concrete', shape: 'solids', solids: [
      block(p.x0, p.x1, p.y0, p.y1, low, p.floor),
      block(p.x0, p.x0 + t, p.y0, p.y1, low, top), block(p.x1 - t, p.x1, p.y0, p.y1, low, top),
      block(p.x0, p.x1, p.y0, p.y0 + t, low, top), block(p.x0, p.x1, p.y1 - t, p.y1, low, top),
    ] }, false);
  }
  return pits.map(({ x0, y0, x1, y1, floor }) => ({ x0, y0, x1, y1, floor }));
}

/** A shell's own water stands round what it holds that has fluid of its own (types.ts levelAround). */
function keepLevelsOut(ctx: Ctx): void {
  const shells = ctx.parts.filter((p): p is CylinderPart => p.shape === 'cylinder' && !!p.showsLevel && Math.abs(p.axis.z) === 1);
  for (const shell of shells) {
    const within = shells.filter(p => p !== shell && (p.componentId === shell.componentId ? p.id.endsWith(':barrel')
      : ctx.plant.components.get(p.componentId!)?.containedBy === shell.componentId));
    if (within.length === 0) continue;
    shell.levelAround = within.map(p => ({ x: p.base.x, y: p.base.y, radius: p.radius,
      bottom: Math.min(p.base.z, p.base.z + p.axis.z * p.length), top: Math.max(p.base.z, p.base.z + p.axis.z * p.length) }));
  }
}

/** A tank's floor is drawn this far over its pad: two faces in one plane flicker through each other. */
const PAD_CLEARANCE_M = 0.02;

function addPads(ctx: Ctx, components: PlantComponent[]): void {
  for (const [id, f] of foundationsFor(ctx.plant, components)) {
    if (!f.onGround || f.top < 0) continue;   // (sunk in the ground: its pit has a floor)
    const c = ctx.plant.components.get(id)!;
    const G = groundAt(ctx, c.position);
    const m = padMargin(f.rect);
    // What stands at grade is set into its pad, but by no more than a tenth
    // of its height: a small valve is not buried in it
    const rise = Math.min(PAD_THICKNESS_M, f.top + 0.1 * getComponentVisualHeight(c));
    add(ctx, box(`pad:${id}`, id, 'concrete',
      { x: (f.rect.x0 + f.rect.x1) / 2, y: (f.rect.y0 + f.rect.y1) / 2, z: G + rise / 2 },
      { x: f.rect.x1 - f.rect.x0 + 2 * m, y: f.rect.y1 - f.rect.y0 + 2 * m, z: rise }), false);
    // A flat-bottomed shell set into its pad is seen to have its floor on top of it
    for (const p of ctx.bodies.get(id) ?? []) {
      if (p.shape !== 'cylinder' || !p.cutaway || !p.showsLevel || p.axis.z !== 1 || (p.capBase ?? 'flat') !== 'flat') continue;
      const lift = G + rise + PAD_CLEARANCE_M - p.base.z;
      if (lift > 0 && lift < p.length) p.floorAt = lift;
    }
  }
}

// ---------------------------------------------------------------------------
// Nozzles
// ---------------------------------------------------------------------------

/** How a nozzle leaves its component: through a plan side, or up/down out of a head. */
type Leave = { side: Side } | { vertical: 'up' | 'down' };

/**
 * Where a connection meets a component, in absolute coordinates, and the
 * ground the component stands on (the run's end vertex rides with it).
 *
 * A pipe's nozzle is its run's end. Anything else: a ray from inside the
 * component's body - its axis at the connection's drawn elevation (a valve's:
 * its centreline) for a side nozzle (offset by the port's lateral position for a north/south one), or
 * from the middle of its height at the nozzle's plan point for a head nozzle
 * - out through the body's surface; the nozzle is where it leaves.
 */
function nozzle(ctx: Ctx, conn: Connection, end: 'from' | 'to', c: PlantComponent, port: Port, leave: Leave,
                planPoint: Point | null): { p: Vec3; ground: number } {
  // An inline valve's nozzles are on its own centreline, whatever height the
  // line was stored at (a preset's valve lines are stored at its base)
  const elev = c.type === 'valve' ? getComponentVisualHeight(c) / 2 : connectionDrawElevation(conn, end, ctx.plant.components);
  if (c.type === 'pipe') {
    const pipe = c as PipeComponent;
    const run = pipeComponentPath(ctx, pipe);
    const atEnd = port.position.x > pipe.length / 2;
    const q = atEnd ? run[run.length - 1] : run[0];
    const ground = groundAt(ctx, q);
    const endElev = atEnd && pipe.endElevation !== undefined ? pipe.endElevation : (pipe.elevation ?? 0);
    // End to end: the line joins the pipe on its centreline, wherever in the bore the physics draws from
    return { p: { x: q.x, y: q.y, z: ground + endElev }, ground };
  }
  const ground = groundAt(ctx, c.position);
  const z0 = baseZ(ctx, c);
  const body = ctx.bodies.get(c.id);
  if (!body || body.length === 0) {
    // Nothing solid to stand on (a water body): the nozzle is its plan anchor at the connection's height
    const q = planPoint ?? c.position;
    return { p: { x: q.x, y: q.y, z: z0 + elev }, ground };
  }
  let origin: Vec3, dir: Vec3;
  if ('vertical' in leave) {
    const q = planPoint ?? { x: c.position.x + port.position.x, y: c.position.y };
    origin = { x: q.x, y: q.y, z: z0 + getComponentVisualHeight(c) / 2 };
    dir = { x: 0, y: 0, z: leave.vertical === 'up' ? 1 : -1 };
  } else {
    const v = sideVector(leave.side);
    // A north/south nozzle keeps its lateral place on the front view - except
    // on a valve, which is turned in plan to suit its piping, so its ports'
    // front-view offsets run along whichever side its line leaves by
    const lateral = (leave.side === 'N' || leave.side === 'S') && c.type !== 'valve' ? port.position.x : 0;
    origin = { x: c.position.x + lateral, y: c.position.y, z: z0 + elev };
    dir = { x: v.x, y: v.y, z: 0 };
  }
  let tMax = exitThrough(body, origin, dir);
  if (tMax === -Infinity && !('vertical' in leave)) {
    // A side nozzle whose stored elevation lies above or below the drawn
    // body at that line (a turbine inlet at grade): the
    // nozzle meets the body at the nearest height the body has there (a
    // drawing choice only: the physics keeps the stored elevation). "There"
    // is under the port as the front view places it - an east/west nozzle
    // stands at its lateral offset (a turbine's inlet at the inlet end) -
    // or, when that is off the body, on the line the ray was cast along.
    const far = 1e4;
    const lines: Point[] = [];
    if (dir.x !== 0) lines.push({ x: c.position.x + dir.x * Math.abs(port.position.x) * 0.999, y: c.position.y });
    lines.push({ x: origin.x, y: origin.y });
    for (const q of lines) {
      const up = exitThrough(body, { x: q.x, y: q.y, z: origin.z - far }, UP);
      const down = exitThrough(body, { x: q.x, y: q.y, z: origin.z + far }, { x: 0, y: 0, z: -1 });
      if (up === -Infinity || down === -Infinity) continue;
      const zhi = origin.z - far + up, zlo = origin.z + far - down;
      const inset = 0.02 * (zhi - zlo);
      const moved = { ...origin, z: origin.z < zlo ? zlo + inset : zhi - inset };
      const t = exitThrough(body, moved, dir);
      if (t > -Infinity) { origin = moved; tMax = t; break; }
    }
  }
  if (tMax === -Infinity && 'vertical' in leave) {
    // A line into a bank of upright bodies (jet pumps) that comes down in the
    // gap between two of them joins the nearest
    const upright = body.filter((b): b is CylinderPart => b.shape === 'cylinder' && Math.abs(b.axis.z) > 0.999);
    if (upright.length > 1) {
      const off = (b: CylinderPart) => Math.hypot(b.base.x - origin.x, b.base.y - origin.y);
      const near = upright.reduce((a, b) => off(b) < off(a) ? b : a);
      origin = { ...origin, x: near.base.x, y: near.base.y };
      tMax = exitThrough([near], origin, dir);
    }
  }
  if (tMax === -Infinity) {
    // The ray never meets the body: the connection's elevation is outside
    // the drawn component (or the nozzle's plan point is off its head).
    // Draw the nozzle at the footprint edge so the run still lands
    // somewhere visible, and say so.
    warnOnce(`${c.id}:${port.id}`, `[scene3d] nozzle ${c.id}:${port.id} does not meet the drawn component ` +
      `(connection elevation ${elev.toFixed(2)} m, drawn height ${getComponentVisualHeight(c).toFixed(2)} m) - ` +
      `placed on the footprint edge`);
    const r = footprintRect(c.position, componentFootprint(c));
    const half = Math.abs(dir.x) > 0 ? (r.x1 - r.x0) / 2 : Math.abs(dir.y) > 0 ? (r.y1 - r.y0) / 2 : 0;
    tMax = 'vertical' in leave ? getComponentVisualHeight(c) / 2 : half;
  }
  return { p: { x: origin.x + dir.x * tMax, y: origin.y + dir.y * tMax, z: origin.z + dir.z * tMax }, ground };
}

/** Exit parameter of a ray through the union of a body's parts (-Infinity: it misses them all). */
function exitThrough(body: Part3D[], o: Vec3, d: Vec3): number {
  let tMax = -Infinity;
  for (const part of body) {
    const t = rayExit(part, o, d);
    if (t !== null && t > tMax) tMax = t;
  }
  return tMax;
}

const warned = new Set<string>();
function warnOnce(key: string, msg: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  console.error(msg);
}

/** How a nozzle with a plan anchor leaves; without one (inside a section view) the way toward `toward`. */
function leaveOf(c: PlantComponent, portId: string, anchor: PortAnchor | null, toward: Point | null): Leave {
  if (anchor) return anchor.vertical ? { vertical: anchor.vertical } : { side: anchor.side };
  const vertical = verticalNozzle(c, portId);
  if (vertical) return { vertical };
  if (toward) {
    const dx = toward.x - c.position.x, dy = toward.y - c.position.y;
    if (Math.abs(dx) > 1e-9 || Math.abs(dy) > 1e-9) {
      // canvas.ts leaveAxis: the axis whose footprint edge the point is nearer, relative to the footprint's half extents
      const r = footprintRect(c.position, componentFootprint(c));
      const nx = Math.abs(dx) / ((r.x1 - r.x0) / 2);
      const ny = Math.abs(dy) / ((r.y1 - r.y0) / 2);
      return { side: nx >= ny ? (dx >= 0 ? 'E' : 'W') : (dy >= 0 ? 'N' : 'S') };
    }
  }
  const port = c.ports.find(p => p.id === portId)!;
  return { side: portSide(port, getComponentSize(c)) };
}

/**
 * Exit parameter of the ray o + t d (d unit) from a part treated as solid,
 * or null when it misses. The largest t >= 0 at which the ray crosses the
 * part's surface.
 */
function rayExit(part: Part3D, o: Vec3, d: Vec3): number | null {
  if (part.shape === 'box') {
    const yaw = part.yaw ?? 0;
    const cs = Math.cos(-yaw), sn = Math.sin(-yaw);
    const px = o.x - part.center.x, py = o.y - part.center.y, pz = o.z - part.center.z;
    const lo = [cs * px - sn * py, sn * px + cs * py, pz];
    const ld = [cs * d.x - sn * d.y, sn * d.x + cs * d.y, d.z];
    const half = [part.size.x / 2, part.size.y / 2, part.size.z / 2];
    let t0 = -Infinity, t1 = Infinity;
    for (let i = 0; i < 3; i++) {
      if (Math.abs(ld[i]) < 1e-12) {
        if (Math.abs(lo[i]) > half[i]) return null;
        continue;
      }
      const a = (-half[i] - lo[i]) / ld[i], b = (half[i] - lo[i]) / ld[i];
      t0 = Math.max(t0, Math.min(a, b));
      t1 = Math.min(t1, Math.max(a, b));
    }
    return t0 <= t1 && t1 >= 0 ? t1 : null;
  }
  if (part.shape !== 'cylinder') return null;
  const u = part.axis;
  const [e1, e2] = perpendiculars(u);
  const p = { x: o.x - part.base.x, y: o.y - part.base.y, z: o.z - part.base.z };
  const ox = dot(p, e1), oy = dot(p, e2), os = dot(p, u);
  const dx = dot(d, e1), dy = dot(d, e2), ds = dot(d, u);
  const L = part.length, r0 = part.radius, r1 = part.radiusEnd ?? part.radius;
  const k = (r1 - r0) / L;
  let best = -Infinity;
  const take = (t: number) => { if (t >= -1e-9 && t > best) best = t; };
  // Lateral surface (cone when r1 != r0)
  {
    const A = dx * dx + dy * dy - k * k * ds * ds;
    const B = 2 * (ox * dx + oy * dy - k * ds * (r0 + k * os));
    const C = ox * ox + oy * oy - (r0 + k * os) * (r0 + k * os);
    for (const t of quadRoots(A, B, C)) {
      const s = os + ds * t;
      if (s >= 0 && s <= L) take(t);
    }
  }
  // Ends: a flat disc, or a 2:1 head standing outside the length
  const endAt = (sEnd: number, r: number, cap: 'flat' | 'dome' | 'open' | undefined, outward: number) => {
    if (cap === 'dome') {
      const h = r / 2;
      const A = (dx * dx + dy * dy) / (r * r) + (ds * ds) / (h * h);
      const B = 2 * ((ox * dx + oy * dy) / (r * r) + ((os - sEnd) * ds) / (h * h));
      const C = (ox * ox + oy * oy) / (r * r) + ((os - sEnd) * (os - sEnd)) / (h * h) - 1;
      for (const t of quadRoots(A, B, C)) {
        if ((os + ds * t - sEnd) * outward >= 0) take(t);
      }
    } else if (Math.abs(ds) > 1e-12) {
      const t = (sEnd - os) / ds;
      const x = ox + dx * t, y = oy + dy * t;
      if (x * x + y * y <= r * r) take(t);
    }
  };
  endAt(0, r0, part.capBase, -1);
  endAt(L, r1, part.capEnd, 1);
  return best > -Infinity ? best : null;
}

function quadRoots(A: number, B: number, C: number): number[] {
  if (Math.abs(A) < 1e-14) return Math.abs(B) < 1e-14 ? [] : [-C / B];
  const disc = B * B - 4 * A * C;
  if (disc < 0) return [];
  const sq = Math.sqrt(disc);
  return [(-B - sq) / (2 * A), (-B + sq) / (2 * A)];
}

/** The point `t` metres from `p` along the unit vector `d`. */
function at3(p: Vec3, d: Vec3, t: number): Vec3 {
  return { x: p.x + d.x * t, y: p.y + d.y * t, z: p.z + d.z * t };
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return { x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x };
}

function dot(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

/** Two unit vectors perpendicular to unit `u` and to each other. */
export function perpendiculars(u: Vec3): [Vec3, Vec3] {
  const ref = Math.abs(u.z) < 0.9 ? { x: 0, y: 0, z: 1 } : { x: 1, y: 0, z: 0 };
  let e1 = { x: u.y * ref.z - u.z * ref.y, y: u.z * ref.x - u.x * ref.z, z: u.x * ref.y - u.y * ref.x };
  const n = Math.hypot(e1.x, e1.y, e1.z);
  e1 = { x: e1.x / n, y: e1.y / n, z: e1.z / n };
  const e2 = { x: u.y * e1.z - u.z * e1.y, y: u.z * e1.x - u.x * e1.z, z: u.x * e1.y - u.y * e1.x };
  return [e1, e2];
}

// ---------------------------------------------------------------------------
// Connections
// ---------------------------------------------------------------------------

export function connectionKey(conn: Connection): string {
  return `${conn.fromComponentId}:${conn.fromPortId}>${conn.toComponentId}:${conn.toPortId}`;
}

function isCrossVesselTargetPair(a: PlantComponent, b: PlantComponent): boolean {
  const cv = a.type === 'crossVessel' ? a : b.type === 'crossVessel' ? b : undefined;
  const mateId = cv ? (cv as CrossVesselComponent).targetComponentId : undefined;
  return !!mateId && (mateId === a.id || mateId === b.id);
}

/** Two buildings whose outsides touch or overlap. */
export function sharesWall(a: PlantComponent, b: PlantComponent): boolean {
  if (a.type !== 'building' || b.type !== 'building') return false;
  const p = buildingEnvelope(a as BuildingComponent), q = buildingEnvelope(b as BuildingComponent);
  return Math.abs(a.position.x - b.position.x) <= (p.w + q.w) / 2 && Math.abs(a.position.y - b.position.y) <= (p.d + q.d) / 2;
}

function isHydraulicOnly(c: PlantComponent): boolean {
  return !!(c as { isHydraulicOnly?: boolean }).isHydraulicOnly;
}

/** A pipe's wall as a share of its radius, where the design gives none. */
const WALL_SHARE = 0.08;

function pipeWall(pipe: PipeComponent): number {
  return pipe.thickness || WALL_SHARE * (pipe.diameter || 0.3) / 2;
}

/** Lines bolt on to these through a pair of flanges... */
function isFlanged(c: PlantComponent): boolean {
  return c.type === 'pump' || c.type === 'turbine-driven-pump' || c.type === 'valve';
}

/** ...run straight on into another pipe, and meet anything else at a welded nozzle. */
function hasNozzle(c: PlantComponent): boolean {
  return !isFlanged(c) && c.type !== 'pipe';
}

/**
 * The lines on a valve - one per side a line leaves by, the largest where
 * several share it - so its body can be turned to them. A valve with nothing
 * connected lies as its front view draws it, east to west.
 */
function valveLines(ctx: Ctx, v: ValveComponent, d: number): equipment.ValveLine[] {
  const lines: equipment.ValveLine[] = [];
  for (const conn of ctx.plant.connections) {
    for (const end of ['from', 'to'] as const) {
      const [own, portId, otherId] = end === 'from' ? [conn.fromComponentId, conn.fromPortId, conn.toComponentId]
        : [conn.toComponentId, conn.toPortId, conn.fromComponentId];
      const other = ctx.plant.components.get(otherId);
      if (own !== v.id || !other || !v.ports.some(p => p.id === portId)) continue;
      const plan = currentRuns.get(conn);
      const leave = plan && plan.length >= 2
        ? leaveOf(v, portId, currentEnds.get(conn)?.[end] ?? null, plan[end === 'from' ? 0 : plan.length - 1])
        : leaveOf(v, portId, null, other.position);
      const s = 'vertical' in leave ? null : sideVector(leave.side);
      const dir = s ? { x: s.x, y: s.y, z: 0 } : { x: 0, y: 0, z: (leave as { vertical: 'up' | 'down' }).vertical === 'up' ? 1 : -1 };
      const spool = valveSpool(conn, connectionBore(conn, ctx.plant.components), ctx.plant.components);
      const radius = (spool?.end === end ? spool.bore : connectionBore(conn, ctx.plant.components)) / 2;
      const same = lines.find(l => dot(l.dir, dir) > 0.999);
      if (same) same.radius = Math.max(same.radius, radius);
      else lines.push({ dir, radius });
    }
  }
  if (lines.length === 0) return [EAST, { x: -1, y: 0, z: 0 }].map(dir => ({ dir, radius: d / 2 }));
  // One line only: the other nozzle stands open opposite it
  if (lines.length === 1) lines.push({ dir: { x: -lines[0].dir.x, y: -lines[0].dir.y, z: -lines[0].dir.z }, radius: d / 2 });
  return lines;
}

/** The exhaust duct, belonging to the pipe or connection it is drawn for: that is what it is coloured by, and what a click on it selects. */
function addExhaustDuct(ctx: Ctx, d: ExhaustDuct): void {
  const conn = d.connections[0];
  const flowId = flowConnectionIdForPlantConnection(conn, ctx.plant);
  if (!d.pipe && !flowId) throw new Error(`[scene3d] connection ${connectionKey(conn)} has no simulation flow-connection id`);
  add(ctx, {
    ...d.shape, shape: 'duct', material: 'steel',
    ...(d.pipe ? { id: `${d.pipe.id}:run`, componentId: d.pipe.id, color: flowNode(nodeId(d.pipe)) }
      : { id: `conn:${connectionKey(conn)}`, connectionKey: connectionKey(conn), color: { kind: 'connection' as const, connectionId: flowId! } }),
  }, false);
  if (d.deck) {
    add(ctx, { id: `${d.turbine.id}:deck`, componentId: d.turbine.id, material: 'concrete', shape: 'solids',
      solids: d.deck(groundAt(ctx, d.turbine.position)) }, false);
  }
}

/** Whether the feet of a separator's barrels are inside the other component's shell, head and all: they are its risers then. */
function standsIn(ctx: Ctx, sep: PlantComponent, other: PlantComponent): boolean {
  if (sep.type !== 'separator') return false;
  const { x, y } = sep.position, foot = baseZ(ctx, sep), reach = (sep as SeparatorComponent).width / 2;
  return (ctx.bodies.get(other.id) ?? []).some(b => b.shape === 'cylinder' && Math.abs(b.axis.z) > 0.999
    && foot >= b.base.z && foot < b.base.z + b.length + (b.capEnd === 'dome' ? b.radius / 2 : 0)
    && Math.hypot(x - b.base.x, y - b.base.y) + reach <= b.radius);
}

/**
 * Finish a pipe whose own end stands on what it joins, at `at`: a nozzle or
 * flange there, as a line would have. A design may hold such an end on the far side
 * of a vessel from where the pipe goes: the pipe is then drawn from where it
 * comes out of the near side, not through the inside.
 */
function landPipe(ctx: Ctx, pipe: PipeComponent, at: Vec3, onto: PlantComponent): void {
  const run = ctx.parts.find((p): p is TubePart => p.id === `${pipe.id}:run` && p.shape === 'tube');
  if (!run || onto.type === 'pipe') return;
  const off = (p: Vec3) => Math.hypot(p.x - at.x, p.y - at.y, p.z - at.z);
  const path = [...run.path], end = off(path[0]) <= off(path[path.length - 1]) ? 'from' : 'to';
  if (end === 'to') path.reverse();
  const way = (k: number) => {
    const p = path[k], q = path[k + 1], L = Math.hypot(q.x - p.x, q.y - p.y, q.z - p.z);
    return { L, dir: { x: (q.x - p.x) / L, y: (q.y - p.y) / L, z: (q.z - p.z) / L } };
  };
  if (isFlanged(onto)) {
    add(ctx, equipment.pipeFlange(`flange:${pipe.id}:${end}`, onto.id, path[0], way(0).dir, run.radius).part, false);
    return;
  }
  const body = ctx.bodies.get(onto.id) ?? [];
  for (let k = 0; k + 1 < path.length; k++) {
    const { L, dir } = way(k), through = exitThrough(body, path[k], dir);
    if (k === 0 && !(through > run.radius)) break;   // it leaves straight from the wall
    if (!(through < L)) continue;                    // still inside at the next corner
    const p = path[k], out = [{ x: p.x + dir.x * through, y: p.y + dir.y * through, z: p.z + dir.z * through }, ...path.slice(k + 1)];
    run.path = end === 'to' ? out.reverse() : out;
    break;
  }
  run.ends = { ...run.ends, [end]: 'nozzle' };
}

// ---------------------------------------------------------------------------
// What pipe runs keep out of
// ---------------------------------------------------------------------------

/** Detail that stands out from its component far enough for a pipe to run into it. */
const OUTSTANDING = ['motor', 'generator', 'pedestals', 'piers', 'cooling'];
/** Things that are ground, or that lines are meant to cross: a building is a floor and walls, not a solid. */
const NOT_SOLID = new Set(['pipe', 'building', 'switchyard', 'pool', 'warehouse', 'iceCondenser']);

/**
 * The plant's equipment as solids for the run planner (clear-run.ts). A
 * cone is as wide as its wide end. A bank of standpipes is open between the
 * tubes and round what it cools, so it is no obstacle, and nor is a
 * turbine's deck slab, which its lines go down through; the columns are.
 */
function solidsOf(ctx: Ctx): Solid[] {
  const out: Solid[] = [];
  const round = (owner: string, c: { base: Vec3; axis: Vec3; length: number; radius: number; radiusEnd?: number; capBase?: string; capEnd?: string }) => {
    const { base, axis, length } = c, end = c.radiusEnd ?? c.radius;
    out.push({ owner, kind: 'cylinder', base, axis, length, radius: Math.max(c.radius, end) });
    if (c.capBase === 'dome') out.push({ owner, kind: 'head', centre: base, axis: { x: -axis.x, y: -axis.y, z: -axis.z }, radius: c.radius });
    if (c.capEnd === 'dome') out.push({ owner, kind: 'head', centre: { x: base.x + axis.x * length, y: base.y + axis.y * length, z: base.z + axis.z * length }, axis, radius: end });
  };
  const block = (owner: string, c: Vec3, size: Vec3) => out.push({ owner, kind: 'box',
    lo: { x: c.x - size.x / 2, y: c.y - size.y / 2, z: c.z - size.z / 2 }, hi: { x: c.x + size.x / 2, y: c.y + size.y / 2, z: c.z + size.z / 2 } });
  for (const p of ctx.parts) {
    const c = p.componentId ? ctx.plant.components.get(p.componentId) : undefined;
    if (!c || NOT_SOLID.has(c.type) || (c.type === 'tank' && radiantRingOf(c as TankComponent))) continue;
    const name = p.id.slice(c.id.length + 1);
    if (p.shape === 'solids') {
      const deck = p.id === `${c.id}:deck`;
      if (!deck && !OUTSTANDING.includes(name)) continue;
      for (const q of p.solids) {
        if (deck && !(q.kind === 'box' && q.size.z > Math.max(q.size.x, q.size.y))) continue;
        // (the columns are their own thing: a line from the turbine goes round them like any other)
        const owner = deck ? p.id : c.id;
        if (q.kind === 'cylinder') round(owner, q);
        else if (q.kind === 'box') block(owner, q.center, q.size);
      }
    } else if (p.id.startsWith('pad:') || p.id.startsWith('flange:')) continue;
    else if (p.shape === 'cylinder' && !p.fill) round(c.id, p);
    else if (p.shape === 'box') block(c.id, p.center, p.size);
    else if (p.shape === 'duct') {
      const up = cross(p.axis, p.across);
      const lo = { x: Infinity, y: Infinity, z: Infinity }, hi = { x: -Infinity, y: -Infinity, z: -Infinity };
      for (const q of p.sections) for (const k of ['x', 'y', 'z'] as const) {
        const mid = p.origin[k] + p.axis[k] * q.s + p.across[k] * q.x + up[k] * q.y;
        const reach = Math.abs(p.across[k]) * q.halfWidth + Math.abs(up[k]) * q.halfHeight;
        lo[k] = Math.min(lo[k], mid - reach); hi[k] = Math.max(hi[k], mid + reach);
      }
      out.push({ owner: p.id, kind: 'box', lo, hi });
    }
  }
  return out;
}

/**
 * The same solids for the 2.5D view, without building the rest of the scene.
 * `runs` and `ends` are its own grid layout, which valves are turned to.
 */
export function equipmentSolids(plant: PlantState, runs: Map<Connection | PipeComponent, Point[]>, ends: Map<Connection, RunEnds>): Solid[] {
  const ctx: Ctx = { plant, spec: plant.terrain, parts: [], bodies: new Map(), usedIds: new Set(), beds: [], chutes: [], axialExhausts: new Set() };
  currentRuns = runs;
  currentEnds = ends;
  const ducts = exhaustDucts(plant, c => baseZ(ctx, c));
  for (const c of plant.components.values()) if (!isHydraulicOnly(c) && !NOT_SOLID.has(c.type)) addComponent(ctx, c);
  for (const d of ducts) addExhaustDuct(ctx, d);
  return solidsOf(ctx);
}

/** The unit vector a nozzle points along, out of its component. */
function pointing(leave: Leave): Vec3 {
  if ('vertical' in leave) return { x: 0, y: 0, z: leave.vertical === 'up' ? 1 : -1 };
  const v = sideVector(leave.side);
  return { x: v.x, y: v.y, z: 0 };
}

/**
 * Which way a line leaves its nozzle, at `rise` above the ground, bound for
 * `toward`. A nozzle on the underside of something standing on the ground has
 * no room under it for a pipe, so its line comes out sideways.
 */
function leavingBy(leave: Leave, p: Point, rise: number, radius: number, toward: Point): Leave {
  if (!('vertical' in leave) || leave.vertical === 'up' || rise < -radius || rise >= 2 * radius) return leave;
  const dx = toward.x - p.x, dy = toward.y - p.y;
  return { side: Math.abs(dx) >= Math.abs(dy) ? (dx >= 0 ? 'E' : 'W') : (dy >= 0 ? 'N' : 'S') };
}

/** The same for the 2.5D view, which finds its own nozzles (null for a pipe's end, which points nowhere in particular). */
export function nozzleDirection(c: PlantComponent, portId: string, anchor: PortAnchor | null, p: Point3, radius: number, toward: Point): Vec3 | null {
  if (c.type === 'pipe') return null;
  const dir = pointing(leavingBy(leaveOf(c, portId, anchor, toward), p, p.z, radius, toward));
  // Drawn on one flank of the component, it leaves by that flank, whichever way its line is bound
  const flank = p.x - c.position.x;
  return dir.x * flank < 0 ? { ...dir, x: -dir.x } : dir;
}

/**
 * A pipe component's run, kept out of what it does not join. Its ends are
 * where the design has them. `path` is absolute, like the solids.
 */
export function clearPipeRun(plant: PlantState, solids: Solid[], pipe: PipeComponent, path: Vec3[], plan: Point[], ground: (p: Point) => number): Vec3[] {
  const joined: PlantComponent[] = [];
  for (const conn of plant.connections) {
    const far = conn.fromComponentId === pipe.id ? conn.toComponentId : conn.toComponentId === pipe.id ? conn.fromComponentId : null;
    const c = far ? plant.components.get(far) : undefined;
    if (c) joined.push(c);
  }
  const holders = holdersOf(plant.components, pipe, pipe);
  // What it joins is where it ends (landPipe finishes it there), not something to go round
  for (const c of joined) for (const id of [c.id, ...holdersOf(plant.components, c, c)]) holders.add(id);
  const radius = (pipe.diameter || 0.3) / 2 + pipeWall(pipe);
  const clear = clearRun(solids, { path, radius, fromDir: null, toDir: null, from: pipe.id, to: pipe.id, holders, room: null, plan, ground });
  if (!clear) warnOnce(`run:${pipe.id}`, `[scene3d] no way round for pipe ${pipe.id}: its run is drawn through what is in its way`);
  return clear ?? path;
}

function addConnections(ctx: Ctx, ducted: ReadonlySet<PlantComponent | Connection>): void {
  const keys = new Map<string, number>();
  const solids = solidsOf(ctx);
  for (const p of ctx.parts) {
    const pipe = p.shape === 'tube' && p.id === `${p.componentId}:run` ? ctx.plant.components.get(p.componentId!) as PipeComponent : null;
    if (!pipe || p.shape !== 'tube') continue;
    p.path = clearPipeRun(ctx.plant, solids, pipe, p.path, currentRuns.get(pipe) ?? pipeRoute(pipe), q => groundAt(ctx, q));
  }
  /** A connection's nozzle, and the way it points (null for a pipe's end). */
  const end = (conn: Connection, which: 'from' | 'to', c: PlantComponent, port: Port, leave: Leave, planPoint: Point | null, toward: Point) => {
    let n = nozzle(ctx, conn, which, c, port, leave, planPoint);
    if (c.type === 'pipe') return { ...n, dir: null };
    const r = connectionBore(conn, ctx.plant.components) / 2;
    const out = leavingBy(leave, n.p, n.p.z - n.ground, r, toward);
    if (out !== leave) {
      // ...at the foot of that side
      const foot = { x: c.position.x, y: c.position.y, z: n.ground + 1.5 * r };
      const t = exitThrough(ctx.bodies.get(c.id) ?? [], foot, pointing(out));
      if (t === -Infinity) return { ...n, dir: pointing(leave) };
      n = { ...n, p: at3(foot, pointing(out), t) };
    }
    return { ...n, dir: pointing(out) };
  };
  for (const conn of ctx.plant.connections) {
    if (ducted.has(conn)) continue;
    const from = ctx.plant.components.get(conn.fromComponentId);
    const to = ctx.plant.components.get(conn.toComponentId);
    // A line to the open air (no component at one end) is a vent, drawn by neither perspective view
    if (!from || !to || isHydraulicOnly(from) || isHydraulicOnly(to)) continue;
    const fromPort = from.ports.find(p => p.id === conn.fromPortId);
    const toPort = to.ports.find(p => p.id === conn.toPortId);
    if (!fromPort || !toPort) continue;
    // An opening between a component and its own container: no pipe
    if (from.containedBy === to.id || to.containedBy === from.id) continue;
    // Nor between two buildings that share a wall: it is a way through it
    if (sharesWall(from, to)) continue;
    // Nor down a defuel chute that carries on from under the bed: drawn with the core
    if (drawnWithCore(conn, ctx.plant.connections, ctx.plant.components)) continue;

    // Nor between a separator and what its barrels already stand in
    if (standsIn(ctx, from, to) || standsIn(ctx, to, from)) continue;

    let path: Vec3[] | null = null;
    let fromDir: Vec3 | null, toDir: Vec3 | null, room: string | null = sharedRoom(ctx.plant.components, from, to), plan: Point[] = [];
    const joint = crossVesselJoint(conn, ctx.plant);
    if (joint) {
      if (joint.kind === 'flush') continue;   // nozzle to nozzle at the weld: nothing between them
      // Inside the vessel the duct is welded to: the duct's inner pipe goes
      // on to the nozzle it serves; an annulus line runs inside the vessel
      // to the duct's end. Both laid out from the duct
      const ductIsFrom = joint.crossVessel === from;
      const duct = ductIsFrom ? from : to, other = ductIsFrom ? to : from;
      const ductPort = ductIsFrom ? fromPort : toPort, otherPort = ductIsFrom ? toPort : fromPort;
      const ductEnd = ductIsFrom ? 'from' : 'to', otherEnd = ductIsFrom ? 'to' : 'from';
      const a = end(conn, ductEnd, duct, ductPort, leaveOf(duct, ductPort.id, null, null), null, other.position);
      const b = end(conn, otherEnd, other, otherPort, leaveOf(other, otherPort.id, null, duct.position), null, duct.position);
      const laid = ductContinuation(a.p, b.p);
      path = ductIsFrom ? laid : laid.reverse();
      [fromDir, toDir] = ductIsFrom ? [a.dir, b.dir] : [b.dir, a.dir];
      room = joint.mate.id;
    } else if (isCrossVesselTargetPair(from, to)) {
      continue;   // drawn mating face to face (canvas.ts isCrossVesselTargetPair)
    } else {
      const laidOut = currentRuns.get(conn);
      if (laidOut && laidOut.length >= 2) {
        plan = laidOut;
        const ends = currentEnds.get(conn);
        const fa = ends?.from ?? null, ta = ends?.to ?? null;
        const a = end(conn, 'from', from, fromPort, leaveOf(from, fromPort.id, fa, plan[0]), fa?.point ?? null, partnerReference(to, toPort.id));
        const b = end(conn, 'to', to, toPort, leaveOf(to, toPort.id, ta, plan[plan.length - 1]), ta?.point ?? null, partnerReference(from, fromPort.id));
        [fromDir, toDir] = [a.dir, b.dir];
        // A pipe laid up to the body of what it joins, or on into it, ends at its wall, and that is the joint
        const sunk = from.type === 'pipe' && !isFlanged(to) && meetsBody(solids, to.id, a.p, connectionBore(conn, ctx.plant.components) / 2) ? [from, a.p, to] as const
          : to.type === 'pipe' && !isFlanged(from) && meetsBody(solids, from.id, b.p, connectionBore(conn, ctx.plant.components) / 2) ? [to, b.p, from] as const : null;
        if (sunk) { landPipe(ctx, sunk[0] as PipeComponent, sunk[1], sunk[2]); continue; }
        const axisOf = (c: PlantComponent, anchor: PortAnchor | null, endPt: Point): 'x' | 'y' => {
          if (anchor) return anchor.side === 'E' || anchor.side === 'W' ? 'x' : 'y';
          if (c.type === 'pipe') return 'x';
          const r = footprintRect(c.position, componentFootprint(c));
          const nx = Math.abs(endPt.x - c.position.x) / ((r.x1 - r.x0) / 2);
          const ny = Math.abs(endPt.y - c.position.y) / ((r.y1 - r.y0) / 2);
          return nx >= ny ? 'x' : 'y';
        };
        // Laid in heights above local ground, then each vertex lifted by its ground
        const rel = (q: { p: Vec3; ground: number }): Point3 => ({ x: q.p.x, y: q.p.y, z: q.p.z - q.ground });
        const lifted = liftRoute(rel(a), axisOf(from, fa, plan[0]), plan, rel(b), axisOf(to, ta, plan[plan.length - 1]),
          fa?.vertical ?? null, ta?.vertical ?? null);
        path = lifted.map((v, i) => ({
          x: v.x, y: v.y,
          z: v.z + (i === 0 ? a.ground : i === lifted.length - 1 ? b.ground : groundAt(ctx, v)),
        }));
      } else {
        // No plan route: both ends in one vessel's section view (or a route
        // the grid could not find). A square run between the two nozzles,
        // each leaving toward the other
        const a = end(conn, 'from', from, fromPort, leaveOf(from, fromPort.id, null, to.position), null, to.position);
        const b = end(conn, 'to', to, toPort, leaveOf(to, toPort.id, null, from.position), null, from.position);
        [fromDir, toDir] = [a.dir, b.dir];
        path = ductContinuation(a.p, b.p);
      }
    }
    if (!path) continue;
    if (path.length < 2) {
      // The two already meet: the pipe's own end is the joint
      if (from.type === 'pipe') landPipe(ctx, from as PipeComponent, path[0], to);
      if (to.type === 'pipe') landPipe(ctx, to as PipeComponent, path[0], from);
      continue;
    }
    const request: RunRequest = {
      path, radius: connectionBore(conn, ctx.plant.components) / 2, fromDir, toDir, from: from.id, to: to.id,
      holders: holdersOf(ctx.plant.components, from, to), room, plan, ground: p => groundAt(ctx, p),
    };
    const clear = clearRun(solids, request);
    if (!clear) warnOnce(`run:${connectionKey(conn)}`, `[scene3d] no way round for ${connectionKey(conn)}: its run is drawn through what is in its way`);
    path = clear ?? path;
    const base = connectionKey(conn);
    const n = keys.get(base) ?? 0;
    keys.set(base, n + 1);
    const flowId = flowConnectionIdForPlantConnection(conn, ctx.plant);
    if (!flowId) throw new Error(`[scene3d] connection ${base} has no simulation flow-connection id`);
    const bore = connectionBore(conn, ctx.plant.components);
    const spool = valveSpool(conn, bore, ctx.plant.components);
    // Bolted flanges where the line meets a pump or a valve
    for (const [end, c, p, q] of [['from', from, path[0], path[1]], ['to', to, path[path.length - 1], path[path.length - 2]]] as const) {
      if (!isFlanged(c)) continue;
      const L = Math.hypot(q.x - p.x, q.y - p.y, q.z - p.z);
      if (!(L > 0)) continue;   // laid with no length: nothing to say which way it leaves
      const dir = { x: (q.x - p.x) / L, y: (q.y - p.y) / L, z: (q.z - p.z) / L };
      add(ctx, equipment.pipeFlange(`flange:${base}${n === 0 ? '' : `#${n}`}:${end}`, c.id, p, dir, (spool?.end === end ? spool.bore : bore) / 2).part, false);
    }
    add(ctx, {
      id: n === 0 ? `conn:${base}` : `conn:${base}#${n}`,
      connectionKey: base, material: 'steel', shape: 'tube', path: ifClear(solids, { ...request, path }, easeJogs(path, bore / 2)), radius: bore / 2, wall: WALL_SHARE * bore / 2,
      ends: { ...(hasNozzle(from) ? { from: 'nozzle' as const } : {}), ...(hasNozzle(to) ? { to: 'nozzle' as const } : {}) },
      ...(spool ? { spool: { end: spool.end, radius: spool.bore / 2 } } : {}),
      color: { kind: 'connection', connectionId: flowId },
    } as TubePart, false);
  }
}

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

export function buildScene3D(plantState: PlantState, broken: readonly BrokenSlab[] = []): Scene3DModel {
  const components = Array.from(plantState.components.values()).filter(c => !isHydraulicOnly(c));
  const ctx: Ctx = {
    plant: plantState, spec: plantState.terrain, parts: [], bodies: new Map(), usedIds: new Set(), beds: [], chutes: [], axialExhausts: new Set(), broken,
  };
  currentRuns = grid.planRuns(plantState);
  currentEnds = grid.planRunEnds();

  addTerrainWater(ctx);
  // A turbine's exhaust is a duct of its own, drawn in place of the pipe and connections it stands for
  const ducts = exhaustDucts(plantState, c => baseZ(ctx, c));
  const ducted = new Set<PlantComponent | Connection>(ducts.flatMap(d => [...d.connections, ...(d.pipe ? [d.pipe] : [])]));
  ctx.axialExhausts = new Set(ducts.filter(d => !d.deck).map(d => d.turbine.id));
  for (const c of components) if (!ducted.has(c)) addComponent(ctx, c);
  addPads(ctx, components);
  keepLevelsOut(ctx);
  const pits = addPits(ctx, components);
  for (const d of ducts) addExhaustDuct(ctx, d);
  addConnections(ctx, ducted);

  const bounds = partsBounds(ctx.parts);
  let ground: Ground3D;
  if (plantState.terrain) {
    ground = { terrain: plantState.terrain, drainage: buildTerrainModel(plantState.terrain) };
  } else {
    const span = Math.max(bounds.max.x - bounds.min.x, bounds.max.y - bounds.min.y);
    const m = Math.max(FLAT_MARGIN_MIN_M, FLAT_MARGIN_FRACTION * span);
    ground = { flat: { z: 0, x0: bounds.min.x - m, y0: bounds.min.y - m, x1: bounds.max.x + m, y1: bounds.max.y + m } };
  }
  // A pool sunk into the ground is open to the sky: the ground over its
  // footprint is cut away (the 2.5D view draws it as a cut-away pit). So is
  // the ground a building's basement takes the place of
  const poolFloors: Floor3D[] = [];
  const holes: GroundHole3D[] = pits.map(({ x0, y0, x1, y1 }) => ({ x0, y0, x1, y1 }));
  for (const c of components) {
    if (c.type === 'building' && buildingExtent(c).floor < 0) {
      const e = buildingEnvelope(c);
      const { x, y } = c.position;
      holes.push({ x0: x - e.w / 2, y0: y - e.d / 2, x1: x + e.w / 2, y1: y + e.d / 2, ...(e.round ? { round: true as const } : {}) });
      continue;
    }
    if (c.type !== 'pool' || !(baseZ(ctx, c) < groundAt(ctx, c.position))) continue;
    const half = ((c as PoolComponent).side || 12) / 2, t = (c as PoolComponent).wallThickness || 1.5;
    holes.push({ x0: c.position.x - half, y0: c.position.y - half, x1: c.position.x + half, y1: c.position.y + half, earthTo: baseZ(ctx, c) });
    poolFloors.push({ x0: c.position.x - half + t, y0: c.position.y - half + t, x1: c.position.x + half - t, y1: c.position.y + half - t, z: baseZ(ctx, c) + t });
  }
  if (holes.length > 0) ground.holes = holes;
  // What else a pipe can lie on, half sunk: the floors of pits and pools, pads, and buildings' rooms.
  // (The camera may go down to them too: into a pool, to look at the fuel)
  const floors: Floor3D[] = [...pits.map(({ floor, ...rect }) => ({ ...rect, z: floor })), ...poolFloors];
  for (const p of ctx.parts) {
    if (p.shape !== 'box' || !p.id.startsWith('pad:')) continue;
    const { center: c, size: s } = p;
    floors.push({ x0: c.x - s.x / 2, x1: c.x + s.x / 2, y0: c.y - s.y / 2, y1: c.y + s.y / 2, z: c.z + s.z / 2 });
  }
  for (const c of components) {
    if (c.type !== 'building') continue;
    const e = buildingEnvelope(c), extent = buildingExtent(c), G = groundAt(ctx, c.position);
    for (const room of buildingRooms({ elevation: extent.floor, height: c.height, floors: c.floors, floorThickness: c.floorThickness, label: c.label || c.id })) {
      if (Math.abs(room.bottom) < 1e-9) continue;   // at grade the ground is the floor
      floors.push({ x0: c.position.x - e.w / 2, x1: c.position.x + e.w / 2, y0: c.position.y - e.d / 2, y1: c.position.y + e.d / 2, z: G + room.bottom,
        ...(e.round ? { round: true as const } : {}) });
    }
  }
  if (floors.length > 0) ground.floors = floors;
  const signs = [...buildingPlaques(plantState, ctx.parts, partsBounds),
    ...components.flatMap(c => c.type === 'controller' ? controllerSigns(c, baseZ(ctx, c)) : [])];
  const beds = ctx.beds.map(b => ({ ...b, pipes: ctx.chutes.filter(c => c.coreId === b.coreId) }));
  return { parts: ctx.parts, beds, signs, ground, bounds };
}

/** Axis-aligned box round every part (empty plant: a unit box at the origin). */
/** A plain part that reaches exactly as far as a solid does (a ring of blades: the drum its tips sweep, its chord long at most). */
function solidExtent(s: Solid3D): Exclude<Part3D, { shape: 'solids' }> {
  const plain = { id: '', material: 'steel' } as const;
  switch (s.kind) {
    case 'cylinder': return { ...plain, shape: 'cylinder', base: s.base, axis: s.axis, length: s.length, radius: s.radius, radiusEnd: s.radiusEnd };
    case 'box': return { ...plain, shape: 'box', center: s.center, size: s.size };
    case 'ring': {
      const r = Math.max(s.tube, s.tubeEnd ?? s.tube);
      return { ...plain, shape: 'cylinder', axis: s.axis, length: 2 * r, radius: s.radius + r,
        base: { x: s.center.x - s.axis.x * r, y: s.center.y - s.axis.y * r, z: s.center.z - s.axis.z * r } };
    }
    case 'plate': return { ...plain, shape: 'surface', outline: [...s.outline, ...s.outline.map(q => ({ ...q, z: q.z + s.thickness }))] };
    case 'block': return { ...plain, shape: 'surface', outline: [...s.lower, ...s.upper] };
    case 'blades': {
      const h = s.chord / 2;
      return { ...plain, shape: 'cylinder', axis: s.axis, length: s.chord, radius: s.outerRadius,
        base: { x: s.base.x - s.axis.x * h, y: s.base.y - s.axis.y * h, z: s.base.z - s.axis.z * h } };
    }
  }
}

export function partsBounds(parts: Part3D[]): { min: Vec3; max: Vec3 } {
  const min = { x: Infinity, y: Infinity, z: Infinity };
  const max = { x: -Infinity, y: -Infinity, z: -Infinity };
  const grow = (x: number, y: number, z: number, r: number) => growXYZ(x, y, z, r, r, r);
  const growXYZ = (x: number, y: number, z: number, ex: number, ey: number, ez: number) => {
    min.x = Math.min(min.x, x - ex); min.y = Math.min(min.y, y - ey); min.z = Math.min(min.z, z - ez);
    max.x = Math.max(max.x, x + ex); max.y = Math.max(max.y, y + ey); max.z = Math.max(max.z, z + ez);
  };
  for (const p of parts.flatMap(q => q.shape === 'solids' ? q.solids.map(solidExtent) : [q])) {
    switch (p.shape) {
      case 'cylinder': {
        // An end disc of radius r normal to u reaches r*sqrt(1 - u_i^2) along
        // world axis i; a 2:1 head (semi-axes r, r, r/2) round the same
        // centre reaches sqrt(r^2 (1 - u_i^2) + (r/2)^2 u_i^2) - the whole
        // ellipsoid's box, which holds the outward half that is the head
        const u = p.axis;
        const disc = (c: Vec3, r: number, dome: boolean) => {
          const e = (ui: number) => Math.sqrt(r * r * (1 - ui * ui) + (dome ? (r / 2) * (r / 2) * ui * ui : 0));
          growXYZ(c.x, c.y, c.z, e(u.x), e(u.y), e(u.z));
        };
        const end = { x: p.base.x + u.x * p.length, y: p.base.y + u.y * p.length, z: p.base.z + u.z * p.length };
        disc(p.base, p.radius, p.capBase === 'dome');
        disc(end, p.radiusEnd ?? p.radius, p.capEnd === 'dome');
        break;
      }
      case 'box': {
        const yaw = p.yaw ?? 0;
        const hx = p.size.x / 2, hy = p.size.y / 2;
        const ex = Math.abs(Math.cos(yaw)) * hx + Math.abs(Math.sin(yaw)) * hy;
        const ey = Math.abs(Math.sin(yaw)) * hx + Math.abs(Math.cos(yaw)) * hy;
        grow(p.center.x - ex, p.center.y - ey, p.center.z - p.size.z / 2, 0);
        grow(p.center.x + ex, p.center.y + ey, p.center.z + p.size.z / 2, 0);
        break;
      }
      case 'tube':
        for (const q of p.path) grow(q.x, q.y, q.z, p.radius);
        break;
      case 'duct': {
        const up = cross(p.axis, p.across);
        const rib = p.ribs.reduce((h, q) => Math.max(h, q.height), 0);
        for (const q of p.sections) {
          const at = (k: 'x' | 'y' | 'z') => p.origin[k] + p.axis[k] * q.s + p.across[k] * q.x + up[k] * q.y;
          const reach = (k: 'x' | 'y' | 'z') => Math.abs(p.across[k]) * (q.halfWidth + rib) + Math.abs(up[k]) * (q.halfHeight + rib);
          growXYZ(at('x'), at('y'), at('z'), reach('x'), reach('y'), reach('z'));
        }
        break;
      }
      case 'surface':
        for (const q of p.outline) grow(q.x, q.y, q.z, 0);
        break;
    }
  }
  if (min.x === Infinity) return { min: { x: -0.5, y: -0.5, z: -0.5 }, max: { x: 0.5, y: 0.5, z: 0.5 } };
  return { min, max };
}

// ---------------------------------------------------------------------------
// Signature
// ---------------------------------------------------------------------------

/** Fields that shape or place a component's drawing (never live state). */
const GEOMETRY_FIELDS = [
  'type', 'elevation', 'rotation', 'width', 'height', 'depth', 'side', 'length', 'diameter', 'seatDiameter', 'thickness',
  'innerDiameter', 'outerDiameter', 'wallThickness', 'innerWallThickness', 'hasDome', 'hasBottom',
  'bedWidth', 'arc', 'bedHeight', 'basketCount', 'basketDiameter',
  'barrelDiameter', 'barrelThickness', 'barrelBottomGap', 'barrelTopGap', 'coreBarrelId',
  'activeFuelHeight', 'coreBottomElevation', 'coreDiameter', 'reflectorThickness', 'fuelRodCount', 'hxType', 'bundleCount', 'plenumLength', 'shape',
  'orientation', 'generatorEnd', 'angle', 'endElevation', 'containedBy', 'waterBody', 'rackHeight', 'rackBottomElevation', 'assemblyCount', 'rodsPerAssembly',
  'fillLevel', 'valveType', 'offsiteLines', 'volume', 'isHydraulicOnly', 'simNodeId', 'targetComponentId',
  'pebbleChute', 'fuelForm', 'actualFuelRodCount', 'rodDiameter', 'pebbleCount', 'pebbleDiameter',
  'tubeCount', 'tubeOD', 'tubeLengthFactor',
  // A building's rooms, and what sizes its wall (buildingWallThicknessM)
  'floors', 'floorThickness', 'pressureRating', 'steelFraction', 'steelForm', 'ringSpacing', 'material', 'nqa1',
  // Written on a building's plaques and a controller's nameplate
  'label',
] as const;

const terrainSerial = new WeakMap<TerrainSpec, number>();
let nextTerrainSerial = 1;

/**
 * A string that changes whenever buildScene3D's output would: components
 * added, removed, moved, resized or re-shaped, ports moved, connections
 * added, removed, re-routed or re-sized, the terrain replaced. Plain field
 * reads and one join - no geometry - so it is cheap to call every frame.
 */
export function sceneSignature(plantState: PlantState): string {
  const out: string[] = [];
  for (const c of plantState.components.values()) {
    const r = c as unknown as Record<string, unknown>;
    out.push(c.id, String(c.position.x), String(c.position.y));
    for (const k of GEOMETRY_FIELDS) {
      const v = r[k];
      if (v !== undefined) out.push(k, String(v));
    }
    if (c.type === 'warehouse') out.push(stockKey(c as WarehouseComponent));
    const pipe = c as PipeComponent;
    if (pipe.endPosition) out.push('end', String(pipe.endPosition.x), String(pipe.endPosition.y));
    if (pipe.route) for (const q of pipe.route) out.push(String(q.x), String(q.y));
    const ring = c.radiantSurface;
    if (ring) out.push('ring', String(ring.diameter), String(ring.height), String(ring.thickness), String(ring.hydraulicDiameter));
    for (const p of c.ports) out.push(p.id, String(p.position.x), String(p.position.y), p.planSide ?? '');
    out.push('|');
  }
  for (const k of plantState.connections) {
    out.push(k.fromComponentId, k.fromPortId, k.toComponentId, k.toPortId,
      String(k.fromElevation), String(k.toElevation), String(k.flowArea));
    if (k.route) for (const q of k.route) out.push(String(q.x), String(q.y));
    out.push(';');
  }
  const spec = plantState.terrain;
  if (spec) {
    let n = terrainSerial.get(spec);
    if (n === undefined) { n = nextTerrainSerial++; terrainSerial.set(spec, n); }
    out.push('terrain', String(n));
  }
  return out.join(',');
}
