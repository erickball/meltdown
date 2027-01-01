/**
 * The gas in a pebble bed, where several surfaces share one node of it.
 *
 * The rings of one level of a core, and the reflector round them, all stand in
 * the same gas node. Pebbles have so much surface that gas takes up their
 * temperature within a few centimetres, so if every surface met the node's one
 * average gas, still helium would carry heat from the hot middle of the bed to
 * its edge several times as well as the bed itself does. Gas can only take
 * heat where it goes.
 *
 * So each surface has gas of its own, T_i, a share f_i of the node's (by
 * wetted area: the voids are alike, so gas and flow divide as surface does):
 *
 *   h_i A_i (Ts_i - T_i) = f_i Q + f_i W cp (T_i - T) + sum_j D_ij (T_i - T_j)
 *   sum f_i T_i = T,   Q = sum h_i A_i (Ts_i - T_i)
 *
 * The node warms by Q as a whole; a stream hotter than the node's average has
 * taken up more than its share, which the flow W through the node carries off;
 * and D is what the streams exchange, weaving between the pebbles. D is also
 * the flow's doing: sideways dispersion, a conductivity G cp d / Pe over the
 * same shape as the bed conduction between the two. With no flow each surface
 * settles with its own gas and heat crosses the bed by conduction alone (the
 * gas's own conduction is in bedEffectiveConductivity). With one surface it is
 * h A (Ts - T).
 *
 * Not modelled: gas turning over inside one level with nothing going through
 * it, which a pressurised bed that has lost its circulators would do.
 *
 * All of it is linear in the temperatures, given the films, and dQ_i/dTs_j is
 * symmetric: bedGasCoupling, for the solver's stiff pairs.
 */
import type { ConvectionConnection, SimulationState } from '../types';
import { type ConvectionNodeProps, effectiveSurfaceAreas, massScale, vaporPropsFor, vaporWallHeatTransfer } from './rate-operators';

/** Peclet number (on pebble diameter) of sideways dispersion in a packed bed
 *  at Reynolds numbers above ~100, where it no longer varies: a fluid parcel is
 *  shoved aside about a radius at each layer. */
const LATERAL_PECLET = 10;

/** Nusselt number of a sphere in gas that is not moving: conduction alone. The
 *  films for moving gas go to nothing with the flow and the temperature
 *  difference, and in the voids of a bed this is what is left. */
const STILL_NUSSELT = 2;

/** The surfaces round one node of bed gas, and the bed between them. */
export interface BedGas {
  surfaces: ConvectionConnection[];
  links: Array<{ i: number; j: number; shapeFactor: number; scaleWithMassOf?: string }>;
  diameter: number;
  voidFraction: number;
  /** The last answer, and what it was the answer to. */
  last?: { temperatures: number[]; flow: number; answer: Answer };
}

interface Answer { heat: number[]; coupling: number[][] }

/** Every node of bed gas that more than one surface stands in: surfaces joined
 *  through a bed whose voids that node fills. */
export function bedGases(state: SimulationState): Map<string, BedGas> {
  const beds = new Map<string, BedGas>();
  let at: Map<string, ConvectionConnection> | undefined;
  for (const c of state.thermalConnections) {
    const p = c.packedBed;
    if (!p) continue;
    at ??= new Map(state.convectionConnections.map(v => [`${v.thermalNodeId}|${v.flowNodeId}`, v]));
    const a = at.get(`${c.fromNodeId}|${p.gasNodeId}`), b = at.get(`${c.toNodeId}|${p.gasNodeId}`);
    if (!a || !b) continue;   // (the next level's pebbles stand in their own gas)
    let bed = beds.get(p.gasNodeId);
    if (!bed) beds.set(p.gasNodeId, bed = { surfaces: [], links: [], diameter: p.particleDiameter, voidFraction: p.voidFraction });
    const place = (s: ConvectionConnection): number => {
      const i = bed!.surfaces.indexOf(s);
      return i >= 0 ? i : bed!.surfaces.push(s) - 1;
    };
    bed.links.push({ i: place(a), j: place(b), shapeFactor: p.shapeFactor, scaleWithMassOf: c.scaleWithMassOf });
  }
  return beds;
}

/** The bed this surface is part of, if it is in one. */
export function bedGasOf(conn: ConvectionConnection, cache: ConvectionNodeProps): BedGas | undefined {
  const bed = cache.beds.get(conn.flowNodeId);
  return bed?.surfaces.some(s => s.id === conn.id) ? bed : undefined;
}

/** What one surface gives the bed's gas (W). */
export function bedGasHeat(state: SimulationState, bed: BedGas, conn: ConvectionConnection, cache: ConvectionNodeProps): number {
  return solve(state, bed, cache).heat[bed.surfaces.findIndex(s => s.id === conn.id)];
}

/** d(heat from surface i)/d(temperature of surface j), W/K, the films held. */
export function bedGasCoupling(state: SimulationState, bed: BedGas, cache: ConvectionNodeProps): number[][] {
  return solve(state, bed, cache).coupling;
}

function solve(state: SimulationState, bed: BedGas, cache: ConvectionNodeProps): Answer {
  const id = bed.surfaces[0].flowNodeId, node = state.flowNodes.get(id)!;
  const temperatures = bed.surfaces.map(s => state.thermalNodes.get(s.thermalNodeId)!.temperature);
  const flow = cache.throughput.get(id) ?? 0;
  if (bed.last && bed.last.flow === flow && temperatures.every((T, i) => T === bed.last!.temperatures[i])) return bed.last.answer;

  const n = bed.surfaces.length, T = node.fluid.temperature;
  const areas = bed.surfaces.map(s => effectiveSurfaceAreas(s, node).vaporArea * massScale(state, s.scaleWithMassOf));
  const answer: Answer = { heat: new Array<number>(n).fill(0), coupling: areas.map(() => new Array<number>(n).fill(0)) };
  // (A surface under water, or whose pebbles have gone, has no gas of its own)
  const dry = areas.flatMap((a, i) => a > 0 ? [i] : []), total = areas.reduce((s, a) => s + a, 0);
  if (dry.length > 0) {
    const { cpMass: cp, k } = vaporPropsFor(node, cache);
    const film = dry.map(i => {
      const s = bed.surfaces[i];
      return areas[i] * (STILL_NUSSELT * k / bed.diameter + vaporWallHeatTransfer(node, state, s.flowHydraulicDiameter ?? s.characteristicDiameter ?? node.hydraulicDiameter,
        temperatures[i], s, cache).total);
    });
    const share = dry.map(i => areas[i] / total);
    const m = dry.map((_, a) => dry.map((_, b) => a === b ? film[a] + share[a] * flow * cp : 0));
    // On the bed's whole section, as if there were no pebbles in it
    const section = bed.surfaces.find(s => s.pebbleBedArea)?.pebbleBedArea ?? node.flowArea / bed.voidFraction;
    const dispersion = flow / section * cp * bed.diameter / LATERAL_PECLET;
    for (const link of bed.links) {
      const a = dry.indexOf(link.i), b = dry.indexOf(link.j);
      if (a < 0 || b < 0) continue;
      const D = dispersion * link.shapeFactor * massScale(state, link.scaleWithMassOf);
      m[a][a] += D; m[b][b] += D; m[a][b] -= D; m[b][a] -= D;
    }
    // With G = m^-1, the streams are T_i = G(b - f Q), and Q is what keeps
    // their average the node's
    const G = inverse(m, id);
    const Gf = G.map(row => row.reduce((s, g, b) => s + g * share[b], 0));
    const fGf = Gf.reduce((s, g, a) => s + g * share[a], 0);
    dry.forEach((i, a) => dry.forEach((j, b) => {
      answer.coupling[i][j] = (a === b ? film[a] : 0) - film[a] * (G[a][b] - Gf[a] * Gf[b] / fGf) * film[b];
    }));
    // The same linear law from T, where every surface at T gives nothing
    for (const i of dry) for (const j of dry) answer.heat[i] += answer.coupling[i][j] * (temperatures[j] - T);
  }
  bed.last = { temperatures, flow, answer };
  return answer;
}

/** Of a small positive-definite matrix. */
function inverse(m: number[][], id: string): number[][] {
  const n = m.length, a = m.map((row, i) => [...row, ...row.map((_, j) => i === j ? 1 : 0)]);
  for (let k = 0; k < n; k++) {
    const p = a[k][k];
    if (!(p > 0) || !Number.isFinite(p)) throw new Error(`[BedGas] '${id}': the balance of the bed's gas has pivot ${p} at surface ${k}`);
    for (let j = k; j < 2 * n; j++) a[k][j] /= p;
    for (let i = 0; i < n; i++) if (i !== k) {
      const x = a[i][k];
      if (x !== 0) for (let j = k; j < 2 * n; j++) a[i][j] -= x * a[k][j];
    }
  }
  return a.map(row => row.slice(n));
}
