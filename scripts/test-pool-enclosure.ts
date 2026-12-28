/**
 * The space over a spent-fuel rack: what the rack, the water, the walls and
 * the cover radiate at each other (operators/pool-enclosure.ts), and the
 * concrete that takes it up (pool-structure.ts).
 *
 *   npx tsx scripts/test-pool-enclosure.ts
 */
import * as fs from 'fs';
import { buildSimFromPlantJson, run, test, assert, report } from './lib/sim-harness';
import { poolCoverId, poolWallId, rackSections, RACK_SECTIONS } from '../src/simulation/rack-sections';
import { enclosureArea, facingSquares } from '../src/simulation/operators/pool-enclosure';
import { conductionConductance, convectionPairHeat, makeConvectionNodeProps } from '../src/simulation/operators/rate-operators';
import type { PoolEnclosure, SimulationState } from '../src/simulation/types';

const LEVEL = 'src/game-mode/levels/spent-fuel-pool.json';

/** Level 1's pool, nobody at it, `level` m of water boiling in it. */
function pool(level: number, coverThickness = 0.3) {
  const plant = JSON.parse(fs.readFileSync(LEVEL, 'utf8'));
  delete plant.scenario;
  const p = plant.components.find((c: [string, unknown]) => c[0] === 'pool')[1];
  p.fillLevel = level / p.depth;
  p.coverThickness = coverThickness;
  p.fluid = { ...p.fluid, temperature: 372, pressure: 97000 };
  p.initialNcg = { N2: 0.03, O2: 0.01 };
  return buildSimFromPlantJson(plant);
}
const heatTop = (s: SimulationState, K: number): void => {
  const r = rackSections(s, 'pool')!, k = RACK_SECTIONS - 1;
  r.clad[k].temperature = r.pellets[k].temperature = K;
};
const box = (s: SimulationState): PoolEnclosure => s.thermalConnections.find(c => c.id === 'radiation-pool-racks-wall')!.enclosure!;
const area = (s: SimulationState, from: PoolEnclosure['from'], to: PoolEnclosure['to'], change: Partial<PoolEnclosure> = {}): number =>
  enclosureArea(s, { ...box(s), from, to, ...change });
/** Heat along one of the solid-to-solid links, W. */
function link(s: SimulationState, id: string): number {
  const c = s.thermalConnections.find(c => c.id === id)!;
  const a = s.thermalNodes.get(c.fromNodeId)!, b = s.thermalNodes.get(c.toNodeId)!;
  return conductionConductance(s, c, a, b) * (a.temperature - b.temperature);
}

test('Facing squares see each other as the tables say', () => {
  // A cube, 0.2; far apart, side^2 / (pi distance^2); touching, all of it
  assert(Math.abs(facingSquares(1) - 0.1998) < 1e-3, `cube ${facingSquares(1)}`);
  assert(Math.abs(facingSquares(0.1) - 0.00316) < 1e-4, `far apart ${facingSquares(0.1)}`);
  assert(facingSquares(1e4) > 0.999, `close together ${facingSquares(1e4)}`);
});

test('A hot rack radiates what comes up its passages, and all of it lands', () => {
  const s = pool(0.94).state;
  heatTop(s, 2600);
  const toWall = link(s, 'radiation-pool-racks-wall'), toCover = link(s, 'radiation-pool-racks-cover');
  // By hand: half a section of passages, then a black mouth in a box that lets little back
  const D = 0.0409, A = 25 - 66000 * Math.PI * 0.0095 ** 2 / 4, reach = 3.66 / 16;
  const most = 5.67e-8 * 2600 ** 4 / (reach / (4 / 3 * D * A) + 1 / 25);
  const all = toWall + toCover;
  console.log(`      ${(all / 1e6).toFixed(1)} MW off the top (at most ${(most / 1e6).toFixed(1)}), ${(toWall / 1e6).toFixed(1)} to the walls and ${(toCover / 1e6).toFixed(1)} to the cover`);
  assert(all > 0.75 * most && all < most, `${all} W against ${most}`);
  assert(toWall > 3 * toCover, 'most of what a deep pit is given falls on its walls');
});

test('No body gives another more than it gets back at the same temperature', () => {
  const s = pool(4.0).state;
  for (const [a, b] of [['rack', 'wall'], ['rack', 'cover'], ['wall', 'cover'], ['water', 'wall']] as const) {
    assert(Math.abs(area(s, a, b) - area(s, b, a)) < 1e-9, `${a}-${b}: ${area(s, a, b)} and ${area(s, b, a)} m2`);
  }
});

test('Water takes the rack\'s place as it comes up over it, without a step', () => {
  const plan = 25;
  const at = (level: number) => {
    const s = pool(3).state;
    const n = s.flowNodes.get('pool')!;
    n.phaseTraffic = undefined;
    n.fluid.mass *= level / 3; delete n.fluid.gasVolume;
    return { rack: area(s, 'rack', 'wall') + area(s, 'rack', 'cover'), water: area(s, 'water', 'wall') + area(s, 'water', 'cover') };
  };
  const seen = [3.0, 3.5, 3.9, 4.0, 4.1, 4.2, 5, 8].map(at);
  console.log(`      rack ${seen.map(x => x.rack.toFixed(2)).join(' ')} m2, water ${seen.map(x => x.water.toFixed(1)).join(' ')} m2`);
  assert(seen[0].rack > 2 && seen[0].water === 0, 'with the water low the rack alone is at the bottom');
  assert(seen[7].rack === 0 && seen[7].water > 0.8 * plan, 'with the water high the water alone is');
  for (let i = 1; i < seen.length; i++) assert(seen[i].rack <= seen[i - 1].rack && seen[i].water >= seen[i - 1].water - 0.6, 'one way');
});

test('The concrete heats up, and the rack is cooler for it', () => {
  const sim = pool(0.94), bare = pool(0.94);
  bare.state.thermalConnections = bare.state.thermalConnections.filter(c => !c.enclosure);
  for (const s of [sim, bare]) { heatTop(s.state, 2400); run(s, 60, 0.5); }
  const top = (s: SimulationState): number => rackSections(s, 'pool')!.clad[RACK_SECTIONS - 1].temperature;
  const T = (id: string): number => sim.state.thermalNodes.get(id)!.temperature;
  const layers = Array.from(sim.state.thermalNodes.keys()).filter(id => id.startsWith(poolWallId('pool'))).map(T);
  console.log(`      top section ${top(sim.state).toFixed(0)} K after a minute, ${top(bare.state).toFixed(0)} K without; cover ${T(poolCoverId('pool')).toFixed(0)} K, wall by depth ${layers.map(t => t.toFixed(0)).join(' ')} K`);
  assert(top(sim.state) < top(bare.state) - 50, 'radiating should cool it');
  assert(T(poolCoverId('pool')) > 500 && T(poolWallId('pool')) > 500, 'the concrete should be hot at the face');
  assert(layers.every((t, i) => i === 0 || t < layers[i - 1] + 1e-6), 'and colder with depth');
  assert(layers[layers.length - 1] < 375, 'and not yet warm at the back');
});

test('Open to the sky, the rack radiates out of the pool', () => {
  const s = pool(0.94, 0).state;
  heatTop(s, 2600);
  assert(!s.thermalNodes.has(poolCoverId('pool')), 'there should be no cover');
  const cache = makeConvectionNodeProps(s);
  const out = convectionPairHeat(s, s.convectionConnections.find(c => c.id === 'radiation-pool-rack-sky')!, cache);
  assert(out > 1e6 && out < link(s, 'radiation-pool-racks-wall'), `${out} W to the sky`);
  const sim = pool(0.94, 0);
  run(sim, 20, 0.5);
});

test('Cold concrete over a boiling pool takes the steam\'s heat until it is as hot', () => {
  const sim = pool(5);
  for (const n of sim.state.thermalNodes.values()) if (n.id.startsWith(poolWallId('pool')) || n.id.startsWith('pool-cover')) n.temperature = 318;
  run(sim, 120, 0.5);
  const T = sim.state.thermalNodes.get(poolCoverId('pool'))!.temperature;
  assert(T > 350 && T < 376, `cover face at ${T.toFixed(0)} K under ${sim.state.flowNodes.get('pool')!.fluid.temperature.toFixed(0)} K steam`);
});

test('Hot concrete is not taken for the metal that holds the pool\'s pressure', () => {
  const sim = pool(0.94);
  for (const n of sim.state.thermalNodes.values()) if (n.id.startsWith(poolWallId('pool')) || n.id.startsWith('pool-cover')) n.temperature = 1400;
  run(sim, 5, 0.5);
  const b = sim.state.burstStates!.get('pool')!, gas = sim.state.flowNodes.get('pool')!.fluid.temperature;
  assert(b.wallTemperature! < gas + 5 && (b.hotStrengthFactor ?? 1) === 1, `holds pressure as metal at ${b.wallTemperature} K, strength ${b.hotStrengthFactor}`);
});

report('pool enclosure');
