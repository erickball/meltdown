/**
 * Puffs, weather and people in; doses and harm out. The early phase only: the
 * first week, with no return home, no cleanup and no food.
 */
import data from './dose-data.json';
import type { ReleaseRecord } from '../simulation/release-log';
import type { Weather } from './atmosphere';
import { COLUMNS, column, Field, PATHWAYS, pathwayColumn, SHIELDING, type Pathway } from './dose';
import { riskFrom } from './health';
import { transport, type Site } from './plume';
import { puffsFrom, type CoreInventory, type Puff } from './source-term';

const MILE = 1609.344, HOUR = 3600;
export const WEEK_S = 7 * 86400;

/** Bq per W: the MACCS sample 3412 MWt PWR at the end of a cycle. */
export const PWR_CORE: CoreInventory = data.corePerWatt;

/** People in each ring and sector. */
export type Population = readonly (readonly number[])[];

/** The same number to the square kilometre everywhere, and nobody within
 *  `exclusion` metres. A made-up site. */
export function evenPopulation(site: Site, perKm2: number, exclusion = 0.5 * MILE): Population {
  return site.rings.map((to, r) => {
    const from = r ? site.rings[r - 1] : site.inner;
    const area = to <= exclusion + 1 ? 0 : Math.PI * (to ** 2 - from ** 2) / 1e6;
    return Array.from({ length: site.sectors }, () => perKm2 * area / site.sectors);
  });
}

/** How people are got out of the way. Times in s after the alarm, or after the
 *  plume first arrives for relocation. */
export interface Response {
  /** What sets the alarm off, whichever is first. */
  alarm: {
    fuelLoss: number;          // share of the core's noble gas out of the fuel
    boundary: number;          // m, where the dose below is reckoned
    /** Sv to someone outdoors there for four days, from what has left so far. */
    effective: number;
    thyroid: number;
  };
  zone: number;                // m, everyone inside is told to leave
  stay: number;                // share who do not
  shelterAfter: number;
  leaveAfter: number;
  /** Speed of the evacuation, m/s, by how long it has been going. */
  speeds: ReadonlyArray<{ until: number; speed: number }>;
  safeAt: number;              // m, where evacuees are out of it
  /** Anyone left is moved out if the week would give them more than `dose` Sv. */
  relocate: ReadonlyArray<{ dose: number; after: number }>;
}
/** SOARCA's Surry public (NUREG/CR-7009 Tables 4-21 to 4-26). It drove six
 *  groups; this has the general public and the half percent who stay put. */
export const DEFAULT_RESPONSE: Response = {
  // A general emergency by either kind of evidence. The dose is EPA's lower
  // protective action level, 1 rem, and 5 rem to the thyroid. The fuel loss is
  // 5% of rods failed times 5% of their gas in the gap: the coolant activity
  // that counts as a lost cladding barrier in light-water plants' schemes. The
  // thyroid and fuel figures are from memory, not checked against NEI 99-01.
  // TRISO has no cladding to lose, but 0.25% is fifty times its as-made
  // defects, so there too it takes coatings failing.
  alarm: { fuelLoss: 0.0025, boundary: 0.5 * MILE, effective: 0.01, thyroid: 0.05 },
  zone: 10 * MILE, stay: 0.005,
  shelterAfter: 9900, leaveAfter: 9900 + 3600,
  speeds: [{ until: 900, speed: 2.235 }, { until: 900 + 35100, speed: 0.447 }, { until: Infinity, speed: 8.941 }],
  safeAt: 30 * MILE,
  relocate: [{ dose: 0.05, after: 24 * HOUR }, { dose: 0.01, after: 36 * HOUR }],
};

export interface Harm {
  population: number;
  personSv: number;
  byPathway: Record<Pathway, number>;     // person-Sv
  earlyDeaths: number;
  lungInjuries: number;
  /** Cancer deaths: every dose counted; only from people over 6.2 mSv, a
   *  year's US background and medical dose; only from people over 50 mSv. */
  cancerDeaths: { all: number; aboveBackground: number; above50mSv: number };
}
export interface RingResult {
  radius: number;              // m, middle of the ring
  arrival: number;             // s, simulated time
  /** Worst direction, for someone who does nothing for the week, Sv. */
  peakEffective: number;
  peakThyroid: number;
  peakEarlyDeathRisk: number;
  /** Same person standing outdoors throughout, Sv. */
  peakOutdoors: number;
  harm: Harm;
}
export type AlarmCause = 'fuel' | 'dose';
/** Null when nothing set the alarm off, and nobody was told to leave. */
export interface Alarm { time: number; cause: AlarmCause }
export interface Consequences { alarm: Alarm | null; total: Harm; within: (metres: number) => Harm; rings: RingResult[] }

const noHarm = (): Harm => ({
  population: 0, personSv: 0, byPathway: { cloud: 0, ground: 0, inhaled: 0, resuspended: 0 },
  earlyDeaths: 0, lungInjuries: 0, cancerDeaths: { all: 0, aboveBackground: 0, above50mSv: 0 },
});
function addHarm(into: Harm, h: Harm): void {
  into.population += h.population;
  into.personSv += h.personSv;
  for (const p of PATHWAYS) into.byPathway[p] += h.byPathway[p];
  into.earlyDeaths += h.earlyDeaths;
  into.lungInjuries += h.lungInjuries;
  for (const k of ['all', 'aboveBackground', 'above50mSv'] as const) into.cancerDeaths[k] += h.cancerDeaths[k];
}

/**
 * One run of the weather. `weatherAt` says what the air was doing when a puff
 * left: a constant for now, and what a Monte Carlo over weather would vary.
 *
 * `fuelAlarm` is when the state of the fuel alone raises the alarm.
 *
 * The log's puffs last ten minutes, too short to meander, and in a steady wind
 * they all go down one line. MACCS cuts a release into hours or so, whose
 * meander would lower the dose on that line by up to 1.43.
 */
export function assess(
  puffs: readonly Puff[], weatherAt: (time: number) => Weather, site: Site,
  people: Population, response: Response, fuelAlarm: number | null,
): Consequences {
  const releasing = puffs.filter(p => p.noble.some(x => x > 0) || p.aerosol.some(x => x > 0));
  if (releasing.length === 0) {
    const nothing = noHarm();
    nothing.population = people.flat().reduce((a, b) => a + b, 0);
    return { alarm: fuelAlarm === null ? null : { time: fuelAlarm, cause: 'fuel' }, total: nothing, within: () => nothing, rings: [] };
  }
  const field = new Field(releasing.map(p => transport(p, weatherAt(p.start), site)), site);
  const doseAlarm = doseAlarmTime(releasing, field, site, response);
  const cause: Alarm | null = fuelAlarm !== null && !(doseAlarm !== null && doseAlarm < fuelAlarm)
    ? { time: fuelAlarm, cause: 'fuel' } : doseAlarm !== null ? { time: doseAlarm, cause: 'dose' } : null;
  const alarm = cause?.time ?? Infinity;
  const begin = Math.min(alarm, ...releasing.map(p => p.start)), end = Math.min(...releasing.map(p => p.start)) + WEEK_S;
  const fine = field.directions / site.sectors;
  const blank = () => new Float64Array(field.directions * COLUMNS);
  const middle = (r: number) => ((r ? site.rings[r - 1] : site.inner) + site.rings[r]) / 2;

  const rings = site.rings.map((edge, r): RingResult => {
    const arrival = field.firstArrival(r);
    // Someone who carries on as usual, and what relocation spares them
    const stays = blank(), outdoors = blank();
    field.addDose(stays, r, begin, end, SHIELDING.normal);
    field.addDose(outdoors, r, begin, end, SHIELDING.outside);
    const moved = response.relocate.map(step => {
      const d = blank();
      field.addDose(d, r, begin, Math.min(end, arrival + step.after), SHIELDING.normal);
      return d;
    });
    const inZone = edge <= response.zone + 1;
    const leaves = blank();
    if (inZone) for (const v of evacuation(r, middle(r), site, response, alarm, begin)) {
      field.addDose(leaves, v.ring, v.from, Math.min(v.to, end), SHIELDING[v.how]);
    }

    const harm = noHarm();
    let peakEffective = 0, peakThyroid = 0, peakEarlyDeathRisk = 0, peakOutdoors = 0;
    for (let d = 0; d < field.directions; d++) {
      const at = d * COLUMNS;
      peakEffective = Math.max(peakEffective, stays[at]);
      peakThyroid = Math.max(peakThyroid, stays[at + column('thyroid')]);
      peakEarlyDeathRisk = Math.max(peakEarlyDeathRisk, riskFrom(stays, at).earlyDeath);
      peakOutdoors = Math.max(peakOutdoors, outdoors[at]);
      // Directions sit either side of the middle of their sector
      const sector = Math.floor((d + (fine - 1) / 2) / fine) % site.sectors;
      const here = people[r][sector] / fine;
      if (!(here > 0)) continue;
      const step = response.relocate.findIndex(s => stays[at] > s.dose);
      const left = step < 0 ? stays : moved[step];
      const groups: Array<[number, Float64Array]> = inZone
        ? [[here * (1 - response.stay), leaves], [here * response.stay, left]] : [[here, left]];
      for (const [n, dose] of groups) {
        const risk = riskFrom(dose, at);
        harm.population += n;
        harm.personSv += n * dose[at];
        for (const p of PATHWAYS) harm.byPathway[p] += n * dose[at + pathwayColumn(p)];
        harm.earlyDeaths += n * risk.earlyDeath;
        harm.lungInjuries += n * risk.lungInjury;
        harm.cancerDeaths.all += n * risk.cancerDeath;
        if (dose[at] > 0.0062) harm.cancerDeaths.aboveBackground += n * risk.cancerDeath;
        if (dose[at] > 0.05) harm.cancerDeaths.above50mSv += n * risk.cancerDeath;
      }
    }
    return { radius: middle(r), arrival, peakEffective, peakThyroid, peakEarlyDeathRisk, peakOutdoors, harm };
  });
  const within = (metres: number) => {
    const h = noHarm();
    rings.forEach((x, r) => { if (site.rings[r] <= metres + 1) addHarm(h, x.harm); });
    return h;
  };
  return { alarm: cause, total: within(Infinity), within, rings };
}

/** Where someone from ring `r` is, and doing what, until they are out of it.
 *  They drive straight out, in the direction they live in. */
function* evacuation(r: number, start: number, site: Site, response: Response, alarm: number, begin: number):
Generator<{ ring: number; from: number; to: number; how: keyof typeof SHIELDING }> {
  yield { ring: r, from: begin, to: alarm + response.shelterAfter, how: 'normal' };
  const leave = alarm + response.leaveAfter;
  yield { ring: r, from: alarm + response.shelterAfter, to: leave, how: 'sheltering' };
  const when = (distance: number) => {
    let gone = 0, since = 0;
    for (const { until, speed } of response.speeds) {
      const more = (until - since) * speed;
      if (gone + more >= distance) return leave + since + (distance - gone) / speed;
      gone += more; since = until;
    }
    throw new Error('[Consequences] the evacuation never gets there');
  };
  let from = leave;
  for (let ring = r; ring < site.rings.length && site.rings[ring] <= response.safeAt + 1; ring++) {
    const to = when(site.rings[ring] - start);
    yield { ring, from, to, how: 'driving' };
    from = to;
  }
}

/** When enough gas is out of the fuel to raise the alarm, if it ever is.
 *  Spent fuel in a pool does not count: only a core has a general emergency
 *  declared on it here. */
export function fuelAlarmTime(log: ReleaseRecord, response = DEFAULT_RESPONSE): number | null {
  const cores = log.sources.flatMap((s, k) => s.coolingAge === null ? [k] : []);
  const held = cores.reduce((s, k) => s + (log.sources[k].initial.Xe ?? 0), 0);
  const limit = response.alarm.fuelLoss * held;
  let before = 0;
  for (const bin of log.history) {
    const out = cores.reduce((s, k) => s + (bin.gone.Xe?.[k] ?? 0), 0);
    if (held > 0 && out >= limit) {
      return out > before ? bin.start + (bin.end - bin.start) * Math.max(0, limit - before) / (out - before) : bin.start;
    }
    before = out;
  }
  return null;
}

/** When what has left so far is enough to put someone at the boundary over the
 *  dose limits, wherever the wind takes it. */
function doseAlarmTime(puffs: readonly Puff[], field: Field, site: Site, response: Response): number | null {
  const { boundary, effective, thyroid } = response.alarm;
  const ring = site.rings.findIndex(edge => edge > boundary + 1);
  if (ring < 0) throw new Error('[Consequences] the site boundary is off the grid');
  const sum = new Float64Array(field.directions * COLUMNS);
  const order = puffs.map((_, i) => i).sort((a, b) => puffs[a].end - puffs[b].end);
  for (const i of order) {
    field.addDoseOf(i, sum, ring, puffs[i].start, puffs[i].end + 4 * 86400, SHIELDING.outside);
    for (let at = 0; at < sum.length; at += COLUMNS) {
      if (sum[at] >= effective || sum[at + column('thyroid')] >= thyroid) return puffs[i].end;
    }
  }
  return null;
}

export function assessLog(
  log: ReleaseRecord, weather: Weather, site: Site, people: Population, response = DEFAULT_RESPONSE,
  priorPower = log.priorPower,
): Consequences {
  return assess(puffsFrom(log, PWR_CORE, priorPower), () => weather, site, people, response, fuelAlarmTime(log, response));
}
