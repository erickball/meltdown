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
  subcooledLiquidV, superheatedV, type OtsgSlug,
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

report('OTSG held steam');
