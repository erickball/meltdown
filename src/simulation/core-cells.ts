/**
 * Wiring for a nodalized pebble-bed core: the thermal nodes of each cell, the
 * gas node of each axial level, and the heat paths between them.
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

import type { SimulationState, ThermalNode } from './types';
import {
  A3_3, PEBBLE_BED_VOID_FRACTION, fuelPebbleBedProperties,
} from './graphite';
import { solidNodeProperties } from './solid-properties';
import { coreCells, levelMidFraction, ringMidRadiusFraction, type CoreGrid } from './core-grid';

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

/**
 * Split the core's single gas node into one per axial level, in place.
 *
 * The level nodes are the whole-core node scaled at constant INTENSIVE
 * properties - mass, energy and gas moles all take the level's share of the
 * volume - so a nodalized core starts at exactly the state its single-node
 * form did, and a 1 x 1 grid is left untouched.
 *
 * SIMPLIFICATION, stated because it is a choice and not a derivation: the
 * connections between levels carry no FORM loss. The bed's resistance is
 * declared on the line feeding the core (the Ergun drop through the whole
 * bed), so the TOTAL is right and only its distribution along the bed is
 * not. That costs nothing here - helium density varies ~1% across the bed -
 * but it would matter to anything reading the pressure profile inside the
 * core, and a bed that needed it would declare its resistance per level.
 *
 * That intent used only to be half true: resistanceCoeff 0 fell through the
 * hydraulics' `conn.resistanceCoeff || 10` default, so each level-to-level
 * link was quietly charged K = 10 - about 70 for a five-level bed, against
 * the 550 the Ergun line carries. The default is gone (connectionFormK), so
 * the 0 now means what it says. What these links DO carry is the wall
 * friction their geometry implies, derived live (pipe-friction.ts) over the
 * level's height at the bed's hydraulic diameter - which is the pebble
 * diameter declared below, so it is a crude Blake-Kozeny-shaped drop rather
 * than a smooth-pipe one, and it comes to K ~ 0.3 per level at the design
 * point. It double-counts that much against the Ergun line, which is well
 * inside the error of lumping the bed on one connection in the first place.
 */
export function splitCoreGasNodes(
  component: { id: string; label?: string },
  grid: CoreGrid,
  geo: PebbleGeometry,
  state: SimulationState,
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

  for (let a = grid.nLevels - 1; a >= 0; a--) {
    const zLo = grid.levelBounds[a], zHi = grid.levelBounds[a + 1];
    const f = zHi - zLo;
    const node = {
      ...whole,
      id: grid.gasNodeIds[a],
      label: `${label} Coolant (level ${a + 1})`,
      volume: whole.volume * f,
      height: (whole.height ?? geo.activeHeight) * f,
      elevation: base + zLo * (whole.height ?? geo.activeHeight),
      fluid: {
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

  // Level to level, bottom upward. Flow direction is whatever the solver
  // makes it: the grid has no opinion, and a core can be wired to flow
  // either way through these.
  for (let a = 0; a + 1 < grid.nLevels; a++) {
    const dz = (levelMidFraction(grid, a + 1) - levelMidFraction(grid, a)) *
      (whole.height ?? geo.activeHeight);
    state.flowConnections.push({
      id: `flow-${grid.gasNodeIds[a]}-${grid.gasNodeIds[a + 1]}`,
      fromNodeId: grid.gasNodeIds[a],
      toNodeId: grid.gasNodeIds[a + 1],
      flowArea: whole.flowArea ?? 1,
      hydraulicDiameter: geo.pebbleDiameter,
      length: dz,
      elevation: dz,
      resistanceCoeff: 0,   // see the note above
      massFlowRate: 0,
      velocity: 0,
    } as any);
  }
}

/**
 * The flow node a core port opens into. A nodalized core's `-top` port
 * belongs to its top level and `-bottom` to its bottom one; every other port
 * (and every single-node core) opens into the core node itself.
 *
 * THE CORE OUTLET. The bottom level keeps the component's own id, so a core
 * wired for DOWNWARD flow - as the Xe-100 is - has `cb-1` as its outlet, and
 * anything reading `node-temperature cb-1` still reads the core outlet
 * temperature. That is an assumption about how the ports are wired, not a
 * property of the grid: wire a core to flow upward and `cb-1` becomes its
 * inlet. A flow-direction-aware sensor would remove the assumption.
 */
export function coreBarrelPortNodeId(
  component: { id: string; axialNodes?: number; radialRings?: number },
  portId: string,
  grid: CoreGrid,
): string {
  if (grid.single) return component.id;
  if (portId.endsWith('-top')) return grid.gasNodeIds[grid.nLevels - 1];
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
               fuelTemperature?: number; fuelMeltingPoint?: number;
               matrixStartTemperature?: number },
  grid: CoreGrid,
  geo: PebbleGeometry,
): ThermalNode[] {
  const label = component.label || 'Core';
  const nodes: ThermalNode[] = [];
  for (const cell of coreCells(grid)) {
    const f = cell.volumeFraction;
    const where = grid.single ? '' :
      ` (level ${cell.level + 1}, ring ${cell.ring + 1})`;
    nodes.push({
      id: cell.fuelNodeId,
      label: `${label} Fuel Kernels${where}`,
      temperature: component.fuelTemperature || 900,
      mass: geo.fuelMass * f,
      // TRISO kernels are UO2 like any other oxide fuel, so they get the same
      // Fink correlations the rod cores do (solid-properties.ts). The constants
      // this replaces (cp 300, k 3) were the rod-core numbers copied across.
      ...solidNodeProperties('uo2', component.fuelTemperature || 900),
      characteristicLength: 0.00025, // TRISO kernel radius
      surfaceArea: geo.bedSurfaceArea * f,
      heatGeneration: 0, // set by neutronics, split by the grid's power shape
      maxTemperature: component.fuelMeltingPoint || 2800,
      meltingPoint: component.fuelMeltingPoint || 2800,
      latentHeatFusion: 274e3, // UO2
    });
    nodes.push({
      id: cell.matrixNodeId,
      label: `${label} Pebble Graphite${where}`,
      temperature: component.matrixStartTemperature ?? component.fluid?.temperature ?? 700,
      mass: geo.graphiteMass * f,
      // Graphite cp runs 710 J/kg-K cold to ~2020 at 2000 K, and this node
      // IS the passive heat sink, so it uses the temperature-dependent model;
      // the constant is a fallback for consumers that ignore it.
      specificHeat: 1700,
      specificHeatModel: 'graphite',
      thermalConductivity: A3_3.k300,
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
  // kernel-to-matrix path and it is why pebbles run nearly isothermal.
  const hKernelToSurface = (5 * 25) / (geo.pebbleDiameter / 2);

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
      // The bed's void fraction is already in its flow node's area, so no
      // separate flow passage is declared here.
      tubeBottomElevation: coreBottomElevation + zLo * geo.activeHeight,
      tubeHeight: (zHi - zLo) * geo.activeHeight,
    });

    state.thermalConnections.push({
      id: `conduction-${id}-fuel-clad${cell.suffix}`,
      fromNodeId: cell.fuelNodeId,
      toNodeId: cell.matrixNodeId,
      conductance: hKernelToSurface * geo.bedSurfaceArea * f, // W/K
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
