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
 * The water below the core goes with the bottom level; what stands over it is
 * its own node (core-grid.ts, plenumNodeIds).
 */
import type { FlowNode, SimulationState, ThermalNode } from './types';
import { coreCells, ringMidRadiusFraction, type CoreCell, type CoreGrid } from './core-grid';
import { coreLevelBase, rodBundlePassage, type LevelPath } from './core-cells';
import { OXIDIZED_CLAD_EMISSIVITY } from './operators/rod-axial-heat';
import { createFluidState } from './operators/heat-transfer';
import { barrelBore, coreCylinder } from '../reactor-geometry';
import type { SolidMaterial } from './solid-properties';

export interface RodCoreGeometry {
  activeHeight: number; coreArea: number; rodCount: number; rodOuterArea: number;
  freeFlowArea: number; passageArea: number; flowHydraulicDiameter: number;
}

/**
 * THE BAFFLE AND THE GAP BEHIND IT.
 *
 * A core of rods in a barrel does not touch it. Plates round the bundle - the
 * core baffle - close the gap so the flow goes through the rods, and between
 * those plates and the barrel stands a thin annulus of nearly still coolant
 * that leaks a per cent or two of the flow. So the barrel does NOT see the
 * rods, and it is not washed by the gas the fuel is heating: it sees the
 * baffle, across the gap, and it is washed by what stands in the gap.
 *
 * The annulus between the core envelope (coreCylinder) and the barrel bore
 * (barrelBore) is what the design leaves for both. A core as wide as its bore
 * has neither, and is wired as it always was.
 */
/** Oxidized stainless, as the barrel is taken. */
export const BAFFLE_EMISSIVITY = 0.8;
/** A Westinghouse core baffle plate, 7/8 in of stainless; `coreBaffleThickness` states another. */
export const BAFFLE_THICKNESS = 0.022;
/** Of a baffled core's flow, what leaks round the bundle instead of through it;
 *  `coreBypassFraction` states another. PWRs run 1 to 2.5%. */
export const CORE_BYPASS_FRACTION = 0.02;

export interface CoreBaffle {
  /** Steel of the plates, m. */
  thickness: number;
  /** Radial width of the gap behind them, m. */
  gap: number;
  /** The core envelope, m - the baffle's inside. */
  innerRadius: number;
  /** The baffle's outside, m. */
  outerRadius: number;
  /** The barrel bore, m. */
  boreRadius: number;
  /** m3 the plates themselves take up. */
  steelVolume: number;
  /** m3 of coolant in the gap. */
  gapVolume: number;
  /** m2 it is open over. */
  gapFlowArea: number;
  /** Twice the gap, as a thin annulus has. */
  gapHydraulicDiameter: number;
  /** kg of steel in the plates. */
  mass: number;
  /** m2 of one of their faces. */
  area: number;
  /** Velocity heads the leak has to cost to be that small a share of the flow. */
  leakHeads: number;
}

/** Velocity heads a passage of hydraulic diameter `d` and length `L` costs, ends included. */
const passageHeads = (length: number, d: number): number => 0.02 * length / d + 1.5;

/**
 * The baffle round a core of rods and the gap behind it, or undefined where
 * the design leaves no annulus for them (every preset before 2027-01-01, whose
 * core is as wide as its barrel's bore).
 *
 * Throws where the annulus is there but will not hold the plates and a gap:
 * that is a design that cannot be built, not something to paper over.
 */
export function coreBaffleGeometry(
  component: { id: string; coreBaffleThickness?: number; coreBypassFraction?: number },
  geo: RodCoreGeometry, steelDensity: number,
): CoreBaffle | undefined {
  const boreRadius = barrelBore(component) / 2, innerRadius = coreCylinder(component).diameter / 2;
  const annulus = boreRadius - innerRadius;
  if (!(annulus > 0)) return undefined;
  const thickness = component.coreBaffleThickness ?? BAFFLE_THICKNESS;
  const gap = annulus - thickness;
  if (!(gap > 0)) {
    throw new Error(
      `[CoreRods] Core '${component.id}': the ${(annulus * 1000).toFixed(0)} mm between its ` +
      `${(2 * innerRadius).toFixed(3)} m bundle and its ${(2 * boreRadius).toFixed(3)} m barrel bore will not ` +
      `hold ${(thickness * 1000).toFixed(0)} mm of baffle plate and a gap behind it. Widen the bore, ` +
      `narrow the core, or state a thinner coreBaffleThickness.`);
  }
  const outerRadius = innerRadius + thickness, height = geo.activeHeight;
  const gapFlowArea = Math.PI * (boreRadius * boreRadius - outerRadius * outerRadius);
  const fraction = component.coreBypassFraction ?? CORE_BYPASS_FRACTION;
  if (!(fraction > 0 && fraction < 1)) {
    throw new Error(
      `[CoreRods] Core '${component.id}': coreBypassFraction is ${fraction} - the share of the flow that ` +
      `goes round the bundle has to be between 0 and 1.`);
  }
  // Both paths see the same pressure difference, so m ~ A sqrt(1/K): the leak
  // costs whatever heads make it that share of the bundle's flow. (A real
  // core's is set by the baffle joints and the orifices in the plates, not by
  // friction down an open annulus, so this is all of the gap's resistance.)
  const ratio = gapFlowArea / (fraction * geo.freeFlowArea);
  return {
    thickness, gap, innerRadius, outerRadius, boreRadius,
    steelVolume: Math.PI * (outerRadius * outerRadius - innerRadius * innerRadius) * height,
    gapVolume: gapFlowArea * height,
    gapFlowArea,
    gapHydraulicDiameter: 2 * gap,
    mass: Math.PI * (outerRadius * outerRadius - innerRadius * innerRadius) * height * steelDensity,
    area: 2 * Math.PI * innerRadius * height,
    leakHeads: passageHeads(height, geo.flowHydraulicDiameter) * ratio * ratio,
  };
}

/** How much of the core's length level `a` is. */
const levelShare = (grid: CoreGrid, a: number): number => grid.levelBounds[a + 1] - grid.levelBounds[a];

/** The rods from the middle of each level to the middle of the next. Each half belongs to its own level, and changes with the rods there. */
export function rodLevelPath(coreId: string, geo: RodCoreGeometry, grid: CoreGrid): LevelPath {
  const half = (a: number) => rodBundlePassage(coreId, geo, levelShare(grid, a) * geo.activeHeight / 2, 1, grid.gasNodeIds[a]);
  return {
    activeHeight: geo.activeHeight, hydraulicDiameter: geo.flowHydraulicDiameter,
    // (out of the top level and into the plenum over it, only its own half is rods)
    between: lower => lower + 1 < grid.nLevels ? [half(lower), half(lower + 1)] : [half(lower)],
  };
}

/**
 * What a level of a core starts with, from what the core as a whole was given.
 * It stands under the weight of the levels above it. Where the core boils, its
 * steam builds up from nothing to what the core was given, by the power below.
 */
export function rodLevelFluid(
  whole: FlowNode, grid: CoreGrid, temperature: (level: number) => number, rising: boolean,
): (level: number, volume: number, top: number) => FlowNode['fluid'] {
  const f = whole.fluid, height = whole.height!;
  // (the plenum over the bed makes none of the power, so all of the steam made
  //  below it has passed through it)
  const cells = (a: number) => a < grid.nLevels ? grid.cells[a].reduce((s, c) => s + c.powerFraction, 0) : 0;
  return (level, volume, top) => {
    if (f.phase === 'liquid') {
      const weight = f.mass / whole.volume * 9.81 * (height - top);
      return { ...createFluidState(temperature(level), f.pressure + weight, 'liquid', 0, volume), ...gases(whole, volume) };
    }
    if (f.phase === 'two-phase' && rising && !f.ncg) {
      let below = 0;
      for (let a = 0; a < Math.min(level, grid.nLevels); a++) below += cells(a);
      return createFluidState(f.temperature, f.pressure, 'two-phase', f.quality * (below + cells(level)), volume);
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

/** Heat from cell to cell. */
export function wireRodCells(
  coreId: string, grid: CoreGrid, geo: RodCoreGeometry, fuel: SolidMaterial, state: SimulationState, coreBottom: number,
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
        rodAxial: { material: fuel, length, sections },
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

/** Id of the coolant standing in the gap behind a core's baffle. */
export const bypassGapNodeId = (coreId: string): string => `${coreId}-gap`;
/** Id of the baffle plates beside level `level` (one level: the bare id). */
export const baffleNodeId = (coreId: string, grid: CoreGrid, level: number): string =>
  grid.single ? `${coreId}-baffle` : `${coreId}-baffle-z${level + 1}`;

/**
 * The coolant in the gap behind the baffle, as its own node: a thin annulus
 * beside the bed, holding what the core node's own volume no longer does
 * (coolantRoom takes the gap and the plates out of it). Created before the
 * core is cut into levels, so the levels divide what is left.
 */
export function createBypassGapNode(
  component: { id: string; label?: string }, baffle: CoreBaffle, state: SimulationState,
  coreBottomElevation: number,
): void {
  const whole = state.flowNodes.get(component.id);
  if (!whole) throw new Error(`[CoreRods] Core '${component.id}' has no flow node for its bypass gap to stand beside.`);
  const part = baffle.gapVolume / (whole.volume + baffle.gapVolume);
  const f = whole.fluid;
  state.flowNodes.set(bypassGapNodeId(component.id), {
    ...whole,
    id: bypassGapNodeId(component.id),
    label: `${component.label || 'Core'} Baffle Gap`,
    volume: baffle.gapVolume,
    flowArea: baffle.gapFlowArea,
    hydraulicDiameter: baffle.gapHydraulicDiameter,
    height: 2 * (baffle.outerRadius - baffle.innerRadius) > 0 ? baffle.gapVolume / baffle.gapFlowArea : undefined,
    elevation: whole.elevation + coreBottomElevation,
    fuelPassage: undefined,
    fluid: {
      ...f,
      mass: f.mass * part,
      internalEnergy: f.internalEnergy * part,
      ...(f.ncg ? {
        ncg: Object.fromEntries(
          Object.entries(f.ncg).map(([k, v]) => [k, (v as number) * part])) as unknown as typeof f.ncg,
      } : {}),
      ...(f.gasVolume !== undefined ? { gasVolume: f.gasVolume * part } : {}),
    },
  });
}

/**
 * The baffle plates, the gap's two leaks into the core, and what they touch.
 *
 * One plate node per level, so the steel beside a hot level is hot: it is the
 * rods' radiation target and the gap's inner wall, and a single node the
 * height of the core would have smeared both. Its inner face stands in the
 * bundle's own flow, its outer face in the gap.
 *
 * The gap breathes into the core at the foot and head of the bed, through a
 * resistance sized so it leaks the share of the flow a baffled core leaks
 * (coreBaffleGeometry). Radiation to the barrel is wired with the barrel,
 * once that exists (factory.ts divideCoreWalls).
 */
export function wireCoreBaffle(
  component: { id: string; label?: string }, grid: CoreGrid, geo: RodCoreGeometry, baffle: CoreBaffle,
  state: SimulationState, coreBottomElevation: number, steel: SolidMaterial,
  properties: (material: SolidMaterial, T: number) => Partial<ThermalNode>,
): void {
  const id = component.id, gapId = bypassGapNodeId(id);
  const label = component.label || 'Core';
  const gas = state.flowNodes.get(gapId);
  if (!gas) throw new Error(`[CoreRods] Core '${id}' has no bypass gap node '${gapId}' to wire.`);
  const top = coreBottomElevation + geo.activeHeight;

  // The two leaks: the foot of the gap into the gas standing at the foot of
  // the bed, its head into the gas standing at the head. Half the heads each.
  for (const [end, z, nodeId] of [
    ['foot', coreBottomElevation, grid.gasNodeIds[0]],
    ['head', top, grid.plenumNodeIds[0] ?? grid.gasNodeIds[grid.nLevels - 1]],
  ] as const) {
    const core = state.flowNodes.get(nodeId);
    if (!core) throw new Error(`[CoreRods] Core '${id}': its bypass gap has no '${nodeId}' to leak into.`);
    state.flowConnections.push({
      id: `flow-${gapId}-${end}`,
      fromNodeId: nodeId,
      toNodeId: gapId,
      flowArea: baffle.gapFlowArea,
      hydraulicDiameter: baffle.gapHydraulicDiameter,
      // What has to be accelerated to move the gap's coolant: half the gap,
      // since the leak enters at one end and the node's state is its middle.
      // (The gap itself, 53 mm, would make a 1.9 m3 node of water on a line of
      // no inertia - a 600 Hz resonator the solver has to chase.)
      length: geo.activeHeight / 2,
      elevation: 0,
      fromElevation: Math.max(0, state.flowNodes.get(id)!.elevation + z - core.elevation),
      toElevation: z - coreBottomElevation,
      resistanceCoeff: baffle.leakHeads / 2,
      massFlowRate: 0,
      velocity: 0,
    } as never);
  }

  for (let a = 0; a < grid.nLevels; a++) {
    const levelGas = state.flowNodes.get(grid.gasNodeIds[a])!;
    const share = grid.levelBounds[a + 1] - grid.levelBounds[a];
    const foot = coreBottomElevation + grid.levelBounds[a] * geo.activeHeight;
    const height = share * geo.activeHeight;
    const nodeId = baffleNodeId(id, grid, a);
    const T = levelGas.fluid.temperature;
    state.thermalNodes.set(nodeId, {
      id: nodeId,
      label: grid.single ? `${label} Baffle` : `${label} Baffle (level ${a + 1})`,
      temperature: T,
      mass: baffle.mass * share,
      ...properties(steel, T),
      characteristicLength: baffle.thickness,
      surfaceArea: baffle.area * share,
      heatGeneration: 0,
      maxTemperature: 1700,
    } as ThermalNode);

    // Inside: the bundle's own flow washes it, as it washes the rods.
    state.convectionConnections.push({
      id: `convection-${nodeId}`,
      thermalNodeId: nodeId,
      flowNodeId: grid.gasNodeIds[a],
      surfaceArea: baffle.area * share,
      characteristicDiameter: geo.flowHydraulicDiameter,
      flowPassageArea: geo.passageArea,
      flowHydraulicDiameter: geo.flowHydraulicDiameter,
      tubeBottomElevation: foot - (grid.single ? 0 : coreLevelBase(state, grid.gasNodeIds[0], grid.gasNodeIds[a])),
      tubeHeight: height,
    });
    // Outside: the gap, a thin annulus that barely moves.
    state.convectionConnections.push({
      id: `convection-${nodeId}-gap`,
      thermalNodeId: nodeId,
      flowNodeId: gapId,
      surfaceArea: 2 * Math.PI * baffle.outerRadius * height,
      characteristicDiameter: baffle.gapHydraulicDiameter,
      flowPassageArea: baffle.gapFlowArea,
      flowHydraulicDiameter: baffle.gapHydraulicDiameter,
      tubeBottomElevation: foot - coreBottomElevation,
      tubeHeight: height,
    });
    // Up the plates: 22 mm of steel over a level's length carries little, but
    // it is a continuous plate and not a stack of rings.
    if (a + 1 < grid.nLevels) {
      const above = grid.levelBounds[a + 2] - grid.levelBounds[a + 1];
      state.thermalConnections.push({
        id: `conduction-${nodeId}-up`,
        fromNodeId: nodeId,
        toNodeId: baffleNodeId(id, grid, a + 1),
        conductance: 0,
        layers: {
          material: steel,
          area: Math.PI * (baffle.outerRadius ** 2 - baffle.innerRadius ** 2),
          from: share * geo.activeHeight / 2, to: above * geo.activeHeight / 2,
        },
      });
    }
  }
}
