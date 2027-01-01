/**
 * Ice condenser geometry: baskets of ice standing in a ring that hugs the
 * inside of a containment wall, over an open plenum the lower doors let into.
 * How the ice melts is simulation/operators/ice-bed.ts; this is the shape both
 * the simulation and the views read.
 */

export interface IceCondenserGeometry {
  id: string;
  /** Across the outside of the ring, m. */
  outerDiameter: number;
  /** Outer less inner radius, m. */
  bedWidth: number;
  /** How much of a full circle the ring goes round, degrees. The gap faces south. */
  arc: number;
  /** Floor of the lower plenum to the top of the baskets, m. */
  height: number;
  /** Height of the baskets, m. The rest of the height is the plenum below them. */
  bedHeight: number;
  basketCount: number;
  basketDiameter: number;
  /** Ice as loaded, kg. */
  iceMass: number;
}

/** kg/m3, solid ice at the melting point (what is in a basket is flakes, and mostly gaps). */
export const ICE_DENSITY = 917;

const bad = (g: IceCondenserGeometry, what: string): never => {
  throw new Error(`[IceCondenser] '${g.id}': ${what}.`);
};

export interface IceCondenserSizes {
  innerRadius: number;
  outerRadius: number;
  /** Plan area of the ring, m2. */
  planArea: number;
  /** What the solid ice takes of that over the height of the baskets, m2. */
  iceCrossSection: number;
  /** Room for gas and water, m3. */
  freeVolume: number;
  /** Between the baskets, m2. */
  freeFlowArea: number;
  /** Round the baskets, m2. */
  basketArea: number;
  /** 4 x free area / wetted perimeter, m. */
  hydraulicDiameter: number;
  /** Ice in a basket over the basket's volume, kg/m3. */
  packing: number;
  plenumHeight: number;
}

export function iceCondenserSizes(g: IceCondenserGeometry): IceCondenserSizes {
  const outerRadius = g.outerDiameter / 2, innerRadius = outerRadius - g.bedWidth;
  if (!(g.bedWidth > 0) || !(innerRadius > 0)) bad(g, `a bed ${g.bedWidth} m wide does not fit a ring ${g.outerDiameter} m across`);
  if (!(g.arc > 0 && g.arc <= 360)) bad(g, `goes ${g.arc} degrees round; it must be from 0 to 360`);
  if (!(g.bedHeight > 0 && g.bedHeight < g.height)) bad(g, `its ${g.bedHeight} m baskets leave no plenum in a height of ${g.height} m`);
  if (!(g.basketCount >= 1) || !(g.basketDiameter > 0)) bad(g, `has ${g.basketCount} baskets ${g.basketDiameter} m across`);
  if (!(g.iceMass > 0)) bad(g, `is loaded with ${g.iceMass} kg of ice`);
  const planArea = Math.PI * (outerRadius ** 2 - innerRadius ** 2) * g.arc / 360;
  const baskets = g.basketCount * Math.PI * g.basketDiameter ** 2 / 4;
  const freeFlowArea = planArea - baskets;
  if (!(freeFlowArea > 0)) bad(g, `${g.basketCount} baskets take ${baskets.toFixed(0)} m2 of a ring of ${planArea.toFixed(0)} m2`);
  const packing = g.iceMass / (baskets * g.bedHeight);
  if (packing > ICE_DENSITY) bad(g, `${(g.iceMass / 1000).toFixed(0)} t of ice does not fit its baskets, which hold ${(baskets * g.bedHeight * ICE_DENSITY / 1000).toFixed(0)} t packed solid`);
  const iceCrossSection = g.iceMass / (ICE_DENSITY * g.bedHeight);
  const perimeter = g.basketCount * Math.PI * g.basketDiameter;
  return {
    innerRadius, outerRadius, planArea, iceCrossSection, freeFlowArea, packing,
    freeVolume: planArea * g.height - iceCrossSection * g.bedHeight,
    basketArea: perimeter * g.bedHeight,
    hydraulicDiameter: 4 * freeFlowArea / perimeter,
    plenumHeight: g.height - g.bedHeight,
  };
}

export type IceCondenserPort = 'inlet' | 'outlet' | 'drain';

export function iceCondenserPortKind(id: string, portId: string): IceCondenserPort {
  for (const kind of ['inlet', 'outlet', 'drain'] as const) if (portId.endsWith(`-${kind}`)) return kind;
  throw new Error(`[IceCondenser] '${id}': port '${portId}' is not the lower doors, the top doors or a drain.`);
}

/** The lower doors in the plenum's side, the doors over the ice, and the floor drains. */
export function iceCondenserPorts(g: IceCondenserGeometry): Array<{
  id: string; position: { x: number; y: number }; direction: 'in' | 'out';
}> {
  const up = (z: number): number => g.height / 2 - z;
  return [
    { id: `${g.id}-inlet`, position: { x: -g.outerDiameter / 2 + g.bedWidth, y: up(iceCondenserPortElevation(g, 'inlet')) }, direction: 'in' },
    { id: `${g.id}-outlet`, position: { x: g.outerDiameter / 2 - g.bedWidth / 2, y: up(iceCondenserPortElevation(g, 'outlet')) }, direction: 'out' },
    { id: `${g.id}-drain`, position: { x: g.outerDiameter / 2 - g.bedWidth, y: up(iceCondenserPortElevation(g, 'drain')) }, direction: 'out' },
  ];
}

/** Height of a port over the plenum's floor, m. */
export function iceCondenserPortElevation(g: IceCondenserGeometry, port: IceCondenserPort): number {
  return port === 'inlet' ? (g.height - g.bedHeight) / 2 : port === 'outlet' ? g.height : 0;
}

/**
 * Where baskets are drawn: as many as asked for, or all of them, in rows
 * across the bed round the arc, as offsets from the ring's centre.
 */
export function iceBasketPositions(g: IceCondenserGeometry, most: number): { at: Array<{ x: number; y: number }>; diameter: number } {
  const { innerRadius, outerRadius, planArea } = iceCondenserSizes(g);
  const count = Math.min(most, g.basketCount);
  const pitch = Math.sqrt(planArea / count);
  const rows = Math.max(1, Math.round(g.bedWidth / pitch));
  const at: Array<{ x: number; y: number }> = [];
  const span = g.arc * Math.PI / 180;
  for (let r = 0; r < rows; r++) {
    const R = innerRadius + (r + 0.5) * (outerRadius - innerRadius) / rows;
    const n = Math.max(1, Math.round(R * span / (planArea / count / (g.bedWidth / rows))));
    for (let k = 0; k < n; k++) {
      // The arc is centred on north, so its gap faces south
      const th = Math.PI / 2 + ((k + 0.5) / n - 0.5) * span;
      at.push({ x: R * Math.cos(th), y: R * Math.sin(th) });
    }
  }
  // Drawn fewer than there are, they are as much thicker
  return { at, diameter: g.basketDiameter * Math.sqrt(g.basketCount / at.length) };
}

/** How much of the ice loaded at each level is still there (0-1), the lowest first, as drawn. */
export function iceLeftFractions(c: { iceMass: number; iceLeft?: number[]; ice?: { left: number[] } }): number[] {
  const left = c.ice?.left ?? c.iceLeft;
  return left ? left.map(m => m * left.length / c.iceMass) : [1];
}
