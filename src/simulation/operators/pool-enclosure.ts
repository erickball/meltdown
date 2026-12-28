/**
 * Radiation in the space over a spent-fuel rack: between what lies at the
 * bottom of it, the pool's walls and its cover.
 *
 * AT THE BOTTOM is the water, where it stands over the fuel; else the mouths of
 * the passages between the rods. Those are black: light falling in does not
 * come out again. The heat reaches the mouth from the middle of the top section
 * by the same way it goes from section to section (rod-axial-heat.ts), so the
 * rack does not radiate as its plan area at the temperature of its hottest
 * rods. As the water comes up through that half section it takes over the
 * bottom in proportion.
 *
 * THE COVER is a slab, or there is none and the sky (whatever the pool stands
 * in) is there in its place, black, at its own temperature.
 *
 * Bottom, walls and cover are a box of three grey surfaces, the walls as one.
 * Its height is what stands over the water or the rack, so it follows the
 * level. The surfaces' radiosities are eliminated from the network
 * (star-mesh), which leaves an area for every pair: Q = sigma X (Ta^4 - Tb^4).
 *
 * A COVER THAT HAS FALLEN IN lies in pieces on the rack. They hide `rubble` of
 * it: that share of the passages heats their undersides, and their tops face
 * the space in its place.
 *
 * Left out: steam in the space absorbing some of it, the vent's opening, and
 * what the sides of the rack give the walls beside it.
 */
import type { PoolEnclosure, SimulationState } from '../types';
import { SIGMA_SB } from '../graphite';
import { nodeVoidProfile } from './phase-profile';

const WATER_EMISSIVITY = 0.95;

/** Share of what one of two equal squares facing each other gives off that
 *  falls on the other; `x` = their side over the distance between them. */
export function facingSquares(x: number): number {
  if (!Number.isFinite(x)) return 1;
  const s = Math.sqrt(1 + x * x);
  return 2 / (Math.PI * x * x) * (Math.log(s * s / Math.sqrt(1 + 2 * x * x)) + 2 * x * s * Math.atan(x / s) - 2 * x * Math.atan(x));
}

/** Froth level in the pool, m above its floor. */
export function poolSurface(state: SimulationState, poolId: string): number {
  const node = state.flowNodes.get(poolId);
  if (!node) throw new Error(`[PoolEnclosure] pool '${poolId}' has no flow node.`);
  const phase = node.fluid.phase;
  return phase === 'vapor' ? 0 : phase === 'liquid' ? Infinity : nodeVoidProfile(node).level;
}

type Body = PoolEnclosure['from'];

/** Exchange area between two of the bodies round the space, m2. */
export function enclosureArea(state: SimulationState, e: PoolEnclosure): number {
  const level = poolSurface(state, e.poolId);
  const height = e.depth - Math.max(e.rackTop, level);
  const plan = e.side * e.side;
  const across = plan * (height > 0 ? facingSquares(e.side / height) : 1);

  // How much of the bottom is rack
  const open = Math.max(0, Math.min(1, (e.rackTop - level) / e.reach));
  const top = state.thermalNodes.get(e.rackNodeId);
  if (!top || !(top.initialMass! > 0)) throw new Error(`[PoolEnclosure] '${e.rackNodeId}' is missing, or has no as-built mass.`);
  const rods = e.rodEmissivity * e.rodArea * top.mass / top.initialMass!;
  const grey = (area: number, emissivity: number): number => area * emissivity / (1 - emissivity);

  // Conductances: the bodies, then the radiosities at the bottom, wall and cover
  const at: Record<Body, number> = { rack: 0, water: 1, wall: 2, cover: 3, rubble: 7 };
  const n = 9, G = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  const join = (a: number, b: number, g: number): void => { G[a][b] += g; G[b][a] += g; };
  // (7 and 8: the pieces, and the radiosity over them)
  const hidden = open * (e.rubble ?? 0);
  if (open > 0 && rods > 0) {
    const mouth = 1 / (e.reach / (4 / 3 * e.hydraulicDiameter * e.channelArea) + 1 / rods);
    join(0, 4, (open - hidden) * mouth);
    if (hidden > 0) join(0, 7, 1 / (1 / (hidden * mouth) + 1 / grey(hidden * plan, e.wallEmissivity)));
  }
  if (open < 1) join(1, 4, (1 - open) * grey(plan, WATER_EMISSIVITY));
  if (height > 0) join(2, 5, grey(4 * e.side * height, e.wallEmissivity));
  const cover = e.coverEmissivity === undefined ? 3 : 6;   // (the sky has no surface of its own)
  if (cover === 6) join(3, 6, grey(plan, e.coverEmissivity!));
  join(4, cover, (1 - hidden) * across);
  join(4, 5, (1 - hidden) * (plan - across));
  if (hidden > 0) {
    join(7, 8, grey(hidden * plan, e.wallEmissivity));
    join(8, cover, hidden * across);
    join(8, 5, hidden * (plan - across));
  }
  join(cover, 5, plan - across);
  for (const k of [4, 5, 6, 8]) {
    const all = G[k].reduce((s, g) => s + g, 0);
    if (!(all > 0)) continue;
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) if (i !== j && i !== k && j !== k) G[i][j] += G[i][k] * G[k][j] / all;
    }
    for (let i = 0; i < n; i++) G[i][k] = G[k][i] = 0;
  }
  const X = G[at[e.from]][at[e.to]];
  if (!Number.isFinite(X)) throw new Error(`[PoolEnclosure] ${e.poolId}: ${e.from} to ${e.to} exchange over ${X} m2 with the water at ${level} m.`);
  return X;
}

/** Heat from a body at Ta to one at Tb, W. */
export function enclosureHeat(state: SimulationState, e: PoolEnclosure, Ta: number, Tb: number): number {
  return SIGMA_SB * enclosureArea(state, e) * (Ta ** 4 - Tb ** 4);
}

/** The same as a conductance (W/K): T1^4 - T2^4 divided by T1 - T2. */
export function enclosureConductance(state: SimulationState, e: PoolEnclosure, Ta: number, Tb: number): number {
  return SIGMA_SB * enclosureArea(state, e) * (Ta + Tb) * (Ta * Ta + Tb * Tb);
}
