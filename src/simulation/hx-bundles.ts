/**
 * Tube-bundle naming for heat exchangers.
 *
 * A heat exchanger's shell can hold more than one independent tube bundle
 * (`bundleCount`). Each bundle is its own flow node, its own tube metal, its
 * own burst boundary and - for moving-boundary tubes - its own subcooled /
 * boiling / superheated partition; they share the shell fluid and split the
 * shell flow between them. This is what lets one OTSG shell feed two separate
 * steam headers, the way a modular helical boiler does.
 *
 * The FIRST bundle keeps the names a single-bundle exchanger has always had
 * (`id-tube`, `id-tubes`, ports `id-tube-top` ...); later bundles suffix
 * `-b{n}`, counting from 2. That asymmetry is deliberate and load-bearing:
 * adding a bundle to an existing exchanger must not rename anything that
 * already exists, or every saved plant, preset and drawn connection into the
 * original bundle would break.
 *
 * These helpers are the ONE place that convention lives - the factory, the
 * renderer and the UI all read it from here.
 */

/** Number of independent tube bundles in this exchanger's shell (>= 1). */
export function hxBundleCount(hx: { bundleCount?: number } | undefined): number {
  const n = Math.round(hx?.bundleCount ?? 1);
  return n >= 1 ? n : 1;
}

/** Name suffix for bundle `b` (0-based): empty for the first bundle. */
export function hxBundleSuffix(b: number): string {
  return b > 0 ? `-b${b + 1}` : '';
}

/** Flow-node ID of bundle `b` (0-based). */
export function hxTubeNodeId(componentId: string, b: number): string {
  return `${componentId}-tube${hxBundleSuffix(b)}`;
}

/** Thermal-node ID of bundle `b`'s tube metal (0-based). */
export function hxTubeMetalId(componentId: string, b: number): string {
  return `${componentId}-tubes${hxBundleSuffix(b)}`;
}

/** Every bundle's flow-node ID, in bundle order. */
export function hxTubeNodeIds(componentId: string, count: number): string[] {
  return Array.from({ length: count }, (_, b) => hxTubeNodeId(componentId, b));
}

/** True for any heat-exchanger tube-side flow node ID (`x-tube`, `x-tube-b3`, `x-tube-s2`). */
export function isHxTubeNodeId(nodeId: string): boolean {
  return /-tube(-[bs]\d+)?$/.test(nodeId);
}

/** True for any heat-exchanger shell-side flow node ID (`x-shell`, `x-shell-s2`). */
export function isHxShellNodeId(nodeId: string): boolean {
  return /-shell(-s\d+)?$/.test(nodeId);
}

/**
 * How many lengths the exchanger is cut into along its axis (`axialSections`).
 *
 * One stirred volume a side cannot make a stream leave hotter than the other
 * stream leaves: with equal flows that is half the possible heat, however
 * large the exchanger. Cut into N, with the streams passing the lengths in
 * opposite order, the most it can reach is N/(N+1). A recuperator needs that;
 * a boiler, with one side at one temperature, does not.
 *
 * The first length keeps the plain names; later ones suffix `-s{n}`, counting
 * from 2, away from the bottom (vertical) or the left end (horizontal).
 */
export function hxAxialSections(hx: { axialSections?: number } | undefined): number {
  return Math.max(1, Math.round(hx?.axialSections ?? 1));
}

/** ID of length `k` (0-based) of a node named `base` (a tube, shell or metal node). */
export function hxSectionId(base: string, k: number): string {
  return k > 0 ? `${base}-s${k + 1}` : base;
}

/**
 * Bundle index (0-based) a port ID refers to. Ports of the second and later
 * bundles end in `-b{n}`; anything else belongs to the first bundle.
 */
export function hxBundleIndexFromPortId(portId: string): number {
  const m = /-b(\d+)$/.exec(portId);
  return m ? Math.max(0, parseInt(m[1], 10) - 1) : 0;
}

/**
 * Per-tube length as a multiple of the bundle's height: a U-tube runs up,
 * around and back down; a straight tube runs once; a helical coil winds, and
 * how far it winds is geometry, not a guess.
 *
 * A helix of radius r and pitch P has length sqrt(1 + (2 pi r / P)^2) per unit
 * of axial rise, so the factor is set by how tightly the coil is wound - and
 * what sets THAT is packing. The bundle has to fit in the annulus between the
 * central riser and the shell wall, and the tubes it contains occupy
 *
 *     N * lambda * H * (pi/4) d^2   of   phi * pi (r_out^2 - r_in^2) * H
 *
 * so lambda = 4 phi (r_out^2 - r_in^2) / (N d^2). Fewer tubes in the same
 * shell means each one has to be longer to fill it - which is exactly the
 * trade a designer makes, and why tube count and tube length cannot be set
 * independently.
 *
 * phi = 0.2 is the volumetric packing of a GAS-side helical bundle: the tubes
 * take a fifth of the annulus and the rest is flow path, because a gas side
 * that packs tighter cannot pass its flow without eating the whole pressure
 * budget. (A liquid-side bundle packs 2-3x tighter, which is why this is a
 * helical-specific number.) For a 2.8 m shell with 300 tubes of 19 mm it
 * gives ~12, or ~170 m of tube - the right order for a 200 MW helical SG,
 * whose surface has to come out near 3000 m2.
 */
const HELICAL_PACKING = 0.20;
/** The tightest a bundle could be wound before tubes touch - the fit limit a
 *  hand-set factor is checked against. */
const HELICAL_PACKING_MAX = 0.55;
/** The coil annulus as fractions of the shell radius: a central riser inside,
 *  a clearance outside. */
export const COIL_R_IN = 0.30, COIL_R_OUT = 0.95;

export interface HxTubeGeometry {
  hxType?: string;
  /** Drawn footprint: a vertical shell is `width` across and `height` long,
   *  a horizontal one the other way round (see hxIsVertical). */
  width?: number;
  height?: number;
  orientation?: string;
  plenumLength?: number;
  tubeOD?: number;
  tubeCount?: number;
  /** Hand-set length factor, overriding the packing derivation. Refused if
   *  the tubes would not physically fit. */
  tubeLengthFactor?: number;
}

/**
 * Whether the shell's axis is vertical. The construction UI stores the
 * orientation explicitly; older saves and the presets encode it only in the
 * drawn footprint (a vertical shell is taller than it is wide).
 */
export function hxIsVertical(hx: { orientation?: string; width?: number; height?: number }): boolean {
  if (hx.orientation === 'vertical' || hx.orientation === 'horizontal') {
    return hx.orientation === 'vertical';
  }
  return (hx.height ?? 0) >= (hx.width ?? 0);
}

/** Shell inside diameter (m): the footprint dimension across the axis. */
export function hxShellDiameter(hx: HxTubeGeometry): number {
  return (hxIsVertical(hx) ? hx.width : hx.height) || 3;
}

/** Shell length along its axis (m), not counting the plenum caps. */
export function hxShellLength(hx: HxTubeGeometry): number {
  return (hxIsVertical(hx) ? hx.height : hx.width) || 5;
}

/** Coil annulus cross-section (m2) available to the tubes. */
function coilAnnulusArea(hx: HxTubeGeometry): number {
  const R = hxShellDiameter(hx) / 2;
  return Math.PI * ((COIL_R_OUT * R) ** 2 - (COIL_R_IN * R) ** 2);
}

/** The length factor a helical bundle's own geometry implies. */
export function helicalLengthFactor(hx: HxTubeGeometry): number {
  const d = hx.tubeOD || 0.022;
  const n = Math.max(1, hx.tubeCount || 1000);
  const tubeCrossSection = Math.PI * d * d / 4;
  return HELICAL_PACKING * coilAnnulusArea(hx) / (n * tubeCrossSection);
}

export function hxTubeLengthFactor(hx: HxTubeGeometry | string | undefined): number {
  // Callers that only have the type keep the simple behaviour.
  if (typeof hx === 'string' || hx === undefined) {
    return hx === 'utube' ? 2.1 : 1.0;
  }
  const derived = hx.hxType === 'utube' ? 2.1
    : hx.hxType === 'helical' ? helicalLengthFactor(hx)
    : 1.0;
  const manual = hx.tubeLengthFactor;
  if (manual === undefined) {
    if (derived < 1) {
      throw new Error(
        `[HX] ${hx.tubeCount} tubes of ${((hx.tubeOD || 0.022) * 1e3).toFixed(0)} mm cannot fit ` +
        `a ${hxShellDiameter(hx).toFixed(1)} m shell: even wound flat they need ` +
        `${(1 / derived).toFixed(1)}x the annulus there is. Fewer tubes, or a wider shell.`);
    }
    return derived;
  }
  // A hand-set factor is honoured as long as the tubes fit. Winding tighter
  // than the derivation means packing denser, and there is a limit.
  const maxFactor = derived * (HELICAL_PACKING_MAX / HELICAL_PACKING);
  if (!(manual >= 1)) {
    throw new Error(
      `[HX] tubeLengthFactor ${manual} is below 1 - a tube cannot be shorter than the ` +
      `bundle it runs through.`);
  }
  if (hx.hxType === 'helical' && manual > maxFactor) {
    throw new Error(
      `[HX] tubeLengthFactor ${manual.toFixed(1)} does not fit: ${hx.tubeCount} tubes that long ` +
      `would pack ${(HELICAL_PACKING * manual / derived * 100).toFixed(0)}% of the coil annulus, ` +
      `past the ${(HELICAL_PACKING_MAX * 100).toFixed(0)}% where tubes touch. The most that fits ` +
      `is ${maxFactor.toFixed(1)}.`);
  }
  return manual;
}

/** Tube inner diameter (m). The wall is not modelled per tube; 12% of OD is
 *  the usual thin-wall ratio for boiler tubing at these pressures. */
export function hxTubeInnerDiameter(tubeOD: number | undefined): number {
  return (tubeOD || 0.022) * 0.88;
}

/** Length along the shell axis the tubes occupy (m): the whole shell. The
 *  plenums are caps outside it - the dialog's elevation is the shell bottom
 *  with the plenum below, and the renderer draws them past the shell ends.
 *  (Height for a vertical shell, hence the name.) */
export function hxBundleHeight(hx: HxTubeGeometry): number {
  return hxShellLength(hx);
}

/** Length of one tube through the bundle (m). */
export function hxTubeLength(hx: HxTubeGeometry): number {
  return hxTubeLengthFactor(hx) * hxBundleHeight(hx);
}

/**
 * What the tubes hold and what they take out of the shell (m3), for the whole
 * exchanger (all bundles). Inside: the bore over the tube length. Outside:
 * the OD over the same length. `bore` comes from the caller because the wall
 * is sized from the tube-side pressure rating (factory hxTubeBore).
 */
export function hxTubeVolumes(hx: HxTubeGeometry, bore: number): { inside: number; displaced: number } {
  const n = hx.tubeCount || 1000;
  const L = hxTubeLength(hx);
  const od = hx.tubeOD || 0.022;
  return {
    inside: n * Math.PI * bore * bore / 4 * L,
    displaced: n * Math.PI * od * od / 4 * L,
  };
}

/**
 * A helical bundle as the tube bank the shell-side gas crosses.
 *
 * The coils are wound nearly flat, so gas running along the shell axis meets
 * them broadside: row after row of cylinders in crossflow, which is what both
 * the shell-side film and the shell-side pressure drop are made of. The bank
 * follows from the same packing the tube length does. Cut the bundle through
 * its axis and each tube shows as a circle of diameter d in a cell S_T wide
 * (between coil layers) and S_L tall (between turns), and the fraction of
 * that plane the circles cover is the volumetric packing:
 *
 *     phi = (pi/4) d^2 / (S_T S_L)
 *
 * The layers are concentric, so a tube sits directly downstream of the one in
 * the turn above - an IN-LINE bank - and with nothing to make the two pitches
 * differ they are taken equal: S/d = sqrt(pi / (4 phi)). At the derived 20%
 * packing that is 1.98; where the tubes are wound as tight as they go, 1.19.
 */
export interface HelicalTubeBank {
  tubeOD: number;       // m
  /** S/d, the same across the layers and along the flow. */
  pitchRatio: number;
  /** m2 - the coil annulus the gas approaches, tubes not yet subtracted. */
  faceArea: number;
  /** Tube rows the gas crosses on its way through the bundle. */
  rows: number;
}

export function helicalTubeBank(hx: HxTubeGeometry): HelicalTubeBank {
  const tubeOD = hx.tubeOD || 0.022;
  const packing = HELICAL_PACKING * hxTubeLengthFactor(hx) / helicalLengthFactor(hx);
  const pitchRatio = Math.sqrt(Math.PI / (4 * packing));
  return {
    tubeOD,
    pitchRatio,
    faceArea: coilAnnulusArea(hx),
    rows: hxBundleHeight(hx) / (pitchRatio * tubeOD),
  };
}

/** Narrowest free area between the tubes of a bank (m2): where the gas runs
 *  fastest, and the velocity its pressure loss is counted in. */
export function tubeBankMinFlowArea(bank: { pitchRatio: number; faceArea: number }): number {
  return bank.faceArea * (1 - 1 / bank.pitchRatio);
}

/**
 * Pressure-loss coefficient of ONE row of an in-line bank, on the velocity
 * head in the narrowest gap: dP = rows * xi * rho v_max^2 / 2 (Jakob's
 * correlation, xi = 4 f').
 *
 * Jakob's factor falls as Re^-0.15. The hydraulic model carries one fixed K
 * per connection, so the Reynolds number is fixed here at 2e4 - the middle of
 * what a gas-cooled bundle runs at (1e4 would read 11% higher, 1e5 21%
 * lower). The same approximation as the constant Darcy factor on the tube
 * side.
 */
export function tubeBankRowLossCoefficient(pitchRatio: number): number {
  const gap = pitchRatio - 1;
  const fPrime = (0.044 + 0.08 * pitchRatio / Math.pow(gap, 0.43 + 1.13 / pitchRatio)) *
    Math.pow(2e4, -0.15);
  return 4 * fPrime;
}

/**
 * The shell side's free volume (m3): the shell cylinder less what the tubes
 * displace. Negative means the tubes do not fit (the factory refuses it).
 */
export function hxShellSideVolume(hx: HxTubeGeometry, bore: number): number {
  const D = hxShellDiameter(hx);
  return Math.PI * D * D / 4 * hxBundleHeight(hx) - hxTubeVolumes(hx, bore).displaced;
}

/**
 * Saves from before the construction UI stored the real tube count in
 * `tubeCount` kept a visual count there (5..10) and the real one in
 * `realTubeCount`, which the simulation never read - a built exchanger
 * simulated as 5 tubes. Moves the real count where it is read.
 */
export function hxMigrateTubeCount(hx: { tubeCount?: number; realTubeCount?: number }): void {
  if (hx.realTubeCount !== undefined) {
    hx.tubeCount = hx.realTubeCount;
    delete hx.realTubeCount;
  }
}
