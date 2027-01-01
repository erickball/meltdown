/**
 * Wind blowing through buildings (src/simulation/building-leakage.ts).
 *
 *   npx tsx scripts/test-building-wind.ts
 */
import { test, assert, report, run } from './lib/sim-harness';
import { FACES, leakFigures, leakId, SEALING, shellAreas, windPressureAt, type Sealing } from '../src/simulation/building-leakage';
import { readReleaseLog } from '../src/simulation/release-log';
import { buildingRatingForWall, buildingSpecOf } from '../src/simulation/wall-sizing';
import {
  addStandardOperators, applyLivePlantEdit, createSimulationFromPlant, RK45Solver, setSimulationRandomSeed,
} from '../src/simulation';
import type { PlantComponent, PlantState } from '../src/types';

const shape = { shape: 'rectangle' as const, width: 40, length: 40, height: 40, steelFraction: 0.05, steelForm: 'rebar' as const };
const rating = buildingRatingForWall(buildingSpecOf(shape), 1.2);
const needs = leakFigures({ ...shape, sealing: 'confinement' }, rating).fanFlow;

function hall(windSpeed: number, sealing: Sealing = 'confinement', extra: Record<string, unknown> = {}) {
  const b = {
    id: 'hall', type: 'building', label: 'Hall', position: { x: 0, y: 0 }, rotation: 0, elevation: 0,
    ...shape, wallThickness: 1.2, pressureRating: rating, fillLevel: 0, ports: [], sealing,
    fluid: { temperature: 293.15, pressure: 101080, phase: 'vapor', quality: 1, flowRate: 0 },
    initialNcg: { N2: 0.788, O2: 0.21 }, ...extra,
  } as unknown as PlantComponent;
  const plant = {
    components: new Map([['hall', b]]), connections: [], consequences: { enabled: true },
    ambient: { temperature: 293.15, windSpeed },
  } as unknown as PlantState;
  setSimulationRandomSeed(0);
  const solver = new RK45Solver({});
  addStandardOperators(solver);
  return { state: createSimulationFromPlant(plant), solver, plant };
}
type Sim = ReturnType<typeof hall>;
const leaks = (s: Sim) => s.state.flowConnections.filter(c => c.leak);
const outward = (s: Sim) => leaks(s).reduce((a, c) => a + Math.max(0, c.massFlowRate), 0);
const inward = (s: Sim) => leaks(s).reduce((a, c) => a + Math.max(0, -c.massFlowRate), 0);
const between = (x: number, lo: number, hi: number, what: string) => assert(x >= lo && x <= hi, `${what}: ${x}, not ${lo} to ${hi}`);

/** By hand: the air through a box in a wind, at the inside pressure that balances it. kg/s. */
function throughFlow(windSpeed: number, sealing: Sealing): number {
  const { perimeter, roof } = shellAreas(shape), q = windPressureAt(shape.height, windSpeed);
  const parts = [...FACES.rectangle.walls.map(f => ({ a: perimeter * shape.height * f.share, cp: f.cp })), { a: roof, cp: FACES.rectangle.roof }];
  const flow = (p: number, sign: number) => parts.reduce((s, f) => {
    const dp = sign * (f.cp * q - p);
    return s + (dp > 0 ? 0.62 * f.a * SEALING[sealing].opening * Math.sqrt(2 * 1.2 * dp) : 0);
  }, 0);
  let lo = -q, hi = q;
  for (let i = 0; i < 60; i++) { const m = (lo + hi) / 2; if (flow(m, 1) > flow(m, -1)) lo = m; else hi = m; }
  return flow(lo, 1);
}

test('wind blows in at the front and out at the sides and roof, as much as a hand balance says', () => {
  for (const wind of [5, 15]) {
    const s = hall(wind, 'sealed'), said = throughFlow(wind, 'sealed');
    run(s, 300, 1);
    console.log(`    ${wind} m/s: ${inward(s).toFixed(3)} kg/s in, ${outward(s).toFixed(3)} out, ${said.toFixed(3)} by hand`);
    between(inward(s) / said, 0.93, 1.07, 'in over the hand figure');
    between(outward(s) / inward(s), 0.98, 1.02, 'out over in');
    // (The back is sucked at less than the inside ends up at, so it draws in too)
    for (const c of leaks(s)) assert((c.massFlowRate < 0) === ['windward', 'lee'].includes(c.leak!.face!), `${c.id} runs the wrong way: ${c.massFlowRate}`);
  }
});

test('calm is one opening a room, and the wind shares out the same area', () => {
  const calm = leaks(hall(0)), windy = leaks(hall(5));
  assert(calm.length === 1 && calm[0].id === leakId('hall') && calm[0].windPressure === undefined, 'calm changed');
  assert(windy.length === 4, `${windy.length} faces`);
  between(windy.reduce((a, c) => a + c.flowArea, 0) / calm[0].flowArea, 0.9999, 1.0001, 'area');
});

test('the design vacuum holds a building against a fair wind and not a gale', () => {
  const run1 = (wind: number, fanFlow: number) => { const s = hall(wind, 'confinement', { fanFlow }); run(s, 600, 1); return outward(s); };
  assert(run1(5, needs) === 0, 'leaks out in 5 m/s');
  assert(run1(20, needs) > 0, 'nothing out in 20 m/s');
  assert(run1(20, 3 * needs) === 0, 'a fan three times the size does not beat 20 m/s either');
});

test('no wind inside another building', () => {
  const s = hall(10);
  s.plant.components.set('inner', {
    ...s.plant.components.get('hall')!, id: 'inner', width: 20, length: 20, height: 20, containedBy: 'hall',
    pressureRating: buildingRatingForWall(buildingSpecOf({ ...shape, width: 20, length: 20, height: 20 }), 1.2),
  } as PlantComponent);
  const state = createSimulationFromPlant(s.plant);
  const inner = state.flowConnections.filter(c => c.leak?.buildingId === 'inner');
  assert(inner.length === 1 && inner[0].windPressure === undefined, inner.map(c => c.id).join());
});

test('the wind can get up in the middle of a run: damage stays, and the release log goes on', () => {
  const s = hall(0);
  const room = s.state.flowNodes.get('hall')!;
  room.fluid.pressure = 1.2e5;
  room.fluid.ncg = { ...room.fluid.ncg!, N2: room.fluid.ncg!.N2 * 1.2, Xe: 10 };
  run(s, 60, 0.5);
  const c = leaks(s)[0];
  c.leak = { ...c.leak!, sealDamage: 2, worstLoad: 0.7 };
  const before = s.state.environmentalRelease!.Xe;
  assert(before > 0, 'nothing out yet');
  s.state = applyLivePlantEdit(s.state, s.plant, () => { s.plant.ambient = { temperature: 293.15, windSpeed: 10 }; }).state;
  assert(leaks(s).length === 4, 'no faces');
  for (const l of leaks(s)) assert(l.leak!.sealDamage === 2 && l.leak!.worstLoad === 0.7, `${l.id} mended`);
  run(s, 700, 1);   // past the end of a bin
  const log = readReleaseLog(s.state)!.segments;
  between(log.reduce((a, x) => a + x.xe, 0) / s.state.environmentalRelease!.Xe, 0.9999, 1.0001, 'logged over released');
  assert(log.some(x => x.path === leakId('hall')) && log.some(x => x.path === leakId('hall', 'lee')), 'both openings');
});

report('building wind');
