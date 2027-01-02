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
 * One node stands for many rods, the whole core's or those of a ring of it, which
 * are not all equally hot, so they do not go at once: the part down is a log-normal in the life used up,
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
 * IN A CORE OF SEVERAL CELLS (core-rods.ts) each ages at its own temperature.
 * Where a rod is down, all of it above comes down too. Rubble lies at the foot of
 * its own cell, and as long as there is room in the one below under columns that
 * are down there, it goes on down into that (settle). With it goes its part of
 * everything counted by what was built there: fission products, power, metal.
 * Rings of one level share its coolant, and so the flow through its rubble. The
 * limit on what a boiling bed gives off is the whole column's.
 *
 * Cladding that swells and bursts first is in rod-burst.ts, and the plate the
 * core stands on in core-plate.ts.
 *
 * LEFT OUT: rods shattering when water comes back; melt freezing lower down and
 * plugging the channels; and spent-fuel racks, whose rods stand until they melt.
 */
import { requireWater } from '../coolant';
import { ageSteelPins } from './steel-pins';
import { FP_SPECIES } from '../fission-products';
import type { ConstraintOperator } from '../rk45-solver';
import type { FlowConnection, FlowNode, SimulationState, ThermalNode } from '../types';
import { divideFlow, type FrictionPassage } from '../pipe-friction';
import { PEBBLE_BED_VOID_FRACTION } from '../graphite';
import { thermalFailureFraction } from '../triso';
import { heatOfVaporization, saturatedLiquidDensity, saturatedVaporDensity, saturationTemperature } from '../water-properties';
import { BALLOON_LOSS, burstRods } from './rod-burst';
import { SHELL_BREAKS } from './corium';
import { CRITICAL_PRESSURE, nodeThroughput, solidHeatContent } from './rate-operators';
import { FALL_TIME } from './core-plate';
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
  return heatOfVaporization(T)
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
  let standing = (1 - thermalFailureFraction(b.damage)) * Math.min(fuelLeft, cladLeft);
  let volume: number;
  if (b.cell) {
    // What is down does not get up again, and nothing stands on what is down
    standing = Math.min(standing, b.cell.standing);
    if (b.cell.below) standing = Math.min(standing, coreShape(state, state.thermalNodes.get(b.cell.below)!)!.standing);
    volume = b.fuelVolume * (fuel.mass / b.cell.fuelBuilt - standing) + b.cladVolume * (clad.mass / b.cell.cladBuilt - standing);
  } else volume = b.fuelVolume * (fuelLeft - standing) + b.cladVolume * (cladLeft - standing);
  const area = b.coreArea * (1 - standing);
  return {
    standing,
    rubbleHeight: area > 0 ? volume / ((1 - PEBBLE_BED_VOID_FRACTION) * area) : 0,
    rubbleSurface: 6 * volume / RUBBLE_DIAMETER,
  };
}

/** The fuel nodes of a core of rods, each ring from the bottom up; the one there is, for most. */
export function rodCells(state: SimulationState, coreId: string): ThermalNode[] {
  return [...state.thermalNodes.values()].filter(n => n.rodBundle?.coreId === coreId);
}

/** ...in columns, one for each ring. */
function rodColumns(cells: ThermalNode[]): ThermalNode[][] {
  const over = new Map(cells.map(n => [n.rodBundle!.cell?.below, n]));
  return cells.filter(n => !n.rodBundle!.cell?.below).map(foot => {
    const column = [foot];
    for (let n = over.get(foot.id); n; n = over.get(n.id)) column.push(n);
    return column;
  });
}

/** What the coolant of one level meets: the bundles of all its rings together. */
function together(state: SimulationState, cells: ThermalNode[]): { b: Bundle; shape: CoreShape } {
  if (cells.length === 1) return { b: cells[0].rodBundle!, shape: coreShape(state, cells[0])! };
  const sum = (f: (b: Bundle, shape: CoreShape) => number): number =>
    cells.reduce((s, n) => s + f(n.rodBundle!, coreShape(state, n)!), 0);
  const coreArea = sum(b => b.coreArea), standing = sum((b, s) => b.coreArea * s.standing) / coreArea;
  const heaped = sum((b, s) => s.rubbleHeight * b.coreArea * (1 - s.standing));
  return {
    b: { ...cells[0].rodBundle!, coreArea, freeArea: sum(b => b.freeArea), bypassArea: sum(b => b.bypassArea),
      ballooned: sum(b => b.coreArea * b.ballooned) / coreArea },
    shape: { standing, rubbleHeight: standing < 1 ? heaped / (coreArea * (1 - standing)) : 0, rubbleSurface: sum((_, s) => s.rubbleSurface) },
  };
}

type Bundle = NonNullable<ThermalNode['rodBundle']>;

const collapsing = (shape: CoreShape): boolean => shape.standing < 1 - 1e-6;
/** Columns with less than one layer of pieces at their foot are open: what stood there has gone down with the plate. */
const empty = (shape: CoreShape): boolean => shape.rubbleHeight < RUBBLE_DIAMETER;

/** A passage among a core's rods, as it is once only part of them stand. */
function passageNow(p: FrictionPassage, b: Bundle, shape: CoreShape): FrictionPassage {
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
    const cores = new Map<string, ThermalNode[]>();
    for (const fuel of state.thermalNodes.values()) {
      if (!fuel.rodBundle) continue;
      const shell = state.thermalNodes.get(fuel.rodBundle.cladNodeId);
      if (!shell) throw new Error(`[RodCollapse] '${fuel.id}' has its cladding in '${fuel.rodBundle.cladNodeId}', which does not exist.`);
      if (fuel.rodBundle.steel) { if (dt > 0) ageSteelPins(state, fuel, shell, dt); continue; }
      const aged = metalHeld(shell) < METAL_HOLDS ? dt / rodLife(shell.temperature) : 0;
      fuel.rodBundle = { ...fuel.rodBundle, damage: fuel.rodBundle.damage + aged };
      const cells = cores.get(fuel.rodBundle.coreId);
      if (cells) cells.push(fuel); else cores.set(fuel.rodBundle.coreId, [fuel]);
    }
    for (const cells of cores.values()) {
      const columns = rodColumns(cells);
      for (const column of columns) {
        if (column.length > 1) {
          for (const fuel of column) fuel.rodBundle!.cell = { ...fuel.rodBundle!.cell!, standing: coreShape(state, fuel)!.standing };
          for (let a = 1; a < column.length; a++) settle(state, column[a - 1], column[a], dt);
        }
        burstRods(column.map(fuel => {
          const b = fuel.rodBundle!, node = state.flowNodes.get(b.flowNodeId);
          if (!node) throw new Error(`[RodCollapse] core '${b.coreId}' has no flow node '${b.flowNodeId}'.`);
          return { b, clad: state.thermalNodes.get(b.cladNodeId)!, node, down: 1 - coreShape(state, fuel)!.standing };
        }), dt);
      }
      const levels = new Map<string, ThermalNode[]>();
      for (const fuel of cells) levels.set(fuel.rodBundle!.flowNodeId, [...(levels.get(fuel.rodBundle!.flowNodeId) ?? []), fuel]);
      for (const level of levels.values()) {
        const { b, shape } = together(state, level);
        if (collapsing(shape) || b.ballooned > 1e-6) reshape(state, level, b, shape, columns);
      }
    }
    return state;
  }
}

/** The part of a melting cell that stays, as stubs: the same as candling leaves. */
const LEFT_BEHIND = 0.01;

/** Rubble in `upper` going down into the room there is in `lower`, where the rods of both are down. */
function settle(state: SimulationState, lower: ThermalNode, upper: ThermalNode, dt: number): void {
  const bl = lower.rodBundle!, bu = upper.rodBundle!, below = coreShape(state, lower)!, above = coreShape(state, upper)!;
  const down = 1 - below.standing;
  if (!(down > 1e-6) || !(above.rubbleHeight > 0)) return;
  const solid = 1 - PEBBLE_BED_VOID_FRACTION;
  const room = solid * bl.coreArea * down * (bl.height - below.rubbleHeight);
  const loose = solid * bu.coreArea * down * above.rubbleHeight;   // (over those columns)
  const volume = Math.min(room, loose) * (1 - Math.exp(-dt / FALL_TIME));
  if (!(volume > 0)) return;
  const cladL = state.thermalNodes.get(bl.cladNodeId)!, cladU = state.thermalNodes.get(bu.cladNodeId)!;
  // Pellets and cladding in the proportion they lie there
  const pellets = bu.fuelVolume * (upper.mass / bu.cell!.fuelBuilt - above.standing), shells = bu.cladVolume * (cladU.mass / bu.cell!.cladBuilt - above.standing);
  const part = volume / (pellets + shells);
  const give = (from: ThermalNode, to: ThermalNode, kg: number, built: [number, number]): number => {
    const dm = Math.min(kg, from.mass - LEFT_BEHIND * built[0]);
    if (!(dm > 0)) return 0;
    const share = dm / from.mass, asBuilt = share * (from.initialMass ?? from.mass);
    const heat = solidHeatContent(from), T = mixed(to, to.mass * solidHeatContent(to) + dm * heat, to.mass + dm, from.temperature);
    from.builtMass = built[0]; to.builtMass = built[1];
    from.initialMass = (from.initialMass ?? from.mass) - asBuilt; to.initialMass = (to.initialMass ?? to.mass) + asBuilt;
    from.mass -= dm; to.mass += dm;
    to.temperature = T;
    return share;
  };
  const fuelShare = give(upper, lower, part * pellets * bu.cell!.fuelBuilt / bu.fuelVolume, [bu.cell!.fuelBuilt, bl.cell!.fuelBuilt]);
  const cladShare = give(cladU, cladL, part * shells * bu.cell!.cladBuilt / bu.cladVolume, [bu.cell!.cladBuilt, bl.cell!.cladBuilt]);
  if (fuelShare > 0) {
    if (upper.fissionProducts && lower.fissionProducts) {
      // Inventory goes down with the fuel, class by class, and so does the
      // initial inventory it is measured against.
      const u = {
        ...upper.fissionProducts,
        inventory: { ...upper.fissionProducts.inventory },
        initial: upper.fissionProducts.initial ? { ...upper.fissionProducts.initial } : undefined,
      };
      const l = {
        ...lower.fissionProducts,
        inventory: { ...lower.fissionProducts.inventory },
        initial: lower.fissionProducts.initial ? { ...lower.fissionProducts.initial } : undefined,
      };
      for (const sp of FP_SPECIES) {
        for (const book of [['inventory', u.inventory, l.inventory] as const,
          ['initial', u.initial, l.initial] as const]) {
          const [, from, to] = book;
          if (!from || !to) continue;
          const n = (from[sp] ?? 0) * fuelShare;
          from[sp] = (from[sp] ?? 0) - n; to[sp] = (to[sp] ?? 0) + n;
        }
      }
      upper.fissionProducts = u; lower.fissionProducts = l;
    }
    const shares = state.neutronics.cellShares, u = shares?.[upper.id], l = shares?.[lower.id];
    if (u && l) {
      state.neutronics.cellShares = { ...shares,
        [upper.id]: { power: u.power * (1 - fuelShare), inventory: u.inventory * (1 - fuelShare) },
        [lower.id]: { power: l.power + u.power * fuelShare, inventory: l.inventory + u.inventory * fuelShare } };
      const r = state.neutronics.regions;
      if (r) {
        const a = r.cells.findIndex(c => c.fuel === upper.id), b = r.cells.findIndex(c => c.fuel === lower.id);
        state.neutronics.regions = { ...r, fuel: r.fuel.map(to => to.map((x, d) => d === a ? x * (1 - fuelShare) : d === b ? x + to[a] * fuelShare : x)) };
      }
    }
  }
  if (cladShare > 0 && cladU.oxidation && cladL.oxidation) {
    const u = cladU.oxidation, l = cladL.oxidation, zr = u.totalZrMass * cladShare;
    cladU.oxidation = { ...u, totalZrMass: u.totalZrMass - zr };
    cladL.oxidation = { ...l, totalZrMass: l.totalZrMass + zr,
      oxidizedFraction: (l.oxidizedFraction * l.totalZrMass + u.oxidizedFraction * zr) / (l.totalZrMass + zr) };
  }
}

/** The temperature at which `kg` of what `node` is made of hold `heat` J; it lies between the node's own and `other`. */
function mixed(node: ThermalNode, heat: number, kg: number, other: number): number {
  let lo = Math.min(node.temperature, other), hi = Math.max(node.temperature, other);
  for (let i = 0; i < 50 && hi - lo > 1e-9; i++) {
    const T = (lo + hi) / 2;
    if (kg * solidHeatContent({ ...node, temperature: T }) < heat) lo = T; else hi = T;
  }
  return (lo + hi) / 2;
}

/** Put one level's flow paths and heated surfaces in step with its shape: `b` and `shape` are all its rings together. */
function reshape(state: SimulationState, level: ThermalNode[], b: Bundle, shape: CoreShape, columns: ThermalNode[][]): void {
  const node = state.flowNodes.get(b.flowNodeId)!;
  const ours = (p: FrictionPassage): boolean => p.rods?.core === b.coreId && (!b.cell || p.rods.level === b.flowNodeId);
  const now = (p: FrictionPassage): FrictionPassage => ours(p) ? passageNow(p, b, shape) : p;
  const amongThem = (c: FlowConnection): boolean => !!c.frictionPassages?.some(ours);
  for (const c of state.flowConnections) if (amongThem(c)) c.frictionPassages = c.frictionPassages!.map(now);
  if (node.fuelPassage) node.fuelPassage = { ...node.fuelPassage, passage: now(node.fuelPassage.passage) };

  if (!collapsing(shape)) return;

  // Who gets how much of the flow
  const through = passageNow({ length: b.height, flowArea: 1, hydraulicDiameter: b.hydraulicDiameter,
    rods: { core: b.coreId, share: 1, length: b.height }, roughness: b.roughness }, b, shape);
  const inRubble = through.beside ? rubbleShare(through, node, nodeThroughput(state, node.id)) : empty(shape) ? 0 : 1;
  for (const fuel of level) {
    const column = columns.find(c => c.includes(fuel))!;
    const heap = coreShape(state, fuel)!.rubbleSurface, all = column.reduce((s, n) => s + coreShape(state, n)!.rubbleSurface, 0);
    heatedSurfaces(state, fuel, node, inRubble, through.flowArea, b.coreArea * (1 - shape.standing), empty(shape), all > 0 ? heap / all : 0);
  }
}

/** One cell's rods still up, and its rubble. `heaped` is the area of all the rubble in the level, and `ofColumn` this cell's part of what lies in its ring. */
function heatedSurfaces(
  state: SimulationState, fuel: ThermalNode, node: FlowNode, inRubble: number, openArea: number, heaped: number, bare: boolean, ofColumn: number,
): void {
  const b = fuel.rodBundle!, shape = coreShape(state, fuel)!;
  const rods = state.convectionConnections.find(c => c.id === `convection-${b.coreId}${b.cell?.suffix ?? ''}`);
  if (!rods) throw new Error(`[RodCollapse] '${fuel.id}' has no heated surface.`);
  rods.builtArea ??= rods.surfaceArea;
  rods.surfaceArea = rods.builtArea * shape.standing;
  if (inRubble < 1) rods.flowPassageArea = openArea / (1 - inRubble);

  const id = `${rods.id}-rubble`;
  let bed = state.convectionConnections.find(c => c.id === id);
  if (bare || empty(shape)) {
    if (bed) bed.surfaceArea = 0;
    return;
  }
  if (!bed) {
    bed = { id, thermalNodeId: rods.thermalNodeId, flowNodeId: rods.flowNodeId, obstacle: true, surfaceArea: 0, characteristicDiameter: RUBBLE_DIAMETER };
    state.convectionConnections.push(bed);
  }
  bed.surfaceArea = shape.rubbleSurface;
  bed.pebbleBedArea = heaped / inRubble;
  requireWater(node, 'a bed of rubble');
  const P = node.fluid.pressure;
  bed.boilingLimit = P < CRITICAL_PRESSURE ? dryoutFlux(P) * b.coreArea * (1 - shape.standing) * ofColumn : undefined;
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
