/**
 * Fuel rods losing their shape: a core of rods turning into a bed of rubble.
 *
 * WHAT BRINGS THEM DOWN
 *  - Time at temperature. Rods oxidized through are brittle ceramic, and how long
 *    they stand is taken, as in MELCOR's runs for SOARCA, from a table: 10 h at
 *    2090 K, 1 h at 2500 K, 5 min at 2600 K, 30 s at 2700 K. (The four
 *    points are from memory, not checked against NUREG/CR-7008; that there are
 *    four, interpolated in the logarithm, is in the SharkFin paper, OSTI
 *    23042730.) In between and beyond, ln(life) goes as 1/T.
 *  - Losing their cladding. Pellets with nothing round them do not stay stacked.
 *
 * One node stands for the whole core, whose rods are not all equally hot, so
 * they do not go at once: the part down is a log-normal in the life used up,
 * half of it at one life. The spread is a choice: 1 in the logarithm is what
 * some 40 K between rods does to their lives around 2550 K.
 *
 * WHAT IT DOES
 * Rubble is pieces of 10 mm with 40% of room between them (MELCOR's defaults;
 * the bed correlations here are for 39%). It lies at the foot of the part of the
 * core whose rods have gone, lower than they stood. What flows through the core
 * divides between that and the rods still up by equal pressure drop, and each
 * part is cooled by its own share. Rubble has more surface than rods, but next
 * to rods it gets little of the flow; once most of the core is down all of it
 * has to go through the bed.
 *
 * LEFT OUT: rods shattering when water comes back; cladding ballooning and
 * bursting; melt freezing lower down and plugging the channels; the plate under
 * the core giving way, so that rubble stays up until it melts; how little water
 * gets down into a boiling bed against the steam coming out of it (so a reflooded
 * bed cools too fast); and spent-fuel racks, whose rods stand until they melt.
 */
import type { ConstraintOperator } from '../rk45-solver';
import type { FlowConnection, FlowNode, SimulationState, ThermalNode } from '../types';
import { divideFlow, type FrictionPassage } from '../pipe-friction';
import { PEBBLE_BED_VOID_FRACTION } from '../graphite';
import { thermalFailureFraction } from '../triso';
import { nodeThroughput } from './rate-operators';
import { drawViscosity, nodeLiquidDensity, nodeVaporDensity, type DrawComposition } from './connection-hydraulics';

/** [K, s] */
const ROD_LIFE: ReadonlyArray<[number, number]> = [[2090, 36000], [2500, 3600], [2600, 300], [2700, 30]];
export const RUBBLE_DIAMETER = 0.01;   // m

/** How long oxidized rods stand at `T` kelvin, s. */
export function rodLife(T: number): number {
  let i = 1;
  while (i < ROD_LIFE.length - 1 && T > ROD_LIFE[i][0]) i++;
  const [Ta, a] = ROD_LIFE[i - 1], [Tb, b] = ROD_LIFE[i];
  return Math.exp(Math.log(a) + Math.log(b / a) * (1 / T - 1 / Ta) / (1 / Tb - 1 / Ta));
}

export interface CoreShape {
  /** The part of the core's rods still up. */
  standing: number;
  /** m, and m2 of the pieces in it. */
  rubbleHeight: number;
  rubbleSurface: number;
}

/** What is left of a core's shape; undefined for fuel that is not rods in a core. */
export function coreShape(state: SimulationState, fuel: ThermalNode): CoreShape | undefined {
  const b = fuel.rodBundle;
  if (!b) return undefined;
  const clad = state.thermalNodes.get(b.cladNodeId);
  if (!clad) throw new Error(`[RodCollapse] '${fuel.id}' has its cladding in '${b.cladNodeId}', which does not exist.`);
  const fuelLeft = fuel.mass / (fuel.initialMass ?? fuel.mass), cladLeft = clad.mass / (clad.initialMass ?? clad.mass);
  const standing = (1 - thermalFailureFraction(b.damage)) * Math.min(fuelLeft, cladLeft);
  const volume = b.fuelVolume * (fuelLeft - standing) + b.cladVolume * (cladLeft - standing);
  const area = b.coreArea * (1 - standing);
  return {
    standing,
    rubbleHeight: area > 0 ? volume / ((1 - PEBBLE_BED_VOID_FRACTION) * area) : 0,
    rubbleSurface: 6 * volume / RUBBLE_DIAMETER,
  };
}

/** A passage among a core's rods, as it is once only part of them stand. */
function passageNow(p: FrictionPassage, b: NonNullable<ThermalNode['rodBundle']>, shape: CoreShape): FrictionPassage {
  const { share, length } = p.rods!;
  const rubble: FrictionPassage = {
    length: length * shape.rubbleHeight / b.height, flowArea: b.coreArea * (1 - shape.standing) * share,
    hydraulicDiameter: RUBBLE_DIAMETER, pebbleDiameter: RUBBLE_DIAMETER,
  };
  const open = b.freeArea * shape.standing + b.bypassArea;
  const { pebbleDiameter: _, ...rods } = p;
  return open > 0 ? { ...rods, length, hydraulicDiameter: b.hydraulicDiameter, flowArea: open * share, beside: rubble }
    : { ...p, ...rubble, beside: undefined };
}

export class RodCollapseOperator implements ConstraintOperator {
  name = 'RodCollapse';
  // Rods that have come down do not go back up
  postAcceptOnly = true;

  applyConstraints(state: SimulationState, dt = 0): SimulationState {
    for (const fuel of state.thermalNodes.values()) {
      if (!fuel.rodBundle) continue;
      fuel.rodBundle = { ...fuel.rodBundle, damage: fuel.rodBundle.damage + dt / rodLife(fuel.temperature) };
      const shape = coreShape(state, fuel)!;
      if (shape.standing < 1 - 1e-6) reshape(state, fuel.rodBundle, shape);
    }
    return state;
  }
}

/** Put the core's flow paths and heated surfaces in step with its shape. */
function reshape(state: SimulationState, b: NonNullable<ThermalNode['rodBundle']>, shape: CoreShape): void {
  const node = state.flowNodes.get(b.flowNodeId);
  const rods = state.convectionConnections.find(c => c.id === `convection-${b.coreId}`);
  if (!node || !rods) throw new Error(`[RodCollapse] core '${b.coreId}' has no ${node ? 'heated surface' : 'flow node'}.`);

  const now = (p: FrictionPassage): FrictionPassage => p.rods?.core === b.coreId ? passageNow(p, b, shape) : p;
  const amongThem = (c: FlowConnection): boolean => !!c.frictionPassages?.some(p => p.rods?.core === b.coreId);
  for (const c of state.flowConnections) if (amongThem(c)) c.frictionPassages = c.frictionPassages!.map(now);
  if (node.fuelPassage) node.fuelPassage = { ...node.fuelPassage, passage: now(node.fuelPassage.passage) };

  // Who gets how much of the flow
  const through = passageNow({ length: b.height, flowArea: 1, hydraulicDiameter: b.hydraulicDiameter,
    rods: { core: b.coreId, share: 1, length: b.height }, roughness: b.roughness }, b, shape);
  const inRubble = through.beside ? rubbleShare(through, node, nodeThroughput(state, node.id)) : 1;
  rods.builtArea ??= rods.surfaceArea;
  rods.surfaceArea = rods.builtArea * shape.standing;
  if (through.beside) rods.flowPassageArea = through.flowArea / (1 - inRubble);

  const id = `${rods.id}-rubble`;
  let bed = state.convectionConnections.find(c => c.id === id);
  if (!bed) {
    bed = { id, thermalNodeId: rods.thermalNodeId, flowNodeId: rods.flowNodeId, obstacle: true, surfaceArea: 0, characteristicDiameter: RUBBLE_DIAMETER };
    state.convectionConnections.push(bed);
  }
  bed.surfaceArea = shape.rubbleSurface;
  bed.pebbleBedArea = b.coreArea * (1 - shape.standing) / inRubble;
  bed.tubeBottomElevation = b.bottom;
  bed.tubeHeight = shape.rubbleHeight;
}

const ALL_LIQUID = { fLiquid: 1, fMixture: 0, fVapor: 0, wLiquid: 1, wMixture: 0, wVapor: 0 } as DrawComposition;
const ALL_GAS = { ...ALL_LIQUID, fLiquid: 0, fVapor: 1, wLiquid: 0, wVapor: 1 };

/** The part of `flow` kg/s through both that goes by way of the rubble. */
function rubbleShare(both: FrictionPassage, node: FlowNode, flow: number): number {
  const liquid = node.fluid.phase === 'liquid';
  return divideFlow(both, flow, liquid ? nodeLiquidDensity(node) : nodeVaporDensity(node),
    drawViscosity(node, liquid ? ALL_LIQUID : ALL_GAS)).beside;
}
