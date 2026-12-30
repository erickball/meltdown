/**
 * The boiler tube's two solves that a 565 C Xe-100 rang on (2026-12-27).
 *
 * Its steam outlet swung 540-585 C with nothing disturbing it, and a third of
 * the solver's steps were rejected, for three reasons:
 *
 *  - the superheat the metal gives the steam section was found by repeated
 *    substitution, on a map too steep to converge (slope -1.9 at the state
 *    below), and whichever round it was stopped on was published;
 *  - a step long enough to take the wall exchange implicitly did it with the
 *    flat default films, 15 MW of superheat short of the rate operator's;
 *  - the same step held each metal zone's starting duty whole, which is
 *    unstable once it is longer than 2 / (the zone's own 8 /s).
 *
 * Usage: npx tsx scripts/test-otsg-stiff-step.ts
 */
import { evaluateOtsgPartition, marchSteamStreams, superheatOverlaps, isobarAt } from '../src/simulation/otsg';
import {
  evaluateOtsgSections, stampStiffOtsgTubes, otsgWaterSideDuties, otsgZoneTemps,
  otsgSteamFilmConductance, otsgLiquidFilmConductance, otsgBoilingFilm, completeStiffOtsgTubes,
} from '../src/simulation/operators/otsg-operator';
import { createZeroRates } from '../src/simulation/rk45-solver';
import type { SimulationState } from '../src/simulation/types';
import { buildSimFromFile, test, assert, assertBetween, report } from './lib/sim-harness';

const plant = buildSimFromFile('src/presets/xe100.json');

// The tube at t = 370 s, no fault: a short superheat section on steep metal
const TUBE = {
  m: 2825.7684806323923, U: 3720964529.7808332, V: 4.88541823730548, A: 1474.564383405988,
  m1: 2630.314840007432, U1: 3307811074.480001, uFRef: 1642874.8682256723,
  hA3: 8771458.527390715, hA1: 21318140.66136096, W: 38.672213726501255, WFeed: 39.43199894044856, hFeed: 906408.7549470665, P: 16501136.401343172,
  metal: [
    487.9, 494, 500, 506, 511.9, 517.7, 523.5, 529.2, 534.8, 540.4,
    545.9, 551.3, 556.7, 562, 567.3, 572.5, 577.6, 582.7, 587.8, 592.8,
    597.7, 602.6, 607.4, 612.2, 616.9, 621.6, 626.2, 630.8, 635.4, 626.1,
    624.7, 625.3, 625.9, 626.8, 627.9, 645.9, 685.2, 737.1, 800.1, 858.9],
};
const solve = (dU = 0) => evaluateOtsgPartition(TUBE.m, TUBE.U + dU,
  { m1: TUBE.m1, U1: TUBE.U1, uFRef: TUBE.uFRef },
  { tubeVolume: TUBE.V, tubeLength: 1, heatArea: TUBE.A },
  { zoneTemps: TUBE.metal, hA3Full: TUBE.hA3, hA1Full: TUBE.hA1, WSteam: TUBE.W,
    steamNozzles: [{ zone: 39, W: -TUBE.W, h: 0 }],
    liquidNozzles: [{ zone: 0, W: TUBE.WFeed, h: TUBE.hFeed }] }, TUBE.P);

test('the steam section stands at the superheat its own metal gives it', () => {
  const ev = solve();
  const { TMean } = marchSteamStreams(ev.steamIsobar!, ev.sat, TUBE.metal,
    superheatOverlaps(40, ev.sections[2].lengthFrac), TUBE.hA3, [{ zone: 39, W: -TUBE.W, h: 0 }]);
  const off = isobarAt(ev.steamIsobar!, 'u', TMean) - ev.u3;
  assert(Math.abs(off) < 200, `the metal gives this section ${(off / 1e3).toFixed(1)} kJ/kg more than it was solved with`);
});

test('the tube pressure follows its energy without jumping', () => {
  // 8 kJ at a time, a quarter of a millisecond of its heating. The pressure
  // rises about 3 bar per MJ here; substitution jumped 1-3 bar between them.
  let prev = solve(-0.1e6).P;
  for (let i = -11; i <= 12; i++) {
    const P = solve(i * 1e5 / 12).P;
    assertBetween((P - prev) / 1e5, 0, 0.08, `pressure change over 8.3 kJ, step ${i} (bar)`);
    prev = P;
  }
});

test('a stiff step gives the steam the duty the rate operator does', () => {
  const s = plant.state;
  const stamped = stampStiffOtsgTubes(s, 1);
  assert(stamped === 2, `a 1 s step should take both tubes implicitly, took ${stamped}`);
  const node = s.flowNodes.get('hx-1-tube')!;
  const { ev, flows } = evaluateOtsgSections(s, 'hx-1-tube', node, { exact: true });
  const live = otsgWaterSideDuties(ev, flows, otsgZoneTemps(s, node), node.otsg!.heatArea,
    otsgSteamFilmConductance(node, ev, flows.WSteamOut), otsgLiquidFilmConductance(node, ev, flows.WFeed),
    otsgBoilingFilm(node, ev, flows));
  const Q3 = node.otsg!.wallImplicit!.zoneQ3.reduce((a, b) => a + b, 0);
  assertBetween(Q3 / live.Q3, 0.999, 1.001, 'superheat duty of the stiff step over the rate operator\'s');
});

test('a boiling section over metal colder than saturation is as stiff', () => {
  // A blacked-out tube hovers about no boiling at all. Condensing by a hair, it
  // used to be left to the explicit stages, which threw the metal thousands of
  // kelvin a second and lost the step.
  const s = structuredClone(plant.state) as SimulationState;
  const id = 'hx-1-tube', node = s.flowNodes.get(id)!;
  const { ev } = evaluateOtsgSections(s, id, node, { exact: true });
  const [L1, L2] = ev.sections.map(x => x.lengthFrac), zones = node.otsg!.metalNodeIds;
  zones.forEach((z, j) => {
    if ((j + 1) / zones.length > L1 && j / zones.length < L1 + L2) s.thermalNodes.get(z)!.temperature = ev.sat.T - 0.3;
  });
  node.otsg!.partitionCache = undefined;
  node.otsg!.partitionLin = undefined;
  stampStiffOtsgTubes(s, 5);
  const w = node.otsg!.wallImplicit;
  assert(w?.arm === 'pinned' && w.q0 < 0, `not taken implicitly while condensing: ${w?.arm}, ${w?.q0} W`);
  assert(w.k * 5 > 1, `k = ${w.k} /s is not stiff over the step`);
});

test('a metal zone out of balance relaxes over a long step without reversing', () => {
  // Two zones 5 K either side of the temperature at which they boil what they
  // are given: the total never changes, so each just decays, by e^-(g dt/C).
  const C = 1e6, g = 8e6, dt = 0.5, G = 2e7, off = 5;
  const metal = new Map([[ 'hot', off ], [ 'cold', -off ]].map(([id, d]) =>
    [id as string, { id, mass: 2000, specificHeat: 500, temperature: 630 + (d as number) }]));
  const zoneQ2 = [G + g * off, G - g * off];
  const node = { id: 'tube', otsg: { metalNodeIds: ['hot', 'cold'],
    wallImplicit: { arm: 'pinned', k: 50, q0: 2 * G, zoneQ2, zoneQ3: [0, 0], share: [g, g] } } };
  const state = { flowNodes: new Map([['tube', node]]), thermalNodes: metal } as unknown as SimulationState;
  const k0 = createZeroRates();
  for (const id of metal.keys()) k0.thermalNodes.set(id, { dTemperature: G / C });
  completeStiffOtsgTubes(state, k0, dt, () => () => 2 * G);
  const left = off + dt * k0.thermalNodes.get('hot')!.dTemperature;
  const exact = off * Math.exp(-g * dt / C);
  assertBetween(left, 0.99 * exact, 1.01 * exact, 'K the hot zone is still out by');
});

test('the pressure search starts from the boiler, not from the whole-tube average', () => {
  // The fluid operator writes the uniform read (tens of bar low) into the node
  // just before the partition is solved. Nothing about the tube has changed,
  // so neither may the flows' subcooling reference nor the answer.
  const state = structuredClone(plant.state) as SimulationState;
  const node = state.flowNodes.get('hx-1-tube')!;
  const fresh = () => { node.otsg!.partitionCache = undefined; node.otsg!.partitionLin = undefined; };
  fresh();
  node.otsg!.lastEval!.P = evaluateOtsgSections(state, 'hx-1-tube', node, { exact: true }).ev.P;
  fresh();
  const a = evaluateOtsgSections(state, 'hx-1-tube', node, { exact: true });
  node.fluid.pressure = 75e5;
  fresh();
  const b = evaluateOtsgSections(state, 'hx-1-tube', node, { exact: true });
  assert(b.ev.P === a.ev.P, `the answer moved from ${a.ev.P} to ${b.ev.P} Pa with the overwritten pressure`);
  assert(b.flows.hFeed === a.flows.hFeed, 'the feed was classified against the overwritten pressure');
});

report('OTSG stiff step');
