/**
 * A core of rods cut into cells: levels one above the other, and rings from the
 * middle out (core-grid.ts). Each cell has its own fuel and cladding; each level
 * has its own coolant (core-cells.ts). One cell is the whole core as it always was.
 *
 * Heat goes from cell to cell along the rods (operators/rod-axial-heat.ts), and
 * from ring to ring by radiation from row to row, which shuts as water comes up
 * between them:
 *
 *   q = sigma p / (2/e - 1) dT^4/dr
 *
 * p being the rods' pitch (wall-sections.ts has the same for the whole bundle).
 *
 * LEFT OUT: the rings of a level share its coolant, perfectly mixed. An open
 * lattice does mix across, but not that well; and the channels of a BWR, each in
 * its box, do not mix at all: there the hot ring really boils more than the rest.
 * The water below the core goes with the bottom level, and what stands over it
 * with the top one.
 */
import type { FlowNode, SimulationState, ThermalNode } from './types';
import { coreCells, ringMidRadiusFraction, type CoreCell, type CoreGrid } from './core-grid';
import { coreLevelBase, rodBundlePassage, type LevelPath } from './core-cells';
import { OXIDIZED_CLAD_EMISSIVITY } from './operators/rod-axial-heat';
import { createFluidState } from './operators/heat-transfer';
import { coolantOf } from './coolant';
import type { SolidMaterial } from './solid-properties';

export interface RodCoreGeometry {
  activeHeight: number; coreArea: number; rodCount: number; rodOuterArea: number;
  freeFlowArea: number; passageArea: number; flowHydraulicDiameter: number;
}

/** How much of the core's length level `a` is. */
const levelShare = (grid: CoreGrid, a: number): number => grid.levelBounds[a + 1] - grid.levelBounds[a];

/** The rods from the middle of each level to the middle of the next. Each half belongs to its own level, and changes with the rods there. */
export function rodLevelPath(coreId: string, geo: RodCoreGeometry, grid: CoreGrid): LevelPath {
  const half = (a: number) => rodBundlePassage(coreId, geo, levelShare(grid, a) * geo.activeHeight / 2, 1, grid.gasNodeIds[a]);
  return {
    activeHeight: geo.activeHeight, hydraulicDiameter: geo.flowHydraulicDiameter,
    between: lower => [half(lower), half(lower + 1)],
  };
}

/**
 * What a level of a core starts with, from what the core as a whole was given.
 * It stands under the weight of the levels above it. Where the core boils, its
 * steam builds up from nothing to what the core was given, by the power below.
 * If the water comes in colder than it boils (`inletTemperature`), the same
 * heat has to warm it first, and the levels where it has not yet are liquid.
 */
export function rodLevelFluid(
  whole: FlowNode, grid: CoreGrid, temperature: (level: number) => number, rising: boolean, inletTemperature?: number,
): (level: number, volume: number, top: number) => FlowNode['fluid'] {
  const f = whole.fluid, height = whole.height!, cells = (a: number) => grid.cells[a].reduce((s, c) => s + c.powerFraction, 0);
  return (level, volume, top) => {
    if (f.phase === 'liquid') {
      const weight = f.mass / whole.volume * 9.81 * (height - top);
      return { ...createFluidState(temperature(level), f.pressure + weight, 'liquid', 0, volume), ...gases(whole, volume) };
    }
    if (f.phase === 'two-phase' && rising && !f.ncg) {
      let below = 0;
      for (let a = 0; a < level; a++) below += cells(a);
      const share = below + cells(level);
      if (inletTemperature === undefined) return createFluidState(f.temperature, f.pressure, 'two-phase', f.quality * share, volume);
      const coolant = coolantOf(whole);
      const boiling = coolant.saturatedLiquidEnergy(f.temperature), cold = boiling - coolant.saturatedLiquidEnergy(inletTemperature);
      if (!(cold >= 0)) throw new Error(`[Factory] Core '${whole.id}': water at ${inletTemperature} K comes into a core that boils at ${f.temperature} K`);
      const heat = share * (cold + f.quality * coolant.heatOfVaporization(f.temperature)) - cold;
      if (heat > 0) return createFluidState(f.temperature, f.pressure, 'two-phase', heat / coolant.heatOfVaporization(f.temperature), volume);
      const warmed = inletTemperature + (f.temperature - inletTemperature) * (1 + heat / cold);
      return createFluidState(warmed, f.pressure, 'liquid', 0, volume);
    }
    const part = volume / whole.volume;
    return {
      ...f, mass: f.mass * part, internalEnergy: f.internalEnergy * part, ...gases(whole, volume),
      ...(f.gasVolume !== undefined ? { gasVolume: f.gasVolume * part } : {}),
    };
  };
}

function gases(whole: FlowNode, volume: number): Partial<FlowNode['fluid']> {
  const ncg = whole.fluid.ncg;
  return ncg ? { ncg: Object.fromEntries(Object.entries(ncg).map(([k, n]) => [k, n * volume / whole.volume])) as unknown as typeof ncg } : {};
}

/** Height of the foot of a cell's rods in its own coolant node, m. */
export function rodCellFoot(state: SimulationState, grid: CoreGrid, cell: CoreCell, geo: { activeHeight: number }, coreBottom: number): number {
  return coreBottom + grid.levelBounds[cell.level] * geo.activeHeight
    - (grid.single ? 0 : coreLevelBase(state, grid.gasNodeIds[0], cell.gasNodeId));
}

/** W per sigma T^4 that goes outward from ring to ring across one metre of height, times ln(r2/r1). */
export function bundleRadialPath(pitch: number): number {
  return 2 * Math.PI * pitch / (2 / OXIDIZED_CLAD_EMISSIVITY - 1);
}

/** Heat from cell to cell. `density` is the fuel's (kg/m3). */
export function wireRodCells(
  coreId: string, grid: CoreGrid, geo: RodCoreGeometry, fuel: SolidMaterial, density: number, state: SimulationState, coreBottom: number,
): void {
  const node = (id: string): ThermalNode => state.thermalNodes.get(id)!;
  for (const cell of coreCells(grid)) {
    const height = levelShare(grid, cell.level) * geo.activeHeight;
    const foot = rodCellFoot(state, grid, cell, geo, coreBottom);
    if (cell.ring + 1 < grid.nRings) {
      const out = grid.cells[cell.level][cell.ring + 1];
      state.thermalConnections.push({
        id: `radiation-${coreId}-radial${cell.suffix}`, fromNodeId: cell.matrixNodeId, toNodeId: out.matrixNodeId, conductance: 0,
        radiationCoeff: height * bundleRadialPath(Math.sqrt(geo.coreArea / geo.rodCount))
          / Math.log(ringMidRadiusFraction(grid, cell.ring + 1) / ringMidRadiusFraction(grid, cell.ring)),
        throughGas: { flowNodeId: cell.gasNodeId, bottom: foot, height },
        scaleWithMassOf: cell.matrixNodeId,
      });
    }
    if (cell.level + 1 < grid.nLevels) {
      const above = grid.cells[cell.level + 1][cell.ring], ring = cell.volumeFraction / levelShare(grid, cell.level);
      const upper = levelShare(grid, above.level) * geo.activeHeight;
      const length = (height + upper) / 2, sections: [number, number] = [height, upper];
      state.thermalConnections.push({
        id: `conduction-${coreId}-fuel-axial${cell.suffix}`, fromNodeId: cell.fuelNodeId, toNodeId: above.fuelNodeId, conductance: 0,
        rodAxial: { material: fuel, density, length, sections },
      }, {
        id: `conduction-${coreId}-clad-axial${cell.suffix}`, fromNodeId: cell.matrixNodeId, toNodeId: above.matrixNodeId, conductance: 0,
        rodAxial: {
          material: 'zircaloy', length, sections,
          channel: {
            area: geo.freeFlowArea * ring, hydraulicDiameter: geo.flowHydraulicDiameter,
            rodArea: node(cell.matrixNodeId).surfaceArea * length / height, emissivity: OXIDIZED_CLAD_EMISSIVITY,
            flowNodeId: cell.gasNodeId, bottom: foot + height / 2,
            upper: { flowNodeId: above.gasNodeId, bottom: rodCellFoot(state, grid, above, geo, coreBottom) },
          },
        },
      });
    }
  }
}
