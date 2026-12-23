/**
 * How fast each turbine's shaft turns, as a fraction of rated speed, for the
 * rotors in the 3D view. Pure - no DOM, no three.js.
 */
import type { PlantState } from '../../types';
import type { SimulationState } from '../../simulation/types';

/**
 * With the electrical model on, the rotor's own speed from its swing
 * equation. Without it the simulation has no rotor: it prices the machine at
 * synchronous speed, so that is what it shows - while there is steam going
 * in to drive it, and standing still otherwise.
 */
export function shaftSpeeds(plant: PlantState, sim: SimulationState): Map<string, number> {
  const out = new Map<string, number>();
  for (const c of plant.components.values()) {
    if (c.type !== 'turbine-generator') continue;
    const node = c.simNodeId || c.id;
    const rotor = sim.electrical?.elements[node]?.speed;
    const speed = rotor ?? (sim.flowConnections.some(f => f.toNodeId === node && f.massFlowRate > 0) ? 1 : 0);
    if (speed > 0) out.set(c.id, speed);
  }
  return out;
}
