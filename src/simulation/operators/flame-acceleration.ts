/**
 * How fast a premixed flame crosses a gas space.
 *
 * The laminar burning velocity S_L (combustion.ts) is how fast a smooth flame eats
 * into still gas. Three things make the flame cross a room faster than that:
 *
 *  1. EXPANSION. Burnt gas takes sigma times the room, so it pushes the flame and
 *     the gas ahead of it along. With the gas behind at rest, a flame burning at S
 *     goes at sigma S and drives the gas ahead at (sigma - 1) S.
 *  2. TURBULENCE. That gas, driven past walls and obstacles, is stirred by their
 *     drag, and a stirred flame burns faster, which drives the gas faster.
 *  3. FOLDING. Gas goes fast down the middle of a gap and slowly by the surfaces,
 *     so the flame is drawn out into tongues, with more area to burn on.
 *
 * and one thing stops it: the burnt gas cannot be driven out behind faster than its
 * own speed of sound (a "choked" flame, 500-700 m/s where it was measured).
 *
 * TURBULENCE. Per unit mass, drag feeds in h U^3 / 2, h being velocity heads lost per
 * metre, and eddies of size l use up 0.302 u'^3 / l (k-epsilon's constants). So
 *     u'/U = (h l / 0.604)^(1/3),   l = 0.07 D,   D = 4 x volume / area touched,
 * once the flow has gone far enough, and sqrt(1 - exp(-L h / 3(u'/U)^2)) of it after a
 * distance L from rest. Burning velocity by Bray (Proc. R. Soc. A 431, 1990), which
 * the explosion code FLACS has used: S_T = 0.875 u' K^-0.392, K = 0.157 (u'/S_L)^2
 * (u' l / nu)^-0.5, which multiplied out is
 *     S_T = 1.81 S_L^0.784 u'^0.412 (l / nu)^0.196.
 * It is for well stirred gas and is nothing in still gas, so S_L is added to it.
 * With u' in proportion to S_T itself this is an equation for S_T, and as the power
 * is below one it has exactly one answer.
 *
 * FOLDING. Take c = u'/U for how uneven the flow is too. Tongues get ahead of the
 * flame by the surfaces at c U, until what they left behind, D/4 thick, has burnt
 * (D/4S) or the room ends (L / front speed), whichever is less, added as rates. Their
 * sides are 4/D of area for each metre. The area over a flat flame's, F, is then
 *     F = 1 + 1 / (1/(r F) + sigma/(r N)),   r = c (sigma - 1),   N = 4L/D,
 * a quadratic. Below r = 1 it settles near 1/(1 - r) however long the room; above, it
 * grows with the distance. That is why flames are seen to run away only in mixtures
 * that expand enough, and in less of them the more is in the way.
 *
 * COMPARED with the FLAME channel, half the size of an ice condenser's upper plenum
 * (NUREG/CR-5275, Table 6.1; closed on top): within a quarter with baffles at 15% H2,
 * within 70% bare at 18-30%, and three to four times too fast bare at 12-13%.
 * scripts/check-flame-acceleration.ts holds it to that. Nothing was fitted to it,
 * but how far apart the baffles stood is a guess.
 *
 * IN A PIPE, or a tube, the flame runs to an open end. Its bends and tees are in the way
 * by what they cost the flow (FlowNode.fittings, heads), spread along its length.
 *
 * GUESSES: the factor CLOSED_ROOM_FLOW, the one drag coefficient, c doing both jobs,
 * and l as the eddy size in a room as in a duct. LEFT OUT: shocks, and detonation (detonation.ts says when one would start);
 * flames going out in narrow gaps or when stirred too hard; gas let out sideways,
 * which slows a flame a great deal; buoyancy, which carries the weakest ones.
 * And in a long smooth pipe the flow is taken as settled after ten diameters or so,
 * where a real flame goes on gaining speed for many more. A pipe that is shut at its
 * end is taken as open too, and a valve stirs only the gas in its own body.
 */

import type { FlowNode, SimulationState, ConvectionConnection } from '../types';
import {
  mixtureCv, steamIdealCv, steamNcgViscosity, totalMass, totalMoles, type GasComposition,
} from '../gas-properties';
import { nodeGasVolume } from '../mixture-properties';
import { massScale } from './rate-operators';

const R = 8.314;
const WATER_MOLAR_MASS = 0.018015;
/** Where the burnt gas's heat capacity is taken, K, as in combustion.ts. */
const FLAME_CP_TEMPERATURE = 2000;
/** J/mol burnt at constant pressure, the steam staying steam. */
const HEAT_OF_COMBUSTION_H2 = 241.8e3, HEAT_OF_COMBUSTION_CO = 283.0e3;

/** Fanning friction factor of a smooth wall at the Reynolds numbers of a room. Its 0.23 power is what tells. */
const WALL_FRICTION = 0.005;
/** The same for something standing in the way: a cylinder across the flow has a drag
 *  coefficient of 1 on its width, which is 1/pi of its surface. */
const OBSTACLE_FRICTION = 1 / Math.PI;
/** How fast the gas ahead goes in a closed room, over (sigma - 1) S: all of that at the
 *  start and none at the far wall, where it has nowhere to go. */
export const CLOSED_ROOM_FLOW = 0.5;

export interface FlameSpace {
  /** m2 of surface the gas touches, per m3. */
  areaPerVolume: number;
  /** Velocity heads lost per metre. */
  drag: number;
  /** m the flame has to go. */
  path: number;
  /** How fast the gas ahead goes, over (sigma - 1) S: 1 running to an open end, CLOSED_ROOM_FLOW shut in. */
  gasFlow: number;
}

/**
 * The space a node gives a flame. Surfaces are those the simulation exchanges heat
 * with: what stands in the gas (`obstacle`) gets in its way, the rest it runs along.
 * A node with none has its flow passage's own walls. The flame goes the length of a
 * pipe or a tube, and across anything else, taken as a cube.
 */
export function flameSpace(state: SimulationState, node: FlowNode, touching: readonly ConvectionConnection[]): FlameSpace {
  let area = 0, drag = 0;
  for (const c of touching) {
    const a = c.surfaceArea * massScale(state, c.scaleWithMassOf);
    area += a;
    drag += a * (c.obstacle ? OBSTACLE_FRICTION : WALL_FRICTION);
  }
  if (!(area > 0)) {
    area = 4 * node.volume / node.hydraulicDiameter;
    drag = area * WALL_FRICTION;
  }
  const areaPerVolume = area / node.volume, length = node.passageLength;
  if (length === undefined) {
    return { areaPerVolume, drag: drag / node.volume, path: Math.cbrt(node.volume), gasFlow: CLOSED_ROOM_FLOW };
  }
  return { areaPerVolume, drag: drag / node.volume + (node.fittings ?? 0) / length, path: length, gasFlow: 1 };
}

export interface FlameMixture {
  /** Volume of the burnt gas over the unburnt, at one pressure. */
  expansion: number;
  /** m/s, speed of sound in the burnt gas. */
  burntSoundSpeed: number;
  /** m2/s, of the unburnt gas. */
  viscosity: number;
}

/** What a flame makes of `ncg` and `steamMoles` of steam in `volume` m3 at `T`. */
export function flameMixture(ncg: GasComposition, steamMoles: number, T: number, volume: number): FlameMixture {
  const dry = totalMoles(ncg), moles = dry + steamMoles, fuel = ncg.H2 + ncg.CO;
  const burnt = Math.min(1, 2 * ncg.O2 / fuel);
  const cp = R + (dry * mixtureCv(ncg, FLAME_CP_TEMPERATURE) + steamMoles * steamIdealCv(FLAME_CP_TEMPERATURE)) / moles;
  const Tb = T + burnt * (ncg.H2 * HEAT_OF_COMBUSTION_H2 + ncg.CO * HEAT_OF_COMBUSTION_CO) / (moles * cp);
  const molesAfter = moles - burnt * fuel / 2;
  const mass = totalMass(ncg) + steamMoles * WATER_MOLAR_MASS;
  return {
    expansion: Tb / T * molesAfter / moles,
    burntSoundSpeed: Math.sqrt(cp / (cp - R) * R * Tb * molesAfter / mass),
    viscosity: steamNcgViscosity(ncg, steamMoles, steamMoles * WATER_MOLAR_MASS / volume, T) * volume / mass,
  };
}

/** Speed of the flame over the ground, m/s, in gas of laminar burning velocity `laminar`. */
export function flameSpeed(laminar: number, mixture: FlameMixture, space: FlameSpace): number {
  if (!(laminar > 0)) return 0;
  const { expansion, burntSoundSpeed, viscosity } = mixture;
  const eddy = 0.07 * 4 / space.areaPerVolume;
  const settled = Math.cbrt(space.drag * eddy / 0.604);
  const unevenness = space.gasFlow * settled * Math.sqrt(-Math.expm1(-space.path * space.drag / (3 * settled ** 2)));
  // (Heat of combustion over cp is thousands of degrees a mole: short of 13,000 K gas expands on burning)
  if (!(expansion > 1)) throw new Error(`[Flame] burning shrinks the gas: ${JSON.stringify(mixture)}`);
  const r = unevenness * (expansion - 1);

  // expansion F^2 + (N - expansion - r N) F - N = 0
  const N = space.areaPerVolume * space.path, b = N * (1 - r) - expansion;
  const folding = (-b + Math.sqrt(b * b + 4 * expansion * N)) / (2 * expansion);

  // S = laminar + k S^0.412, by Newton from above, where it cannot overshoot
  const k = 1.81 * Math.pow(laminar, 0.784) * Math.pow(r * folding, 0.412) * Math.pow(eddy / viscosity, 0.196);
  let S = 2 * laminar + Math.pow(2 * k, 1 / 0.588);
  for (let i = 0; ; i++) {
    const turbulent = k * Math.pow(S, 0.412), next = S - (S - laminar - turbulent) / (1 - 0.412 * turbulent / S);
    if (Math.abs(next - S) <= 1e-10 * S) { S = next; break; }
    if (i === 50) throw new Error(`[Flame] no burning velocity found: laminar ${laminar} m/s, ${JSON.stringify({ mixture, space })}`);
    S = next;
  }
  return 1 / (1 / (expansion * S * folding) + 1 / burntSoundSpeed);
}

/** Whether a flame's own pace has reached the speed of sound in the burnt gas (the two are in series in flameSpeed). */
export const choked = (f: { speed: number; burntSoundSpeed: number }): boolean => f.speed >= f.burntSoundSpeed / 2;

/** How a flame goes through a node. */
export interface NodeFlame {
  /** m/s over the ground, and how often that would take it across (1/s). */
  speed: number; rate: number;
  burntSoundSpeed: number; areaPerVolume: number;
}

/** The flame a node would have, from its gas (`gas`, the node itself unless its water is apart) and what stands in it. */
export function nodeFlame(
  state: SimulationState, node: FlowNode, gas: FlowNode, touching: readonly ConvectionConnection[], steamMoles: number, laminar: number,
): NodeFlame | undefined {
  if (!(laminar > 0)) return undefined;
  const mixture = flameMixture(gas.fluid.ncg!, steamMoles, gas.fluid.temperature, nodeGasVolume(gas));
  const space = flameSpace(state, node, touching);
  const speed = flameSpeed(laminar, mixture, space);
  return { speed, rate: speed / space.path, burntSoundSpeed: mixture.burntSoundSpeed, areaPerVolume: space.areaPerVolume };
}
