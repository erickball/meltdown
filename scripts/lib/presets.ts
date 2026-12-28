import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

export const PRESETS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'presets');

/** File names of the shipped presets, one for each different set of components
 *  and connections. The Xe-100 presets are one plant with different scenarios,
 *  so a test of layout or drawing need only look at it once. */
export function distinctPresets(): string[] {
  const seen = new Set<string>();
  return fs.readdirSync(PRESETS).filter(f => f.endsWith('.json'))
    // a plain name before its variants: xe100.json before xe100-sbo.json
    .sort((a, b) => a.length - b.length || a.localeCompare(b))
    .filter(f => {
      const plant = JSON.parse(fs.readFileSync(path.join(PRESETS, f), 'utf-8'));
      const key = JSON.stringify([plant.components, plant.connections]);
      return !seen.has(key) && !!seen.add(key);
    });
}
