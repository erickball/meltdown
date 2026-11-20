/**
 * A pebble bed's four geometry inputs have to agree.
 *
 *   npx tsx scripts/check-pebble-packing.ts
 *
 * pebbleCount, pebbleDiameter, innerDiameter and activeFuelHeight are set
 * independently, so nothing stops them describing a bed that cannot exist.
 * The factory used to absorb that silently - it clamped the leftover coolant
 * volume to 5% of the barrel region - which turned a bad input into a plant
 * that ran with the wrong helium inventory. It now throws instead.
 */
import fs from 'fs';
import { buildSimFromPlantJson, test, assert, report } from './lib/sim-harness';

const PRESET = 'src/presets/xe100.json';

/** The preset with one field of its pebble-bed core overridden. */
function presetWith(overrides: Record<string, unknown>): any {
  const plant = JSON.parse(fs.readFileSync(PRESET, 'utf-8'));
  const entry = plant.components.find(
    ([, c]: [string, any]) => c.type === 'coreBarrel' && c.fuelForm === 'pebbles');
  assert(!!entry, `${PRESET} must have a pebble-bed core barrel to mutate`);
  Object.assign(entry[1], overrides);
  return plant;
}

function buildError(plant: any): string {
  try {
    buildSimFromPlantJson(plant);
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  return '';
}

test('the shipped pebble bed packs legally and keeps coolant volume', () => {
  const s = buildSimFromPlantJson(presetWith({})).state;
  const core = s.flowNodes.get('cb-1');
  assert(!!core, 'the pebble-bed core must build a flow node');
  assert(core!.volume > 0, `coolant volume must be positive, got ${core!.volume}`);
  // Whatever the preset's packing is, the voids it leaves cannot exceed the
  // bare barrel region, and must be a real fraction of it.
  const bore = Math.PI * 1.2 * 1.2 * 11;
  assert(core!.volume < bore,
    `coolant volume ${core!.volume.toFixed(2)} m3 must be less than the ${bore.toFixed(2)} m3 bore`);
});

test('too many pebbles to pack is an error, not a clamp', () => {
  const plant = presetWith({ pebbleCount: 2_000_000 });
  const msg = buildError(plant);
  assert(/cannot pack denser/.test(msg),
    `expected a packing-fraction error, got: ${msg || '(no error at all - the clamp is back)'}`);
  assert(/pebbleCount/.test(msg), `the error must name the fields to fix, got: ${msg}`);
});

test('pebbles too large to pack is the same error', () => {
  // Same bed, same count, bigger spheres: the inconsistency does not depend
  // on which of the four inputs is the wrong one.
  const msg = buildError(presetWith({ pebbleDiameter: 300 }));
  assert(/cannot pack denser/.test(msg),
    `expected a packing-fraction error, got: ${msg || '(no error)'}`);
});

test('a bed squeezed into too short a core is an error', () => {
  // Shrinking the active height raises the implied packing for the same
  // pebbles, so this trips the same cross-check rather than going unnoticed.
  const msg = buildError(presetWith({ activeFuelHeight: 1 }));
  assert(/cannot pack denser/.test(msg),
    `expected a packing-fraction error, got: ${msg || '(no error)'}`);
});

test('a legal but loose bed still builds', () => {
  // Half the pebbles is a sparse bed, not an impossible one: the check must
  // not reject it, even though it disagrees with the assumed void fraction.
  const plant = presetWith({ pebbleCount: 110_000 });
  const s = buildSimFromPlantJson(plant).state;
  assert(s.flowNodes.get('cb-1')!.volume > 0, 'a loose bed must still build');
});

report('pebble bed packing consistency');
