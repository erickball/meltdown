// What a connection that leaves its length or bore unsaid takes from the pipes
// it joins. Apart from connection-length.ts so that the simulation, which needs
// only this, does not load the drawing code that measures a plan.

import type { Connection, PlantComponent, PipeComponent } from '../types';
import { jetPumpAreas, jetPumpPortKind } from '../jet-pump-geometry';
import { separatorFlowArea, separatorOpening, separatorPortKind } from '../separator-geometry';

/**
 * m - length of a connection that states none: half of each pipe it joins
 * (it runs from the middle of the pipe, where the pipe's node is, to the
 * joint), or a metre where it joins none.
 */
export function unstatedConnectionLength(from: PlantComponent | undefined, to: PlantComponent | undefined): number {
  const half = (c: PlantComponent | undefined): number => c?.type === 'pipe' ? (c as PipeComponent).length / 2 : 0;
  return half(from) + half(to) || 1;
}

/**
 * m² - flow area of a connection: what it states, or else the bore of the pipe
 * it joins, or the part of a separator's barrels it opens onto, or what it joins
 * on a jet pump (the gap round the nozzle, the diffuser's end; a drive line is
 * not as narrow as the nozzle it ends in), or 0.1.
 *
 * The simulation, the panels and every view ask here, so that a line is drawn
 * and described at the size it flows through.
 */
export function connectionFlowArea(
  conn: Pick<Connection, 'flowArea' | 'fromPortId' | 'toPortId'>,
  from: PlantComponent | undefined, to: PlantComponent | undefined,
): number {
  if (conn.flowArea !== undefined) return conn.flowArea;
  const pipe = [from, to].find(c => c?.type === 'pipe') as PipeComponent | undefined;
  if (pipe) return Math.PI * Math.pow(pipe.diameter / 2, 2);
  const fitted = ([[from, conn.fromPortId], [to, conn.toPortId]] as const).flatMap(([c, portId]) => {
    if (c?.type === 'separator') return [separatorFlowArea(c) * separatorOpening(c, separatorPortKind(c.id, portId)).share];
    if (c?.type !== 'jetPump') return [];
    const port = jetPumpPortKind(c.id, portId), areas = jetPumpAreas(c);
    return [port === 'suction' ? areas.suction : port === 'drive' ? areas.throat : areas.outlet];
  });
  return fitted.length > 0 ? Math.min(...fitted) : 0.1;
}

/** m - bore of a connection, taking its section round. */
export function connectionBore(
  conn: Pick<Connection, 'flowArea' | 'fromPortId' | 'toPortId' | 'fromComponentId' | 'toComponentId'>,
  components: ReadonlyMap<string, PlantComponent>,
): number {
  return Math.sqrt(4 * connectionFlowArea(conn, components.get(conn.fromComponentId), components.get(conn.toComponentId)) / Math.PI);
}
