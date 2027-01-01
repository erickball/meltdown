/**
 * The sizes a passive autocatalytic recombiner comes in, and how a bank of
 * them stands.
 *
 * A unit is a sheet-metal box open at the bottom and near the top, with the
 * catalyst across its foot and the rest of it a chimney. Makers sell one design
 * at several widths, so what a smaller one removes is in proportion. The
 * capacities are those in the APR1400 design control document (KHNP response to
 * RAI 541-8724, ML17363A257): 4.0, 1.8 and 0.9 kg/h at 4% hydrogen, 1.5 bar and
 * 60 C.
 */
import type { RecombinerComponent } from './types';

export type RecombinerSize = 'large' | 'medium' | 'small';

export const RECOMBINER_SIZES: Record<RecombinerSize, { label: string; capacity: number; width: number }> = {
  // (capacity: of a large one's. width: m, from the makers' model names - 1500, 750, 380 mm)
  large: { label: 'Large', capacity: 1, width: 1.5 },
  medium: { label: 'Medium', capacity: 1.8 / 4.0, width: 0.75 },
  small: { label: 'Small', capacity: 0.9 / 4.0, width: 0.38 },
};

/** m, front to back and bottom to top, of any size. Representative, not from a drawing. */
export const RECOMBINER_DEPTH = 0.35;
export const RECOMBINER_HEIGHT = 1.4;
/** m from the bottom of the box to the bottom of the catalyst, and of the catalyst itself (REKO-3's sheets). */
export const CATALYST_BOTTOM = 0.1;
export const CATALYST_HEIGHT = 0.143;
/** m between units of a bank, side by side and front to back: room for gas to get in under them. */
const GAP = 0.3;

/** How many large units' worth this component is. */
export function recombinerCapacity(c: Pick<RecombinerComponent, 'size' | 'units'>): number {
  const size = RECOMBINER_SIZES[c.size];
  if (!size) throw new Error(`[Recombiner] there is no size '${c.size}' (${Object.keys(RECOMBINER_SIZES).join(', ')}).`);
  if (!(c.units > 0) || !Number.isInteger(c.units)) throw new Error(`[Recombiner] ${c.units} units is not a whole number of them.`);
  return size.capacity * c.units;
}

/** A bank stands in rows about as deep as it is wide. `at` is each unit's middle, m from the bank's. */
export function recombinerBank(c: Pick<RecombinerComponent, 'size' | 'units'>): {
  width: number; depth: number; unitWidth: number; columns: number; at: Array<{ x: number; y: number }>;
} {
  recombinerCapacity(c);                       // (says what is wrong with them, if anything is)
  const unitWidth = RECOMBINER_SIZES[c.size].width;
  const across = unitWidth + GAP, back = RECOMBINER_DEPTH + GAP;
  const columns = Math.min(c.units, Math.ceil(Math.sqrt(c.units * back / across)));
  const rows = Math.ceil(c.units / columns);
  return {
    unitWidth, columns,
    width: columns * across - GAP, depth: rows * back - GAP,
    at: Array.from({ length: c.units }, (_, i) => ({
      x: (i % columns - (columns - 1) / 2) * across,
      y: (Math.floor(i / columns) - (rows - 1) / 2) * back,
    })),
  };
}
