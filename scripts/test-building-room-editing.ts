/**
 * Compartments can be typed into the build dialog, and read back out of a
 * building that has them.
 *
 * The rooms worked end to end in the simulation before any of this, but there
 * was no way to ASK for them: the only buildings that had any were the ones a
 * patch script had written floors into. A field that cannot be edited is a
 * field most of the plant cannot use.
 *
 * What is actually at risk here is the round trip. The dialog edits a typed
 * list of metres and the model stores number arrays, so a parse and a format
 * sit between them, and the two have to agree or an edit silently drops the
 * compartments (or, worse, keeps the old ones while the dialog shows the new).
 * check-dialog-sync.ts covers the generic round trip for every type; this
 * covers what a list specifically can get wrong.
 */
import {
  parseElevationList, floorThicknessFor, buildingRooms,
} from '../src/simulation/building-rooms';
import { readComponentOption } from '../src/construction/component-properties';

let failures = 0;
const check = (ok: boolean, what: string, detail = ''): void => {
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${what}${ok || !detail ? '' : ` - ${detail}`}`);
  if (!ok) failures++;
};
const throws = (fn: () => unknown): string => {
  try { fn(); return ''; } catch (e) { return (e as Error).message; }
};

console.log('\nA FLOOR LIST IS READ THE WAY SOMEONE READS IT OFF A DRAWING');
{
  check(JSON.stringify(parseElevationList('16.3, 31.7, 103.9')) === '[16.3,31.7,103.9]',
    'a comma-separated list of metres');
  check(JSON.stringify(parseElevationList('16.3 31.7')) === '[16.3,31.7]',
    'spaces work too, because a pasted list often has them');
  check(parseElevationList('').length === 0 && parseElevationList('   ').length === 0,
    'blank is no floors at all - an undivided building');
  // The important one: a typo must not become a slab at elevation zero
  check(/not a number/.test(throws(() => parseElevationList('16.3, abc'))),
    'and a value that is not a number is refused, not read as 0',
    throws(() => parseElevationList('16.3, abc')) || 'it was accepted');
}

console.log('\nONE THICKNESS CAN STAND FOR ALL THE SLABS');
{
  check(JSON.stringify(floorThicknessFor('0.9', 3)) === '[0.9,0.9,0.9]',
    'a single value is used for every floor, which is the common case');
  check(JSON.stringify(floorThicknessFor('0.8, 1.8, 0.9', 3)) === '[0.8,1.8,0.9]',
    'and one each is taken in order');
  check(/2 slab thicknesses for 3 floors/.test(throws(() => floorThicknessFor('0.8, 1.8', 3))),
    'a count that is neither is refused rather than padded',
    throws(() => floorThicknessFor('0.8, 1.8', 3)) || 'it was accepted');
}

console.log('\nTHE DIALOG READS BACK WHAT THE MODEL HOLDS');
{
  // Both directions of the round trip the audit exercises, stated directly:
  // what the model stores must come back as something that parses to itself.
  const divided = { type: 'building', floors: [4.953, 9.652], floorThickness: [0.787, 1.829] };
  const floorsText = readComponentOption('floors', divided, '');
  const thicknessText = readComponentOption('floorThickness', divided, '');
  check(floorsText === '4.953, 9.652', 'floors read back as a typed list', `got "${floorsText}"`);
  check(JSON.stringify(parseElevationList(floorsText)) === JSON.stringify(divided.floors),
    'and parse back to exactly what was stored');
  check(JSON.stringify(floorThicknessFor(thicknessText, 2)) === JSON.stringify(divided.floorThickness),
    'as do the slab thicknesses');

  const undivided = { type: 'building' };
  check(readComponentOption('floors', undivided, '') === '',
    'a building with no floors reads blank, not "undefined"',
    `got "${readComponentOption('floors', undivided, '')}"`);
}

console.log('\nAN IMPOSSIBLE STACK IS REPORTED, NOT BUILT');
{
  // What the dialog's Compartments preview shows, and what the build refuses
  const outside = throws(() => buildingRooms({
    elevation: 0, height: 25, floors: [30], floorThickness: [0.5], label: 'bui-1',
  }));
  check(outside !== '', 'a floor above the roof is refused', 'it was accepted');
  const overlapping = throws(() => buildingRooms({
    elevation: 0, height: 25, floors: [10, 10.2], floorThickness: [1, 1], label: 'bui-1',
  }));
  check(overlapping !== '', 'and so are two slabs that overlap once thickness is counted',
    'it was accepted');
}

console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
