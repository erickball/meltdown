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
import { NOBLE_MOL_PER_W, VOLATILE_MOL_PER_W, type ReleaseRecord } from '../src/simulation/release-log';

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

/** Half the noble gas and a tenth of the volatiles of a 1 GWt core. */
function record(source: number | null, start = 0): ReleaseRecord {
  const n = NOBLE_MOL_PER_W * 1e9, v = VOLATILE_MOL_PER_W * 1e9;
  return {
    startedAt: 0, priorPower: source === null ? 1e9 : 0,
    sources: [{ coolingAge: source, initialNoble: n, initialVolatile: v }],
    history: [{ start: 0, end: start, power: 0, noble: [0], volatile: [0] },
      { start, end: start + 600, power: 0, noble: [n / 2], volatile: [v / 10] }].filter(b => b.end > b.start),
    segments: [{ path: 'x', start, end: start + 600, xe: n / 2, csi: v / 10, gasMass: 1, steamMass: 0, liquidMass: 0, molK: 1e4, height: 10 }],
  };
}

test('moles become the same share of the core in becquerels, less what has decayed', () => {
  const table = { 'Xe-133': 2, 'I-131': 1, 'Cs-137': 0.1, 'Ru-103': 1 };
  const [p] = puffsFrom(record(null, 2 * DAY), table);
  near(p.noble[at('Xe-133')], 1e9 * 0.5 * 2 * 2 ** (-(2 * DAY + 300) / NUCLIDES[at('Xe-133')].halfLife), 'Xe-133');
  near(p.aerosol[at('I-131')], 1e9 * 0.1 * 2 ** (-(2 * DAY + 300) / NUCLIDES[at('I-131')].halfLife), 'I-131');
  assert(p.aerosol[at('Ru-103')] === 0 && p.noble[at('I-131')] === 0, 'something left that the plant does not follow');
  const [old] = puffsFrom(record(365 * DAY), table);
  assert(old.aerosol[at('I-131')] < 1e-12 * p.aerosol[at('I-131')], 'iodine in year-old fuel');
  near(old.aerosol[at('Cs-137')], 0.1 * 0.1 * 1e9 * 2 ** (-365 * DAY / NUCLIDES[at('Cs-137')].halfLife), 'Cs-137 in it', 1e-4);
});

report('consequences');
