/**
 * The narrow length of pipe a throttling valve is drawn with on its outlet.
 *
 * A valve whose seat is narrower than its line (ValveComponent.seatDiameter)
 * takes the pressure drop there, inside the body where it cannot be seen. So
 * the line leaves the valve at the seat's bore for a short length and then
 * opens out through a reducer to its own. It is a drawing convention: the
 * simulation has the whole loss at the seat and the pipe full bore.
 *
 * It shows the seat wide open, not where the valve stands: a fitting has one
 * size, and a pipe that shut with its valve would read as crushed.
 */
import type { Connection, PlantComponent, ValveComponent } from '../types';
import type { Point3 } from './pipe-run-3d';

/** Length at the seat's bore, in seat bores; and of the reducer, in the bore it makes up. */
const SPOOL_BORES = 2, REDUCER_PER_BORE = 1.2;
/** The most of the line's first leg the two take between them. */
const SPOOL_MOST = 0.7;

/** The end of a line that is a throttling valve's outlet, and the seat's bore there (m). Null for any other line. */
export function valveSpool(conn: Connection, bore: number, components: ReadonlyMap<string, PlantComponent>): { end: 'from' | 'to'; bore: number } | null {
  for (const end of ['from', 'to'] as const) {
    const [id, portId] = end === 'from' ? [conn.fromComponentId, conn.fromPortId] : [conn.toComponentId, conn.toPortId];
    const c = components.get(id);
    if (c?.type !== 'valve') continue;
    const seat = (c as ValveComponent).seatDiameter;
    // A valve's second port is the side flow leaves by
    if (seat !== undefined && seat < bore && c.ports[1]?.id === portId) return { end, bore: seat };
  }
  return null;
}

/** How far from the valve the narrow length ends, and the reducer after it, on a leg `leg` metres long. */
export function spoolLengths(seat: number, bore: number, leg: number): { narrow: number; full: number } {
  const narrow = SPOOL_BORES * seat, full = narrow + REDUCER_PER_BORE * (bore - seat);
  const fit = Math.min(1, SPOOL_MOST * leg / full);
  return { narrow: narrow * fit, full: full * fit };
}

/** A run with the vertices its spool needs put into the leg at the valve, each vertex carrying the bore there. `cut`: not a bend. */
export function withSpool(path: Point3[], bore: number, spool: { end: 'from' | 'to'; bore: number } | null): Array<Point3 & { bore: number; cut?: boolean }> {
  if (!spool || path.length < 2) return path.map(p => ({ ...p, bore }));
  const p = spool.end === 'from' ? path : [...path].reverse();
  const [a, b] = p;
  const leg = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
  if (!(leg > 0)) return path.map(q => ({ ...q, bore }));
  const { narrow, full } = spoolLengths(spool.bore, bore, leg);
  const STEPS = 4;
  const at = (s: number, w: number) => ({
    x: a.x + (b.x - a.x) * s / leg, y: a.y + (b.y - a.y) * s / leg, z: a.z + (b.z - a.z) * s / leg, bore: w, cut: true });
  const out = [{ ...a, bore: spool.bore },
    ...Array.from({ length: STEPS + 1 }, (_, i) => at(narrow + (full - narrow) * i / STEPS, spool.bore + (bore - spool.bore) * i / STEPS)),
    ...p.slice(1).map(q => ({ ...q, bore }))];
  return spool.end === 'from' ? out : out.reverse();
}
