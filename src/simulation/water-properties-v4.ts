/**
 * Water/Steam Properties Module v4 - (u,v) Grid with Saturation Anchoring
 * 
 * Claude is no longer allowed to modify this file without explicit user approval in advance.
 *
 * This version uses a custom-built (u,v) grid from IAPWS-IF97 equations instead of
 * triangulating steam table data. The key improvements:
 *
 * 1. True (u,v) grid: Points are placed at specific (u,v) coordinates, not mapped from (T,P)
 * 2. Saturation anchoring: compressed liquid is described by how far it is
 *    squeezed past saturated liquid of the same energy (liquid-table.ts)
 * 3. Polynomial saturation fits: Fast evaluation of saturation properties from IAPWS
 * 4. No triangulation: Uses direct interpolation from nearby grid points
 *
 * Phase detection follows the principle: u < u_sat(v) → two-phase
 *
 * 5. BELOW THE TRIPLE POINT the same (u,v) description continues onto the
 *    ice-vapour tie lines and through the triple line. See the "Sub-Triple-
 *    Point Region" section for the ice line, the vapour-over-ice line, the
 *    IAPWS-08 sublimation curve, and the triple triangle. (Extension approved
 *    by the user 2026-09-08; a helium loop blowing down from 70 to 2 bar
 *    cools its trace moisture to ~217 K, which is frost, not liquid.)
 */

import { LIQUID_ROWS, LIQUID_T_HIGH, LIQUID_T_LOW } from './liquid-table';

// ============================================================================
// Constants
// ============================================================================

const T_CRIT = 647.096;     // K
const P_CRIT = 22.064e6;    // Pa
const RHO_CRIT = 322;       // kg/m³
const T_TRIPLE = 273.16;    // K
const P_TRIPLE = 611.657;   // Pa - IAPWS triple-point pressure
const R_WATER = 461.5;      // J/kg-K

// -- Sub-triple-point (ice) constants ----------------------------------------
//
// The lowest temperature this model admits. Below it the solve throws rather
// than extrapolating: the sublimation-pressure equation is only certified to
// 50 K, the ice caloric fit below is a two-term expansion about the triple
// point, and nothing in this sandbox gets colder than a deep helium blowdown
// (~200 K) or a cryogenic-free ambient. 150 K leaves ~50 K of headroom below
// anything reachable and keeps the vapour-over-ice line's specific volume
// (1.1e10 m³/kg at 150 K) inside double precision with room to spare.
const T_MIN_MODEL = 150;    // K

// Ice Ih density, held CONSTANT. Real ice contracts by ~2% between the triple
// point and 150 K (beta_v ~ 1.6e-4 /K), which is negligible next to the
// vapour specific volume that actually sets the tie line's quality split -
// v_g/v_ice is 1.9e5 at the triple point and grows to 1e13 at 150 K - and a
// constant keeps the ice line exactly vertical in (u,v), so no bracket can
// ever be non-monotone in v. 917 kg/m³ is ice Ih at the triple point.
const RHO_ICE = 917;              // kg/m³
const V_ICE = 1 / RHO_ICE;        // 1.09051e-3 m³/kg
const H_FUSION = 333.5e3;         // J/kg - enthalpy of fusion at the triple point
const CP_ICE = 2.05e3;            // J/kg-K - ice Ih, held constant (2.10 at 273 K)
// Caloric slope of the vapour-over-ice line, J/kg-K. This is EXACTLY the cv
// that idealGasApproximation uses for dilute vapour BELOW the triple-point
// temperature (above it that path reads the steam table's own dilute column),
// and it has to be, because that path OWNS the region immediately above the
// vapour-over-ice line (v there is always > 206 m³/kg, far past the grid).
// Sharing the value makes both T and P exactly continuous across the line:
// the ideal-gas path's T = T_t + (u - u_g(T_t))/cv is the exact inverse of
// u_g(T) = u_g(T_t) - cv*(T_t - T), and its Z is anchored at the same
// triple-point vapour state that Z_g is, so P comes out to P_sub(T) on the
// line itself.
//
// THE VALUE is read from the tables, not chosen: the slope du/dT of the chord
// from the triple-point saturated vapour to the first point of the grid's
// most dilute column (287.3 K at v = 210 m³/kg) - 1412 J/kg-K. That chord is
// what idealGasApproximation follows just ABOVE the triple point, so taking
// its slope below makes dT/du continuous through 273.16 K as well as T. The
// ideal-gas cv of steam is 1397.5 there and falls to 1390 by 200 K; the chord
// is 1% above it because the triple-point vapour at v = 206 is very slightly
// non-ideal (0.46 kJ/kg below the ideal-gas u, against 0.23 at the column's
// first point).
//
// (This was a constant 1500, with a 6% step in dT/du at the triple point and
// the cold vapour reading up to 7 K warm at 180 K. A literal 1400 was tried
// before that and failed for a different reason: the ideal-gas path kept its
// own 1500, and the two descriptions disagreed by 2.8 K and ~20% in P at
// v = 1e4 m³/kg - a step in the state function right where a blown-down gas
// loop crosses. One shared value is what matters.)
let cvVaporColdCached = NaN;
function cvVaporCold(): number {
  if (cvVaporColdCached > 0) return cvVaporColdCached;
  if (!diluteColumn || !tripleAnchor) {
    throw new Error('[WaterProps v4] Steam tables not loaded in cvVaporCold');
  }
  const cv = (diluteColumn.u[0] - tripleAnchor.u_g) / (diluteColumn.T[0] - T_TRIPLE);
  if (!(cv > 0) || !Number.isFinite(cv)) {
    throw new Error(
      `[WaterProps v4] Cold-vapour cv from the tables is ${cv} J/kg-K: the steam table's ` +
      `most dilute column starts at u=${(diluteColumn.u[0] / 1e3).toFixed(3)} kJ/kg, ` +
      `T=${diluteColumn.T[0].toFixed(3)} K, which is not above the triple-point vapour ` +
      `(u=${(tripleAnchor.u_g / 1e3).toFixed(3)} kJ/kg, ${T_TRIPLE} K).`);
  }
  cvVaporColdCached = cv;
  return cv;
}

// ============================================================================
// Data Types
// ============================================================================

export interface WaterState {
  temperature: number;    // K
  pressure: number;       // Pa
  density: number;        // kg/m³
  phase: 'liquid' | 'two-phase' | 'vapor';
  /**
   * NON-LIQUID mass fraction: vapour + solid. Above the triple point there is
   * no solid, so this is the ordinary vapour quality and every consumer that
   * reads `1 - quality` as "the liquid fraction whose volume sets the level"
   * is still exactly right. Below the triple point the ice rides with the gas
   * (see the AEROSOL convention in the sub-triple section), so an ice-vapour
   * node reports quality = 1 and puts the solid in `iceFraction`; the true
   * vapour fraction is always `quality - iceFraction`.
   */
  quality: number;
  /** Solid (ice) mass fraction, 0 for every state at or above the triple
   *  point. Always <= quality. */
  iceFraction: number;
  specificEnergy: number; // J/kg
}

interface PolynomialFit {
  x_min: number;
  x_max: number;
  degree: number;
  coeffs: number[];  // [a_n, a_{n-1}, ..., a_1, a_0] (highest degree first)
}

interface SaturationDomeData {
  critical_point: {
    T_K: number;
    T_C: number;
    P_MPa: number;
    u_c: number;  // kJ/kg
    v_c: number;  // m³/kg
  };
  u_g_max: {
    T_K: number;
    u_g: number;  // kJ/kg
  };
  polynomials: {
    P_sat_from_T: PolynomialFit[];
    u_f_from_T: PolynomialFit[];
    v_f_from_T: PolynomialFit[];
    u_g_from_T: PolynomialFit[];
    v_g_from_T: PolynomialFit[];
    T_from_u_f: PolynomialFit[];
    T_from_u_g_ascending: PolynomialFit[];
    T_from_u_g_descending: PolynomialFit[];
  };
  raw_data: Array<{
    T_K: number;
    T_C: number;
    P_MPa: number;
    u_f: number;  // kJ/kg
    v_f: number;  // m³/kg
    u_g: number;  // kJ/kg
    v_g: number;  // m³/kg
    h_f?: number; // kJ/kg
    h_g?: number; // kJ/kg
  }>;
}

interface GridPoint {
  u: number;      // kJ/kg
  v: number;      // m³/kg
  T_K: number;    // K
  T_C: number;    // °C
  P_MPa: number;  // MPa
  region: 'compressed_liquid' | 'vapor' | 'supercritical';
  curve?: number; // For liquid curves, which offset curve (0 = closest to saturation)
  // Precomputed once at index build (perf, approved 2026-08-19): the MLS
  // interpolation runs millions of times per simulated second, and
  // recomputing these two transcendentals per point per query was 30-40%
  // of the entire simulation's CPU. Values are byte-identical to computing
  // them in place.
  logV: number;   // log10(v)
  lnP: number;    // ln(P_MPa)
}

interface GridData {
  n_points: number;
  points: GridPoint[];
}

// ============================================================================
// Module State
// ============================================================================

let saturationDome: SaturationDomeData | null = null;
let gridPoints: GridPoint[] = [];
let dataLoaded = false;

/** The triple-point row of the saturation table, plus the vapour
 *  compressibility there. Every sub-triple curve is anchored to it.
 *  Set by buildSaturationTables(). */
let tripleAnchor: {
  u_f: number; v_f: number; u_g: number; v_g: number; P: number; Z_g: number;
} | null = null;

// Spatial index for grid lookup (by region)
interface SpatialIndex {
  liquidPoints: GridPoint[];
  vaporPoints: GridPoint[];
  supercriticalPoints: GridPoint[];
  // Grid cells for fast lookup in (logV, u) space
  liquidGrid: Map<number, GridPoint[]>;
  vaporGrid: Map<number, GridPoint[]>;
  // PRE-GATHERED 5x5 neighborhoods, keyed the same way. interpolateFromGrid
  // wants the union of a cell's 5x5 block on every single property query;
  // the grid is immutable once loaded, so that union is a constant of the
  // data, not of the query. Building it here turns the per-query cost from
  // 25 Map probes plus a fresh array into ONE probe returning a shared,
  // never-mutated structure. Interpolation was 35% of all simulation CPU.
  liquidBlocks: Map<number, CellBlock>;
  vaporBlocks: Map<number, CellBlock>;
  // Every sub-cell candidate list of that phase, concatenated into flat
  // typed arrays (see NearSoA). The blocks index into these.
  liquidNear: NearSoA;
  vaporNear: NearSoA;
}

/**
 * One phase's grid points in flat typed arrays, plus the sub-cell candidate
 * lists as indices into them.
 *
 * The MLS loop is the hottest loop in the simulation and it walks a
 * candidate list end to end. Reading it through GridPoint object pointers
 * costs a dependent load and a property offset per field, on objects the
 * allocator scattered across the heap - so a 45-point vapor scan touched ~45
 * unrelated cache lines. Typed arrays make that a dense stream, and V8 loads
 * a Float64Array element as a raw indexed double with no map check.
 *
 * The candidate lists hold INDICES rather than copies of the point records.
 * Sub-cell supports overlap heavily: 7579 grid points expand to ~437k
 * candidate slots, a 58x duplication. Copying full records into those slots
 * costs ~17 MB; 4-byte indices into a deduplicated table cost 1.7 MB, less
 * than the 8-byte object pointers this replaces, and the point table itself
 * (~300 KB) stays comfortably cache-resident.
 *
 * Coordinates and values are SPLIT rather than interleaved because the two
 * are read at different rates: every candidate is tested against the support
 * radius, but only the ~58% that pass contribute their T and lnP. Dense
 * 16-byte coordinate records keep 4 points per cache line for the rejection
 * scan, and the values stream is touched only on acceptance.
 */
interface NearSoA {
  xy: Float64Array;     // per point, stride 2: logV, u (kJ/kg)
  vals: Float64Array;   // per point, stride 3: T_K, lnP, P_MPa
  idx: Int32Array;      // concatenated sub-cell candidate lists (point indices)
}

// Everything a query needs from its cell, precomputed once at index build.
interface CellBlock {
  // Full 5x5-cell gather in the original dx/dy order. The degenerate-support
  // fallback averages over ALL of it, and the MLS sums accumulate in this
  // order - order is part of the answer, not a detail. Kept as GridPoint
  // references: measured to run zero times on real plant traffic, so it is
  // not worth a second packed copy of the whole block.
  all: GridPoint[];
  // min/max of pt.v over `all`. The vapor hand-off's v-bracket test - "does
  // any block point sit at-or-below (strictly above) the query's v" - is
  // exactly vMin <= v (vMax > v), so the flags no longer need a scan.
  vMin: number;
  vMax: number;
  // 2x2 sub-cell candidate lists, indexed [sy*2+sx]: the subset of `all`
  // (same relative order) within the taper support radius of the sub-cell
  // rectangle, slightly padded. Only these points can pass the
  // distSq < R_SQ support test for a query inside that sub-cell, so the
  // MLS loop scans ~40% fewer points (vapor grid: 77 -> 45 per query on
  // average, liquid 388 -> 224) for bit-identical sums.
  //
  // Stored as (offset, length) into the phase's NearSoA.idx.
  nearOff: Int32Array;  // length 4
  nearLen: Int32Array;  // length 4
}

let spatialIndex: SpatialIndex | null = null;

// Hot edge of the vapor/supercritical grid: for each slice of logV, the grid
// point with the highest internal energy. Used to anchor the superheated
// extrapolation (see superheatedVaporExtrapolation) so states hotter than
// the table's coverage extend continuously instead of throwing.
interface VaporHotEdgePoint {
  cellX: number;   // logV slice index (HOT_EDGE_BIN_LOGV wide)
  logV: number;    // log10(v) of the edge point
  u: number;       // J/kg
  T_K: number;
  P_Pa: number;
}
let vaporHotEdge: VaporHotEdgePoint[] = [];

// The grid's MOST DILUTE column (v = 210 m³/kg), sorted by u. Steam out there
// is an ideal gas to 4e-4 (Z = 0.99961 at the column's cold end, 287 K, and
// closer to 1 everywhere hotter), so along it T is the ideal-gas T(u) and
// P·v is the ideal-gas R·T - both functions of u alone, valid for every
// thinner vapour too. idealGasApproximation reads them from here.
interface DiluteColumn {
  v: number;           // m³/kg - the column's specific volume
  u: Float64Array;     // J/kg, strictly increasing
  T: Float64Array;     // K, strictly increasing
  Pv: Float64Array;    // J/kg - P·v at each point (= Z·R·T)
}
let diluteColumn: DiluteColumn | null = null;
// Resolution of the hot edge in logV: one edge point per slice this wide, so
// in practice one per grid COLUMN (columns are at least 0.004 apart in logV;
// two that share a slice contribute the taller).
//
// It used to be one point per interpolation cell (0.1 in logV, 2-5 columns),
// which was fine while every column stopped at the same u ~ 3300 kJ/kg: the
// edge was flat, and a chord between cell maxima WAS the top of the data. The
// grid now runs to IF97's limits (2273.15 K, 50 MPa), and where it ends on
// the 50 MPa isobar its top climbs 3300 -> 6300 kJ/kg across v = 0.008-0.021
// m3/kg, with a corner where the isobar leaves the old flat top. A chord
// between cell maxima cuts that corner by up to 170 kJ/kg, and a state under
// the chord but over the data is refused by both sides - "not above the
// edge" here, "no data" from the grid - and throws. Following the columns
// puts the edge on the data's actual top.
const HOT_EDGE_BIN_LOGV = 0.01;

// Saturation curve in (v, u) space - single continuous curve from liquid to vapor
// Sorted by v (ascending). Built at initialization from raw saturation data.
interface SaturationCurvePoint {
  v: number;  // m³/kg
  u: number;  // J/kg
}
let saturationCurve: SaturationCurvePoint[] = [];

// The raw saturation table as flat columns, in table order. findTempBracket
// and the five T-indexed accessors read these instead of walking the
// array-of-objects: dense Float64Array loads rather than a pointer chase and
// a named-property offset per probe. Values are copied verbatim from
// raw_data, so every interpolation sees the exact doubles it saw before.
let satT: Float64Array = new Float64Array(0);      // K
let satP_MPa: Float64Array = new Float64Array(0);
let satU_f: Float64Array = new Float64Array(0);    // kJ/kg
let satV_f: Float64Array = new Float64Array(0);    // m³/kg
let satU_g: Float64Array = new Float64Array(0);    // kJ/kg
let satV_g: Float64Array = new Float64Array(0);    // m³/kg

// Direct-address index over T for findTempBracket. Bucket b covers
// [T0 + b/scale, T0 + (b+1)/scale) and holds the largest table index whose T
// is at or below that bucket's start, so a query jumps straight there and
// walks forward to its bracket. Nearly all of the table's
// rows are further apart than a 0.18 K bucket, so the walk is a step or so
// where a binary search over its 970 rows takes 10 probes.
//
// The walk is only correct because the bucket start is never PAST the true
// bracket (T[start] <= bucket start <= T_K) and the table is strictly
// increasing - buildSaturationTables verifies the latter and throws if it
// ever stops holding.
const SAT_BUCKETS = 2048;
let satBucketStart: Int32Array = new Int32Array(0);
let satT0 = 0;
let satBucketScale = 0;  // buckets per K

/**
 * A log10-spaced bucket index over a strictly monotone key column, used to
 * start a binary search close to its answer instead of at the whole array.
 *
 * Unlike the temperature index above, the keys here (specific volume) span
 * five decades, so the buckets are uniform in log10(key). Each bucket stores
 * the inclusive index range the plain binary search can land in for any query
 * inside it - computed by running THAT VERY SEARCH at the bucket's two edges
 * during the build. Because the bracket index moves monotonically with the
 * key, any query between those edges lands between those two answers, so the
 * narrowed search is the same search started closer to its answer, and
 * converges on the same index. Taking min/max of the two edge answers makes
 * this work for ascending and descending columns alike.
 */
interface LogBucketIndex {
  lo: Int32Array;    // per bucket: lowest index the search can land on
  hi: Int32Array;    // per bucket: highest index + 1 (a valid search `hi`)
  log0: number;      // log10 of the smallest key
  scale: number;     // buckets per decade
  buckets: number;
}

function buildLogBucketIndex(
  buckets: number,
  keyMin: number,
  keyMax: number,
  bracket: (x: number) => number
): LogBucketIndex {
  const log0 = Math.log10(keyMin);
  const scale = buckets / (Math.log10(keyMax) - log0);
  // buckets + 2 entries: a query exactly at keyMax lands in bucket `buckets`,
  // and each bucket reads its own upper edge.
  const lo = new Int32Array(buckets + 2);
  const hi = new Int32Array(buckets + 2);
  for (let b = 0; b <= buckets + 1; b++) {
    // Probe the bucket edges. Values are held inside the column's range: the
    // top bucket's upper edge can round just past keyMax, and the search is
    // only defined on keys it actually brackets.
    let xLo = Math.pow(10, log0 + b / scale);
    let xHi = Math.pow(10, log0 + (b + 1) / scale);
    if (xLo < keyMin) xLo = keyMin; else if (xLo > keyMax) xLo = keyMax;
    if (xHi < keyMin) xHi = keyMin; else if (xHi > keyMax) xHi = keyMax;
    const a = bracket(xLo);
    const c = bracket(xHi);
    lo[b] = a < c ? a : c;
    hi[b] = (a > c ? a : c) + 1;
  }
  return { lo, hi, log0, scale, buckets };
}

// The saturation curve as flat columns, plus its index. findSaturationU is
// the dome test - one call per calculateState, 3.2M per 30 simulated seconds
// - and it walked an array of {v, u} objects 10 probes deep.
let curveV: Float64Array = new Float64Array(0);
let curveU: Float64Array = new Float64Array(0);
let curveIndex: LogBucketIndex | null = null;

// v_g column index, shared by the searches that invert v = v_g(T).
let vgIndex: LogBucketIndex | null = null;

// Grid cell parameters
const GRID_CELL_SIZE_LOGV = 0.1;  // ~26% change in v per cell
const GRID_CELL_SIZE_U = 50;      // 50 kJ/kg per cell

// MLS query metric, shared by interpolateFromGrid and the index build (the
// sub-cell candidate filter must be built in exactly the metric it will be
// queried in). Values are unchanged from when they lived inside
// interpolateFromGrid; see the comments there for what they mean.
const MLS_U_SCALE = 1 / 600;
const MLS_R = 2 * Math.min(GRID_CELL_SIZE_LOGV, GRID_CELL_SIZE_U * MLS_U_SCALE);
const MLS_R_SQ = MLS_R * MLS_R;

// ============================================================================
// Saturation Property Functions (Linear Interpolation on Raw Data)
// ============================================================================

/**
 * Find the bracketing indices in the raw saturation data for a given temperature.
 * Returns { lo, hi, t } where t is the interpolation factor.
 */
function findTempBracket(T_K: number): { lo: number; hi: number; t: number } {
  const n = satT.length;
  if (n === 0) {
    throw new Error('[WaterProps v4] Saturation tables not built - findTempBracket ' +
      'called before buildSaturationTables()');
  }

  // Clamp to valid range
  if (T_K <= satT[0]) {
    return { lo: 0, hi: 0, t: 0 };
  }
  if (T_K >= satT[n - 1]) {
    return { lo: n - 1, hi: n - 1, t: 0 };
  }

  // Jump to the bucket holding T_K, then walk forward to the last node at or
  // below it - the same index the binary search converged on, since the
  // bracket containing T_K is unique in a strictly increasing table.
  const b = ((T_K - satT0) * satBucketScale) | 0;
  let lo = satBucketStart[b];
  while (satT[lo + 1] <= T_K) lo++;
  const hi = lo + 1;

  const T_lo = satT[lo];
  const T_hi = satT[hi];
  const t = (T_K - T_lo) / (T_hi - T_lo);

  return { lo, hi, t };
}

/**
 * Flatten the raw saturation table into columns and build the T index.
 * Called from buildSaturationCurve so it cannot fall out of step with the
 * data it mirrors.
 */
function buildSaturationTables(): void {
  if (!saturationDome) throw new Error('Saturation dome not loaded');

  const rawData = saturationDome.raw_data;
  const n = rawData.length;

  satT = new Float64Array(n);
  satP_MPa = new Float64Array(n);
  satU_f = new Float64Array(n);
  satV_f = new Float64Array(n);
  satU_g = new Float64Array(n);
  satV_g = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const pt = rawData[i];
    satT[i] = pt.T_K;
    satP_MPa[i] = pt.P_MPa;
    satU_f[i] = pt.u_f;
    satV_f[i] = pt.v_f;
    satU_g[i] = pt.u_g;
    satV_g[i] = pt.v_g;
  }

  // Both the bucket index and the uniqueness of a temperature bracket rest
  // on this. A table that ever stops being strictly increasing would make
  // findTempBracket return a silently wrong bracket, so refuse to run.
  for (let i = 1; i < n; i++) {
    if (!(satT[i] > satT[i - 1])) {
      throw new Error(`[WaterProps v4] Saturation table is not strictly increasing in T: ` +
        `index ${i - 1} has T=${satT[i - 1]} K, index ${i} has T=${satT[i]} K. ` +
        `findTempBracket cannot bracket such a table.`);
    }
  }

  // Triple-point row, cached for the sub-triple branch. Every sub-triple
  // curve is anchored to THESE numbers rather than to literals, so the
  // ice-vapour and liquid-vapour descriptions meet exactly at 273.16 K.
  const tp = rawData[0];
  if (Math.abs(tp.T_K - T_TRIPLE) > 1e-6) {
    throw new Error(`[WaterProps v4] Saturation table's first row is at T=${tp.T_K} K, not the ` +
      `triple point ${T_TRIPLE} K. The sub-triple branch anchors every ice curve to that row.`);
  }
  tripleAnchor = {
    u_f: tp.u_f * 1000,
    v_f: tp.v_f,
    u_g: tp.u_g * 1000,
    v_g: tp.v_g,
    P: tp.P_MPa * 1e6,
    // Compressibility of saturated vapour AT the triple point. The
    // vapour-over-ice line is an ideal gas at P_sub(T) with Z frozen at this
    // value, which makes v_g(T_triple) come out to the table's own 205.997
    // m³/kg instead of the ideal-gas 206.09 - i.e. the two descriptions share
    // the point exactly. Z = 0.99943, so this really is an ideal gas.
    Z_g: (tp.P_MPa * 1e6 * tp.v_g) / (R_WATER * tp.T_K),
  };

  satT0 = satT[0];
  satBucketScale = SAT_BUCKETS / (satT[n - 1] - satT[0]);
  // One extra slot: a query just below the top of the range can round up to
  // exactly SAT_BUCKETS, and a real entry there beats bounds-checking every
  // lookup. Starting the walk early is always safe; starting it late is not.
  satBucketStart = new Int32Array(SAT_BUCKETS + 1);
  let j = 0;
  for (let b = 0; b <= SAT_BUCKETS; b++) {
    const tb = satT0 + b / satBucketScale;
    while (j + 1 < n && satT[j + 1] <= tb) j++;
    satBucketStart[b] = j;
  }
}

/**
 * Get saturation pressure from temperature (K).
 * Uses linear interpolation on raw saturation data.
 * @returns Pressure in Pa
 */
function P_sat_from_T(T_K: number): number {
  if (!saturationDome) throw new Error('Saturation dome not loaded');

  const { lo, hi, t } = findTempBracket(T_K);

  const P_lo = satP_MPa[lo];
  const P_hi = satP_MPa[hi];
  const P_MPa = P_lo + t * (P_hi - P_lo);

  return P_MPa * 1e6;
}

/**
 * Get saturated liquid internal energy from temperature (K).
 * Uses linear interpolation on raw saturation data.
 * @returns Internal energy in J/kg
 */
function u_f_from_T(T_K: number): number {
  if (!saturationDome) throw new Error('Saturation dome not loaded');

  const { lo, hi, t } = findTempBracket(T_K);

  const u_lo = satU_f[lo];
  const u_hi = satU_f[hi];
  const u_kJkg = u_lo + t * (u_hi - u_lo);

  return u_kJkg * 1000;
}

/**
 * Get saturated liquid specific volume from temperature (K).
 * Uses linear interpolation on raw saturation data.
 * @returns Specific volume in m³/kg
 */
function v_f_from_T(T_K: number): number {
  if (!saturationDome) throw new Error('Saturation dome not loaded');

  const { lo, hi, t } = findTempBracket(T_K);

  const v_lo = satV_f[lo];
  const v_hi = satV_f[hi];

  return v_lo + t * (v_hi - v_lo);
}

/**
 * Get saturated vapor internal energy from temperature (K).
 * Uses linear interpolation on raw saturation data.
 * @returns Internal energy in J/kg
 */
function u_g_from_T(T_K: number): number {
  if (!saturationDome) throw new Error('Saturation dome not loaded');

  const { lo, hi, t } = findTempBracket(T_K);

  const u_lo = satU_g[lo];
  const u_hi = satU_g[hi];
  const u_kJkg = u_lo + t * (u_hi - u_lo);

  return u_kJkg * 1000;
}

/**
 * Get saturated vapor specific volume from temperature (K).
 * Uses linear interpolation on raw saturation data.
 * @returns Specific volume in m³/kg
 */
function v_g_from_T(T_K: number): number {
  if (!saturationDome) throw new Error('Saturation dome not loaded');

  const { lo, hi, t } = findTempBracket(T_K);

  const v_lo = satV_g[lo];
  const v_hi = satV_g[hi];

  return v_lo + t * (v_hi - v_lo);
}

/**
 * Get temperature from saturated liquid internal energy.
 * Uses binary search and linear interpolation on raw saturation data.
 * @param u_f Internal energy in J/kg
 * @returns Temperature in K
 */
function T_from_u_f(u_f_Jkg: number): number {
  if (!saturationDome) throw new Error('Saturation dome not loaded');

  const u_kJkg = u_f_Jkg / 1000;
  const rawData = saturationDome.raw_data;
  const n = rawData.length;

  // u_f increases monotonically with T, so binary search works
  // Clamp to valid range
  if (u_kJkg <= rawData[0].u_f) {
    return rawData[0].T_K;
  }
  if (u_kJkg >= rawData[n - 1].u_f) {
    return rawData[n - 1].T_K;
  }

  // Binary search
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (rawData[mid].u_f <= u_kJkg) {
      lo = mid;
    } else {
      hi = mid;
    }
  }

  // Linear interpolation
  const u_lo = rawData[lo].u_f;
  const u_hi = rawData[hi].u_f;
  const t = (u_kJkg - u_lo) / (u_hi - u_lo);

  return rawData[lo].T_K + t * (rawData[hi].T_K - rawData[lo].T_K);
}

// ============================================================================
// Dome Boundary in (u,v) Space
// ============================================================================

/**
 * Find u_sat at a given v by interpolating directly on the saturation dome data.
 * Uses log(v) interpolation for accuracy across the wide range of specific volumes.
 *
 * This is the ONLY valid way to determine the saturation boundary for phase detection.
 * (except if u < 400 we should check v_sat(u) instead)
 *
 * We do NOT test if a state is two-phase by checking for a T where x_v = x_u.
 *
 * NOTE: This function is currently unused.
 * Kept for potential debugging/future use.
 */
// @ts-ignore - Intentionally unused, kept for debugging
function _findSaturationAtV(v: number): {
  u_sat_liquid: number | null;  // u_f at this v (if v is on liquid line)
  u_sat_vapor: number | null;   // u_g at this v (if v is on vapor line)
  T_liquid: number | null;
  T_vapor: number | null;
} | null {
  if (!saturationDome) return null;

  const rawData = saturationDome.raw_data;
  const v_c = saturationDome.critical_point.v_c;
  const u_c = saturationDome.critical_point.u_c * 1000; // Convert to J/kg
  const logV = Math.log(v);

  // At critical point, both lines meet
  if (Math.abs(v - v_c) < 1e-8) {
    return {
      u_sat_liquid: u_c,
      u_sat_vapor: u_c,
      T_liquid: T_CRIT,
      T_vapor: T_CRIT,
    };
  }

  const result: {
    u_sat_liquid: number | null;
    u_sat_vapor: number | null;
    T_liquid: number | null;
    T_vapor: number | null;
  } = {
    u_sat_liquid: null,
    u_sat_vapor: null,
    T_liquid: null,
    T_vapor: null,
  };

  // Check liquid line (v_f increases with index)
  // rawData is sorted by T, and v_f increases with T
  if (v <= v_c) {
    const v_f_min = rawData[0].v_f;
    const v_f_max = rawData[rawData.length - 1].v_f;

    if (v >= v_f_min && v <= v_f_max) {
      // Binary search for bracketing points on liquid line
      let lo = 0;
      let hi = rawData.length - 1;

      while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        if (rawData[mid].v_f < v) {
          lo = mid;
        } else {
          hi = mid;
        }
      }

      // Interpolate in log(v) space between points lo and hi
      const v_f_lo = rawData[lo].v_f;
      const v_f_hi = rawData[hi].v_f;
      const logV_lo = Math.log(v_f_lo);
      const logV_hi = Math.log(v_f_hi);

      const t = (logV - logV_lo) / (logV_hi - logV_lo);

      // Interpolate u_f (in kJ/kg, convert to J/kg)
      const u_f_lo = rawData[lo].u_f * 1000;
      const u_f_hi = rawData[hi].u_f * 1000;
      result.u_sat_liquid = u_f_lo + t * (u_f_hi - u_f_lo);

      // Interpolate T
      const T_lo = rawData[lo].T_K;
      const T_hi = rawData[hi].T_K;
      result.T_liquid = T_lo + t * (T_hi - T_lo);
    }
  }

  // Check vapor line (v_g decreases with index)
  // rawData is sorted by T, and v_g decreases with T
  // Use v_c as lower bound since that's where vapor line ends at critical point
  if (v >= v_c) {
    const v_g_max = rawData[0].v_g;  // Largest v_g at lowest T
    const v_g_last = rawData[rawData.length - 1].v_g;  // Smallest v_g in data (near critical)

    if (v <= v_g_max) {
      // Check if v is smaller than the smallest v_g in data (between v_c and v_g_last)
      if (v < v_g_last) {
        // Extrapolate to critical point: interpolate between last data point and critical point
        const logV_last = Math.log(v_g_last);
        const logV_crit = Math.log(v_c);
        const t = (logV - logV_last) / (logV_crit - logV_last);

        // At critical point, u_g = u_c
        const u_g_last = rawData[rawData.length - 1].u_g * 1000;
        result.u_sat_vapor = u_g_last + t * (u_c - u_g_last);

        // Temperature approaches T_CRIT
        const T_last = rawData[rawData.length - 1].T_K;
        result.T_vapor = T_last + t * (T_CRIT - T_last);
      } else {
        // Normal case: v is within the data range, binary search
        let lo = 0;
        let hi = rawData.length - 1;

        while (hi - lo > 1) {
          const mid = Math.floor((lo + hi) / 2);
          if (rawData[mid].v_g > v) {
            lo = mid;
          } else {
            hi = mid;
          }
        }

        // Interpolate in log(v) space between points lo and hi
        // Note: v_g[lo] > v > v_g[hi]
        const v_g_lo = rawData[lo].v_g;
        const v_g_hi = rawData[hi].v_g;
        const logV_lo = Math.log(v_g_lo);
        const logV_hi = Math.log(v_g_hi);

        const t = (logV - logV_lo) / (logV_hi - logV_lo);

        // Interpolate u_g (in kJ/kg, convert to J/kg)
        const u_g_lo = rawData[lo].u_g * 1000;
        const u_g_hi = rawData[hi].u_g * 1000;
        result.u_sat_vapor = u_g_lo + t * (u_g_hi - u_g_lo);

        // Interpolate T
        const T_lo = rawData[lo].T_K;
        const T_hi = rawData[hi].T_K;
        result.T_vapor = T_lo + t * (T_hi - T_lo);
      }
    }
  }

  if (result.u_sat_liquid === null && result.u_sat_vapor === null) {
    // v is outside the range of both saturation lines (e.g., v > 206 m³/kg)
    return null;
  }

  return result;
}


/**
 * Find ALL saturation properties at the temperature where v = v_g(T).
 * Returns T, P, u_f, u_g, v_f, v_g at that temperature.
 * Used by findTwoPhaseState for consistent interpolation at the high-quality boundary.
 *
 * Returns null if v is outside the saturation dome range.
 */
function findAllSaturationPropsAtV(v: number): {
  T: number;
  P: number;
  u_f: number;
  u_g: number;
  v_f: number;
  v_g: number;
} | null {
  if (!saturationDome) return null;

  const rawData = saturationDome.raw_data;
  const v_g_max = rawData[0].v_g;  // ~206 m³/kg at triple point
  const v_g_min = rawData[rawData.length - 1].v_g;  // ~0.00494 m³/kg near critical point

  // v must be within the range of v_g values on the saturation curve
  if (v > v_g_max || v < v_g_min) {
    return null;
  }

  // Bucket-narrowed binary search for T where v_g(T) = v, over the flat
  // v_g column. v_g decreases with increasing T (index).
  const lo = bracketVia(vgIndex!, v, satV_g, false);
  const hi = lo + 1;

  // Interpolate between lo and hi
  const v_g_lo = satV_g[lo];
  const v_g_hi = satV_g[hi];
  const t = (v - v_g_lo) / (v_g_hi - v_g_lo);

  return {
    T: satT[lo] + t * (satT[hi] - satT[lo]),
    P: (satP_MPa[lo] + t * (satP_MPa[hi] - satP_MPa[lo])) * 1e6,
    u_f: (satU_f[lo] + t * (satU_f[hi] - satU_f[lo])) * 1000,
    u_g: (satU_g[lo] + t * (satU_g[hi] - satU_g[lo])) * 1000,
    v_f: satV_f[lo] + t * (satV_f[hi] - satV_f[lo]),
    v_g: v,  // By definition, this is exactly v
  };
}

/**
 * Find u_sat on the saturation dome boundary for a given specific volume v.
 * Uses binary search on the pre-built saturation curve.
 *
 * The saturation curve is a single continuous curve in (v, u) space,
 * sorted by v ascending, combining both the liquid and vapor lines.
 */
function findSaturationU(v: number): number | null {
  const n = curveV.length;
  if (n === 0) return null;

  const vMin = curveV[0];
  const vMax = curveV[n - 1];

  // Check bounds
  if (v < vMin || v > vMax) {
    return null;
  }

  // Bucket-narrowed binary search over the flat curve - same probes, same
  // answer, just started next to it instead of at the whole array.
  const lo = bracketVia(curveIndex!, v, curveV, true);
  const hi = lo + 1;

  // Interpolate between lo and hi
  const v_lo = curveV[lo];
  const v_hi = curveV[hi];
  const u_lo = curveU[lo];
  const u_hi = curveU[hi];

  // Linear interpolation in v
  const t = (v - v_lo) / (v_hi - v_lo);
  return u_lo + t * (u_hi - u_lo);
}

/**
 * Find v_sat on the saturated liquid line for a given specific internal energy u.
 * Only valid for low energy values (u < 50 kJ/kg) where the liquid line
 * curves back in (u,v) space.
 * 
 * Returns null if u is outside the valid range.
 */
function findSaturationV(u: number): number | null {
  if (!saturationDome) return null;

  // Only valid for low u values
  if (u > 50000) {  // 50 kJ/kg in J/kg
    return null;
  }

  const rawData = saturationDome.raw_data;

  // At low T, u_f increases with T, so we search the first few points
  // Find where u_f(T) = u
  let lo = 0;
  let hi = 0;

  // Find the range where u_f brackets our target u
  for (let i = 0; i < rawData.length - 1; i++) {
    const u_f = rawData[i].u_f * 1000;  // Convert to J/kg
    const u_f_next = rawData[i + 1].u_f * 1000;
    if (u_f <= u && u <= u_f_next) {
      lo = i;
      hi = i + 1;
      break;
    }
  }

  if (lo === hi) {
    return null;  // u not found in range
  }

  // Interpolate to find v_f
  const u_f_lo = rawData[lo].u_f * 1000;
  const u_f_hi = rawData[hi].u_f * 1000;
  const t = (u - u_f_lo) / (u_f_hi - u_f_lo);

  const v_f_lo = rawData[lo].v_f;
  const v_f_hi = rawData[hi].v_f;

  return v_f_lo + t * (v_f_hi - v_f_lo);
}

/**
 * Determine if a point (u, v) is inside the two-phase dome.
 * ==============================================================
 * EXPLICIT USER APPROVAL IS REQUIRED FOR CHANGES TO THIS SECTION
 * ==============================================================
 *
 * For a given v, we find the corresponding point on the saturation dome.
 * The saturation dome is one continuous curve in (v,u) space that includes both 
 * saturated liquid and saturated vapor points and the critical point. 
 *
 *
 * SPECIAL CASE: Near the triple point (u < 50 kJ/kg), water has its density anomaly
 * where v_f first decreases then increases with T (max density around 4°C).
 * This means a single v value can correspond to two different u_f values.
 * For this region, the state is two-phase if v > v_sat(u).
 * Everywhere else, a point is two-phase iff u < u_sat(v).
 */
function isInsideTwoPhaseDome(u: number, v: number): {
  inside: boolean;
} {
  if (!saturationDome) {
    throw new Error('Saturation dome data not loaded');
  }

  const rawData = saturationDome.raw_data;
  const v_f_min = rawData[0].v_f;  // ~0.001 m³/kg at triple point
  const v_g_max = rawData[0].v_g;  // ~206 m³/kg at triple point

  // Quick bounds check: v must be within [v_f_min, v_g_max]
  if (v < v_f_min || v > v_g_max) {
    return { inside: false };
  }

  // Saturation data is in kJ/kg, convert to J/kg for comparison with u
  const u_f_min = rawData[0].u_f * 1000;  // ~0 J/kg at triple point
  const u_g_triple = rawData[0].u_g * 1000;  // ~2375 kJ/kg at triple point

  // Check if it's below the triple point pressure (bottom edge of dome):
  // Linear interpolation between (v_f, u_f) and (v_g, u_g) at triple point
  const t = (v - v_f_min) / (v_g_max - v_f_min);
  const u_bottom = u_f_min + t * (u_g_triple - u_f_min);
  if (u < u_bottom) {
    return { inside: false };
  }

  // Special low energy check (u < 50 kJ/kg = 50000 J/kg):
  // At low u, the liquid line curves back in (u,v) space
  if (u < 50000) {
    const v_sat = findSaturationV(u);
    if (v_sat === null) {
      // u is outside the range where we can find v_sat - treat as outside dome
      return { inside: false };
    }
    // If v <= v_sat (on or left of liquid line), it's compressed liquid (outside dome)
    // If v > v_sat, it's inside the dome (two-phase)
    return { inside: v > v_sat };
  }

  // Normal case: check if u < u_sat(v)
  const u_sat = findSaturationU(v);
  if (u_sat === null) {
    // v is outside the range where we can find u_sat - treat as outside dome
    return { inside: false };
  }
  return { inside: u < u_sat };
}

// ============================================================================
// Two-Phase State Calculation
// ============================================================================

/**
 * Find the saturation temperature where x_v = x_u for a given (u, v) state.
 * This is where the state is consistent on the saturation dome.
 */
// Store diagnostic info from last failed findTwoPhaseState call
let lastTwoPhaseFailure: {
  u: number;
  v: number;
  diff_lo: { x_v: number; x_u: number; diff: number; v_f: number; v_g: number; u_f: number; u_g: number };
  diff_hi: { x_v: number; x_u: number; diff: number; v_f: number; v_g: number; u_f: number; u_g: number };
  T_lo: number;
  T_hi: number;
} | null = null;

export function getLastTwoPhaseFailure() {
  return lastTwoPhaseFailure;
}

function findTwoPhaseState(u: number, v: number): {
  T: number;
  P: number;
  quality: number;
} | null {
  if (!saturationDome) {
    throw new Error('[WaterProps v4] Saturation dome not loaded in findTwoPhaseState');
  }

  // Binary search for T where x_v(T) = x_u(T)
  // x_v = (v - v_f) / (v_g - v_f)
  // x_u = (u - u_f) / (u_g - u_f)

  const rawData = saturationDome.raw_data;
  const T_data_min = rawData[0].T_K;  // Triple point temperature from data
  const T_data_max = rawData[rawData.length - 1].T_K;  // Highest T in saturation data

  let T_lo = T_data_min;
  let T_hi = T_data_max;

  function calcQualityDiff(T: number): { x_v: number; x_u: number; diff: number; v_f: number; v_g: number; u_f: number; u_g: number } {
    // One bracket for all four columns. The four *_from_T accessors each
    // repeat the same search at the same T, and this runs inside the
    // bisection below - so the search was being done four times per probe.
    // Same lookup, same lerp, same doubles as the accessors.
    const { lo, hi, t } = findTempBracket(T);
    const v_f = satV_f[lo] + t * (satV_f[hi] - satV_f[lo]);
    const v_g = satV_g[lo] + t * (satV_g[hi] - satV_g[lo]);
    const u_f = (satU_f[lo] + t * (satU_f[hi] - satU_f[lo])) * 1000;
    const u_g = (satU_g[lo] + t * (satU_g[hi] - satU_g[lo])) * 1000;

    const x_v = (v - v_f) / (v_g - v_f);
    const x_u = (u - u_f) / (u_g - u_f);

    return { x_v, x_u, diff: x_v - x_u, v_f, v_g, u_f, u_g };
  }

  // For the high-quality endpoint, use v-indexed interpolation to find exact T where v_g(T) = v.
  // This ensures consistency with findSaturationU which also uses v-indexed interpolation.
  const satPropsAtV = findAllSaturationPropsAtV(v);

  let diff_lo = calcQualityDiff(T_lo);
  let diff_hi: { x_v: number; x_u: number; diff: number; v_f: number; v_g: number; u_f: number; u_g: number };

  if (satPropsAtV) {
    // Use the exact saturation properties at v_g = v
    T_hi = satPropsAtV.T;
    const x_v = (v - satPropsAtV.v_f) / (satPropsAtV.v_g - satPropsAtV.v_f);  // Should be exactly 1.0
    const x_u = (u - satPropsAtV.u_f) / (satPropsAtV.u_g - satPropsAtV.u_f);
    diff_hi = {
      x_v,
      x_u,
      diff: x_v - x_u,
      v_f: satPropsAtV.v_f,
      v_g: satPropsAtV.v_g,
      u_f: satPropsAtV.u_f,
      u_g: satPropsAtV.u_g,
    };
  } else {
    // v is outside the saturation dome range - use T-indexed fallback
    const v_g_initial = v_g_from_T(T_hi);
    if (v_g_initial < v) {
      // Need to find where v_g(T) = v via binary search
      let lo = T_lo;
      let hi = T_hi;
      while (hi - lo > 0.0001) {
        const mid = (lo + hi) / 2;
        const v_g_mid = v_g_from_T(mid);
        if (v_g_mid > v) {
          lo = mid;
        } else {
          hi = mid;
        }
      }
      T_hi = lo;
    }
    diff_hi = calcQualityDiff(T_hi);
  }

  // Is there a sign change? diff = x_v - x_u rises with T (u_f climbs, so
  // x_u falls; v_g shrinks, so x_v grows), so a bracket means one root.
  if (diff_lo.diff * diff_hi.diff > 0) {
    // No crossing anywhere in the dome's T range. The state can still be
    // sitting ON the dome, where the two quality estimates agree to within
    // the saturation table's own resolution but the residual never changes
    // sign - accept an endpoint in that case, and only in that case.
    const tolerance = 1e-6;
    if (Math.abs(diff_lo.diff) < tolerance && diff_lo.x_v >= 0 && diff_lo.x_v <= 1) {
      const quality = Math.max(0, Math.min(1, (diff_lo.x_v + diff_lo.x_u) / 2));
      return { T: T_lo, P: P_sat_from_T(T_lo), quality };
    }
    if (Math.abs(diff_hi.diff) < tolerance && diff_hi.x_v >= 0 && diff_hi.x_v <= 1) {
      const quality = Math.max(0, Math.min(1, (diff_hi.x_v + diff_hi.x_u) / 2));
      return { T: T_hi, P: P_sat_from_T(T_hi), quality };
    }
    // Not a valid two-phase state. Store diagnostic info for error reporting.
    lastTwoPhaseFailure = { u, v, diff_lo, diff_hi, T_lo, T_hi };
    return null;
  }

  // ------------------------------------------------------------------------
  // Bisect until BOTH OUTPUTS of this function - quality and saturation
  // pressure - are pinned to a relative epsilon across the bracket.
  //
  // The stopping rule used to be an ABSOLUTE bracket width of 1 mK (or
  // |x_v - x_u| < 1e-6), and no tolerance on T alone can work here, because
  // the two outputs have OPPOSITE sensitivities to it:
  //
  //  - A cold tank whose headspace holds a few kg of steam sits at
  //    x ~ 4e-6: u is only ~10 J/kg above u_f while du_f/dT ~ 4190
  //    J/(kg*K), so one millikelvin is a THIRD of the whole quality budget
  //    (and 1e-6 of residual is a QUARTER of x). Bisection midpoints land
  //    on a dyadic grid of the initial bracket, so T came out quantized
  //    onto a 0.713 mK ladder (the dome's 373.90 K / 2^19), held there
  //    exactly for hundreds of ticks, and quality sawtoothed by up to 15% -
  //    a draining tank appeared to shed half a kilogram of steam in one
  //    tick, over and over, with mass, energy and volume perfectly smooth.
  //  - Meanwhile a quality-only tolerance would be far too loose the other
  //    way. At x ~ 0.5 and 300 C, holding quality to 1e-4 admits 0.03 K of
  //    slop, and dP_sat/dT there is 79 kPa/K: every grid rung would step the
  //    node's pressure by ~2 kPa, and a 1e-4 relative tolerance on quality
  //    lets the pressure ladder run to tens of kPa.
  //
  // So bound each output relatively, using the bracket endpoints already in
  // hand: the spread of the energy-based quality x_u and of the
  // volume-based quality x_v must each be within EPS_REL of the mean
  // quality, AND the spread of P_sat must be within EPS_REL of the mean
  // pressure. Whichever output is the fussy one at this state governs, and
  // the root is known to EPS_REL relative rather than 13%. (A straight line
  // across the last bracket then takes out the steps that would be left.)
  // EPS_REL is a RESOLUTION constant - it never reaches the answer, it only
  // says how finely the root is resolved.
  //
  // At EPS_REL = 1e-5 the tank state above needs the bracket down to
  // ~2e-8 K (34 probes) and a mid-quality 300 C state down to ~1e-3 K
  // (20 probes, where pressure is the binding output); converging all the
  // way to one ULP of T instead costs a flat ~50 for both. Across the pwr
  // and xe100 presets that averages 23-25 probes per solve against 50, and
  // the residual sawtooth it leaves is bounded at EPS_REL: the tank's worst
  // one-tick quality step over a 5000 s drain is 1.89e-2%, against 1.88e-2%
  // for the fully converged root and 15% for the old 1 mK cutoff. A state
  // at x = 0 exactly has no relative quality scale to resolve, so it falls
  // through to the floating-point backstop below and pays the full ~50;
  // that is 0.1-0.2% of solves in those presets.
  //
  // Interpolation is tempting and does not work here: the residual is wildly
  // asymmetric across the bracket. Its top end is the saturation data's last
  // point, a whisker below the critical point, where u_g - u_f collapses to
  // nothing and x_u = (u - u_f)/(u_g - u_f) blows up - for the cold tank
  // above, diff(273 K) = -0.027 while diff(647 K) = +2000. False position
  // weights its step by those two residuals, so it inches away from the near
  // endpoint in geometrically growing steps and needs ~48 probes to walk
  // 15 K, no better than bisecting the whole dome; and Brent's safeguard
  // buys nothing when EVERY interpolated step is the bad one. The way to
  // make interpolation pay would be a tighter STARTING bracket - a
  // two-phase state at T needs v_f(T) <= v, and v_f is monotone, so
  // inverting it would cap T near 550 K instead of 647 K for a tank like
  // this AND leave the residual O(1) at both ends. Not done here.
  //
  // Since bisection needs ~53 halvings to exhaust the widest possible
  // bracket, the 200-iteration budget cannot be spent by anything but a
  // bug, which is why running out of it throws rather than returning a
  // half-solved root.
  // ------------------------------------------------------------------------
  const EPS_REL = 1e-5;
  const MAX_ITER = 200;
  let best = Math.abs(diff_lo.diff) <= Math.abs(diff_hi.diff)
    ? { T: T_lo, d: diff_lo }
    : { T: T_hi, d: diff_hi };
  let P_lo = P_sat_from_T(T_lo);
  let P_hi = P_sat_from_T(T_hi);
  let converged = false;

  for (let iter = 0; iter < MAX_ITER; iter++) {
    // Both outputs bracketed to EPS_REL of their own magnitude?
    const xTol = EPS_REL * Math.abs(
      0.25 * (diff_lo.x_v + diff_lo.x_u + diff_hi.x_v + diff_hi.x_u));
    if (Math.abs(diff_hi.x_u - diff_lo.x_u) <= xTol &&
        Math.abs(diff_hi.x_v - diff_lo.x_v) <= xTol &&
        Math.abs(P_hi - P_lo) <= EPS_REL * 0.5 * (P_lo + P_hi)) {
      converged = true;
      break;
    }
    // Backstop for a state with no relative scale left to resolve (x = 0,
    // or a P_sat of zero): the bracket is at the resolution of a double.
    if (T_hi - T_lo <= 4 * Number.EPSILON * T_hi) { converged = true; break; }

    const T_mid = 0.5 * (T_lo + T_hi);
    // No representable T strictly inside the bracket: `best` is the answer.
    if (!(T_mid > T_lo && T_mid < T_hi)) { converged = true; break; }

    (globalThis as any).__tpProbes = ((globalThis as any).__tpProbes||0)+1;
    const diff_mid = calcQualityDiff(T_mid);
    if (Math.abs(diff_mid.diff) < Math.abs(best.d.diff)) best = { T: T_mid, d: diff_mid };
    if (diff_mid.diff === 0) { best = { T: T_mid, d: diff_mid }; converged = true; break; }

    // diff is monotone in T, so the smallest |diff| ever seen is always at a
    // CURRENT endpoint - which is why `best` is guaranteed to sit inside the
    // converged bracket, and so to satisfy the tolerances tested above.
    if (diff_lo.diff * diff_mid.diff < 0) {
      T_hi = T_mid;
      diff_hi = diff_mid;
      P_hi = P_sat_from_T(T_mid);
    } else {
      T_lo = T_mid;
      diff_lo = diff_mid;
      P_lo = P_sat_from_T(T_mid);
    }
  }

  if (!converged) {
    throw new Error(
      `[WaterProps v4] Two-phase root did not converge in ${MAX_ITER} iterations at ` +
      `u=${(u / 1e3).toFixed(9)} kJ/kg, v=${v.toExponential(12)} m³/kg. ` +
      `Bracket [${T_lo.toFixed(12)}, ${T_hi.toFixed(12)}] K is still ` +
      `${(T_hi - T_lo).toExponential(3)} K wide; residual x_v-x_u = ` +
      `${diff_lo.diff.toExponential(3)} .. ${diff_hi.diff.toExponential(3)}. ` +
      `A bisection cannot do this - the saturation table ` +
      `columns are probably not monotone over this range.`
    );
  }

  // The bracket is now so narrow that the residual is a straight line across it:
  // take the root of that line. (Left at the nearer end, the answer moved in steps
  // of the bracket's width as the state moved smoothly.)
  if (diff_lo.diff * diff_hi.diff < 0) {
    const T = T_lo - diff_lo.diff * (T_hi - T_lo) / (diff_hi.diff - diff_lo.diff);
    best = { T, d: calcQualityDiff(T) };
  }

  // Report the best-converged iterate. T, P and quality all come from the
  // SAME evaluation, so they are one consistent state.
  (globalThis as any).__tpCalls = ((globalThis as any).__tpCalls||0)+1;
  const quality = Math.max(0, Math.min(1, (best.d.x_v + best.d.x_u) / 2));
  return {
    T: best.T,
    P: P_sat_from_T(best.T),
    quality,
  };
}

// ============================================================================
// Sub-Triple-Point Region: Ice-Vapour, the Triple Line, and Sublimation
// ============================================================================
//
// WHY THIS EXISTS. Water colder than 273.16 K is not a corner case in a
// sandbox that runs gas-cooled plants: a helium loop blowing down from 70 to
// 2 bar expands its gas by a factor of 35, which is an isentropic temperature
// ratio of about 4 - 900 K in, ~217 K out. Whatever moisture the loop carried
// is frost at that point. Before this section the module simply had nothing
// there: the dome test returned "outside", the (u,v) solve refused, and the
// final validation threw for any T below the triple point, so a node driven to
// the dome's floor could not go lower and the solver rejected every step that
// tried. That is the "hx-1-shell pinned at 273.16 K" report.
//
// THE GEOMETRY. In (u, v) the sub-triple description is three curves and one
// triangle, all anchored to the saturation table's own triple-point row:
//
//   ICE LINE          v = V_ICE (constant, see RHO_ICE)
//                     u_ice(T) = u_f(T_t) - h_fus - cp_ice*(T_t - T)
//   VAPOUR-OVER-ICE   v_g(T) = Z_g * R_v * T / P_sub(T)
//                     u_g(T) = u_g(T_t) - cv_v*(T_t - T)
//   SUBLIMATION       P_sub(T), IAPWS-08 (below)
//
//   TRIPLE TRIANGLE   the three phases coexist ONLY at T = 273.16 K, so in
//                     (u,v) the triple "line" is the triangle whose vertices
//                     are the ice, saturated-liquid and saturated-vapour
//                     states at the triple point:
//                        A = (V_ICE,  u_ice(T_t))     ice
//                        B = (v_f,    u_f(T_t))       liquid
//                        C = (v_g,    u_g(T_t))       vapour
//                     Its B-C edge is EXACTLY the liquid-vapour dome's bottom
//                     edge (the same u_bottom(v) expression isInsideTwoPhaseDome
//                     uses, so no sliver of state space belongs to both or to
//                     neither), its A-C edge is the ice-vapour tie line at the
//                     triple point, and its A-B edge is the ice-liquid tie
//                     line. Inside it T and P are pinned at 273.16 K /
//                     611.657 Pa and the three phase fractions are the
//                     barycentric coordinates - warming through the triangle
//                     is melting at constant temperature.
//
//   ICE-VAPOUR        everything below the A-C edge and right of the ice
//                     line: the tie lines swept from T_MIN_MODEL to T_t.
//
// Above the A-C edge is the triangle, above the B-C edge is the liquid-vapour
// dome, so quality and phase are continuous across the dome's old floor.
//
// THE AEROSOL CONVENTION. An ice-vapour node is a well-mixed frost fog: no
// stratification, no liquid level, a draw takes the mixture, and the ice moves
// with the gas. It is therefore reported as phase 'vapor' with quality = 1 and
// the solid in `iceFraction`, which is exactly the vapour treatment at every
// consumer that asks "is this stratified / where is the level / what does a
// port at this elevation draw". A new phase VALUE was the alternative and
// would have been worse: `phase === 'vapor'` is tested in ~240 places, and a
// value none of them know would silently route a frost node into whichever
// branch happens to be the `else`.

/**
 * Sublimation pressure of ice Ih, IAPWS R14-08 (rev. 2011), eq. 6:
 *
 *   ln(P_sub/P_t) = (1/theta) * SUM a_i * theta^b_i,   theta = T/T_t
 *
 * Wagner, Riethmann, Feistel & Harvey, "New Equations for the Sublimation
 * Pressure and Melting Pressure of H2O Ice Ih", J. Phys. Chem. Ref. Data 40,
 * 043103 (2011). Certified 50 K <= T <= 273.16 K, and exact at the triple
 * point (the three a_i sum to zero there).
 *
 * A Clausius-Clapeyron fit would have been the shortcut and is ~15% low on
 * P_sub by 200 K, because h_sub is not constant - it falls from 2834 to
 * ~2790 kJ/kg over that range. The correlation costs three pow() calls and
 * has no such drift.
 */
export function sublimationPressure(T_K: number): number {
  const theta = T_K / T_TRIPLE;
  const s = -0.212144006e2 * Math.pow(theta, 0.333333333e-2)
          + 0.273203819e2 * Math.pow(theta, 0.120666667e1)
          - 0.610598130e1 * Math.pow(theta, 0.170333333e1);
  return P_TRIPLE * Math.exp(s / theta);
}

/** Inverse of sublimationPressure. P_sub is strictly increasing in T. */
function temperatureFromSublimationPressure(P: number): number {
  let lo = T_MIN_MODEL;
  let hi = T_TRIPLE;
  const P_lo = sublimationPressure(lo);
  if (!(P >= P_lo)) {
    throw new Error(
      `[WaterProps v4] Sublimation pressure ${P.toExponential(3)} Pa is below the model's ` +
      `floor ${P_lo.toExponential(3)} Pa (ice at ${T_MIN_MODEL} K). Nothing in this ` +
      `simulation should be that cold - check the caller's temperature/pressure bookkeeping.`);
  }
  for (let i = 0; i < 200; i++) {
    const mid = 0.5 * (lo + hi);
    if (!(mid > lo && mid < hi)) break;
    if (sublimationPressure(mid) <= P) lo = mid; else hi = mid;
    if (hi - lo <= 1e-12 * hi) break;
  }
  return 0.5 * (lo + hi);
}

/** Specific internal energy of ice Ih on the sublimation line (J/kg).
 *  Reference: u = u_f(273.16) from the saturation table (IAPWS sets it to
 *  zero), minus the enthalpy of fusion, minus sensible cooling of the solid.
 *  So u_ice is NEGATIVE everywhere - which is what makes a "negative internal
 *  energy is impossible" test wrong below the triple point. */
function iceEnergyAtT(T: number): number {
  return tripleAnchor!.u_f - H_FUSION - CP_ICE * (T_TRIPLE - T);
}

/** Specific internal energy of water vapour on the sublimation line (J/kg). */
function vaporOverIceEnergyAtT(T: number): number {
  return tripleAnchor!.u_g - cvVaporCold() * (T_TRIPLE - T);
}

/** Specific volume of water vapour on the sublimation line (m³/kg). */
function vaporOverIceVolumeAtT(T: number): number {
  return (tripleAnchor!.Z_g * R_WATER * T) / sublimationPressure(T);
}

/**
 * Latent heat of sublimation as an ENTHALPY difference (J/kg):
 *   h_sub = (u_g + P v_g) - (u_ice + P v_ice)
 * 2834 kJ/kg at the triple point, which is the textbook value and is also
 * exactly h_fg + h_fus there (2500.9 + 333.5). Nothing in this module assumes
 * that number - it falls out of the three curves above.
 */
export function latentHeatSublimation(T: number): number {
  loadDataSync();
  const P = sublimationPressure(T);
  const v_g = vaporOverIceVolumeAtT(T);
  return (vaporOverIceEnergyAtT(T) + P * v_g) - (iceEnergyAtT(T) + P * V_ICE);
}

/** The model's lowest temperature, and the pressure of ice there. Consumers
 *  that need a physical floor for a sanity guard should use these instead of
 *  the triple point. */
export const MODEL_MIN_TEMPERATURE = T_MIN_MODEL;
export function modelMinPressure(): number {
  return sublimationPressure(T_MIN_MODEL);
}
/** The lowest specific internal energy any state in this model can have
 *  (J/kg): ice at T_MIN_MODEL. NEGATIVE - IAPWS puts u = 0 at saturated
 *  liquid at the triple point, so everything colder is below zero. Any search
 *  bracket over the water's specific energy has to start here. */
export function modelMinSpecificEnergy(): number {
  loadDataSync();
  return iceEnergyAtT(T_MIN_MODEL);
}

/** The ice-vapour tie line evaluated at one temperature: both quality
 *  estimates for the query state, and the tie line's own endpoints. */
interface IceVaporTie {
  P: number;
  v_ice: number; v_g: number;
  u_ice: number; u_g: number;
  x_v: number; x_u: number; diff: number;
}

function iceVaporTieAt(T: number, u: number, v: number): IceVaporTie {
  const P = sublimationPressure(T);
  const v_g = (tripleAnchor!.Z_g * R_WATER * T) / P;
  const u_ice = iceEnergyAtT(T);
  const u_g = vaporOverIceEnergyAtT(T);
  const x_v = (v - V_ICE) / (v_g - V_ICE);
  const x_u = (u - u_ice) / (u_g - u_ice);
  return { P, v_ice: V_ICE, v_g, u_ice, u_g, x_v, x_u, diff: x_v - x_u };
}

/**
 * The lowest specific internal energy this model admits at specific volume v
 * (J/kg). At the ice-vapour end that is the tie line at T_MIN_MODEL; for
 * vapour too dilute for that tie line to reach, the vapour line's own energy
 * there; and for anything denser than ice, the triple point's u_f, because
 * bulk freezing is not modelled at all.
 *
 * Sanity guards elsewhere used to build this floor from the triple point
 * (u_min = x*u_g_triple), which is the reason a node whose water had gone to
 * frost saw every step rejected: the true floor at v = 100 m³/kg is
 * -584 kJ/kg, not +1150.
 */
export function minimumSpecificEnergy(v: number): number {
  loadDataSync();
  if (v <= V_ICE) return tripleAnchor!.u_f;
  const tie = iceVaporTieAt(T_MIN_MODEL, 0, v);
  if (tie.x_v >= 1) return tie.u_g;
  return tie.u_ice + tie.x_v * (tie.u_g - tie.u_ice);
}

/** Barycentric decomposition of a point inside the triple triangle. */
interface TripleLineState {
  T: number; P: number;
  iceFraction: number; liquidFraction: number; vaporFraction: number;
}

/**
 * Is (u, v) inside the triple triangle A(ice) B(liquid) C(vapour)?
 *
 * The B-C test reuses the liquid-vapour dome's own u_bottom(v) expression
 * verbatim, so the triangle's roof and the dome's floor are the same line to
 * the last bit. The A-C and A-B edges are the ice-vapour and ice-liquid tie
 * lines at the triple point.
 */
function findTripleLineState(u: number, v: number): TripleLineState | null {
  const a = tripleAnchor!;
  const v_A = V_ICE, u_A = iceEnergyAtT(T_TRIPLE);
  const v_B = a.v_f, u_B = a.u_f;
  const v_C = a.v_g, u_C = a.u_g;

  // Outside the triangle's v extent - cheapest possible rejection, and it is
  // what keeps every compressed-liquid query (v < v_f) out of the arithmetic.
  if (v < v_B || v > v_C) return null;

  // Roof: the dome's bottom edge, same expression as isInsideTwoPhaseDome.
  const t_BC = (v - v_B) / (v_C - v_B);
  if (u > u_B + t_BC * (u_C - u_B)) return null;

  // Floor on the dilute side: the ice-vapour tie line at the triple point.
  const t_AC = (v - v_A) / (v_C - v_A);
  if (u < u_A + t_AC * (u_C - u_A)) return null;

  // Dense side: the ice-liquid tie line. Written as a cross product so no
  // range logic is needed for a query whose u lies outside [u_A, u_B].
  // The interior is on C's side of A-B, which is the positive side.
  const crossAB = (v_A - v_B) * (u - u_B) - (u_A - u_B) * (v - v_B);
  if (crossAB < 0) return null;

  // Barycentric coordinates: mass fractions of ice, liquid and vapour.
  const det = (v_B - v_A) * (u_C - u_A) - (v_C - v_A) * (u_B - u_A);
  const liquidFraction = ((v - v_A) * (u_C - u_A) - (v_C - v_A) * (u - u_A)) / det;
  const vaporFraction = ((v_B - v_A) * (u - u_A) - (v - v_A) * (u_B - u_A)) / det;
  const iceFraction = 1 - liquidFraction - vaporFraction;
  return {
    T: T_TRIPLE,
    P: a.P,
    iceFraction,
    liquidFraction,
    vaporFraction,
  };
}

/** What the sub-triple geometry says about a point that is NOT inside the
 *  liquid-vapour dome and NOT inside the triple triangle. */
type SubTripleVerdict =
  /** Warmer than the triple point at this v: not our business. */
  | { kind: 'above-triple' }
  /** Frost fog: ice + vapour in equilibrium on the sublimation line. */
  | { kind: 'ice-vapor'; T: number; P: number; vaporFraction: number }
  /** Beyond the vapour-over-ice line: single-phase vapour whose pressure is
   *  below P_sub(T). Not sub-triple two-phase; hand it to the vapour path. */
  | { kind: 'superheated-over-ice' }
  /** Colder than the model's floor. */
  | { kind: 'below-model-floor'; T_tie: number; u_tie: number }
  /** Denser than ice and below the triple line: a pipe of water going solid. */
  | { kind: 'bulk-freezing' };

/**
 * Locate (u, v) against the ice-vapour tie lines.
 *
 * The residual diff(T) = x_v(T) - x_u(T) is STRICTLY INCREASING in T for any
 * v > V_ICE, which is worth spelling out because it is what makes one
 * bisection sufficient and unambiguous: v_g(T) shrinks as T rises (P_sub grows
 * 8%/K at the triple point against 0.4%/K for T) so x_v rises, while u_ice(T)
 * rises and (u_g - u_ice)(T) shrinks so x_u falls. One root at most, ever.
 *
 * A sign change alone is NOT enough to call a point two-phase, though - a very
 * dilute superheated vapour brackets a root too, at a quality above 1. The
 * verdict is therefore taken from the ROOT'S QUALITY, which is the purely
 * geometric statement "does the point lie ON a tie line, between its two
 * ends", not from the residual's sign.
 */
function classifySubTriple(u: number, v: number): SubTripleVerdict {
  if (v <= V_ICE) {
    // Denser than ice: no tie line reaches here, so the only question is
    // whether the state is below the triple point at all. The 273.16 K
    // boundary on this side is the triangle's ice-liquid edge between v_f and
    // v_ice, and denser than v_f there is no ice-liquid mixture - the 273.16 K
    // compressed-liquid isotherm takes over, and it is very nearly vertical in
    // (u,v) (u rises ~2 kJ/kg from saturation to 100 MPa), so u_f(T_triple) is
    // the boundary. That last step is the only approximation in this whole
    // section, and all it decides is WHICH loud error a state gets: both sides
    // of it are outside what the model represents.
    const a = tripleAnchor!;
    let u_boundary: number;
    if (v >= a.v_f) {
      const t = (v - a.v_f) / (V_ICE - a.v_f);
      u_boundary = a.u_f + t * (iceEnergyAtT(T_TRIPLE) - a.u_f);
    } else {
      u_boundary = a.u_f;
    }
    return u < u_boundary ? { kind: 'bulk-freezing' } : { kind: 'above-triple' };
  }

  let tie_lo = iceVaporTieAt(T_MIN_MODEL, u, v);
  let tie_hi = iceVaporTieAt(T_TRIPLE, u, v);

  // Root above the triple point: nothing sub-triple here.
  if (tie_hi.diff < 0) return { kind: 'above-triple' };

  // Root below the model's floor - or off the dilute end of the coldest tie
  // line, which is a different thing entirely. x_v(T_MIN) tells them apart:
  // at or inside the tie line's vapour end the state really is colder than
  // T_MIN; beyond it, the tie line simply does not reach this specific volume
  // and the state is single-phase vapour.
  if (tie_lo.diff > 0) {
    if (tie_lo.x_v <= 1) {
      return {
        kind: 'below-model-floor',
        T_tie: T_MIN_MODEL,
        u_tie: tie_lo.u_ice + tie_lo.x_v * (tie_lo.u_g - tie_lo.u_ice),
      };
    }
    return { kind: 'superheated-over-ice' };
  }

  // ------------------------------------------------------------------------
  // Same bisection findTwoPhaseState uses, with the ice line in place of the
  // liquid line, and the same relative TWO-OUTPUT stopping rule: bound the
  // spread of both quality estimates AND of the pressure across the bracket,
  // each relative to its own magnitude. The reason is the same one written up
  // at length there - a tolerance on T alone cannot work when the two outputs
  // have opposite sensitivities to it - and it is sharper down here, because
  // dP_sub/P_sub is 8%/K at the triple point and 25%/K at 150 K, an order of
  // magnitude stiffer in pressure than the liquid-vapour line.
  // ------------------------------------------------------------------------
  const EPS_REL = 1e-5;
  const MAX_ITER = 200;
  let T_lo = T_MIN_MODEL;
  let T_hi = T_TRIPLE;
  let best = Math.abs(tie_lo.diff) <= Math.abs(tie_hi.diff)
    ? { T: T_lo, tie: tie_lo } : { T: T_hi, tie: tie_hi };
  let converged = false;

  for (let iter = 0; iter < MAX_ITER; iter++) {
    const xTol = EPS_REL * Math.abs(
      0.25 * (tie_lo.x_v + tie_lo.x_u + tie_hi.x_v + tie_hi.x_u));
    if (Math.abs(tie_hi.x_u - tie_lo.x_u) <= xTol &&
        Math.abs(tie_hi.x_v - tie_lo.x_v) <= xTol &&
        Math.abs(tie_hi.P - tie_lo.P) <= EPS_REL * 0.5 * (tie_lo.P + tie_hi.P)) {
      converged = true;
      break;
    }
    if (T_hi - T_lo <= 4 * Number.EPSILON * T_hi) { converged = true; break; }
    const T_mid = 0.5 * (T_lo + T_hi);
    if (!(T_mid > T_lo && T_mid < T_hi)) { converged = true; break; }

    const tie_mid = iceVaporTieAt(T_mid, u, v);
    if (Math.abs(tie_mid.diff) < Math.abs(best.tie.diff)) best = { T: T_mid, tie: tie_mid };
    if (tie_mid.diff === 0) { best = { T: T_mid, tie: tie_mid }; converged = true; break; }
    if (tie_lo.diff * tie_mid.diff < 0) { T_hi = T_mid; tie_hi = tie_mid; }
    else { T_lo = T_mid; tie_lo = tie_mid; }
  }

  if (!converged) {
    throw new Error(
      `[WaterProps v4] Ice-vapour root did not converge in ${MAX_ITER} iterations at ` +
      `u=${(u / 1e3).toFixed(9)} kJ/kg, v=${v.toExponential(12)} m³/kg. Bracket ` +
      `[${T_lo.toFixed(12)}, ${T_hi.toFixed(12)}] K, residual x_v-x_u = ` +
      `${tie_lo.diff.toExponential(3)} .. ${tie_hi.diff.toExponential(3)}. ` +
      `diff(T) is strictly increasing by construction, so a bisection cannot ` +
      `fail here without a broken sublimation curve.`);
  }

  const x = 0.5 * (best.tie.x_v + best.tie.x_u);
  // Beyond the vapour end of the tie line: the state is a vapour at a
  // pressure below P_sub(T), i.e. genuinely superheated over ice.
  if (x > 1) return { kind: 'superheated-over-ice' };
  return { kind: 'ice-vapor', T: best.T, P: best.tie.P, vaporFraction: x };
}

// ============================================================================
// Spatial Index for Grid Lookup
// ============================================================================

// ---------------------------------------------------------------------------
// Inverse vapor lookup: (u, lnP) -> logV estimate (perf, approved 2026-08-19).
//
// Root-finders like otsg.ts's superheatedV invert the forward P(u, v) surface
// by bisecting calculateState probes - 5-17 MLS interpolations per inversion,
// millions per simulated second. The grid already holds (u, P, v) for every
// vapor point, so an inverse-distance estimate over (u, lnP) gives v to a few
// tenths of a percent in ONE cheap query; the caller then verifies and
// polishes against the ordinary forward surface, converging to exactly the
// same answer as before with ~3 probes instead of ~17. This index is an
// ACCELERATOR only - no result anywhere comes from it directly.
// ---------------------------------------------------------------------------
const INV_CELL_U = 100;      // kJ/kg per cell
const INV_CELL_LNP = 0.35;   // ln(MPa) per cell
let inverseVaporGrid: Map<number, GridPoint[]> | null = null;

function invCellKey(u_kJkg: number, lnP: number): number {
  const cx = Math.floor(u_kJkg / INV_CELL_U);
  const cy = Math.floor(lnP / INV_CELL_LNP);
  return (cx + 512) * 8192 + (cy + 512);
}

function buildInverseVaporGrid(): void {
  inverseVaporGrid = new Map();
  for (const pt of gridPoints) {
    if (pt.region === 'compressed_liquid') continue;
    const key = invCellKey(pt.u, pt.lnP);
    let cell = inverseVaporGrid.get(key);
    if (!cell) { cell = []; inverseVaporGrid.set(key, cell); }
    cell.push(pt);
  }
}

/**
 * Estimate the specific volume of vapor/supercritical water at (u, P), or
 * null when the neighborhood is empty. Inverse-distance in (u, lnP); the
 * caller MUST verify against the forward surface - see the header above.
 */
export function estimateVaporV(u_Jkg: number, P_Pa: number): number | null {
  loadDataSync();
  if (!inverseVaporGrid) buildInverseVaporGrid();
  const u = u_Jkg / 1000;
  const lnP = Math.log(P_Pa / 1e6);
  const bx = Math.floor(u / INV_CELL_U);
  const by = Math.floor(lnP / INV_CELL_LNP);
  let wSum = 0, vSum = 0, n = 0;
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      const cell = inverseVaporGrid!.get((bx + dx + 512) * 8192 + (by + dy + 512));
      if (!cell) continue;
      for (let i = 0; i < cell.length; i++) {
        const pt = cell[i];
        const du = (u - pt.u) / INV_CELL_U;
        const dp = (lnP - pt.lnP) / INV_CELL_LNP;
        const d2 = du * du + dp * dp + 1e-9;
        const w = 1 / d2;
        wSum += w;
        vSum += w * pt.logV;
        n++;
      }
    }
  }
  if (n < 3) return null;
  return Math.pow(10, vSum / wSum);
}

function getCellKey(logV: number, u_kJkg: number): number {
  const cellX = Math.floor(logV / GRID_CELL_SIZE_LOGV);
  const cellY = Math.floor(u_kJkg / GRID_CELL_SIZE_U);
  // Numeric key: string keys cost an allocation and a string hash per Map
  // probe, and the neighbor gather does 25 probes per interpolation. The
  // offsets keep both terms positive for any physical cell index.
  return (cellX + 512) * 8192 + (cellY + 512);
}

/**
 * Build the saturation curve in (v, u) space.
 * This is a single continuous curve combining the liquid and vapor lines,
 * sorted by v (ascending).
 *
 * The curve goes: liquid line (low v to v_c) then vapor line (v_c to high v).
 */
function buildSaturationCurve(): void {
  if (!saturationDome) return;

  // Flat columns and the T index are mirrors of the same raw table, so they
  // are rebuilt here - the one place every load path already goes through.
  buildSaturationTables();

  const rawData = saturationDome.raw_data;
  saturationCurve = [];

  // Add liquid line points (v_f, u_f) - these increase in v with temperature
  for (const pt of rawData) {
    saturationCurve.push({
      v: pt.v_f,
      u: pt.u_f * 1000,  // Convert kJ/kg to J/kg
    });
  }

  // Add vapor line points (v_g, u_g) in reverse order - v_g decreases with temperature,
  // so reversing gives us ascending v order continuing from where liquid line ended
  for (let i = rawData.length - 1; i >= 0; i--) {
    const pt = rawData[i];
    // Skip if this v_g equals the last v_f (at critical point they meet)
    if (saturationCurve.length > 0 && Math.abs(pt.v_g - saturationCurve[saturationCurve.length - 1].v) < 1e-9) {
      continue;
    }
    saturationCurve.push({
      v: pt.v_g,
      u: pt.u_g * 1000,  // Convert kJ/kg to J/kg
    });
  }

  // Sort by v to ensure binary search works correctly
  saturationCurve.sort((a, b) => a.v - b.v);

  // Flat mirror of the curve plus its index. Values are copied verbatim, so
  // the interpolation sees the exact doubles it saw before.
  const nCurve = saturationCurve.length;
  curveV = new Float64Array(nCurve);
  curveU = new Float64Array(nCurve);
  for (let i = 0; i < nCurve; i++) {
    curveV[i] = saturationCurve[i].v;
    curveU[i] = saturationCurve[i].u;
  }

  // The index assumes a query's bracket moves monotonically with v, which
  // needs strictly increasing v. Equal neighbours would also make the
  // interpolation below divide by zero, so refuse to run rather than
  // silently returning Infinity from the dome test.
  for (let i = 1; i < nCurve; i++) {
    if (!(curveV[i] > curveV[i - 1])) {
      throw new Error(`[WaterProps v4] Saturation curve is not strictly increasing in v: ` +
        `index ${i - 1} has v=${curveV[i - 1]}, index ${i} has v=${curveV[i]}. ` +
        `findSaturationU cannot bracket such a curve.`);
    }
  }

  curveIndex = buildLogBucketIndex(2048, curveV[0], curveV[nCurve - 1], curveBracket);

  // v_g runs the other way (it falls as T rises) and lives in the raw table,
  // whose flat columns buildSaturationTables has already made.
  const nSat = satV_g.length;
  for (let i = 1; i < nSat; i++) {
    if (!(satV_g[i] < satV_g[i - 1])) {
      throw new Error(`[WaterProps v4] Saturated vapour volume is not strictly decreasing: ` +
        `index ${i - 1} has v_g=${satV_g[i - 1]}, index ${i} has v_g=${satV_g[i]}. ` +
        `The v = v_g(T) inversion cannot bracket such a column.`);
    }
  }
  vgIndex = buildLogBucketIndex(2048, satV_g[nSat - 1], satV_g[0], vgBracket);
}

/**
 * The plain binary search findSaturationU has always run, over the flat
 * curve. Kept as its own function because the index is built by running it
 * at the bucket edges - the index can only ever agree with it.
 */
function curveBracket(v: number): number {
  let lo = 0;
  let hi = curveV.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (curveV[mid] <= v) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return lo;
}

/** The same, for the descending v_g column. */
function vgBracket(v: number): number {
  let lo = 0;
  let hi = satV_g.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (satV_g[mid] > v) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return lo;
}

/**
 * Bracket a key using its log bucket index: jump to the bucket, then run the
 * same binary search over the narrowed range. Returns the same index the
 * full-range search would.
 */
function bracketVia(idx: LogBucketIndex, key: number, column: Float64Array, ascending: boolean): number {
  // Bucket domain guard, not a value clamp: callers have already rejected
  // keys outside the column, so this only absorbs the rounding of log10 at
  // the very ends of the range. Landing in a neighbouring bucket would still
  // give the right answer - the search below re-derives it - but landing
  // outside the array would read past it.
  let b = ((Math.log10(key) - idx.log0) * idx.scale) | 0;
  if (b < 0) b = 0; else if (b > idx.buckets) b = idx.buckets;
  let lo = idx.lo[b];
  let hi = idx.hi[b];
  const last = column.length - 1;
  if (hi > last) hi = last;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (ascending ? column[mid] <= key : column[mid] > key) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function buildSpatialIndex(): void {
  if (gridPoints.length === 0) return;

  spatialIndex = {
    liquidPoints: [],
    vaporPoints: [],
    supercriticalPoints: [],
    liquidGrid: new Map(),
    vaporGrid: new Map(),
    liquidBlocks: new Map(),
    vaporBlocks: new Map(),
    liquidNear: EMPTY_NEAR_SOA,
    vaporNear: EMPTY_NEAR_SOA,
  };

  for (const pt of gridPoints) {
    const logV = Math.log10(pt.v);
    pt.logV = logV;
    pt.lnP = Math.log(pt.P_MPa);
    const key = getCellKey(logV, pt.u);

    if (pt.region === 'compressed_liquid') {
      spatialIndex.liquidPoints.push(pt);

      if (!spatialIndex.liquidGrid.has(key)) {
        spatialIndex.liquidGrid.set(key, []);
      }
      spatialIndex.liquidGrid.get(key)!.push(pt);
    } else if (pt.region === 'vapor') {
      spatialIndex.vaporPoints.push(pt);

      if (!spatialIndex.vaporGrid.has(key)) {
        spatialIndex.vaporGrid.set(key, []);
      }
      spatialIndex.vaporGrid.get(key)!.push(pt);
    } else {
      spatialIndex.supercriticalPoints.push(pt);
      // Supercritical goes in vapor grid for now
      if (!spatialIndex.vaporGrid.has(key)) {
        spatialIndex.vaporGrid.set(key, []);
      }
      spatialIndex.vaporGrid.get(key)!.push(pt);
    }
  }

  // Pre-gather each cell's 5x5 block, for every cell whose block is
  // non-empty - that is the occupied set DILATED by 2, because a query can
  // legitimately land in an empty cell whose neighbors hold points. Built in
  // exactly the dx/dy order the per-query gather used, so the candidate list
  // is point-for-point and order-for-order what it always was: the MLS sums
  // accumulate in this order and the near-coincident-point early return
  // takes the first match, so order is part of the answer, not a detail.
  spatialIndex.liquidNear = buildCellBlocks(spatialIndex.liquidGrid, spatialIndex.liquidBlocks);
  spatialIndex.vaporNear = buildCellBlocks(spatialIndex.vaporGrid, spatialIndex.vaporBlocks);

  console.log(`[WaterProps v4] Spatial index built: ${spatialIndex.liquidPoints.length} liquid, ` +
    `${spatialIndex.vaporPoints.length} vapor, ${spatialIndex.supercriticalPoints.length} supercritical`);

  // Build the hot edge of the vapor/supercritical grid: max-u point per
  // HOT_EDGE_BIN_LOGV slice of logV (see the constant for why not per cell)
  const edgeByCell = new Map<number, VaporHotEdgePoint>();
  for (const pt of [...spatialIndex.vaporPoints, ...spatialIndex.supercriticalPoints]) {
    const logV = Math.log10(pt.v);
    const cellX = Math.floor(logV / HOT_EDGE_BIN_LOGV);
    const u_J = pt.u * 1000;
    const existing = edgeByCell.get(cellX);
    if (!existing || u_J > existing.u) {
      edgeByCell.set(cellX, { cellX, logV, u: u_J, T_K: pt.T_K, P_Pa: pt.P_MPa * 1e6 });
    }
  }
  vaporHotEdge = Array.from(edgeByCell.values()).sort((a, b) => a.cellX - b.cellX);

  // The most dilute column, for idealGasApproximation (see DiluteColumn).
  let vMax = 0;
  for (const pt of spatialIndex.vaporPoints) if (pt.v > vMax) vMax = pt.v;
  const column = spatialIndex.vaporPoints
    .filter(pt => pt.v > vMax * (1 - 1e-9))
    .sort((a, b) => a.u - b.u);
  for (let i = 1; i < column.length; i++) {
    if (!(column[i].u > column[i - 1].u && column[i].T_K > column[i - 1].T_K)) {
      throw new Error(
        `[WaterProps v4] The steam table's most dilute column (v=${vMax} m³/kg) is not ` +
        `monotone: T=${column[i - 1].T_K} K at u=${column[i - 1].u} kJ/kg is followed by ` +
        `T=${column[i].T_K} K at u=${column[i].u} kJ/kg. Dilute steam reads T(u) from this ` +
        `column, so it must rise strictly.`);
    }
  }
  if (column.length < 2) {
    throw new Error(
      `[WaterProps v4] The steam table's most dilute column (v=${vMax} m³/kg) has ` +
      `${column.length} point(s); dilute steam needs it to read T(u) from.`);
  }
  diluteColumn = {
    v: vMax,
    u: Float64Array.from(column, pt => pt.u * 1000),
    T: Float64Array.from(column, pt => pt.T_K),
    Pv: Float64Array.from(column, pt => pt.P_MPa * 1e6 * pt.v),
  };
}

const EMPTY_NEAR_SOA: NearSoA = {
  xy: new Float64Array(0),
  vals: new Float64Array(0),
  idx: new Int32Array(0),
};

/**
 * Gather one phase's 5x5 cell blocks and pack their sub-cell candidate lists
 * into the phase's flat NearSoA. Returns that SoA; the blocks map is filled
 * in place.
 */
function buildCellBlocks(
  grid: Map<number, GridPoint[]>,
  blocks: Map<number, CellBlock>
): NearSoA {
  // Deduplicated point table for this phase, and each point's index in it.
  const xyParts: number[] = [];
  const valParts: number[] = [];
  const indexOf = new Map<GridPoint, number>();
  for (const cellPoints of grid.values()) {
    for (const pt of cellPoints) {
      if (indexOf.has(pt)) continue;
      indexOf.set(pt, xyParts.length / 2);
      xyParts.push(pt.logV, pt.u);
      valParts.push(pt.T_K, pt.lnP, pt.P_MPa);
    }
  }

  // Candidate indices accumulate here and are frozen into a typed array at
  // the end - the total count is not known until every block is gathered.
  const idxParts: number[] = [];

  const wanted = new Set<number>();
  for (const key of grid.keys()) {
    const cellX = Math.floor(key / 8192) - 512;
    const cellY = (key % 8192) - 512;
    for (let dx = -2; dx <= 2; dx++) {
      for (let dy = -2; dy <= 2; dy++) {
        wanted.add((cellX + dx + 512) * 8192 + (cellY + dy + 512));
      }
    }
  }
  for (const key of wanted) {
    const cellX = Math.floor(key / 8192) - 512;
    const cellY = (key % 8192) - 512;
    const gathered: GridPoint[] = [];
    for (let dx = -2; dx <= 2; dx++) {
      for (let dy = -2; dy <= 2; dy++) {
        const cellPoints = grid.get((cellX + dx + 512) * 8192 + (cellY + dy + 512));
        if (cellPoints) {
          for (let i = 0; i < cellPoints.length; i++) gathered.push(cellPoints[i]);
        }
      }
    }
    if (gathered.length === 0) continue;

    let vMin = Infinity;
    let vMax = -Infinity;
    for (const pt of gathered) {
      if (pt.v < vMin) vMin = pt.v;
      if (pt.v > vMax) vMax = pt.v;
    }

    // Sub-cell candidate filter. A grid point can contribute to a query
    // only if its distSq beats the support test (distSq < R_SQ), and every
    // query inside sub-rectangle S is at least dist(point, S) away from
    // the point - so a point with dist(point, S) >= R can be dropped from
    // S's candidate list without changing any query result. The relative
    // pad is many orders above ulp level, so float rounding in this
    // rectangle math can never disagree with the query loop's own distSq;
    // padding is pure conservatism (a kept point that then fails the
    // support test contributes nothing, exactly as it always did).
    const R_PAD = MLS_R * (1 + 1e-6);
    const R_PAD_SQ = R_PAD * R_PAD;
    const nearOff = new Int32Array(4);
    const nearLen = new Int32Array(4);
    const halfX = GRID_CELL_SIZE_LOGV / 2;
    const halfY = GRID_CELL_SIZE_U / 2;
    for (let sy = 0; sy < 2; sy++) {
      for (let sx = 0; sx < 2; sx++) {
        const x0 = cellX * GRID_CELL_SIZE_LOGV + sx * halfX;
        const x1 = x0 + halfX;
        const y0 = (cellY * GRID_CELL_SIZE_U + sy * halfY) * MLS_U_SCALE;
        const y1 = (cellY * GRID_CELL_SIZE_U + (sy + 1) * halfY) * MLS_U_SCALE;
        const slot = sy * 2 + sx;
        nearOff[slot] = idxParts.length;
        let n = 0;
        for (const pt of gathered) {
          const ptY = pt.u * MLS_U_SCALE;
          const ddx = Math.max(0, x0 - pt.logV, pt.logV - x1);
          const ddy = Math.max(0, y0 - ptY, ptY - y1);
          if (ddx * ddx + ddy * ddy < R_PAD_SQ) {
            // Same points, same relative order as the GridPoint list this
            // replaces - now referenced by table index.
            idxParts.push(indexOf.get(pt)!);
            n++;
          }
        }
        nearLen[slot] = n;
      }
    }

    blocks.set(key, { all: gathered, vMin, vMax, nearOff, nearLen });
  }

  return {
    xy: Float64Array.from(xyParts),
    vals: Float64Array.from(valParts),
    idx: Int32Array.from(idxParts),
  };
}

// ============================================================================
// Grid-Based Interpolation
// ============================================================================

/**
 * Interpolate T and P from nearby grid points using moving least squares.
 *
 * The old scheme was inverse-distance weighting truncated to a 3x3 block of
 * spatial-index cells. That had two coupled defects:
 * - The interpolant JUMPED (by up to ~3 bar in P) whenever the query crossed
 *   a cell boundary and grid points popped in/out of the candidate set.
 * - Its apparent gradients came mostly from relative-weight shifts among FAR
 *   points (the vapor grid holds only ~1-2 points per cell), so locally the
 *   surface was nearly flat around each grid point with spurious steps
 *   between - exactly the facet noise that continuously excites acoustic
 *   modes in the flow solver and caps the timestep.
 *
 * Moving least squares fixes both: fit a local linear model
 *
 *   f(x, y) = a + b*x + c*y,   x = logV - logV_query, y = (u - u_query)*scale
 *
 * by weighted least squares over nearby grid points and evaluate at the query
 * (= coefficient a). Fitted fields are T and ln(P): for an ideal gas at fixed
 * T, ln P is exactly linear in logV, so a linear model in these variables
 * reproduces vapor behavior nearly exactly and P stays positive by
 * construction.
 *
 * Weights use a Wendland C² taper with a near-singular core:
 *
 *   w = (1 - q)^4 (4q + 1) / (d² + eps),   q = d/R,   w = 0 for q >= 1
 *
 * - The taper reaches zero WITH zero slope at radius R = 2 cells in the
 *   normalized metric, and the pre-gathered 5x5 block search fully
 *   covers that radius - so the fitted surface is C¹: points can never enter
 *   or leave the support discontinuously.
 * - The near-singular core makes the fit pass (almost) exactly through grid
 *   points, preserving agreement with the steam tables.
 *
 * If the support holds fewer than 3 points or the normal equations are
 * ill-conditioned (collinear points, grid fringe), fall back to plain
 * inverse-distance weighting over the search block - the pre-existing
 * behavior - rather than failing states that previously resolved.
 */
function interpolateFromGrid(
  u: number,
  v: number,
  phase: 'liquid' | 'vapor'
): { T: number; P: number; dlnPdlogV?: number } | null {
  if (!spatialIndex) return null;

  const logV = Math.log10(v);
  const u_kJkg = u / 1000;

  // The cell's 5x5 block - covering the smooth-taper support radius of 2
  // cells, so a grid point can never pop in or out of the candidate set
  // while its taper weight is still nonzero - was pre-gathered when the
  // index was built (see buildSpatialIndex). Its arrays are SHARED and must
  // never be mutated.
  const blocks = phase === 'liquid' ? spatialIndex.liquidBlocks : spatialIndex.vaporBlocks;
  const cellX = Math.floor(logV / GRID_CELL_SIZE_LOGV);
  const cellY = Math.floor(u_kJkg / GRID_CELL_SIZE_U);
  const block = blocks.get((cellX + 512) * 8192 + (cellY + 512));
  if (block === undefined) {
    return null;
  }

  // The MLS accumulation loop scans only this sub-cell's candidate list -
  // the points that can possibly pass its support test (see the CellBlock
  // filter in buildSpatialIndex). The midline comparisons reproduce the
  // build-time decomposition; the filter's pad absorbs any ulp-level
  // disagreement for a query sitting exactly on a midline.
  const halfCell = GRID_CELL_SIZE_LOGV / 2;
  const sx = logV - cellX * GRID_CELL_SIZE_LOGV >= halfCell ? 1 : 0;
  const sy = u_kJkg - cellY * GRID_CELL_SIZE_U >= GRID_CELL_SIZE_U / 2 ? 1 : 0;
  const slot = sy * 2 + sx;
  const soa = phase === 'liquid' ? spatialIndex.liquidNear : spatialIndex.vaporNear;
  const soaXY = soa.xy;
  const soaVals = soa.vals;
  const soaIdx = soa.idx;
  const nearStart = block.nearOff[slot];
  const nearCount = block.nearLen[slot];

  // Scale factors to make logV and u comparable
  // logV range: about -3 to 2 (5 units)
  // u range: about 0 to 6300 kJ/kg (6300 units)
  // Scale u down by ~600 to make them comparable
  const U_SCALE = MLS_U_SCALE;

  // Taper support radius: two cells in the normalized metric (covered by the
  // pre-gathered 5x5 block, and by construction by the candidate list)
  const R = MLS_R;
  const R_SQ = MLS_R_SQ;
  const EPS = 1e-10; // regularizes the singular core; keeps fit near-interpolating

  // Weighted normal equations for basis [1, x, y]:
  // S * [a b c]^T = m for each fitted field
  let S00 = 0, S01 = 0, S02 = 0, S11 = 0, S12 = 0, S22 = 0;
  let mT0 = 0, mT1 = 0, mT2 = 0;
  let mP0 = 0, mP1 = 0, mP2 = 0;
  let supportCount = 0;

  // Walks the packed candidate stream (see NearSoA): coordinates are read for
  // every candidate, values only for the ones that clear the support test.
  for (let i = 0; i < nearCount; i++) {
    const p = soaIdx[nearStart + i];
    const xi = p * 2;
    const x = logV - soaXY[xi];
    const y = (u_kJkg - soaXY[xi + 1]) * U_SCALE;
    const distSq = x * x + y * y;

    if (distSq < 1e-12) {
      // Almost exactly on a point
      const vi = p * 3;
      return { T: soaVals[vi], P: soaVals[vi + 2] * 1e6 };
    }

    // Support test in SQUARED distance, so a point outside the taper radius
    // never pays for a sqrt - and most of a 5x5 block is outside it. Exact in
    // real arithmetic (sqrt(d)/R >= 1 <=> d >= R^2); in floating point the two
    // can disagree by an ulp for a point sitting exactly on the radius, and
    // such a point enters with taper = (1-q)^4 * ... = 0, contributing exactly
    // 0.0 to every sum but incrementing supportCount. That can only matter if
    // it carries the count across the >= 3 threshold, which is a fit through
    // three points where one has zero weight - already degenerate, and the
    // pivot guards below reject it.
    if (distSq >= R_SQ) continue;
    const q = Math.sqrt(distSq) / R;

    const oneMinusQ = 1 - q;
    const taper = oneMinusQ * oneMinusQ * oneMinusQ * oneMinusQ * (4 * q + 1);
    const w = taper / (distSq + EPS);
    const vi = p * 3;
    const T_K = soaVals[vi];
    const lnP = soaVals[vi + 1];

    supportCount++;
    S00 += w;
    S01 += w * x;
    S02 += w * y;
    S11 += w * x * x;
    S12 += w * x * y;
    S22 += w * y * y;
    mT0 += w * T_K;
    mT1 += w * T_K * x;
    mT2 += w * T_K * y;
    mP0 += w * lnP;
    mP1 += w * lnP * x;
    mP2 += w * lnP * y;
  }

  // Never EXTRAPOLATE the vapor grid in v. Outside the grid's v coverage the
  // fit degenerates into a staircase: at v = 351 m³/kg (the grid stops at 210)
  // it returned dT/du ~ 0.1-0.2 K per kJ/kg punctuated by 10-40 K steps, where
  // the true value is a clean 0.67 - and it even produced pressures below the
  // grid path's own validity floor. The vapor branch has a physically anchored
  // ideal-gas extension for exactly this region, so hand off to it.
  //
  // Only v is required here, NOT u. The grid's vapor points start AT the
  // saturated-vapour line, so a state just above the dome legitimately has no
  // grid points below it in u; demanding u-bracketing would reject the whole
  // near-saturation band. Extrapolating slightly in u is safe anyway - the MLS
  // fits a plane and carries the local trend. (The u-bracket does matter for
  // the degenerate fallback below; see there.)
  //
  // Applied to the VAPOR grid only. The liquid grid is dense, has no
  // equivalent physical extension to fall back on, and its own
  // saturation-anchored path is tried before it.
  //
  // The bracket is over the WHOLE 5x5 block (as it always was), not just the
  // sub-cell candidates: "some block point has pt.v <= v" is exactly
  // vMin <= v, and "some block point has pt.v > v" is exactly vMax > v, with
  // vMin/vMax precomputed at index build.
  if (phase === 'vapor' && !(block.vMin <= v && block.vMax > v)) {
    return null;
  }

  if (supportCount >= 3) {
    // Solve the 3x3 SPD system by Cholesky-style elimination; bail out to the
    // fallback if a pivot degenerates (collinear support points).
    // Normalize by S00 to make pivot thresholds scale-free.
    const inv00 = 1 / S00;
    const a01 = S01 * inv00, a02 = S02 * inv00;
    const b11 = S11 - S01 * a01;
    const b12 = S12 - S01 * a02;
    const b22 = S22 - S02 * a02;
    // Pivot threshold: fraction of the support radius squared - if the spread
    // of points about their weighted mean is this degenerate, the linear fit
    // direction is unconstrained.
    const PIVOT_MIN = 1e-6 * R * R;
    if (b11 > PIVOT_MIN) {
      const c12 = b12 / b11;
      const c22 = b22 - b12 * c12;
      if (c22 > PIVOT_MIN) {
        // Returns both the fitted value at the query (coefficient a) and the
        // fitted x-slope (coefficient b). The slope was always computed on
        // the way to a; returning it is a free byproduct, and for the lnP
        // field it is dlnP/dlog10(v) along constant u - the derivative the
        // vapor inversion (superheatedV) otherwise re-estimates by secant,
        // one property probe at a time. Same arithmetic, same values.
        const solve = (m0: number, m1: number, m2: number): { a: number; b: number } => {
          const r1 = m1 - m0 * a01;
          const r2 = m2 - m0 * a02;
          const cc = (r2 - r1 * c12) / c22;      // coefficient c
          const bb = (r1 - b12 * cc) / b11;      // coefficient b
          return { a: m0 * inv00 - a01 * bb - a02 * cc, b: bb }; // a = value at query
        };
        const T = solve(mT0, mT1, mT2).a;
        const pFit = solve(mP0, mP1, mP2);
        const P = Math.exp(pFit.a) * 1e6; // MPa -> Pa
        return { T, P, dlnPdlogV: pFit.b };
      }
    }
  }

  // Degenerate-support fallback. Unlike the MLS fit above, inverse-distance
  // weighting reproduces a CONSTANT rather than a local trend, so it is only
  // meaningful as an average of points that genuinely surround the query. Out
  // on the grid's fringe the search block can hold a single point, and then
  // this returned that point's T and P for every query in the block: a flat
  // plateau tens of kJ/kg wide with steps at its edges. dT/du = 0 breaks
  // anything solving through this surface - the water/NCG energy split
  // brackets a root in u and cannot find one across a plateau.
  //
  // These sums used to accumulate in the fit loop above. That charged every
  // query - and the vast majority take the MLS branch - for a divide and four
  // more flops per candidate point, over the WHOLE 5x5 block rather than the
  // handful inside the taper radius (77 points per block on average). They are
  // gathered here instead, over the FULL block (`all`, not the sub-cell
  // candidate list - inverse-distance weighting has no support radius, so
  // every block point contributes) in the original gather order, so the sums
  // are bit-identical to the fused version; only the queries that actually
  // reach this branch pay for them.
  let plainWeight = 0, plainT = 0, plainP = 0, plainCount = 0;
  let uBelow = false, uAbove = false;
  for (const pt of block.all) {
    const x = logV - pt.logV;
    const y = (u_kJkg - pt.u) * U_SCALE;
    const distSq = x * x + y * y;
    const plain = 1 / distSq;
    plainWeight += plain;
    plainT += plain * pt.T_K;
    plainP += plain * pt.P_MPa;
    plainCount++;
    if (pt.u <= u_kJkg) uBelow = true; else uAbove = true;
  }

  if (plainWeight === 0 || plainCount < 3 || !uBelow || !uAbove) {
    return null;
  }

  return {
    T: plainT / plainWeight,
    P: (plainP / plainWeight) * 1e6,  // Convert MPa to Pa
  };
}

/**
 * Find saturation properties at a given u by interpolating directly on the raw data.
 * This is consistent with findSaturationAtV - both use the same raw data.
 *
 * KNOWN DEFECT, near the critical point (found 2026-09-01, not fixed).
 * The binary search below assumes u_f rises with index. It does, for all but
 * one of the table's 969 intervals - and then TURNS OVER at the last two rows:
 *
 *   index 967: T = 646.637 K, u_f = 1950.998 kJ/kg
 *   index 968: T = 646.817 K, u_f = 1949.730 kJ/kg   <-- falls by 1.27
 *
 * That is real physics, not corrupt data: within ~0.5 K of the critical
 * point (647.096 K) the saturated-liquid branch turns back as u_f and u_g
 * converge on u_c. A binary search cannot bracket a non-monotone column, so
 * for u_kJkg in roughly [1949.7, 1951.0] this can converge on the wrong
 * interval and return a T_sat/v_f/P_sat off the true saturation line - and
 * the two candidate temperatures there differ by only ~0.2 K, so the error
 * is small and easy to miss rather than obviously wrong.
 *
 * Consequences are confined to states within half a degree of critical. It
 * is left alone deliberately: the honest fix is to decide what u_f even
 * means on a branch that is doubling back (bracket both roots, or cut the
 * table at the turnover), which is a physics decision, not a search fix.
 * Do NOT "fix" this by giving the column a bucket index - an index bakes in
 * exactly the monotonicity the data does not have. The sibling searches
 * findSaturationU and findAllSaturationPropsAtV ARE indexed, precisely
 * because their columns were verified strictly monotone at build time.
 */
function findSaturationAtU(u: number): {
  T_sat: number;
  v_f: number;
  P_sat: number;
} | null {
  if (!saturationDome) return null;

  const rawData = saturationDome.raw_data;
  const u_kJkg = u / 1000;  // Convert J/kg to kJ/kg

  // u_f increases with index (sorted by T, and u_f increases with T) - except
  // for the last two rows; see the near-critical defect noted above.
  const u_f_min = rawData[0].u_f;  // ~0 at triple point
  const u_f_max = rawData[rawData.length - 1].u_f;

  if (u_kJkg < u_f_min || u_kJkg > u_f_max) {
    return null;
  }

  // Binary search for bracketing points
  let lo = 0;
  let hi = rawData.length - 1;

  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (rawData[mid].u_f < u_kJkg) {
      lo = mid;
    } else {
      hi = mid;
    }
  }

  // Linear interpolation between points lo and hi
  const u_f_lo = rawData[lo].u_f;
  const u_f_hi = rawData[hi].u_f;
  const t = (u_kJkg - u_f_lo) / (u_f_hi - u_f_lo);

  const T_sat = rawData[lo].T_K + t * (rawData[hi].T_K - rawData[lo].T_K);
  const v_f = rawData[lo].v_f + t * (rawData[hi].v_f - rawData[lo].v_f);
  const P_sat = (rawData[lo].P_MPa + t * (rawData[hi].P_MPa - rawData[lo].P_MPa)) * 1e6;  // Convert MPa to Pa

  return { T_sat, v_f, P_sat };
}

/**
 * Compressed liquid from its energy and volume: saturated liquid of the same
 * energy, squeezed (see liquid-table.ts). Both the pressure and the temperature
 * rise with the squeeze. Null where no saturated liquid has that energy.
 */
function interpolateLiquidWithSaturationAnchor(
  u: number,
  v: number
): { T: number; P: number } | null {
  if (!saturationDome) {
    throw new Error('[WaterProps v4] Saturation dome not loaded in interpolateLiquidWithSaturationAnchor');
  }

  const satProps = findSaturationAtU(u);

  if (!satProps) {
    // u is outside saturation range - likely supercritical
    // Return null so caller can try grid interpolation
    return null;
  }

  const { T_sat, v_f, P_sat } = satProps;

  // Calculate how far we are from saturation
  const dv = v - v_f;  // Negative for compressed liquid (v < v_f)

  // Allow tiny tolerance for numerical precision (1e-9 relative, ~0.000001 mL/kg)
  const tolerance = v_f * 1e-9;
  if (dv > tolerance) {
    // We're above saturation volume - should have been caught as two-phase
    throw new Error(`[WaterProps v4] Liquid state has v=${(v*1e6).toFixed(6)} mL/kg > v_f=${(v_f*1e6).toFixed(6)} mL/kg at T=${T_sat.toFixed(3)} K, u=${(u/1e3).toFixed(6)} kJ/kg - should be two-phase, not liquid`);
  }

  const squeeze = -dv / v;
  return { T: T_sat + liquidWarming(T_sat, squeeze), P: P_sat + liquidOverpressure(T_sat, squeeze) };
}

// ============================================================================
// Compressed liquid
//
// Named by the saturated liquid of the same energy, at temperature Ts, and the
// squeeze y = (density / saturated density) - 1. liquid-table.ts holds the fits.
// (Until 2026-12-31 the temperature was Ts whatever the pressure, and the
// stiffness the one at constant temperature: at 300 C and 155 bar water came
// out 3 K cold and less than half as stiff as it is.)
// ============================================================================

/** The fits between one row and the next, as cubics in the fraction of the way
 *  (4 coefficients for each of the 5), with a continuous slope through the rows. */
const LIQUID_CUBICS = (() => {
  const last = LIQUID_ROWS.length - 1, out = new Float64Array(20 * last);
  for (let i = 0, n = 0; i < last; i++) {
    for (let k = 0; k < 5; k++) {
      const [a, b, c, d] = [Math.max(0, i - 1), i, i + 1, Math.min(last, i + 2)].map(row => LIQUID_ROWS[row][k]);
      const slopeB = (c - a) * (i > 0 ? 0.5 : 1), slopeC = (d - b) * (i + 2 <= last ? 0.5 : 1);
      for (const x of [b, slopeB, 3 * (c - b) - 2 * slopeB - slopeC, 2 * (b - c) + slopeB + slopeC]) out[n++] = x;
    }
  }
  return out;
})();
const LIQUID_PER_K = (LIQUID_ROWS.length - 1) / (LIQUID_T_HIGH - LIQUID_T_LOW);
const liquidRow = new Float64Array(5);
let liquidRowAt = NaN;

/** K1, K2, K3 (MPa), t1, t2 (K) at Ts. One shared array: read it before asking again. */
function liquidFit(Ts: number): Float64Array {
  if (Ts === liquidRowAt) return liquidRow;
  const x = Math.min(LIQUID_ROWS.length - 1, Math.max(0, (Ts - LIQUID_T_LOW) * LIQUID_PER_K));
  if (!(x >= 0)) throw new Error(`[WaterProps v4] no compressed liquid at a saturation temperature of ${Ts} K`);
  const i = Math.min(LIQUID_ROWS.length - 2, Math.floor(x)), f = x - i;
  for (let k = 0, n = 20 * i; k < 5; k++, n += 4) {
    liquidRow[k] = LIQUID_CUBICS[n] + f * (LIQUID_CUBICS[n + 1] + f * (LIQUID_CUBICS[n + 2] + f * LIQUID_CUBICS[n + 3]));
  }
  liquidRowAt = Ts;
  return liquidRow;
}

/** P - Psat of liquid squeezed by y, Pa. Below saturation (a trial state just
 *  over the line) it goes on straight. */
export function liquidOverpressure(Ts: number, y: number): number {
  const c = liquidFit(Ts);
  return 1e6 * y * (y > 0 ? c[0] + y * (c[1] + y * c[2]) : c[0]);
}

/** What squeezing it from y to y + more adds to that, Pa, for `more` however small. */
export function liquidOverpressureRise(Ts: number, y: number, more: number): number {
  const c = liquidFit(Ts), z = y + more;
  return 1e6 * more * (c[0] + c[1] * (y + z) + c[2] * (y * y + y * z + z * z));
}

/** dP/dy at constant energy, Pa. */
export function liquidOverpressureSlope(Ts: number, y: number): number {
  const c = liquidFit(Ts);
  return 1e6 * (y > 0 ? c[0] + y * (2 * c[1] + 3 * y * c[2]) : c[0]);
}

/** T - Ts of liquid squeezed by y, K. */
export function liquidWarming(Ts: number, y: number): number {
  const c = liquidFit(Ts);
  return y * (y > 0 ? c[3] + y * c[4] : c[3]);
}

/** The squeeze that puts liquid `over` Pa above its saturation pressure. */
export function liquidSqueeze(Ts: number, over: number): number {
  const c = liquidFit(Ts), k1 = c[0], k2 = c[1], k3 = c[2], p = 1e-6 * over;
  if (!(p > 0)) return p / k1;
  // The pressure curves up with y, so from anywhere above it Newton comes down
  // on the root and cannot miss it. Each step squares the error, so the one
  // after a small one has nothing left to do.
  let y = p / k1;
  for (let i = 0; i < 50; i++) {
    const step = (y * (k1 + y * (k2 + y * k3)) - p) / (k1 + y * (2 * k2 + 3 * y * k3));
    y -= step;
    if (Math.abs(step) <= 1e-7 * y) return y;
  }
  throw new Error(`[WaterProps v4] no squeeze found for ${over} Pa over saturation at ${Ts} K`);
}

/** Temperature of saturated liquid with energy u, K: the Ts of compressed liquid. */
export function liquidSaturationTemperature(u: number): number {
  loadDataSync();
  return T_from_u_f(u);
}

/** Liquid at a temperature and pressure: energy (J/kg) and density (kg/m3).
 *  At or below the saturation pressure it is saturated liquid. */
export function liquidAt(T: number, P: number): { specificEnergy: number; density: number } {
  loadDataSync();
  // Its Ts is T less the warming the squeeze gives. That hardly depends on Ts,
  // so each pass of the secant gains several figures.
  let last = NaN, missed = NaN, Ts = T, y = 0;
  for (let i = 0; ; i++) {
    y = Math.max(0, liquidSqueeze(Ts, P - P_sat_from_T(Ts)));
    const miss = Ts + liquidWarming(Ts, y) - T;
    if (Math.abs(miss) < 1e-7) break;
    if (i > 50) throw new Error(`[WaterProps v4] no liquid found at ${T} K and ${P} Pa`);
    const next = i === 0 ? Ts - miss : Ts - miss * (Ts - last) / (miss - missed);
    last = Ts; missed = miss; Ts = next;
  }
  return { specificEnergy: u_f_from_T(Ts), density: (1 + y) / v_f_from_T(Ts) };
}

/** The slopes of compressed liquid at (u, v): stiffness -v dP/dv at constant
 *  energy (Pa), rho c^2 (Pa: the same for water arriving with its own
 *  enthalpy), dP/du at constant volume (kg/m3), and heat capacity at constant
 *  volume (J/kg-K). Past the critical energy, where there is no saturated
 *  liquid to start from, they are those of the end of the line. */
export function liquidSlopes(u: number, v: number): { stiffness: number; rhoC2: number; dPdu: number; cv: number } {
  loadDataSync();
  const Ts = T_from_u_f(u), y = Math.max(0, v_f_from_T(Ts) / v - 1);
  const stiffness = (1 + y) * liquidOverpressureSlope(Ts, y);
  // Along constant volume, over half a kelvin of Ts
  const lo = Math.max(T_TRIPLE, Math.min(Ts, LIQUID_T_HIGH) - 0.25), hi = lo + 0.5;
  const vHere = v_f_from_T(0.5 * (lo + hi)) / (1 + y);
  const yLo = v_f_from_T(lo) / vHere - 1, yHi = v_f_from_T(hi) / vHere - 1;
  const du = u_f_from_T(hi) - u_f_from_T(lo);
  // (y dips below zero to one side of a saturated state: carry on along the
  // curve itself there, not the straight line trial states get)
  const curve = (T: number, x: number) => { const c = liquidFit(T); return [1e6 * x * (c[0] + x * (c[1] + x * c[2])), x * (c[3] + x * c[4])]; };
  const [pLo, tLo] = curve(lo, yLo), [pHi, tHi] = curve(hi, yHi);
  const dPdu = (P_sat_from_T(hi) - P_sat_from_T(lo) + pHi - pLo) / du;
  const P = P_sat_from_T(Ts) + liquidOverpressure(Ts, y);
  return { stiffness, rhoC2: stiffness + P * v * dPdu, dPdu, cv: du / (hi - lo + tHi - tLo) };
}

/** Stiffness of saturated liquid at constant energy, -v dP/dv, Pa. */
export function bulkModulus(T_C: number): number {
  return 1e6 * liquidFit(T_C + 273.15)[0];
}

/**
 * A liquid stiffness under an optional limit, for the pressure-flow solver
 * alone (PressureSolverConfig.K_max; off by default).
 *
 * @param K_max - Maximum allowed stiffness in Pa (undefined = no limit)
 */
export function softenedStiffness(K_physical: number, K_max?: number): number {
  if (K_max === undefined || K_physical <= K_max) {
    return K_physical;
  }

  // Smooth transition using tanh blending (C-infinity smooth)
  const blend_width = K_max * 0.2; // 20% transition zone
  const x = (K_physical - K_max) / blend_width;
  const blend = 0.5 * (1 - Math.tanh(x));

  return K_max + blend * (K_physical - K_max);
}

// ============================================================================
// Sound Speed Calculation (for choked flow)
// ============================================================================

/**
 * Calculate sound speed in water/steam for choked flow calculations.
 *
 * For liquid water: c = sqrt(K / rho) where K is bulk modulus
 * For steam/vapor: c = sqrt(gamma * R * T) using ideal gas approximation
 * For two-phase: Uses Wood's equation for bubbly/droplet mixtures
 *
 * @param state - Water state from calculateState()
 * @returns Sound speed in m/s
 */
export function soundSpeed(state: WaterState): number {
  if (state.phase === 'liquid') {
    return Math.sqrt(liquidSlopes(state.specificEnergy, 1 / state.density).rhoC2 / state.density);  // m/s, 1400-1500 for cold water
  }

  if (state.phase === 'vapor') {
    // Steam: c = sqrt(gamma * R * T)
    // For steam, gamma (Cp/Cv) varies from ~1.33 at low T to ~1.13 near critical
    // Use a simplified approximation:
    //   gamma ≈ 1.33 at 100°C, decreasing toward critical point
    const T_ratio = Math.min(1, (state.temperature - 373) / (647 - 373));
    const gamma = 1.33 - 0.20 * T_ratio;  // 1.33 at 100°C, ~1.13 at critical

    return Math.sqrt(gamma * R_WATER * state.temperature);  // m/s, typically 400-500 m/s
  }

  // Two-phase: Use Wood's equation for mixture sound speed
  // This is a simplified model valid for well-mixed flow
  //
  // 1/(rho_m * c_m^2) = alpha/(rho_g * c_g^2) + (1-alpha)/(rho_f * c_f^2)
  // where alpha is void fraction (volume fraction of vapor)
  //
  // Two-phase sound speed can be VERY low (down to ~20 m/s) due to
  // the compressibility of vapor combined with the inertia of liquid

  // Mass fraction of VAPOUR. quality is the non-liquid fraction, so on the
  // triple line (ice + liquid + vapour at 273.16 K) the ice has to come back
  // out of it - it belongs with the condensed phase in Wood's equation, not
  // with the gas. Identical to `state.quality` for every state at or above the
  // triple point, where iceFraction is zero.
  const x = state.quality - state.iceFraction;

  // Get saturation properties
  const T_sat = state.temperature;
  const rho_f = saturatedLiquidDensity(T_sat);
  const rho_g = saturatedVaporDensity(T_sat);

  // Calculate void fraction from quality: alpha = x * rho_f / (x * rho_f + (1-x) * rho_g)
  // Simplified: alpha ≈ x * (rho_f / rho_g) for x << 1
  const v_f = 1 / rho_f;
  const v_g = 1 / rho_g;
  const alpha = x * v_g / (x * v_g + (1 - x) * v_f);

  // Sound speeds of each phase
  const c_f = Math.sqrt(liquidSlopes(saturatedLiquidEnergy(T_sat), v_f).rhoC2 / rho_f);

  const T_ratio = Math.min(1, (T_sat - 373) / (647 - 373));
  const gamma = 1.33 - 0.20 * T_ratio;
  const c_g = Math.sqrt(gamma * R_WATER * T_sat);

  // Mixture density
  const rho_m = state.density;

  // Wood's equation: 1/(rho_m * c_m^2) = alpha/(rho_g * c_g^2) + (1-alpha)/(rho_f * c_f^2)
  const term_g = alpha / (rho_g * c_g * c_g);
  const term_f = (1 - alpha) / (rho_f * c_f * c_f);
  const c_m_sq = 1 / (rho_m * (term_g + term_f));

  // Sound speed can be very low in two-phase mixtures - typical minimum around 20-50 m/s
  return Math.sqrt(Math.max(c_m_sq, 400));  // Minimum 20 m/s to prevent numerical issues
}

// ============================================================================
// High-Temperature Vapor (Ideal Gas Approximation)
// ============================================================================

// Rate limiter for the superheated-extrapolation notice (wall-clock ms)
let lastSuperheatWarn = 0;

/**
 * The extension past the steam table's hot edge, from an edge state
 * (u_edge, T_edge, Pv_edge = P·v there) to a hotter state (u, v) at the same
 * or a thinner specific volume. Shared by superheatedVaporExtrapolation (the
 * grid's v range) and idealGasApproximation (vapour thinner than the grid),
 * so the two cannot disagree where they meet. See
 * superheatedVaporExtrapolation for the model.
 */
function extendPastHotEdge(
  u: number, v: number, u_edge: number, T_edge: number, Pv_edge: number
): { T: number; P: number } {
  // Temperature from energy with linearly temperature-dependent cv
  const CV_A = 1300;   // J/(kg·K)
  const CV_B = 0.55;   // J/(kg·K²)
  // u - u_edge = CV_A*(T - T_edge) + CV_B/2*(T² - T_edge²)  -> quadratic in T
  const rhs = (u - u_edge) + CV_A * T_edge + 0.5 * CV_B * T_edge * T_edge;
  const T = (-CV_A + Math.sqrt(CV_A * CV_A + 2 * CV_B * rhs)) / CV_B;

  // Pressure at constant volume with compressibility anchored at the edge.
  // Z must be evaluated at the EDGE's own volume, not the query's: the two
  // coincide inside a logV cell, but in the slack band past the table's last
  // entry both brackets clamp to that entry, and using the query v there
  // cancels v out of P = Z·R·T/v entirely - pinning P and T flat across a
  // whole span of volumes (the same failure the dilute ideal-gas path had).
  const Z_edge = Pv_edge / (R_WATER * T_edge);
  const P = Z_edge * R_WATER * T / v;

  const now = Date.now();
  if (now - lastSuperheatWarn > 1000) {
    lastSuperheatWarn = now;
    console.warn(
      `[WaterProps v4] Superheated vapor beyond steam-table grid - using ideal-gas ` +
      `extrapolation: u=${(u / 1e3).toFixed(0)} kJ/kg, v=${(v * 1e6).toFixed(0)} mL/kg ` +
      `-> T=${(T - 273.15).toFixed(0)}°C, P=${(P / 1e5).toFixed(1)} bar ` +
      `(grid edge: ${(T_edge - 273.15).toFixed(0)}°C)`
    );
  }

  return { T, P };
}

/**
 * Extrapolate vapor properties for states HOTTER than the steam table grid
 * covers at a given specific volume (e.g. severely superheated steam after a
 * reactivity excursion). Steam far above saturation behaves close to an
 * ideal gas, so we anchor at the grid's hot edge for this v and extend at
 * constant volume.
 *
 * WHERE THE EDGE IS. The grid runs to the limits of IAPWS-IF97 itself:
 * 2273.15 K (2000 C) for v > ~0.021 m3/kg, and the 50 MPa isobar for denser
 * steam (scripts/build-uv-grid-v13-hot-patch.py; the near-critical columns
 * below v ~ 0.008 keep their older 100 MPa / u = 3300 kJ/kg tops). So this
 * path - and its notice - is reached only by steam hotter than 2000 C or
 * above 500 bar, where there is no table to be had. It is NOT where a hot
 * plant lives any more: the grid used to stop at u = 3300 kJ/kg (590-650 C),
 * which put every 750 C gas-reactor steam generator out here, and this
 * extension drifts from IF97 as it leaves the edge (at 180 bar: 3 K and 1.1%
 * in P after 50 K, 15 K and 4.4% after 350 K - Z and the real-gas part of cv
 * are frozen at their edge values).
 *
 * The model:
 *
 *   T from u:  u - u_edge = integral of cv(T) dT with cv(T) = CV_A + CV_B*T
 *              (ideal-gas cv of steam: ~1630 J/kg-K at 600 K rising to
 *               ~2100 J/kg-K at 1500 K)
 *   P from T:  P = Z_edge * R * T / v  (constant volume, compressibility
 *              frozen at the edge value so the seam is exactly continuous)
 *
 * Returns null if the state is NOT beyond the hot edge (i.e. the grid miss
 * has some other cause and the caller should fail loudly as usual).
 */
function superheatedVaporExtrapolation(u: number, v: number): { T: number; P: number } | null {
  if (vaporHotEdge.length === 0) return null;

  const logV = Math.log10(v);

  // Locate the edge entries bracketing this logV; require the query to be
  // within (or very near) the grid's v coverage - one cell of slack.
  const first = vaporHotEdge[0];
  const last = vaporHotEdge[vaporHotEdge.length - 1];
  if (logV < first.logV - GRID_CELL_SIZE_LOGV || logV > last.logV + GRID_CELL_SIZE_LOGV) {
    return null;
  }

  let lo = first;
  let hi = last;
  for (let i = 0; i < vaporHotEdge.length; i++) {
    if (vaporHotEdge[i].logV <= logV) lo = vaporHotEdge[i];
    if (vaporHotEdge[i].logV >= logV) { hi = vaporHotEdge[i]; break; }
  }

  // Interpolate the edge state at this v (linear in logV; T and ln P vary
  // smoothly along the edge)
  const span = hi.logV - lo.logV;
  const t = span > 1e-12 ? Math.max(0, Math.min(1, (logV - lo.logV) / span)) : 0;
  const u_edge = lo.u + t * (hi.u - lo.u);
  const T_edge = lo.T_K + t * (hi.T_K - lo.T_K);
  const P_edge = Math.exp(Math.log(lo.P_Pa) + t * (Math.log(hi.P_Pa) - Math.log(lo.P_Pa)));

  if (u <= u_edge) return null; // not a hot-side miss

  const v_edge = Math.pow(10, lo.logV + t * (hi.logV - lo.logV));
  return extendPastHotEdge(u, v, u_edge, T_edge, P_edge * v_edge);
}

/**
 * Water vapour more dilute than the steam table's last column (v = 210 m³/kg):
 * trace moisture in a gas node, a blown-down loop's frost-point vapour.
 *
 * Steam this thin is an ideal gas, so its state function has a very simple
 * shape: T depends on u alone, and P = (P·v)(u) / v with P·v = Z·R·T. Both
 * one-variable functions are READ, not modelled:
 *
 *   T >= 287.3 K (u >= 2394.9 kJ/kg) .. 2000 C
 *       the table's own most dilute column (diluteColumn), linear between its
 *       points (20 kJ/kg apart, chord error under 0.01 K). At v = 210 this is
 *       the grid's own data, so the hand-over from the grid is continuous;
 *       for thinner vapour it is exact to the column's departure from ideal
 *       (0.17 K at its cold end, under 0.05 K above 500 K).
 *   273.16 K .. 287.3 K
 *       the chord from the triple-point saturated vapour to the column's
 *       first point. Its slope is 1412 J/kg-K; steam's ideal-gas cv over that
 *       span is 1398-1400.
 *   below 273.16 K
 *       that same chord continued: T = T_t + (u - u_g(T_t)) / cvVaporCold()
 *       and Z frozen at the triple-point value, which is exactly the
 *       vapour-over-ice line's own caloric model (see cvVaporCold) - so the
 *       vapour meets the frost line at the line's T and P_sub(T), and dT/du
 *       does not step at the triple point.
 *   above 2000 C
 *       no table: the same anchored extension (and notice) that hotter-than-
 *       table steam gets inside the grid's v range, from the column's top.
 *
 * The pieces join continuously in T and P at each hand-over.
 *
 * (This used to be T = T_t + (u - u_g(T_t)) / 1500 at every temperature. A
 * flat cv is right to 7% at the triple point, but steam's rises to 1970
 * J/kg-K by 930 C and 2470 by 2000 C, so the temperature ran away hot: +28 K
 * at 650 C, +97 K at 930 C, +635 K at 2000 C, with the pressure high in
 * proportion and a step of that size against the grid at v = 210.)
 */
function idealGasApproximation(u: number, v: number): { T: number; P: number } {
  const u_kJ = u / 1000;
  const col = diluteColumn;
  if (!col || !tripleAnchor) {
    throw new Error('[WaterProps v4] Steam tables not loaded in idealGasApproximation');
  }

  // This path owns vapour THINNER than the table. Anything denser has grid
  // columns on both sides of it, and a grid miss there is not something an
  // ideal gas should paper over. (It used to accept v > 100 m³/kg, and
  // v > 10 above 2800 kJ/kg, anchored on the saturation line; since the grid
  // reached v = 210 nothing in that range arrives here - a sweep of
  // v = 100..210 finds every state answered by the grid, the dome or the
  // hot-edge extension.)
  if (!(v >= col.v)) {
    throw new Error(
      `[WaterProps v4] idealGasApproximation called inside the steam table's range: ` +
      `u=${u_kJ.toFixed(2)} kJ/kg, v=${v.toFixed(4)} m³/kg. It covers only vapour more ` +
      `dilute than the table's last column (v >= ${col.v} m³/kg); a denser state the grid ` +
      `could not answer is a hole in the table or broken mass/energy bookkeeping.`
    );
  }

  const n = col.u.length;
  const u_t = tripleAnchor.u_g;
  const Pv_t = tripleAnchor.P * tripleAnchor.v_g;   // = Z_g·R·T_t
  let T: number;
  let Pv: number;
  if (u > col.u[n - 1]) {
    // Hotter than the table
    const hot = extendPastHotEdge(u, v, col.u[n - 1], col.T[n - 1], col.Pv[n - 1]);
    T = hot.T;
    Pv = hot.P * v;
  } else if (u >= col.u[0]) {
    // On the column: bracket u, interpolate linearly
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (col.u[mid] <= u) lo = mid; else hi = mid;
    }
    const f = (u - col.u[lo]) / (col.u[hi] - col.u[lo]);
    T = col.T[lo] + f * (col.T[hi] - col.T[lo]);
    Pv = col.Pv[lo] + f * (col.Pv[hi] - col.Pv[lo]);
  } else if (u > u_t) {
    // Between the triple-point vapour and the column's first point
    if (!(col.u[0] > u_t && col.T[0] > T_TRIPLE)) {
      throw new Error(
        `[WaterProps v4] The steam table's most dilute column starts at ` +
        `u=${(col.u[0] / 1e3).toFixed(3)} kJ/kg, T=${col.T[0].toFixed(3)} K, which is not ` +
        `above the triple-point vapour (u=${(u_t / 1e3).toFixed(3)} kJ/kg, ${T_TRIPLE} K) ` +
        `that dilute steam is anchored to below it.`);
    }
    const f = (u - u_t) / (col.u[0] - u_t);
    T = T_TRIPLE + f * (col.T[0] - T_TRIPLE);
    Pv = Pv_t + f * (col.Pv[0] - Pv_t);
  } else {
    // Colder than the triple point: the vapour-over-ice line's caloric model
    T = T_TRIPLE + (u - u_t) / cvVaporCold();
    Pv = Pv_t * T / T_TRIPLE;
  }
  const P = Pv / v;

  // The state must be ABOVE the equilibrium line, or it is a condensed
  // mixture and does not belong on this path. Which line that is depends on
  // where we are: vaporisation above the triple point, SUBLIMATION below it.
  //
  // This test used to read `u < u_g(T_sat)` and fire before T was even
  // computed, with the reference pinned at the triple point for anything more
  // dilute than v_g there. That is wrong below 273.16 K: at v = 1e4 m³/kg the
  // vapour-over-ice line sits at 231 K and 2317 kJ/kg, so the whole band
  // 2317..2375 kJ/kg is legitimate cold vapour and the old form rejected all
  // of it - the last thing standing between a blown-down helium loop and its
  // own frost point. Comparing PRESSURES against the line the state is
  // actually near needs no inversion of v_g(T) and covers both regimes.
  //
  // NOTE the equilibrium pressure is evaluated at the STATE'S OWN T: the
  // triple point's 611.657 Pa says nothing about a 400 K vapour out at
  // v = 261 m³/kg - whose saturation pressure is 2.5 bar.
  const P_equilibrium = T < T_TRIPLE ? sublimationPressure(T) : P_sat_from_T(T);
  if (P > P_equilibrium * (1 + 1e-9)) {
    throw new Error(
      `[WaterProps v4] idealGasApproximation called for a CONDENSED state: ` +
      `u=${u_kJ.toFixed(3)} kJ/kg, v=${v.toFixed(4)} m³/kg gives T=${T.toFixed(3)} K, ` +
      `P=${P.toExponential(4)} Pa, which is above the equilibrium ` +
      `${T < T_TRIPLE ? 'sublimation' : 'saturation'} pressure ` +
      `${P_equilibrium.toExponential(4)} Pa there. This state is two-phase ` +
      `(or ice-vapour), not a single-phase gas - the dome/sub-triple ` +
      `classification in calculateState should have caught it first.`
    );
  }

  return { T, P };
}

// ============================================================================
// Data Loading
// ============================================================================

// Node.js modules (loaded dynamically to avoid bundler issues)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let nodeFs: any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let nodePath: any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let nodeUrl: any;

// Initialize Node.js modules using top-level await (works in ESM)
try {
  if (typeof window === 'undefined') {
    // Node.js environment - load modules dynamically
    // Using string concatenation to prevent Vite from trying to bundle these
    const fsModule = 'fs';
    const pathModule = 'path';
    const urlModule = 'url';
    nodeFs = await import(/* @vite-ignore */ fsModule);
    nodePath = await import(/* @vite-ignore */ pathModule);
    nodeUrl = await import(/* @vite-ignore */ urlModule);
  }
} catch {
  // Browser or unsupported environment - ignore
}

async function loadSaturationDome(): Promise<void> {
  const isBrowser = typeof window !== 'undefined';

  try {
    let content: string;

    if (isBrowser) {
      const response = await fetch('/saturation_dome_iapws.json');
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      content = await response.text();
    } else {
      // Node.js - use pre-loaded modules
      if (!nodeFs || !nodePath || !nodeUrl) {
        throw new Error('Node.js modules not loaded - ensure top-level await completed');
      }
      const __filename = nodeUrl.fileURLToPath(import.meta.url);
      const __dirname = nodePath.dirname(__filename);
      const dataPath = nodePath.resolve(__dirname, '../../scripts/saturation_dome_iapws.json');
      content = nodeFs.readFileSync(dataPath, 'utf-8');
    }

    saturationDome = JSON.parse(content);
    console.log(`[WaterProps v4] Loaded saturation dome: ${saturationDome!.raw_data.length} points`);
  } catch (e) {
    console.error('[WaterProps v4] Failed to load saturation dome:', e);
    throw e;
  }
}

async function loadGridData(): Promise<void> {
  const isBrowser = typeof window !== 'undefined';

  try {
    let content: string;

    if (isBrowser) {
      const response = await fetch('/uv_grid_data_v13_filtered.json');
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      content = await response.text();
    } else {
      // Node.js - use pre-loaded modules
      if (!nodeFs || !nodePath || !nodeUrl) {
        throw new Error('Node.js modules not loaded - ensure top-level await completed');
      }
      const __filename = nodeUrl.fileURLToPath(import.meta.url);
      const __dirname = nodePath.dirname(__filename);
      const dataPath = nodePath.resolve(__dirname, '../../scripts/uv_grid_data_v13_filtered.json');
      content = nodeFs.readFileSync(dataPath, 'utf-8');
    }

    const data: GridData = JSON.parse(content);
    gridPoints = data.points;
    console.log(`[WaterProps v4] Loaded grid data: ${gridPoints.length} points`);

    // Build spatial index
    buildSpatialIndex();
  } catch (e) {
    console.error('[WaterProps v4] Failed to load grid data:', e);
    throw e;
  }
}

function loadDataSync(): void {
  if (dataLoaded) return;

  // For synchronous loading in browser, use XMLHttpRequest
  const isBrowser = typeof window !== 'undefined';

  if (isBrowser) {
    // Load saturation dome
    {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', '/saturation_dome_iapws.json', false);
      xhr.send();
      if (xhr.status === 200) {
        saturationDome = JSON.parse(xhr.responseText);
      } else {
        throw new Error(`Failed to load saturation dome: HTTP ${xhr.status}`);
      }
    }

    // Load grid data
    {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', '/uv_grid_data_v13_filtered.json', false);
      xhr.send();
      if (xhr.status === 200) {
        const data: GridData = JSON.parse(xhr.responseText);
        gridPoints = data.points;
      } else {
        throw new Error(`Failed to load grid data: HTTP ${xhr.status}`);
      }
    }
  } else {
    // Node.js - use pre-loaded modules
    if (!nodeFs || !nodePath || !nodeUrl) {
      throw new Error('Node.js modules not loaded - ensure top-level await completed');
    }

    const __filename = nodeUrl.fileURLToPath(import.meta.url);
    const __dirname = nodePath.dirname(__filename);
    const scriptsDir = nodePath.resolve(__dirname, '../../scripts');

    const domeContent = nodeFs.readFileSync(nodePath.join(scriptsDir, 'saturation_dome_iapws.json'), 'utf-8');
    saturationDome = JSON.parse(domeContent);

    const gridContent = nodeFs.readFileSync(nodePath.join(scriptsDir, 'uv_grid_data_v13_filtered.json'), 'utf-8');
    const data: GridData = JSON.parse(gridContent);
    gridPoints = data.points;
  }

  buildSpatialIndex();
  buildSaturationCurve();
  dataLoaded = true;

  console.log(`[WaterProps v4] Data loaded: ${saturationDome?.raw_data.length} saturation points, ${gridPoints.length} grid points, ${saturationCurve.length} curve points`);
}

// ============================================================================
// Main State Calculation
// ============================================================================

/**
 * Isoenergetic pressure slope dlnP/dln(v) of the vapor path taken by the most
 * recent calculateState call, or NaN when that call did not go through a
 * vapor-pressure path (liquid, two-phase). From the vapor grid this is the
 * MLS fit's own lnP slope - the C1 surface's actual local derivative, not an
 * approximation of it; on the two anchored ideal-gas extensions it is exactly
 * -1 (fixed u fixes T, and P = Z_ref R T / v). Consumers: superheatedV's
 * Newton iteration, which otherwise re-learns this slope by secant, one full
 * property probe at a time.
 */
let lastVaporSlopeLnLn = NaN;
export function lastVaporPressureSlope(): number {
  return lastVaporSlopeLnLn;
}

export function calculateState(mass: number, internalEnergy: number, volume: number): WaterState {
  loadDataSync();
  lastVaporSlopeLnLn = NaN;

  const rho = mass / volume;
  const v = volume / mass;  // Specific volume (m³/kg)
  const u = internalEnergy / mass;  // Specific internal energy (J/kg)

  // Validate inputs - no fallbacks, fail loudly
  if (!isFinite(rho) || rho <= 0) {
    throw new Error(`[WaterProps v4] Invalid density: rho=${rho} kg/m³ (mass=${mass} kg, volume=${volume} m³)`);
  }
  if (!isFinite(u)) {
    throw new Error(`[WaterProps v4] Invalid specific energy: u=${u} J/kg (internalEnergy=${internalEnergy} J, mass=${mass} kg)`);
  }
  if (v <= 0) {
    throw new Error(`[WaterProps v4] Invalid specific volume: v=${v} m³/kg (volume=${volume} m³, mass=${mass} kg)`);
  }

  // Phase detection: check if inside two-phase dome
  const domeCheck = isInsideTwoPhaseDome(u, v);

  if (domeCheck.inside) {
    // Two-phase: find consistent T, P, quality
    const twoPhase = findTwoPhaseState(u, v);

    if (twoPhase) {
      return {
        temperature: twoPhase.T,
        pressure: twoPhase.P,
        density: rho,
        phase: 'two-phase',
        quality: twoPhase.quality,
        iceFraction: 0,
        specificEnergy: u,
      };
    }
    // If we get here, dome check said inside but findTwoPhaseState couldn't find consistent T.
    // This should not happen if dome check is correct. Throw an error with diagnostics.
    const diag = lastTwoPhaseFailure;
    const u_sat = findSaturationU(v);
    let diagStr = '';
    if (diag) {
      diagStr = `\n  Dome check: u=${(u/1e3).toFixed(9)} kJ/kg, u_sat=${u_sat !== null ? (u_sat/1e3).toFixed(9) : 'null'} kJ/kg` +
        `\n  Margin: u - u_sat = ${u_sat !== null ? ((u - u_sat)/1e3).toFixed(9) : 'N/A'} kJ/kg` +
        `\n  At T_lo=${(diag.T_lo - 273.15).toFixed(4)}C:` +
        `\n    x_v=${diag.diff_lo.x_v.toFixed(9)}, x_u=${diag.diff_lo.x_u.toFixed(9)}, diff=${diag.diff_lo.diff.toFixed(9)}` +
        `\n    v_f=${diag.diff_lo.v_f.toFixed(9)}, v_g=${diag.diff_lo.v_g.toFixed(9)}` +
        `\n    u_f=${(diag.diff_lo.u_f/1e3).toFixed(9)} kJ/kg, u_g=${(diag.diff_lo.u_g/1e3).toFixed(9)} kJ/kg` +
        `\n  At T_hi=${(diag.T_hi - 273.15).toFixed(4)}C:` +
        `\n    x_v=${diag.diff_hi.x_v.toFixed(9)}, x_u=${diag.diff_hi.x_u.toFixed(9)}, diff=${diag.diff_hi.diff.toFixed(9)}` +
        `\n    v_f=${diag.diff_hi.v_f.toFixed(9)}, v_g=${diag.diff_hi.v_g.toFixed(9)}` +
        `\n    u_f=${(diag.diff_hi.u_f/1e3).toFixed(9)} kJ/kg, u_g=${(diag.diff_hi.u_g/1e3).toFixed(9)} kJ/kg` +
        `\n  No sign change in (x_v - x_u) means no consistent two-phase T exists.`;
    }
    throw new Error(
      `[WaterProps v4] Inconsistent dome check: isInsideTwoPhaseDome returned true but ` +
      `findTwoPhaseState failed. u=${(u/1e3).toFixed(9)} kJ/kg, v=${v.toFixed(9)} m³/kg.${diagStr}`
    );
  }

  // Single-phase: determine liquid vs vapor
  // But first, check for thermodynamically impossible states that indicate simulation errors.
  //
  // A state is impossible if it has:
  // - Compressed liquid density (v < v_f_min) with vapor-like energy (u >> u_f_max)
  //
  // These combinations cannot physically exist and indicate mass/energy balance errors.
  // This check was too strict, now should be ok. It was ruling out high pressure supercritical states that are in the steam table. -Erick
  const rawData = saturationDome!.raw_data;
  const v_f_max = 0.002; //rawData[rawData.length - 1].v_f;        // ~0.00288 m³/kg at critical point
  const u_g_min = 2195000.0; // ~2195 kJ/kg - minimum saturated vapor energy (at critical point)

  // Check for impossible compressed-liquid-density + vapor-energy state
  if (v < v_f_max && u > u_g_min) {
    throw new Error(
      `[WaterProps v4] IMPOSSIBLE STATE: Compressed liquid density with vapor-like energy.\n` +
      `  v=${(v * 1e6).toFixed(2)} mL/kg (< v_f_max=${(v_f_max * 1e6).toFixed(2)} mL/kg at critical point)\n` +
      `  u=${(u / 1e3).toFixed(2)} kJ/kg (> u_g_min=${(u_g_min / 1e3).toFixed(2)} kJ/kg at critical point)\n` +
      `  This combination is thermodynamically impossible.\n` +
      `  Check mass/energy balance in the simulation - likely a flow or NCG calculation error.`
    );
  }

  // ------------------------------------------------------------------------
  // Below the triple point. This used to be a flat throw ("IMPOSSIBLE STATE:
  // below triple point (ice-vapor region)"), which is what pinned a node whose
  // water had gone to frost at 273.16 K - every step that tried to take it
  // lower was rejected. It is now the real sub-triple description: the triple
  // triangle, the ice-vapour tie lines, and single-phase vapour over ice. See
  // the "Sub-Triple-Point Region" section.
  //
  // Nothing at or above the triple point can reach any of this: the whole
  // sub-triple set has u < u_g(T_triple) (the triangle's vapour vertex is its
  // highest-energy point, and the vapour-over-ice line only falls from there),
  // so one comparison keeps the entire branch off the hot path.
  // ------------------------------------------------------------------------
  const u_g_triple = rawData[0].u_g * 1000;  // ~2375 kJ/kg at triple point
  if (u < u_g_triple) {
    // Three phases at once: T and P are pinned, the fractions are barycentric.
    const triple = findTripleLineState(u, v);
    if (triple) {
      return {
        temperature: triple.T,
        pressure: triple.P,
        density: rho,
        phase: triple.liquidFraction > 0 ? 'two-phase' : 'vapor',
        // Non-liquid fraction, so `1 - quality` is the liquid whose volume
        // sets a level. The vapour part is quality - iceFraction.
        quality: triple.iceFraction + triple.vaporFraction,
        iceFraction: triple.iceFraction,
        specificEnergy: u,
      };
    }

    const verdict = classifySubTriple(u, v);
    if (verdict.kind === 'ice-vapor') {
      // AEROSOL: well mixed, no level, the ice rides with the gas. Reported as
      // vapour with quality 1 so every level/draw/stratification consumer
      // treats it as the gas node it behaves like, with the solid declared
      // separately in iceFraction.
      return {
        temperature: verdict.T,
        pressure: verdict.P,
        density: rho,
        phase: 'vapor',
        quality: 1,
        iceFraction: 1 - verdict.vaporFraction,
        specificEnergy: u,
      };
    }
    if (verdict.kind === 'below-model-floor') {
      throw new Error(
        `[WaterProps v4] BELOW THE MODEL'S LOWEST TEMPERATURE (${T_MIN_MODEL} K).\n` +
        `  v=${v.toExponential(6)} m³/kg, u=${(u / 1e3).toFixed(3)} kJ/kg\n` +
        `  The coldest ice-vapour tie line this model carries (T=${verdict.T_tie} K, ` +
        `P_sub=${sublimationPressure(verdict.T_tie).toExponential(3)} Pa) holds ` +
        `u=${(verdict.u_tie / 1e3).toFixed(3)} kJ/kg at this specific volume, and this ` +
        `state is colder still.\n` +
        `  The sub-triple branch stops at ${T_MIN_MODEL} K on purpose: the IAPWS-08 ` +
        `sublimation equation is certified to 50 K but the ice caloric fit here is an ` +
        `expansion about the triple point, and nothing in this simulation should be ` +
        `colder than a deep gas blowdown (~200 K).\n` +
        `  Check the caller's energy bookkeeping - this is almost always energy ` +
        `leaving a node faster than mass.`
      );
    }
    if (verdict.kind === 'bulk-freezing') {
      throw new Error(
        `[WaterProps v4] BULK FREEZING IS NOT MODELLED.\n` +
        `  v=${(v * 1e6).toFixed(3)} mL/kg, u=${(u / 1e3).toFixed(3)} kJ/kg, ` +
        `rho=${rho.toFixed(1)} kg/m³\n` +
        `  This state is below the triple line at liquid/ice density (denser than ice, ` +
        `v_ice=${(V_ICE * 1e6).toFixed(3)} mL/kg) - a tank or pipe of liquid water going ` +
        `solid. The sub-triple branch covers the ice-VAPOUR region (a frost aerosol in a ` +
        `gas space), not a solid plug: freezing a liquid inventory changes the flow ` +
        `network's topology (blockage, and ice expands by 9% against the pipe), which ` +
        `this model has no representation for.\n` +
        `  If a plant is meant to freeze a line, that is a feature to build, not a state ` +
        `to interpolate.`
      );
    }
    // 'above-triple' and 'superheated-over-ice' both fall through to the
    // single-phase branch below - the latter is an ordinary (very dilute)
    // vapour that happens to sit below 273 K, and the ideal-gas path already
    // owns that region.
  }

  // Primary criterion is density - liquid is much denser than vapor
  // Use density relative to critical as the main check
  // Secondary check for low-energy states that might have intermediate density
  const v_crit = saturationDome?.critical_point.v_c ?? 0.00288;
  const isLiquid = rho > 0.5 * RHO_CRIT && v < v_crit * 2;  // Must be dense AND not too expanded
  const phase: 'liquid' | 'vapor' = isLiquid ? 'liquid' : 'vapor';

  let T: number;
  let P: number;
  let calculationPath: string = 'unknown';

  if (phase === 'liquid') {
    // Try saturation-anchored interpolation for liquid first
    // This may fail for supercritical states (u above critical energy)
    let result: { T: number; P: number } | null = null;
    try {
      result = interpolateLiquidWithSaturationAnchor(u, v);
    } catch {
      // Saturation anchor failed - likely supercritical, will try grid below
    }

    if (result) {
      T = result.T;
      P = result.P;
      calculationPath = 'liquid_saturation_anchor';
    } else {
      // Saturation-anchored failed (likely supercritical).
      //
      // Dense AND hotter than the grid's hot edge at this v: past the
      // IF97 region-3 boundary (the near-critical columns now run to
      // 100 MPa), where no grid data can exist. The same anchored
      // hot-edge extension the vapor branch uses (approved) covers it -
      // continuous with the edge point, monotone in u - so a small
      // throughput node chasing a hot inlet can TRANSIT this corner and
      // solver trial stages can be evaluated and rejected, instead of
      // every stage dying and the run being declared divergent. No
      // ACCEPTED plant state belongs out here (equivalent pressures
      // over 750 bar); the pressure ceiling watch below reports any
      // that persist. (Edit approved by user 2026-08-18.)
      //
      // Tested FIRST, before asking the grid, for the reason the vapor branch
      // below does it. This used to be the last resort, taken only once both
      // grids had refused - and the grid does not always refuse above its own
      // top: its degenerate-support fallback answers with a plain average
      // whenever its search block holds points above and below the query's
      // u, however far off to the side they are. Once the vapor columns at
      // v > 0.008 m3/kg ran past u = 3300 kJ/kg, that turned the 20 kJ/kg
      // above the top of the dense columns (v = 0.0051-0.0058, ~800 bar)
      // into a plateau 65 K BELOW the edge - T falling as u rose.
      const denseHot = superheatedVaporExtrapolation(u, v);
      // Supercritical points are stored in the vapor grid, so try vapor first
      let gridResult = denseHot ? null : interpolateFromGrid(u, v, 'vapor');
      if (denseHot) {
        T = denseHot.T;
        P = denseHot.P;
        calculationPath = 'supercritical_hot_edge_extrapolation';
      } else if (gridResult) {
        T = gridResult.T;
        P = gridResult.P;
        calculationPath = 'supercritical_grid_vapor';
      } else {
        // Try liquid grid as fallback
        gridResult = interpolateFromGrid(u, v, 'liquid');
        if (gridResult) {
          T = gridResult.T;
          P = gridResult.P;
          calculationPath = 'supercritical_grid_liquid';
        } else {
          throw new Error(`[WaterProps v4] Liquid/supercritical interpolation failed: u=${(u/1e3).toFixed(2)} kJ/kg, v=${(v*1e6).toFixed(2)} mL/kg, rho=${rho.toFixed(1)} kg/m³`);
        }
      }
    }
  } else {
    // Vapor. ABOVE the grid's hot edge at this v, the anchored ideal-gas
    // extension owns the region - test that FIRST, before asking the grid.
    //
    // The grid's last cells out here hold 1-2 points, and the MLS fit across
    // them disagrees with the grid's own hot-edge point by ~25 K. When the
    // grid was asked first and used whenever it returned anything, the two
    // models alternated as the query moved: T(u) at v = 20 m³/kg zig-zagged
    // 725 -> 752 -> 730 -> 760 -> 756 over 60 kJ/kg. Selecting on u_edge(v)
    // instead makes the branch a single-valued, monotone function of the
    // state, which is what anything solving through this surface needs (the
    // water/NCG energy split brackets a root in u). The extension is exactly
    // continuous with the edge point it is anchored to.
    const aboveEdge = superheatedVaporExtrapolation(u, v);
    const gridResult = aboveEdge ? null : interpolateFromGrid(u, v, 'vapor');

    if (aboveEdge) {
      T = aboveEdge.T;
      P = aboveEdge.P;
      calculationPath = 'vapor_superheat_extrapolation';
      lastVaporSlopeLnLn = -1;
    } else if (gridResult) {
      T = gridResult.T;
      P = gridResult.P;
      calculationPath = 'vapor_grid';
      if (gridResult.dlnPdlogV !== undefined) lastVaporSlopeLnLn = gridResult.dlnPdlogV / Math.LN10;
    } else {
      // ========================================================================
      // DO NOT ADD A FALLBACK HERE (beyond the two physical extensions below)
      // ========================================================================
      // If vapor grid interpolation fails, the state is outside the steam
      // table's coverage. Only TWO extensions are physically legitimate:
      //
      // 1. HOTTER than the grid's hot edge at this v (severely superheated
      //    steam, e.g. after a reactivity excursion): steam approaches ideal
      //    gas - extrapolate anchored at the grid edge (approved with user).
      // 2. Very low density vapor (v > 100 m³/kg), physically outside the
      //    steam table range: ideal gas.
      //
      // DO NOT use "near saturation" approximations.
      // DO NOT use ideal gas for states that should be in the grid.
      // Anything else means broken mass/energy bookkeeping - fail loudly.
      // ========================================================================

      // (extension 1 was already tried above, before the grid)
      const v_g_max = 206;  // m³/kg at triple point
      if (v > v_g_max * 0.5) {
        // Very low density vapor - use ideal gas approximation
        const idealResult = idealGasApproximation(u, v);
        T = idealResult.T;
        P = idealResult.P;
        calculationPath = 'vapor_ideal_gas';
        lastVaporSlopeLnLn = -1;
      } else {
        throw new Error(
          `[WaterProps v4] Vapor grid interpolation failed: u=${(u/1e3).toFixed(2)} kJ/kg, v=${(v*1e6).toFixed(2)} mL/kg, rho=${rho.toFixed(1)} kg/m³. ` +
          `This state is outside the valid range of the steam table grid ` +
          `(and not beyond its hot edge, so this is not a superheat miss). ` +
          `Check simulation mass/energy balance.`
        );
      }
    }
  }

  // Validate results - no clamping, fail if out of range.
  // On the ideal-gas path the only floor is "positive and finite": that path
  // is reached exactly when the water is too dilute for the tables, and a
  // dilute species HAS an arbitrarily small partial pressure - trace steam in
  // a 60 bar helium loop sits in the millipascals. An absolute Pa floor there
  // makes the trace-water limit unrepresentable, which is the whole regime a
  // gas-cooled plant lives in.
  //
  // Grid/extension paths: positive, and under the triple-point pressure
  // (611.657 Pa) only as a VAPOUR. No liquid exists below that pressure, so
  // a liquid or supercritical path that answers with one has gone wrong. A
  // superheated vapour, though, can be as thin as it likes: at v = 206..210
  // m³/kg (between the end of the saturated-vapour line and the hand-over to
  // the dilute path) vapour at 273-278 K sits at 600-611 Pa, and a flat
  // 611 Pa floor on every grid path refused it - humid gas near 0 C on its
  // way to saturation. What such a vapour must NOT be is above the
  // equilibrium pressure at its own temperature (the same test the dilute
  // path makes): then it is condensed, and the dome classification missed it.
  // (Known residue: within ~0.01 kJ/kg of the frost line at v = 206..210 the
  // grid's 0.04 K error reads a state the classifier calls vapour as 0.7 %
  // over the sublimation pressure, and this throws. Those states threw under
  // the flat floor too.)
  if (!(P > 0) || P > P_CRIT * 10) {
    throw new Error(`[WaterProps v4] Pressure out of range: P=${(P/1e6).toFixed(4)} MPa (u=${(u/1e3).toFixed(2)} kJ/kg, v=${(v*1e6).toFixed(2)} mL/kg, path=${calculationPath})`);
  }
  if (P < P_TRIPLE && calculationPath !== 'vapor_ideal_gas') {
    if (phase !== 'vapor') {
      throw new Error(`[WaterProps v4] Pressure out of range: P=${P.toFixed(2)} Pa is below the triple-point ` +
        `pressure (${P_TRIPLE} Pa) for a ${phase} state, which cannot exist there ` +
        `(u=${(u/1e3).toFixed(2)} kJ/kg, v=${(v*1e6).toFixed(2)} mL/kg, path=${calculationPath})`);
    }
    const P_equilibrium = T < T_TRIPLE ? sublimationPressure(T) : P_sat_from_T(T);
    if (P > P_equilibrium * (1 + 1e-9)) {
      throw new Error(`[WaterProps v4] Vapour below the triple-point pressure is CONDENSED: P=${P.toFixed(2)} Pa at ` +
        `T=${T.toFixed(3)} K is above the equilibrium ${T < T_TRIPLE ? 'sublimation' : 'saturation'} pressure ` +
        `${P_equilibrium.toFixed(2)} Pa there (u=${(u/1e3).toFixed(2)} kJ/kg, v=${(v*1e6).toFixed(2)} mL/kg, ` +
        `path=${calculationPath}). The dome/sub-triple classification should have caught it first.`);
    }
  }
  // Ceiling admits severe-accident superheat (steam near molten fuel). Above
  // ~2500K dissociation makes the ideal-gas extension overestimate T, which
  // is qualitatively acceptable for the sandbox; NaN/divergence still throws.
  //
  // FLOOR: the model's lowest temperature, not the triple point. A vapour can
  // legitimately be colder than 273.16 K as long as its pressure is below the
  // sublimation pressure there - a helium loop's trace moisture after a
  // blowdown to 2 bar is exactly that, at ~217 K and a few pascals - and it is
  // the SINGLE-PHASE branch that lands here, so admitting it does not touch
  // the two-phase or ice-vapour paths (both return above). This floor used to
  // read T_TRIPLE, and it is why a node whose water had gone cold could not be
  // stepped below the dome's bottom edge at all.
  if (T < T_MIN_MODEL || T > 5000) {
    throw new Error(`[WaterProps v4] Temperature out of range: T=${T.toFixed(2)} K ` +
      `(u=${(u/1e3).toFixed(2)} kJ/kg, v=${(v*1e6).toFixed(2)} mL/kg, path=${calculationPath}). ` +
      `The model floor is ${T_MIN_MODEL} K - see the sub-triple section for why.`);
  }

  lastCalculationPath = calculationPath;

  // Debug tracking for pressure jumps
  if (debugNodeId) {
    trackDebugState(debugNodeId, u, v, T, P, phase, calculationPath);
  }

  return {
    temperature: T,
    pressure: P,
    density: rho,
    phase,
    quality: phase === 'vapor' ? 1 : 0,
    iceFraction: 0,
    specificEnergy: u,
  };
}

// ============================================================================
// Exported Saturation Functions
// ============================================================================

/**
 * Equilibrium vapour pressure of water over its condensed phase (Pa).
 *
 * Above the triple point that is the saturation line from the tables; below
 * it, the condensed phase is ICE and the equilibrium pressure is the
 * sublimation pressure. Continuing the line is not a nicety: findTempBracket
 * clamps to the table's first row, so this function used to return 611.657 Pa
 * for ANY temperature below 273.16 K, which is 340x the true value at 217 K.
 * Every consumer that asks "what is the water partial pressure at this wall"
 * (the frost point, the condensation model's interface composition) was
 * therefore told a cold wall was in equilibrium with 611 Pa of vapour and
 * would not deposit.
 */
export function saturationPressure(T: number): number {
  loadDataSync();
  if (T < T_TRIPLE) return sublimationPressure(T);
  return P_sat_from_T(T);
}

/**
 * Temperature at which water's equilibrium vapour pressure is P (K) - i.e.
 * the dew point above the triple point and the FROST POINT below it.
 *
 * Below P_triple the table's binary search would extrapolate linearly in P off
 * its first row, which is meaningless (P_sub falls exponentially); invert the
 * sublimation curve instead.
 */
export function saturationTemperature(P: number): number {
  loadDataSync();
  if (!saturationDome) throw new Error('Saturation dome not loaded');

  if (P < tripleAnchor!.P) return temperatureFromSublimationPressure(P);

  // Binary search on raw data
  const rawData = saturationDome.raw_data;
  const P_MPa = P / 1e6;

  let lo = 0, hi = rawData.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (rawData[mid].P_MPa <= P_MPa) lo = mid;
    else hi = mid;
  }

  if (lo === hi) return rawData[lo].T_K;

  const t = (P_MPa - rawData[lo].P_MPa) / (rawData[hi].P_MPa - rawData[lo].P_MPa);
  return rawData[lo].T_K + t * (rawData[hi].T_K - rawData[lo].T_K);
}

// The four saturated-property accessors below continue onto the SUBLIMATION
// line for T < T_triple, where the condensed phase is ice: density RHO_ICE,
// energy u_ice(T), and the vapour on the vapour-over-ice line. Without the
// branch findTempBracket clamps them all to the triple-point row, which tells
// a caller working at 217 K that the condensate is liquid water at 1000 kg/m³
// with u = 0 - a fabrication, and one that quietly loses the heat of fusion.

export function saturatedLiquidDensity(T: number): number {
  loadDataSync();
  if (T < T_TRIPLE) return RHO_ICE;
  const v_f = v_f_from_T(T);
  return 1 / v_f;
}

export function saturatedVaporDensity(T: number): number {
  loadDataSync();
  if (T < T_TRIPLE) return 1 / vaporOverIceVolumeAtT(T);
  const v_g = v_g_from_T(T);
  return 1 / v_g;
}

export function saturatedLiquidEnergy(T: number): number {
  loadDataSync();
  if (T < T_TRIPLE) return iceEnergyAtT(T);
  return u_f_from_T(T);
}

export function saturatedVaporEnergy(T: number): number {
  loadDataSync();
  if (T < T_TRIPLE) return vaporOverIceEnergyAtT(T);
  return u_g_from_T(T);
}

/**
 * What the phase change at T adds to the INTERNAL energy, u_g less that of the
 * condensed phase (J/kg). Making steam against the pressure takes P·Δv more:
 * heatOfVaporization, which is the h_fg of every boiling and condensation
 * correlation. (This one was called latentHeat, and was used as that.)
 *
 * Above the triple point that is u_g - u_f (vaporisation, ~2375 kJ/kg at 273 K
 * falling to zero at the critical point). Below it the condensed phase is ice
 * and the change is SUBLIMATION: u_g - u_ice, ~2708 kJ/kg. Without this branch
 * the table clamp made a depositing wall pay only the heat of vaporisation and
 * left the heat of fusion (333 kJ/kg, 12% of the total) unaccounted for.
 */
export function latentInternalEnergy(T: number): number {
  loadDataSync();
  if (T < T_TRIPLE) return vaporOverIceEnergyAtT(T) - iceEnergyAtT(T);
  return u_g_from_T(T) - u_f_from_T(T);
}

export function saturatedLiquidEnthalpy(P: number): number {
  loadDataSync();
  const T = saturationTemperature(P);
  const u_f = u_f_from_T(T);
  const v_f = v_f_from_T(T);
  return u_f + P * v_f;  // h = u + Pv
}

export function saturatedVaporEnthalpy(P: number): number {
  loadDataSync();
  const T = saturationTemperature(P);
  const u_g = u_g_from_T(T);
  const v_g = v_g_from_T(T);
  return u_g + P * v_g;
}

/** h_fg at T (J/kg): the heat that boils a kilogram, or that a kilogram
 *  condensing gives up. Below the triple point, that of sublimation. */
export function heatOfVaporization(T: number): number {
  return latentInternalEnergy(T) + saturationPressure(T) * (1 / saturatedVaporDensity(T) - 1 / saturatedLiquidDensity(T));
}

// ============================================================================
// Compatibility Functions
// ============================================================================

/** Heat capacity of saturated liquid at constant volume (J/kg-K). */
export function liquidCv(T: number): number {
  return liquidSlopes(saturatedLiquidEnergy(T), 1 / saturatedLiquidDensity(T)).cv;
}

export function vaporCv(T: number): number {
  return 1400 + 0.47 * Math.max(0, T - 373);
}

/** Specific heat of ice Ih (J/kg-K). Held constant, like liquidCv - the real
 *  value runs from 2.10 kJ/kg-K at the triple point to ~1.4 at 150 K, and this
 *  is the same 2.05 the ice line's caloric model uses, so a node's heat
 *  capacity and its energy never disagree about the solid. */
export function iceCv(_T?: number): number {
  return CP_ICE;
}

export async function preloadWaterProperties(): Promise<void> {
  if (dataLoaded) return;

  console.log('[WaterProps v4] Preloading water properties...');

  await loadSaturationDome();
  await loadGridData();

  // Build the saturation curve after dome data is loaded
  buildSaturationCurve();

  dataLoaded = true;
  console.log('[WaterProps v4] Preload complete');
}

export function isWaterPropertiesLoaded(): boolean {
  return dataLoaded;
}

export function addEnergy(mass: number, energy: number, volume: number, added: number): WaterState {
  return calculateState(mass, energy + added, volume);
}

export function effectiveSpecificHeat(state: WaterState): number {
  if (state.phase === 'liquid') return liquidCv(state.temperature);
  // A frost node reports phase 'vapor' (the aerosol convention) but is a
  // condensed-vapour equilibrium like a two-phase node: heat goes into
  // subliming ice at nearly constant temperature, so it gets the same
  // latent-heat buffer, with latentHeat already on the sublimation line there.
  if (state.phase === 'vapor' && !(state.iceFraction > 0)) return vaporCv(state.temperature);
  return latentInternalEnergy(state.temperature) / 10;
}

export function energyFromTemperature(T: number, phase: 'liquid' | 'two-phase' | 'vapor', quality = 0): number {
  if (phase === 'liquid') return saturatedLiquidEnergy(T);
  if (phase === 'vapor') return saturatedVaporEnergy(T);
  const u_f = saturatedLiquidEnergy(T);
  const u_g = saturatedVaporEnergy(T);
  return u_f + quality * (u_g - u_f);
}

// Profiling stubs
export interface WaterPropsProfile {
  calculateStateCalls: number;
  calculateStateCacheHits: number;
  calculateStateTime: number;
  pressureFeedbackCalls: number;
  pressureFeedbackTime: number;
}

export function getWaterPropsProfile(): WaterPropsProfile {
  return {
    calculateStateCalls: 0,
    calculateStateCacheHits: 0,
    calculateStateTime: 0,
    pressureFeedbackCalls: 0,
    pressureFeedbackTime: 0,
  };
}

export function resetWaterPropsProfile(): void {}
export function clearStateCache(): void {}
export function setWaterPropsDebug(_enabled: boolean): void {}
export function getWaterPropsDebugLog(): string[] { return []; }

// Debug utilities
let debugNodeId: string | null = null;
let debugPressureJumpThreshold = 0.5; // Log if pressure changes by more than 50%
const pressureHistory = new Map<string, { P: number; phase: string; u: number; v: number }>();
let lastCalculationPath = 'none';

export function setDebugNodeId(nodeId: string | null): void {
  debugNodeId = nodeId;
}

export function clearPressureHistory(): void {
  pressureHistory.clear();
}

/**
 * Track state changes for a specific node and log pressure jumps
 */
function trackDebugState(
  nodeId: string,
  u: number,
  v: number,
  T: number,
  P: number,
  phase: string,
  calculationPath: string
): void {
  const prev = pressureHistory.get(nodeId);

  if (prev) {
    const pressureRatio = P / prev.P;
    const phaseChanged = phase !== prev.phase;

    if (phaseChanged || pressureRatio > (1 + debugPressureJumpThreshold) || pressureRatio < 1 / (1 + debugPressureJumpThreshold)) {
      const jumpType = phaseChanged ? `PHASE TRANSITION (${prev.phase}→${phase})` : 'PRESSURE JUMP';

      console.warn(`[${jumpType}] Node ${nodeId}: ${(prev.P/1e5).toFixed(2)} bar → ${(P/1e5).toFixed(2)} bar (${((pressureRatio-1)*100).toFixed(0)}% change)`);
      console.warn(`  Path: ${calculationPath}`);
      console.warn(`  Previous: u=${(prev.u/1e3).toFixed(2)} kJ/kg, v=${(prev.v*1e6).toFixed(2)} mL/kg`);
      console.warn(`  Current:  u=${(u/1e3).toFixed(2)} kJ/kg, v=${(v*1e6).toFixed(2)} mL/kg`);
      console.warn(`  T=${(T-273.15).toFixed(1)}°C, ρ=${(1/v).toFixed(1)} kg/m³`);
    }
  }

  pressureHistory.set(nodeId, { P, phase, u, v });
}

// Debug/calculation logging stubs (compatibility with v3)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function enableCalculationDebug(_enabled: boolean): void {}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function getCalculationDebugLog(): any[] { return []; }

/**
 * Compressed liquid density from (P, u); saturated liquid at or below the
 * saturation pressure. Null where no saturated liquid has that energy.
 */
export function lookupCompressedLiquidDensity(P: number, u: number): number | null {
  loadDataSync();
  const Ts = T_from_u_f(u);
  if (!isFinite(Ts) || Ts < T_TRIPLE || Ts > T_CRIT) return null;
  return (1 + Math.max(0, liquidSqueeze(Ts, P - P_sat_from_T(Ts)))) / v_f_from_T(Ts);
}

/**
 * Lookup pressure from (u, v) for liquid.
 * Uses saturation-anchored interpolation.
 */
export function lookupPressureFromUV(u: number, v: number): number | null {
  loadDataSync();

  const result = interpolateLiquidWithSaturationAnchor(u, v);
  return result ? result.P : null;
}

export interface SaturationDistanceResult {
  distance: number;
  v_mLkg: number;
  u_kJkg: number;
  P_sat_closest: number;
  v_f_closest: number;
}

export function distanceToSaturationLine(u_Jkg: number, v_m3kg: number): SaturationDistanceResult {
  loadDataSync();

  const v_mLkg = v_m3kg * 1e6;
  const u_kJkg = u_Jkg / 1000;

  // Find saturation state at this u
  const T_sat = T_from_u_f(u_Jkg);
  const v_f = v_f_from_T(T_sat);
  const P_sat = P_sat_from_T(T_sat);

  const v_f_mLkg = v_f * 1e6;
  const dv = v_mLkg - v_f_mLkg;

  // Distance in mL/kg (same scale as u in kJ/kg)
  const distance = dv < 0 ? Math.abs(dv) : -Math.abs(dv);

  return {
    distance,
    v_mLkg,
    u_kJkg,
    P_sat_closest: P_sat,
    v_f_closest: v_f_mLkg,
  };
}

export interface StabilityInfo {
  regime: string;
  isStiff: boolean;
  characteristicTime: number;
  warnings: string[];
}

export function analyzeStability(state: WaterState, volume: number): StabilityInfo {
  // Use thermal diffusion timescale, not acoustic timescale
  // Thermal equilibration happens on timescales of seconds, not microseconds
  const L = Math.cbrt(volume);  // characteristic length
  const alpha = 1.5e-7;  // thermal diffusivity of water (m²/s)
  const thermalTime = L * L / alpha;

  const warnings: string[] = [];
  let regime = 'normal';

  if (state.phase === 'two-phase') {
    regime = 'two-phase';
    if (state.quality > 0.9) {
      warnings.push('High quality - approaching dry-out');
    }
  } else if (state.temperature > 600) {
    regime = 'high-temperature';
    warnings.push('High temperature - near critical region');
  }

  return {
    regime,
    isStiff: thermalTime < 0.01,  // Stiff if thermal time < 10ms
    characteristicTime: thermalTime,
    warnings,
  };
}

export function suggestMaxTimestep(_state: WaterState, _volume: number): number {
  return 0.1;
}

// Debug exports for testing saturation curve
/** Which branch calculateState took for the last call - diagnostics only.
 *  Lets probes see grid vs. hot-edge extension vs. ideal gas without having
 *  to infer it from the numbers. */
export function DEBUG_getLastCalculationPath(): string {
  return lastCalculationPath;
}

export function DEBUG_getSaturationCurve() {
  return saturationCurve;
}

export function DEBUG_findSaturationU(v: number): number | null {
  return findSaturationU(v);
}

export function DEBUG_isInsideTwoPhaseDome(u: number, v: number) {
  return isInsideTwoPhaseDome(u, v);
}
