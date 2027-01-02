/**
 * The hole in a vessel's lower head: how it starts, how it widens, and what
 * goes through it.
 *
 * ONE HOLE, TWO WAYS TO START IT. Tubes come up through many lower heads
 * (instrument tubes, control rod drives, drains), each held by a weld on the
 * inside face. When one of those welds goes, the tube is pushed out and leaves
 * a hole as wide as itself. Without penetrations, or if they hold, the head
 * itself melts. Either way the hole is
 *
 *   (tubes gone) x (area of one) + (head steel lost) / (density x thickness)
 *
 * measured along the head, so whatever melts steel out of the head widens it,
 * and the steel is found again in the debris. Nothing else stores its size:
 * the melt's pour and the vessel's fluid break both read it here.
 *
 * WHICH SHARE IS WHOSE. Melt lies at the bottom of the bowl, over the hole, so
 * while there is a pool it has the hole to itself and holds the gas in. As the
 * pool gets shallower than the hole is wide, gas breaks through beside it. The
 * melt has the share 1 - exp(-V / V_near), V_near the melt that fits in the
 * bowl up to one hole diameter deep, and the gas and water have the rest.
 *
 * THE POUR is an orifice under the pressure difference between vessel and
 * cavity and the melt's own depth:
 *   m = rho Cd A sqrt(2 (dP + rho g h) / rho)
 * What of the pool is solid does not run. It can still fall through a hole
 * several pieces wide, as grain does from a hopper (Beverloo).
 *
 * WIDENING AND FREEZING are the same heat. Melt in turbulent flow gives the
 * wall of the hole h (T_melt - T_wall) (Colburn). That heat
 *  - goes on into the head, which is colder, and if there is more of it than
 *    the head can carry away, the wall melts back;
 *  - comes out of the melt. The melt has only so much to give before it is
 *    solid: its superheat and its heat of fusion. The share of the flow that
 *    freezes on the way through is the one over the other, and at 1 the hole
 *    is plugged. That happens in narrow holes, slow flow and melt that is
 *    already mostly solid, and it ends when the pool heats up again.
 *
 * WHEN A WELD GOES. The weld's temperature is its own (the thermal node
 * `<vessel>-penetrations`, heated by the melt lying on it and cooled by the
 * head and by water). The pressure pushes the tube out against the weld in
 * shear. The weld fails when that load reaches its hot strength, or when creep
 * has used up its life under it. MELCOR fails penetrations at a fixed 1273 K,
 * "an approximate value for the transition to plastic behavior for steel"
 * (Users' Guide 2.2, 2017, COR_LHF TPFAIL); here pressure brings it to about
 * 1400 K in a PWR at pressure and 1470 K with none, and water over the weld
 * keeps it from happening at all, as in TMI-2. Welds are not equally strong, and go
 * one at a time, weakest first (tube-strength.ts). Only those the pool has
 * reached can go.
 *
 * NOT MODELLED: melt running down inside an intact instrument tube and
 * freezing there; what holds BWR drive housings up from below; the gas
 * carrying melt along with it, and what that does to the containment (the
 * rate, speed and dP to start from are in MeltPour).
 */
import type { BurstState, FlowNode, SimulationState, ThermalNode } from '../types';
import { DEFAULT_BURST_CONFIG } from '../types';
import { MELT_WIDTH, meltFraction, solidHeatContent } from './rate-operators';
import { pressureAtConnection } from './connection-hydraulics';
import { SOLID_DENSITY, solidDensity } from '../solid-properties';
import { MATERIALS, hotStrengthFactor, type StructuralMaterial } from '../materials';
import { tubeStrengthFactor, tubesWeakerThan } from '../tube-strength';

const G = 9.81;
/** Viscosity of molten UO2-ZrO2 (Pa s). */
const MELT_VISCOSITY = 0.005;
/** Typical size of the solid pieces in a pool of debris (m): a few cm at TMI-2. */
const DEBRIS_PIECE = 0.03;
/** ...and how much of a heap of them is solid. */
const DEBRIS_PACKING = 0.6;
/** Penetration welds and nozzles are austenitic steel or nickel alloy. */
export const PENETRATION_MATERIAL: StructuralMaterial = 'stainless-304';
/** A PWR instrument tube is an inch and a half (m). */
export const DEFAULT_PENETRATION_DIAMETER = 0.038;
/** Depth of the weld round a penetration, in tube diameters. */
export const WELD_DEPTH = 0.5;

/** Density of a melt (kg/m3): a metal fuel's own, or the oxide mixture's. */
export function meltDensity(melt: ThermalNode): number {
  const made = melt.specificHeatModel;
  if (made === 'uranium-metal' || (typeof made === 'object' && !made.oxide)) return solidDensity(made);
  return SOLID_DENSITY['corium-oxide'];
}

/** Depth at which relocated melt covers the whole head (m). */
const SPREAD_DEPTH = 0.05;
/** How much of the head's footprint the pool lies on, 0-1. */
export function poolContactFraction(pool: ThermalNode): number {
  return Math.min(1, pool.mass / (meltDensity(pool) * pool.surfaceArea * SPREAD_DEPTH));
}

/** The id a vessel's lower head has as a pressure boundary of its own. */
export function lowerHeadBoundaryId(vesselId: string): string {
  return `${vesselId}-bottom`;
}

/** Depth at the middle of a hemispherical bowl of this radius holding this volume (m). */
export function bowlDepth(volume: number, radius: number): number {
  const c = 1 - 3 * volume / (2 * Math.PI * radius ** 3);
  // Over the brim it goes on up the cylinder above
  if (c < 0) return radius - c * 2 * radius / 3;
  return radius * (1 - 2 * Math.cos((2 * Math.PI - Math.acos(-c)) / 3));
}

const headRadius = (head: ThermalNode): number => Math.sqrt(head.surfaceArea / (2 * Math.PI));

/** What of a pool can leave it (kg): all but the seed the model starts it from. */
const movableMelt = (pool: ThermalNode): number => Math.max(0, pool.mass - (pool.initialMass ?? 1));

export interface LowerHeadHole {
  /** Opening, all holes together (m2). */
  area: number;
  /** How many holes that is, and how wide each is (m). */
  count: number;
  diameter: number;
  /** Share of it that melt covers, 0-1. Gas and water have the rest. */
  meltShare: number;
}

/** The melt pool lying in a vessel, if its core can make one. */
export function poolInVessel(state: SimulationState, vesselId: string): ThermalNode | undefined {
  for (const [id, n] of state.thermalNodes) if (id.endsWith('-corium') && n.associatedVesselNode === vesselId) return n;
  return undefined;
}

/** The hole in this vessel's lower head as it is now; null while there is none. */
export function lowerHeadHole(state: SimulationState, vesselId: string): LowerHeadHole | null {
  const head = state.thermalNodes.get(`${vesselId}-lowerhead`);
  if (!head) return null;
  const wall = state.burstStates?.get(lowerHeadBoundaryId(vesselId));
  const gone = wall?.tubesFailed ?? 0;
  const lost = 1 - head.mass / (head.initialMass ?? head.mass);
  const along = gone * Math.PI / 4 * (wall?.penetrationDiameter ?? 0) ** 2 + lost * head.surfaceArea;
  if (!(along > 0)) return null;
  // A cap of area S cut from a sphere leaves an opening of S (1 - S / 4 pi R2)
  const R = headRadius(head), area = along * (1 - along / (4 * Math.PI * R * R));
  const count = Math.max(1, gone), diameter = Math.sqrt(4 * area / (Math.PI * count));
  const pool = poolInVessel(state, vesselId);
  // With no floor to fall to (a vessel standing outdoors) the melt is not
  // followed out of the vessel; it does not stop the hole up either
  const debris = pool && state.thermalNodes.get(`${pool.id}-ex`);
  const near = count * Math.PI * diameter ** 2 * (R - diameter / 3);
  const meltShare = pool && debris ? 1 - Math.exp(-movableMelt(pool) / meltDensity(pool) / near) : 0;
  return { area, count, diameter, meltShare };
}

/** Pressure in the vessel at its lowest point over that just outside (Pa), and the melt's own weight on top (Pa). */
export function lowerHeadLoad(state: SimulationState, vesselId: string): { gas: number; melt: number } {
  const node = state.flowNodes.get(vesselId)!, outside = node.containerId ? state.flowNodes.get(node.containerId) : undefined;
  const beyond = outside ? pressureAtConnection(outside, node.elevation - outside.elevation) : 101325;
  const head = state.thermalNodes.get(`${vesselId}-lowerhead`)!, pool = poolInVessel(state, vesselId);
  const rho = pool ? meltDensity(pool) : 0;
  return {
    gas: pressureAtConnection(node, 0) - beyond,
    melt: pool ? rho * G * bowlDepth(movableMelt(pool) / rho, headRadius(head)) : 0,
  };
}

export interface MeltPour {
  hole: LowerHeadHole;
  /** Melt leaving the pool, kg/s, and how fast the liquid part goes (m/s). */
  rate: number;
  speed: number;
  /** What pushes it: gas and the melt's own depth (Pa). */
  drive: number;
  /** Share of the liquid that freezes on the way through; 1 or more is a plug. */
  frozen: number;
  /** Head steel melting off the hole's wall, kg/s. */
  ablated: number;
  /** Heat the hole's wall passes on into the head (W). */
  headHeat: number;
  /** Heat the melt has lost to the wall (W): the steel's and the head's. */
  meltHeat: number;
}

/** What pours out of the pool now; null with no hole, no pool or nowhere for it to go. */
export function meltPour(state: SimulationState, vesselId: string): MeltPour | null {
  const hole = lowerHeadHole(state, vesselId), pool = poolInVessel(state, vesselId);
  const head = state.thermalNodes.get(`${vesselId}-lowerhead`);
  if (!hole || !pool || !head || !(hole.meltShare > 0)) return null;
  const rho = meltDensity(pool), D = hole.diameter, L = head.characteristicLength;
  const liquid = meltFraction(pool);

  // The pieces that are solid
  const clear = Math.max(0, D - 1.4 * DEBRIS_PIECE);
  const falling = (1 - liquid) * hole.meltShare * hole.count * 0.58 * DEBRIS_PACKING * rho * Math.sqrt(G) * clear ** 2.5;

  const load = lowerHeadLoad(state, vesselId), drive = load.gas + load.melt;
  const none = { hole, speed: 0, drive, frozen: 0, ablated: 0, headHeat: 0, meltHeat: 0 };
  // More pressure outside than in: the melt stays up
  if (!(drive > 0)) return { ...none, rate: falling };
  const speed = Math.sqrt(2 * drive / rho);
  const cd = (state.burstConfig ?? DEFAULT_BURST_CONFIG).breakDischargeCoeff;
  const full = rho * cd * hole.area * speed;

  // Melt to wall, and wall into the head
  const k = pool.thermalConductivity, cp = pool.specificHeat;
  const h = 0.023 * k / D * (rho * speed * D / MELT_VISCOSITY) ** 0.8 * (cp * MELT_VISCOSITY / k) ** (1 / 3);
  const hHead = 2 * head.thermalConductivity / D;
  const wallMelts = head.meltingPoint!;
  const wallT = Math.min(wallMelts, (h * pool.temperature + hHead * head.temperature) / (h + hHead));
  const wallArea = hole.count * Math.PI * D * L;
  const given = h * (pool.temperature - wallT) * wallArea, passed = hHead * (wallT - head.temperature) * wallArea;

  // What a kilogram has over what it holds just solid: its heat of fusion, and
  // its heat capacity above the melting point, both as far as it has melted
  const over = liquid * pool.latentHeatFusion! +
    cp * MELT_WIDTH / 1.7 * Math.log1p(Math.exp(1.7 * (pool.temperature - pool.meltingPoint!) / MELT_WIDTH));
  const frozen = Math.max(0, given) / (full * over);
  const running = hole.meltShare * liquid * Math.max(0, 1 - frozen);

  // The steel has to be brought from the head's temperature through melting
  const toMelt = solidHeatContent({ ...head, temperature: wallMelts }) - solidHeatContent(head) +
    (1 - meltFraction({ ...head, temperature: wallMelts })) * head.latentHeatFusion!;
  const ablated = running * Math.max(0, given - passed) / toMelt;
  const headHeat = running * given - ablated * toMelt;
  return { hole, rate: falling + running * full, speed, drive, frozen, ablated, headHeat, meltHeat: running * given };
}

/**
 * Whether the load has reached any (more) of the welds. Advances their creep
 * by dt. Returns how many tubes are gone.
 */
export function failPenetrations(wall: BurstState, state: SimulationState, dt: number): number {
  const before = wall.tubesFailed ?? 0, all = wall.tubeCount ?? 0;
  const welds = state.thermalNodes.get(`${wall.componentId}-penetrations`);
  const pool = poolInVessel(state, wall.componentId), head = state.thermalNodes.get(`${wall.componentId}-lowerhead`);
  if (!welds || !pool || !head || before >= all) return before;
  // The pool has reached those within its depth: a sphere's area goes evenly
  // with height. The lowest of them stands at the bottom.
  const volume = movableMelt(pool) / meltDensity(pool);
  if (!(volume > 0)) return before;
  const reached = Math.min(all, Math.ceil(all * bowlDepth(volume, headRadius(head)) / headRadius(head)));
  if (before >= reached) return before;
  const load = lowerHeadLoad(state, wall.componentId), push = load.gas + load.melt;
  if (!(push > 0)) return before;

  const offset = wall.tubeStrengthOffset!, m = MATERIALS[PENETRATION_MATERIAL], T = welds.temperature;
  // Push on the tube's section, over the weld's ring: dP (pi d2/4) / (pi d w).
  // Steel in shear goes at 1/sqrt(3) of what it takes in tension.
  const strength = 4 * WELD_DEPTH * m.ultimateMPa * 1e6 / Math.sqrt(3);
  const hot = strength * hotStrengthFactor(PENETRATION_MATERIAL, T);
  let gone = Math.max(before, hot > 0 ? tubesWeakerThan(push / hot, reached, offset) : reached);
  if (gone === before) {
    const next = tubeStrengthFactor(before + 1, reached, offset);
    wall.creepDamage = (wall.creepDamage ?? 0) + dt / creepLife(push / (strength * next), T);
    if (wall.creepDamage < 1) return before;
    // Everything weak enough to have used up its life by now goes with it
    gone = Math.max(before + 1, tubesWeakerThan(next * wall.creepDamage ** (T / m.lmB), reached, offset));
  }
  // The next weld has had the same load and heat and is a little stronger
  if (gone < reached && wall.creepDamage) {
    wall.creepDamage *= (tubeStrengthFactor(before + 1, reached, offset) / tubeStrengthFactor(gone + 1, reached, offset)) ** (m.lmB / T);
  }
  wall.tubesFailed = gone;
  return gone;
}

/** Larson-Miller life (s) at a share of the cold strength. */
export function creepLife(share: number, T: number): number {
  const m = MATERIALS[PENETRATION_MATERIAL];
  return 3600 * 10 ** ((m.lmA - m.lmB * Math.log10(share)) / T - m.lmC);
}

/** The lower head as a boundary of its own, beside the vessel's wall. */
export function lowerHeadBoundary(vessel: BurstState, penetrations: number, penetrationDiameter: number): BurstState {
  // The same draw the vessel's own wall had, folded: a new one would move
  // every later draw in the plant
  const fold = vessel.breakSizeSeed * 7.31, offset = fold - Math.floor(fold);
  return {
    nodeId: vessel.nodeId,
    boundaryId: lowerHeadBoundaryId(vessel.componentId),
    componentId: vessel.componentId,
    componentLabel: `${vessel.componentLabel} lower head`,
    designPressure: vessel.designPressure,
    burstPressure: vessel.burstPressure,
    collapsePressure: vessel.collapsePressure,
    strengthFactor: vessel.strengthFactor,
    material: PENETRATION_MATERIAL,
    isLowerHead: true,
    isBurst: false,
    currentBreakFraction: 0,
    breakSizeSeed: vessel.breakSizeSeed,
    tubeCount: penetrations,
    tubesFailed: 0,
    tubeStrengthOffset: offset > 0 ? offset : 0.5,
    penetrationDiameter,
  };
}

/** Widening per step the solver is asked to follow the hole at. */
const HOLE_STEP = 0.1;
/** The step (s) that follows the hole's widening; undefined when it is not. */
export function holeStepHint(state: SimulationState, node: FlowNode): number | undefined {
  const pour = meltPour(state, node.id), head = state.thermalNodes.get(`${node.id}-lowerhead`);
  if (!pour || !head || !(pour.ablated > 0)) return undefined;
  const perKg = head.surfaceArea / (head.initialMass ?? head.mass);
  return HOLE_STEP * pour.hole.area / (pour.ablated * perKg);
}
