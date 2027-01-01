/**
 * How a building leaks, and the panel it can be given to vent through.
 *
 * Everything from a turbine hall to a lined containment is one model: an
 * effective opening per square metre of outside wall and roof, six decades of
 * it, passing whatever the pressure and the draft across it drive. Three parts
 * add up:
 *
 *   as built   what the way it was sealed leaves (SEALING).
 *   seals      the gaskets of hatches, airlocks and penetrations, which give
 *              out when they have been hot for long enough. Life is Arrhenius
 *              and used up as time over life, like a TRISO coating's; the
 *              joints differ among themselves, so a share of them have gone.
 *   tears      a concrete wall's liner, torn where the wall has stretched for
 *              good: none until its bars yield, at two thirds of what bursts
 *              it, then more the further they stretch (tearOpening). Enough
 *              of it vents a slow rise and the wall never bursts. They do not
 *              close again when the load comes off. A steel shell has none: it
 *              stays tight until it splits (burst-operator.ts openTear).
 *
 * More pressure also just pushes more through the same opening, which is all
 * there is to it until then.
 *
 * The opening is spread over the height of the room, so a hot room draws air
 * in low and lets it out high (operators/exchange-flow.ts), as a tall crack
 * would.
 *
 * Wind presses on the side that faces it and sucks on the others, so it blows
 * through: in at the front and out where it sucks hardest, the sides and roof
 * (a box's back wall is in between, and can go either way). In a wind each
 * room's opening is shared among those faces, each with its own pressure
 * outside (FACES), and the flow solve does the rest.
 *
 * Not in the model: a steel shell's hatch going out of round and leaking before
 * the shell splits, as some of NUREG-1150's experts thought possible; weak spots
 * that differ from building to building; flat concrete panels that fail in shear,
 * which would give no such warning; aerosol caught in the cracks, which would hold back some of
 * the iodine and caesium; anything below ground, which is taken to be sealed by
 * the soil; the slabs between rooms; and of the wind, which way it blows, gusts,
 * shelter from what stands near, its suction over a stack, and its pressure on
 * blowout panels and burst walls.
 */
import type { FlowConnection, FlowNode, SimulationState, BurstState } from './types';
import type { ConstraintOperator } from './rk45-solver';
import { cloneSimulationState } from './solver';
import { effectiveThreshold, externalPressureFor } from './operators/burst-operator';
import { erfc } from './triso';
import { REBAR_YIELD_SHARE } from './wall-sizing';
import { exhaustRoom, type ExhaustSpec } from './building-exhaust';

export type Sealing = 'ordinary' | 'sealed' | 'confinement' | 'containment';

/**
 * Openings as sharp-edged holes, m2 per m2 of outside wall and roof.
 *
 * ordinary     13 m3/h per m2 at 75 Pa, the mean of 387 US commercial buildings.
 * sealed       a tenth of that. A round number, for gasketed doors and caulked
 *              joints; no source.
 * confinement  a fan drawing its volume once a day holds it 62 Pa (0.25 inch of
 *              water) under the outside: the usual secondary containment.
 * containment  0.1% of its mass a day at its design pressure, for a large dry one.
 *
 * `cost` is $ per m2 of envelope, before the quality-assurance factor. The
 * liner is priced as the fuel pool's is ($22/kg of 6 mm plate); the other two
 * are guesses.
 */
export const SEALING: Record<Sealing, { label: string; opening: number; cost: number; liner: number }> = {
  ordinary: { label: 'Ordinary', opening: 5e-4, cost: 0, liner: 0 },
  sealed: { label: 'Sealed joints and doors', opening: 5e-5, cost: 100, liner: 0 },
  confinement: { label: 'Confinement', opening: 1.5e-5, cost: 400, liner: 0 },
  containment: { label: 'Containment (lined)', opening: 5e-10, cost: 400, liner: 0.006 * 7850 * 22 },
};

/** A building saved before there was a choice was airtight, and stays as near that as there is. */
export function sealingOf(b: { sealing?: string; label?: string }): Sealing {
  const s = b.sealing ?? 'containment';
  if (!(s in SEALING)) throw new Error(`[Leakage] building '${b.label ?? '?'}': no such sealing as '${s}' (${Object.keys(SEALING).join(', ')})`);
  return s as Sealing;
}

/** Seals gone altogether: some 40 m of hatch and airlock gasket half a
 *  millimetre open, on a large containment's 7000 m2. An estimate. */
const SEAL_OPENING = 3e-6;
/** EPDM gaskets, warmed slowly in steam, began to leak at 615 K on average, all
 *  of them within 12 K (Sandia tests). An hour there, and an activation energy
 *  of 1.1 eV, assumed: it gives a year at 150 C, and longer than a plant's life
 *  at 90 C. Silicone goes sooner. */
const SEAL_HOT_K = 615, SEAL_HOT_LIFE_S = 3600, SEAL_Q_OVER_R = 12765, SEAL_SPREAD = 0.4;

/**
 * How far a reinforced wall has stretched, beyond springing back, when its bars
 * part. Averaged over the wall, as it gives first at hatches and penetrations.
 * Sandia's 1:6 reinforced model got to 1.5 to 2% and had not burst; the bar
 * alone has to manage 9% (ASTM A615). 4% is the middle of those, and a judgement.
 */
const PARTING_STRAIN = 0.04, YIELD_STRAIN = 414e6 / 200e9;
/**
 * Hole torn in the liner per m2 of wall, over the square of that stretch.
 *
 * FITTED at one point: the 1:6 model lost about 5000% of its mass a day at 1.0
 * MPa, some 15 cm2, when it had stretched about 1.75% (OSTI 10191198, SAND2008-4249P).
 * ASSUMED: the square. Tears get longer as they get wider, so each goes as the
 * stretch. If they only widened (the first power), a wall about to part would be
 * open 40% as far. Nothing measured goes past that model's end.
 */
const TEAR_OPENING = 0.027;

/** Plastic stretch of a reinforced wall at this share of its bursting load: bars
 *  that yield, then harden along a parabola to their ultimate strength, where
 *  they part. A wall loaded past that has parted, and has stretched no further. */
export function wallStretch(load: number): number {
  if (load <= REBAR_YIELD_SHARE) return 0;
  const whole = PARTING_STRAIN - YIELD_STRAIN;
  return load >= 1 ? whole : whole * (1 - Math.sqrt((1 - load) / (1 - REBAR_YIELD_SHARE)));
}
/** m2 per m2 of reinforced wall. */
export function tearOpening(load: number): number {
  return TEAR_OPENING * wallStretch(load) ** 2;
}

/** Share of a seal's life used up per second at `T` kelvin. */
export function sealDamageRate(T: number): number {
  return Math.exp(SEAL_Q_OVER_R * (1 / SEAL_HOT_K - 1 / T)) / SEAL_HOT_LIFE_S;
}
export function sealsLost(damage: number): number {
  return damage > 0 ? 0.5 * erfc(-Math.log(damage) / (SEAL_SPREAD * Math.SQRT2)) : 0;
}

/**
 * Wind pressure on a building's faces, over the wind's own at roof height, and
 * the share of the wall each is. Round textbook averages, from memory and not
 * checked against a table: a box square on to the wind, and a short cylinder
 * (whose sides are sucked at hard, but only near the shoulder).
 */
interface Face { name: string; share: number; cp: number }
export const FACES: Record<'rectangle' | 'cylinder', { walls: readonly Face[]; roof: number }> = {
  rectangle: {
    walls: [{ name: 'windward', share: 0.25, cp: 0.6 }, { name: 'side', share: 0.5, cp: -0.65 }, { name: 'lee', share: 0.25, cp: -0.3 }],
    roof: -0.5,
  },
  cylinder: {
    walls: [{ name: 'windward', share: 0.2, cp: 0.6 }, { name: 'side', share: 0.4, cp: -0.6 }, { name: 'lee', share: 0.4, cp: -0.5 }],
    roof: -0.6,
  },
};
/** The wind's stagnation pressure at `height` m, Pa, for its speed at 10 m: open
 *  country and neutral air, as the plume model has it (consequences/atmosphere.ts). */
export function windPressureAt(height: number, speed10: number): number {
  return 0.5 * 1.2 * (speed10 * (Math.max(height, 10) / 10) ** 0.15) ** 2;
}

export interface LeakState {
  buildingId: string;
  /** Which way the wall it is in faces the wind. Absent = all round. */
  face?: string;
  envelope: number;      // m2 of outside wall and roof, above ground
  asBuilt: number;       // m2 per m2 of it
  sealDamage: number;    // life used up; 1 = half of them gone
  /** The most the wall has been loaded, over what it could then hold. */
  worstLoad: number;
  /** A welded steel wall, which does not tear until it splits. Absent = reinforced concrete. */
  plate?: true;
}

export function leakArea(l: LeakState): { asBuilt: number; seals: number; tears: number; total: number } {
  const asBuilt = l.envelope * l.asBuilt;
  const seals = l.envelope * SEAL_OPENING * sealsLost(l.sealDamage);
  const tears = l.plate ? 0 : l.envelope * tearOpening(l.worstLoad);
  return { asBuilt, seals, tears, total: asBuilt + seals + tears };
}

/** Discharge of a sharp-edged hole, and the form loss that says the same. */
const DISCHARGE = 0.62, FORM_LOSS = 1 / DISCHARGE ** 2;

interface Shell { shape?: string; diameter?: number; width?: number; length?: number }
/** Plan perimeter, and the area of the roof: a hemisphere on a cylinder (wall-sizing.ts). */
export function shellAreas(b: Shell): { perimeter: number; roof: number } {
  if (b.shape === 'rectangle') {
    const w = b.width ?? 40, l = b.length ?? 40;
    return { perimeter: 2 * (w + l), roof: w * l };
  }
  const d = b.diameter ?? 40;
  return { perimeter: Math.PI * d, roof: Math.PI * d * d / 2 };
}

/** The two figures a building's tightness is quoted by, for the dialog. */
export function leakFigures(b: Shell & { height: number; sealing?: string }, ratingBar: number):
{ perDayAtRating: number; fanFlow: number } {
  const { perimeter, roof } = shellAreas(b);
  const plan = b.shape === 'rectangle' ? roof : roof / 2;
  const area = (perimeter * b.height + roof) * SEALING[sealingOf(b)].opening;
  const R = 287, T = 293, ambient = 101325, p = ambient + ratingBar * 1e5, g = 1.4;
  const ratio = Math.max(ambient / p, (2 / (g + 1)) ** (g / (g - 1)));
  const flux = p * Math.sqrt(2 * g / ((g - 1) * R * T) * (ratio ** (2 / g) - ratio ** ((g + 1) / g)));
  return {
    perDayAtRating: DISCHARGE * area * flux * 86400 / (plan * b.height * p / (R * T)),
    fanFlow: DISCHARGE * area * Math.sqrt(2 * 62 / 1.2),
  };
}

/** One opening to the outside from a room, over the part of its wall above ground. */
function opening(id: string, node: FlowNode, outside: FlowNode, area: number, from: number, to: number): FlowConnection {
  const middle = (from + to) / 2, height = to - from;
  return {
    id, fromNodeId: node.id, toNodeId: outside.id,
    flowArea: area,
    // The area is already what passes the flow, so friction has nothing to
    // add: a wide, short passage
    hydraulicDiameter: height, length: 0.1, elevation: 0,
    fromElevation: middle - node.elevation, toElevation: middle - outside.elevation,
    fromOpeningHeight: height, toOpeningHeight: height,
    resistanceCoeff: FORM_LOSS, breakDischargeCoeff: DISCHARGE,
    massFlowRate: 0,
  };
}

export const leakId = (nodeId: string, face?: string): string => `leak-${nodeId}${face ? `-${face}` : ''}`;
export const ventId = (nodeId: string): string => `${nodeId}-vent`;

/**
 * Opens a building's rooms to what is around it: each one's leaks, its blowout
 * panel if it has them, and its duct to the exhaust fan. `scatter` draws a
 * panel's or a filter's strength; `windSpeed` is m/s at 10 m.
 */
export function openBuilding(
  building: Shell & { id: string; label?: string; sealing?: string; steelForm?: string; ventArea?: number; ventPressure?: number; fanRunning?: boolean } & ExhaustSpec,
  rooms: readonly FlowNode[], outsideId: string, state: SimulationState, scatter: () => number, windSpeed: number,
): void {
  if (!(windSpeed >= 0)) throw new Error(`[Leakage] a wind of ${windSpeed} m/s`);
  const outside = state.flowNodes.get(outsideId);
  if (!outside) throw new Error(`[Leakage] '${building.id}' stands in '${outsideId}', which has no fluid`);
  const { perimeter, roof } = shellAreas(building);
  const exposed = rooms.map((node, k) => {
    const top = node.elevation + node.height!;
    const bottom = Math.max(node.elevation, node.groundHeight ?? node.elevation);
    const wall = perimeter * Math.max(0, top - bottom), over = k === rooms.length - 1 ? roof : 0;
    return { node, top, bottom, wall, over, envelope: wall + over };
  }).filter(r => r.top > r.bottom);          // the rest are cellars
  const whole = exposed.reduce((s, r) => s + r.envelope, 0);
  // Inside another building there is none
  const wind = outside.isBoundary && windSpeed > 0
    ? windPressureAt(Math.max(...exposed.map(r => r.top - (r.node.groundHeight ?? 0))), windSpeed) : 0;
  const faces = FACES[building.shape === 'rectangle' ? 'rectangle' : 'cylinder'];
  exposed.forEach(({ node, top, bottom, wall, over, envelope }) => {
    const parts: Array<{ face?: string; area: number; cp: number }> = wind > 0
      ? [...faces.walls.map(f => ({ face: f.name, area: wall * f.share, cp: f.cp })), ...(over > 0 ? [{ face: 'roof', area: over, cp: faces.roof }] : [])]
      : [{ area: envelope, cp: 0 }];
    for (const { face, area, cp } of parts) {
      const leak: LeakState = {
        buildingId: building.id, ...(face ? { face } : {}), envelope: area,
        asBuilt: SEALING[sealingOf(building)].opening, sealDamage: 0, worstLoad: 0,
        ...(building.steelForm === 'plate' ? { plate: true as const } : {}),
      };
      state.flowConnections.push({
        ...opening(leakId(node.id, face), node, outside, leakArea(leak).total, bottom, top), leak,
        ...(cp !== 0 ? { windPressure: cp * wind } : {}),
      });
    }
    exhaustRoom(building, node, state.flowNodes.get('atmosphere')!, envelope / whole, state, scatter);

    const area = building.ventArea ?? 0;
    if (!(area > 0)) return;
    const rated = (building.ventPressure ?? 0) * 1e5;
    if (!(rated > 0)) throw new Error(`[Leakage] '${building.id}' has blowout panels and no pressure for them to let go at`);
    const id = ventId(node.id), side = Math.min(Math.sqrt(area), top - bottom), strength = scatter();
    // High in the wall
    state.flowConnections.push({
      ...opening(`flow-${id}`, node, outside, area, top - side, top), ventOf: building.id,
    });
    state.components.valves.set(id, {
      id, position: 0, failPosition: 0, connectedFlowPath: `flow-${id}`, blowoutOpen: false,
      blowout: { differential: rated * strength, ratedDifferential: rated, scatter: strength, fromNodeId: node.id, toNodeId: outside.id },
    });
  });
}

/** The load on the wall over what it holds as hot as it is, pushed out or in. */
function wallLoad(node: FlowNode, wall: BurstState, state: SimulationState): number {
  const gauge = node.fluid.pressure - externalPressureFor(node, state, wall);
  return Math.abs(gauge) / effectiveThreshold(wall, gauge < 0);
}

/**
 * Ages the seals and opens the tears, on accepted steps. The seals are taken to
 * be as hot as the gas inside: they sit in steel hatches and sleeves, which
 * follow it in minutes, and not in the metre of concrete.
 */
export class BuildingLeakOperator implements ConstraintOperator {
  name = 'BuildingLeak';
  postAcceptOnly = true;

  applyConstraints(state: SimulationState, dt?: number): SimulationState {
    if (dt === undefined || !(dt > 0) || !state.flowConnections.some(c => c.leak)) return state;
    const next = cloneSimulationState(state);
    for (const conn of next.flowConnections) {
      if (!conn.leak) continue;
      const node = next.flowNodes.get(conn.fromNodeId)!;
      const wall = next.burstStates?.get(node.id);
      // Once it has burst, the break is how far it opened
      const load = wall && !wall.isBurst ? wallLoad(node, wall, next) : 0;
      conn.leak = {
        ...conn.leak,
        sealDamage: conn.leak.sealDamage + dt * sealDamageRate(node.fluid.temperature),
        worstLoad: Math.max(conn.leak.worstLoad, load),
      };
      conn.flowArea = leakArea(conn.leak).total;
    }
    return next;
  }
}
