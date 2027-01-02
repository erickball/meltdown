/**
 * An ordinary heat exchanger whose tube metal is in zones along the bundle,
 * and whose two streams each change temperature along it (tubeModel
 * 'sectioned'; docs/sectioned-heat-exchanger.md).
 *
 * The lumped exchanger has one temperature a side, and a well-mixed node has
 * the temperature of what leaves it, so its duty runs on outlet against
 * outlet and the cold stream can never leave hotter than the hot one does.
 * Here each stream is marched from the temperature it ARRIVES at, over the
 * zones, in the direction its nozzles say it runs: opposite ways is
 * counterflow, the same way is parallel flow, and reversing one of them turns
 * the one into the other.
 *
 * Zone k of a stream of capacity rate C (W/K) with film conductance G, whose
 * metal is at Tw with slope r along the zone (from its neighbours):
 *
 *     T_out = T_in e^-n + Tw (1 - e^-n) + r [ (1 + e^-n)/2 - (1 - e^-n)/n ],  n = G/C
 *     q     = C (T_out - T_in)
 *
 * Ten such zones give the analytic effectiveness to 0.0005 up to NTU 20.
 *
 * THE NODE HOLDS THE MEAN of its stream, as a once-through boiler's shell does
 * (otsgGasMarch), and a line draws what the stream is at ITS nozzle
 * (FlowNode.streamProfile). What the node holds also trades heat with the
 * metal over the same films, toward that mean T_t, each zone taking
 *
 *     G (T_t - T_node)
 *
 * In steady flow that is nothing. With no flow every stretch of fluid is at
 * its metal's temperature, T_t is the mean of the metal, and the zones add up
 * to exactly the lumped law, sum G (Tw - T_node). So nothing steps when a flow
 * stops or turns round. Where the metal is stratified the standing fluid is
 * too; the two sides still settle at one mean temperature.
 *
 * What is in the node above T_t and not taken by the metal on the way out,
 * e^(-NTU) of it, leaves with the stream: with little surface the node is the
 * well-mixed one it was.
 *
 * BOILING AND CONDENSING. A side with the two phases together is at its
 * saturation temperature everywhere, and the vapour rising (or the liquid
 * falling) through it stirs it: it exchanges at its node's temperature, zone
 * by zone, as the lumped model has it. The stream's own ramp fades out as
 * phase change stirs more than the flow carries (rampShare), from all of it
 * with no second phase. Gas over a liquid that is not boiling stirs nothing.
 *
 * A U-tube's two legs stand side by side, so each stretch of shell fluid meets
 * two zones of metal: one shell pass and two tube passes, which is NOT full
 * counterflow (its effectiveness stops at 0.586 for equal streams).
 */
import { coolantOf } from '../coolant';
import type { ConstraintOperator } from '../rk45-solver';
import type { ConvectionConnection, FlowConnection, FlowNode, SimulationState } from '../types';
import {
  type ConvectionNodeProps, effectiveSurfaceAreas, makeConvectionNodeProps, pairHeatWithFaceAt, vaporPropsFor,
} from './rate-operators';
import { drawAtEnd, drawGasTemperature } from './connection-hydraulics';
import { nozzleFluid } from './nozzle-fluid';

/** Zones along the tubes: even, so that a U-tube's legs pair off. */
export const EXCHANGER_ZONES = 10;

const G0 = 9.81;

/** One side's heat and how it answers the temperatures. */
export interface SideAnswer {
  nodeId: string;
  /** W into the fluid from each zone of metal. */
  heat: number[];
  /** W/K, heat[k] by each zone's metal temperature, and by the node's. */
  byWall: number[][];
  byNode: number[];
  /** W/K, what the stream's outlet carries off more of, by the same. */
  outByWall: number[];
  outByNode: number;
  /** W/K, each zone's film. */
  films: number[];
  /** K, the stream at the faces between cells, axis end 0 first. */
  faces: number[];
}
export interface ExchangerAnswer { tube: SideAnswer; shell: SideAnswer }

/** The pairs of each sectioned bundle, by its tube node. */
export interface ExchangerPairs { tube: ConvectionConnection[]; shell: ConvectionConnection[] }

export function exchangerPairs(state: SimulationState): Map<string, ExchangerPairs> {
  const all = new Map<string, ExchangerPairs>();
  for (const c of state.convectionConnections) {
    if (!c.section) continue;
    let p = all.get(c.section.tubeNodeId);
    if (!p) all.set(c.section.tubeNodeId, p = { tube: [], shell: [] });
    p[c.section.side][c.section.zone] = c;
  }
  return all;
}

/** Where a line meets the bundle, 0 to 1 along it. A hole made since the plant
 *  was built (a break) is taken to be half way. */
const positionOf = (c: FlowConnection, isTo: boolean): number => (isTo ? c.toBundlePosition : c.fromBundlePosition) ?? 0.5;

/** The temperature a stream arrives at: its donor's, at the donor's nozzle. */
function arrivalTemperature(donor: FlowNode, c: FlowConnection, donorIsFrom: boolean): number {
  return nozzleFluid(donor, c, donorIsFrom)?.temperature
    ?? drawGasTemperature(donor, drawAtEnd(donor, c, donorIsFrom, Math.abs(c.massFlowRate), undefined, false));
}

/**
 * The flow along the bundle (kg/s, positive from end 0 to end 1) and what it
 * comes in at. Each line adds to the flow past the middle what it brings in
 * before it and takes away after it, half each, so a side that is only
 * emptying at both ends has none.
 */
function throughFlow(state: SimulationState, node: FlowNode, cache: ConvectionNodeProps): { W: number; TIn: number } {
  let along = 0, total = 0, into = 0, intoT = 0;
  for (const c of state.flowConnections) {
    for (const isTo of [false, true]) {
      if ((isTo ? c.toNodeId : c.fromNodeId) !== node.id) continue;
      const w = isTo ? c.massFlowRate : -c.massFlowRate;
      total += 0.5 * Math.abs(w);
      along += w * (0.5 - positionOf(c, isTo));
      if (!(w > 0)) continue;
      const donor = state.flowNodes.get(isTo ? c.fromNodeId : c.toNodeId);
      if (!donor) throw new Error(`[Exchanger] '${node.id}': connection '${c.id}' names a node that does not exist`);
      into += w;
      intoT += w * arrivalTemperature(donor, c, isTo);
    }
  }
  // What does not come in by a line comes out of what the node holds
  const own = Math.max(0, Math.abs(along) - into);
  const TIn = into + own > 0 ? (intoT + own * node.fluid.temperature) / (into + own) : node.fluid.temperature;
  // (The flow solve asks about other throughputs than the lines': convectionFlowSlopes)
  const asked = cache.throughput.get(node.id) ?? 0;
  return { W: total > 0 ? along * asked / total : 0, TIn };
}

/** J/kg-K of what flows: the liquid's and the vapour's by their shares of the node. */
function streamHeatCapacity(node: FlowNode, cache: ConvectionNodeProps): number {
  const f = node.fluid;
  if (f.phase === 'vapor') return vaporPropsFor(node, cache).cpMass;
  const liquid = coolantOf(node).liquidHeatPerDegree(f.temperature);
  const x = f.phase === 'two-phase' ? f.quality ?? 0 : 0;
  return x > 0 ? (1 - x) * liquid + x * vaporPropsFor(node, cache).cpMass : liquid;
}

/**
 * How much of the stream's ramp is left where vapour and liquid of one
 * substance move through each other: the flow against the circulation their
 * difference in weight drives, sqrt(2 g H drho/rho / K) through the passage,
 * in the cubic blend that forced and natural convection are put together by.
 */
function rampShare(node: FlowNode, W: number): number {
  const f = node.fluid, coolant = coolantOf(node);
  if (f.phase !== 'two-phase' || !coolant.boilingCurve) return 1;
  const x = f.quality ?? 0, liquid = coolant.saturatedLiquidDensity(f.temperature);
  const wet = f.mass * (1 - x) / liquid / node.volume, open = 1 - wet;
  // Of the gas space, the part that is vapour: nitrogen over water is no bubble
  const vapour = open * Math.min(1, coolant.saturationPressure(f.temperature) / f.pressure);
  const rho = f.mass / node.volume, heavier = liquid - coolant.saturatedVaporDensity(f.temperature);
  const H = node.height ?? Math.cbrt(node.volume);
  const K = 1.5 + 0.02 * (node.passageLength ?? H) / node.hydraulicDiameter;
  const stirred = rho * node.flowArea * Math.sqrt(2 * G0 * H * Math.max(0, vapour * wet) * heavier / rho / K);
  if (!(stirred > 0)) return 1;
  return W > 0 ? W / Math.cbrt(W ** 3 + stirred ** 3) : 0;
}

/** e^-n, (1 - e^-n)/n and the ramp's factor, which cancels to n/12 for small n. */
function approach(n: number): { e: number; a: number; ramp: number } {
  const e = Math.exp(-n), gone = -Math.expm1(-n);
  return { e, a: n > 0 ? gone / n : 1, ramp: n < 1e-3 ? n * n / 12 : 0.5 * (1 + e) - gone / n };
}

/**
 * One side. `cells` are the zones each stretch of the stream meets, axis end 0
 * first (one zone, or a U-tube's two), and `uphill` +1 for a zone whose number
 * rises along that axis.
 */
function solveSide(
  state: SimulationState, node: FlowNode, pairs: ConvectionConnection[], walls: number[],
  cells: number[][], uphill: number[], share: number, cache: ConvectionNodeProps, slopes: boolean,
): SideAnswer {
  const N = walls.length, T = node.fluid.temperature;
  const through = throughFlow(state, node, cache);
  const W = Math.abs(through.W) * share, C = W * streamHeatCapacity(node, cache);
  const ramp = rampShare(node, Math.abs(through.W));

  // The films. First with the fluid at the node's temperature, which is the
  // lumped law; then with it at its own, place by place.
  const areas = pairs.map(p => effectiveSurfaceAreas(p, node));
  /** (The liquid's film reads the metal's temperature off the metal.) */
  const withWall = (k: number, TWall: number, heat: () => number): number => {
    const metal = state.thermalNodes.get(pairs[k].thermalNodeId)!, was = metal.temperature;
    metal.temperature = TWall;
    try { return heat(); } finally { metal.temperature = was; }
  };
  const filmHeat = (k: number, TFluid: number, TWall: number): number => {
    const at = (phase: 'liquid' | 'vapor', surfaceArea: number): number => surfaceArea > 0
      ? pairHeatWithFaceAt(state, { ...pairs[k], surfaceArea, tubeHeight: undefined, section: undefined }, cache, TWall,
        { ...node, fluid: { ...node.fluid, temperature: TFluid, phase } }) : 0;
    return withWall(k, TWall, () => at('liquid', areas[k].liquidArea) + at('vapor', areas[k].vaporArea));
  };
  const lumped = (k: number, TWall: number): number => withWall(k, TWall, () =>
    pairHeatWithFaceAt(state, { ...pairs[k], section: undefined }, cache, TWall, node));
  /** W/K at a wall and a fluid that may be at one temperature, where it is the limit. */
  const conductance = (heat: (TWall: number) => number, TFluid: number, TWall: number): number => {
    const least = 1e-6 * TFluid, off = Math.abs(TWall - TFluid) < least ? TFluid + least : TWall;
    return heat(off) / (off - TFluid);
  };
  const tangent = (heat: (TWall: number) => number, TWall: number): number => {
    const h = 1e-4 * TWall;
    return (heat(TWall + h) - heat(TWall - h)) / (2 * h);
  };

  const first = walls.map((Tw, k) => conductance(t => lumped(k, t), T, Tw));
  const order = through.W >= 0 ? cells.map((_, c) => c) : cells.map((_, c) => cells.length - 1 - c);
  const along = through.W >= 0 ? 1 : -1;
  const slope = (k: number): [number, number, number] => {
    const a = Math.max(0, k - 1), b = Math.min(N - 1, k + 1);
    return [a, b, 1 / (b - a)];
  };

  /** The stream over the metal, with each zone's film. */
  const march = (G: number[]) => {
    const cellT = new Array<number>(cells.length), faces = new Array<number>(cells.length + 1);
    const q = new Array<number>(N);
    let Ti = through.TIn, NTU = 0, sumG = 0, sumGT = 0;
    faces[along > 0 ? 0 : cells.length] = Ti;
    for (const c of order) {
      let g = 0, gT = 0, gr = 0;
      for (const k of cells[c]) {
        const [a, b, s] = slope(k);
        g += G[k]; gT += G[k] * walls[k]; gr += G[k] * s * (walls[b] - walls[a]) * uphill[k] * along;
      }
      const Tw = g > 0 ? gT / g : Ti;
      const To = C > 0 ? (() => {
        const { e, ramp: r } = approach(g / C);
        return Ti * e + Tw * (1 - e) + (g > 0 ? gr / g : 0) * r;
      })() : Tw;
      const gives = C * (To - Ti);
      cellT[c] = g > 0 ? Tw - gives / g : Ti;
      for (const k of cells[c]) q[k] = g > 0 ? G[k] * (walls[k] - cellT[c]) : 0;
      sumG += g; sumGT += g * cellT[c];
      NTU += C > 0 ? g / C : Infinity;
      faces[along > 0 ? c + 1 : c] = To;
      Ti = To;
    }
    // (C = 0 with no film either: nothing exchanges, and there is no mean to go to)
    return { q, cellT, faces, left: Math.exp(-NTU), mean: sumG > 0 ? sumGT / sumG : T, out: Ti };
  };

  const guess = march(first);
  const local = new Array<number>(N);
  cells.forEach((zones, c) => { for (const k of zones) local[k] = guess.cellT[c] + T - guess.mean; });
  const films = walls.map((Tw, k) => conductance(t => filmHeat(k, local[k], t), local[k], Tw));
  const at = march(films);
  const off = at.mean - T;

  const heat = walls.map((Tw, k) =>
    ramp * (at.q[k] + films[k] * off) + (ramp < 1 ? (1 - ramp) * first[k] * (Tw - T) : 0));
  // What a line draws, face by face
  const faces = at.faces.map(Tf => T + ramp * (Tf - T - at.left * off));
  const answer: SideAnswer = {
    nodeId: node.id, heat, films, faces, byWall: [], byNode: [], outByWall: new Array<number>(N).fill(0), outByNode: 0,
  };
  if (!slopes) return answer;

  // --- How all that answers the metal and the node -------------------------
  // The same march on differences, each film at its slope: linear, so one row
  // over the walls for the stream, and one for the mean.
  const g = walls.map((Tw, k) => tangent(t => filmHeat(k, local[k], t), Tw));
  // Past the peak of its boiling curve a wall gives less as it gets hotter, but
  // the stream still goes toward it, as its film says: by the slope, it would
  // run away from it, as e^(+NTU).
  const toward = g.map((v, k) => v > 0 ? v : films[k]);
  const gLumped = ramp < 1 ? walls.map((Tw, k) => tangent(t => lumped(k, t), Tw)) : first;
  const sumG = toward.reduce((s, v) => s + v, 0);
  let row = new Float64Array(N);
  const mean = new Float64Array(N);
  const transit: Float64Array[] = new Array(N);
  let NTU = 0;
  for (const c of order) {
    const wall = new Float64Array(N), rise = new Float64Array(N);
    let gc = 0;
    for (const k of cells[c]) gc += toward[k];
    if (gc !== 0) for (const k of cells[c]) {
      const [a, b, s] = slope(k), part = g[k] / gc;
      wall[k] += part;
      rise[b] += part * s * uphill[k] * along; rise[a] -= part * s * uphill[k] * along;
    }
    const out = new Float64Array(N), cell = new Float64Array(N);
    const { e, ramp: r } = C > 0 ? approach(gc / C) : { e: 0, ramp: 0 };
    for (let j = 0; j < N; j++) {
      out[j] = row[j] * e + wall[j] * (1 - e) + rise[j] * r;
      cell[j] = gc !== 0 ? wall[j] - C * (out[j] - row[j]) / gc : row[j];
      mean[j] += sumG !== 0 ? gc * cell[j] / sumG : 0;
    }
    for (const k of cells[c]) {
      const t = transit[k] = new Float64Array(N);
      for (let j = 0; j < N; j++) t[j] = (j === k ? g[k] : 0) - toward[k] * cell[j];
    }
    NTU += C > 0 ? gc / C : Infinity;
    row = out;
  }
  const left = Math.exp(-NTU);
  answer.byWall = walls.map((_, k) => Array.from({ length: N }, (_, j) =>
    ramp * (transit[k][j] + toward[k] * mean[j]) + (j === k && ramp < 1 ? (1 - ramp) * gLumped[k] : 0)));
  answer.byNode = walls.map((_, k) => -ramp * toward[k] - (ramp < 1 ? (1 - ramp) * gLumped[k] : 0));
  for (let j = 0; j < N; j++) answer.outByWall[j] = C * ramp * (row[j] - left * mean[j]);
  answer.outByNode = C * (1 - ramp + ramp * left);
  return answer;
}

/** Both sides of the bundle whose tubes are `tubeNodeId`, on the state as it stands. */
export function solveExchanger(
  state: SimulationState, tubeNodeId: string, pairs: ExchangerPairs, cache: ConvectionNodeProps, slopes = false,
): ExchangerAnswer {
  const tube = state.flowNodes.get(tubeNodeId), cfg = tube?.sections;
  const shell = cfg && state.flowNodes.get(cfg.shellNodeId);
  if (!tube || !cfg || !shell) throw new Error(`[Exchanger] '${tubeNodeId}' is not the tube side of a sectioned exchanger`);
  const walls = pairs.tube.map(p => {
    const metal = state.thermalNodes.get(p.thermalNodeId);
    if (!metal) throw new Error(`[Exchanger] '${tubeNodeId}' has no metal '${p.thermalNodeId}'`);
    return metal.temperature;
  });
  const N = walls.length, each = walls.map((_, k) => [k]), up = walls.map(() => 1);
  const half = N / 2;
  return {
    tube: solveSide(state, tube, pairs.tube, walls, each, up, 1, cache, slopes),
    shell: cfg.uTube
      ? solveSide(state, shell, pairs.shell, walls, Array.from({ length: half }, (_, c) => [c, N - 1 - c]),
        walls.map((_, k) => k < half ? 1 : -1), cfg.shellShare, cache, slopes)
      : solveSide(state, shell, pairs.shell, walls, each, up, cfg.shellShare, cache, slopes),
  };
}

/** What one zone's metal gives one side (W). Solved once for each state the
 *  metal is asked about, and kept with the pass's other properties. */
export function sectionHeat(state: SimulationState, conn: ConvectionConnection, cache: ConvectionNodeProps): number {
  const { tubeNodeId, side, zone } = conn.section!;
  cache.exchangers ??= new Map([...exchangerPairs(state)].map(([id, pairs]) => [id, { pairs }]));
  const held = cache.exchangers.get(tubeNodeId)!;
  const walls = held.pairs.tube.map(p => state.thermalNodes.get(p.thermalNodeId)?.temperature ?? NaN);
  if (!held.last || walls.some((T, k) => T !== held.last!.walls[k])) {
    held.last = { walls, answer: solveExchanger(state, tubeNodeId, held.pairs, cache) };
  }
  return held.last.answer[side].heat[zone];
}

/**
 * Writes each stream's profile on its node, for the lines that draw from it.
 * An exchanger fed by another reads that one's as last written, a stage ago.
 */
export class ExchangerProfileOperator implements ConstraintOperator {
  name = 'ExchangerProfile';

  applyConstraints(state: SimulationState): SimulationState {
    const all = exchangerPairs(state);
    if (all.size === 0) return state;
    const cache = makeConvectionNodeProps(state);
    const shells = new Map<string, number[]>();
    for (const [id, pairs] of all) {
      const { tube, shell } = solveExchanger(state, id, pairs, cache);
      const node = state.flowNodes.get(id)!, { shellShare } = node.sections!;
      node.streamProfile = tube.faces;
      // (Bundles side by side each pass their share of the shell's stream)
      const sum = shells.get(shell.nodeId) ?? shell.faces.map(() => 0);
      shell.faces.forEach((T, i) => { sum[i] += shellShare * T; });
      shells.set(shell.nodeId, sum);
    }
    for (const [id, faces] of shells) state.flowNodes.get(id)!.streamProfile = faces;
    return state;
  }

  applyConstraintsMutating(state: SimulationState): SimulationState { return this.applyConstraints(state); }
}
