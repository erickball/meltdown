/**
 * Wiring for a nodalized core: the coolant node of each axial level, which a
 * core of rods has too (the rest of its wiring is in core-rods.ts), and for a
 * pebble bed the thermal nodes of each cell and the heat paths between them.
 *
 * WHY THE CELLS EXIST: see core-grid.ts. Release from TRISO fuel goes as
 * exp(-Q/RT) with Q = 663 kJ/mol, so it is set by the hot tail of the core's
 * temperature distribution, which sits ~700 K above the core mean in the
 * reference DLOFC/PLOFC analyses. A single-node core cannot report it.
 *
 * A 1 x 1 grid produces exactly the node ids, areas and conductances the
 * single-node core always had, so this is one code path rather than a
 * nodalized special case - the legacy core is the N = 1 instance of it.
 *
 * THE HEAT PATHS, per cell:
 *
 *   kernels --(pebble interior)--> matrix --(convection)--> this level's gas
 *                                   |
 *                                   +--(packed bed)--> the ring outside it
 *                                   +--(packed bed)--> the levels above/below
 *                                   +--(packed bed)--> the reflector, if outermost
 *
 * Radial and axial cell-to-cell conduction is the SAME packed-bed model the
 * bed-to-reflector path already used (effective conductivity of a sphere
 * packing with radiation between particles, operators/conduction.ts), given
 * the shape factor of the interface in question. That matters most in the
 * accidents this grid is for: once the helium is stagnant, conduction
 * through the bed is the only way heat moves, and it is what sets both the
 * radial gradient to the reflector and how much the axial profile flattens.
 */

import type { FlowNode, FluidState, SimulationState, ThermalNode } from './types';
import {
  PEBBLE_BED_VOID_FRACTION, fuelPebbleBedProperties, pebbleMatrixConductivity,
} from './graphite';
import { ROUGHNESS_DRAWN_TUBING, type FrictionPassage } from './pipe-friction';
import { fuelMelting, solidNodeProperties } from './solid-properties';
import {
  coreCells, coreGasNodeIds, levelMidFraction, ringMidRadiusFraction, type CoreGrid,
} from './core-grid';

/** Void fraction of a randomly close-packed sphere bed. */
/** Re-exported for existing importers; defined once in graphite.ts. */
export { PEBBLE_BED_VOID_FRACTION };

/** The pebble geometry this module needs, as corePebbleGeometry reports it. */
export interface PebbleGeometry {
  pebbleCount: number;
  pebbleDiameter: number;
  fuelMass: number;
  graphiteMass: number;
  bedSurfaceArea: number;
  activeHeight: number;
  coreRadius: number;
}

/** A length of the bed, as the resistance it is to a line that runs through it. */
export function pebbleBedPassage(geo: PebbleGeometry, length: number, share = 1): FrictionPassage {
  return {
    length, flowArea: Math.PI * geo.coreRadius ** 2 * share,
    hydraulicDiameter: geo.pebbleDiameter, pebbleDiameter: geo.pebbleDiameter,
  };
}

/** A length of a core's rods, the same way. Their spacer grids are left out:
 *  nothing in a design says how many there are. */
export function rodBundlePassage(
  core: string, geo: { passageArea: number; flowHydraulicDiameter: number }, length: number, share = 1, level?: string,
): FrictionPassage {
  return {
    length, flowArea: geo.passageArea * share, hydraulicDiameter: geo.flowHydraulicDiameter,
    roughness: ROUGHNESS_DRAWN_TUBING, amongRods: true, rods: { core, share, length, ...(level ? { level } : {}) },
  };
}

/**
 * The fuel between a core's middle and a hole in its side `z` metres up, which
 * what goes out by the hole has to pass: the lines at the core's ends carry
 * the fuel from there to the middle, and the hole carries the rest.
 */
export function fuelToHole(node: FlowNode, z: number): FrictionPassage[] | undefined {
  const fuel = node.fuelPassage;
  if (!fuel) return undefined;
  const length = Math.abs(Math.max(fuel.bottom, Math.min(fuel.top, z)) - (fuel.bottom + fuel.top) / 2);
  if (!(length > 0)) return undefined;
  const { rods, beside, formLoss } = fuel.passage, part = length / (fuel.top - fuel.bottom);
  return [{
    ...fuel.passage, length: fuel.passage.length * part, ...(rods ? { rods: { ...rods, length } } : {}),
    ...(formLoss ? { formLoss: formLoss * part } : {}),
    ...(beside ? { beside: { ...beside, length: beside.length * part } } : {}),
  }];
}

/**
 * Where a core's gas is cut, m above the core node's floor: at the bed's own
 * level boundaries, with the space BELOW the bed going to the bottom level and
 * the space ABOVE it standing as its own plenum node (grid.plenumNodeIds).
 * One more boundary than there are gas nodes, the floor and the roof included.
 *
 * The plenum used to go in with the top level, which in pwr.json put 46 m3 of
 * it at the temperature of the bed's top 0.7 m - and washed the 6 m of barrel
 * standing over the core in gas the fuel was heating.
 */
export function coreLevelCuts(
  coreId: string, grid: CoreGrid, height: number, coreBottomElevation: number, activeHeight: number,
): number[] {
  if (!(coreBottomElevation >= 0 && coreBottomElevation + activeHeight <= height + 1e-6)) {
    throw new Error(
      `[CoreCells] Core '${coreId}': a ${activeHeight.toFixed(2)} m bed starting ` +
      `${coreBottomElevation.toFixed(2)} m up does not fit in its ${height.toFixed(2)} m of ` +
      `height, so its levels cannot be placed. Fix activeFuelHeight, coreBottomElevation or height.`);
  }
  const cuts = grid.levelBounds.map((b, i) => i === 0 ? 0 : coreBottomElevation + b * activeHeight);
  if (grid.plenumNodeIds.length === 0) { cuts[cuts.length - 1] = height; return cuts; }
  const bedTop = cuts[cuts.length - 1];
  for (let k = 1; k <= grid.plenumNodeIds.length; k++) {
    cuts.push(bedTop + (height - bedTop) * k / grid.plenumNodeIds.length);
  }
  return cuts;
}

/** Temperatures a nodalized core starts at (K), indexed by gas node (coreGasNodeIds). */
export interface CoreStartProfile {
  /** Gas entering the core. */
  inlet: number;
  /** Gas leaving it: the temperature a single-node core would hold. */
  outlet: number;
  gas: number[];
}

/**
 * The gas temperature of each level of a core running steadily between
 * `inlet` and `outlet`: every level it passes warms it by that level's share
 * of the power. Levels off the path stand at the end they are nearest.
 *
 * A single-node core starts at its outlet temperature throughout, which for
 * one mixed node IS the steady state. For a column of them it is not - the
 * inlet end would start hundreds of kelvin hot and the plant would open with
 * that heat coming out of it.
 */
export function coreStartProfile(
  grid: CoreGrid, inlet: number, outlet: number, inletLevel: number, outletLevel: number,
): CoreStartProfile {
  // Over every gas node, the plenum over the bed included - it makes none of
  // the power, so the gas leaves it at the temperature it came in at.
  const power = coreGasNodeIds(grid).map(
    (_, a) => a < grid.nLevels ? grid.cells[a].reduce((s, c) => s + c.powerFraction, 0) : 0);
  const step = Math.sign(outletLevel - inletLevel);
  let total = 0;
  for (let a = inletLevel; ; a += step) { total += power[a]; if (a === outletLevel) break; }
  const gas = power.map((_, a) => (a - inletLevel) * step < 0 ? inlet : outlet);
  let done = 0;
  for (let a = inletLevel; ; a += step) {
    done += power[a];
    gas[a] = total > 0 ? inlet + (outlet - inlet) * done / total : outlet;
    if (a === outletLevel) break;
  }
  return { inlet, outlet, gas };
}

/** What the coolant meets on its way from one level of a core to the next. */
export interface LevelPath {
  activeHeight: number;
  hydraulicDiameter: number;
  /**
   * From the middle of gas node `lower` to the middle of the one over it.
   * `lower` runs over every gas node but the top one, so the last boundary of
   * a core with a plenum leaves the bed half-way up its top level and then
   * stands in open gas, which costs nothing.
   */
  between: (lower: number) => FrictionPassage[];
}

/**
 * A pebble bed's, its pressure drop shared equally between the boundaries
 * there are - the half levels at either end, and the half level out of the bed
 * into the plenum over it, included. Whole, so that a divided bed costs what
 * the one-node bed costs.
 */
export function pebbleLevelPath(geo: PebbleGeometry, grid: CoreGrid): LevelPath {
  const share = geo.activeHeight / (grid.nLevels - 1 + grid.plenumNodeIds.length);
  return {
    activeHeight: geo.activeHeight, hydraulicDiameter: geo.pebbleDiameter,
    between: () => [pebbleBedPassage(geo, share)],
  };
}

/**
 * Split the core's single gas node into one per axial level plus the plenum
 * over the bed, in place.
 *
 * The new nodes are the whole-core node scaled at constant INTENSIVE
 * properties - mass, energy and gas moles all take each one's share of the
 * volume - so a nodalized core starts at exactly the state its single-node
 * form did, and a 1 x 1 grid is left untouched.
 *
 * The levels are cut at the BED's own level boundaries, so each one holds the
 * gas its cells stand in; the space below the bed belongs to the bottom level
 * and the space above it is a node of its own (core-grid.ts, plenumNodeIds).
 * (They used to divide the barrel's height by the bed's fractions, which put
 * the upper gas levels a metre and more above the cells they cool; then the
 * top level took the whole upper plenum, which in pwr.json is 46 m3 against
 * the 5 m3 of gas its top cells stand in.)
 *
 * The fuel's pressure drop is on the connections between the levels.
 */
export function splitCoreGasNodes(
  component: { id: string; label?: string },
  grid: CoreGrid,
  geo: LevelPath,
  state: SimulationState,
  coreBottomElevation: number,
  /** Fluid of a level that does not start at the core's own state. */
  // (`top`: height of its roof over the core node's floor, m)
  levelFluid?: (level: number, volume: number, top: number) => FluidState,
): void {
  if (grid.single) return;
  const id = component.id;
  const whole = state.flowNodes.get(id);
  if (!whole) {
    throw new Error(
      `[CoreCells] Core '${id}' has no flow node to divide into ` +
      `${grid.nLevels} levels.`);
  }
  const base = whole.elevation ?? 0;
  const label = component.label || 'Core';
  const height = whole.height ?? geo.activeHeight;
  const cuts = coreLevelCuts(id, grid, height, coreBottomElevation, geo.activeHeight);

  const ids = coreGasNodeIds(grid);
  for (let a = ids.length - 1; a >= 0; a--) {
    const f = (cuts[a + 1] - cuts[a]) / height;
    const plenum = a - grid.nLevels;
    const node = {
      ...whole,
      id: ids[a],
      label: plenum < 0 ? `${label} Coolant (level ${a + 1})`
        : grid.plenumNodeIds.length === 1 ? `${label} Upper Plenum`
        : `${label} Upper Plenum (${plenum + 1})`,
      volume: whole.volume * f,
      height: cuts[a + 1] - cuts[a],
      elevation: base + cuts[a],
      fluid: levelFluid ? levelFluid(a, whole.volume * f, cuts[a + 1]) : {
        ...whole.fluid,
        mass: whole.fluid.mass * f,
        internalEnergy: whole.fluid.internalEnergy * f,
        ...(whole.fluid.ncg ? {
          ncg: Object.fromEntries(
            Object.entries(whole.fluid.ncg).map(([k, v]) => [k, (v as number) * f])) as any,
        } : {}),
        ...(whole.fluid.gasVolume !== undefined
          ? { gasVolume: whole.fluid.gasVolume * f } : {}),
      },
    };
    state.flowNodes.set(node.id, node);
  }

  // Level to level, bottom upward, and on into the plenum over the bed. Flow
  // direction is whatever the solver makes it: the grid has no opinion, and a
  // core can be wired to flow either way through these. Each opens from the
  // roof of one node into the floor of the next - the same height, so the line
  // itself climbs nothing and the gas (or water) column is each node's own.
  for (let a = 0; a + 1 < ids.length; a++) {
    state.flowConnections.push({
      id: `flow-${ids[a]}-${ids[a + 1]}`,
      fromNodeId: ids[a],
      toNodeId: ids[a + 1],
      flowArea: whole.flowArea ?? 1,
      hydraulicDiameter: geo.hydraulicDiameter,
      length: (cuts[a + 2] - cuts[a]) / 2,
      elevation: 0,
      fromElevation: cuts[a + 1] - cuts[a],
      toElevation: 0,
      resistanceCoeff: 0,
      frictionPassages: geo.between(a),
      massFlowRate: 0,
      velocity: 0,
    } as any);
  }
}

/**
 * Height (m) of level `gasNodeId`'s floor above the core's own: what turns a
 * height measured in the core into one measured in the level's gas node.
 */
export function coreLevelBase(state: SimulationState, coreNodeId: string, gasNodeId: string): number {
  const core = state.flowNodes.get(coreNodeId), level = state.flowNodes.get(gasNodeId);
  if (!core || !level) {
    throw new Error(`[CoreCells] core '${coreNodeId}' or its level '${gasNodeId}' has no flow node`);
  }
  return level.elevation - core.elevation;
}

/**
 * The flow node a core port opens into: the gas node at the height its
 * connection states - a level of the bed, or the plenum over it. With no
 * height stated, a `-top` port belongs to the topmost node and any other to
 * the bottom one, which is the core node itself.
 *
 * THE CORE OUTLET. The bottom level keeps the component's own id, so a core
 * wired for DOWNWARD flow - as the Xe-100 is - has `cb-1` as its outlet, and
 * anything reading `node-temperature cb-1` still reads the core outlet
 * temperature. That is an assumption about how the ports are wired, not a
 * property of the grid: wire a core to flow upward and `cb-1` becomes its
 * inlet. A flow-direction-aware sensor would remove the assumption.
 */
export function coreBarrelPortNodeId(
  component: { id: string },
  portId: string,
  grid: CoreGrid,
  cuts: number[],
  localElevation: number | undefined,
): string {
  if (grid.single) return component.id;
  const ids = coreGasNodeIds(grid);
  if (localElevation !== undefined) {
    const above = cuts.findIndex((z, i) => i > 0 && localElevation < z);
    return ids[above < 0 ? ids.length - 1 : above - 1];
  }
  if (portId.endsWith('-top')) return ids[ids.length - 1];
  return component.id;
}

/**
 * Thermal nodes for every cell: dispersed TRISO kernels (tiny thermal mass,
 * fast Doppler response) and the graphite matrix around them (the large
 * passive heat sink that makes a pebble bed walk-away safe). Masses and
 * surface areas follow each cell's share of the core volume.
 */
export function coreCellThermalNodes(
  component: { id: string; label?: string; fluid?: { temperature?: number };
               fuelTemperature?: number;
               matrixStartTemperature?: number },
  grid: CoreGrid,
  geo: PebbleGeometry,
  start?: CoreStartProfile,
): ThermalNode[] {
  const label = component.label || 'Core';
  const nodes: ThermalNode[] = [];
  const fuelK = component.fuelTemperature || 900;
  const matrixK = component.matrixStartTemperature ?? component.fluid?.temperature ?? 700;
  for (const cell of coreCells(grid)) {
    const f = cell.volumeFraction;
    // The stated temperatures are a single node's: so far above the gas around
    // it at the core's mean power density. A cell stands that far above the
    // gas of its own level, in proportion to its own.
    const density = cell.powerFraction / cell.volumeFraction;
    const matrixStart = start
      ? start.gas[cell.level] + (matrixK - start.outlet) * density : matrixK;
    const fuelStart = start ? matrixStart + (fuelK - matrixK) * density : fuelK;
    const where = grid.single ? '' :
      ` (level ${cell.level + 1}, ring ${cell.ring + 1})`;
    nodes.push({
      id: cell.fuelNodeId,
      label: `${label} Fuel Kernels${where}`,
      temperature: fuelStart,
      mass: geo.fuelMass * f,
      // TRISO kernels are UO2 like any other oxide fuel, so they get the same
      // Fink correlations the rod cores do (solid-properties.ts). The constants
      // this replaces (cp 300, k 3) were the rod-core numbers copied across.
      ...solidNodeProperties('uo2', fuelStart),
      characteristicLength: 0.00025, // TRISO kernel radius
      surfaceArea: geo.bedSurfaceArea * f,
      heatGeneration: 0, // set by neutronics, split by the grid's power shape
      maxTemperature: fuelMelting('uo2').meltingPoint,
      ...fuelMelting('uo2'),
    });
    nodes.push({
      id: cell.matrixNodeId,
      label: `${label} Pebble Graphite${where}`,
      temperature: matrixStart,
      mass: geo.graphiteMass * f,
      // Graphite cp runs 710 J/kg-K cold to ~2020 at 2000 K, and this node
      // IS the passive heat sink, so it uses the temperature-dependent model;
      // the constant is a fallback for consumers that ignore it.
      specificHeat: 1700,
      specificHeatModel: 'graphite',
      thermalConductivity: pebbleMatrixConductivity(matrixStart),
      conductivityModel: 'graphite',
      characteristicLength: geo.pebbleDiameter / 2,
      surfaceArea: geo.bedSurfaceArea * f,
      heatGeneration: 0,
      // TRISO particles begin to fail above ~1900-2100 K
      maxTemperature: 2000,
    });
  }
  return nodes;
}

/**
 * Convection from each cell's matrix to the gas of its own level, the
 * kernel-to-matrix conduction inside the pebbles, and the graphite-oxidation
 * bookkeeping each matrix node carries.
 *
 * The convection connection is told where its cell sits (elevation and
 * height), so a partially covered core - a bed draining, or water part-way
 * up it - wets the cells it actually reaches rather than an average.
 */
export function wireCoreCellHeatPaths(
  component: { id: string },
  grid: CoreGrid,
  geo: PebbleGeometry,
  state: SimulationState,
  coreBottomElevation: number,
): void {
  const id = component.id;
  // Average-to-surface conduction inside a heat-generating sphere is
  // r/(5k); the kernels are dispersed through that sphere, so this is the
  // kernel-to-matrix path. k is the matrix graphite's at the pebble's own
  // temperature, as irradiated.
  const perConductivity = 5 / (geo.pebbleDiameter / 2);

  for (const cell of coreCells(grid)) {
    const f = cell.volumeFraction;
    const zLo = grid.levelBounds[cell.level];
    const zHi = grid.levelBounds[cell.level + 1];

    state.convectionConnections.push({
      id: `convection-${id}${cell.suffix}`,
      thermalNodeId: cell.matrixNodeId,
      flowNodeId: cell.gasNodeId,
      surfaceArea: geo.bedSurfaceArea * f,
      characteristicDiameter: geo.pebbleDiameter,
      pebbleBedArea: Math.PI * geo.coreRadius ** 2,
      // Measured from the floor of this level's own gas node
      tubeBottomElevation: coreBottomElevation + zLo * geo.activeHeight -
        coreLevelBase(state, grid.gasNodeIds[0], cell.gasNodeId),
      tubeHeight: (zHi - zLo) * geo.activeHeight,
    });

    state.thermalConnections.push({
      id: `conduction-${id}-fuel-clad${cell.suffix}`,
      fromNodeId: cell.fuelNodeId,
      toNodeId: cell.matrixNodeId,
      conductance: 0,
      graphiteConduction: { shapeFactor: perConductivity * geo.bedSurfaceArea * f, matrix: true },
    });

    const matrix = state.thermalNodes.get(cell.matrixNodeId);
    if (!matrix) {
      throw new Error(
        `[CoreCells] Core '${id}': cell ${cell.suffix || '(single)'} has no matrix ` +
        `thermal node '${cell.matrixNodeId}'. The cells must be created before ` +
        `they are wired.`);
    }
    // The matrix graphite burns in air and gasifies in steam. A pebble is
    // the reacting piece, so its own radius sets the in-pore diffusion
    // length (V/A of a sphere is d/6).
    matrix.graphiteOxidation = {
      burnoff: 0,
      initialCarbonMass: matrix.mass,
      grade: 'A3-3',
      externalArea: geo.bedSurfaceArea * f,
      characteristicLength: geo.pebbleDiameter / 6,
      associatedGasNode: cell.gasNodeId,
    };
  }

  if (grid.single) return;   // nothing to conduct between

  // ---- cell to cell, through the packed bed --------------------------------
  // Both directions use the packed-bed effective conductivity (which carries
  // the particle-to-particle radiation that dominates above ~1000 C) with the
  // shape factor of the interface: A/L for the slab-like axial interfaces,
  // and the cylindrical 2*pi*H/ln(r2/r1) for the radial ones.
  // One description of "the bed these pebbles make", shared with the spilled
  // heap so the two cannot drift apart.
  const bed = (gasNodeId: string, shapeFactor: number) => ({
    gasNodeId,
    ...fuelPebbleBedProperties(geo.pebbleDiameter),
    shapeFactor,
  });

  for (const cell of coreCells(grid)) {
    const levelHeight = (grid.levelBounds[cell.level + 1] -
      grid.levelBounds[cell.level]) * geo.activeHeight;

    // Radial: to the ring outside this one, across the shared cylinder.
    if (cell.ring + 1 < grid.nRings) {
      const rIn = ringMidRadiusFraction(grid, cell.ring) * geo.coreRadius;
      const rOut = ringMidRadiusFraction(grid, cell.ring + 1) * geo.coreRadius;
      state.thermalConnections.push({
        id: `conduction-${id}-radial${cell.suffix}`,
        fromNodeId: cell.matrixNodeId,
        toNodeId: grid.cells[cell.level][cell.ring + 1].matrixNodeId,
        conductance: 0, // the bed IS the path
        packedBed: bed(cell.gasNodeId,
          (2 * Math.PI * levelHeight) / Math.log(rOut / rIn)),
      });
    }

    // Axial: to the level above, across the ring's own annulus.
    if (cell.level + 1 < grid.nLevels) {
      const above = grid.cells[cell.level + 1][cell.ring];
      const rb = grid.ringBounds;
      const annulus = Math.PI * geo.coreRadius * geo.coreRadius *
        (rb[cell.ring + 1] ** 2 - rb[cell.ring] ** 2);
      const dz = (levelMidFraction(grid, cell.level + 1) -
        levelMidFraction(grid, cell.level)) * geo.activeHeight;
      state.thermalConnections.push({
        id: `conduction-${id}-axial${cell.suffix}`,
        fromNodeId: cell.matrixNodeId,
        toNodeId: above.matrixNodeId,
        conductance: 0,
        packedBed: bed(cell.gasNodeId, annulus / dz),
      });
    }
  }
}
