/**
 * Where a puff goes: a straight-line Gaussian plume over a polar grid, losing
 * activity to decay, to the ground and to rain as it travels (the ATMOS half of
 * MACCS).
 *
 * STRAIGHT LINE: a puff keeps the wind it left in until it is off the grid. Each
 * puff has its own weather, so a wind that turns spreads a long release round
 * the compass, but it does not bend a plume already on its way. MACCS does the
 * same.
 */
import { decay, noActivity, type Activities } from './decay';
import {
  buoyancyFlux, liftsOff, meander, plumeRise, sigmas, verticalAt, verticalAtGround, wakeSigmas, washout, windAt, FILLS_LAYER,
  type SigmaSet, type Weather,
} from './atmosphere';
import type { Puff } from './source-term';

export interface Site {
  /** Outer edge of each ring, m; the first ring starts at `inner`. */
  rings: readonly number[];
  inner: number;
  /** Equal sectors, the first centred on north, going clockwise. */
  sectors: number;
  /** The building releases leave from: its wake spreads them at the start. */
  buildingWidth: number;
  buildingHeight: number;
  /** Speed aerosol settles onto the ground at, m/s. */
  depositionVelocity: number;
  sigmaSet: SigmaSet;
}

const MILE = 1609.344;
export const DEFAULT_SITE: Site = {
  inner: 100,
  rings: [0.25, 0.5, 0.75, 1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10, 12, 15, 20, 25, 30, 40, 50].map(m => m * MILE),
  sectors: 64,
  buildingWidth: 40,
  buildingHeight: 50,
  depositionVelocity: 0.003,
  sigmaSet: 'briggs',
};

/** One puff over one ring. */
export interface RingPassage {
  arrive: number;      // s, simulated time the front reaches the ring's middle
  depart: number;      // s, when the tail leaves it
  sigmaY: number;      // m
  sigmaZ: number;      // m
  /** As `air`, but at the height of the plume's own axis. */
  axis: Activities;
  /** The plume fills everything under the lid evenly. */
  mixed: boolean;
  /** Time-integrated activity in the air at the ground, summed across the
   *  plume, Bq*s/m2: over a width it is a concentration times seconds. */
  air: Activities;
  ground: Activities;  // Bq laid down on the whole ring as it passed
}
export interface Plume {
  toward: number;      // degrees
  height: number;      // m, once risen
  speed: number;       // m/s
  rings: RingPassage[];
  /** Aerosol still in the air at the outer edge, as a share of the release. */
  escaped: number;
}

/** Steps a ring is cut into to follow the plume wearing thin. */
const STEPS = 12;

export function transport(puff: Puff, weather: Weather, site: Site): Plume {
  if (!(weather.windSpeed > 0)) throw new Error('[Consequences] a Gaussian plume needs some wind');
  const flux = buoyancyFlux(puff.molK, puff.mass, weather.temperature);
  // Openings higher than the lid put the plume at it, and so does a rise
  // through it: MACCS's convention, and on the safe side of never landing
  const free = liftsOff(flux, site.buildingHeight, weather);
  const height = Math.min(puff.height + (free ? plumeRise(flux, puff.height, weather) : 0), weather.mixingHeight);
  const speed = windAt(height, weather);
  const wake = free && puff.height > site.buildingHeight ? { y: 0, z: 0 } : wakeSigmas(site.buildingWidth, site.buildingHeight);
  const wide = meander(puff.end - puff.start);
  const sizeAt = (x: number) => {
    const s = sigmas(x, weather.stability, site.sigmaSet);
    return { y: Math.hypot(s.y * wide, wake.y), z: Math.hypot(s.z, wake.z) };
  };
  // Per Bq going by each second, Bq/m2 in the air at the ground
  const atGround = (x: number) => verticalAtGround(height, sizeAt(x).z, weather.mixingHeight) / speed;
  // Share of the aerosol lost per metre: to the ground, and to the rain
  const loss = (x: number) => site.depositionVelocity * atGround(x) + washout(weather.rain) / speed;

  const rings: RingPassage[] = [];
  let left = 1, from = site.inner;
  // What settles before the grid starts
  left *= Math.exp(-integrate(loss, 1, from));
  for (const to of site.rings) {
    const mid = (from + to) / 2;
    const upToMid = left * Math.exp(-integrate(loss, from, mid));
    const leaving = upToMid * Math.exp(-integrate(loss, mid, to));
    const travel = mid / speed;
    const noble = decay(puff.noble, travel), aerosol = decay(puff.aerosol, travel);
    const air = noActivity(), ground = noActivity(), axis = noActivity();
    const size = sizeAt(mid);
    const onAxis = verticalAt(height, height, size.z, weather.mixingHeight) / speed;
    const g = atGround(mid);
    for (let i = 0; i < air.length; i++) {
      air[i] = g * (noble[i] + upToMid * aerosol[i]);
      axis[i] = onAxis * (noble[i] + upToMid * aerosol[i]);
      ground[i] = (left - leaving) * aerosol[i];
    }
    rings.push({
      arrive: puff.start + travel, depart: puff.end + travel, sigmaY: size.y, sigmaZ: size.z,
      mixed: size.z > FILLS_LAYER * weather.mixingHeight, axis, air, ground,
    });
    left = leaving;
    from = to;
  }
  return { toward: weather.windToward, height, speed, rings, escaped: left };
}

/** Midpoint rule on equal ratios: everything here varies as a power of x. */
function integrate(f: (x: number) => number, a: number, b: number): number {
  const ratio = (b / a) ** (1 / STEPS);
  let s = 0;
  for (let i = 0, x = a; i < STEPS; i++, x *= ratio) s += f(x * Math.sqrt(ratio)) * x * (ratio - 1);
  return s;
}

/** Share of the plume over each sector at radius `r`: sums to 1. */
export function sectorShares(plume: Plume, sigmaY: number, r: number, sectors: number): Float64Array {
  const out = new Float64Array(sectors);
  const step = 360 / sectors;
  // Distance off the axis along the arc; a plume wide enough to meet itself
  // on the far side is folded there
  const cdf = (deg: number) => erf(deg * Math.PI / 180 * r / (Math.SQRT2 * sigmaY));
  const all = cdf(180) - cdf(-180);
  for (let s = 0; s < sectors; s++) {
    let off = (s * step - plume.toward) % 360;
    if (off > 180) off -= 360;
    if (off <= -180) off += 360;
    let a = off - step / 2, b = off + step / 2, share = 0;
    if (b > 180) { share += cdf(b - 360) - cdf(-180); b = 180; }
    if (a < -180) { share += cdf(180) - cdf(a + 360); a = -180; }
    out[s] = (share + cdf(b) - cdf(a)) / all;
  }
  return out;
}

/** Error function, Abramowitz and Stegun 7.1.26 (within 1.5e-7). */
export function erf(x: number): number {
  const t = 1 / (1 + 0.3275911 * Math.abs(x));
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return x < 0 ? -y : y;
}
