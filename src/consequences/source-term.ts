/**
 * From moles to becquerels: the plant's release log plus what a core holds gives
 * the activity in each puff at the time it left.
 *
 * WHAT THE PLANT CAN TELL APART. The gas composition now carries a fission
 * product class per NUREG-1465 group, but the fuel still lets go of only two
 * pools - noble gas, and a lumped volatile that comes out as caesium and
 * iodine - so the activity here is still split between the noble and the
 * iodine+caesium nuclide groups in fixed proportion, and tellurium,
 * ruthenium, strontium and silver arrive as nothing. Per-class release is
 * the next step; per-class ACTIVITY (a nuclide mix for each class) is what
 * this file will read once that lands.
 */
import { NOBLE_MOL_PER_W, type ReleaseRecord } from '../simulation/release-log';
import { decay, irradiate, noActivity, nuclideIndex, NUCLIDES, type Activities, type NuclideGroup } from './decay';

/** Bq per watt of rated thermal power in a core at power, by nuclide. */
export type CoreInventory = Readonly<Record<string, number>>;

/** One puff of steady release from one opening. */
export interface Puff {
  start: number;       // s, simulated time
  end: number;
  height: number;      // m above the ground
  molK: number;        // mol*K/s and kg/s of gas and steam: its buoyancy
  mass: number;
  noble: Activities;   // Bq, as of the middle of the puff
  aerosol: Activities;
}

/** How long the core is taken to have run at the power it had before the log. */
const PRIOR_RUN_S = 30 * 86400;

/** Rated power of the cores the log follows, W, spent fuel left out. */
export const ratedPower = (log: ReleaseRecord): number =>
  log.sources.reduce((s, x) => s + (x.coolingAge === null ? x.initialNoble / NOBLE_MOL_PER_W : 0), 0);

const GROUPS: Record<'noble' | 'aerosol', readonly NuclideGroup[]> = {
  noble: ['noble'],
  aerosol: ['iodine', 'cesium'],
};

/** The inventory as activities, daughters the table leaves out standing in
 *  equilibrium with their parents. */
export function coreActivities(perWatt: CoreInventory): Activities {
  const a = noActivity();
  for (const [name, x] of Object.entries(perWatt)) a[nuclideIndex(name)] = x;
  NUCLIDES.forEach((parent, i) => {
    for (const [d, b] of Object.entries(parent.daughters)) {
      if (!(d in perWatt)) a[nuclideIndex(d)] += b * a[i];
    }
  });
  return a;
}

/**
 * `priorPower` (W) is what the core ran at in the month before the log: by
 * default what its decay heat says. A plant that starts at 5% power has the
 * decay heat, and so the iodine, of a month at 5%.
 */
export function puffsFrom(log: ReleaseRecord, perWatt: CoreInventory, priorPower = log.priorPower): Puff[] {
  const full = coreActivities(perWatt);
  const rated = log.sources.map(s => s.initialNoble / NOBLE_MOL_PER_W);
  // Per watt rated, what each source holds as time goes on
  const held = log.sources.map((s, k) => s.coolingAge === null
    ? irradiate(full, full, priorPower / rated[k], PRIOR_RUN_S)
    : decay(full, s.coolingAge + log.startedAt));

  const puffs: Puff[] = [];
  let next = 0;
  for (const bin of log.history) {
    const half = (bin.end - bin.start) / 2;
    const on = (a: Activities, k: number, time: number) => log.sources[k].coolingAge === null
      ? irradiate(a, full, bin.power / rated[k], time) : decay(a, time);
    const middle = held.map((a, k) => on(a, k, half));

    for (; next < log.segments.length && log.segments[next].start === bin.start; next++) {
      const seg = log.segments[next];
      const share = (moles: number, gone: readonly number[], initial: (k: number) => number,
        groups: readonly NuclideGroup[]): Activities => {
        const out = noActivity();
        if (!(moles > 0)) return out;
        const total = gone.reduce((s, x) => s + x, 0);
        if (!(total > 0)) {
          throw new Error(`[Consequences] ${moles} mol of fission products left '${seg.path}' and no fuel has lost any`);
        }
        // Gas from a core and from a pool mixes before it gets out: each puff
        // is taken to hold them as they have been let go so far
        gone.forEach((x, k) => {
          const fraction = moles * (x / total) / initial(k) * rated[k];
          NUCLIDES.forEach((n, i) => { if (groups.includes(n.group)) out[i] += fraction * middle[k][i]; });
        });
        return out;
      };
      const seconds = seg.end - seg.start;
      puffs.push({
        start: seg.start, end: seg.end, height: seg.height,
        molK: seg.molK / seconds, mass: (seg.gasMass + seg.steamMass) / seconds,
        noble: share(seg.xe, bin.noble, k => log.sources[k].initialNoble, GROUPS.noble),
        aerosol: share(seg.aerosol, bin.volatile, k => log.sources[k].initialVolatile, GROUPS.aerosol),
      });
    }
    held.forEach((a, k) => { held[k] = on(a, k, bin.end - bin.start); });
  }
  if (next !== log.segments.length) throw new Error(`[Consequences] release segment ${next} belongs to no bin of the log`);
  return puffs;
}
