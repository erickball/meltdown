/**
 * The hole in a vessel's lower head (operators/lower-head.ts): penetrations
 * let go before the head melts, pressure drives the pour, the hole widens, melt
 * can freeze in it, and nothing is lost on the way through.
 *
 *   npx tsx scripts/test-lower-head.ts   (also part of `npm test`)
 */
import * as fs from 'fs';
import { test, assert, assertBetween, report, buildSimFromPlantJson, type Sim } from './lib/sim-harness';
import { bowlDepth, lowerHeadHole, lowerHeadLoad, meltPour } from '../src/simulation/operators/lower-head';
import { CoriumRelocationRateOperator } from '../src/simulation/operators/corium';
import { meltFraction, nodeHeatCapacity, solidHeatContent } from '../src/simulation/operators/rate-operators';
import { withInventory } from '../src/simulation/operators/flushed-node';
import { saturatedLiquidDensity, saturatedLiquidEnergy, saturatedVaporDensity, saturatedVaporEnergy, saturationTemperature } from '../src/simulation/water-properties';
import type { SimulationState, ThermalNode } from '../src/simulation/types';

const solid = (s: SimulationState, id: string): ThermalNode => s.thermalNodes.get(id)!;
const pool = (s: SimulationState) => solid(s, 'cb-1-corium'), head = (s: SimulationState) => solid(s, 'rv-1-lowerhead');
const debris = (s: SimulationState) => solid(s, 'cb-1-corium-ex');

/** 15 t of melt in the bowl of a small shut vessel; `water` is the share of it that is water. */
function vessel(penetrations: number | undefined, bar: number, water = 0): Sim {
  const json = JSON.parse(fs.readFileSync('scripts/melt-test.json', 'utf-8'));
  const visit = (o: unknown): void => {
    if (!o || typeof o !== 'object') return;
    const c = o as Record<string, unknown>;
    if (c.type === 'reactorVessel' && penetrations !== undefined) c.bottomPenetrations = penetrations;
    Object.values(c).forEach(visit);
  };
  visit(json);
  const sim = buildSimFromPlantJson(json), s = sim.state, T = saturationTemperature(bar * 1e5);
  s.flowConnections = s.flowConnections.filter(c => c.toNodeId !== 'bui-1');
  const fuel = solid(s, 'cb-1-fuel'), clad = solid(s, 'cb-1-clad');
  fuel.temperature = clad.temperature = 1000;
  clad.oxidation!.oxidizedFraction = 0.9;
  Object.assign(pool(s), { temperature: 2900, mass: 15000, metal: { zr: 200, fe: 0 } });
  fuel.mass -= 12000;
  clad.mass -= 2000;
  head(s).temperature = 700;
  for (const id of ['rv-1', 'cb-1']) {
    const n = s.flowNodes.get(id)!, l = water * n.volume * saturatedLiquidDensity(T), v = (1 - water) * n.volume * saturatedVaporDensity(T) * 0.9;
    s.flowNodes.set(id, withInventory(n, l + v, l * saturatedLiquidEnergy(T) + v * (saturatedVaporEnergy(T) + (water ? 0 : 1e5)), n.fluid.ncg!));
  }
  return sim;
}

/** Runs it until `done`, handing over every step. */
function run(sim: Sim, until: number, each: (s: SimulationState) => boolean | void): void {
  while (sim.state.time < until) {
    sim.state = sim.solver.advance(sim.state, 0.25).state;
    if (each(sim.state)) return;
  }
}

/** What the breach did, from a whole run at this pressure. */
function breach(penetrations: number, bar: number) {
  const sim = vessel(penetrations, bar);
  // (they take two minutes to get here from cold)
  solid(sim.state, 'rv-1-penetrations').temperature = 1200;
  const before = pool(sim.state).mass + head(sim.state).mass + debris(sim.state).mass;
  const out = { opened: NaN, first: 0, gone: 0, headK: 0, headMelt: 0, widest: 0, fastest: 0, emptied: NaN, gas: 0, before, after: 0, messages: '', state: sim.state };
  run(sim, 400, s => {
    out.messages += (s.pendingEvents ?? []).map(e => e.message).join('\n');
    s.pendingEvents = [];
    const hole = lowerHeadHole(s, 'rv-1');
    if (!hole) return;
    if (Number.isNaN(out.opened)) {
      const wall = s.burstStates!.get('rv-1-bottom')!;
      Object.assign(out, { opened: s.time, first: hole.diameter, gone: wall.tubesFailed, headK: head(s).temperature, headMelt: meltFraction(head(s)) });
    }
    out.widest = Math.max(out.widest, hole.diameter);
    out.fastest = Math.max(out.fastest, meltPour(s, 'rv-1')?.rate ?? 0);
    const conn = s.flowConnections.find(c => c.id === 'break-rv-1-bottom')!;
    out.gas = Math.max(out.gas, conn.massFlowRate);
    assertBetween(conn.flowArea / hole.area + hole.meltShare, 1 - 1e-9, 1 + 1e-9, 'the break and the melt together, of the hole');
    if (Number.isNaN(out.emptied) && pool(s).mass < 1000) out.emptied = s.time;
    out.after = pool(s).mass + head(s).mass + debris(s).mass - (debris(s).slagMass ?? 0);
    out.state = s;
    return out.emptied < s.time - 2;
  });
  return out;
}
const high = breach(1, 70), low = breach(1, 2), many = breach(20, 70);

for (const [what, r] of Object.entries({ 'one at 70 bar': high, 'one near none': low, 'twenty at 70 bar': many })) {
  console.log(`${what}: open at ${r.opened.toFixed(1)} s with the head at ${r.headK.toFixed(0)} K, up to ${(1000 * r.widest).toFixed(0)} mm, ` +
    `${r.fastest.toFixed(0)} kg/s, drained in ${(r.emptied - r.opened).toFixed(1)} s, ${r.state.burstStates!.get('rv-1-bottom')!.tubesFailed} gone`);
}

test('a penetration goes while the head is still solid, and melt widens its hole', () => {
  assert(high.messages.includes('PENETRATION FAILURE'), 'no penetration failed');
  assert(high.gone === 1 && high.headK < 1000 && high.headMelt < 1e-6, `the head was at ${high.headK.toFixed(0)} K`);
  assertBetween(high.first, 0.0375, 0.07, 'hole just after it opened (m)');
  assert(high.widest > 3 * 0.038, `it only got ${high.widest.toFixed(3)} m wide`);
});
test('pressure drives the melt out faster, and brings the weld down sooner', () => {
  assert(high.fastest > 3 * low.fastest, `${high.fastest.toFixed(0)} kg/s at 70 bar and ${low.fastest.toFixed(0)} near none`);
  assert(high.emptied - high.opened < (low.emptied - low.opened) / 2, `emptied in ${(high.emptied - high.opened).toFixed(1)} s and ${(low.emptied - low.opened).toFixed(1)} s`);
  assert(high.opened > 30, `it went after ${high.opened} s`);
});
test('the gas follows once the melt has let it through', () => {
  assert(high.gas > 20, `at most ${high.gas.toFixed(1)} kg/s came out of 70 bar`);
});
test('the melt and the steel it took are all on the floor', () => {
  for (const r of [high, low]) assertBetween(r.after / r.before, 0.99, 1.01, 'pool, head and debris together, less the concrete');
  assert(head(high.state).mass < head(vessel(1, 70).state).mass - 10, 'the head lost no steel');
});
test('more penetrations, a weaker weakest one', () => {
  assert(many.opened <= high.opened, `20 went at ${many.opened} s and 1 at ${high.opened} s`);
});

test('with no penetrations the head has to melt', () => {
  // A design that does not say has none
  assert(!vessel(undefined, 2).state.thermalNodes.has('rv-1-penetrations'), 'it has welds nobody asked for');
  const sim = vessel(0, 2);
  assert(!sim.state.thermalNodes.has('rv-1-penetrations'), 'it has welds');
  head(sim.state).temperature = 1670;
  let opened = 0, poured = false;
  run(sim, 600, s => {
    if (!opened && lowerHeadHole(s, 'rv-1')) { opened = meltFraction(head(s)); assert(!s.burstStates!.get('rv-1-bottom')!.tubesFailed, 'a tube went'); }
    return poured = debris(s).mass > 10000;
  });
  assert(opened > 0.1, `it opened with ${(100 * opened).toFixed(0)}% of the head melted`);
  assert(poured, `only ${debris(sim.state).mass.toFixed(0)} kg came out in 10 minutes`);
});

test('water on the welds keeps them, as in TMI-2', () => {
  const sim = vessel(50, 70, 0.7);
  let hottest = 0;
  run(sim, 100, s => { hottest = Math.max(hottest, solid(s, 'rv-1-penetrations').temperature); });
  assert(!lowerHeadHole(sim.state, 'rv-1'), 'the head is open');
  assert(hottest < 900, `welds at ${hottest.toFixed(0)} K under water`);
});

/** An open 38 mm hole over a pool of this temperature, at this pressure. */
function open(poolK: number, bar: number): SimulationState {
  const s = vessel(1, bar).state;
  s.burstStates!.get('rv-1-bottom')!.tubesFailed = 1;
  pool(s).temperature = poolK;
  return s;
}
test('melt with little heat left in it freezes in the hole, and runs again when it warms', () => {
  const stiff = meltPour(open(2730, 2), 'rv-1')!, runny = meltPour(open(2900, 2), 'rv-1')!;
  assert(stiff.frozen > 1 && stiff.rate === 0, `${stiff.rate} kg/s of melt that is ${(100 * stiff.frozen).toFixed(0)}% frozen on the way`);
  assert(runny.frozen < 0.5 && runny.rate > 1, `${runny.rate} kg/s with ${(100 * runny.frozen).toFixed(0)}% freezing`);
  const s = open(2730, 2), hole = lowerHeadHole(s, 'rv-1')!;
  assert(hole.meltShare > 0.99, 'a plugged hole lets gas by');
});
test('the pour is the orifice law', () => {
  const s = open(2900, 70), p = meltPour(s, 'rv-1')!, load = lowerHeadLoad(s, 'rv-1');
  assertBetween(load.gas / 1e5, 60, 90, 'pressure across the head (bar)');
  assertBetween(p.speed, 0.999 * Math.sqrt(2 * (load.gas + load.melt) / 8000), 1.001 * Math.sqrt(2 * (load.gas + load.melt) / 8000), 'speed');
  assertBetween(p.rate / (8000 * 0.62 * Math.PI / 4 * 0.038 ** 2 * p.speed), 0.7, 1, 'flow, of an orifice running full');
});
test('a bowl fills as a sphere does', () => {
  const R = 2, cap = (h: number) => Math.PI * h * h * (R - h / 3);
  for (const h of [1e-3, 0.1, 1, 1.9, 2]) assertBetween(bowlDepth(cap(h), R) / h, 1 - 1e-5, 1 + 1e-5, `depth of a ${h} m pool`);
  assertBetween(bowlDepth(cap(R) + Math.PI * R * R, R), 2.999, 3.001, 'a metre over the brim');
});
test('mass and energy go through the breach whole', () => {
  for (const bar of [2, 70]) {
    const s = open(2900, bar), r = new CoriumRelocationRateOperator().computeRates(s), p = meltPour(s, 'rv-1')!;
    assert(p.ablated > 0 && p.headHeat > 0, 'the hole is not being melted wider');
    let mass = 0, energy = 0, moved = 0;
    for (const [id, x] of r.thermalNodes) {
      const n = solid(s, id), e = nodeHeatCapacity(n) * x.dTemperature + (x.dMass ?? 0) * solidHeatContent(n);
      mass += x.dMass ?? 0; energy += e; moved += Math.abs(e);
    }
    for (const x of r.flowNodes.values()) energy += x.dEnergy;
    assert(Math.abs(mass) < 1e-9 * p.rate, `${mass} kg/s made`);
    assert(Math.abs(energy) < 1e-6 * moved, `${energy} W made of ${moved}`);
    const iron = [...r.thermalNodes.values()].reduce((q, x) => q + (x.dMetalFe ?? 0), 0);
    assertBetween(iron / p.ablated, 1 - 1e-9, 1 + 1e-9, 'iron in the debris, of the steel melted');
  }
});

report('lower head');
