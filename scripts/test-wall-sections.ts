/**
 * The steel round a core of rods, in sections one above the other (wall-sections.ts).
 *
 *   npx tsx scripts/test-wall-sections.ts
 */
import { buildSimFromFile, test, assert, assertBetween, report } from './lib/sim-harness';
import { BurstCheckOperator } from '../src/simulation/operators/burst-operator';
import { conductionConductance } from '../src/simulation/operators/rate-operators';
import { adoptUndividedWalls, wallCuts } from '../src/simulation/wall-sections';
import { createFluidState } from '../src/simulation/operators/heat-transfer';
import type { SimulationState } from '../src/simulation/types';

const pwr = (): SimulationState => buildSimFromFile('src/presets/pwr.json').state;
const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);

test('the sections add up to the wall', () => {
  const s = pwr(), nodes = [...s.thermalNodes.values()].filter(n => n.id.startsWith('cb-1-wall'));
  assert(nodes.length === 6, `${nodes.length} barrel sections`);
  // 3.1 m bore, 10 m tall, 50 mm of steel
  const A = Math.PI * 31;
  assertBetween(sum(nodes.map(n => n.surfaceArea)), A - 0.01, A + 0.01, 'm2');
  assertBetween(sum(nodes.map(n => n.mass)), 7800 * A * 0.05, 7900 * A * 0.05, 'kg');
  // Inside, the gas that is actually there: the bypass gap beside the bundle,
  // the core's own gas under it and the upper plenum over it
  for (const [side, fluids] of [['', ['cb-1', 'cb-1-gap']], ['-outer', ['rv-1']]] as const) {
    const faces = s.convectionConnections.filter(c => c.id.startsWith(`convection-cb-1-wall${side}`) && fluids.includes(c.flowNodeId as never));
    assertBetween(sum(faces.map(c => c.surfaceArea)), A - 0.01, A + 0.01, `m2 wetted by ${fluids.join(' and ')}`);
  }
  // and the gap covers the bundle's height, no more
  const H = s.thermalNodes.get('cb-1-fuel')!.rodBundle!.height;
  const gap = s.convectionConnections.filter(c => c.id.startsWith('convection-cb-1-wall') && c.flowNodeId === 'cb-1-gap');
  assertBetween(sum(gap.map(c => c.surfaceArea)) / A, H / 10 - 1e-6, H / 10 + 1e-6, 'of the barrel looks into the bypass gap');
  const rv = s.burstStates!.get('rv-1')!.wallSections!;
  assert(rv[0].bottom === 0 && Math.abs(rv[rv.length - 1].top - 12) < 1e-9 && rv.every((x, i) => i === 0 || x.bottom === rv[i - 1].top), 'the vessel from floor to roof');
  assert(rv[0].alsoNodeId === 'rv-1-lowerhead', 'the lower head goes with the lowest');
});

test('a wall as short as its core is cut only beside it', () => {
  const { at, main } = wallCuts(3, 0, 4);
  assert(JSON.stringify(at) === '[0,1,2,3]' && main === 1, JSON.stringify({ at, main }));
});

test('rods radiate to the barrel and it to the vessel, where no water is in the way', () => {
  const s = pwr();
  const heat = (from: string, to: string, Ta: number, Tb: number): number => sum(s.thermalConnections
    .filter(c => c.radiationCoeff && c.fromNodeId.startsWith(from) && c.toNodeId.startsWith(to))
    .map(c => conductionConductance(s, c, { ...s.thermalNodes.get(c.fromNodeId)!, temperature: Ta }, { ...s.thermalNodes.get(c.toNodeId)!, temperature: Tb }) * (Ta - Tb)));
  assert(heat('cb-1-clad', 'cb-1-baffle', 2000, 1000) === 0 && heat('cb-1-baffle', 'cb-1-wall', 1000, 500) === 0 &&
    heat('cb-1-wall', 'rv-1-wall', 1000, 500) === 0, 'under water');
  for (const id of ['cb-1', 'cb-1-gap', 'rv-1']) {
    const n = s.flowNodes.get(id)!;
    n.fluid = createFluidState(800, 5e5, 'vapor', 1, n.volume);
  }
  // Nearly all the way out is from row to row: 8 pi H p / (2/e - 1) = 0.82 m2 for a 13.4 mm pitch and 3.66 m
  const area = (from: string, to: string, Ta: number, Tb: number) => heat(from, to, Ta, Tb) / 5.67e-8 / (Ta ** 4 - Tb ** 4);
  const rods = area('cb-1-clad', 'cb-1-baffle', 2000, 1000);
  assertBetween(rods, 0.76, 0.84, 'm2 of the rods');
  // The plates then see the barrel across 53 mm of gap, so the rows of rods are
  // nearly the whole resistance from the fuel to the steel
  const plates = area('cb-1-baffle', 'cb-1-wall', 1000, 500);
  assertBetween(plates, 15, 25, 'm2 of the baffle');
  assertBetween(1 / (1 / rods + 1 / plates), 0.74, 0.83, 'm2 of the two in series');
  // 10 m of 3.2 m barrel, both of emissivity 0.8 and 4 m of vessel round it
  assertBetween(heat('cb-1-wall', 'rv-1-wall', 1000, 500) / 5.67e-8 / (1000 ** 4 - 500 ** 4), 60, 75, 'm2 of the barrel');
});

/** One vessel section held at `T` K with the rest at 600 K, in steam at `bar`, until it lets go and for `after` s more. */
function rupture(T: number, bar: number, after: number, hot = 'rv-1-wall'): SimulationState {
  let s = pwr();
  const n = s.flowNodes.get('rv-1')!;
  n.fluid = createFluidState(650, bar * 1e5, 'vapor', 1, n.volume);
  for (const w of s.thermalNodes.values()) if (w.id.startsWith('rv-1-')) w.temperature = w.id === hot ? T : 600;
  const op = new BurstCheckOperator();
  for (let i = 0; i < 20000 && !s.burstStates!.get('rv-1')!.isBurst; i++) s = op.applyConstraints(s, 10);
  const wall = s.burstStates!.get('rv-1')!;
  assert(wall.isBurst && wall.isCreepRupture === true, `the vessel did not creep open: ${wall.isBurst ? 'it burst' : 'it held'}`);
  for (let t = 0; t < after; t += 5e-5) s = op.applyConstraints(s, 5e-5);
  return s;
}

test('the hot section creeps, and the tear stops where the steel is cold', () => {
  const s = rupture(880, 150, 0.1), wall = s.burstStates!.get('rv-1')!, sections = wall.wallSections!;
  const { bottom, top } = sections[2];
  assert(wall.failedSection === 2, `section ${wall.failedSection} went`);
  assert((sections[0].creepDamage ?? 0) < 1e-3, `cold steel crept ${sections[0].creepDamage}`);
  assertBetween(wall.tearStart!, bottom - 0.1, bottom + 0.01, 'm, the foot of the tear');
  assertBetween(wall.tearEnd!, top - 0.01, top + 0.1, 'm, its head');
  const hole = s.flowConnections.find(c => c.id === 'break-rv-1')!;
  assertBetween(hole.fromElevation!, bottom, top, 'm up');
  assertBetween(hole.fromOpeningHeight!, 0.9 * (top - bottom), 1.1 * (top - bottom), 'm tall');
});

test('under twice the pressure it runs on through the cold steel', () => {
  const wall = rupture(790, 300, 0.1).burstStates!.get('rv-1')!;
  assert(wall.tearStart === 0 && wall.tearEnd! > 11.9, `torn from ${wall.tearStart} to ${wall.tearEnd} m`);
});

test('a run saved with the wall in one piece goes on in sections', () => {
  const fresh = pwr(), saved = pwr();
  const wall = saved.burstStates!.get('cb-1')!;
  delete wall.wallSections;
  wall.creepDamage = 0.4;
  const whole = { ...saved.thermalNodes.get('cb-1-wall')!, temperature: 900, mass: 38e3 };
  for (const id of [...saved.thermalNodes.keys()]) if (id.startsWith('cb-1-wall')) saved.thermalNodes.delete(id);
  saved.thermalNodes.set(whole.id, whole);
  adoptUndividedWalls(fresh, saved);
  const parts = [...saved.thermalNodes.values()].filter(n => n.id.startsWith('cb-1-wall'));
  assert(parts.length === 6 && parts.every(n => n.temperature === 900), `${parts.length} sections`);
  assertBetween(sum(parts.map(n => n.mass)), 37e3, 39e3, 'kg');
  assert(wall.wallSections!.every(x => x.creepDamage === 0.4), 'its creep');
});

report('wall section');
