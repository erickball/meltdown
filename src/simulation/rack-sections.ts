/**
 * A spent-fuel rack is modelled as sections one above the other, each with
 * pellets and cladding of its own: with the water part-way down, the bottom of
 * the rods boils and the top overheats. What the rest of the program wants to
 * know about the rack as a whole is worked out here.
 */
import type { SimulationState, ThermalNode } from './types';

/** Half a metre or so each, for fuel of the usual length. */
export const RACK_SECTIONS = 8;

/** Node ids of section k (0 = bottom). */
export const rackPelletsId = (poolId: string, k: number): string => `${poolId}-pellets-${k + 1}`;
export const rackCladId = (poolId: string, k: number): string => `${poolId}-clad-${k + 1}`;

/** The inside faces of the pool's walls over the fuel and of its cover (pool-structure.ts).
 *  Not `<id>-wall`: that is the metal holding a component's pressure, and burst-operator.ts lets it tear when it is hot. */
export const poolWallId = (poolId: string): string => `${poolId}-upper-walls`;
export const poolCoverId = (poolId: string): string => `${poolId}-cover`;

export interface RackSections { pellets: ThermalNode[]; clad: ThermalNode[] }

/** The rack's sections, bottom first; null where the plant has no such rack.
 *  A state saved before racks had sections has the one lumped pair. */
export function rackSections(state: SimulationState, poolId: string): RackSections | null {
  const get = (id: string): ThermalNode | undefined => state.thermalNodes.get(id);
  const lumped = { pellets: get(`${poolId}-pellets`), clad: get(`${poolId}-clad`) };
  if (lumped.pellets && lumped.clad) return { pellets: [lumped.pellets], clad: [lumped.clad] };
  const out: RackSections = { pellets: [], clad: [] };
  for (let k = 0; ; k++) {
    const p = get(rackPelletsId(poolId, k)), c = get(rackCladId(poolId, k));
    if (!p && !c) break;
    if (!p || !c) throw new Error(`[Rack] ${poolId}: section ${k + 1} has only ${p ? 'pellets' : 'cladding'}.`);
    out.pellets.push(p);
    out.clad.push(c);
  }
  return out.clad.length > 0 ? out : null;
}

/** Share of each section's fuel and cladding still standing, bottom first. */
export function sectionsLeft(rack: RackSections): number[] {
  return rack.pellets.map((p, k) => {
    const c = rack.clad[k];
    return (p.mass + c.mass) / ((p.initialMass ?? p.mass) + (c.initialMass ?? c.mass));
  });
}

export const hottest = (nodes: ThermalNode[]): number => Math.max(...nodes.map(n => n.temperature));

export function meanTemperature(nodes: ThermalNode[]): number {
  let heat = 0, mass = 0;
  for (const n of nodes) { heat += n.mass * n.temperature; mass += n.mass; }
  return heat / mass;
}

/** Share of the rack's cladding metal that has reacted. */
export function rackOxidized(clad: ThermalNode[]): number {
  let gone = 0, metal = 0;
  for (const c of clad) {
    if (!c.oxidation) continue;
    gone += c.oxidation.oxidizedFraction * c.oxidation.totalZrMass;
    metal += c.oxidation.totalZrMass;
  }
  return metal > 0 ? gone / metal : 0;
}

/** Chemical power of the whole rack, from the oxidation operator's by-node record (W). */
export function rackOxidationPower(clad: ThermalNode[], byNode: ReadonlyMap<string, number>): number {
  return clad.reduce((sum, c) => sum + (byNode.get(c.id) ?? 0), 0);
}
