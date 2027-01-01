/**
 * Live colours for the 3D view's parts, resolved every frame from the
 * simulation - the same colours the 2.5D view paints for the same state:
 *  - a flow node: getFluidColor of the node's fluid, labelled the way the
 *    per-frame sync labels a component's fluid (volume, vapour space, steam
 *    partial); the shell's wall metal, when hot enough to glow, shows
 *    through as it does on a 2.5D pipe run (hotRunBody). On a part that
 *    `showsLevel` (a vessel shell) with water standing in it under a space,
 *    the level (the node's own layers, nodePhaseLayers, as the 2.5D view
 *    draws them; the design fill level while building) and the liquid's
 *    colour, the part's own colour being the space above.
 *  - a connection: the fluid of its donor end - the end whose fluid the
 *    line is FULL of (display-flow.ts plug-flow ledger), as it is at that
 *    nozzle (lineFluid, which the 2.5D view uses too). Runs carry no wall glow (the 2.5D runs do
 *    not either).
 *  - fuel: getFuelColor of the fuel temperature; a pool's racks
 *    poolRackColor of the cladding temperature.
 * With no simulation (construction mode) the component's own display fluid
 * and temperatures are used, as the 2.5D view does then.
 */
import type { BuildingComponent, Fluid, HeatExchangerComponent, IceCondenserComponent, PhaseLayers, PlantComponent, PlantState, PoolComponent, ReactorVesselComponent } from '../../types';
import type { SimulationState, FlowConnection, FlowNode } from '../../simulation';
import { drainedPipes } from './pebble-levels';
import { iceLeftFractions } from '../../ice-condenser-geometry';
import { getFluidColor, iceBasketColor, getFuelColor, getFuelSurfaceColor, getNcgVisualization, getTwoPhaseColors, rgbToString, COLORS, RGB } from '../colors';
import { hotColor, hotRunBody, incandescentIntensity, parseColor } from '../incandescence';
import { poolRackColor, getLiquidFraction, calculateNcgFraction, STEAM_COLOR, STEAM_VISIBILITY_THRESHOLD } from '../components';
import { nodePhaseLayers } from '../../simulation/operators/control-system';
import { PipeContentsTracker, lineFluid } from '../display-flow';
import { nodeGasVolume } from '../../simulation/mixture-properties';
import { nodeAtNozzle } from '../../simulation/operators/nozzle-fluid';
import { steamPartialPressurePa } from '../../simulation/resume';
import { coreGrid, coreCells } from '../../simulation/core-grid';
import { hottest, rackSections } from '../../simulation/rack-sections';
import { massWeightedTemp } from '../../simulation/operators/neutronics';
import type { Scene3DModel, PartColor, SurfacePart } from './types';

/** Which end each line is full of. Display state only, advanced on every call. */
const tracker = new PipeContentsTracker();

/** Flow connections by id, rebuilt when the simulation's list changes. */
let flowIndex: { list: FlowConnection[]; length: number; byId: Map<string, FlowConnection> } | null = null;

function flowById(sim: SimulationState): Map<string, FlowConnection> {
  if (!flowIndex || flowIndex.list !== sim.flowConnections || flowIndex.length !== sim.flowConnections.length) {
    flowIndex = {
      list: sim.flowConnections,
      length: sim.flowConnections.length,
      byId: new Map(sim.flowConnections.map(f => [f.id, f])),
    };
  }
  return flowIndex.byId;
}

const missing = new Set<string>();
function warnMissing(key: string, what: string): void {
  if (missing.has(key)) return;
  missing.add(key);
  console.error(`[scene3d colours] ${what} - the part keeps its resting colour`);
}

/** A node's fluid labelled for getFluidColor (canvas.ts getConnectionFluid). */
function nodeFluid(node: FlowNode): Fluid {
  return {
    ...node.fluid,
    volume: node.volume,
    gasVolume: nodeGasVolume(node),
    steamPressure: steamPartialPressurePa(node),
    flowRate: 0,
  };
}

/** The display fluid a component carries for one of its nodes (construction mode). */
function displayFluid(c: PlantComponent, nodeId: string): Fluid | undefined {
  const r = c as unknown as Record<string, Fluid | Fluid[] | undefined>;
  if (c.type === 'heatExchanger') {
    if (nodeId.endsWith('-shell')) return r.secondaryFluid as Fluid | undefined;
    const m = /-tube-b(\d+)$/.exec(nodeId);
    if (m) return (r.bundleFluids as Fluid[] | undefined)?.[Number(m[1]) - 1] ?? r.primaryFluid as Fluid | undefined;
    return r.primaryFluid as Fluid | undefined;
  }
  if (c.type === 'building') {
    // A divided building's rooms each have their own fluid once it has run;
    // before that (or if the floors changed since) all show the building's
    // own, as the 2.5D view draws them (renderBuildingInterior)
    const m = /-r(\d+)$/.exec(nodeId);
    const rooms = r.roomFluids as Fluid[] | undefined;
    if (m && nodeId !== c.id && rooms?.length === ((c as BuildingComponent).floors?.length ?? 0) + 1) return rooms[Number(m[1]) - 1];
    return c.fluid;
  }
  if (c.type === 'crossVessel' && nodeId.endsWith('-annulus')) return (r.annulusFluid ?? c.fluid) as Fluid | undefined;
  if (c.type === 'turbine-generator' || c.type === 'turbine-driven-pump') return (r.inletFluid ?? c.fluid) as Fluid | undefined;
  return c.fluid;
}

/** Wall metal temperature behind a component's shell, K (undefined: no metal node). */
function wallTemperature(c: PlantComponent | undefined, nodeId: string, sim: SimulationState | null): number | undefined {
  if (!c || c.type === 'building') return undefined;   // concrete keeps its own colouring
  const metalId = c.type === 'crossVessel' && nodeId.endsWith('-annulus') ? `${c.id}-shell-wall` : `${c.id}-wall`;
  if (sim) return sim.thermalNodes.get(metalId)?.temperature;
  return c.type === 'crossVessel' && nodeId.endsWith('-annulus')
    ? (c as { outerShellTemperature?: number }).outerShellTemperature
    : c.wallTemperature;
}

/** Fuel (or pool rack cladding) temperature of a component, K. */
/**
 * The core-average fuel temperature of a nodalized core, read off the cells of
 * the component that owns the grid - or undefined if they are not all in the
 * state yet.
 *
 * A 1 x 1 core keeps the single `-fuel` node it always had; anything larger
 * has one fuel node per cell and no `-fuel` node at all (core-grid.ts). Any
 * pebble bed given `axialNodes` or `radialRings` is the latter, so the
 * single-node read above found nothing and the whole core region went
 * uncoloured.
 *
 * Mass-weighted, not a plain mean, and via the same helper the neutronics
 * feedback uses: a nodalized core's cells are deliberately unequal, graded
 * toward the top where the hot ones are, so a plain mean would let a thin cell
 * count as much as a thick one. This is the core-AVERAGE, which is the
 * analogue of what the single node gave; the peak cell is what release reads,
 * not what the core region is painted.
 */
function nodalizedFuelTemperature(
  owner: PlantComponent, sim: SimulationState,
): number | undefined {
  const ids = coreCells(coreGrid(owner as Parameters<typeof coreGrid>[0]))
    .map(cell => cell.fuelNodeId);
  if (ids.length === 0) return undefined;
  // Checked rather than handed straight to massWeightedTemp, which throws on a
  // name it cannot find. A model can legitimately be coloured before the
  // simulation has built its nodes, and this file's contract for that is to
  // warn and leave the part alone (warnMissing), not to take down the frame.
  if (!ids.every(id => sim.thermalNodes.has(id))) return undefined;
  return massWeightedTemp(ids, sim, `the fuel cells of '${owner.id}'`);
}

function fuelTemperature(c: PlantComponent | undefined, componentId: string, plant: PlantState,
                         sim: SimulationState | null, upFrom0?: number): number | undefined {
  if (c?.type === 'pool') {
    const rack = sim && rackSections(sim, componentId);
    if (rack && upFrom0 !== undefined) {
      return rack.clad[Math.min(rack.clad.length - 1, Math.floor(upFrom0 * rack.clad.length))].temperature;
    }
    return sim ? rack ? hottest(rack.clad) : undefined
      : (c as { rackTemperature?: number }).rackTemperature;
  }
  if (!sim) return (c as { fuelTemperature?: number } | undefined)?.fuelTemperature;
  const own = sim.thermalNodes.get(`${componentId}-fuel`);
  if (own) return own.temperature;
  // The cells are named after whatever component carries the grid, which for a
  // pebble bed is the core barrel itself - the same component this part is
  // coloured from.
  if (c) {
    const t = nodalizedFuelTemperature(c, sim);
    if (t !== undefined) return t;
  }
  // A core barrel's fuel node is named after the reactor vessel holding it (main.ts sync)
  for (const v of plant.components.values()) {
    if (v.type === 'reactorVessel' && (v as ReactorVesselComponent).coreBarrelId === componentId) {
      const single = sim.thermalNodes.get(`${v.id}-fuel`);
      if (single) return single.temperature;
      return nodalizedFuelTemperature(v, sim);
    }
  }
  return undefined;
}

/**
 * The node an in-line valve's body part should be coloured from, when the
 * valve has no node of its own: the neighbour its body was folded into (see
 * collapse-valves.ts). The scene model is built from the DESIGN, which still
 * has a body part for every valve, so this is how that part finds the fluid it
 * is actually sitting in rather than rendering uncoloured.
 */
function foldedValveNode(simState: SimulationState, nodeId: string): FlowNode | undefined {
  const valve = simState.components.valves.get(nodeId)
    ?? simState.components.checkValves?.get(nodeId);
  const host = valve?.bodyNodeId ? simState.flowNodes.get(valve.bodyNodeId) : undefined;
  if (!host || !valve!.bodyAtNozzle) return host;
  const line = simState.flowConnections.find(c => c.id === valve!.connectedFlowPath);
  if (!line) throw new Error(`[scene3d] valve '${nodeId}' names line '${valve!.connectedFlowPath}', which does not exist`);
  return nodeAtNozzle(host, line, nodeId);
}

/**
 * Where a water surface stands now: a pool's at its node's live level (its
 * design fill level while building) across the pool's depth; a terrain
 * water body's at the body's live surface (scripted seas rise and fall).
 */
function surfaceHeight(part: SurfacePart, comp: PlantComponent | undefined, nodeId: string, fluid: Fluid,
                       sim: SimulationState | null): number | undefined {
  if (part.levelRange) {
    const node = sim?.flowNodes.get(nodeId);
    const level = node ? nodePhaseLayers(node).froth : comp ? designLevel(comp, nodeId, fluid) : undefined;
    if (level === undefined) return undefined;
    return part.levelRange.bottom + level * (part.levelRange.top - part.levelRange.bottom);
  }
  if (part.waterBody) return sim?.surfaceWater?.bodies.get(part.waterBody)?.surface;
  return undefined;
}

/**
 * Liquid level (fraction of the height) a component shows while it is being
 * designed: its own fill level for its main node (what the 2.5D view draws
 * then), else what its display fluid's phase says. A building's fill level
 * is every room's: the factory starts them all at it.
 */
function designLevel(c: PlantComponent, nodeId: string, fluid: Fluid): number {
  const fill = (c as { fillLevel?: number }).fillLevel;
  if (fill !== undefined && (c.type === 'building' || nodeId === (c.simNodeId || c.id))) return fill;
  if (fluid.phase === 'liquid') return 1;
  if (fluid.phase === 'vapor') return 0;
  return getLiquidFraction({}, fluid, false);
}

/**
 * What a fluid is a mixture of, by the share of the space each part takes
 * up - what the 2.5D view speckles its cells with (renderZoneWithQuality,
 * renderNcgOverlay): liquid and vapour by void fraction, the vapour space by
 * partial pressure. Null for a single fluid, or for plain air, which is
 * drawn as one colour. `spaceOnly`: the vapour space alone (the liquid is
 * drawn as a level). `voidFraction`: the void of the layer being drawn, where
 * that is not the fluid's own mean.
 */
export function fluidMixture(fluid: Fluid, spaceOnly: boolean, voidFraction?: number): Array<{ color: RGB; fraction: number }> | null {
  const parts: Array<{ color: RGB; fraction: number }> = [];
  let space = 1;
  let steam = STEAM_COLOR;
  if (fluid.phase === 'liquid' && !spaceOnly) return null;
  if (fluid.phase === 'two-phase' && !spaceOnly) {
    const two = getTwoPhaseColors(fluid);
    space = voidFraction ?? two.quality;   // a volume fraction
    steam = two.vapor;
    parts.push({ color: two.liquid, fraction: 1 - space });
  }
  const gas = calculateNcgFraction(fluid);
  const viz = gas > 0.01 ? getNcgVisualization(fluid.ncg, fluid.temperature) : null;
  if (!viz) {
    if (parts.length === 0) return null;
    parts.push({ color: steam, fraction: space });
  } else {
    const steamShare = 1 - gas < STEAM_VISIBILITY_THRESHOLD ? 0 : 1 - gas;
    if (steamShare > 0) parts.push({ color: steam, fraction: space * steamShare });
    const species = viz.isAir ? [{ color: viz.blendedColor, fraction: 1 }] : viz.gasColors;
    const total = species.reduce((t, g) => t + g.fraction, 0);   // traces are left out of the list
    for (const g of species) parts.push({ color: g.color, fraction: space * (1 - steamShare) * g.fraction / total });
  }
  const seen = parts.filter(p => p.fraction > 1e-4);
  return seen.length > 1 ? seen : null;
}

/** The fluid at one end of a once-through boiler's tubes: that of the first or last length there is any of (2.5D: setPlenumFills). */
function endFluid(s: NonNullable<HeatExchangerComponent['tubeSections']>[number], end: 'inlet' | 'outlet'): Fluid {
  const there = s.fluids.filter((_, i) => s.lengthFracs[i] > 1e-3);
  if (there.length === 0) throw new Error(`[scene3d] tube lengths ${s.lengthFracs.join(', ')}: none of them has any`);
  return there[end === 'inlet' ? 0 : there.length - 1];
}

/** Give a part's colour the mixture's specks, each tinted as `tint` tints the fluid's own colour. */
function addMix(color: PartColor, mix: ReturnType<typeof fluidMixture>, tint: (css: string) => string = css => css): void {
  if (!mix) return;
  const total = mix.reduce((t, m) => t + m.fraction, 0);
  color.mix = mix.map(m => {
    const c = parseColor(tint(rgbToString(m.color)));
    return { r: c.r / 255, g: c.g / 255, b: c.b / 255, fraction: m.fraction / total };
  });
  for (const k of ['r', 'g', 'b'] as const) color[k] = color.mix.reduce((t, m) => t + m[k] * m.fraction, 0);
}

/** Concrete that a part shows the temperature of, when it is cold. */
const BARE_CONCRETE = '#8f8d86', BARE_STEEL = '#8c8478';

function toPartColor(css: string, glow: number): PartColor {
  const c = parseColor(css);
  return { r: c.r / 255, g: c.g / 255, b: c.b / 255, glow };
}

/**
 * A layer of froth with this share of steam in it. One with next to none (or
 * next to no water) is no mixture: that is the colour of what it is, not the
 * whole node's mean, which over a film of water is that of the space above.
 */
export function frothColor(fluid: Fluid, vapour: number): PartColor {
  const two = getTwoPhaseColors(fluid);
  const color = toPartColor(rgbToString(vapour < 0.5 ? two.liquid : two.vapor), 0);
  addMix(color, fluidMixture(fluid, false, vapour));
  return color;
}

/** Fuel pebbles at a temperature, K, wherever they are. */
export function pebbleColor(T: number): PartColor {
  return toPartColor(getFuelSurfaceColor(T, 'pebbles'), incandescentIntensity(T));
}

export function partColors(model: Scene3DModel, plantState: PlantState, simState: SimulationState | null): Map<string, PartColor> {
  const out = new Map<string, PartColor>();
  if (simState) tracker.update(simState);
  const flows = simState ? flowById(simState) : null;

  const drained = drainedPipes(model, plantState);

  for (const part of model.parts) {
    let src = part.color;
    if (!src) continue;
    // A defuel pipe is the colour of its pebbles while it is full of them, then of what takes their place
    const gas = part.shape === 'tube' && src.kind === 'fuel' ? drained.get(part.componentId!) : undefined;
    if (gas !== undefined) src = { kind: 'flowNode', nodeId: gas };
    const comp = part.componentId ? plantState.components.get(part.componentId) : undefined;

    if (src.kind === 'flowNode') {
      let fluid: Fluid | undefined;
      let level: number | undefined;   // clear liquid up to here
      let top: number | undefined;     // and froth on it up to here: the two-phase level
      let layers: PhaseLayers | undefined;
      // A once-through boiler's lengths, kept on the component by main.ts (syncOtsgTubeSections) for every view
      const section = simState && src.tubes ? (comp as HeatExchangerComponent | undefined)?.tubeSections?.[src.tubes.bundle] : undefined;
      if (simState) {
        const node = simState.flowNodes.get(src.nodeId) ?? foldedValveNode(simState, src.nodeId);
        if (!node) { warnMissing(`node:${src.nodeId}`, `part ${part.id}: no flow node '${src.nodeId}'`); continue; }
        fluid = nodeFluid(node);
        if (section && src.tubes!.end) fluid = endFluid(section, src.tubes!.end);
        if (part.showsLevel) ({ liquid: level, froth: top } = layers = nodePhaseLayers(node));
      } else {
        fluid = comp ? displayFluid(comp, src.nodeId) : undefined;
        if (!fluid) continue;
        if (part.showsLevel) level = top = designLevel(comp!, src.nodeId, fluid);
      }
      const liquidCss = () => getFluidColor({ ...fluid, phase: 'liquid', quality: 0 });
      if (part.shape === 'surface') {
        // A water surface is the liquid's colour (the space above it is the
        // sky), standing at the pool's live level or the water body's
        const color = toPartColor(liquidCss(), 0);
        const z = surfaceHeight(part, comp, src.nodeId, fluid, simState);
        if (z !== undefined) color.surfaceZ = z;
        const boiling = part.levelRange && simState?.flowNodes.get(src.nodeId);
        if (boiling) {
          const l = nodePhaseLayers(boiling), { bottom, top } = part.levelRange!;
          color.boil = { at: bottom + l.liquid * (top - bottom), below: l.liquidVoid ?? 0, above: l.frothVoid ?? 0 };
        }
        out.set(part.id, color);
        continue;
      }
      // A vessel holding a pool with a space above it shows the level, as the
      // 2.5D view stratifies it: liquid colour below, the space's own above
      const css = level === undefined ? getFluidColor(fluid)
        : level >= 1 ? liquidCss()
        : top! <= 0 ? getFluidColor(fluid)
        : getFluidColor({ ...fluid, phase: 'vapor', quality: 1 });
      const T = wallTemperature(comp, src.nodeId, simState);
      const color = T === undefined
        ? toPartColor(css, 0)
        : toPartColor(hotRunBody(css, COLORS.steel, T), incandescentIntensity(T));
      if (level === undefined || level < 1) {
        // Spray in the space over the level specks it (under half a percent there is nothing to see)
        const spray = layers !== undefined && (layers.spaceVoid ?? 1) < 0.995;
        addMix(color, fluidMixture(fluid, !spray && top !== undefined && top > 0, spray ? layers!.spaceVoid : undefined), T === undefined ? undefined : own => hotRunBody(own, COLORS.steel, T));
      }
      if (section && !src.tubes!.end) {
        const own = T === undefined ? undefined : (c: string) => hotRunBody(c, COLORS.steel, T);
        color.bands = [];
        let upTo = 0;
        section.fluids.forEach((f, i) => {
          if (!(section.lengthFracs[i] > 0)) return;   // no such length now (a flooded boiler has no superheat)
          upTo += section.lengthFracs[i];
          const css = getFluidColor(f);
          const band = toPartColor(own ? own(css) : css, 0);
          addMix(band, fluidMixture(f, false), own);
          color.bands!.push({ upTo, r: band.r, g: band.g, b: band.b, mix: band.mix });
        });
        const last = color.bands[color.bands.length - 1];
        if (!last || Math.abs(last.upTo - 1) > 1e-3) throw new Error(`[scene3d] ${part.id}: tube lengths add up to ${upTo}, not 1`);
        last.upTo = 1;
      }
      if (level !== undefined && level > 0 && level < 1) {
        const liq = parseColor(liquidCss());
        color.liquid = { fraction: level, r: liq.r / 255, g: liq.g / 255, b: liq.b / 255 };
        const down = layers?.liquidVoid ?? 0;
        if (down > 0.005) {
          const own = toPartColor(liquidCss(), 0);
          addMix(own, fluidMixture(fluid, false, down));
          color.liquid = { fraction: level, vapour: down, r: own.r, g: own.g, b: own.b, mix: own.mix };
        }
      }
      if (level !== undefined && top! > level) {
        const vapour = layers?.frothVoid ?? getTwoPhaseColors(fluid).quality;
        const froth = frothColor(fluid, vapour);
        color.froth = { from: level, to: top!, vapour, r: froth.r, g: froth.g, b: froth.b, mix: froth.mix };
      }
      out.set(part.id, color);
      continue;
    }

    if (src.kind === 'connection') {
      let fluid: Fluid | undefined;
      if (simState && flows) {
        const redirect = simState.collapsedConnections?.get(src.connectionId);
        const flow = flows.get(src.connectionId) ?? (redirect ? flows.get(redirect) : undefined);
        if (!flow) { warnMissing(`flow:${src.connectionId}`, `part ${part.id}: no flow connection '${src.connectionId}'`); continue; }
        const end = tracker.donorEnd(flow);
        const donor = simState.flowNodes.get(end === 'from' ? flow.fromNodeId : flow.toNodeId);
        if (!donor) { warnMissing(`donor:${flow.id}`, `part ${part.id}: flow connection ${flow.id} has no donor node`); continue; }
        fluid = lineFluid(flow, donor, end);
      } else {
        // Construction mode: the from component's own fluid (canvas.ts getConnectionFluid)
        const key = part.connectionKey;
        const fromId = key ? key.slice(0, key.indexOf(':')) : undefined;
        fluid = fromId ? plantState.components.get(fromId)?.fluid : undefined;
        if (!fluid) continue;
      }
      const color = toPartColor(getFluidColor(fluid), 0);
      addMix(color, fluidMixture(fluid, false));
      out.set(part.id, color);
      continue;
    }

    if (src.kind === 'ice') {
      const left = iceLeftFractions(plantState.components.get(src.componentId) as IceCondenserComponent);
      out.set(part.id, toPartColor(rgbToString(iceBasketColor(left[left.length === 1 ? 0 : src.level])), 0));
      continue;
    }

    if (src.kind === 'solidNode') {
      const K = simState?.thermalNodes.get(src.nodeId)?.temperature;
      const c = hotColor(part.material === 'concrete' ? BARE_CONCRETE : BARE_STEEL, K);
      out.set(part.id, toPartColor(c, K === undefined ? 0 : incandescentIntensity(K)));
      continue;
    }

    // Fuel
    const fuelComp = plantState.components.get(src.componentId);
    const T = fuelTemperature(fuelComp, src.componentId, plantState, simState, src.at);
    if (T === undefined) {
      if (simState) warnMissing(`fuel:${src.componentId}`, `part ${part.id}: no fuel temperature for ${src.componentId}`);
      continue;
    }
    if (fuelComp?.type === 'pool' && !(part.shape === 'solids' && part.fill)) {
      const c = poolRackColor(T);
      out.set(part.id, { r: c.r / 255, g: c.g / 255, b: c.b / 255, glow: incandescentIntensity(T) });
    } else {
      // Drawn as rods or pebbles, the fuel shows its cladding or graphite, not a dark block
      const fill = part.shape === 'cylinder' ? part.fill : part.shape === 'solids' ? part.fill?.fill : undefined;
      // (the only pipe coloured by fuel is a defuel chute, full of pebbles)
      const css = fill || part.shape === 'tube' ? getFuelSurfaceColor(T, !fill || fill.kind === 'pebbles' ? 'pebbles' : 'rods') : getFuelColor(T);
      const color = toPartColor(css, incandescentIntensity(T));
      // What of it has melted away is not there to see
      const left = fuelComp?.type === 'pool' && src.at !== undefined ? (fuelComp as PoolComponent).rackSectionLeft : undefined;
      if (left) color.left = left[Math.min(left.length - 1, Math.floor(src.at! * left.length))];
      out.set(part.id, color);
    }
  }
  return out;
}
