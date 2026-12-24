/**
 * What a nozzle near a water surface draws (pullThroughVoid / drawAtEnd in
 * connection-hydraulics.ts): gas pulled down into a drain, water lifted into
 * a vent, against the published off-take correlations (Bryce, NUREG/IA-0096;
 * Smoglie, KfK 3861), and what a wide slow nozzle does that those do not cover.
 *
 *   npx tsx scripts/test-pull-through.ts
 */
import { test, assert, report, buildSim, run, nodeMass } from './lib/sim-harness';
import { pullThroughVoid } from '../src/simulation/operators/connection-hydraulics';
import { sharpProfile, SmearedProfile } from '../src/simulation/operators/phase-profile';
import { saturationPressure } from '../src/simulation/water-properties';
import type { PlantComponent, Connection } from '../src/types';

const RL = 740, RV = 37.7;            // 72 bar water and steam
const H = 10, PLAN = 50, D = 0.3, A = Math.PI * D * D / 4;
const X0 = 1.15 / (1 + Math.sqrt(RL / RV));
const contraction = Math.pow(1 - (A / PLAN) ** 2, 0.2);

/** A surface at `level` in a node `h` high, blurred by waves of +-`waves`. */
const surface = (h: number, level: number, waves = 0): SmearedProfile => new SmearedProfile().set(sharpProfile(h, level), waves);

/** Void drawn with a sharp surface at `level`. */
const drawn = (elev: number, level: number, W: number, rL = RL, rV = RV, a = 0): number =>
  pullThroughVoid(elev, H, PLAN, a, A, D, W, rL, rV, surface(H, level));
const quality = (v: number, rL = RL, rV = RV): number => v * rV / (v * rV + (1 - v) * rL);
const onset = (K: number, Wk: number, rk: number, rL = RL, rV = RV): number =>
  contraction * K * Math.pow(Wk, 0.4) / Math.pow(9.81 * rk * (rL - rV), 0.2);
/** The same for the real mouth: over/under it, and beyond the lip of a side one. */
const solve = (f: (h: number) => number, target: number): number => {
  let lo = 0, hi = 100;
  for (let i = 0; i < 200; i++) { const m = (lo + hi) / 2; if (f(m) < target) lo = m; else hi = m; }
  return hi;
};
const axial = (hb: number, a = D / 2): number => solve(h => h * (h * h + a * a / 2) ** 2, hb ** 5);
const lip = (hb: number, a = D / 2): number => solve(s => s * (a + s) ** 4, hb ** 5);
const close = (a: number, b: number, rel: number, what: string): void =>
  assert(Math.abs(a - b) <= rel * Math.abs(b), `${what}: got ${a}, expected ${b}`);

test('gas starts into a bottom drain at the published depth, and not above it', () => {
  for (const W of [5, 50, 300]) {
    const hb = axial(onset(1.17, W, RL));
    assert(drawn(0, hb * 1.0001, W) === 0, `W=${W}: pure water just above ${hb.toFixed(3)} m`);
    assert(drawn(0, hb * 0.97, W) > 0, `W=${W}: gas just below it`);
  }
});

test('water starts up a top vent at the published height, and not below it', () => {
  const W = 5, hb = axial(onset(1.67, W, RV));
  assert(drawn(H, H - hb * 1.0001, W) === 1, 'dry steam with the surface further away');
  assert(drawn(H, H - hb * 0.9, W) < 1, 'water once it is nearer');
});

test('a side nozzle starts on gas above and on water below, measured from its bore', () => {
  const W = 50, e = 5, up = lip(onset(0.75, W, RL)) + D / 2, down = lip(onset(0.69, W, RV)) + D / 2;
  assert(drawn(e, e + up * 1.0001, W) === 0 && drawn(e, e + up * 0.98, W) > 0, 'gas onset');
  assert(drawn(e, e - down * 1.0001, W) === 1 && drawn(e, e - down * 0.98, W) < 1, 'water onset');
});

test('the mix drawn agrees with its own onset depth (drain and vent)', () => {
  // Put the answer back into the correlation: the drawn water's own flow sets
  // h_b, the depth over h_b sets the quality, and that must be the quality.
  for (const [rL, rV] of [[740, 37.7], [958, 0.6], [998, 1.2]]) {
    const x0 = 1.15 / (1 + Math.sqrt(rL / rV));
    for (const level of [0.02, 0.05, 0.1, 0.2]) {
      const W = 60, x = quality(drawn(0, level, W, rL, rV), rL, rV);
      const R = level / axial(onset(1.17, (1 - x) * W, rL, rL, rV));
      if (R >= 1) { assert(x === 0, 'deeper than its onset is pure water'); continue; }
      const want = Math.pow(x0, 2.5 * R) * Math.sqrt(1 - 0.5 * R * (1 + R) * Math.pow(x0, 1 - R));
      close(x, want, 0.08, `drain, ${rL}/${rV}, ${level} m deep`);
    }
  }
  for (const below of [0.1, 0.3, 0.5]) {
    const W = 5, x = quality(drawn(H, H - below, W));
    const R = below / axial(onset(1.67, x * W, RV));
    if (R >= 1) { assert(x === 1, 'further off than its onset is dry steam'); continue; }
    const want = Math.pow(R, 3.25 * (1 - R) ** 2);
    close(x, want, 0.08, `vent, surface ${below} m under it`);
  }
  assert(X0 > 0 && X0 < 1, 'reference quality');
});

test('a small fast nozzle has the published onset depth, a wide slow one far less', () => {
  // The mouth's size drops out where the correlations were measured ...
  close(axial(onset(1.17, 300, RL), 0.02), onset(1.17, 300, RL), 0.01, 'point-sink limit');
  // ... and a wide pipe running slowly pulls the surface down by no more than
  // a few velocity heads: 190 kg/s down a 0.56 m condenser outlet (0.77 m/s)
  // under 0.44 m of water carries no steam.
  const bore = 0.564, area = Math.PI * bore * bore / 4;
  const v = (level: number, elev: number): number =>
    pullThroughVoid(elev, 6, 64, 0, area, bore, 192, 998, 0.022, surface(6, level));
  assert(v(0.44, 0.1) === 0, 'condenser outlet, 0.44 m of water: steam drawn');
  assert(v(0.2, 0.1) > 0, 'but it does once the water is down to the pipe');
  const top = 3 + bore / 2, head = 0.77 ** 2 / (2 * 9.81);
  assert(v(top + 5 * head, 3) === 0, 'side outlet covered by five velocity heads');
});

test('the water a puddle gives up falls to nothing with its depth', () => {
  // This stands in for a supply limit: ask for far more than the puddle can
  // give and the rest comes as gas.
  const water = (level: number, W: number): number => W * (1 - quality(drawn(0, level, W)));
  let last = water(0.2, 2000);
  assert(last < 1500, `20 cm of water cannot feed 2000 kg/s, gave ${last.toFixed(0)}`);
  for (const level of [0.1, 0.05, 0.02, 0.01, 0.001, 1e-5]) {
    const w = water(level, 2000);
    assert(w > 0 && w < 0.75 * last, `${level} m gives ${w.toFixed(2)} kg/s, after ${last.toFixed(2)}`);
    last = w;
  }
  assert(last < 1, `a film gives next to nothing (${last} kg/s)`);
  assert(drawn(0, 0, 50) === 1, 'no water, no water drawn');
  assert(drawn(H, H, 50) === 0, 'no gas, no gas drawn');
});

test('with no flow a nozzle draws what is across its bore', () => {
  for (const f of [0.1, 0.5, 0.8]) {
    close(drawn(5, 5 - D / 2 + f * D, 0), 1 - f, 1e-9, `bore ${f} covered`);
    close(drawn(5, 5 - D / 2 + f * D, 1e-12), 1 - f, 1e-2, 'and a vanishing flow the same');
  }
});

test('a nozzle as wide as its vessel draws the vessel', () => {
  // A full-bore pipe node: no contraction, no room, no separation of phases
  const pipe = (level: number): number =>
    pullThroughVoid(D / 2, D, D, 0, A, D, 500, RL, RV, surface(D, level));
  close(pipe(D * 0.25), 0.75, 1e-9, 'quarter-full pipe');
  // and one draining out of its whole lower end
  assert(pullThroughVoid(0, H, A, 0, A, D, 500, RL, RV, surface(H, 1)) === 0, 'no dip in a plug');
});

test('nothing steps: level, flow, nozzle height and waves all move the draw smoothly', () => {
  const sweep = (name: string, f: (s: number) => number, limit: number): void => {
    let last = f(0), worst = 0;
    for (let i = 1; i <= 4000; i++) { const v = f(i / 4000); worst = Math.max(worst, Math.abs(v - last)); last = v; }
    assert(worst < limit, `${name}: largest step ${worst.toFixed(4)} in 1/4000 of the sweep`);
  };
  sweep('level past a drain', s => drawn(0, 0.8 * s, 50), 0.02);
  sweep('level past a side nozzle', s => drawn(5, 4 + 2 * s, 50), 0.02);
  sweep('flow', s => drawn(0, 0.2, 400 * s), 0.02);
  sweep('nozzle height, floor to wall', s => drawn(0.4 * s, 0.2, 50), 0.02);
  sweep('waves', s => pullThroughVoid(1, H, PLAN, 0, A, D, 50, RL, RV, surface(H, 1 + 0.4 * s, 1.5 * s)), 0.02);
  // Water over the nozzle only ever displaces gas from the draw
  for (const [e, W] of [[0, 50], [0.08, 50], [5, 50], [9.95, 5], [H, 5]]) {
    let last = 1;
    for (let i = 0; i <= 2000; i++) {
      const v = drawn(e, H * i / 2000, W);
      assert(v <= last + 1e-9, `nozzle at ${e} m: more water gave more gas at ${H * i / 2000} m`);
      last = v;
    }
  }
});

test('a tank draining into another passes gas before it is dry, and nothing is lost', () => {
  const tank = (id: string, x: number, fill: number, elevation: number): [string, PlantComponent] => [id, {
    id, type: 'tank', label: id, position: { x, y: 0 }, rotation: 0,
    elevation, height: 3, width: 1, fillLevel: fill, pressureRating: 5,
    fluid: { temperature: 300, pressure: saturationPressure(300), phase: 'two-phase', quality: 1e-4, flowRate: 0 },
    initialNcg: { N2: 0.79, O2: 0.21 },
    ports: [{ id: `${id}-bottom`, position: { x: 0, y: 0 }, direction: 'both' }],
  } as unknown as PlantComponent];
  const sim = buildSim([tank('a', 0, 0.12, 5), tank('b', 10, 0.05, 0)], [
    { fromComponentId: 'a', fromPortId: 'a-bottom', toComponentId: 'b', toPortId: 'b-bottom',
      fromElevation: 0, toElevation: 3, flowArea: 0.02, length: 5, fromPhaseTolerance: 0 } as Connection,
    // vent, so the upper tank can breathe
    { fromComponentId: 'b', fromPortId: 'b-bottom', toComponentId: 'a', toPortId: 'a-bottom',
      fromElevation: 3, toElevation: 3, flowArea: 0.02, length: 5 } as Connection,
  ]);
  const total = nodeMass(sim.state, 'a') + nodeMass(sim.state, 'b');
  const start = nodeMass(sim.state, 'a');
  let state = sim.state, mixedAt = 0;
  for (let t = 0; t < 12; t += 1) {
    state = run(sim, 1, 0.1);
    const c = state.flowConnections[0];
    if (!mixedAt && c.currentFlowPhase === 'mixture') mixedAt = nodeMass(state, 'a');
  }
  const left = nodeMass(state, 'a');
  assert(mixedAt > 0.02 * start, `gas should come through with water still over the drain (at ${mixedAt.toFixed(0)} kg)`);
  assert(left < 0.4 * start, `and the tank goes on draining: ${left.toFixed(1)} of ${start.toFixed(0)} kg left`);
  const now = left + nodeMass(state, 'b');
  assert(Math.abs(now - total) < 1e-3 * total, `water conserved: ${total.toFixed(2)} -> ${now.toFixed(2)} kg`);
});

test('a top nozzle well clear of the water draws all gas, to rounding', () => {
  // The neck of a condenser that stopped an HTGR run: the average's steps are
  // far too thin there to be had by subtracting heights
  const v = pullThroughVoid(6, 6, 43, 0, 4.599605804120816, 2.42, 184.8412429752344,
    997.2032300949606, 0.021980035757543995, surface(6, 1.3, 0.174));
  assert(Math.abs(v - 1) < 1e-12, `1 - v = ${1 - v}`);
});

report('Pull-through');
