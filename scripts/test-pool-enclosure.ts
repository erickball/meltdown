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
import { BurstCheckOperator } from '../src/simulation/operators/burst-operator';
import { dropPoolCover, poolCoverFallen } from '../src/simulation/pool-structure';
import { captureResumeSnapshot, transplantSimulationState } from '../src/simulation/resume';
import { createSimulationFromPlant } from '../src/simulation';
import type { PlantState } from '../src/types';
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

// --- the cover falling in ---------------------------------------------------
const op = new BurstCheckOperator();
const cover = (s: SimulationState) => s.burstStates!.get('pool')!.neighbourFaces![0];
const heatCover = (s: SimulationState, K: number): void => {
  for (const n of s.thermalNodes.values()) if (n.id.startsWith(poolCoverId('pool'))) n.temperature = K;
};
/** One check of the cover at `K` throughout, `dt` s long. */
const checkedAt = (s: SimulationState, K: number, dt = 0.1): SimulationState => {
  heatCover(s, K);
  return op.applyConstraints(s, dt);
};

test('The cover holds itself up cold and hot, until its steel is too hot', () => {
  const s = pool(0.94).state, f = cover(s);
  console.log(`      weighs ${(f.ownWeight / 1e3).toFixed(1)} kPa, carries ${(f.threshold / 1e3).toFixed(0)} kPa cold, steel ${(f.bars!.depth * 1000).toFixed(0)} mm in`);
  assert(f.threshold > 5 * f.ownWeight && f.neighbourNodeId === 'atmosphere', JSON.stringify(f));
  assert(!cover(checkedAt(s, 300)).failed && !cover(checkedAt(s, 1000)).failed, 'it should hold at 300 K and 1000 K');
  const gone = checkedAt(s, 1250);
  assert(cover(gone).failed === true && cover(gone).failure?.towardNeighbour === false, 'at 1250 K it should fall, and down');
  assert(!cover(s).failed, 'the state it was tried on keeps its cover');
  assert(gone.pendingEvents!.some(e => /COVER FELL IN/.test(e.message)), 'and it is said');
});

test('Its steel is judged where it is, not at the face', () => {
  const s = pool(0.94).state;
  heatCover(s, 700);
  s.thermalNodes.get(poolCoverId('pool'))!.temperature = 1500;
  assert(!cover(op.applyConstraints(s, 0.1)).failed, 'a skin at 1500 K over steel at 700 K should not bring it down');
});

test('Steel that can carry it for a while stretches until it parts', () => {
  let s = pool(0.94).state, t = 0;
  while (!cover(s).failed && t < 20 * 3600) { s = checkedAt(s, 1090, 60); s.time += 60; t += 60; }
  console.log(`      at ${1090 - 273} C it holds for ${(t / 60).toFixed(0)} min`);
  assert(t > 600 && t < 3 * 3600, `${t} s`);
});

test('Fallen in, it opens the pool and lies on the rack with its heat', () => {
  const s = pool(0.94).state;
  heatTop(s, 2300);
  const mass = (q: SimulationState) => Array.from(q.thermalNodes.values()).filter(n => n.id.startsWith('pool-cover')).reduce((m, n) => m + n.mass, 0);
  const before = link(s, 'radiation-pool-racks-wall') + link(s, 'radiation-pool-racks-cover');
  const gone = checkedAt(s, 1250), cache = makeConvectionNodeProps(gone);
  const conn = gone.flowConnections.find(c => c.id === 'slab-pool-atmosphere')!;
  assert(!!conn && conn.flowArea === 25, 'a hole the size of the pool');
  assert(mass(gone) === mass(s), 'none of it is lost');
  assert(!gone.convectionConnections.some(c => c.id === 'convection-pool-cover-outer'), 'nothing is left up there to warm the air');
  const e = gone.thermalConnections.find(c => c.id === 'radiation-pool-racks-rubble')!.enclosure!;
  const x = (from: PoolEnclosure['from'], to: PoolEnclosure['to']) => enclosureArea(gone, { ...e, from, to });
  for (const [a, b] of [['rack', 'rubble'], ['rack', 'wall'], ['rack', 'cover'], ['rubble', 'wall'], ['rubble', 'cover'], ['wall', 'cover']] as const) {
    assert(x(a, b) > 0 && Math.abs(x(a, b) - x(b, a)) < 1e-9, `${a}-${b}: ${x(a, b)} and ${x(b, a)} m2`);
  }
  const sky = ['rack', 'wall', 'rubble'].map(b => convectionPairHeat(gone, gone.convectionConnections.find(c => c.id === `radiation-pool-${b}-sky`)!, cache));
  const total = link(gone, 'radiation-pool-racks-rubble') + link(gone, 'radiation-pool-racks-wall') + sky[0];
  console.log(`      off the rack ${(before / 1e6).toFixed(1)} MW before, ${(total / 1e6).toFixed(1)} after; to the sky ${sky.map(q => (q / 1e6).toFixed(2)).join(' ')} MW from rack, walls, pieces`);
  assert(sky.every(q => q > 0) && total > 0.5 * before && total < 1.2 * before, 'the rack still gives off about what it did');
  const again = JSON.stringify(gone.convectionConnections);
  dropPoolCover(gone, 'pool');
  assert(JSON.stringify(gone.convectionConnections) === again, 'it falls only once');
});

test('Air and hot gas trade through the hole as Epstein measured', () => {
  const conn = checkedAt(pool(0.94).state, 1250).flowConnections.find(c => c.id === 'slab-pool-atmosphere')!;
  const D = Math.sqrt(4 * 25 / Math.PI), law = conn.breakDischargeCoeff! / 3 * 25 * Math.sqrt(conn.fromOpeningHeight!);
  assert(Math.abs(law / (0.055 * D ** 2.5) - 1) < 1e-9, `${law} against ${0.055 * D ** 2.5}`);
});

test('A cover that has fallen in stays down when the plant is built on', () => {
  const p = JSON.parse(fs.readFileSync(LEVEL, 'utf8'));
  delete p.scenario;
  const plant = { ...p, components: new Map(p.components) } as PlantState;
  const live = checkedAt(createSimulationFromPlant(plant), 1250);
  const snap = captureResumeSnapshot(live, plant);
  const fresh = createSimulationFromPlant(plant);
  transplantSimulationState(fresh, snap, plant);
  const ids = (s: SimulationState) => [...s.convectionConnections, ...s.thermalConnections, ...s.flowConnections].map(c => c.id).sort().join();
  assert(poolCoverFallen(fresh, 'pool') && ids(fresh) === ids(live), 'the rebuilt pool should be open, its links those of the live one');
});

report('pool enclosure');
