/**
 * Which liquid each part of a plant is built to hold (`fluid.coolant`, and for
 * a heat exchanger one on each side), and the rule that a circuit has one.
 * The factory refuses a plant that breaks it; the builder asks first.
 */
import type { Connection, Fluid, PlantComponent, PlantState, ReactorVesselComponent } from '../types';
import { coolantById, WATER } from './coolant';

/** What can be filled with something other than water. */
const PLAIN_COOLANT_TYPES = ['tank', 'pipe', 'pump', 'valve', 'heatExchanger', 'reactorVessel', 'coreBarrel'];

export type HxSide = 'tube' | 'shell';

/** The fluid behind a component's port: its own, or for an exchanger that of
 *  the side the port is on. (`tubeFluid` and `shellFluid`, where a file has
 *  them, are what the factory reads.) */
export function portFluid(component: PlantComponent, portId: string): Fluid | undefined {
  if (component.type !== 'heatExchanger') return component.fluid;
  const hx = component as any;
  return portId.includes('tube') ? hx.tubeFluid ?? hx.primaryFluid : hx.shellFluid ?? hx.secondaryFluid;
}

/** The liquid there; undefined for water. */
export function portCoolant(component: PlantComponent, portId: string): string | undefined {
  const id = portFluid(component, portId)?.coolant;
  return coolantById(id) === WATER ? undefined : id;
}

/** What a current can be put through. */
const METALS = ['lead', 'lead-bismuth', 'sodium', 'nak'];

/** Why rods so clad cannot stand in that liquid, or null if they can. (Sodium
 *  takes the oxygen out of zircaloy's skin and hydrides it: steel is what has been used.) */
export function amongRods(coolant: string, clad: string | undefined): string | null {
  if (!METALS.includes(coolant)) return 'among fuel rods it has to be water or a liquid metal';
  return clad === 'stainless-steel' ? null : `zircaloy does not last in hot ${coolantById(coolant).name}, so rods in it need steel cladding`;
}

/** Why this component cannot hold that liquid, or null if it can. */
export function cannotHold(c: PlantComponent, coolant: string, plant: PlantState, port = ''): string | null {
  if (c.type === 'pump' && c.pumpType === 'electromagnetic' && !METALS.includes(coolant)) {
    return `'${c.id}' (${c.label || c.type}) cannot pump ${coolantById(coolant).name}: an electromagnetic pump drives a current through a liquid metal`;
  }
  if (coolantById(coolant) === WATER) return null;
  const who = `'${c.id}' (${c.label || c.type}) cannot hold ${coolantById(coolant).name}`;
  if (!PLAIN_COOLANT_TYPES.includes(c.type)) return `${who}: a ${c.type} is only modelled with water or gas`;
  if (c.type === 'heatExchanger' && c.tubeModel === 'moving-boundary' && !port.includes('shell')) {
    return `${who} in its tubes: a once-through boiler has water in there, and the other liquid outside`;
  }
  if (c.type === 'tank' && c.twoRegions) return `${who} with separate steam and water temperatures: that is a model of water`;
  const core = (c.type === 'reactorVessel' ? plant.components.get((c as ReactorVesselComponent).coreBarrelId!) : c) as
    { fuelRodCount?: number; fuelForm?: string; cladMaterial?: string } | undefined;
  if ((c.type === 'reactorVessel' || c.type === 'coreBarrel') && (core?.fuelRodCount ?? 0) > 0) {
    if (core!.fuelForm !== 'pebbles') {
      const no = amongRods(coolant, core!.cladMaterial);
      return no && `${who}: ${no}`;
    }
    // (Nitrate burns hot graphite; what metal does between pebbles is not modelled)
    if (coolant !== 'flibe') return `${who}: among pebbles it has to be FLiBe`;
  }
  if (c.type === 'coreBarrel') return null;   // (it stands in its vessel, which is joined to it)
  const around = c.containedBy ? plant.components.get(c.containedBy) : undefined;
  // (a pool-type reactor has its pumps and exchangers in its vessel, in the same liquid; what is in an exchanger's tubes is its own affair)
  const pooled = around && ['tank', 'reactorVessel'].includes(around.type) && portCoolant(around, '') === (c.type === 'heatExchanger' ? portCoolant(c, 'shell') : coolant);
  if (around && around.type !== 'building' && !pooled && c.type !== 'pipe') {
    return `${who} inside '${around.id}': only a building, or a tank or vessel of the same liquid, can have it standing in it`;
  }
  return null;
}

/** Why these two cannot be joined, or null if they can. */
export function liquidsClash(from: PlantComponent, fromPortId: string, to: PlantComponent, toPortId: string): string | null {
  const a = portCoolant(from, fromPortId), b = portCoolant(to, toPortId);
  return a === b ? null : `'${from.id}' holds ${coolantById(a).name} and '${to.id}', joined to it, ${coolantById(b).name}. ` +
    `A circuit has one liquid; two meet only through the tubes of a heat exchanger.`;
}

/** Stops on a plant whose liquids are where they cannot be. */
export function checkCoolants(plant: PlantState): void {
  for (const c of plant.components.values()) {
    for (const side of c.type === 'heatExchanger' ? ['tube', 'shell'] : ['']) {
      const held = portCoolant(c, side), no = (held || c.type === 'pump') && cannotHold(c, held ?? 'water', plant, side);
      if (no) throw new Error(`[Factory] ${no}`);
    }
  }
  for (const conn of plant.connections) {
    const from = plant.components.get(conn.fromComponentId), to = plant.components.get(conn.toComponentId);
    const no = from && to && liquidsClash(from, conn.fromPortId, to, conn.toPortId);
    if (no) throw new Error(`[Factory] ${no}`);
  }
}

/** Everything piped to this component (to this side of it), itself included. */
function circuit(plant: PlantState, start: PlantComponent, side: HxSide | undefined): { component: PlantComponent; port: string }[] {
  const key = (c: PlantComponent, port: string): string => c.type !== 'heatExchanger' ? c.id : `${c.id}|${port.includes('tube')}`;
  const found = new Map([[key(start, side ?? ''), { component: start, port: side ?? '' }]]);
  const ends = (c: Connection): [string, string][] => [[c.fromComponentId, c.fromPortId], [c.toComponentId, c.toPortId]];
  for (const at of found.values()) {     // (a Map hands over what is added while it is walked)
    for (const conn of plant.connections) {
      const both = ends(conn).map(([id, port]) => ({ component: plant.components.get(id), port }));
      if (!both[0].component || !both[1].component) continue;
      const [a, b] = both as { component: PlantComponent; port: string }[];
      for (const [here, there] of [[a, b], [b, a]]) {
        if (key(here.component, here.port) === key(at.component, at.port) && !found.has(key(there.component, there.port))) {
          found.set(key(there.component, there.port), there);
        }
      }
    }
  }
  return [...found.values()];
}

/** K and Pa a part is filled at when its liquid is changed and nothing else
 *  is said: clear of freezing, under a little gas. Water, cold. */
export function startingConditions(coolant: string): { temperature: number; pressure: number } {
  const c = coolantById(coolant);
  return c === WATER ? { temperature: 300, pressure: 1e6 }
    : { temperature: 273.15 + Math.round((c.freezes - 273.15 + 100) / 10) * 10, pressure: 3e5 };
}

/** Whether the model has this liquid at this temperature, K. */
export function liquidAtTemperature(coolant: string, T: number): boolean {
  const c = coolantById(coolant);
  return T > c.freezes && T < c.criticalTemperature;
}

/** Name the liquid in one fluid, leaving it somewhere that liquid exists. */
export function fillWith(fluid: Fluid, coolant: string): void {
  const was = fluid.coolant ?? 'water';
  if (was === coolant) return;
  if (coolantById(coolant) === WATER) delete fluid.coolant; else fluid.coolant = coolant;
  if (!liquidAtTemperature(coolant, fluid.temperature)) Object.assign(fluid, startingConditions(coolant));
}

/**
 * Change the liquid of a whole circuit, from one part of it. The rest of the
 * circuit takes that part's temperature and pressure: what it had belonged to
 * the other liquid. Returns why not, having changed nothing, where some part
 * of the circuit cannot hold it.
 */
export function refillCircuit(plant: PlantState, start: PlantComponent, side: HxSide | undefined, coolant: string): string | null {
  const parts = circuit(plant, start, side);
  for (const p of parts) {
    const no = cannotHold(p.component, coolant, plant, p.port);
    if (no) return `${no}, and it is on the same circuit`;
  }
  const first = portFluid(start, side ?? '');
  if (!first) return `'${start.id}' has no fluid to change`;
  fillWith(first, coolant);
  for (const p of parts) {
    const f = portFluid(p.component, p.port);
    if (!f) continue;
    fillWith(f, coolant);
    f.temperature = first.temperature;
    f.pressure = first.pressure;
  }
  return null;
}
