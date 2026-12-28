/**
 * Defuel chutes: pipes a pebble core drains through (PipeComponent.pebbleChute).
 *
 * A chute is a pipe joined straight to the pebble core's own component. It
 * stands full of pebbles, which run out through any hole in it with the whole
 * bed behind them (operators/pebble-spill.ts). A core with no such pipe is
 * taken to have a chute somewhere in the bottom of its vessel, which is what
 * a hole in the vessel under the bed then opens.
 */
import type { Connection, PipeComponent, PlantComponent } from './types';

export interface PebbleChute { pipe: PipeComponent; connection: Connection }

/** The defuel chutes joined to a pebble core. */
export function pebbleChutesOf(
  core: PlantComponent, connections: readonly Connection[], components: ReadonlyMap<string, PlantComponent>,
): PebbleChute[] {
  if ((core as { fuelForm?: string }).fuelForm !== 'pebbles') return [];
  const out: PebbleChute[] = [];
  for (const connection of connections) {
    const other = connection.fromComponentId === core.id ? connection.toComponentId
      : connection.toComponentId === core.id ? connection.fromComponentId : undefined;
    const pipe = other === undefined ? undefined : components.get(other);
    if (pipe?.type === 'pipe' && (pipe as PipeComponent).pebbleChute) out.push({ pipe: pipe as PipeComponent, connection });
  }
  return out;
}

/** The pebble core a chute pipe drains, or undefined if it is joined to none. */
export function coreOfChute(
  pipe: PipeComponent, connections: readonly Connection[], components: ReadonlyMap<string, PlantComponent>,
): PlantComponent | undefined {
  if (!pipe.pebbleChute) return undefined;
  for (const c of connections) {
    const other = c.fromComponentId === pipe.id ? c.toComponentId : c.toComponentId === pipe.id ? c.fromComponentId : undefined;
    const core = other === undefined ? undefined : components.get(other);
    if ((core as { fuelForm?: string } | undefined)?.fuelForm === 'pebbles') return core;
  }
  return undefined;
}

/**
 * The chute that carries straight on down from under the bed, on its axis:
 * the part of it inside the vessel is drawn with the core
 * (render/pebble-bed-shape.ts), in place of a line for the connection.
 */
export function chuteUnderBed(
  core: PlantComponent, connections: readonly Connection[], components: ReadonlyMap<string, PlantComponent>,
): (PebbleChute & { /** Height of the pipe's upper end over its ground, m. */ top: number }) | undefined {
  for (const chute of pebbleChutesOf(core, connections, components)) {
    const { pipe } = chute;
    const start = pipe.elevation ?? 0, end = pipe.endElevation ?? start;
    const top = Math.max(start, end);
    const at = end > start ? pipe.endPosition ?? pipe.position : pipe.position;
    if (Math.hypot(at.x - core.position.x, at.y - core.position.y) <= pipe.diameter / 2 && top < (core.elevation ?? 0)) {
      return { ...chute, top };
    }
  }
  return undefined;
}

/** Whether a connection is the inside part of a chute under the bed, which is drawn with the core. */
export function drawnWithCore(
  connection: Connection, connections: readonly Connection[], components: ReadonlyMap<string, PlantComponent>,
): boolean {
  return [connection.fromComponentId, connection.toComponentId].some(id => {
    const c = components.get(id);
    return !!c && chuteUnderBed(c, connections, components)?.connection === connection;
  });
}

/** What a chute pipe holds when full, m3 of packed pebbles. */
export function chuteVolume(pipe: PipeComponent): number {
  return Math.PI * pipe.diameter * pipe.diameter / 4 * pipe.length;
}
