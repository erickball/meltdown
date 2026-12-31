/**
 * The steam in a film between a hot wall and boiling water, at the water's
 * pressure and the mean of the two temperatures: what Bromley's film boiling
 * is priced on (filmBoilingCoeff).
 *
 * Density and enthalpy come off the steam tables and the transport properties
 * off IAPWS (steam-transport.ts). Solving the tables for a pressure and a
 * temperature costs a hundred times what the rest of the correlation does, and
 * every wetted hot wall asks at every stage, so they are kept on a grid of
 * saturation temperature and superheat, a pressure at a time as it is first
 * asked for. All are taken relative to saturated steam, which varies by orders of
 * magnitude over the grid where these do not.
 */
import { buildSteamIsobar, isobarAt, saturationAtP } from '../otsg';
import { waterThermalConductivity, waterViscosity } from '../steam-transport';
import { saturationPressure } from '../water-properties';

export interface SteamFilm {
  /** Density, of saturated steam's. */
  density: number;
  /** k^3 / mu, times that: (W/m-K)^3 / (Pa s). */
  carry: number;
  /** J/kg over saturated steam. */
  rise: number;
}

const FIRST = 280, STEP = 5, ROWS = 74; // K: to 645, the last before the critical point
const SUPERHEAT = [0, 5, 10, 20, 35, 55, 80, 110, 150, 200, 260, 330, 420, 530, 660, 820, 1020, 1250]; // K: near where the tables end at high pressure
const rows: Array<SteamFilm[] | undefined> = new Array(ROWS);

function row(i: number): SteamFilm[] {
  return rows[i] ??= (() => {
    const T_sat = FIRST + i * STEP, P = saturationPressure(T_sat);
    const iso = buildSteamIsobar(P, saturationAtP(P), T_sat + SUPERHEAT[SUPERHEAT.length - 1]);
    return SUPERHEAT.map(over => {
      const T = iso.T[0] + over, rho = 1 / isobarAt(iso, 'v', T), density = rho * iso.v[0];
      return {
        density,
        carry: waterThermalConductivity(T, rho) ** 3 / waterViscosity(T, rho) * density,
        rise: isobarAt(iso, 'h', T) - iso.h[0],
      };
    });
  })();
}

const mix = (a: SteamFilm, b: SteamFilm, f: number): SteamFilm => ({
  density: a.density + f * (b.density - a.density),
  carry: a.carry + f * (b.carry - a.carry),
  rise: a.rise + f * (b.rise - a.rise),
});

/** Steam `over` K above saturation at `T_sat`. Off the ends of the grid it
 *  reads as at the end. */
export function steamFilm(T_sat: number, over: number): SteamFilm {
  const y = Math.min(ROWS - 1, Math.max(0, (T_sat - FIRST) / STEP)), i = Math.min(ROWS - 2, Math.floor(y));
  const s = Math.min(SUPERHEAT[SUPERHEAT.length - 1], Math.max(0, over));
  let j = 0;
  while (j < SUPERHEAT.length - 2 && SUPERHEAT[j + 1] < s) j++;
  const f = (s - SUPERHEAT[j]) / (SUPERHEAT[j + 1] - SUPERHEAT[j]);
  const lo = row(i), hi = row(i + 1);
  return mix(mix(lo[j], lo[j + 1], f), mix(hi[j], hi[j + 1], f), y - i);
}
