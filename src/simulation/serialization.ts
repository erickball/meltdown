/**
 * Save/restore a RUNNING simulation as plain JSON.
 *
 * SimulationState is Map-heavy but otherwise nearly plain data: no object
 * cycles (nodes reference each other by string id), and no live RNG (the
 * burst randomness is drawn at creation and stored in BurstState). So a
 * faithful snapshot is cloneSimulationState() with every Map spelled as an
 * entries array — and restore is the inverse. The exceptions are the values
 * JSON cannot hold, which are derived again on the way in: the ground model's
 * typed arrays and infinite spill heights, and a bus's infinite rating (see
 * restoreDerivedState). scripts/test-save-standing-water.ts compares whole
 * states field by field, so a new one missed here fails there.
 *
 * The snapshot must travel WITH the plant design that produced it: loading
 * rebuilds the solver/operators from the design, then swaps this state in.
 */

import { hxMigrateTubeCount } from './hx-bundles';
import { aerosolMass, hasParticles, seedAerosolCount } from './aerosol';
import { boothProgressAt, coreInventory, FP_SPECIES, type FpMoles } from './fission-products';
import { NOBLE_MOL_PER_W } from './release-log';
import {
  ALL_GAS_SPECIES, cloneGasComposition, emptyGasComposition, FP_CLASSES, type GasComposition,
} from './gas-properties';
import { migrateBuildingWall } from './wall-sizing';
import { SimulationState, type ThermalNode } from './types';
import type { PlantState, PlantComponent } from '../types';
import { cloneSimulationState } from './solver';
import {
  DECAY_HEAT_GROUPS, LEGACY_DECAY_HEAT_GROUPS_V1, LEGACY_DECAY_HEAT_GROUPS_V2,
  migrateDecayHeatPools,
} from './operators/neutronics';
import { DEFAULT_TRISO_KERNEL } from './triso';
import { buildTerrainModel, type TerrainModel } from './terrain';
import {
  createSurfaceWaterState, type SurfaceWaterState, type WaterBodyState,
} from './operators/surface-water';

export const SIM_STATE_VERSION = 1;

export function serializeSimulationState(state: SimulationState): unknown {
  // Deep-clone first so we serialize a detached snapshot (cloneSimulationState
  // already walks every nested mutable object).
  const s = cloneSimulationState(state);
  return {
    version: SIM_STATE_VERSION,
    ...s,
    thermalNodes: Array.from(s.thermalNodes.entries()),
    flowNodes: Array.from(s.flowNodes.entries()),
    components: {
      pumps: Array.from(s.components.pumps.entries()),
      valves: Array.from(s.components.valves.entries()),
      checkValves: Array.from(s.components.checkValves.entries()),
      controllers: Array.from(s.components.controllers.entries()),
      trips: s.components.trips && Array.from(s.components.trips.entries()),
    },
    energyDiagnostics: s.energyDiagnostics
      ? {
          ...s.energyDiagnostics,
          heatTransferRates: Array.from(s.energyDiagnostics.heatTransferRates.entries()),
        }
      : undefined,
    liquidBasePressures: s.liquidBasePressures
      ? Array.from(s.liquidBasePressures.entries())
      : undefined,
    burstStates: s.burstStates ? Array.from(s.burstStates.entries()) : undefined,
    releaseLog: s.releaseLog ? { ...s.releaseLog, open: Array.from(s.releaseLog.open.entries()) } : undefined,
    collapsedConnections: s.collapsedConnections
      ? Array.from(s.collapsedConnections.entries())
      : undefined,
    // The ground model is derived from its spec, and holds typed arrays and
    // infinities that JSON would mangle: only the spec travels
    terrain: s.terrain ? { spec: s.terrain.spec } : undefined,
    spills: s.spills ? Array.from(s.spills.entries()) : undefined,
    surfaceWater: s.surfaceWater
      ? {
          volumes: Array.from(s.surfaceWater.volumes.entries()),
          bodies: Array.from(s.surfaceWater.bodies.entries()),
        }
      : undefined,
    // transient, consumed each step - not worth persisting
    pendingEvents: undefined,
    scenario: s.scenario ? { events: s.scenario.events, fired: s.scenario.fired } : undefined,
  };
}

/**
 * TRISO fuel saved before the kernel was a choice does not say what it is. A
 * design that does not say is UO2 (triso.ts), so its saved state is too. The
 * life already consumed is kept as saved. Returns the nodes it labelled.
 */
export function labelTrisoKernels(state: SimulationState): string[] {
  const labelled: string[] = [];
  for (const [id, node] of state.thermalNodes) {
    const fp = node.fissionProducts;
    if (fp?.trisoDefectFraction !== undefined && fp.trisoKernel === undefined) {
      fp.trisoKernel = DEFAULT_TRISO_KERNEL;
      labelled.push(id);
    }
  }
  return labelled;
}

/**
 * Rebuild the parts of a state that are derived from the design and that JSON
 * cannot carry, for a state that has been through JSON by either route (this
 * file's serialize pair, or the Map-aware replacer/reviver).
 *
 *  - The ground model holds Int32Array/Float64Array columns, which JSON turns
 *    into objects with no length, and an infinite spill height, which it turns
 *    into null. Read back like that, a puddle has no surface, never soaks
 *    away, and overflows a basin that seems to hold nothing.
 *  - A bus has no rating of its own (Infinity), which JSON turns into null.
 *
 * Pass the same `models` for a batch of states of one plant and they share
 * one ground model, as live states do (it is never mutated).
 */
export function restoreDerivedState(
  state: SimulationState, models: Map<string, TerrainModel> = new Map()
): void {
  if (state.terrain) {
    const spec = state.terrain.spec;
    if (!spec) throw new Error('[Serialization] Saved state has terrain but no height field to rebuild it from');
    const key = JSON.stringify(spec);
    let model = models.get(key);
    if (!model) {
      model = buildTerrainModel(spec);
      models.set(key, model);
    }
    state.terrain = model;
  }
  for (const e of Object.values(state.electrical?.elements ?? {})) {
    if (e.kind === 'bus') e.ratingW = Infinity;
  }
  // A gas composition saved before a species existed has no entry for it, and
  // `undefined` in arithmetic is NaN, not zero: the first thing that scales
  // that node's gas poisons it (vessel-layers caught it as "gas AeroN NaN").
  // Every composition in the state therefore comes back through
  // cloneGasComposition, which spells out the species the save is missing.
  for (const node of state.flowNodes.values()) {
    if (node.fluid.ncg) node.fluid.ncg = splitLegacyCsI(cloneGasComposition(node.fluid.ncg));
    for (const region of [node.layers?.upper, node.layers?.at.lower, node.layers?.at.upper]) {
      if (region?.gas) region.gas = splitLegacyCsI(cloneGasComposition(region.gas));
    }
    for (const half of [node.layers?.both?.lower, node.layers?.both?.upper]) {
      if (half?.fluid.ncg) half.fluid.ncg = splitLegacyCsI(cloneGasComposition(half.fluid.ncg));
    }
    // Plate-out was one number, of the same lumped species (FlowNode.deposited)
    const legacyDeposited = (node as unknown as Record<string, number>).depositedCsI;
    if (legacyDeposited !== undefined) {
      delete (node as unknown as Record<string, unknown>).depositedCsI;
      if (legacyDeposited > 0) {
        node.deposited = node.deposited ?? emptyGasComposition();
        node.deposited.Cs += legacyDeposited;
        node.deposited.I += legacyDeposited;
      }
    }
    if (node.deposited) node.deposited = splitLegacyCsI(cloneGasComposition(node.deposited));
  }
  if (state.environmentalRelease) {
    state.environmentalRelease = splitLegacyCsI(cloneGasComposition(state.environmentalRelease));
  }
  for (const node of state.thermalNodes.values()) migrateFuelInventory(node);
  migrateReleaseLog(state.releaseLog);
}

/**
 * Saves from before the fuel held a class each carry two numbers: moles of
 * noble gas and moles of a lumped volatile. What can be recovered from them is
 * the RELEASE FRACTION - how much of each pool had left the fuel - and the
 * core's rated power, because the noble gas inventory per watt has not changed.
 * Both are recovered, and the rest of the inventory is rebuilt from the
 * per-class table at that power: a reloaded accident picks up with the same
 * share of its caesium gone, and with the tellurium, barium and the rest it
 * would have had if the classes had existed when it was saved. Those classes
 * come back UNRELEASED, which for everything but the halogens and alkali
 * metals is nearly true at any release fraction the old model could reach.
 *
 * Grain diffusion is put where the volatile release fraction says it has got
 * to, so the curve carries on from what the save has already let go of rather
 * than starting again.
 */
function migrateFuelInventory(node: ThermalNode): void {
  const fp = node.fissionProducts as
    | (ThermalNode['fissionProducts'] & {
      nobleGas?: number; volatile?: number; initialNobleGas?: number; initialVolatile?: number;
    })
    | undefined;
  if (!fp || fp.nobleGas === undefined) return;
  const noble = fp.nobleGas, volatile = fp.volatile ?? 0;
  const noble0 = fp.initialNobleGas ?? noble, volatile0 = fp.initialVolatile ?? volatile;
  delete fp.nobleGas; delete fp.volatile; delete fp.initialNobleGas; delete fp.initialVolatile;
  const watts = noble0 / NOBLE_MOL_PER_W;
  const initial = coreInventory(watts);
  const leftNoble = noble0 > 0 ? Math.max(0, Math.min(1, noble / noble0)) : 1;
  const leftVolatile = volatile0 > 0 ? Math.max(0, Math.min(1, volatile / volatile0)) : 1;
  const inventory: FpMoles = {};
  for (const sp of FP_SPECIES) {
    inventory[sp] = (initial[sp] ?? 0) * (sp === 'Xe' ? leftNoble : leftVolatile);
  }
  fp.inventory = inventory;
  // A spilled heap shell was saved with no initial inventory of its own and
  // must keep none: it draws on the core's (FissionProductReleaseOperator).
  if (fp.initialNobleGas !== undefined || noble0 > 0) fp.initial = initial;
  if (watts <= 0) { fp.inventory = {}; delete fp.initial; }
  fp.booth = boothProgressAt(1 - leftVolatile);
}

/**
 * The release log saved per source the moles of noble gas and of lumped
 * volatile it started with, and per bin how much of each had gone. Both become
 * per-class books, by the same reading as the fuel above: the noble gas as it
 * was, the volatile share applied to the classes of the new table.
 */
function migrateReleaseLog(log: SimulationState['releaseLog']): void {
  if (!log) return;
  const sources = log.sources as unknown as Array<{
    coolingAge: number | null; initial?: FpMoles;
    initialNoble?: number; initialVolatile?: number;
  }>;
  const scale: number[] = [];
  for (const s of sources) {
    if (s.initial !== undefined || s.initialNoble === undefined) { scale.push(1); continue; }
    const watts = s.initialNoble / NOBLE_MOL_PER_W;
    s.initial = coreInventory(watts);
    scale.push(s.initialVolatile && s.initialVolatile > 0 ? 1 / s.initialVolatile : 0);
    delete s.initialNoble; delete s.initialVolatile;
  }
  for (const bin of log.history as unknown as Array<{
    gone?: Record<string, number[]>; noble?: number[]; volatile?: number[];
  }>) {
    if (bin.gone !== undefined || bin.noble === undefined) continue;
    const gone: Record<string, number[]> = { Xe: bin.noble };
    // What had gone of each class, read as the same FRACTION of the class that
    // had gone of the lumped volatile pool.
    for (const sp of FP_CLASSES) {
      gone[sp] = (bin.volatile ?? []).map((v, k) => {
        const source = sources[k];
        return v * (scale[k] ?? 0) * (source?.initial?.[sp] ?? 0);
      });
    }
    bin.gone = gone;
    delete bin.noble; delete bin.volatile;
  }
}

/**
 * Saves from before the fission products were split into classes carry one
 * lumped species, CsI, for every volatile the fuel had let go. A mole of it
 * was a mole of caesium iodide, so it comes back as a mole of the caesium
 * class and a mole of the iodine class - the same mass, in the two classes
 * the lump was named after. What it cannot recover is what the other classes
 * (Te, Ba/Sr, the noble metals) would have held: nothing released them then,
 * so they are empty, and a reloaded accident under-reports them exactly as
 * the run that saved it did.
 */
function splitLegacyCsI(comp: GasComposition): GasComposition {
  const loose = comp as unknown as Record<string, number | undefined>;
  const csi = loose.CsI;
  if (csi === undefined) return comp;
  delete loose.CsI;
  if (csi > 0) { comp.Cs += csi; comp.I += csi; }
  return comp;
}

/**
 * Read the water on the ground back. Saves made before 2026-12-24 wrote both
 * Maps as {}, so what was standing is not in the file. Such a save still
 * opens, on dry ground with each water body at its design level, and says so
 * through `onLoss`: the caller must put that in front of whoever loaded it.
 */
function restoreSurfaceWater(
  saved: { volumes?: unknown; bodies?: unknown },
  terrain: TerrainModel | undefined,
  time: number,
  onLoss: (message: string) => void
): SurfaceWaterState {
  const { volumes, bodies } = saved;
  if (Array.isArray(volumes) && Array.isArray(bodies)) {
    return {
      volumes: new Map(volumes as Array<[number, number]>),
      bodies: new Map(bodies as Array<[string, WaterBodyState]>),
    };
  }
  const isEmptyObject = (v: unknown): boolean =>
    v !== null && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0;
  if (!isEmptyObject(volumes) || !isEmptyObject(bodies)) {
    throw new Error('[Serialization] Saved surface water is in no format this build knows - refusing to guess at it.');
  }
  if (!terrain) throw new Error('[Serialization] Saved state has surface water but no terrain for it to stand on');
  const fresh = createSurfaceWaterState(terrain);
  const names = Array.from(fresh.bodies.keys());
  onLoss(
    `This save (t=${time.toFixed(0)} s) is from a build that did not store the water on the ground. ` +
    'Any puddles or flooding it had are lost: the ground starts dry' +
    (names.length > 0
      ? `, and ${names.join(', ')} ${names.length > 1 ? 'are' : 'is'} back at the design level (any surge under way is gone).`
      : '.'));
  return fresh;
}

/**
 * @param onLoss told, in words fit for the user, when the save is missing
 *   something that cannot be recovered. Logs an error unless overridden.
 */
export function deserializeSimulationState(
  data: Record<string, unknown>,
  onLoss: (message: string) => void = message => console.error(`[Serialization] ${message}`)
): SimulationState {
  const version = data.version;
  if (version !== SIM_STATE_VERSION) {
    throw new Error(
      `Saved simulation state has version ${String(version)}; this build reads version ${SIM_STATE_VERSION}. ` +
      'Refusing to guess at a migration - re-save the simulation with the current build.'
    );
  }
  const d = data as Record<string, any>;
  const state = {
    ...d,
    thermalNodes: new Map(d.thermalNodes),
    flowNodes: new Map(d.flowNodes),
    components: {
      pumps: new Map(d.components.pumps),
      valves: new Map(d.components.valves),
      checkValves: new Map(d.components.checkValves),
      controllers: new Map(d.components.controllers),
      ...(d.components.trips ? { trips: new Map(d.components.trips) } : {}),
    },
    energyDiagnostics: d.energyDiagnostics
      ? {
          ...d.energyDiagnostics,
          heatTransferRates: new Map(d.energyDiagnostics.heatTransferRates),
        }
      : undefined,
    liquidBasePressures: d.liquidBasePressures ? new Map(d.liquidBasePressures) : undefined,
    burstStates: d.burstStates ? new Map(d.burstStates) : undefined,
    releaseLog: d.releaseLog ? { ...d.releaseLog, open: new Map(d.releaseLog.open) } : undefined,
    collapsedConnections: d.collapsedConnections ? new Map(d.collapsedConnections) : undefined,
    pendingEvents: [],
    scenario: d.scenario ? { events: (d.scenario as any).events, fired: (d.scenario as any).fired } : undefined,
  } as unknown as SimulationState;
  delete (state as unknown as Record<string, unknown>).version;

  restoreDerivedState(state);
  // Saves from before floor slabs had weight do not say what theirs weigh
  const weightless = Array.from(state.burstStates?.values() ?? [])
    .flatMap(b => b.neighbourFaces ?? []).filter(f => f.ownWeight === undefined);
  if (weightless.length > 0) {
    for (const f of weightless) f.ownWeight = 0;
    onLoss(
      `This save (t=${state.time.toFixed(0)} s) is from a build that did not count the weight of floor slabs. ` +
      'Until the plant is rebuilt, its slabs fail as if they weighed nothing: too easily upward, not easily enough downward.');
  }
  // Saves from before the aerosol had a size carry its mass and no count of
  // particles (gas-properties.ts, AeroN). Reading it as freshly released
  // aerosol is the one assumption available: at the source size the cloud is
  // as fine, and as slow to settle, as this model ever makes it, so what was
  // in the air stays in the air a while longer than it should.
  const sizeless = Array.from(state.flowNodes.values())
    .filter(n => n.fluid.ncg && aerosolMass(n.fluid.ncg) > 0 && !hasParticles(n.fluid.ncg));
  if (sizeless.length > 0) {
    for (const n of sizeless) seedAerosolCount(n.fluid.ncg!);
    onLoss(
      `This save (t=${state.time.toFixed(0)} s) is from a build that did not track how big its ` +
      `aerosol particles are. The aerosol airborne in ${sizeless.length} space(s) is taken to be ` +
      `as fine as freshly released aerosol, so it settles out more slowly than it would have.`);
  }

  if (d.spills) state.spills = new Map(d.spills);
  if (d.surfaceWater) {
    state.surfaceWater = restoreSurfaceWater(d.surfaceWater, state.terrain, state.time, onLoss);
  }

  // Decay-heat groups grew from 4 to 8 (long-lived groups for day-scale
  // accidents) to 10 (ANS-5.1). A save from an older build is known by its
  // number of pools and migrated explicitly - the pools' meaning is known, see
  // migrateDecayHeatPools - and anything else is left for the neutronics
  // operator to reject loudly.
  const pools = state.neutronics?.decayHeatPools;
  const savedGroups = [LEGACY_DECAY_HEAT_GROUPS_V1, LEGACY_DECAY_HEAT_GROUPS_V2]
    .find(set => set.length === pools?.length);
  if (pools && savedGroups) {
    state.neutronics.decayHeatPools = migrateDecayHeatPools(pools, savedGroups);
    console.warn(
      `[Serialization] Migrated ${pools.length} decay-heat pools to the ${DECAY_HEAT_GROUPS.length}-group ` +
      `set (each from the saved power average nearest its time constant).`);
  }

  const unlabelled = labelTrisoKernels(state);
  if (unlabelled.length > 0) {
    console.warn(
      `[Serialization] TRISO fuel saved without a kernel material is taken as ` +
      `${DEFAULT_TRISO_KERNEL}: ${unlabelled.join(', ')}.`);
  }
  return state;
}

// ---------------------------------------------------------------------------
// Plant design + generic Map-aware JSON
//
// A running-sim snapshot only means something next to the design that built
// it, so both the in-app save and Jack's bug-report bundle carry the design
// in this one shape (component entries, connections, optional scenario and
// terrain).
// ---------------------------------------------------------------------------

/** The plant design as plain JSON: what a save file / preset / import holds. */
export function serializePlantDesign(plant: PlantState): Record<string, unknown> {
  // A DEEP copy, not a view. The history keeps one of these per epoch and
  // restores it when the player rewinds past an edit; a design that shared
  // its component objects with the live plant would be rewritten by every
  // later edit - the supply yard's `stock` is mutated in place on each
  // placement, so "back to t=0" used to put back a warehouse that had
  // already been emptied.
  return JSON.parse(JSON.stringify({
    components: Array.from(plant.components.entries()),
    connections: plant.connections,
    ...(plant.scenario ? { scenario: plant.scenario } : {}),
    ...(plant.terrain ? { terrain: plant.terrain } : {}),
    ...(plant.electrical ? { electrical: plant.electrical } : {}),
    ...(plant.ambient ? { ambient: plant.ambient } : {}),
    ...(plant.consequences ? { consequences: plant.consequences } : {}),
  }));
}

/** Inverse of serializePlantDesign (a fresh PlantState; nothing shared). */
/**
 * Put in the gases a saved design does not name. Its fluids list every gas
 * there was when it was saved, and one added since reads as undefined: the
 * colour of a tank with it is NaN, which stopped the 3D view altogether.
 */
export function completeGases(component: PlantComponent): void {
  for (const fluid of Object.values(component) as Array<{ ncg?: GasComposition } | null | undefined>) {
    if (!fluid || typeof fluid !== 'object' || !fluid.ncg) continue;
    for (const gas of ALL_GAS_SPECIES) fluid.ncg[gas] ??= 0;
  }
}

export function deserializePlantDesign(input: Record<string, unknown>): PlantState {
  if (!Array.isArray(input.components)) {
    throw new Error('[serialization] Plant design has no components array');
  }
  // Copy on the way out too: the caller installs these objects as the live
  // plant, and the history's epoch must not follow the plant's later edits
  const data = JSON.parse(JSON.stringify(input)) as Record<string, unknown>;
  const plant = {
    components: new Map(data.components as Array<[string, PlantComponent]>),
    connections: Array.isArray(data.connections) ? data.connections : [],
  } as unknown as PlantState;
  for (const component of plant.components.values()) {
    completeGases(component);
    if (component.type === 'heatExchanger') hxMigrateTubeCount(component as any);
    if (component.type === 'building') migrateBuildingWall(component);
  }
  if (data.scenario) plant.scenario = data.scenario as PlantState['scenario'];
  if (data.terrain) plant.terrain = data.terrain as PlantState['terrain'];
  if (data.electrical) plant.electrical = data.electrical as PlantState['electrical'];
  if (data.ambient) plant.ambient = data.ambient as PlantState['ambient'];
  if (data.consequences) plant.consequences = data.consequences as PlantState['consequences'];
  return plant;
}

/**
 * JSON replacer/reviver pair that spells every Map as {"__map": [entries]}.
 * Lets a whole nest of sim states, history snapshots and solver contexts be
 * stringified in one pass without cloning each state first (the history's
 * snapshots are already detached copies, and JSON.stringify never mutates).
 * The revived object has real Maps back, so there is no per-field conversion
 * list to keep in sync with SimulationState; a sim state that went through
 * this pair needs only restoreDerivedState before it is used.
 */
export function mapAwareReplacer(this: unknown, _key: string, value: unknown): unknown {
  if (value instanceof Map) return { __map: Array.from(value.entries()) };
  return value;
}

export function mapAwareReviver(_key: string, value: unknown): unknown {
  if (
    value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Array.isArray((value as { __map?: unknown }).__map) &&
    Object.keys(value as object).length === 1
  ) {
    return new Map((value as { __map: Array<[unknown, unknown]> }).__map);
  }
  return value;
}
