/**
 * The air a plume moves through: how fast it spreads, how the wind grows with
 * height, how far a buoyant plume rises, how fast rain washes it out.
 *
 * Correlations, all fits to field experiments and stated where they are used.
 * They hold for open country, from about 100 m to some tens of km.
 */

/** Pasquill-Gifford stability, A (very unstable) to F (very stable). */
export type Stability = 'A' | 'B' | 'C' | 'D' | 'E' | 'F';
export const STABILITIES: readonly Stability[] = ['A', 'B', 'C', 'D', 'E', 'F'];

export interface Weather {
  windSpeed: number;     // m/s at 10 m
  windToward: number;    // degrees clockwise from north, the way the plume goes
  stability: Stability;
  rain: number;          // mm/h
  mixingHeight: number;  // m, the lid
  temperature: number;   // K
}

export interface Sigmas { y: number; z: number }
export type SigmaSet = 'briggs' | 'tadmor-gur';

/** Briggs (1973), open country: sigma = a x (1 + b x)^c, x in m. */
const BRIGGS: Record<Stability, { y: number; z: [number, number, number] }> = {
  A: { y: 0.22, z: [0.20, 0, 1] },
  B: { y: 0.16, z: [0.12, 0, 1] },
  C: { y: 0.11, z: [0.08, 0.0002, -0.5] },
  D: { y: 0.08, z: [0.06, 0.0015, -0.5] },
  E: { y: 0.06, z: [0.03, 0.0003, -1] },
  F: { y: 0.04, z: [0.016, 0.0003, -1] },
};

/** Tadmor and Gur (1969) power laws, sigma = a x^b: the fit MACCS has shipped
 *  with in its sample problems. Fitted over 0.5 to 5 km. */
const TADMOR_GUR: Record<Stability, { y: [number, number]; z: [number, number] }> = {
  A: { y: [0.3658, 0.9031], z: [2.5e-4, 2.125] },
  B: { y: [0.2751, 0.9031], z: [1.9e-3, 1.6021] },
  C: { y: [0.2089, 0.9031], z: [0.2, 0.8543] },
  D: { y: [0.1474, 0.9031], z: [0.3, 0.6532] },
  E: { y: [0.1046, 0.9031], z: [0.4, 0.6021] },
  F: { y: [0.0722, 0.9031], z: [0.2, 0.6020] },
};

/** Plume size `x` m from a point source, for a ten-minute release. */
export function sigmas(x: number, s: Stability, set: SigmaSet = 'briggs'): Sigmas {
  if (set === 'tadmor-gur') {
    const t = TADMOR_GUR[s];
    return { y: t.y[0] * x ** t.y[1], z: t.z[0] * x ** t.z[1] };
  }
  const b = BRIGGS[s];
  return { y: b.y * x * (1 + 1e-4 * x) ** -0.5, z: b.z[0] * x * (1 + b.z[1] * x) ** b.z[2] };
}

/** The size building wakes start a plume at: MACCS puts the building's edges at
 *  the plume's ten-percent line, W/4.3 and H/2.15. */
export function wakeSigmas(width: number, height: number): Sigmas {
  return { y: width / 4.3, z: height / 2.15 };
}

/** Wind-profile exponent over open country (Irwin 1979). */
const WIND_EXPONENT: Record<Stability, number> = { A: 0.07, B: 0.07, C: 0.10, D: 0.15, E: 0.35, F: 0.55 };

/** Wind at `height`, the mast's reading holding below it. */
export function windAt(height: number, w: Weather): number {
  return w.windSpeed * (Math.max(height, 10) / 10) ** WIND_EXPONENT[w.stability];
}

/** A release that lasts longer than the ten minutes of the curves meanders
 *  over a wider arc (Gifford 1975). */
export function meander(duration: number): number {
  if (duration <= 600) return 1;
  return (duration / 600) ** (duration <= 3600 ? 0.2 : 0.25);
}

const G = 9.81;

/**
 * Buoyancy flux, m^4/s^3, of a stream that leaves as `molK` mol*K/s carrying
 * `mass` kg/s: g/pi times the volume flow times how much lighter it is than
 * air. Negative for one heavier than air, which this model lets run level.
 */
export function buoyancyFlux(molK: number, mass: number, airTemperature: number): number {
  const M_AIR = 0.02896, R = 8.314462618, P = 101325;
  const displaced = M_AIR * molK / airTemperature;        // kg/s of air it takes the room of
  const airDensity = P * M_AIR / (R * airTemperature);
  return G * (displaced - mass) / (Math.PI * airDensity);
}

/** dtheta/dz of stable air, K/m as EPA's ISC model takes it for E and F. */
const THETA_GRADIENT: Partial<Record<Stability, number>> = { E: 0.02, F: 0.035 };

/** Final rise of a bent-over buoyant plume, m (Briggs 1975). */
export function plumeRise(flux: number, height: number, w: Weather): number {
  if (!(flux > 0)) return 0;
  const u = windAt(height, w);
  const neutral = flux < 55 ? 21.425 * flux ** 0.75 / u : 38.71 * flux ** 0.6 / u;
  const gradient = THETA_GRADIENT[w.stability];
  if (gradient === undefined) return neutral;
  const s = G * gradient / w.temperature;
  return Math.min(neutral, 2.6 * (flux / (u * s)) ** (1 / 3));
}

/** A plume in a building's wake only breaks free if it is buoyant enough for
 *  the wind (Briggs' lift-off criterion). */
export function liftsOff(flux: number, buildingHeight: number, w: Weather): boolean {
  if (!(buildingHeight > 0)) return true;
  return flux > 0 && windAt(buildingHeight, w) < (9.09 * flux / buildingHeight) ** (1 / 3);
}

/** Share of an aerosol plume washed out per second in rain of `rain` mm/h. */
export function washout(rain: number): number {
  return rain > 0 ? 1.89e-5 * rain ** 0.664 : 0;
}

/**
 * Vertical spread of the plume between the ground and the lid, both reflecting,
 * read at the ground: 1/m, integrating to 1 over the mixing layer.
 */
export function verticalAtGround(height: number, sigmaZ: number, lid: number): number {
  if (!(height <= lid)) throw new Error(`[Consequences] plume at ${height} m is above the ${lid} m lid`);
  // Reflections die off as the plume fills the layer, where it is uniform
  if (sigmaZ > 1.5 * lid) return 1 / lid;
  let sum = 0;
  const reach = Math.ceil(4 * sigmaZ / lid) + 1;
  for (let n = -reach; n <= reach; n++) sum += Math.exp(-0.5 * ((height + 2 * n * lid) / sigmaZ) ** 2);
  return Math.sqrt(2 / Math.PI) / sigmaZ * sum;
}
