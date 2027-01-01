/**
 * Heat exchange the explicit stages cannot integrate at this step: between a
 * wall and its fluid, or between two solids.
 *
 * A wall and the fluid against it relax toward each other at
 *   1/tau = g (1/C_wall + 1/C_fluid),
 * g the pair's conductance. Cladding against boiling coolant has tau ~ 30 ms,
 * a drained steam line against its hot pipe a few ms, and an explicit stage
 * cannot step past a few tau - the error controller answers by driving the
 * whole plant's step down to it. Pairs with dt > tau (the resolution
 * boundary itself, not a tuned number: below it the stages are the better
 * integrator, above it they cannot integrate the pair at all) are taken out
 * of the stages for the attempt and given a CONSTANT duty that integrates
 * them exactly over the step. A constant across the stages integrates to
 * exactly duty*dt in the 5th-order solution, cancels out of the embedded
 * error estimate (the E weights sum to zero), and sits in the step's rates,
 * so everything that reads those - the pressure solve's measured heat source
 * - sees the heat. (The same booking as the OTSG's stiff tubes, see
 * stampStiffOtsgTubes; this is that scheme for ordinary walls.)
 *
 * What is integrated is the linearization of the whole neighbourhood at the
 * step's start, not the pair alone:
 *
 *  - DRIFT. Everything else each node receives - conduction from the fuel
 *    into the cladding, flow carrying heat out of the coolant, the pairs
 *    left explicit - is read from the first stage's rates and held for the
 *    step. Without it the pair relaxes toward equal temperatures, the fixed
 *    point of a sealed, unheated pair. Cladding at power sits tens of
 *    kelvin above its coolant in steady state because the fuel keeps
 *    feeding it; relaxing that to zero and then meeting the real duty again
 *    on the next explicit step is what made every switch between the two
 *    treatments a rejected step. With the drift, a pair in steady state is
 *    handed back exactly its own duty.
 *  - TANGENT. The conductance is dq/dT_wall at the start state, by a
 *    centred difference of the live correlations, not q/dT. Boiling goes as
 *    a power of the superheat (Thom: q ~ dT^2), so q/dT is half the slope;
 *    frozen at the start it overshoots the balance point from above, the
 *    next step starts with a small dT and a small q/dT and overshoots from
 *    below - a period-2 flip. The tangent is a Newton step on the same
 *    balance and approaches it from one side. A pair whose duty FALLS with
 *    wall temperature (transition boiling) has no relaxation to resolve and
 *    stays with the stages.
 *  - COUPLING. A wall between two fluids (a heat-exchanger tube), or a fluid
 *    against several walls, is one linear system: the stiff pairs are the
 *    edges of a graph, and each connected piece is solved together,
 *       C x' = F + J x,   x = temperature change since the step's start,
 *    with C the heat capacities, F each node's total heating at the start
 *    (stiff duties included) and J the weighted graph Laplacian of the
 *    tangent conductances. C^-1 J is similar to a symmetric negative
 *    semi-definite matrix, so the step-mean is exact through its
 *    eigenvectors:  mean(x) = dt * phi2(dt C^-1 J) C^-1 F, with
 *    phi2(z) = (e^z - 1 - z)/z^2, and each pair's duty for the step is
 *    q0 + g (mean x_wall - mean x_fluid). For one pair without drift this is
 *    the two-body relaxation dT C_eq (1 - e^{-dt/tau}) / dt.
 *
 * A WALL PASSING SATURATION in water short of it is the one pair no tangent
 * describes. Below saturation it has only its convection; a few kelvin above,
 * boiling carries ten times that; a few more at high pressure and it is
 * blanketed. A tangent taken short of the kink lets the fuel carry cladding
 * straight across all of it in one step, and cores blanketed at half their
 * critical heat flux. So where the step could carry such a wall past
 * saturation, its temperature is integrated through the step on the live
 * correlation (wallThroughBoiling), everything else held as above.
 *
 * The fluid's temperature answers its energy, its water mass and its gas
 * through the state function itself: (dT/dU) and (dT/dm) at fixed volume are
 * differenced from the same mixture solve the fluid-state constraint uses,
 * so a two-phase node, a steam space and a gas-filled one need no formula of
 * their own. Gas arriving at fixed energy cools the node by its own heat
 * capacity (the gas's energy is n Cv T by the mixture model's convention).
 *
 * The wall gives up exactly what the fluid receives.
 *
 * A PEBBLE BED'S GAS. What one surface gives the gas between the pebbles
 * depends on the others round it (bed-gas.ts), so those are taken together,
 * all or none: each has its edge to the gas node, with the slope of its heat
 * in the gas's temperature, and one to each of the others, with minus the
 * slope in that one's. Such an edge can be negative. The whole is not.
 *
 * AN EXCHANGER IN SECTIONS. What a stream gives one zone of metal depends on
 * the zones it has passed (sectioned-exchanger.ts), so one bundle's zones and
 * both its sides are taken together, all or none, each duty with its slope in
 * every zone's temperature and its own side's. What the stream leaves with
 * moves with the metal too, and is part of how the node answers. That is not
 * symmetric, so a piece with one in it goes by the matrix exponential
 * (generalMeanDuties): the same step-mean, no eigenvectors.
 *
 * SOLIDS. Two solids joined by a conduction path (ThermalConnection) are the
 * same relaxation and take part on the same terms: same criterion, same
 * coupled solve, in one piece with any stiff walls they touch. The fuel
 * kernels of a pebble bed are half a millimetre across and follow their
 * matrix within ~50 ms - and since both the path and the heat capacities
 * scale with the number of pebbles, a one-kilogram heap on the floor is
 * exactly as fast as the core, so every pebble-bed plant had its step held
 * near 170 ms by it.
 */

import { coolantOf } from '../coolant';
import { SimulationState, ConvectionConnection, ThermalConnection, FlowNode, BoilingDuty, NodeRateRecord } from '../types';
import { solveMixtureState } from '../mixture-properties';
import { ALL_GAS_SPECIES, GAS_PROPERTIES, totalMass as ncgTotalMass } from '../gas-properties';
import { upperRates, type StateRates } from '../rk45-solver';
import { addStuff, type Stuff } from '../two-region';
import {
  addIceHeat, convectionPairHeat, convectionPairParts, icePairFace, pairHeatWithFaceAt, makeConvectionNodeProps, getConvectionHeatRates,
  recordConvectionHeatRate, fluidHeatCapacity, nodeHeatCapacity, conductionConductance,
} from './rate-operators';
import { exchangerPairs, solveExchanger } from './sectioned-exchanger';
import { bedGasCoupling, bedGasOf, type BedGas } from './bed-gas';
import { ICE_MELTING_POINT } from './ice-bed';

/** Relative size of every differencing step here (wall temperature, fluid
 *  energy, fluid mass). A numerical-differentiation step, not a physical
 *  tolerance: large against the state function's own convergence noise, small
 *  against the curvature of anything it differences. */
const DIFF_STEP = 1e-4;

/** phi2(z) = (e^z - 1 - z) / z^2, for z <= 0. The closed form loses every
 *  digit as z -> 0 (it subtracts 1 + z from e^z), so the series takes over
 *  where it is the more accurate of the two. */
export function phi2(z: number): number {
  if (Math.abs(z) < 1e-3) return 0.5 + z / 6 + (z * z) / 24;
  return (Math.expm1(z) - z) / (z * z);
}

/**
 * Eigen-decomposition of a small symmetric matrix by cyclic Jacobi
 * rotations. Returns eigenvalues and the eigenvectors as columns of `vectors`
 * (vectors[i][k] = component i of eigenvector k). Throws if the sweeps do
 * not converge - they always do for a symmetric matrix, so that is a NaN.
 */
export function symmetricEigen(a: number[][]): { values: number[]; vectors: number[][] } {
  const n = a.length;
  const m = a.map(row => row.slice());
  const v: number[][] = [];
  for (let i = 0; i < n; i++) { v.push(new Array<number>(n).fill(0)); v[i][i] = 1; }
  let scale = 0;
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) scale += m[i][j] * m[i][j];
  if (!Number.isFinite(scale)) {
    throw new Error('[StiffConvection] non-finite matrix handed to the eigen-solve');
  }
  for (let sweep = 0; sweep < 100; sweep++) {
    let off = 0;
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) off += m[i][j] * m[i][j];
    // Converged when the off-diagonal part is below rounding of the whole
    if (off <= 1e-30 * scale) {
      return { values: m.map((row, i) => row[i]), vectors: v };
    }
    for (let p = 0; p < n; p++) {
      for (let q = p + 1; q < n; q++) {
        if (m[p][q] === 0) continue;
        const theta = (m[q][q] - m[p][p]) / (2 * m[p][q]);
        const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
        const c = 1 / Math.sqrt(t * t + 1);
        const s = t * c;
        for (let k = 0; k < n; k++) {
          const mkp = m[k][p], mkq = m[k][q];
          m[k][p] = c * mkp - s * mkq;
          m[k][q] = s * mkp + c * mkq;
        }
        for (let k = 0; k < n; k++) {
          const mpk = m[p][k], mqk = m[q][k];
          m[p][k] = c * mpk - s * mqk;
          m[q][k] = s * mpk + c * mqk;
        }
        for (let k = 0; k < n; k++) {
          const vkp = v[k][p], vkq = v[k][q];
          v[k][p] = c * vkp - s * vkq;
          v[k][q] = s * vkp + c * vkq;
        }
      }
    }
  }
  throw new Error('[StiffConvection] Jacobi eigen-solve did not converge');
}

/**
 * Step-mean duty of each edge of one coupled piece.
 *
 * `capacity[i]` (J/K) and `heating[i]` (W, total at the step's start with
 * the edges' own duties included) describe node i; each edge runs from a wall
 * node (or one of two solids) to a fluid node (or the other solid) with
 * tangent conductance g (W/K) and start duty q0 (W, from to to). Pure linear algebra - exported for the tests.
 */
export function coupledMeanDuties(
  capacity: number[], heating: number[],
  edges: Array<{ from: number; to: number; g: number; q0: number }>,
  dt: number,
): number[] {
  const n = capacity.length;
  const d = capacity.map(c => 1 / Math.sqrt(c));
  // S = D L D, L the conductance-weighted graph Laplacian (so C^-1 J = -D S D^-1)
  const S: number[][] = [];
  for (let i = 0; i < n; i++) S.push(new Array<number>(n).fill(0));
  for (const e of edges) {
    S[e.from][e.from] += e.g * d[e.from] * d[e.from];
    S[e.to][e.to] += e.g * d[e.to] * d[e.to];
    S[e.from][e.to] -= e.g * d[e.from] * d[e.to];
    S[e.to][e.from] -= e.g * d[e.from] * d[e.to];
  }
  const { values, vectors } = symmetricEigen(S);
  // mean(x) = dt * D V phi2(-lambda dt) V^T D F
  const proj = new Array<number>(n).fill(0);
  for (let k = 0; k < n; k++) {
    let s = 0;
    for (let i = 0; i < n; i++) s += vectors[i][k] * d[i] * heating[i];
    proj[k] = s * phi2(-values[k] * dt);
  }
  const xMean = new Array<number>(n).fill(0);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let k = 0; k < n; k++) s += vectors[i][k] * proj[k];
    xMean[i] = dt * d[i] * s;
  }
  return edges.map(e => e.q0 + e.g * (xMean[e.from] - xMean[e.to]));
}

/** e^A by scaling and squaring, A given row by row. */
function matrixExponential(a: Float64Array[]): Float64Array[] {
  const n = a.length;
  let norm = 0;
  for (const row of a) norm = Math.max(norm, row.reduce((s, v) => s + Math.abs(v), 0));
  if (!Number.isFinite(norm)) throw new Error('[StiffConvection] non-finite matrix handed to the exponential');
  const halvings = norm > 0.25 ? Math.ceil(Math.log2(norm / 0.25)) : 0, scale = 2 ** -halvings;
  const times = (x: Float64Array[], y: Float64Array[]): Float64Array[] => x.map(row => {
    const out = new Float64Array(n);
    for (let k = 0; k < n; k++) if (row[k] !== 0) { const v = row[k], from = y[k]; for (let j = 0; j < n; j++) out[j] += v * from[j]; }
    return out;
  });
  const b = a.map(row => row.map(v => v * scale));
  // (e^A - 1, so that small changes keep their digits through the squarings)
  let sum = b.map(row => row.slice()), term = sum;
  for (let k = 2; k <= 10; k++) {
    term = times(term, b).map(row => row.map(v => v / k));
    sum.forEach((row, i) => { for (let j = 0; j < n; j++) row[j] += term[i][j]; });
  }
  for (let s = 0; s < halvings; s++) {
    const square = times(sum, sum);
    sum = sum.map((row, i) => row.map((v, j) => 2 * v + square[i][j]));
  }
  sum.forEach((row, i) => { row[i] += 1; });
  return sum;
}

/** How one duty answers the temperatures: W/K, by node index. */
export type DutySlopes = Map<number, number>;

/**
 * coupledMeanDuties where a duty can depend on any of the piece's
 * temperatures, not on the difference between its own two alone. `extra[i]` is
 * the slope of whatever else heats node i.
 *
 * With A the slopes over the capacities and b the heating over them, x' = A x + b
 * from rest, and the mean of x is dt phi2(dt A) b: the corner of the
 * exponential of [[A, b, 0], [0, 0, 1], [0, 0, 0]] dt, over dt.
 */
export function generalMeanDuties(
  capacity: number[], heating: number[],
  edges: Array<{ from: number; to: number; slopes: DutySlopes; q0: number }>,
  extra: Map<number, DutySlopes>, dt: number,
): number[] {
  const n = capacity.length, a = Array.from({ length: n + 2 }, () => new Float64Array(n + 2));
  const add = (i: number, slopes: DutySlopes, sign: number): void => {
    for (const [j, g] of slopes) a[i][j] += sign * g * dt / capacity[i];
  };
  for (const e of edges) { add(e.from, e.slopes, -1); add(e.to, e.slopes, 1); }
  for (const [i, slopes] of extra) add(i, slopes, 1);
  const rate = heating.map((q, i) => q / capacity[i]), largest = Math.max(...rate.map(Math.abs));
  if (!(largest > 0)) return edges.map(e => e.q0);
  for (let i = 0; i < n; i++) a[i][n] = rate[i] / largest;
  a[n][n + 1] = 1;
  const exp = matrixExponential(a), mean = exp.slice(0, n).map(row => row[n + 1] * largest * dt);
  return edges.map(e => {
    let q = e.q0;
    for (const [j, g] of e.slopes) q += g * mean[j];
    return q;
  });
}

/**
 * The mean over `dt` of what a wall gives its fluid (W), its temperature
 * integrated on the live duty `q(T)` against a constant `drive` (W) of
 * everything else. Exponential Euler on the local slope - exact where q is
 * linear, at any stiffness - with each step checked against its two halves,
 * and none crossing more of the curve than its distance from saturation
 * (`T_sat`) says is all alike: two halves that both land beyond the crisis
 * agree with each other and are both wrong.
 */
export function wallThroughBoiling(
  T0: number, C: number, drive: number, dt: number, T_sat: number, q: (T: number) => number,
): number {
  const TOL = 0.02;                        // K, on each sub-step
  const reach = (T: number): number => T < T_sat ? T_sat - T + 0.2 : 0.2 + 0.1 * (T - T_sat);
  const move = (T: number, qT: number, h: number): number => {
    const d = DIFF_STEP * T, z = -h * (q(T + d) - qT) / (d * C);
    const phi1 = Math.abs(z) < 1e-6 ? 1 + z / 2 : Math.expm1(Math.min(z, 50)) / z;
    return T + h * (drive - qT) / C * phi1;
  };
  let t = 0, T = T0, h = dt / 8, qT = q(T0);
  for (let i = 0; t < dt * (1 - 1e-12); i++) {
    if (i > 5000) {
      throw new Error(`[StiffConvection] a wall at ${T.toFixed(2)} K does not integrate through its boiling: ` +
        `${t} of ${dt} s after ${i} steps (from ${T0} K, C=${C} J/K, driven by ${drive} W).`);
    }
    h = Math.min(h, dt - t);
    const whole = move(T, qT, h), far = Math.abs(whole - T) / reach(T);
    if (far > 1.001) { h /= far; continue; }
    const mid = move(T, qT, h / 2), fine = move(mid, q(mid), h / 2);
    const off = Math.abs(fine - whole);
    if (off > TOL) { h *= Math.max(0.1, 0.9 * Math.sqrt(TOL / off)); continue; }
    t += h; T = fine; qT = q(T);
    h *= Math.min(4, 0.9 * Math.sqrt(TOL / Math.max(off, 1e-12)));
  }
  // What the wall did not keep of what drove it, the fluid has
  return drive - C * (T - T0) / dt;
}

/**
 * Whether a wall is, or could be by the end of the step, past the saturation
 * of water short of it. Its slope short of saturation says nothing about what
 * it is about to meet, so it is taken whatever that is.
 */
function mayBoil(water: FlowNode, T: number, warming: number, dt: number): boolean {
  const f = water.fluid;
  if (f.phase !== 'liquid' || !(f.pressure < coolantOf(water).criticalPressure)) return false;
  const reach = T + dt * Math.max(0, warming);
  return reach > f.temperature && reach > coolantOf(water).saturationTemperature(f.pressure);
}

/** wallThroughBoiling for one pair, on its live correlation. */
function boilingDuty(
  state: SimulationState, conn: ConvectionConnection, water: FlowNode, drive: number, dt: number,
  heat: () => number,
): number {
  const wall = state.thermalNodes.get(conn.thermalNodeId)!, T0 = wall.temperature;
  return wallThroughBoiling(T0, nodeHeatCapacity(wall), drive, dt, coolantOf(water).saturationTemperature(water.fluid.pressure), T => {
    wall.temperature = T;
    try { return heat(); } finally { wall.temperature = T0; }
  });
}

/**
 * The last step's record of what each node got, with the heat of its boiling
 * walls brought up to this step's.
 *
 * The pressure solve runs before the stages and prices a node's heat at what
 * it was over the last step. Boiling answers the node's own pressure - a bar
 * moves saturation 0.07 K at 160 bar, and with it tens of MW from a wall a
 * kelvin past it - and water without a bubble in it answers heat with bars. A
 * step late, that is a loop: pressure down, more heat, priced as less, pressure
 * up. It dies out in a whole core and grows in a quarter of one. What the wall
 * gives follows from where the step starts (wallThroughBoiling), so it is known
 * before the solve. What drives the wall is the last step's.
 */
export function withBoilingNow(
  state: SimulationState, dt: number, last: Map<string, NodeRateRecord> | undefined,
): Map<string, NodeRateRecord> | undefined {
  if (!last) return last;
  let cache: ReturnType<typeof makeConvectionNodeProps> | undefined;
  let now = last;
  for (const conn of state.convectionConnections) {
    const before = last.get(conn.flowNodeId)?.boiling?.[conn.id];
    const node = state.flowNodes.get(conn.flowNodeId), wall = state.thermalNodes.get(conn.thermalNodeId);
    if (!before || !node || !wall || node.layers?.both) continue;
    cache ??= makeConvectionNodeProps(state);
    const held = cache, water = held.nozzle.get(conn.id) ?? node;
    // (One that has stopped is the stages' again, and its heat a step late)
    if (!mayBoil(water, wall.temperature, 0, dt)) continue;
    const duty = boilingDuty(state, conn, water, before.drive, dt, () => convectionPairHeat(state, conn, held));
    if (now === last) now = new Map(last);
    const record = now.get(conn.flowNodeId)!;
    now.set(conn.flowNodeId, { ...record, source: record.source! + duty - before.duty });
  }
  return now;
}

/** Unstamp every pair: the next rate evaluation sees the live correlations. */
export function clearStiffConvection(state: SimulationState): void {
  for (const conn of state.convectionConnections) {
    conn.implicitThisStep = false;
    conn.implicitDuty = conn.implicitUpperDuty = undefined;
  }
  for (const conn of state.thermalConnections) conn.implicitDuty = undefined;
}

type Side = 'lower' | 'upper';
interface Kind { wallId?: string; fluidId?: string; region?: Side; /** Ice held at its melting point. */ melting?: boolean }

/** How a fluid node's temperature answers its inventory at fixed volume. */
interface FluidResponse {
  /** 1 / (dT/dU) at fixed mass and gas, J/K */
  capacity: number;
  /** capacity * (dT/dm_water) at fixed energy, J/kg */
  perKgWater: number;
}

function fluidResponse(node: FlowNode, capacityEstimate: number): FluidResponse {
  const f = node.fluid;
  const solveT = (mass: number, energy: number): number =>
    solveMixtureState(mass, energy, node.volume, f.ncg, f.temperature, coolantOf(node)).temperature;
  const dU = capacityEstimate * DIFF_STEP * f.temperature;
  const dm = DIFF_STEP * (f.mass + (f.ncg ? ncgTotalMass(f.ncg) : 0));
  let T0: number, TU: number, Tm: number;
  try {
    T0 = solveT(f.mass, f.internalEnergy);
    TU = solveT(f.mass, f.internalEnergy + dU);
    Tm = solveT(f.mass + dm, f.internalEnergy);
  } catch (e) {
    throw new Error(`[StiffConvection] cannot difference the state of '${node.id}' ` +
      `(m=${f.mass} kg, U=${f.internalEnergy} J, T=${f.temperature} K, ${f.phase}): ` +
      `${e instanceof Error ? e.message : String(e)}`);
  }
  const dTdU = (TU - T0) / dU;
  if (!(dTdU > 0) || !Number.isFinite(dTdU)) {
    throw new Error(`[StiffConvection] '${node.id}' does not warm when heated: ` +
      `dT/dU=${dTdU} K/J (T=${T0} K, +${dU} J gave ${TU} K; m=${f.mass} kg, ${f.phase})`);
  }
  const capacity = 1 / dTdU;
  return { capacity, perKgWater: capacity * (Tm - T0) / dm };
}

/**
 * After the first stage: find the pairs this step cannot resolve, solve each
 * connected piece of them, stamp the pairs with their constant duty for the
 * remaining stages, and correct k0 (which was evaluated with every pair
 * live) to carry the same duty. `advection` is transport applied outside the
 * stage rates, if the step has any. Returns the number of pairs stamped.
 */
export function applyStiffConvection(
  state: SimulationState, k0: StateRates, dt: number, advection?: StateRates,
  /** Receives what each wall past saturation gives its water, by connection. */
  boiling?: Map<string, BoilingDuty>,
): number {
  const conns = state.convectionConnections;
  const cache = makeConvectionNodeProps(state);
  const liveQ = getConvectionHeatRates();

  // --- Which pairs are stiff at this step -------------------------------
  interface Stiff {
    /** Which of a vessel's two regions the wall is against here. */
    region?: Side;
    g: number; q0: number; from: number; to: number;
    /** Of a zone of an exchanger in sections, in place of g. */
    slopes?: DutySlopes;
    pair: { wall: ConvectionConnection } | { solids: ThermalConnection }
      | { surfaces: [ConvectionConnection, ConvectionConnection] };
  }
  const stiff: Stiff[] = [];
  const index = new Map<string, number>();
  const kinds: Array<Kind> = [];
  const nodeIndex = (key: string, kind: Kind): number => {
    let i = index.get(key);
    if (i === undefined) { i = kinds.length; index.set(key, i); kinds.push(kind); }
    return i;
  };
  const boils = (water: FlowNode, conn: ConvectionConnection): boolean => mayBoil(water,
    state.thermalNodes.get(conn.thermalNodeId)!.temperature, k0.thermalNodes.get(conn.thermalNodeId)?.dTemperature ?? 0, dt);
  const beds = new Map<BedGas, { walls: Stiff[]; any: boolean }>();
  for (const conn of conns) {
    const fluid = state.flowNodes.get(conn.flowNodeId);
    const wall = state.thermalNodes.get(conn.thermalNodeId);
    if (!fluid || !wall || fluid.isBoundary || conn.section) continue;
    // Ice that is melting stands at its melting point whatever it is given
    const melting = wall.ice !== undefined && icePairFace(state, conn, cache).melting;
    if (wall.ice && !(wall.mass > 0)) continue;
    const Cw = melting ? Infinity : nodeHeatCapacity(wall);
    if (fluid.layers?.both) {
      // The same for each region with its part of the wall, and both taken out
      // of the stages if either has to be
      const T = wall.temperature, h = DIFF_STEP * T;
      const partsAt = (Tw: number): { lower: number; upper: number } => {
        wall.temperature = Tw;
        try { return convectionPairParts(state, conn, cache); } finally { wall.temperature = T; }
      };
      const now = partsAt(T), up = partsAt(T + h), down = partsAt(T - h);
      const sides = (['lower', 'upper'] as const).map(region => ({
        region, g: (up[region] - down[region]) / (2 * h), q0: now[region], C: fluidHeatCapacity(fluid.layers!.both![region]),
      }));
      if (!sides.some(s => dt * s.g * (1 / Cw + 1 / s.C) > 1 || boils(fluid.layers!.both![s.region], conn))) continue;
      for (const { region, g, q0 } of sides) {
        stiff.push({
          pair: { wall: conn }, region, g, q0,
          from: nodeIndex('w:' + conn.thermalNodeId, { wallId: conn.thermalNodeId }),
          to: nodeIndex(`f:${conn.flowNodeId}#${region}`, { fluidId: conn.flowNodeId, region }),
        });
      }
      continue;
    }
    const Cf = fluidHeatCapacity(fluid);
    if (!(Cw > 0) || !(Cf > 0)) continue;
    // Tangent conductance: the live correlations, differenced in the wall
    // temperature about the start state
    // (for melting ice, in that of its face: the bulk's changes nothing)
    const T = wall.temperature;
    const h = DIFF_STEP * T;
    // Differencing the live correlations means EVALUATING them either side of
    // the wall temperature, and either evaluation can land somewhere the water
    // tables will not answer for - a fluid node holding almost nothing, whose
    // gas partial pressures are then arbitrarily small. That is a failure to
    // CHARACTERISE the pair, not a failure of the physics: the honest reply is
    // that this pair is not known to be stiff at this step, which hands it to
    // the explicit path and the error controller exactly as a sub-threshold
    // conductance would. Aborting instead ended runs that the explicit path
    // handles perfectly well (a pump casing filling from the tank above it,
    // 8 g of water in it at the first instant).
    let qUp: number, qDown: number;
    try {
      if (melting) {
        qUp = pairHeatWithFaceAt(state, conn, cache, ICE_MELTING_POINT + h);
        qDown = pairHeatWithFaceAt(state, conn, cache, ICE_MELTING_POINT - h);
      } else {
        wall.temperature = T + h;
        qUp = convectionPairHeat(state, conn, cache);
        wall.temperature = T - h;
        qDown = convectionPairHeat(state, conn, cache);
      }
    } catch {
      continue;
    } finally {
      wall.temperature = T;
    }
    let g = (qUp - qDown) / (2 * h);
    const bed = bedGasOf(conn, cache);
    if (bed) {
      const i = bed.surfaces.findIndex(s => s.id === conn.id);
      bedGasCoupling(state, bed, cache)[i].forEach((k, j) => { if (j !== i) g += k; });
    }
    if (!Number.isFinite(g)) {
      throw new Error(`[StiffConvection] pair '${conn.id}' has a non-finite conductance ` +
        `(q(${T + h} K)=${qUp} W, q(${T - h} K)=${qDown} W)`);
    }
    const fast = dt * g * (1 / Cw + 1 / Cf) > 1 || boils(cache.nozzle.get(conn.id) ?? fluid, conn);
    if (!fast && !bed) continue;
    const q0 = liveQ.get(conn.id);
    if (q0 === undefined) {
      throw new Error(`[StiffConvection] pair '${conn.id}' has no duty from the first stage - ` +
        `the convection operator must have evaluated this state`);
    }
    if (bed) {
      let held = beds.get(bed);
      if (!held) beds.set(bed, held = { walls: [], any: false });
      held.walls.push({ pair: { wall: conn }, g, q0, from: -1, to: -1 });
      held.any ||= fast;
      continue;
    }
    stiff.push({
      pair: { wall: conn }, g, q0,
      from: nodeIndex('w:' + conn.thermalNodeId, { wallId: conn.thermalNodeId, melting }),
      to: nodeIndex('f:' + conn.flowNodeId, { fluidId: conn.flowNodeId }),
    });
  }
  for (const [bed, { walls, any }] of beds) {
    if (!any) continue;
    const wallIndex = (s: ConvectionConnection): number => nodeIndex('w:' + s.thermalNodeId, { wallId: s.thermalNodeId });
    for (const e of walls) {
      const { wall } = e.pair as { wall: ConvectionConnection };
      e.from = wallIndex(wall);
      e.to = nodeIndex('f:' + wall.flowNodeId, { fluidId: wall.flowNodeId });
      stiff.push(e);
    }
    const coupling = bedGasCoupling(state, bed, cache);
    bed.surfaces.forEach((a, i) => bed.surfaces.forEach((b, j) => {
      if (j > i && coupling[i][j] !== 0) stiff.push({ pair: { surfaces: [a, b] }, g: -coupling[i][j], q0: 0, from: wallIndex(a), to: wallIndex(b) });
    }));
  }
  const extra = new Map<number, DutySlopes>();
  for (const [tubeNodeId, pairs] of exchangerPairs(state)) {
    let answer: ReturnType<typeof solveExchanger>;
    // (As for any pair: one that cannot be characterised is left to the stages)
    try { answer = solveExchanger(state, tubeNodeId, pairs, cache, true); } catch { continue; }
    const metal = pairs.tube.map(p => nodeHeatCapacity(state.thermalNodes.get(p.thermalNodeId)!));
    const fast = (['tube', 'shell'] as const).some(side => {
      const s = answer[side], C = fluidHeatCapacity(state.flowNodes.get(s.nodeId)!);
      const all = s.byNode.reduce((sum, g) => sum - g, 0);
      return C > 0 && (dt * all / C > 1 || metal.some((Cw, k) => dt * s.byWall[k][k] / Cw > 1));
    });
    if (!fast) continue;
    const walls = pairs.tube.map(p => nodeIndex('w:' + p.thermalNodeId, { wallId: p.thermalNodeId }));
    for (const side of ['tube', 'shell'] as const) {
      const s = answer[side], to = nodeIndex('f:' + s.nodeId, { fluidId: s.nodeId });
      pairs[side].forEach((conn, k) => {
        const q0 = liveQ.get(conn.id);
        if (q0 === undefined) throw new Error(`[StiffConvection] pair '${conn.id}' has no duty from the first stage`);
        const slopes: DutySlopes = new Map(walls.map((w, j) => [w, s.byWall[k][j]]));
        slopes.set(to, s.byNode[k]);
        stiff.push({ pair: { wall: conn }, g: s.byWall[k][k], q0, from: walls[k], to, slopes });
      });
      const out = extra.get(to) ?? new Map<number, number>();
      walls.forEach((w, j) => out.set(w, (out.get(w) ?? 0) - s.outByWall[j]));
      out.set(to, (out.get(to) ?? 0) - s.outByNode);
      extra.set(to, out);
    }
  }
  for (const conn of state.thermalConnections) {
    const a = state.thermalNodes.get(conn.fromNodeId);
    const b = state.thermalNodes.get(conn.toNodeId);
    if (!a || !b) continue;
    const Ca = nodeHeatCapacity(a), Cb = nodeHeatCapacity(b);
    if (!(Ca > 0) || !(Cb > 0)) continue;
    const T = a.temperature, h = DIFF_STEP * T;
    const heat = (): number =>
      conductionConductance(state, conn, a, b) * (a.temperature - b.temperature);
    const q0 = heat();
    let g: number;
    try {
      a.temperature = T + h;
      const qUp = heat();
      a.temperature = T - h;
      g = (qUp - heat()) / (2 * h);
    } finally {
      a.temperature = T;
    }
    if (!Number.isFinite(g)) {
      throw new Error(`[StiffConvection] conduction path '${conn.id}' has a non-finite conductance ` +
        `at ${T} K / ${b.temperature} K`);
    }
    if (!(dt * g * (1 / Ca + 1 / Cb) > 1)) continue;
    stiff.push({
      pair: { solids: conn }, g, q0,
      from: nodeIndex('w:' + conn.fromNodeId, { wallId: conn.fromNodeId }),
      to: nodeIndex('w:' + conn.toNodeId, { wallId: conn.toNodeId }),
    });
  }
  if (stiff.length === 0) return 0;

  // --- Each node's capacity and total heating at the start --------------
  const n = kinds.length;
  const capacity = new Array<number>(n);
  const heating = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const kind = kinds[i];
    if (kind.wallId !== undefined) {
      const wall = state.thermalNodes.get(kind.wallId)!;
      if (kind.melting) { capacity[i] = Infinity; heating[i] = 0; continue; }
      capacity[i] = nodeHeatCapacity(wall);
      heating[i] = capacity[i] * (k0.thermalNodes.get(kind.wallId)?.dTemperature ?? 0);
    } else {
      const id = kind.fluidId!, { region } = kind;
      const whole = state.flowNodes.get(id)!;
      const node = region ? whole.layers!.both![region] : whole;
      const resp = fluidResponse(node, fluidHeatCapacity(node));
      capacity[i] = resp.capacity;
      let dEnergy = 0, dMass = 0, gasCooling = 0;
      for (const rates of [k0, advection]) {
        const r = rates?.flowNodes.get(id);
        if (!r) continue;
        // (What is not the upper region's is the lower's)
        const own: Stuff = region === 'upper' ? { m: 0, U: 0 } : { m: r.dMass, U: r.dEnergy, gas: r.dNcg && { ...r.dNcg } };
        if (region && r.dUpper) addStuff(own, r.dUpper, region === 'upper' ? 1 : -1);
        dEnergy += own.U;
        dMass += own.m;
        if (own.gas) for (const s of ALL_GAS_SPECIES) gasCooling += (own.gas[s] ?? 0) * GAS_PROPERTIES[s].cv;
      }
      heating[i] = dEnergy + resp.perKgWater * dMass - node.fluid.temperature * gasCooling;
    }
    if (!Number.isFinite(heating[i]) || !(capacity[i] > 0)) {
      throw new Error(`[StiffConvection] node '${kind.wallId ?? kind.fluidId}' has heating ` +
        `${heating[i]} W on capacity ${capacity[i]} J/K`);
    }
  }

  // --- Walls passing saturation in water short of it ---------------------
  const boiled = new Map<Stiff, number>();
  for (const e of stiff) {
    if (!('wall' in e.pair)) continue;
    if (e.slopes) continue;
    const conn = e.pair.wall, whole = state.flowNodes.get(conn.flowNodeId)!;
    const water = e.region ? whole.layers!.both![e.region] : cache.nozzle.get(conn.id) ?? whole;
    if (!boils(water, conn)) continue;
    const drive = heating[e.from] + e.q0;
    const duty = boilingDuty(state, conn, water, drive, dt, () => e.region
      ? convectionPairParts(state, conn, cache)[e.region] : convectionPairHeat(state, conn, cache));
    if (!e.region) boiling?.set(conn.id, { duty, drive });
    boiled.set(e, duty);
    heating[e.from] -= duty - e.q0;
    heating[e.to] += duty - e.q0;
  }

  // --- Connected pieces, each solved on its own --------------------------
  const parent = kinds.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; }
    return i;
  };
  for (const s of stiff) parent[find(s.from)] = find(s.to);
  const pieces = new Map<number, Stiff[]>();
  for (const s of stiff) {
    const root = find(s.from);
    const list = pieces.get(root);
    if (list) list.push(s); else pieces.set(root, [s]);
  }

  for (const edges of pieces.values()) {
    const local = new Map<number, number>();
    const cap: number[] = [], heat: number[] = [];
    const at = (i: number): number => {
      let j = local.get(i);
      if (j === undefined) { j = cap.length; local.set(i, j); cap.push(capacity[i]); heat.push(heating[i]); }
      return j;
    };
    // (A wall already integrated has its duty: it couples to nothing here.)
    const localEdges = edges.map(e => boiled.has(e)
      ? { from: at(e.from), to: at(e.to), g: 0, q0: boiled.get(e)! }
      : { from: at(e.from), to: at(e.to), g: e.g, q0: e.q0 });
    const sectioned = edges.some(e => e.slopes);
    const there = (slopes: DutySlopes): DutySlopes => new Map([...slopes].map(([i, g]) => [at(i), g]));
    const duties = !sectioned ? coupledMeanDuties(cap, heat, localEdges, dt)
      : generalMeanDuties(cap, heat, localEdges.map((l, j) => ({
        from: l.from, to: l.to, q0: l.q0,
        slopes: edges[j].slopes ? there(edges[j].slopes!) : new Map([[l.from, l.g], [l.to, -l.g]]),
      })), new Map([...extra].filter(([i]) => local.has(i)).map(([i, slopes]) => [at(i), there(slopes)])), dt);
    // k0 holds each pair at q0; the step holds it at the duty
    const heatSolid = (id: string, change: number): void => {
      const r = k0.thermalNodes.get(id) ?? { dTemperature: 0 };
      r.dTemperature += change / nodeHeatCapacity(state.thermalNodes.get(id)!);
      k0.thermalNodes.set(id, r);
    };
    edges.forEach((e, j) => {
      const duty = duties[j];
      const conn = 'wall' in e.pair ? e.pair.wall : 'solids' in e.pair ? e.pair.solids : e.pair.surfaces[0];
      if (!Number.isFinite(duty)) {
        throw new Error(`[StiffConvection] pair '${conn.id}' got a non-finite duty ` +
          `(g=${e.g} W/K, q0=${e.q0} W, dt=${dt} s)`);
      }
      if ('surfaces' in e.pair) {
        // One surface more to the gas, the other as much less
        e.pair.surfaces.forEach((s, side) => {
          const more = side === 0 ? duty : -duty;
          s.implicitDuty = (s.implicitDuty ?? 0) + more;
          recordConvectionHeatRate(s.id, s.implicitDuty);
          heatSolid(s.thermalNodeId, -more);
        });
        return;
      }
      // (A wall against two regions has an edge to each, and one in a pebble
      // bed to the other surfaces round it)
      conn.implicitDuty = (conn.implicitDuty ?? 0) + duty;
      const change = duty - e.q0;
      if ('solids' in e.pair) {
        heatSolid(e.pair.solids.fromNodeId, -change);
        heatSolid(e.pair.solids.toNodeId, change);
        return;
      }
      e.pair.wall.implicitThisStep = true;
      const layers = state.flowNodes.get(e.pair.wall.flowNodeId)!.layers;
      // (A vessel of two regions that has only its gas: what it gets is the upper's)
      const above = e.region ? e.region === 'upper' : layers !== undefined && layers.at.upper.V > 0;
      if (above) e.pair.wall.implicitUpperDuty = duty;
      recordConvectionHeatRate(conn.id, conn.implicitDuty);
      const solid = state.thermalNodes.get(e.pair.wall.thermalNodeId)!;
      if (solid.ice) {
        // Not in proportion: some melts it and some warms it
        addIceHeat(k0, solid, e.pair.wall, -e.q0, -1);
        addIceHeat(k0, solid, e.pair.wall, -duty);
      } else heatSolid(solid.id, -change);
      const fluidId = e.pair.wall.flowNodeId;
      const fr = k0.flowNodes.get(fluidId) ?? { dMass: 0, dEnergy: 0 };
      fr.dEnergy += change;
      if (above) upperRates(fr).U += change;
      k0.flowNodes.set(fluidId, fr);
    });
  }
  return stiff.length;
}
