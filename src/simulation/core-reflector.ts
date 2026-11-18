/**
 * Axial segmentation of the graphite reflector, matched to the core grid.
 *
 * WHY THIS EXISTS. A nodalized core resolves an axial temperature profile
 * (core-grid.ts: release from TRISO goes as exp(-Q/RT) with Q = 663 kJ/mol, so
 * the hot tail is the whole answer). But every cell of that core conducts
 * radially into the reflector, and if the reflector is ONE lump then all the
 * levels are tied to a single graphite temperature - a short circuit that
 * carries heat from the hot level straight to the cold ones with no resistance
 * between them. That flattens the very profile the cells exist to resolve. The
 * reflector is ~250 t of graphite against the core's ~190 t, so it wins.
 *
 * WHAT IS SEGMENTED. The side annulus is cut at the core grid's own level
 * boundaries, so each level's bed faces its own graphite at its own
 * temperature. Each segment keeps the existing two-shell radial split (inner
 * shell against the bed, outer shell against the cold downcomer - see
 * coreReflectorGeometry for why one radial lump is not enough either), giving
 * 2 x nLevels nodes.
 *
 * THE END CAPS go to the end segments: the bottom reflector's inner half (the
 * half facing the bed) joins level 1's inner shell and its outer half joins
 * level 1's outer shell, and likewise the top cap with the top level. They are
 * not separate nodes because nothing in the model distinguishes them - they
 * are the same graphite, at the same end of the bed, on the same two sides of
 * the same radial temperature drop. Total mass, total core-facing area and
 * total cold-face area are all preserved exactly (see the asserts in
 * scripts/test-core-reflector.ts).
 *
 * TWO DELIBERATE DIFFERENCES FROM THE UNSEGMENTED FORM, which apply even to a
 * 1-level grid - both are corrections, not consequences of segmenting:
 *
 *  - Mass split. The old two-shell split put the caps' radial extent at the
 *    SPLIT radius (it grew one cylinder by half the thickness in every
 *    direction); here the caps are discs of the full outer radius, which is
 *    what they are. Total reflector mass is identical, but a little moves from
 *    the outer shell to the inner one.
 *  - Inner-to-outer conduction. The old form put the cap in the RADIAL path,
 *    by using (H + t) as the height of the cylindrical shell. A cap conducts
 *    between the two shells axially, through its own full face over half its
 *    thickness, so it is a parallel path and not a taller radial one. On the
 *    Xe-100 that raises the shell-to-shell conductance about 17%.
 *
 * Node ids, areas and masses are otherwise unchanged: a 1-level grid produces
 * exactly one segment carrying the legacy `-reflector` and `-reflector-outer`
 * ids, so every un-nodalized plant builds as before.
 */

import type { CoreGrid } from './core-grid';
import { levelMidFraction } from './core-grid';

/** The reflector geometry this module segments, as coreReflectorGeometry reports it. */
export interface ReflectorGeometry {
  thickness: number;
  coreRadius: number;
  outerRadius: number;
  splitRadius: number;
  activeHeight: number;
  innerMidRadius: number;
  outerMidRadius: number;
}

/** One axial segment of the reflector: two shells at one level of the core. */
export interface ReflectorSegment {
  /** 0-based level of the core grid this segment wraps, from the bottom. */
  level: number;
  /** Thermal node of the shell against the bed. */
  innerId: string;
  /** Thermal node of the shell against the cold side. */
  outerId: string;
  innerMass: number;
  outerMass: number;
  /** Area of the inner shell's core-facing face (side band, plus the bed's
   *  end cross-section where an end cap joins). */
  innerArea: number;
  /** Area of the outer shell's cold-side face (side band, plus the cap's
   *  outer disc and its lateral rim where an end cap joins). */
  outerArea: number;
  /** Height of this segment's side band, m. */
  sideHeight: number;
  /** Elevation of the segment's bottom above the bottom of the active bed, m. */
  bottomOffset: number;
  /** Shape factor (m) of the inner-to-outer graphite path: the radial shell
   *  plus, on an end segment, the axial path through the cap. */
  shellShapeFactor: number;
  /** This segment's share of the lateral area the reflector presents to
   *  whatever is outside it (barrel or vessel). Sums to 1. */
  lateralFraction: number;
}

export interface SegmentedReflector {
  segments: ReflectorSegment[];
  /** Shape factor (m) of the graphite path from segment a to segment a+1,
   *  per shell; length nLevels-1. */
  axialInnerShapeFactor: number[];
  axialOuterShapeFactor: number[];
}

/**
 * Cut the reflector into one segment per core level. `density` is the
 * graphite's, kg/m3.
 */
export function segmentReflector(
  componentId: string,
  geo: ReflectorGeometry,
  grid: CoreGrid,
  density: number,
): SegmentedReflector {
  const { thickness: t, coreRadius: rc, outerRadius: ro, splitRadius: rs } = geo;
  const H = geo.activeHeight;
  const PI = Math.PI;

  // Cross-sections of the two side shells, and of a cap half.
  const innerAnnulus = PI * (rs * rs - rc * rc);
  const outerAnnulus = PI * (ro * ro - rs * rs);
  const capFace = PI * ro * ro;
  const capHalfVolume = capFace * (t / 2);

  // How many end caps join each segment. A one-level grid takes both, which
  // is how it reproduces the unsegmented reflector exactly.
  const capsAt = (a: number) =>
    (a === 0 ? 1 : 0) + (a === grid.nLevels - 1 ? 1 : 0);

  // Lateral areas first, so each segment can be told its share.
  const lateral: number[] = [];
  for (let a = 0; a < grid.nLevels; a++) {
    const dz = (grid.levelBounds[a + 1] - grid.levelBounds[a]) * H;
    lateral.push(2 * PI * ro * dz + capsAt(a) * 2 * PI * ro * t);
  }
  const lateralTotal = lateral.reduce((s, x) => s + x, 0);

  const segments: ReflectorSegment[] = [];
  for (let a = 0; a < grid.nLevels; a++) {
    const zLo = grid.levelBounds[a], zHi = grid.levelBounds[a + 1];
    const dz = (zHi - zLo) * H;
    const caps = capsAt(a);

    const suffix = grid.nLevels === 1 ? '' : `-z${a + 1}`;
    segments.push({
      level: a,
      innerId: `${componentId}-reflector${suffix}`,
      outerId: `${componentId}-reflector-outer${suffix}`,
      innerMass: (innerAnnulus * dz + caps * capHalfVolume) * density,
      outerMass: (outerAnnulus * dz + caps * capHalfVolume) * density,
      // What the bed touches: the side band, plus the bed's own end
      // cross-section where it sits on a cap.
      innerArea: 2 * PI * rc * dz + caps * PI * rc * rc,
      // What the cold side touches: the side band, plus a cap's outer disc
      // and the rim of the cap.
      outerArea: 2 * PI * ro * dz + caps * (capFace + 2 * PI * ro * t),
      sideHeight: dz,
      bottomOffset: zLo * H,
      // Radial path between the two shells' volume-mean radii, in parallel
      // with the axial path through the cap on an end segment (the cap's two
      // halves are half a thickness apart).
      shellShapeFactor:
        (2 * PI * dz) / Math.log(geo.outerMidRadius / geo.innerMidRadius) +
        caps * capFace / (t / 2),
      lateralFraction: lateralTotal > 0 ? lateral[a] / lateralTotal : 1 / grid.nLevels,
    });
  }

  // Segment to segment, through each shell's own annular cross-section, over
  // the distance between the levels' mid-heights. The caps are not in this
  // path: they are at the ends, outside every interface.
  const axialInnerShapeFactor: number[] = [];
  const axialOuterShapeFactor: number[] = [];
  for (let a = 0; a + 1 < grid.nLevels; a++) {
    const dzMid = (levelMidFraction(grid, a + 1) - levelMidFraction(grid, a)) * H;
    axialInnerShapeFactor.push(innerAnnulus / dzMid);
    axialOuterShapeFactor.push(outerAnnulus / dzMid);
  }

  return { segments, axialInnerShapeFactor, axialOuterShapeFactor };
}
