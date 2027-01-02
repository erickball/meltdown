/**
 * The neutrons of a core cut into levels and rings, each part as it is: its own
 * fuel, coolant and moderator, and whatever control rods reach into it.
 *
 * Point kinetics, which everything else here is written for, comes out of this
 * when a core is the same all through. At each point of the mesh m, with s the
 * neutrons made per second and C the precursors of delayed ones,
 *
 *   s = K ((1 - beta) s + lambda C + S),   dC/dt = beta s - lambda C
 *
 * where K (core-regions.ts) turns neutrons born into neutrons made. Units are point
 * kinetics': s adds up to N / Lambda, N the power over nominal.
 *
 * The first is the prompt jump, and is solved and not integrated. Near prompt
 * critical and above it has no answer (or the wrong one), and only how MUCH power
 * there is is integrated, by point kinetics with the reactivity this finds, its
 * shape being the one the core as it is would settle into. So the shape of a fast
 * excursion is never behind what the core is like.
 *
 * Reactivity of the core as a whole from elsewhere (burnable poison, coefficients a
 * design states) is r more births, or fewer, for each neutron made, wherever it is:
 * 1 - beta + r in place of 1 - beta. That is exactly r on top, and bends nothing.
 */
import type { NeutronicsState, RodBank, SimulationState } from '../types';
import { cutAt, FEW, makeMesh, Multiplication, settle, type FewGroup, type Mesh } from '../core-regions';
import { latticeConstants } from '../lattice';
import { coreStretch, rodsLowered } from './core-expansion';
import { BORON_REF_WATER_DENSITY, getSolidModeratorTemps, coreCoolantAggregate, normalizedNeutronSource, requireCoreCoolant } from './neutronics';

/** Where a bank is, 0 in and 1 out, for the core's one rod position. */
export function bankPosition(bank: RodBank, position: number): number {
  if (bank.stuckAt !== undefined) return bank.stuckAt;
  const [from, to] = bank.travel ?? [0, 1];
  return Math.min(1, Math.max(0, (position - from) / (to - from)));     // (the rods' stops)
}

export interface RegionResult {
  rho: number;
  /** Neutrons made per second by point of the mesh, over nominal and Lambda; undefined if that close to prompt critical. */
  made?: Float64Array;
  /** As the core would have them by itself, adding to 1. */
  shape: Float64Array;
  /** What a neutron born at each point is worth, `shape` being worth 1 in all. */
  worth(): Float64Array;
}

/** Points the mesh of a core has precursors at: those of the core itself. */
export function corePoints(mesh: Mesh): number[] {
  return mesh.places.flatMap((p, i) => typeof p === 'object' ? [i] : []);
}

const meshes = new WeakMap<number[], Mesh>();
export function regionMesh(n: NeutronicsState): Mesh {
  const r = n.regions!, lp = n.latticeParams!;
  let mesh = meshes.get(r.levelBounds);
  if (!mesh) meshes.set(r.levelBounds, mesh = makeMesh(lp.coreDiameter * 50, lp.activeHeight * 100, r.levelBounds, r.ringBounds, (lp.reflectorThickness ?? 0) * 100));
  return mesh;
}

/** The mesh of a core grown this much longer and wider. */
function stretchedMesh(m: Mesh, long: number, wide: number): Mesh {
  return long === 1 && wide === 1 ? m : { ...m, r: m.r.map(x => x * wide), z: m.z.map(x => x * long), volume: m.volume.map(v => v * long * wide * wide) };
}

/** A cell as the neutrons see it: temperatures, K; kg/m³ of coolant; fuel gone from it. */
const PER_CELL = 5;
/** And of the core as a whole, before where its banks are: boron, even reactivity, its length and width over those built, kg/m³ round it. */
const OF_CORE = 5;

/** All that the answer depends on besides what the core is built of, one after another. */
function readCore(n: NeutronicsState, state: SimulationState): number[] {
  const r = n.regions!, out: number[] = [], solid = n.moderatorTempCoeff !== undefined || n.reflectorTempCoeff !== undefined ? getSolidModeratorTemps(n, state) : {};
  const node = (id: string) => {
    const t = state.thermalNodes.get(id);
    if (!t) throw new Error(`[Neutronics] core '${n.coreId}' is made of '${id}', which is not a thermal node`);
    return t;
  };
  let fuelMass = 0, fuelHeat = 0;
  for (const cell of n.expansion ? r.cells : []) { const f = node(cell.fuel); fuelMass += f.mass; fuelHeat += f.mass * f.temperature; }
  let even = -(n.poisonWorth ?? 0), boron = 0;
  if (n.reflectorTempCoeff !== undefined && solid.reflectorTemp !== undefined) even += n.reflectorTempCoeff * (solid.reflectorTemp - (n.refReflectorTemp ?? solid.reflectorTemp));
  if (n.moderatorTempCoeff !== undefined && solid.moderatorTemp !== undefined) even += n.moderatorTempCoeff * (solid.moderatorTemp - (n.refModeratorTemp ?? solid.moderatorTemp));
  if (n.boronWorthPerPpm === undefined) boron = n.boronPpm ?? 0;
  else if (n.boronPpm) even += n.boronWorthPerPpm * n.boronPpm * coreCoolantAggregate(n.coolantNodeIds!, state, n.coolantShares).density / BORON_REF_WATER_DENSITY;
  r.cells.forEach((cell, c) => {
    let fuelTemp = 0, gone = 0;
    r.fuel[c].forEach((share, d) => {
      if (!share) return;
      const f = node(r.cells[d].fuel);
      fuelTemp += share * f.temperature;
      gone += share * (1 - f.mass / (f.initialMass ?? f.mass));
    });
    const cool = state.flowNodes.get(cell.coolant);
    if (!cool) throw new Error(`[Neutronics] core '${n.coreId}' is cooled by '${cell.coolant}', which is not a flow node`);
    requireCoreCoolant(n, cool);
    const density = cool.fluid.mass / cool.volume, moderator = cell.moderator !== undefined ? node(cell.moderator).temperature : NaN;
    out.push(fuelTemp, density, cool.fluid.temperature, n.moderatorTempCoeff === undefined ? moderator : NaN, gone);
  });
  // (all the fuel is as long as its mean temperature makes it)
  const size = n.expansion ? coreStretch(n, state, fuelHeat / fuelMass) : {};
  out.push(boron, even, size.fuelStretch ?? 1, size.widthStretch ?? 1, size.aroundDensity ?? NaN);
  // (drives from below stand in what comes in, and push their rods the other way: left alone)
  const down = rodsLowered(n, state);
  for (const bank of r.banks) {
    const at = bankPosition(bank, n.controlRodPosition);
    out.push(down && !bank.fromBelow ? Math.min(1, Math.max(0, at - down)) : at);
  }
  return out;
}

/** What is at every point of the mesh, its edges put where rods end. */
function fill(n: NeutronicsState, read: number[]): { mesh: Mesh; part: Int32Array; stuff: FewGroup[]; chi: Float64Array } {
  const r = n.regions!, lp = n.latticeParams!, lattice = latticeConstants(lp), rings = r.ringBounds.length - 1, H = lp.activeHeight * 100;
  const [boronPpm, , fuelStretch, widthStretch, aroundDensity] = read.slice(r.cells.length * PER_CELL), where = read.slice(r.cells.length * PER_CELL + OF_CORE);
  const tips = r.banks.map((b, i) => (b.fromBelow ? 1 - where[i] : where[i]) * H);
  const { mesh, part } = cutAt(stretchedMesh(regionMesh(n), fuelStretch, widthStretch), tips);
  // How many times the core's average each bank puts in each ring, times its share of all the rods
  const thick = r.banks.map(b => Array.from({ length: rings }, (_, j) => {
    const share = b.share ?? 1 / r.banks.length;
    return b.rings ? share * b.rings[j] / (r.ringBounds[j + 1] ** 2 - r.ringBounds[j] ** 2) : share;
  }));
  // Each stretch of each cell between rod ends is the same all through
  const wanted = r.cells.map(() => new Map<number, number[]>()), J = mesh.rings;
  mesh.places.forEach((place, p) => {
    if (typeof place !== 'object') return;
    const i = Math.floor(p / J), middle = (mesh.z[i] + mesh.z[i + 1]) / 2;
    let rods = 0;
    r.banks.forEach((b, k) => { if (b.fromBelow ? middle < tips[k] : middle > tips[k]) rods += thick[k][place.ring]; });
    const of = wanted[place.level * rings + place.ring], here = of.get(rods);
    if (here) here.push(p); else of.set(rods, [p]);
  });
  const around = mesh.places.some(p => typeof p !== 'object') ? lattice.around(isNaN(aroundDensity) ? undefined : aroundDensity) : undefined;
  const stuff: FewGroup[] = mesh.places.map(() => around!);
  wanted.forEach((of, c) => {
    const [fuelTemp, coolantDensity, coolantTemp, moderatorTemp, gone] = read.slice(c * PER_CELL, (c + 1) * PER_CELL), amounts = [...of.keys()];
    const made = lattice.at({ fuelTemp, coolantDensity, coolantTemp, moderatorTemp: isNaN(moderatorTemp) ? undefined : moderatorTemp, boronPpm, fuelStretch, widthStretch },
      amounts.map(a => a * r.rods));
    amounts.forEach((a, i) => {
      const x = made[i];
      // (a core in one piece loses half its reactivity with all its fuel, which this is as near as it goes)
      for (let g = 0; g < FEW; g++) x[2 * FEW + g] *= 1 - 0.5 * gone;
      for (const p of of.get(a)!) stuff[p] = x;
    });
  });
  return { mesh, part, stuff, chi: lattice.chi };
}

/** What has been worked out lately: a step asks after the same core several times over. */
interface Known { n: NeutronicsState; mesh: Mesh; read: number[]; result: RegionResult }
const lately: Known[] = [];
const LATELY = 4;

/** How near prompt critical the prompt jump is used, as for a core in one piece: see PROMPT_JUMP_MARGIN. */
export function solveRegions(n: NeutronicsState, state: SimulationState, margin: number): RegionResult {
  const r = n.regions!, core = readCore(n, state), S = normalizedNeutronSource(n), base = regionMesh(n), points = corePoints(base);
  if (r.precursors.length !== points.length) throw new Error(`[Neutronics] core '${n.coreId}' has precursors at ${r.precursors.length} points and ${points.length} to have them at`);
  const read = [...core, r.rods, n.delayedNeutronFraction, n.precursorDecayConstant, S, ...r.precursors];
  const found = lately.find(k => k.mesh === base && k.n.latticeParams === n.latticeParams && k.n.regions!.banks === r.banks && k.read.length === read.length
    && k.read.every((x, i) => Object.is(x, read[i])));
  if (found) return found.result;

  const { mesh, part, stuff, chi } = fill(n, core), K = new Multiplication(mesh, stuff, chi);
  const gather = (fine: Float64Array): Float64Array => {
    const out = new Float64Array(base.volume.length);
    fine.forEach((x, p) => { out[part[p]] += x; });
    return out;
  };
  const born = new Float64Array(base.volume.length);
  let total = 0;
  points.forEach((p, i) => { total += born[p] = n.precursorDecayConstant * r.precursors[i] + S * base.share[p]; });
  // (Evenly over a point that a rod ends in, though more are born in the half without
  // it: power comes out up to 0.1% low. With nothing to start from there is still a k.)
  const source = mesh.share.map((x, p) => total > 0 ? x / base.share[part[p]] * born[part[p]] || 0 : x);
  const even = core[r.cells.length * PER_CELL + 1], prompt = 1 - n.delayedNeutronFraction + even;
  const settled = settle(x => K.apply(x), source, k => 1 / k - prompt > margin ? [prompt] : []);
  const rho = 1 - 1 / settled.k + even, shape = gather(settled.shape);
  let worth: Float64Array | undefined;
  const result: RegionResult = {
    rho, shape,
    made: n.delayedNeutronFraction - rho > margin ? (total > 0 ? gather(settled.driven(prompt)) : new Float64Array(shape.length)) : undefined,
    worth: () => {
      if (worth) return worth;
      const back = settle(x => K.applyTransposed(x), mesh.share).shape;
      let whole = 0;
      back.forEach((x, p) => { whole += x * settled.shape[p]; });
      const each = gather(back.map((x, p) => base.share[part[p]] ? x / whole * mesh.share[p] / base.share[part[p]] : 0));
      const sum = each.reduce((s, x, p) => s + x * shape[p], 0);      // (1, but for points a rod ends in)
      return worth = each.map(x => x / sum);
    },
  };
  lately.unshift({ n: { ...n }, mesh: base, read, result });
  if (lately.length > LATELY) lately.pop();
  return result;
}

const WORTH_STEPS = 20;

/** What the rods take at each of some positions from all in to all out, the core being as it is, which would have `out` of reactivity without any. */
export function rodWorthCurve(n: NeutronicsState, state: SimulationState, out: number): number[] {
  return Array.from({ length: WORTH_STEPS + 1 }, (_, i) => solveRegions({ ...n, controlRodPosition: i / WORTH_STEPS }, state, Infinity).rho - out);
}

/** How much rod, in banks' worth, takes `worth` between all out and all in, for a design that says only that. */
export function rodsWorth(n: NeutronicsState, state: SimulationState, worth: number): number {
  if (!(worth >= 0)) throw new Error(`[Neutronics] core '${n.coreId}' has control rods worth ${worth}`);
  const takes = (rods: number): number => {
    const at = (controlRodPosition: number): number => solveRegions({ ...n, controlRodPosition, regions: { ...n.regions!, rods } }, state, Infinity).rho;
    return at(1) - at(0);
  };
  let lo = 0, hi = 4, most = takes(hi);
  while (most < worth) {
    lo = hi; hi *= 2;
    const more = takes(hi);
    if (hi > 1e4 || more <= most) throw new Error(`[Neutronics] no amount of rod where the banks of core '${n.coreId}' stand takes ${worth} (${most} is about the most)`);
    most = more;
  }
  return root(rods => takes(rods) - worth, lo, hi);
}

/** The rod position the core is critical at as it is, to 0.01 pcm; undefined, with its reactivity rods out and in, if it is at none. */
export function criticalPosition(n: NeutronicsState, state: SimulationState): { position?: number; out: number; in: number } {
  const at = (position: number): number => solveRegions({ ...n, controlRodPosition: position }, state, Infinity).rho;
  const out = at(1), ins = at(0);
  if (!(ins <= 0 && out >= 0)) return { out, in: ins };
  return { position: root(at, 0, 1), out, in: ins };
}

/** Where `f`, a reactivity that rises from below nought at `lo` to above it at `hi`, is nought to 0.01 pcm: false position, halving the end that stays put. */
function root(f: (x: number) => number, lo: number, hi: number): number {
  let a = f(lo), b = f(hi);
  if (b === a) return lo;
  for (let round = 0, side = 0; round < 100; round++) {
    const x = lo - a * (hi - lo) / (b - a), y = f(x);
    if (Math.abs(y) < 1e-7) return x;
    if (y < 0) { lo = x; a = y; if (side < 0) b /= 2; side = -1; } else { hi = x; b = y; if (side > 0) a /= 2; side = 1; }
  }
  throw new Error(`[Neutronics] no answer between ${lo} and ${hi} (${a} and ${b})`);
}

/** Neutrons made per second by point, over nominal and Lambda, in a core its source alone keeps going, delayed neutrons and all. */
export function sourceDriven(n: NeutronicsState, state: SimulationState): Float64Array {
  const still = { ...n, delayedNeutronFraction: 0, regions: { ...n.regions!, precursors: n.regions!.precursors.map(() => 0) } };
  const { made, rho } = solveRegions(still, state, 0);
  if (!made) throw new Error(`[Neutronics] core '${n.coreId}' is not shut down (reactivity ${rho})`);
  return made;
}

/** The precursors in balance with `made`. */
export function holdPrecursors(n: NeutronicsState, made: Float64Array): void {
  const held = corePoints(regionMesh(n)).map(p => n.delayedNeutronFraction * made[p] / n.precursorDecayConstant);
  n.regions = { ...n.regions!, precursors: held };
  n.precursorConcentration = held.reduce((a, b) => a + b, 0);
}

/** A core's banks as its plant file has them, or one of all its rods, with what makes no sense refused. */
export function checkRodBanks(banks: RodBank[] | undefined, rings: number, core: string): RodBank[] {
  if (banks === undefined) return [{}];
  const fail = (i: number, what: string): never => { throw new Error(`[Neutronics] core '${core}', rod bank ${banks[i]?.name ?? i + 1}: ${what}`); };
  const near1 = (x: number): boolean => Math.abs(x - 1) < 1e-6;
  if (!banks.length) throw new Error(`[Neutronics] core '${core}' has a list of rod banks with none in it`);
  banks.forEach((b, i) => {
    if ((b.share === undefined) !== (banks[0].share === undefined)) fail(i, 'either every bank says what share of the rods it is, or none does');
    if (b.share !== undefined && !(b.share >= 0)) fail(i, `${b.share} is no share of the rods`);
    if (b.rings && (b.rings.length !== rings || b.rings.some(x => !(x >= 0)) || !near1(b.rings.reduce((s, x) => s + x, 0)))) fail(i, `its rods are spread over the core's ${rings} rings as ${JSON.stringify(b.rings)}, which should be that many shares adding to 1`);
    if (b.travel && !(b.travel[0] >= 0 && b.travel[1] > b.travel[0] && b.travel[1] <= 1)) fail(i, `it travels from ${b.travel[0]} to ${b.travel[1]}, which should be from 0 or more up to 1 or less`);
    if (b.stuckAt !== undefined && !(b.stuckAt >= 0 && b.stuckAt <= 1)) fail(i, `it is stuck at ${b.stuckAt}, which should be from 0 (in) to 1 (out)`);
  });
  if (banks[0].share !== undefined && !near1(banks.reduce((s, b) => s + b.share!, 0))) throw new Error(`[Neutronics] core '${core}': its rod banks' shares add to ${banks.reduce((s, b) => s + b.share!, 0)}, not 1`);
  return banks.map(b => ({ ...b }));
}

/** Each cell's share of the power, its fuel wherever that now is. `n.cellShares` is replaced, not changed. */
export function shareOutPower(n: NeutronicsState, made: Float64Array): void {
  const r = n.regions!, mesh = regionMesh(n), rings = r.ringBounds.length - 1, built = new Float64Array(r.cells.length);
  let all = 0;
  mesh.places.forEach((p, i) => { if (typeof p === 'object') { built[p.level * rings + p.ring] += made[i]; all += made[i]; } });
  if (!(all > 0)) return;       // (no power to share)
  n.cellShares = Object.fromEntries(r.cells.map((cell, d) => [cell.fuel, {
    power: r.fuel.reduce((s, to, c) => s + to[d] * built[c], 0) / all, inventory: n.cellShares![cell.fuel].inventory,
  }]));
}

/** What the rods take at `position`, and how fast that changes with it, off the curve. */
export function rodCurve(curve: number[], position: number): { rho: number; slope: number } {
  const x = position * (curve.length - 1), i = Math.min(curve.length - 2, Math.max(0, Math.floor(x))), d = curve[i + 1] - curve[i];
  return { rho: curve[i] + (x - i) * d, slope: d * (curve.length - 1) };
}

/** Where on the curve the rods take `rho`; below 0 or above 1 if nowhere. */
export function positionOnCurve(curve: number[], rho: number): number {
  if (rho < curve[0]) return -Infinity;
  const i = curve.findIndex(x => x >= rho);
  return i < 0 ? Infinity : i === 0 ? 0 : (i - 1 + (rho - curve[i - 1]) / (curve[i] - curve[i - 1])) / (curve.length - 1);
}
