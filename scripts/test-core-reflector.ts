/**
 * Checks the axial segmentation of the graphite reflector: that it conserves
 * the mass and the two faces of the unsegmented reflector exactly, that a
 * 1-level core still gets the legacy node ids, and that the segment-to-segment
 * resistance it exists to introduce is actually there and is of the size that
 * makes it matter.
 *
 * Usage: npx tsx scripts/test-core-reflector.ts
 */
import { test, assert, report } from './lib/sim-harness';
import { coreGrid } from '../src/simulation/core-grid';
import { segmentReflector } from '../src/simulation/core-reflector';
import { coreReflectorGeometry } from '../src/simulation/factory';
import { NBG_18 } from '../src/simulation/graphite';

// A core of roughly Xe-100 proportions. The conservation checks below are
// exact identities, so the numbers only have to be a plausible shape - what
// they must not be is degenerate (zero thickness, zero height).
const CORE = {
  innerDiameter: 3.0,
  activeFuelHeight: 9.4,
  reflectorThickness: 0.9,
};
const geo = coreReflectorGeometry(CORE as any);

/** Sum over segments, both shells. */
const sum = (
  segs: ReturnType<typeof segmentReflector>['segments'],
  f: (s: typeof segs[number]) => number,
) => segs.reduce((t, s) => t + f(s), 0);

test('Segmenting conserves mass, the core-facing face and the cold face', () => {
  for (const nLevels of [1, 2, 3, 5, 8]) {
    const grid = coreGrid({ id: 'cb-1', axialNodes: nLevels, radialRings: 3 });
    const { segments } = segmentReflector('cb-1', geo, grid, NBG_18.density);
    assert(segments.length === nLevels, `${nLevels} levels gives ${nLevels} segments`);

    const mass = sum(segments, s => s.innerMass + s.outerMass);
    assert(Math.abs(mass / geo.mass - 1) < 1e-12,
      `mass at ${nLevels} levels is ${(mass / 1000).toFixed(3)} t, ` +
      `the whole reflector is ${(geo.mass / 1000).toFixed(3)} t`);

    const inner = sum(segments, s => s.innerArea);
    assert(Math.abs(inner / geo.innerArea - 1) < 1e-12,
      `core-facing area at ${nLevels} levels is ${inner.toFixed(4)} m2, ` +
      `unsegmented is ${geo.innerArea.toFixed(4)} m2`);

    const outer = sum(segments, s => s.outerArea);
    assert(Math.abs(outer / geo.outerArea - 1) < 1e-12,
      `cold-face area at ${nLevels} levels is ${outer.toFixed(4)} m2, ` +
      `unsegmented is ${geo.outerArea.toFixed(4)} m2`);

    const lat = sum(segments, s => s.lateralFraction);
    assert(Math.abs(lat - 1) < 1e-12, `lateral fractions sum to ${lat}`);
  }
});

test('A 1-level core keeps the legacy reflector node ids', () => {
  const grid = coreGrid({ id: 'cb-1' });
  const { segments, axialInnerShapeFactor } = segmentReflector(
    'cb-1', geo, grid, NBG_18.density);
  assert(segments.length === 1, 'one segment');
  // These ids appear in presets, probes and tests, so segmentation has to be
  // a new capability rather than a rename of the un-nodalized reflector.
  assert(segments[0].innerId === 'cb-1-reflector', segments[0].innerId);
  assert(segments[0].outerId === 'cb-1-reflector-outer', segments[0].outerId);
  assert(axialInnerShapeFactor.length === 0, 'nothing to conduct between');
  assert(segments[0].lateralFraction === 1, 'it faces the whole barrel');
});

test('Segments are named by level, bottom first, and carry both end caps', () => {
  const grid = coreGrid({ id: 'cb-1', axialNodes: 5, radialRings: 3 });
  const { segments } = segmentReflector('cb-1', geo, grid, NBG_18.density);
  assert(segments[0].innerId === 'cb-1-reflector-z1', segments[0].innerId);
  assert(segments[4].outerId === 'cb-1-reflector-outer-z5', segments[4].outerId);
  assert(segments[0].bottomOffset === 0, 'level 1 starts at the bed bottom');

  // A cap is a disc of the full outer radius over half the thickness, so an
  // end segment carries that much more graphite than its side band alone.
  const capHalf = Math.PI * geo.outerRadius ** 2 * (geo.thickness / 2) * NBG_18.density;
  const mid = segments[2];
  const sideOnly = mid.innerMass / mid.sideHeight;   // per metre of bed
  const endSide = segments[0].sideHeight * sideOnly;
  assert(Math.abs(segments[0].innerMass - (endSide + capHalf)) / capHalf < 1e-9,
    `bottom segment inner mass ${(segments[0].innerMass / 1000).toFixed(2)} t is not ` +
    `its side band plus one cap half (${((endSide + capHalf) / 1000).toFixed(2)} t)`);
  for (const a of [1, 2, 3]) {
    const s = segments[a];
    assert(Math.abs(s.innerMass - s.sideHeight * sideOnly) / s.innerMass < 1e-9,
      `interior segment ${a + 1} should carry no cap`);
  }
});

test('Segmenting introduces a real axial resistance between levels', () => {
  const grid = coreGrid({ id: 'cb-1', axialNodes: 5, radialRings: 3 });
  const { segments, axialInnerShapeFactor, axialOuterShapeFactor } =
    segmentReflector('cb-1', geo, grid, NBG_18.density);
  assert(axialInnerShapeFactor.length === 4 && axialOuterShapeFactor.length === 4,
    'four interfaces between five segments');
  for (const s of [...axialInnerShapeFactor, ...axialOuterShapeFactor]) {
    assert(s > 0 && Number.isFinite(s), `shape factor ${s} is not usable`);
  }

  // The point of the exercise: the axial path between levels must be much
  // WEAKER than the radial path across one segment, or the segments are tied
  // together and the axial profile is shorted out anyway. Compare the
  // shape factors directly (same graphite, same k, so the ratio is the ratio
  // of conductances).
  for (let a = 0; a < 4; a++) {
    const radial = segments[a].shellShapeFactor;
    const axial = axialInnerShapeFactor[a] + axialOuterShapeFactor[a];
    assert(axial < radial / 2,
      `interface ${a + 1}: axial shape factor ${axial.toFixed(1)} m is not small ` +
      `against the radial ${radial.toFixed(1)} m - the segments would be shorted together`);
  }
});

test('The end caps conduct between the shells axially, not radially', () => {
  // A 3-level grid: the middle segment has no cap, the ends do. Per metre of
  // side band the shell-to-shell shape factor must be the same for all three
  // (it is the same annulus); the ends then get the cap's own path on top.
  const grid = coreGrid({ id: 'cb-1', axialNodes: 3, radialRings: 2 });
  const { segments } = segmentReflector('cb-1', geo, grid, NBG_18.density);
  const perMetre = segments[1].shellShapeFactor / segments[1].sideHeight;
  const capPath = Math.PI * geo.outerRadius ** 2 / (geo.thickness / 2);
  for (const a of [0, 2]) {
    const expected = segments[a].sideHeight * perMetre + capPath;
    assert(Math.abs(segments[a].shellShapeFactor - expected) / expected < 1e-9,
      `end segment ${a + 1}: shell shape factor ${segments[a].shellShapeFactor.toFixed(2)} ` +
      `m, expected ${expected.toFixed(2)} m`);
  }
});

report('Core Reflector Segmentation');
