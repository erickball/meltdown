/**
 * Where a reactor vessel's core barrel sits, measured up from the vessel's
 * base (m).
 *
 * One formula shared by the vessel painter (which draws the barrel inside the
 * vessel from the vessel's own gap fields) and anything that places the
 * core-barrel COMPONENT - a preset generator, say - so the barrel's ports land
 * on the ends of the barrel that is actually drawn.
 *
 * The gaps are measured from the inner dome surface at the barrel's outer
 * radius, so a barrel that nearly fills the vessel starts well above the
 * vessel's base: the hemispherical head curves up into the cylinder there.
 */
export interface BarrelGeometrySource {
  height: number;
  wallThickness: number;
  innerDiameter: number;
  barrelDiameter: number;      // centre-line diameter of the barrel wall
  barrelThickness: number;
  barrelBottomGap: number;
  barrelTopGap: number;
}

export function reactorBarrelExtent(v: BarrelGeometrySource): { bottom: number; top: number; height: number } {
  const vesselR = v.innerDiameter / 2;
  const barrelOuterR = v.barrelDiameter / 2 + v.barrelThickness / 2;
  if (!(barrelOuterR < vesselR)) {
    throw new Error(
      `[reactorBarrelExtent] barrel outer radius ${barrelOuterR.toFixed(3)} m does not fit ` +
      `inside the vessel's ${vesselR.toFixed(3)} m inner radius`);
  }
  const domeIntrusion = vesselR - Math.sqrt(vesselR * vesselR - barrelOuterR * barrelOuterR);
  const bottom = v.wallThickness + domeIntrusion + v.barrelBottomGap;
  const top = v.height - v.wallThickness - domeIntrusion - v.barrelTopGap;
  return { bottom, top, height: top - bottom };
}

export interface ReactorVolumes {
  /** The whole cavity: a cylinder closed by two hemispherical heads (m³). */
  total: number;
  /** Inside the barrel, before any fuel or pebbles displace it (m³). */
  core: number;
  /**
   * Everything else: the downcomer ring, the plenum under the barrel and the
   * space over it up to the top head (m³). One flow node holds all of it.
   */
  outside: number;
  barrelInnerRadius: number;
  barrelOuterRadius: number;
}

/**
 * The two volumes a reactor vessel is divided into by its barrel.
 *
 * `barrelHeight` is the height of the barrel actually standing in the vessel.
 * It is asked for rather than worked out from the gaps, because a barrel is a
 * component of its own and a preset may give it a height its vessel's gap
 * fields do not add up to.
 */
export function reactorVolumes(
  v: Pick<BarrelGeometrySource, 'height' | 'innerDiameter' | 'barrelDiameter' | 'barrelThickness'>,
  barrelHeight: number,
): ReactorVolumes {
  const R = v.innerDiameter / 2;
  const barrelOuterRadius = v.barrelDiameter / 2 + v.barrelThickness / 2;
  const barrelInnerRadius = v.barrelDiameter / 2 - v.barrelThickness / 2;
  if (!(v.height >= 2 * R)) {
    throw new Error(`[reactorVolumes] a vessel ${v.innerDiameter} m across needs to be at least that ` +
      `tall to hold its two hemispherical heads, and this one is ${v.height} m`);
  }
  if (!(barrelOuterRadius < R) || !(barrelHeight > 0) || !(barrelHeight < v.height)) {
    throw new Error(`[reactorVolumes] a barrel ${(2 * barrelOuterRadius).toFixed(3)} m across and ` +
      `${barrelHeight} m high does not fit in a vessel ${v.innerDiameter} m across and ${v.height} m high`);
  }
  const total = Math.PI * R * R * (v.height - 2 * R) + (4 / 3) * Math.PI * R * R * R;
  return {
    total,
    core: Math.PI * barrelInnerRadius * barrelInnerRadius * barrelHeight,
    outside: total - Math.PI * barrelOuterRadius * barrelOuterRadius * barrelHeight,
    barrelInnerRadius,
    barrelOuterRadius,
  };
}

/** Height of a barrel drawn from its vessel's gaps, over the vessel's INNER height (m). */
export function barrelHeightFromGaps(v: Omit<BarrelGeometrySource, 'wallThickness'>): number {
  return reactorBarrelExtent({ ...v, wallThickness: 0 }).height;
}

interface CoreSource {
  coreDiameter?: number; activeFuelHeight?: number; coreHeight?: number; reflectorThickness?: number;
  innerDiameter?: number; width?: number; height?: number;
}

/**
 * The cylinder the fuel stands in (m). A design that states no coreDiameter
 * has a core as wide as whatever holds it - in the presets a barrel's
 * innerDiameter IS the active core. A core added from the construction dialog
 * states its own, which may be narrower than the barrel or tank around it.
 */
export function coreCylinder(component: object): { diameter: number; activeHeight: number } {
  const c = component as CoreSource;
  return {
    diameter: c.coreDiameter ?? c.innerDiameter ?? c.width ?? 3.1,
    // (coreHeight: where a core in a tank kept its height before it was also
    // written to activeFuelHeight)
    activeHeight: c.activeFuelHeight ?? c.coreHeight ?? c.height ?? 4,
  };
}

/**
 * Bore of the steel barrel round a core (m). The barrel stands outside any
 * graphite reflector: it has the bore stated for it, or a wider one where the
 * reflector does not fit inside that (the presets, whose innerDiameter is the
 * active core).
 */
export function barrelBore(barrel: object): number {
  const c = barrel as CoreSource;
  return Math.max(c.innerDiameter ?? 0, coreCylinder(barrel).diameter + 2 * (c.reflectorThickness ?? 0));
}
