/**
 * A spent-fuel rack part-way out of the water: the sections in it boil, the
 * ones out of it are cooled only by the steam the others make
 * (operators/rising-gas.ts).
 *
 *   npx tsx scripts/test-rack-sections.ts
 */
import * as fs from 'fs';
import { buildSimFromPlantJson, run, test, assert, report } from './lib/sim-harness';
import { nodeLiquidLevel } from '../src/simulation';
import { hottest, rackSections, RACK_SECTIONS } from '../src/simulation/rack-sections';
import { conductionConductance, makeConvectionNodeProps, convectionPairHeat } from '../src/simulation/operators/rate-operators';
import { nodeVoidProfile } from '../src/simulation/operators/phase-profile';
import { rodHeat } from '../src/simulation/operators/rising-gas';
import { cloneSimulationState } from '../src/simulation/solver';
import type { SimulationState } from '../src/simulation/types';

const LEVEL = 'src/game-mode/levels/spent-fuel-pool.json';
const POWER = 20e6, HFG = 2.257e6, BOTTOM = 0.5, HIGH = 3.66;

/** Level 1's pool with 20 MW in it, nobody at it, filled to `level` m and
 *  boiling - which swells the water to about twice that height. */
function pool(level: number) {
  const plant = JSON.parse(fs.readFileSync(LEVEL, 'utf8'));
  delete plant.scenario;
  const p = plant.components.find((c: [string, unknown]) => c[0] === 'pool')[1];
  p.fuelPower = POWER;
  p.fillLevel = level / p.depth;
  p.fluid = { ...p.fluid, temperature: 372, pressure: 97000 };
  p.initialNcg = { N2: 0.03, O2: 0.01 };
  return buildSimFromPlantJson(plant);
}
/** That pool after `seconds`, run once and handed out as copies: several tests
 *  start from the same settled pool. */
const settledStates = new Map<number, SimulationState>();
function settled(level: number, seconds: number) {
  const sim = pool(level);
  if (!settledStates.has(level)) {
    run(sim, seconds, 0.5);
    settledStates.set(level, structuredClone(sim.state));
  }
  const state = settledStates.get(level)!;
  assert(Math.abs(state.time - seconds) < 1, `the ${level} m pool was settled for ${state.time.toFixed(0)} s, not ${seconds}`);
  sim.state = structuredClone(state);
  return sim;
}
const clad = (s: SimulationState): number[] => rackSections(s, 'pool')!.clad.map(c => c.temperature - 273.15);
const rising = (s: SimulationState) => makeConvectionNodeProps(s).rising.get('pool-racks')!;
/** Top of the froth, m above the floor: the rods below it are wet. */
const froth = (s: SimulationState): number => nodeVoidProfile(s.flowNodes.get('pool')!).level;
/** Heat the rods give the water, W. */
const toWater = (s: SimulationState): number => rodHeat(s).get('pool')!.wet.reduce((q, w) => q + w.heat, 0);
const say = (T: number[]): string => T.map(t => t.toFixed(0)).join(' ');

test('The sections add up to the rack', () => {
  const s = pool(8).state, r = rackSections(s, 'pool')!;
  assert(r.clad.length === RACK_SECTIONS, `${r.clad.length} sections`);
  const heat = r.pellets.reduce((q, p) => q + p.heatGeneration, 0);
  assert(Math.abs(heat / POWER - 1) < 1e-9, `${heat} W of decay heat`);
  const area = s.convectionConnections.filter(c => c.risingGas).reduce((a, c) => a + c.surfaceArea, 0);
  assert(Math.abs(area / (Math.PI * 0.0095 * HIGH * 250 * 264) - 1) < 1e-9, `${area} m2 of rod`);
});

test('Under water every section stays at boiling', () => {
  const sim = pool(5);
  run(sim, 100, 0.5);
  assert(hottest(rackSections(sim.state, 'pool')!.clad) < 383, `clad ${say(clad(sim.state))} C`);
});

test('Froth keeps the rods it covers at boiling', () => {
  const sim = pool(2.7);
  run(sim, 100, 0.5);
  const still = nodeLiquidLevel(sim.state.flowNodes.get('pool')!), top = froth(sim.state);
  assert(still < 0.65 * (BOTTOM + HIGH) && top > BOTTOM + HIGH, `the froth of ${still.toFixed(2)} m of water should stand over the rack, it reaches ${top.toFixed(2)} m`);
  assert(hottest(rackSections(sim.state, 'pool')!.clad) < 383, `clad ${say(clad(sim.state))} C`);
});

test('Half out of the froth, the top overheats on the steam of the bottom', () => {
  const sim = settled(1.4, 500);
  const T = clad(sim.state), gas = rising(sim.state);
  const wet = (froth(sim.state) - BOTTOM) / HIGH;
  console.log(`      froth to ${(BOTTOM + wet * HIGH).toFixed(2)} m, ${gas.flow.toFixed(2)} kg/s of steam, clad ${say(T)} C`);
  assert(T[0] < 105 && T[1] < 105, 'the covered sections should be at boiling');
  assert(T[7] > 250, 'the top section should be far above boiling');
  assert(T[7] > T[6], 'the steam gets hotter on its way up, and so should the cladding');
  // What comes up is what the sections touching the froth boil off with their
  // decay heat (a section with only its foot in it is still held at boiling)
  const made = Math.ceil(wet * RACK_SECTIONS) / RACK_SECTIONS * POWER / HFG;
  assert(Math.abs(gas.flow / made - 1) < 0.05, `${gas.flow.toFixed(2)} kg/s of steam, against ${made.toFixed(2)} from the decay heat under water`);
});

test('Water back over the fuel cools it down again', () => {
  const sim = settled(1.4, 500);
  const before = clad(sim.state)[7];
  // 400 kg/s at the pool's own temperature
  for (let t = 0; t < 180; t++) {
    const f = sim.state.flowNodes.get('pool')!.fluid;
    f.internalEnergy += 400 * 4186 * (f.temperature - 273.16);
    f.mass += 400;
    run(sim, 1, 0.5);
  }
  assert(before > 200 && clad(sim.state)[7] < 110, `top section ${before.toFixed(0)} C, then ${say(clad(sim.state))} C with ${nodeLiquidLevel(sim.state.flowNodes.get('pool')!).toFixed(2)} m of water`);
});

test('With the water below it, a draught comes up through the rack, and dies as the gap closes', () => {
  const sim = pool(0.1);
  run(sim, 400, 0.5);
  const s = sim.state, gas = rising(s), T = clad(s);
  console.log(`      ${gas.flow.toFixed(1)} kg/s up through it, clad ${say(T)} C`);
  assert(!gas.steam && gas.up && gas.flow > 1, `${gas.flow} kg/s, up=${gas.up}, steam=${gas.steam}`);
  assert(T.every((t, i) => i === 0 || t > T[i - 1]), 'hotter with height all the way');
  // Raise the water towards the rack: the opening under it closes
  const flow = (gap: number): number => {
    const c = cloneSimulationState(s), n = c.flowNodes.get('pool')!;
    const now = nodeLiquidLevel(n);
    n.fluid.mass += (BOTTOM - gap - now) * n.volume / n.height! * 958;
    delete n.fluid.gasVolume;   // (solved for the water it had)
    n.fluid.quality = (s.flowNodes.get('pool')!.fluid.mass * s.flowNodes.get('pool')!.fluid.quality) / n.fluid.mass;
    n.phaseTraffic = undefined;   // still water, so its level is where it was put
    return rising(c).flow;
  };
  const f = [0.2, 0.02, 0.002].map(flow);
  assert(f[0] > f[1] && f[1] > f[2] && f[2] < 0.05 * f[0], `draught at 20, 2 and 0.2 cm: ${f.map(x => x.toFixed(3)).join(', ')} kg/s`);
});

test('What the sections give is what the pool gets', () => {
  const sim = settled(1.2, 400);
  const s = sim.state, cache = makeConvectionNodeProps(s);
  const gas = cache.rising.get('pool-racks')!;
  const exposed = s.convectionConnections.filter(c => c.risingGas).slice(5);
  const heat = exposed.reduce((q, c) => q + convectionPairHeat(s, c, cache), 0);
  // The exposed sections cannot give the steam more than heats it to the hottest of them
  const most = gas.flow * 2100 * (Math.max(...clad(s)) - 100);
  assert(heat > 0 && heat < most, `${(heat / 1e6).toFixed(2)} MW into ${gas.flow.toFixed(2)} kg/s, at most ${(most / 1e6).toFixed(2)}`);
});

test('Heat given to steam over the water does not swell the froth', () => {
  const sim = settled(1.2, 400);
  // The dry sections far hotter: more heat into the pool, none of it into the water
  const r = rackSections(sim.state, 'pool')!;
  for (let k = 5; k < RACK_SECTIONS; k++) r.clad[k].temperature = r.pellets[k].temperature = 1000;
  run(sim, 40, 0.5);
  const s = sim.state;
  const wet = toWater(s), dry = rodHeat(s).get('pool')!.dry, made = s.flowNodes.get('pool')!.phaseTraffic!.boiling;
  console.log(`      froth to ${froth(s).toFixed(2)} m, ${made.toFixed(2)} kg/s made in the water by ${(wet / 1e6).toFixed(1)} MW, with ${(dry / 1e6).toFixed(1)} MW going to the steam over it`);
  assert(dry > 0.2 * wet, `only ${dry} W into the steam`);
  assert(Math.abs(made * HFG / wet - 1) < 0.1, `${made.toFixed(2)} kg/s of bubbles, against ${(wet / HFG).toFixed(2)} from the heat put into the water`);
});

test('Froth reaching red-hot rods does not blow itself up the whole rack', () => {
  const sim = settled(1.4, 500);
  const top = froth(sim.state), foot = (k: number): number => BOTTOM + HIGH * k / RACK_SECTIONS;
  const r = rackSections(sim.state, 'pool')!;
  let first = 0;
  while (first < RACK_SECTIONS && foot(first) < top) first++;
  // Everything over the section the froth ends in, and that one too, at 1200 K
  for (let k = first - 1; k < RACK_SECTIONS; k++) r.clad[k].temperature = r.pellets[k].temperature = 1200;
  let P = 0;
  for (let t = 0; t < 60; t++) { run(sim, 1, 0.5); P = Math.max(P, sim.state.flowNodes.get('pool')!.fluid.pressure); }
  console.log(`      froth at ${top.toFixed(2)} m under section ${first + 1}, peak ${(P / 1e5).toFixed(2)} bar, clad ${say(clad(sim.state))} C`);
  assert(P < 1.3e5, `an open pool reached ${(P / 1e5).toFixed(2)} bar`);
  // (water cannot touch rods over ~310 C, so above that they are not quenched)
  for (let k = first; k < RACK_SECTIONS; k++) assert(clad(sim.state)[k] > 400, `section ${k + 1} was quenched to ${clad(sim.state)[k].toFixed(0)} C in a minute`);
});

test('Cladding burning over the water does not swell the froth', () => {
  const sim = settled(1.2, 400);
  const before = froth(sim.state), T0 = sim.state.flowNodes.get('pool')!.fluid.temperature;
  // The top section well alight, under the oxide it would have grown by then
  const r = rackSections(sim.state, 'pool')!, top = r.clad[RACK_SECTIONS - 1];
  top.oxidation!.oxidizedFraction = 0.1;
  top.temperature = r.pellets[RACK_SECTIONS - 1].temperature = 1650;
  run(sim, 60, 0.5);
  const s = sim.state, n = s.flowNodes.get('pool')!;
  const wet = toWater(s);
  const made = n.phaseTraffic!.boiling, H2 = n.fluid.ncg!.H2;
  console.log(`      ${H2.toFixed(0)} mol of hydrogen over it, water ${(T0 - n.fluid.temperature).toFixed(1)} K cooler, froth ${before.toFixed(2)} -> ${froth(s).toFixed(2)} m, ${made.toFixed(2)} kg/s made in the water by ${(wet / 1e6).toFixed(1)} MW`);
  assert(H2 > 100, `only ${H2.toFixed(0)} mol of hydrogen, so nothing is burning`);
  assert(T0 - n.fluid.temperature > 1, 'hydrogen in the steam should let the water evaporate cooler');
  assert(Math.abs(made * HFG / wet - 1) < 0.15, `${made.toFixed(2)} kg/s of bubbles, against ${(wet / HFG).toFixed(2)} from the heat put into the water`);
});

test('Steam lifts the water above the rods it is made on, not the water below them', () => {
  const sim = settled(1.4, 500);
  const n = sim.state.flowNodes.get('pool')!, still = nodeLiquidLevel(n);
  const at = (lo: number, hi: number, z: number) => {
    n.phaseTraffic = { ends: [], boiling: 10, made: [{ id: 'x', lo, hi, steam: 10 }] };
    const p = nodeVoidProfile(n);
    let i = 0;
    while (i < p.z0.length - 1 && z > p.z1[i]) i++;
    return { level: p.level, void: p.a0[i] };
  };
  const low = at(0, 0, 0.5 * still), high = at(0.8 * still, still, 0.5 * still);
  console.log(`      10 kg/s made on the floor: froth to ${low.level.toFixed(2)} m; made near the surface: ${high.level.toFixed(2)} m, over ${still.toFixed(2)} m of water`);
  assert(low.void > 0.3 && high.void === 0, `void half-way up: ${low.void} with steam from the floor, ${high.void} with steam from near the surface`);
  assert(high.level < still + 0.5 * (low.level - still), 'steam made near the surface should lift far less water');
});

test('Froth from melt on the floor quenches the rods it reaches, not the whole hot rack', () => {
  const sim = pool(0.94);
  run(sim, 60, 0.5);
  // The unattended level, 15,170 s in
  const r = rackSections(sim.state, 'pool')!;
  [371, 372, 547, 768, 960, 1135, 1355, 2700].forEach((T, k) => { r.clad[k].temperature = r.pellets[k].temperature = T; });
  r.clad[RACK_SECTIONS - 1].oxidation!.oxidizedFraction = 1;   // burnt out by then
  const debris = sim.state.thermalNodes.get('pool-corium-ex')!;
  debris.mass = 5300; debris.temperature = 2000;
  let P = 0;
  for (let t = 0; t < 90; t++) { run(sim, 1, 0.5); P = Math.max(P, sim.state.flowNodes.get('pool')!.fluid.pressure); }
  const T = clad(sim.state);
  console.log(`      peak ${(P / 1e5).toFixed(2)} bar, froth ${froth(sim.state).toFixed(2)} m, clad ${say(T)} C`);
  assert(P < 1.3e5, `the pool reached ${(P / 1e5).toFixed(2)} bar`);
  for (let k = 4; k < RACK_SECTIONS; k++) assert(T[k] > 550, `section ${k + 1} was cooled to ${T[k].toFixed(0)} C`);
});

test('A burning section heats the one below it along the rods, and not through water', () => {
  const sim = pool(0.94);
  run(sim, 5, 0.5);
  const s = sim.state, r = rackSections(s, 'pool')!, top = RACK_SECTIONS - 1;
  const link = (what: string, k: number) => {
    const c = s.thermalConnections.find(c => c.id === `conduction-pool-${what}-${k}-${k + 1}`)!;
    const a = s.thermalNodes.get(c.fromNodeId)!, b = s.thermalNodes.get(c.toNodeId)!;
    return conductionConductance(s, c, a, b) * (b.temperature - a.temperature);
  };
  for (const n of [r.clad[top], r.pellets[top]]) n.temperature = 2600;
  for (const n of [r.clad[top - 1], r.pellets[top - 1]]) n.temperature = 1250;
  // By hand: 4/3 D A / L of black-body difference, and UO2 at ~3 W/m-K
  const L = HIGH / RACK_SECTIONS, D = 0.0409, A = 25 - 66000 * Math.PI * 0.0095 ** 2 / 4;
  const light = 4 / 3 * D * A / L * 5.67e-8 * (2600 ** 4 - 1250 ** 4);
  const clad = link('clad', top), pellets = link('pellets', top);
  console.log(`      ${(clad / 1e6).toFixed(2)} MW down the passages and cladding (${(light / 1e6).toFixed(2)} by hand), ${(pellets / 1e3).toFixed(0)} kW down the pellets`);
  assert(Math.abs(clad / light - 1) < 0.05, `${clad} W, by hand ${light}`);
  assert(pellets > 1e4 && pellets < 0.05 * clad, `${pellets} W down the pellets`);
  // Melted away, it has nothing to radiate with
  const m = r.clad[top].mass;
  r.clad[top].mass = 1e-5 * m;
  assert(link('clad', top) < 0.02 * clad, `${link('clad', top)} W with the top section gone`);
  r.clad[top].mass = m;
  // Two hot sections under water: only what the metal conducts
  for (const n of [r.clad[0], r.pellets[0]]) n.temperature = 1250;
  for (const n of [r.clad[1], r.pellets[1]]) n.temperature = 2600;
  const dry = link('clad', 1);
  s.flowNodes.get('pool')!.fluid.phase = 'liquid';
  assert(link('clad', 1) < 0.05 * clad && dry <= clad, `${link('clad', 1)} W through water, ${dry} before`);
});

report('rack sections');
