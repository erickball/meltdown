/**
 * Swirl separator geometry: a bank of round barrels side by side, each with
 * fixed vanes at its foot. How it separates is phase-profile.ts ("Swirl
 * separators"); this is the shape both the simulation and the views read.
 */

export interface SeparatorGeometry {
  id: string;
  /** Barrels in parallel. */
  units: number;
  /** Inside diameter of one barrel, m. */
  barrelDiameter: number;
  /** Barrel length, m. */
  height: number;
  /** Swirl vane exit angle from the barrel's axis, degrees. */
  vaneAngle: number;
  /** Form loss of the vanes and the pick-off ring, on the barrel's bore. */
  lossCoefficient: number;
  /** Share of the barrel's cross-section, next to the wall, that the pick-off
   *  ring sends to the drain. */
  skimmerFraction: number;
}

/** Barrel spacing over barrel diameter, as drawn. */
const PITCH = 1.3;

function checked(s: SeparatorGeometry): SeparatorGeometry {
  const bad = (what: string): never => {
    throw new Error(`[Separator] '${s.id}': ${what}.`);
  };
  if (!(s.units >= 1)) bad(`has ${s.units} barrels`);
  if (!(s.barrelDiameter > 0)) bad(`has barrels ${s.barrelDiameter} m across`);
  if (!(s.height > 0)) bad(`has barrels ${s.height} m long`);
  if (!(s.vaneAngle >= 0 && s.vaneAngle < 90)) bad(`has its vanes at ${s.vaneAngle} degrees; they must be from 0 to under 90`);
  if (!(s.lossCoefficient >= 0)) bad(`has a loss coefficient of ${s.lossCoefficient}`);
  if (!(s.skimmerFraction > 0 && s.skimmerFraction < 1)) bad(`skims off ${s.skimmerFraction} of its cross-section; it must be between 0 and 1`);
  return s;
}

/** Cross-section of all the barrels together, m2. */
export function separatorFlowArea(s: SeparatorGeometry): number {
  checked(s);
  return s.units * Math.PI * s.barrelDiameter * s.barrelDiameter / 4;
}

export function separatorVolume(s: SeparatorGeometry): number {
  return separatorFlowArea(s) * s.height;
}

/** Where the barrels stand in the bank, as offsets from its centre: the
 *  places of a triangular lattice nearest the middle. */
export function separatorBarrelPositions(units: number, barrelDiameter: number): Array<{ x: number; y: number }> {
  const pitch = PITCH * barrelDiameter;
  const reach = Math.ceil(Math.sqrt(units)) + 1;
  const all: Array<{ x: number; y: number }> = [];
  for (let row = -reach; row <= reach; row++) {
    for (let k = -reach; k <= reach; k++) {
      all.push({ x: pitch * (k + (row % 2 === 0 ? 0 : 0.5)), y: pitch * row * Math.sqrt(3) / 2 });
    }
  }
  const at = all.map(p => ({ ...p, r: p.x * p.x + p.y * p.y })).sort((a, b) => a.r - b.r || a.y - b.y || a.x - b.x).slice(0, units);
  const cx = at.reduce((v, p) => v + p.x, 0) / units, cy = at.reduce((v, p) => v + p.y, 0) / units;
  return at.map(p => ({ x: p.x - cx, y: p.y - cy }));
}

/** Diameter of the round bank the barrels stand in. */
export function separatorBankWidth(units: number, barrelDiameter: number): number {
  let r = 0;
  for (const p of separatorBarrelPositions(units, barrelDiameter)) r = Math.max(r, Math.hypot(p.x, p.y));
  return 2 * r + barrelDiameter;
}

export type SeparatorPort = 'inlet' | 'steam' | 'drain';

export function separatorPortKind(id: string, portId: string): SeparatorPort {
  for (const kind of ['inlet', 'steam', 'drain'] as const) if (portId.endsWith(`-${kind}`)) return kind;
  throw new Error(`[Separator] '${id}': port '${portId}' is not an inlet, a steam outlet or a drain.`);
}

/** The ports of a separator: flow in at the foot, steam out at the top, water
 *  out of the side at the pick-off ring's height. */
export function separatorPorts(id: string, width: number, height: number): Array<{
  id: string; position: { x: number; y: number }; direction: 'both';
}> {
  return [
    { id: `${id}-inlet`, position: { x: 0, y: height / 2 }, direction: 'both' },
    { id: `${id}-steam`, position: { x: 0, y: -height / 2 }, direction: 'both' },
    { id: `${id}-drain`, position: { x: width / 2, y: height * 0.35 }, direction: 'both' },
  ];
}

/**
 * Which part of the node a port opens onto. The node's height is read as the
 * share of the cross-section counted from the wall inwards, so the drain takes
 * the outer `skimmerFraction` of it and the steam outlet the rest; what enters
 * is spread over all of it by the vanes. The film's surface is ruffled by a
 * twentieth of the section either way.
 */
export function separatorOpening(s: SeparatorGeometry, port: SeparatorPort): {
  elevation: number; openingHeight: number; tolerance: number; share: number;
} {
  const f = checked(s).skimmerFraction;
  const [lo, hi] = port === 'inlet' ? [0, 1] : port === 'drain' ? [0, f] : [f, 1];
  return {
    elevation: s.height * (lo + hi) / 2, openingHeight: s.height * (hi - lo),
    tolerance: 0.05 * s.height, share: hi - lo,
  };
}
