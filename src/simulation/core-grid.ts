/**
 * Core nodalization: the axial x radial cell grid a core is divided into.
 *
 * A single-node core reports one fuel temperature, and for a pebble bed that
 * is not a coarse answer but the wrong one. Release from TRISO fuel is
 * exponential in temperature (src/simulation/triso.ts fits the SiC lifetime
 * with Q = 663 kJ/mol), so it is dominated by the hot tail of the core's
 * temperature distribution - and in the reference DLOFC/PLOFC analyses that
 * tail sits ~700 K above the volume-weighted core mean. Averaging it away
 * under-reports release by orders of magnitude, not by a factor.
 *
 * WHAT THE RESOLUTION IS FOR. Coarsening the reference 5 x 19 field onto
 * candidate grids (scripts/gothic-coarsening-study.py) says:
 *
 *   - axial resolution first: with 3 uniform axial bins, going from 1 to 4
 *     radial rings moves a release proxy from 6% to 7% of the reference
 *   - grading beats counting: 8 cells graded toward the top of the core
 *     recover 73% where 15 uniform cells recover 63%
 *   - radial pays only once the axial mesh is graded (60% -> 76%)
 *
 * so the grid is specified as explicit level BOUNDARIES rather than a count,
 * and the default grading is finer toward the top, where every hot cell in
 * the reference dataset sat. (The coarsening study that set the five-level
 * grading was run against a pebble-bed power field peaked near the top; a
 * core peaked elsewhere wants its own bounds, which is why they are an
 * input rather than a constant.)
 *
 * CONVENTIONS
 *
 * Levels are numbered 0..n-1 from the BOTTOM of the active bed, rings 0..m-1
 * from the CENTRE out. Both are independent of which way the coolant flows:
 * flow direction is a property of how the core's ports are wired, and the
 * grid has no opinion about it.
 *
 * Rings are equal-volume by default (equal annular area), because the study
 * above found equal-volume rings beat rings that isolate a thin hot inner
 * channel: isolating it raises the peak but leaves the rest of the core in
 * one smeared cell.
 *
 * A 1 x 1 grid keeps the legacy node ids - `cb-1` for the gas, `cb-1-fuel`
 * and `cb-1-clad` for the solids - so every existing plant builds exactly as
 * before. That is deliberate: those ids appear in presets, controllers,
 * scenario actions and tests, and a nodalized core is a new capability rather
 * than a change to every other reactor. A nodalized core names its cells
 * `cb-1-z{level}r{ring}` (1-based, to read like the documents) and its gas
 * levels `cb-1` (the bottom level) plus `cb-1-z{level}`.
 */

import type { ThermalNode } from './types';
import { coreCylinder } from '../reactor-geometry';

/** One cell of the grid. */
export interface CoreCell {
  /** 0-based, from the bottom of the active bed. */
  level: number;
  /** 0-based, from the core centreline. */
  ring: number;
  /** Fraction of the active core volume in this cell. */
  volumeFraction: number;
  /** Fraction of total core power generated in this cell. */
  powerFraction: number;
  /** Fraction of the core's fission products, and of their decay heat, in it.
   *  Pebbles pass through the whole bed several times, so theirs goes by volume;
   *  rods stay where they are, and have burnt up where the power is. */
  inventoryFraction: number;
  /** Thermal node holding this cell's fuel (TRISO kernels). */
  fuelNodeId: string;
  /** Thermal node holding this cell's graphite (pebble matrix). */
  matrixNodeId: string;
  /** Flow node this cell's coolant belongs to (one per level). */
  gasNodeId: string;
  /** Id suffix for everything else this cell owns (connections, and so on):
   *  empty for the single-cell core, `-z{level}r{ring}` otherwise, so a
   *  legacy plant's connection ids are unchanged. */
  suffix: string;
}

export interface CoreGrid {
  nLevels: number;
  nRings: number;
  /** nLevels+1 fractions of the active height, from the bottom: 0 ... 1. */
  levelBounds: number[];
  /** nRings+1 fractions of the core radius, from the centre: 0 ... 1. */
  ringBounds: number[];
  /** Flow node id per level, index 0 = bottom. */
  gasNodeIds: string[];
  /**
   * Flow node ids of the space ABOVE the bed, bottom first - a PWR's upper
   * plenum, a pebble bed's top cavity. Empty for a single-cell core and for
   * one whose bed reaches the roof of its barrel.
   *
   * It is its own gas because it is not part of any cell: the top level used
   * to hold it, which in pwr.json meant the bed's top 0.7 m shared one
   * temperature with 46 m3 of plenum, and the 6 m of barrel standing over the
   * core was washed by gas the fuel was heating directly.
   */
  plenumNodeIds: string[];
  cells: CoreCell[][];
  /** True when this is the legacy single-cell core. */
  single: boolean;
}

/** Every gas node of a core, bottom first: its levels, then the space over the bed. */
export function coreGasNodeIds(grid: CoreGrid): string[] {
  return [...grid.gasNodeIds, ...grid.plenumNodeIds];
}

/**
 * Default axial boundaries for an n-level grid, graded toward the top of the
 * core. The five-level set is the one measured in the coarsening study (the
 * reference field's nodes 8, 12, 15 and 17 of 19 from the bottom); other
 * counts grade geometrically toward the top with the same ratio, so a change
 * of count stays a change of resolution rather than of shape.
 */
export function defaultLevelBounds(n: number): number[] {
  if (n === 1) return [0, 1];
  if (n === 5) return [0, 0.421, 0.632, 0.789, 0.895, 1];
  // Geometric grading: each level above is RATIO times the thickness of the
  // one below it, normalized to the active height.
  const RATIO = 0.66;
  const widths: number[] = [];
  let w = 1;
  for (let i = 0; i < n; i++) { widths.push(w); w *= RATIO; }
  const total = widths.reduce((s, x) => s + x, 0);
  const bounds = [0];
  let acc = 0;
  for (const width of widths) {
    acc += width / total;
    bounds.push(Math.min(1, acc));
  }
  bounds[bounds.length - 1] = 1;
  return bounds;
}

/**
 * Height (m) of the space over the active bed, inside the core's own region:
 * a PWR's upper plenum, the cavity over a pebble bed. Zero or less where the
 * bed reaches the roof, and then the core has no plenum node.
 *
 * (`coreBottomElevation` defaults to 0.5 m, as everywhere else it is read.)
 */
export function plenumHeight(
  component: { height?: number; coreBottomElevation?: number },
): number {
  return (component.height ?? 0) - (component.coreBottomElevation ?? 0.5)
    - coreCylinder(component).activeHeight;
}

/** How far water or steel round a core of rods throws its neutrons back, as
 *  extra core length at each end (m; from memory, 7 to 10 cm for water). */
const WATER_REFLECTOR_SAVINGS = 0.08;

/**
 * Power by level of a core that is the same lattice all the way up: the cosine
 * that solves the diffusion equation for it, zero a little beyond each end. For
 * a 3.7 m core the middle makes 1.5 times the average.
 */
export function cosineLevelPower(levelBounds: number[], activeHeight: number): number[] {
  const at = (b: number): number => Math.sin(Math.PI * (b - 0.5) * activeHeight / (activeHeight + 2 * WATER_REFLECTOR_SAVINGS));
  const whole = at(1) - at(0);
  return levelBounds.slice(1).map((b, i) => (at(b) - at(levelBounds[i])) / whole);
}

/** Equal-volume ring boundaries as fractions of the core radius. */
export function equalVolumeRingBounds(n: number): number[] {
  const out: number[] = [];
  for (let i = 0; i <= n; i++) out.push(Math.sqrt(i / n));
  return out;
}

/**
 * Build the grid a core component declares.
 *
 * `axialNodes` / `radialRings` default to 1, which reproduces the legacy
 * single-node core exactly. `axialBounds` overrides the default grading;
 * `powerShape` overrides the default, which is power following volume for
 * pebbles and, for rods, a cosine up the core and level across it.
 */
export function coreGrid(component: {
  id: string;
  axialNodes?: number;
  radialRings?: number;
  axialBounds?: number[];
  radialBounds?: number[];
  powerShape?: number[][];
  fuelForm?: string;
  fuelRodCount?: number;
  height?: number;
  coreBottomElevation?: number;
}): CoreGrid {
  const id = component.id;
  const nLevels = component.axialNodes ?? 1;
  const nRings = component.radialRings ?? 1;
  if (!Number.isInteger(nLevels) || nLevels < 1 ||
      !Number.isInteger(nRings) || nRings < 1) {
    throw new Error(
      `[CoreGrid] Core '${id}': axialNodes=${component.axialNodes} and ` +
      `radialRings=${component.radialRings} must be positive integers.`);
  }
  const single = nLevels === 1 && nRings === 1;

  // (the grading toward the top is a pebble bed's)
  const rods = (component.fuelRodCount ?? 0) > 0 && component.fuelForm !== 'pebbles';
  const levelBounds = component.axialBounds
    ? [0, ...component.axialBounds, 1]
    : rods ? Array.from({ length: nLevels + 1 }, (_, i) => i / nLevels)
    : defaultLevelBounds(nLevels);
  const ringBounds = component.radialBounds
    ? [0, ...component.radialBounds, 1]
    : equalVolumeRingBounds(nRings);
  checkBounds(id, 'axial', levelBounds, nLevels);
  checkBounds(id, 'radial', ringBounds, nRings);

  // Volume shares. Axially the bed is a cylinder, so a level's share is its
  // height share; radially a ring's share is its annular area share.
  const levelVol = levelBounds.slice(1).map((b, i) => b - levelBounds[i]);
  const ringVol = ringBounds.slice(1).map(
    (b, i) => b * b - ringBounds[i] * ringBounds[i]);

  const power = component.powerShape;
  if (power) {
    if (power.length !== nLevels || power.some(row => row.length !== nRings)) {
      throw new Error(
        `[CoreGrid] Core '${id}': powerShape is ${power.length} x ` +
        `${power[0]?.length}, but the grid is ${nLevels} x ${nRings}. The ` +
        `shape is indexed [level][ring], bottom level and inner ring first.`);
    }
    const sum = power.reduce((s, row) => s + row.reduce((t, v) => t + v, 0), 0);
    if (!(Math.abs(sum - 1) < 1e-3)) {
      throw new Error(
        `[CoreGrid] Core '${id}': powerShape sums to ${sum.toFixed(4)}, not 1. ` +
        `It is a distribution of the core's power over its cells, so it has ` +
        `to account for all of it.`);
    }
    for (const row of power) {
      for (const v of row) {
        if (!(v >= 0)) {
          throw new Error(
            `[CoreGrid] Core '${id}': powerShape holds ${v}, which is not a ` +
            `non-negative fraction of core power.`);
        }
      }
    }
  }

  const levelPower = rods && !single ? cosineLevelPower(levelBounds, coreCylinder(component).activeHeight) : levelVol;

  const gasNodeIds = Array.from({ length: nLevels },
    (_, a) => (a === 0 ? id : `${id}-z${a + 1}`));
  // The space over the bed, when the component leaves any: one node, which is
  // what `coreLevelCuts` cuts off the top level (core-cells.ts).
  const plenumNodeIds = single || !(plenumHeight(component) > 0) ? [] : [`${id}-plenum`];

  const cells: CoreCell[][] = [];
  for (let a = 0; a < nLevels; a++) {
    const row: CoreCell[] = [];
    for (let r = 0; r < nRings; r++) {
      const volumeFraction = levelVol[a] * ringVol[r];
      const suffix = single ? '' : `-z${a + 1}r${r + 1}`;
      const powerFraction = power ? power[a][r] : levelPower[a] * ringVol[r];
      row.push({
        suffix,
        level: a,
        ring: r,
        volumeFraction,
        powerFraction,
        inventoryFraction: rods ? powerFraction : volumeFraction,
        fuelNodeId: single ? `${id}-fuel` : `${id}-fuel${suffix}`,
        matrixNodeId: single ? `${id}-clad` : `${id}-clad${suffix}`,
        gasNodeId: gasNodeIds[a],
      });
    }
    cells.push(row);
  }

  return { nLevels, nRings, levelBounds, ringBounds, gasNodeIds, plenumNodeIds, cells, single };
}

function checkBounds(id: string, what: string, bounds: number[], n: number): void {
  if (bounds.length !== n + 1) {
    throw new Error(
      `[CoreGrid] Core '${id}': ${what} bounds ${JSON.stringify(bounds)} do not ` +
      `divide the core into ${n} parts (need ${n + 1} boundaries including 0 and 1).`);
  }
  if (bounds[0] !== 0 || bounds[bounds.length - 1] !== 1) {
    throw new Error(
      `[CoreGrid] Core '${id}': ${what} bounds must run from 0 to 1, got ` +
      `${bounds[0]} to ${bounds[bounds.length - 1]}.`);
  }
  for (let i = 1; i < bounds.length; i++) {
    if (!(bounds[i] > bounds[i - 1])) {
      throw new Error(
        `[CoreGrid] Core '${id}': ${what} bounds must increase, but ` +
        `${bounds[i]} follows ${bounds[i - 1]}.`);
    }
  }
}

/** Flatten the grid to its cells, in [level][ring] order. */
export function coreCells(grid: CoreGrid): CoreCell[] {
  return grid.cells.flat();
}

/**
 * Mid-radius of a ring as a fraction of the core radius: the radius that
 * splits the ring's own volume in half, which is where its lumped
 * temperature belongs for a conduction length.
 */
export function ringMidRadiusFraction(grid: CoreGrid, ring: number): number {
  const a = grid.ringBounds[ring], b = grid.ringBounds[ring + 1];
  return Math.sqrt(0.5 * (a * a + b * b));
}

/** Mid-height of a level as a fraction of the active height. */
export function levelMidFraction(grid: CoreGrid, level: number): number {
  return 0.5 * (grid.levelBounds[level] + grid.levelBounds[level + 1]);
}

/** What a core's fuel nodes say as a whole, whether it has one or many. */
export interface CoreFuelState {
  nodes: ThermalNode[];
  /** Mass-weighted mean temperature, K. */
  mean: number;
  /** Hottest node's temperature, K. */
  peak: number;
  /** Mass still in the core over the mass it was built with. */
  remaining: number;
}

/**
 * A core's fuel (or matrix/cladding) nodes in a built state: the bare
 * `-fuel` / `-clad` node of a single-cell core, or one per cell. Read off the
 * state rather than the component, so displays and saves need no grid.
 */
export function coreSolidNodes(
  thermalNodes: Map<string, ThermalNode>, coreId: string, kind: 'fuel' | 'clad',
): ThermalNode[] {
  const stem = `${coreId}-${kind}`;
  const single = thermalNodes.get(stem);
  if (single) return [single];
  const out: ThermalNode[] = [];
  for (const [id, node] of thermalNodes) {
    if (id.startsWith(stem) && /^-z\d+r\d+$/.test(id.slice(stem.length))) out.push(node);
  }
  return out;
}

/** The fuel of core `coreId`, or undefined if the state holds none. */
export function coreFuelState(
  thermalNodes: Map<string, ThermalNode>, coreId: string,
): CoreFuelState | undefined {
  const nodes = coreSolidNodes(thermalNodes, coreId, 'fuel');
  if (nodes.length === 0) return undefined;
  let m = 0, mT = 0, built = 0, peak = -Infinity;
  for (const n of nodes) {
    m += n.mass;
    mT += n.mass * n.temperature;
    built += n.initialMass ?? n.mass;
    peak = Math.max(peak, n.temperature);
  }
  return { nodes, mean: m > 0 ? mT / m : peak, peak, remaining: built > 0 ? m / built : 1 };
}
