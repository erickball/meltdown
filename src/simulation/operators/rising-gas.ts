/**
 * The gas going up through a rod bundle that stands partly or wholly out of
 * the water.
 *
 * Fuel standing out of the water is not cooled by the average gas of the room
 * it is in. What passes over it is what comes up between the rods, and that
 * gets hotter all the way: at the top of a half-uncovered bundle it has taken
 * up as much heat as the lower half needed to boil it. So the bundle is cut
 * into sections one above the other (each a clad node with a convection
 * connection of its own, naming the bundle in `risingGas`), and the gas is
 * followed up through them:
 *
 *   W cp dT_gas = h (T_clad - T_gas) dA
 *
 * which over a section of uniform clad temperature is
 *   T_out = T_clad - (T_clad - T_in) exp(-h A / (W cp)).
 * As W goes to zero the gas leaves at the clad temperature and carries off
 * nothing. All the heat goes to the node the bundle stands in.
 *
 * How much gas comes up depends on whether water closes the bottom.
 *
 *  - Water in the bundle: only the steam made in the water
 *    (PhaseTraffic.boiling, which knows cold water from boiling). A lumped
 *    node also boils water with the heat of the dry part, and that steam did
 *    not come up through it: rodHeat says how much of the heat that is. Each
 *    section is passed only by the steam made below it and on it.
 *  - The water below the bundle: a draught. Gas from the room comes in under
 *    the lower edge, through the gap between it and the water, and is driven
 *    by the hot column being lighter than the gas outside:
 *      integral (rho_room - rho) g dz = loss in the gap + rod friction
 *    With a bundle colder than the room it runs the other way, downwards.
 *    The gap closes as the water reaches the bundle, so the draught dies away
 *    as the steam takes over.
 *
 * Heat also goes from one section to the next along the rods, mostly by
 * radiation: rod-axial-heat.ts. Not modelled: gas mixing down into the bundle
 * from above while water closes the bottom.
 */
import type { ConvectionConnection, FlowNode, SimulationState } from '../types';
import {
  type ConvectionNodeProps, convectionPairHeat, effectiveSurfaceAreas, makeConvectionNodeProps, naturalConvectionCoeff, vaporPropsFor,
} from './rate-operators';
import { levelOf, nodeVoidProfile, steamRising } from './phase-profile';
import { nodeGasVolume } from '../mixture-properties';
import { churchillFrictionFactor } from '../pipe-friction';
import { mixtureCp, mixtureThermalConductivity, mixtureViscosity, steamInGasCpMolar, M_H2O_KG_PER_MOL } from '../gas-properties';
import { waterThermalConductivity, waterViscosity } from '../steam-transport';

const G = 9.81;
/** Sharp-edged gap under the bundle. */
const GAP_DISCHARGE = 0.62;

/** What the gas is when it reaches each section, and how much of it there is. */
export interface RisingGas {
  /** kg/s leaving the bundle, never negative. */
  flow: number;
  /** The same past the exposed part of each section, by connection id. */
  past: Map<string, number>;
  /** Which way it goes. */
  up: boolean;
  /** Steam off the water in the bundle, or the room's own gas. */
  steam: boolean;
  /** Temperature at which it enters each section, by connection id (K). */
  inlet: Map<string, number>;
}

/** The gas against one section's rods: its transport properties at the rods'
 *  temperature (the film), and its heat capacity wherever it is asked for. */
interface Film { wall: number; k: number; mu: number; rho: number; cp: (T: number) => number }

function filmAt(node: FlowNode, wall: number, steam: boolean, cache?: ConvectionNodeProps): Film {
  const room = vaporPropsFor(node, cache);
  const ncg = node.fluid.ncg;
  const x = steam || !ncg ? 0 : room.nNcg / (room.nNcg + room.nSteam);
  const M = steam ? M_H2O_KG_PER_MOL : room.M;
  const cooler = node.fluid.temperature / wall;
  // Steam's own density: its share of the room's moles, expanded to the film
  const rhoSteam = room.rho_g * (1 - x) * M_H2O_KG_PER_MOL / room.M * cooler;
  const water = x < 1;
  const k = (water ? (1 - x) * waterThermalConductivity(wall, rhoSteam) : 0) + (x > 0 ? x * mixtureThermalConductivity(ncg!, wall) : 0);
  const mu = (water ? (1 - x) * waterViscosity(wall, rhoSteam) : 0) + (x > 0 ? x * mixtureViscosity(ncg!, wall) : 0);
  if (!(k > 0) || !(mu > 0)) throw new Error(`[RisingGas] '${node.id}': gas at ${wall} K has k=${k}, mu=${mu}.`);
  return {
    wall, k, mu, rho: room.rho_g * M / room.M * cooler,
    cp: T => ((water ? (1 - x) * steamInGasCpMolar(T) : 0) + (x > 0 ? x * mixtureCp(ncg!, T) : 0)) / M,
  };
}

/** What the exposed part of one section gives gas coming in at `inlet` (W),
 *  the temperature that leaves it at, and its mean on the way: it closes on
 *  the rods exponentially, so gas that hardly moves is at the rods' own. */
function sectionHeat(
  conn: ConvectionConnection, film: Film, inlet: number, flow: number, area: number,
): { heat: number; outlet: number; mean: number } {
  if (!(area > 0)) return { heat: 0, outlet: inlet, mean: inlet };
  if (!(flow > 0)) return { heat: 0, outlet: film.wall, mean: film.wall };
  const { wall, k, mu } = film, D = conn.flowHydraulicDiameter!;
  const cp = film.cp(0.5 * (wall + inlet));
  const Re = flow * D / (conn.flowPassageArea! * mu);
  const forced = (conn.bundleFactor ?? 1) * 0.023 * Math.pow(Re, 0.8) * Math.pow(cp * mu / k, 0.4) * k / D;
  const natural = naturalConvectionCoeff((wall - inlet) / wall, film.rho, mu, k, cp, D);
  const h = Math.cbrt(natural ** 3 + forced ** 3);
  const transfers = h * area / (flow * cp);
  const taken = -Math.expm1(-transfers) * (wall - inlet);
  return { heat: flow * cp * taken, outlet: inlet + taken, mean: wall - taken / transfers };
}

/** Root of a function that falls from f(0) >= 0 to f(top) <= 0 (Illinois). */
function fallingRoot(f: (x: number) => number, f0: number, top: number, what: string): number {
  let a = 0, fa = f0, b = top, fb = f(top), side = 0;
  if (fb >= 0) return top;
  for (let i = 0; i < 100; i++) {
    const x = b - fb * (b - a) / (fb - fa);
    const fx = f(x);
    if (!Number.isFinite(fx)) throw new Error(`[RisingGas] ${what}: ${fx} at ${x} kg/s.`);
    if (fx === 0 || Math.abs(fx) <= 1e-9 * Math.abs(f0)) return x;
    if (fx > 0) { a = x; fa = fx; if (side === 1) fb /= 2; side = 1; }
    else { b = x; fb = fx; if (side === -1) fa /= 2; side = -1; }
    if (b - a <= 1e-12 * top) return x;
  }
  throw new Error(`[RisingGas] ${what}: no balance found between 0 and ${top} kg/s (f(0)=${f0}).`);
}

/** Follow the gas through one bundle. */
function solveColumn(state: SimulationState, id: string, cache?: ConvectionNodeProps): RisingGas {
  const conns = state.convectionConnections.filter(c => c.risingGas?.column === id)
    .sort((a, b) => a.tubeBottomElevation! - b.tubeBottomElevation!);
  const node = state.flowNodes.get(conns[0].flowNodeId)!;
  const T0 = node.fluid.temperature;
  const wall = (c: ConvectionConnection): number => state.thermalNodes.get(c.thermalNodeId)!.temperature;
  const inlet = new Map<string, number>();
  const dry = conns.map(c => effectiveSurfaceAreas(c, node).vaporArea);
  const phase = node.fluid.phase;
  const level = phase === 'vapor' ? 0 : phase === 'liquid' ? Infinity
    : nodeVoidProfile(node).level;
  const gap = conns[0].tubeBottomElevation! - level;

  const steam = !(gap > 0);
  const films = conns.map((c, i) => dry[i] > 0 ? filmAt(node, wall(c), steam, cache) : undefined);

  /** One pass through the exposed part: the heat taken up, how much less than
   *  the room's gas the column weighs, and the friction on the rods (Pa). */
  const past = new Map<string, number>();
  const march = (flows: (i: number) => number, up: boolean): { heat: number; lift: number; friction: number } => {
    let T = T0, heat = 0, lift = 0, friction = 0, before = 0;
    for (let i = 0; i < conns.length; i++) {
      const j = up ? i : conns.length - 1 - i;
      const c = conns[j], film = films[j], flow = flows(j);
      // Steam joining on the way is no hotter than the water it comes from
      if (flow > before) T = (T * before + T0 * (flow - before)) / flow;
      before = flow;
      past.set(c.id, flow);
      inlet.set(c.id, T);
      if (!film) continue;
      const out = sectionHeat(c, film, T, flow, dry[j]);
      heat += out.heat;
      if (gap > 0) {
        const rhoRoom = vaporPropsFor(node, cache).rho_g;
        const length = c.tubeHeight! * dry[j] / c.surfaceArea;
        const mean = out.mean;
        lift += rhoRoom * (1 - T0 / mean) * G * length;
        if (flow > 0) {
          const D = c.flowHydraulicDiameter!, A = c.flowPassageArea!;
          friction += churchillFrictionFactor(flow * D / (A * film.mu), 0) * length / D * flow * flow / (2 * rhoRoom * T0 / mean * A * A);
        }
      }
      T = out.outlet;
    }
    return { heat, lift, friction };
  };

  if (gap > 0) {
    const still = march(() => 0, true).lift;
    const up = still >= 0;
    const drive = Math.abs(still);
    if (!(drive > 0)) return { flow: 0, past, up, steam: false, inlet };
    const rho = vaporPropsFor(node, cache).rho_g;
    const opening = GAP_DISCHARGE * gap * conns[0].risingGas!.edge;
    // No column can lift (or sink) more than one all at its hottest (coldest)
    // rod's temperature, so what that would drive is as much as can flow
    let most = 0;
    for (const [i, c] of conns.entries()) {
      if (!films[i]) continue;
      const T = up ? Math.max(...conns.map(wall)) : Math.min(...conns.map(wall));
      most += rho * Math.abs(1 - T0 / T) * G * c.tubeHeight! * dry[i] / c.surfaceArea;
    }
    const top = opening * Math.sqrt(2 * rho * most);
    const flow = fallingRoot(w => {
      const m = march(() => w, up);
      return (up ? m.lift : -m.lift) - m.friction - (w / opening) ** 2 / (2 * rho);
    }, drive, top, `draught through '${id}'`);
    march(() => flow, up);
    return { flow, past, up, steam: false, inlet };
  }

  const flows = node.phaseTraffic
    ? steamRising(node.phaseTraffic, levelOf(node, node.volume - nodeGasVolume(node)), conns.map(c => c.tubeBottomElevation! + c.tubeHeight!))
    : conns.map(() => 0);
  march(i => flows[i], true);
  return { flow: flows[flows.length - 1], past, up: true, steam: true, inlet };
}

/** The gas in the bundle this connection is a section of. */
export function risingGasFor(state: SimulationState, conn: ConvectionConnection, cache?: ConvectionNodeProps): RisingGas {
  const id = conn.risingGas!.column;
  let gas = cache?.rising.get(id);
  if (!gas) {
    gas = solveColumn(state, id, cache);
    cache?.rising.set(id, gas);
  }
  return gas;
}

/** Heat the exposed part of a section gives the gas passing it (W). */
export function risingGasHeat(
  state: SimulationState, conn: ConvectionConnection, node: FlowNode, wall: number, area: number,
  cache?: ConvectionNodeProps,
): number {
  const gas = risingGasFor(state, conn, cache);
  const flow = gas.past.get(conn.id)!;
  if (!(area > 0) || !(flow > 0)) return 0;
  return sectionHeat(conn, filmAt(node, wall, gas.steam, cache), gas.inlet.get(conn.id)!, flow, area).heat;
}

/** What the rod bundles standing in a node give it. */
export interface RodHeat {
  /** W to the gas passing the exposed parts. */
  dry: number;
  /** W to the water, section by section, and the heights it is given over. */
  wet: Array<{ id: string; lo: number; hi: number; heat: number }>;
}

/** Heat each node is taking from the rod bundles in sections standing in it,
 *  by node id. */
export function rodHeat(state: SimulationState): Map<string, RodHeat> {
  const heat = new Map<string, RodHeat>();
  const conns = state.convectionConnections.filter(c => c.risingGas);
  if (conns.length === 0) return heat;
  const cache = makeConvectionNodeProps(state);
  for (const c of conns) {
    const node = state.flowNodes.get(c.flowNodeId)!;
    let at = heat.get(node.id);
    if (!at) heat.set(node.id, at = { dry: 0, wet: [] });
    const wall = state.thermalNodes.get(c.thermalNodeId)!.temperature;
    const area = effectiveSurfaceAreas(c, node);
    const dry = risingGasHeat(state, c, node, wall, area.vaporArea, cache);
    at.dry += dry;
    if (node.fluid.phase !== 'two-phase' || !(area.liquidArea > 0)) continue;
    // (An implicit pair gave the step its own duty)
    const total = c.implicitThisStep ? c.implicitDuty! : convectionPairHeat(state, c, cache);
    // In the section the froth ends in, below the surface
    const lo = c.tubeBottomElevation!, top = lo + c.tubeHeight!, level = nodeVoidProfile(node).level;
    at.wet.push({ id: c.id, lo, hi: level > lo && level < top ? level : top, heat: total - dry });
  }
  return heat;
}
