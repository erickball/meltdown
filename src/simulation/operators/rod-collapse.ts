/**
 * Fuel rods losing their shape: a core of rods turning into a bed of rubble.
 *
 * WHAT BRINGS THEM DOWN
 *  - Time at temperature. Rods oxidized through are brittle ceramic, and how long
 *    they stand is NUREG/CR-7008's best-estimate table (Table 3-1, MELCOR for
 *    SOARCA) against the cladding's temperature: for ever at 2090 K, 10 h at
 *    2100 K, 1 h at 2500 K, 5 min at 2600 K, linear in between. It stops there;
 *    beyond, life goes on falling twelvefold in 100 K (ours). The clock runs once
 *    less than a tenth of the cladding is still metal under the oxide: turned to
 *    oxide, or run out of it, as it does at 2400 K (corium.ts).
 *  - Losing their cladding. Pellets with nothing round them do not stay stacked.
 *
 * One node stands for the whole core, whose rods are not all equally hot, so
 * they do not go at once: the part down is a log-normal in the life used up,
 * half of it at one life. The spread is a choice: 1 in the logarithm is what
 * some 40 to 60 K between rods does to their lives around 2550 K.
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
 * Water can only get down into a boiling bed as fast as the steam coming up lets
 * it, and that sets the most heat the bed can give it (dryoutFlux). That is for
 * water from above only. The SOARCA runs switched the same limit off, because
 * water also finds its way in from the sides and below (NUREG/CR-7008, 3.1.1.2
 * and 3.1.1.7), so what it holds back here is on the high side.
 *
 * Cladding that swells and bursts first is in rod-burst.ts, and the plate the
 * core stands on in core-plate.ts.
 *
 * LEFT OUT: rods shattering when water comes back; melt freezing lower down and
 * plugging the channels; and spent-fuel racks, whose rods stand until they melt.
 */
import { requireWater } from '../coolant';
import type { ConstraintOperator } from '../rk45-solver';
import type { FlowConnection, FlowNode, SimulationState, ThermalNode } from '../types';
import { divideFlow, type FrictionPassage } from '../pipe-friction';
import { PEBBLE_BED_VOID_FRACTION } from '../graphite';
import { thermalFailureFraction } from '../triso';
import { saturatedLiquidDensity, saturatedLiquidEnthalpy, saturatedVaporDensity, saturatedVaporEnthalpy, saturationTemperature } from '../water-properties';
import { BALLOON_LOSS, burstRods } from './rod-burst';
import { SHELL_BREAKS } from './corium';
import { CRITICAL_PRESSURE, nodeThroughput } from './rate-operators';
import { drawViscosity, nodeLiquidDensity, nodeVaporDensity, type DrawComposition } from './connection-hydraulics';

/** [K, s] */
const ROD_LIFE: ReadonlyArray<[number, number]> = [[2100, 36000], [2500, 3600], [2600, 300]];
const LASTS_FOR_EVER = 2090;
/** The share of the cladding that, still metal, holds the rods together. */
const METAL_HOLDS = 0.1;
export const RUBBLE_DIAMETER = 0.01;   // m

/** How long oxidized rods stand at `T` kelvin, s. */
export function rodLife(T: number): number {
  if (T <= LASTS_FOR_EVER) return Infinity;
  const [T0, longest] = ROD_LIFE[0];
  // (the rate of ageing, and not the life, is what can be linear down to "for ever")
  if (T < T0) return longest * (T0 - LASTS_FOR_EVER) / (T - LASTS_FOR_EVER);
  for (let i = 1; i < ROD_LIFE.length; i++) {
    const [Ta, a] = ROD_LIFE[i - 1], [Tb, b] = ROD_LIFE[i];
    if (T <= Tb) return a + (b - a) * (T - Ta) / (Tb - Ta);
  }
  const [[Ta, a], [Tb, b]] = ROD_LIFE.slice(-2);
  return b * (b / a) ** ((T - Tb) / (Tb - Ta));
}

/** How much of the cladding there was is still metal inside its oxide. */
function metalHeld(clad: ThermalNode): number {
  if (clad.temperature >= SHELL_BREAKS) return 0;
  return (1 - (clad.oxidation?.oxidizedFraction ?? 0)) * clad.mass / (clad.initialMass ?? clad.mass);
}

/**
 * The most heat a deep bed of rubble can boil off for each m2 of its top, W/m2.
 * Steam going up and water coming down share the room between the pieces, each
 * losing Ergun's 1.75 (1-e) rho j2 / (e3 d) over the cube of its share, and the
 * two losses together have only the difference in weight to live on. The best
 * division of the room gives (Lipinski 1982, deep bed, turbulent):
 *
 *   q = h_fg sqrt(rho_v (rho_l - rho_v) g d e3 / (1.75 (1-e))) / (1 + (rho_v/rho_l)^1/4)^2
 */
export function dryoutFlux(pressure: number, diameter = RUBBLE_DIAMETER): number {
  const T = saturationTemperature(pressure), e = PEBBLE_BED_VOID_FRACTION;
  const v = saturatedVaporDensity(T), l = saturatedLiquidDensity(T);
  return (saturatedVaporEnthalpy(T) - saturatedLiquidEnthalpy(T))
    * Math.sqrt(v * (l - v) * 9.81 * diameter * e ** 3 / (1.75 * (1 - e))) / (1 + (v / l) ** 0.25) ** 2;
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

const collapsing = (shape: CoreShape): boolean => shape.standing < 1 - 1e-6;
/** Columns with less than one layer of pieces at their foot are open: what stood there has gone down with the plate. */
const empty = (shape: CoreShape): boolean => shape.rubbleHeight < RUBBLE_DIAMETER;

/** A passage among a core's rods, as it is once only part of them stand. */
function passageNow(p: FrictionPassage, b: NonNullable<ThermalNode['rodBundle']>, shape: CoreShape): FrictionPassage {
  const { share, length } = p.rods!;
  const swollen = b.ballooned > 0 ? { formLoss: BALLOON_LOSS * b.ballooned * length / b.height } : {};
  if (!collapsing(shape)) return { ...p, ...swollen };
  const rubble: FrictionPassage = {
    length: length * shape.rubbleHeight / b.height, flowArea: b.coreArea * (1 - shape.standing) * share,
    hydraulicDiameter: RUBBLE_DIAMETER, pebbleDiameter: RUBBLE_DIAMETER,
  };
  const gone = empty(shape) ? b.coreArea * (1 - shape.standing) : 0;
  const open = b.freeArea * shape.standing + b.bypassArea + gone;
  const { pebbleDiameter: _, beside: _was, ...rods } = p;
  if (gone > 0) return { ...rods, ...swollen, length, hydraulicDiameter: b.hydraulicDiameter, flowArea: open * share };
  return open > 0 ? { ...rods, ...swollen, length, hydraulicDiameter: b.hydraulicDiameter, flowArea: open * share, beside: rubble }
    : { ...p, ...rubble, beside: undefined };
}

export class RodCollapseOperator implements ConstraintOperator {
  name = 'RodCollapse';
  // Rods that have come down do not go back up
  postAcceptOnly = true;

  applyConstraints(state: SimulationState, dt = 0): SimulationState {
    for (const fuel of state.thermalNodes.values()) {
      if (!fuel.rodBundle) continue;
      const shell = state.thermalNodes.get(fuel.rodBundle.cladNodeId);
      if (!shell) throw new Error(`[RodCollapse] '${fuel.id}' has its cladding in '${fuel.rodBundle.cladNodeId}', which does not exist.`);
      const aged = metalHeld(shell) < METAL_HOLDS ? dt / rodLife(shell.temperature) : 0;
      fuel.rodBundle = { ...fuel.rodBundle, damage: fuel.rodBundle.damage + aged };
      const shape = coreShape(state, fuel)!, b = fuel.rodBundle, node = state.flowNodes.get(b.flowNodeId);
      if (!node) throw new Error(`[RodCollapse] core '${b.coreId}' has no flow node.`);
      burstRods(b, shell, node, 1 - shape.standing, dt);
      if (collapsing(shape) || b.ballooned > 1e-6) reshape(state, fuel.rodBundle, shape);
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

  if (!collapsing(shape)) return;

  // Who gets how much of the flow
  const through = passageNow({ length: b.height, flowArea: 1, hydraulicDiameter: b.hydraulicDiameter,
    rods: { core: b.coreId, share: 1, length: b.height }, roughness: b.roughness }, b, shape);
  const inRubble = through.beside ? rubbleShare(through, node, nodeThroughput(state, node.id)) : empty(shape) ? 0 : 1;
  rods.builtArea ??= rods.surfaceArea;
  rods.surfaceArea = rods.builtArea * shape.standing;
  if (inRubble < 1) rods.flowPassageArea = through.flowArea / (1 - inRubble);

  const id = `${rods.id}-rubble`;
  let bed = state.convectionConnections.find(c => c.id === id);
  if (empty(shape)) {
    if (bed) bed.surfaceArea = 0;
    return;
  }
  if (!bed) {
    bed = { id, thermalNodeId: rods.thermalNodeId, flowNodeId: rods.flowNodeId, obstacle: true, surfaceArea: 0, characteristicDiameter: RUBBLE_DIAMETER };
    state.convectionConnections.push(bed);
  }
  bed.surfaceArea = shape.rubbleSurface;
  bed.pebbleBedArea = b.coreArea * (1 - shape.standing) / inRubble;
  requireWater(node, 'a bed of rubble');
  const P = node.fluid.pressure;
  bed.boilingLimit = P < CRITICAL_PRESSURE ? dryoutFlux(P) * b.coreArea * (1 - shape.standing) : undefined;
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
