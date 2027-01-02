/**
 * The offsite consequence model (src/consequences/): decay chains against
 * closed forms, plume spread against the textbook, and nothing lost on the way.
 *
 *   npx tsx scripts/test-consequences.ts
 */
import { test, assert, assertBetween, report } from './lib/sim-harness';
import { decay, irradiate, meanWhileDecaying, noActivity, nuclideIndex, NUCLIDES } from '../src/consequences/decay';
import { buoyancyFlux, plumeRise, sigmas, STABILITIES, verticalAtGround, type Weather } from '../src/consequences/atmosphere';
import { DEFAULT_SITE, sectorShares, transport, type Site } from '../src/consequences/plume';
import { puffsFrom, type Puff } from '../src/consequences/source-term';
import {
  acuteColumn, column, COLUMNS, Field, finiteCloud, ORGANS, PATHWAYS, pathwayColumn, SHIELDING,
} from '../src/consequences/dose';
import { riskFrom } from '../src/consequences/health';
import { assess, fuelAlarmTime, assessLog, DEFAULT_RESPONSE, evenPopulation, PWR_CORE } from '../src/consequences/consequences';
import doses from '../src/consequences/dose-data.json';
import { type ReleaseRecord } from '../src/simulation/release-log';
import { coreInventory, FP_SPECIES } from '../src/simulation/fission-products';

const at = nuclideIndex;
const near = (a: number, b: number, what: string, tol = 1e-6) =>
  assert(Math.abs(a - b) <= tol * Math.abs(b), `${what}: ${a} against ${b}`);
const HOUR = 3600, DAY = 86400;
const D: Weather = { windSpeed: 5, windToward: 90, stability: 'D', rain: 0, mixingHeight: 1000, temperature: 293 };
const point: Site = { ...DEFAULT_SITE, buildingWidth: 0, buildingHeight: 0, depositionVelocity: 0 };
const puff = (over: Partial<Puff> = {}): Puff => ({
  start: 0, end: 600, height: 0, molK: 0, mass: 0, noble: noActivity(), aerosol: noActivity(), ...over });
const only = (name: string, bq: number) => { const a = noActivity(); a[at(name)] = bq; return a; };

test('a lone nuclide halves in its half-life', () => {
  for (const n of NUCLIDES) near(decay(only(n.name, 1), n.halfLife)[at(n.name)], 0.5, n.name, 1e-9);
});

test('a daughter grows in as Bateman says', () => {
  const p = NUCLIDES[at('Te-132')], d = NUCLIDES[at('I-132')], t = 7 * HOUR;
  const want = d.lambda / (d.lambda - p.lambda) * (Math.exp(-p.lambda * t) - Math.exp(-d.lambda * t));
  near(decay(only('Te-132', 1), t)[at('I-132')], want, 'I-132 from Te-132');
  let sum = 0;
  for (let i = 0; i < 2000; i++) sum += decay(only('Te-132', 1), (i + 0.5) / 2000 * t)[at('I-132')] / 2000;
  near(meanWhileDecaying(only('Te-132', 1), t)[at('I-132')], sum, 'its mean over the time');
});

test('two short steps are one long one, for every chain at once', () => {
  const a = noActivity().fill(1);
  const one = decay(a, 3 * DAY), two = decay(decay(a, DAY), 2 * DAY);
  one.forEach((x, i) => assert(Math.abs(x - two[i]) < 1e-9, `${NUCLIDES[i].name}: ${x} against ${two[i]}`));
});

test('a core at power stays put, and one that trips makes xenon from its iodine', () => {
  const eq = noActivity();
  eq[at('I-135')] = 1; eq[at('Xe-135')] = 0.3; eq[at('Xe-135m')] = 0.2;
  irradiate(eq, eq, 1, DAY).forEach((x, i) => assert(Math.abs(x - eq[i]) < 1e-12, NUCLIDES[i].name));
  const after = irradiate(eq, eq, 0, 8 * HOUR);
  assertBetween(after[at('Xe-135')], 0.45, 0.75, 'Xe-135 eight hours after a trip, from 0.3');
});

test('the two sets of spread curves agree to within a factor of 2.5 where both are fitted', () => {
  for (const s of STABILITIES) for (const x of [500, 1000, 2000, 5000]) for (const axis of ['y', 'z'] as const) {
    // Vertical spread in unstable air is where they part company: the power laws
    // steepen without limit and Briggs' stay straight, 3 apart by 1 km in A
    if (axis === 'z' && (s === 'A' || s === 'B') && x > 500) continue;
    assertBetween(sigmas(x, s)[axis] / sigmas(x, s, 'tadmor-gur')[axis], 1 / 2.5, 2.5, `sigma-${axis} ${s} at ${x} m`);
  }
});

test('under a lid the plume keeps its whole amount, near or mixed through', () => {
  near(verticalAtGround(0, 50, 1000), Math.sqrt(2 / Math.PI) / 50, 'far below the lid');
  near(verticalAtGround(300, 1499, 1000), 1 / 1000, 'nearly mixed', 0.03);
  near(verticalAtGround(0, 1499.9, 1000), verticalAtGround(0, 1500.1, 1000), 'across the switch', 0.001);
});

test('ground release on the axis is Q / (pi sy sz u)', () => {
  const p = transport(puff({ noble: only('Kr-85', 1) }), D, point);
  const k = 5, r = (point.rings[k - 1] + point.rings[k]) / 2, s = sigmas(r, 'D');
  const ring = p.rings[k];
  near(ring.air[at('Kr-85')] / (Math.sqrt(2 * Math.PI) * ring.sigmaY), 1 / (Math.PI * s.y * s.z * 5), 'chi/Q', 1e-4);
});

test('aerosol on the ground plus aerosol still flying is what was let go', () => {
  for (const rain of [0, 5]) {
    const site = { ...point, inner: 1.001, depositionVelocity: 0.01 };
    const p = transport(puff({ aerosol: only('Cs-137', 1e15), height: 30 }), { ...D, rain }, site);
    const down = p.rings.reduce((s, r) => s + r.ground[at('Cs-137')], 0);
    assert(down > 0.05e15, 'hardly anything landed');
    near(down + p.escaped * 1e15, 1e15, `rain ${rain} mm/h`, 1e-3);
  }
});

test('the sectors share out the whole plume, evenly when it goes all the way round', () => {
  const p = transport(puff({ noble: only('Kr-85', 1) }), { ...D, windToward: 357 }, point);
  const s = sectorShares(p, 100, 1000, 64);
  near(s.reduce((a, b) => a + b), 1, 'sum');
  assert(s[0] === Math.max(...s) || s[63] === Math.max(...s), 'the peak is downwind');
  const wide = sectorShares(p, 1e6, 1000, 16);
  wide.forEach(x => near(x, 1 / 16, 'a plume wider than its circle', 1e-3));
});

test('a warm stream is buoyant, a cold heavy one is not', () => {
  // 100 kg/s of air at 400 K into 300 K air: F = g V (rho_a - rho) / (pi rho_a)
  const n = 100 / 0.02896;
  near(buoyancyFlux(n * 400, 100, 300), 9.81 * 100 * (400 / 300 - 1) / (Math.PI * 101325 * 0.02896 / (8.314462618 * 300)), 'F');
  assert(buoyancyFlux(10 * 300, 10 * 0.1313, 300) < 0, 'xenon at air temperature sinks');
  const F: Weather = { ...D, windSpeed: 2, stability: 'F' };
  assert(plumeRise(100, 20, F) < plumeRise(100, 20, { ...F, stability: 'D' }), 'stable air holds a plume down');
});

/** Half the noble gas, and a tenth of the caesium and iodine, of a 1 GWt core. */
const CORE = coreInventory(1e9);
function record(source: number | null, start = 0): ReleaseRecord {
  const n = CORE.Xe!, v = CORE.Cs! + CORE.I!;
  const none = Object.fromEntries(FP_SPECIES.map(sp => [sp, [0]]));
  return {
    startedAt: 0, priorPower: source === null ? 1e9 : 0,
    sources: [{ coolingAge: source, initial: CORE }],
    history: [{ start: 0, end: start, power: 0, gone: none },
      { start, end: start + 600, power: 0,
        gone: { ...none, Xe: [n / 2], Cs: [CORE.Cs! / 10], I: [CORE.I! / 10] } },
    ].filter(b => b.end > b.start),
    segments: [{ path: 'x', start, end: start + 600, xe: n / 2, aerosol: v / 10, gasMass: 1, steamMass: 0, liquidMass: 0, molK: 1e4, height: 10 }],
  };
}

test('moles become the same share of the core in becquerels, less what has decayed', () => {
  const table = { 'Xe-133': 2, 'I-131': 1, 'Cs-137': 0.1, 'Ru-103': 1 };
  const [p] = puffsFrom(record(null, 2 * DAY), table);
  near(p.noble[at('Xe-133')], 1e9 * 0.5 * 2 * 2 ** (-(2 * DAY + 300) / NUCLIDES[at('Xe-133')].halfLife), 'Xe-133');
  near(p.aerosol[at('I-131')], 1e9 * 0.1 * 2 ** (-(2 * DAY + 300) / NUCLIDES[at('I-131')].halfLife), 'I-131');
  assert(p.aerosol[at('Ru-103')] === 0 && p.noble[at('I-131')] === 0,
    'a class the fuel has let go of nothing of stays out of the puff');
  const [old] = puffsFrom(record(365 * DAY), table);
  assert(old.aerosol[at('I-131')] < 1e-12 * p.aerosol[at('I-131')], 'iodine in year-old fuel');
  near(old.aerosol[at('Cs-137')], 0.1 * 0.1 * 1e9 * 2 ** (-365 * DAY / NUCLIDES[at('Cs-137')].halfLife), 'Cs-137 in it', 1e-4);
});

/** Dose in ring `k`, straight downwind, outdoors, over [from, to]. */
function downwind(p: Puff, w: Weather, site: Site, k: number, from: number, to: number): Float64Array {
  const f = new Field([transport(p, w, site)], site);
  const all = new Float64Array(f.directions * COLUMNS);
  f.addDose(all, k, from, to, SHIELDING.outside);
  const d = w.windToward / 360 * f.directions * COLUMNS;
  return all.slice(d, d + COLUMNS);
}
const table = doses.dose as unknown as Record<string, { cloud: number[]; ground: number[]; inhaled: number[] }>;
const K = 12;   // the ring from 8 to 10 miles

test('breathing a passing plume gives chi/Q times breath times coefficient', () => {
  const p = puff({ aerosol: only('Cs-137', 1e15) }), r = (point.rings[K - 1] + point.rings[K]) / 2, s = sigmas(r, 'D');
  // Read off the day after, so all of it has gone by, and with nothing settling
  const got = downwind(p, D, point, K, 0, DAY);
  near(got[pathwayColumn('inhaled')], 1e15 / (Math.PI * s.y * s.z * 5) * 2.66e-4 * table['Cs-137'].inhaled[0], 'Sv', 0.02);
  near(got[column('effective')], PATHWAYS.reduce((x, w) => x + got[pathwayColumn(w)], 0), 'pathways add up', 1e-9);
});

test('fallout shines as its own decay and barium-137m say', () => {
  const site = { ...point, depositionVelocity: 0.003 };
  const w = { ...D, stability: 'F' as const, windSpeed: 2 };
  const t = transport(puff({ aerosol: only('Cs-137', 1e15) }), w, site), ring = t.rings[K];
  const r = (site.rings[K - 1] + site.rings[K]) / 2, n = site.sectors * 3;
  const perM2 = ring.ground[at('Cs-137')] * sectorShares(t, ring.sigmaY, r, n)[n / 4] / (Math.PI * (site.rings[K] ** 2 - site.rings[K - 1] ** 2) / n);
  const got = downwind(puff({ aerosol: only('Cs-137', 1e15) }), w, site, K, ring.depart, ring.depart + 7 * DAY);
  // Cesium barely decays in a week, and its barium keeps up with it
  near(got[pathwayColumn('ground')], perM2 * 7 * DAY * (table['Cs-137'].ground[0] + 0.944 * table['Ba-137m'].ground[0]), 'Sv', 0.005);
  // 1e-4 per m, thinning with a half-life of 182000 s
  const k = Math.LN2 / 182000;
  near(got[pathwayColumn('resuspended')], perM2 * 1e-4 * (1 - Math.exp(-k * 7 * DAY)) / k * 2.66e-4 * table['Cs-137'].inhaled[0], 'resuspended Sv', 0.01);
});

test('a stay cut into pieces gives the dose of the whole', () => {
  const site = { ...DEFAULT_SITE }, p = puff({ end: 7200, noble: only('Kr-88', 1e17), aerosol: only('I-133', 1e16), height: 30 });
  const whole = downwind(p, D, site, 3, 0, 3 * DAY);
  const parts = [[0, 1000], [1000, 5000], [5000, 9000], [9000, DAY], [DAY, 3 * DAY]].map(([a, b]) => downwind(p, D, site, 3, a, b));
  whole.forEach((x, k) => near(parts.reduce((s, d) => s + d[k], 0), x, `column ${k}`, k === pathwayColumn('resuspended') || k < 13 ? 1e-3 : 1e-9));
});

test('a plume overhead shines on people it has not touched down on; a huge one is an endless cloud', () => {
  const w: Weather = { ...D, stability: 'F' };
  const d = downwind(puff({ noble: only('Kr-88', 1e17), height: 100 }), w, point, 2, 0, DAY);
  assert(d[pathwayColumn('cloud')] > 0 && d[pathwayColumn('inhaled')] < 1e-3 * d[pathwayColumn('cloud')], 'cloudshine from above');
  near(finiteCloud(30, 0), 0.22, 'table entry'); near(finiteCloud(15, 0), 0.112, 'between two');
  near(finiteCloud(200, 300), (0.511 + 0.15) / 2, 'across'); assert(finiteCloud(50, 250) === 0, 'far off');
  assertBetween(finiteCloud(5000, 0), 0.95, 1, 'endless');
});

test('half die at the median lethal dose, none under the threshold', () => {
  const dose = new Float64Array(COLUMNS);
  dose[acuteColumn('marrow')] = 5.6;
  near(riskFrom(dose).earlyDeath, 0.5, 'at the median');
  dose[acuteColumn('marrow')] = 2.31;
  assert(riskFrom(dose).earlyDeath === 0, 'below the threshold');
});

test('cancer: about 5% per Sv for a small dose all over, twice that for a large one', () => {
  const small = new Float64Array(COLUMNS).fill(0.1, 0, 10), big = new Float64Array(COLUMNS).fill(1, 0, 10);
  assertBetween(riskFrom(small).cancerDeath / 0.1, 0.05, 0.065, 'per Sv at 0.1 Sv');
  assertBetween(riskFrom(big).cancerDeath, 0.10, 0.12, 'per Sv at 1 Sv');
});

test('getting out before the plume helps, everyone is counted once, and no release is no harm', () => {
  const people = evenPopulation(DEFAULT_SITE, 100), all = people.flat().reduce((a, b) => a + b, 0);
  // Thirty hours' warning is time enough for the slow part of the drive
  const big = [puff({ start: 30 * HOUR, end: 32 * HOUR, height: 30, noble: only('Xe-133', 5e18), aerosol: only('I-131', 3e17) })];
  const late = assess(big, () => D, DEFAULT_SITE, people, DEFAULT_RESPONSE, 30 * HOUR);
  const early = assess(big, () => D, DEFAULT_SITE, people, DEFAULT_RESPONSE, 0);
  near(late.total.population, all, 'people', 1e-9);
  const zone = 10 * 1609.344;
  assert(early.within(zone).personSv < 0.05 * late.within(zone).personSv, `${early.within(zone).personSv} against ${late.within(zone).personSv} person-Sv`);
  const c = late.total.cancerDeaths;
  assert(c.all >= c.aboveBackground && c.aboveBackground >= c.above50mSv && c.above50mSv > 0, 'the cutoffs only take away');
  assert(assess([], () => D, DEFAULT_SITE, people, DEFAULT_RESPONSE, 0).total.personSv === 0, 'nothing released');
  assert(assessLog(record(null), D, DEFAULT_SITE, people).total.personSv > 0, 'from a log');
});

test('the alarm takes real fuel damage or real dose, not the trace every core leaks', () => {
  const people = evenPopulation(DEFAULT_SITE, 100), n = CORE.Xe!;
  // Half the gas in ten minutes: 0.25% of it is out three seconds in
  near(fuelAlarmTime(record(null, 2 * DAY))!, 2 * DAY + 3, 'fuel damage');
  const trace = record(null);
  // TRISO's defects, all of them
  trace.history = [{ start: 0, end: 600, power: 1e9,
    gone: { ...Object.fromEntries(FP_SPECIES.map(sp => [sp, [0]])), Xe: [n * 5e-5] } }];
  assert(fuelAlarmTime(trace) === null, 'as-made defects are no emergency');
  assert(fuelAlarmTime(record(365 * DAY)) === null, 'nor is old fuel, by this rule');
  const small = (bq: number) => [0, 1, 2].map(k => puff({ start: k * 600, end: k * 600 + 600, aerosol: only('I-131', bq) }));
  assert(assess(small(1e9), () => D, DEFAULT_SITE, people, DEFAULT_RESPONSE, null).alarm === null, 'a whiff');
  const big = assess(small(1e16), () => D, DEFAULT_SITE, people, DEFAULT_RESPONSE, null).alarm;
  assert(big?.cause === 'dose' && big.time === 600, `dose at the boundary: ${JSON.stringify(big)}`);
  assert(assess(small(1e16), () => D, DEFAULT_SITE, people, DEFAULT_RESPONSE, 60).alarm?.cause === 'fuel', 'whichever is first');
});

test('a core that idled before the log holds little iodine, unless told it ran', () => {
  const idle: ReleaseRecord = { ...record(null), priorPower: 0.05e9 }, i = at('I-131');
  // Iodine alone: tellurium-131m would go on making some
  const alone = { 'I-131': 1 };
  const ran = puffsFrom(record(null), alone)[0].aerosol[i];
  near(puffsFrom(idle, alone)[0].aerosol[i] / ran, 0.05 + 0.95 * 2 ** (-30 * DAY / NUCLIDES[i].halfLife), 'after a month at 5%', 1e-6);
  near(puffsFrom(idle, alone, 1e9)[0].aerosol[i], ran, 'taken as full power');
});

test('the core inventory is that of a 3412 MWt plant', () => {
  near(PWR_CORE['I-131'] * 3412e6, 3.21e18, 'I-131', 0.02);
  near(PWR_CORE['Cs-137'] * 3412e6, 2.42e17, 'Cs-137', 0.02);
});

test('every class the fuel lets go of reaches the dose model', () => {
  // A release of all nine classes: each must put its own elements into the
  // puff, and every nuclide that arrives must have dose coefficients - the
  // Field constructor throws by name for one that does not.
  const out = Object.fromEntries(FP_SPECIES.map(sp => [sp, [0.3 * (CORE[sp] ?? 0)]]));
  const log = record(null, DAY);
  const all: ReleaseRecord = {
    ...log,
    history: log.history.map(b => (b.end > b.start + 1 ? { ...b, gone: out } : b)),
  };
  const puffs = puffsFrom(all, PWR_CORE);
  assert(puffs.length === 1, `one puff, got ${puffs.length}`);
  const [p] = puffs;
  for (const n of ['Te-132', 'Sr-90', 'Ba-140', 'Ru-103', 'Ce-144', 'La-140', 'Cs-137', 'I-131']) {
    assert(p.aerosol[at(n)] > 0, `${n} should be in the puff`);
  }
  assert(p.noble[at('Xe-133')] > 0 && p.noble[at('Te-132')] === 0, 'the noble gas keeps to itself');
  // Through the plume and the dose, which is where a nuclide without
  // coefficients is caught
  const people = evenPopulation(DEFAULT_SITE, 100);
  const got = assess(puffs, () => D, DEFAULT_SITE, people, DEFAULT_RESPONSE, null);
  assert(got.total.personSv > 0, `a release of the whole core should dose somebody: ${got.total.personSv}`);
});

test('the dose-and-risk chain lands where FGR 13 does by its own route', () => {
  // dose-data.json carries FGR 13's own answer for a becquerel breathed in:
  // the lifetime risk of a fatal cancer, over its fourteen cancer sites,
  // averaged over who breathes a plume - age at intake, competing causes of
  // death and each cancer's latency all inside the integral (risk_per_bq in
  // scripts/build-dose-data.py). The consequence model takes the other road,
  // the one MACCS takes: an ADULT's committed organ doses times a risk per
  // sievert already averaged over a population. Nothing makes the two agree.
  //
  // Over the 62 nuclides that can be breathed in they agree to better than a
  // factor of 1.4 either way, except at two ends that are understood:
  //  - the ACTINIDES run 1.4 to 2.9 high, because the committed dose of an
  //    alpha emitter has ICRP's w_R of 20 in it, which is a radiation weight
  //    for dose and not a risk model for alpha; FGR 13 carries an RBE per
  //    cancer site instead. Pu-241 is the worst of them at 2.9, through the
  //    americium that grows in after it.
  //  - the SHORT-LIVED iodines, Rb-88 and Cs-138 run about half, where the
  //    dose lands in the airways and the eight organs of the risk table here
  //    put more of it in the remainder than FGR 13's sites do.
  // Neither is worth chasing at this precision; both are on the todo list.
  const cancerPerBq = (name: string): number => {
    const inh = table[name].inhaled;
    const row = new Float64Array(COLUMNS);
    for (let i = 0; i < ORGANS.length; i++) row[column(ORGANS[i])] = inh[i];
    return riskFrom(row).cancerDeath;
  };
  const ratios: Array<[string, number]> = [];
  for (const [name, d] of Object.entries(table)) {
    const fgr = (d as { fatalPerBq?: number }).fatalPerBq;
    if (fgr === undefined) continue;
    ratios.push([name, cancerPerBq(name) / fgr]);
  }
  assert(ratios.length > 50, `${ratios.length} nuclides to compare`);
  for (const [name, x] of ratios) {
    assert(x > 0.5 && x < 3, `${name}: the model gives ${x.toFixed(2)} times FGR 13's risk per becquerel`);
  }
  // The ones that carry an accident's dose, where the roads have to meet
  for (const n of ['I-131', 'Cs-137', 'Te-132', 'Sr-90', 'Ru-106', 'Ce-144', 'Ba-140']) {
    const x = ratios.find(([name]) => name === n)![1];
    assert(x > 0.75 && x < 1.35, `${n}: ${x.toFixed(2)} times FGR 13`);
  }
  // And no systematic lean across the lot
  const sorted = ratios.map(([, x]) => x).sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  assert(median > 0.75 && median < 1.2, `the median nuclide is ${median.toFixed(2)} times FGR 13`);
});

report('consequences');
