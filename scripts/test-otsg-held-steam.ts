/**
 * The steam standing in a boiler tube is held while its pressure moves
 * (OtsgSlug.steamExcess, 2026-12-28).
 *
 * The closure used to split a tube's contents by a fully developed boiling
 * section at every pressure it tried. Squeezing the tube then turned water
 * into steam over part of the range, so one inventory packed at two or three
 * pressures (scripts/probe-otsg-fold.ts scans for it) and which one was
 * published depended on where the search began.
 *
 * Usage: npx tsx scripts/test-otsg-held-steam.ts
 */
import {
  otsgPartitionAtP, evaluateOtsgPartition, steamExcessRate, saturationAtP, boilingMeanVolume,
  subcooledLiquidV, superheatedV, buildSteamIsobar, marchSteamStreams, superheatOverlaps, pinSteamNozzles,
  type OtsgSlug, type OtsgWallPin,
} from '../src/simulation/otsg';
import { test, assert, assertBetween, report } from './lib/sim-harness';

/** A unit tube with a developed boiling section at P0. */
function tube(P0: number, f1: number, f2: number, sub: number, du3: number) {
  const s = saturationAtP(P0);
  const u1 = s.u_f - sub, m1 = f1 / subcooledLiquidV(u1, P0);
  const v2 = boilingMeanVolume(s.v_f, s.v_g), x2 = (v2 - s.v_f) / (s.v_g - s.v_f);
  const m2 = f2 / v2, m3 = (1 - f1 - f2) / superheatedV(s.u_g + du3, P0);
  const slug: OtsgSlug = { m1, U1: m1 * u1, uFRef: s.u_f, steamExcess: 0, PRef: P0 };
  return { P0, du3, slug, m3, massTotal: m1 + m2 + m3,
    UTotal: m1 * u1 + m2 * (s.u_f + x2 * (s.u_g - s.u_f)) + m3 * (s.u_g + du3) };
}
const at = (t: ReturnType<typeof tube>, P: number, slug = t.slug) => otsgPartitionAtP(P,
  { massTotal: t.massTotal, UTotal: t.UTotal, slug, du3: t.du3, vRatio1: 1 });

// Long, shallowly subcooled economizer beside a small boiling section
const FOLDED = tube(40e5, 0.7, 0.05, 50e3, 400e3);

test('squeezing a tube never makes its contents bigger', () => {
  for (const t of [FOLDED, tube(165e5, 0.5, 0.15, 150e3, 400e3), tube(120e5, 0.3, 0.05, 50e3, 600e3)]) {
    let prev = Infinity;
    for (let r = 0.7; r <= 1.25; r += 0.01) {
      const V = at(t, Math.min(210e5, t.P0 * r)).Vsum;
      assert(V <= prev + 1e-7, `${t.P0 / 1e5} bar tube grew from ${prev} to ${V} at ${r.toFixed(2)} of its pressure`);
      prev = V;
    }
  }
});

test('the test tube is one the old split folds on', () => {
  const old = { ...FOLDED.slug, steamExcess: undefined, PRef: undefined };
  let grew = false, prev = Infinity;
  for (let r = 0.7; r <= 1.25; r += 0.01) {
    const V = at(FOLDED, FOLDED.P0 * r, old).Vsum;
    if (V > prev + 1e-7) grew = true;
    prev = V;
  }
  assert(grew, 'this state no longer exercises the defect');
});

test('a developed tube at its own pressure is left as it was', () => {
  const a = at(FOLDED, FOLDED.P0);
  assertBetween(a.m3 / FOLDED.m3, 1 - 1e-6, 1 + 1e-6, 'steam mass against the tube as built');
  assertBetween(Math.abs(a.steamExcess ?? 0), 0, 1e-9, 'steam excess (kg)');
});

test('writing a moved partition back does not move it again', () => {
  const t = tube(165e5, 0.5, 0.15, 150e3, 400e3), P = 163e5;
  const a = at(t, P);
  assert(Math.abs(a.steamExcess ?? 0) > 1e-4, 'the pressure move left no excess to carry');
  const b = at(t, P, { m1: a.m1, U1: a.m1 * a.u1, uFRef: a.sat.u_f, steamExcess: a.steamExcess, PRef: P });
  assertBetween(b.Vsum / a.Vsum, 1 - 1e-9, 1 + 1e-9, 'volume after the write-back');
  assertBetween(b.m3 / a.m3, 1 - 1e-9, 1 + 1e-9, 'steam after the write-back');
});

test('the mix recovers over the time its water takes to boil through', () => {
  const t = tube(165e5, 0.5, 0.15, 150e3, 400e3);
  const ev = evaluateOtsgPartition(t.massTotal, t.UTotal, { ...t.slug, steamExcess: 2 },
    { tubeVolume: 1, tubeLength: 1, heatArea: 100 },
    { zoneTemps: Array.from({ length: 40 }, (_, i) => 500 + 9 * i), hA3Full: 1e6, hA1Full: 1e6, WSteam: 10 }, t.P0);
  const m2 = ev.sections[1].mass, Q2 = 5e6;
  assert((ev.steamExcess ?? 0) !== 0 && m2 > 0, 'the tube carries no excess to recover from');
  const tau = m2 * (ev.sat.h_g - ev.sat.h_f) / Q2;
  assertBetween(-steamExcessRate(ev, Q2) * tau / ev.steamExcess!, 1 - 1e-9, 1 + 1e-9, 'excess given up per boil-through time');
  assert(steamExcessRate(ev, 0) === 0, 'a section that is not boiling is not renewed');
});

// ---------------------------------------------------------------------------
// The empty superheat section. A tube on a negative excess (one that has just
// been depressurised) holds steam at a small superheat and none at a large one.
// Where its steam stands still, or comes in at the top, the metal asks for a
// large superheat however short the section is, so the answer is a section of
// exactly no length. Metal that then answered "no superheat" left the pin
// jumping over its own fixed point, and the search closed on the jump.
// ---------------------------------------------------------------------------
const ZONES = Array.from({ length: 40 }, (_, i) => 500 + 9 * i);
const STREAMS: Record<string, Partial<OtsgWallPin>> = {
  'steam drawn at 10 kg/s': { WSteam: 10 },
  'steam drawn at 0.1 g/s': { WSteam: 1e-4 },
  'bottled': { WSteam: 0 },
  'steam backing in at the top': { steamNozzles: [{ zone: 39, W: 5, h: 3.3e6 }] },
};
const solve = (t: ReturnType<typeof tube>, excess: number, stream: Partial<OtsgWallPin>, PStart = t.P0) =>
  evaluateOtsgPartition(t.massTotal, t.UTotal, { ...t.slug, steamExcess: excess },
    { tubeVolume: 1, tubeLength: 1, heatArea: 100 },
    { zoneTemps: ZONES, hA3Full: 1e6, hA1Full: 1e6, WSteam: 0, ...stream }, PStart);

test('a superheat section of no length stands at the limit of a short one', () => {
  const P = 40e5, sat = saturationAtP(P), iso = buildSteamIsobar(P, sat, ZONES[39]);
  for (const [name, stream] of Object.entries(STREAMS)) {
    const nozzles = pinSteamNozzles({ zoneTemps: ZONES, hA3Full: 1e6, hA1Full: 1e6, WSteam: 0, ...stream });
    const mean = (L: number) => marchSteamStreams(iso, sat, ZONES, superheatOverlaps(40, L), 1e6, nozzles).TMean;
    // (1e-4 kg/s closes on its wall in 1e-7 of the tube, so start well below.)
    for (const L of [1e-12, 1e-14, 1e-15, 1e-16, 1e-17]) {
      assertBetween(mean(L) - mean(0), -0.05, 0.05, `${name}, section ${L} of the tube against none (K)`);
    }
  }
});

for (const [name, stream] of Object.entries(STREAMS)) {
  test(`a superheat section can empty: ${name}`, () => {
    let empty = 0, steam = 0;
    const failed: string[] = [];
    for (const P0 of [40e5, 120e5, 165e5]) for (const f1 of [0.3, 0.7])
      for (const f3 of [0, 1e-9, 0.001, 0.01, 0.05]) {
        const t = tube(P0, f1, 1 - f1 - f3, 150e3, 400e3);
        for (let e = 0; e <= 3; e += 0.125) {
          try {
            const evs = [0.97, 1, 1.03].map(k => solve(t, -e, stream, P0 * k));
            if (evs[1].sections[2].mass > 0) steam++; else empty++;
            for (const ev of evs) {
              const V = ev.sections.reduce((a, s) => a + s.volume, 0);
              assertBetween(V, 1 - 2e-5, 1 + 2e-5, 'section volumes against the tube');
              assertBetween(ev.P / evs[1].P, 1 - 1e-4, 1 + 1e-4, 'pressure against another starting guess');
            }
          } catch (x) {
            failed.push(`${P0 / 1e5} bar, economizer ${f1}, steam ${f3}, excess -${e}: ${(x as Error).message}`);
          }
        }
      }
    assert(empty > 0 && steam > 0, `the sweep must cross the edge (${empty} empty, ${steam} with steam)`);
    assert(failed.length === 0, `${failed.length} of 750 tubes failed, first: ${failed[0]}`);
  });
}

// ---------------------------------------------------------------------------
// The dry tube. Steam under a boiling section stands at the temperature its
// metal gives it, and a tube with no water settles at just that temperature.
// Taken to hold for dry tubes too, every joule of heat lost made water out of
// steam 230 K above saturation, which flashed off the metal again.

const DRY_P = 1e5, dryGeom = { tubeVolume: 5, tubeLength: 1, heatArea: 1400 };
const dryPin = (cold: number): OtsgWallPin =>
  ({ zoneTemps: [cold, ...Array.from({ length: 19 }, () => 540)], hA3Full: 1e5, hA1Full: 1e6, WSteam: 0 });
/** Cools a tube of steam from above its metal's temperature, writing its
 *  ledger back at every step as the plant does. */
function cool(pin: OtsgWallPin, uTo: number, step = 2e3) {
  const mass = 5 / superheatedV(2.8e6, DRY_P);
  let slug: OtsgSlug = { m1: 0, U1: 0 }, P = DRY_P;
  const out: { u: number; ev: ReturnType<typeof evaluateOtsgPartition> }[] = [];
  for (let u = 2.9e6; u >= uTo; u -= step) {
    const ev = evaluateOtsgPartition(mass, mass * u, slug, dryGeom, pin, P);
    P = ev.P;
    slug = { m1: 0, U1: 0, uFRef: ev.sat.u_f, steamExcess: ev.steamExcess, PRef: P, dry: ev.sections[1].mass === 0 };
    out.push({ u, ev });
  }
  return { mass, slug, P, out };
}

test('a dry tube makes no water until its steam is saturated', () => {
  const { out } = cool(dryPin(540), 2.45e6);
  let wet = 0;
  for (const [i, { u, ev }] of out.entries()) {
    const water = ev.sections[1].mass;
    if (u > ev.sat.u_g + 1) assert(water === 0, `${water} kg of water in steam at ${(u / 1e3).toFixed(0)} kJ/kg`);
    else if (u < ev.sat.u_g - 1e3) { wet++; assert(water > 0, `no water at ${(u / 1e3).toFixed(0)} kJ/kg, below saturated vapour`); }
    assert(ev.hSteamOut >= ev.sat.h_g - 1, 'the tube hands on steam wetter than saturated');
    if (i > 0) {
      const was = out[i - 1].ev;
      assert(ev.P < was.P && ev.P > 0.99 * was.P, `pressure went from ${was.P} to ${ev.P} Pa on 2 kJ/kg`);
      assert(Math.abs(ev.sections[2].T - was.sections[2].T) < 2, `steam went from ${was.sections[2].T} to ${ev.sections[2].T} K`);
    }
  }
  assert(wet > 10, 'the sweep never reached saturation');
});

test('metal below saturation still makes water of a dry tube\'s steam', () => {
  const { mass, slug, P, out } = cool(dryPin(540), 2.7e6);
  assert(slug.dry === true && out[out.length - 1].ev.sections[2].T < 535, 'the steam never fell below its metal');
  const at = (pin: OtsgWallPin, u: number, l = slug) => evaluateOtsgPartition(mass, mass * u, l, dryGeom, pin, P);
  const u = 2.7e6, here = at(dryPin(300), u);
  const cooler = at(dryPin(300), u - 5e3, { ...slug, steamExcess: here.steamExcess, PRef: here.P });
  // None the moment the metal goes cold: only what the heat it takes condenses
  assertBetween(here.sections[1].mass / mass, 0, 1e-3, 'water as the metal turns cold');
  const made = (cooler.sections[1].mass - here.sections[1].mass) / mass;
  assertBetween(made, 0.5 * 5e3 / 2.2e6, 2 * 5e3 / 2.2e6, 'share of the steam condensed by 5 kJ/kg');
  // and feed is water whatever the ledger said
  const fed = evaluateOtsgPartition(mass + 0.5, mass * u + 0.5 * 2e5, { ...slug, m1: 0.5, U1: 0.5 * 2e5 }, dryGeom, dryPin(540), P);
  assert(fed.sections[0].mass > 0.4, 'feed into a dry tube went missing');
});

report('OTSG held steam');
