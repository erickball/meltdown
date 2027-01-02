/**
 * A building's exhaust fan, filters and stack (src/simulation/building-exhaust.ts).
 *
 *   npx tsx scripts/test-building-exhaust.ts
 */
import { test, assert, report, run } from './lib/sim-harness';
import { leakFigures, leakId, type Sealing } from '../src/simulation/building-leakage';
import { DESIGN_VACUUM, exhaustDesign, fansOf, vacuumHeld } from '../src/simulation/building-exhaust';
import { estimateComponentCost } from '../src/construction/cost-estimation';
import { buildingRatingForWall, buildingSpecOf } from '../src/simulation/wall-sizing';
import { loadSpecFor } from '../src/simulation/electrical-rules';
import { AEROSOL_MOL_PER_KG } from '../src/simulation/aerosol';
import { GAS_PROPERTIES } from '../src/simulation/gas-properties';
import { readReleaseLog } from '../src/simulation/release-log';
import { serializeSimulationState, deserializeSimulationState } from '../src/simulation/serialization';
import {
  addStandardOperators, applyLivePlantEdit, createSimulationFromPlant, RK45Solver, setSimulationRandomSeed,
} from '../src/simulation';
import type { PlantComponent, PlantState } from '../src/types';

const shape = { shape: 'cylinder' as const, diameter: 36, height: 45, steelFraction: 0.05, steelForm: 'rebar' as const };
const rating = buildingRatingForWall(buildingSpecOf(shape), 1.2);
const needs = leakFigures({ ...shape, sealing: 'confinement' }, 5).fanFlow;

function hall(extra: Record<string, unknown> = {}, bar = 1.01, sealing: Sealing = 'confinement', plantExtra: object = {}) {
  const b = {
    id: 'hall', type: 'building', label: 'Hall', position: { x: 0, y: 0 }, rotation: 0, elevation: 0,
    ...shape, wallThickness: 1.2, pressureRating: rating, fillLevel: 0, ports: [], sealing,
    fluid: { temperature: 293, pressure: bar * 1e5, phase: 'vapor', quality: 1, flowRate: 0 },
    initialNcg: { N2: 0.78 * bar, O2: 0.21 * bar }, ...extra,
  } as unknown as PlantComponent;
  const plant = {
    components: new Map([['hall', b]]), connections: [], consequences: { enabled: true },
    ambient: { temperature: 293.15, windSpeed: 0 }, ...plantExtra,
  } as unknown as PlantState;
  setSimulationRandomSeed(0);
  const solver = new RK45Solver({});
  addStandardOperators(solver);
  return { state: createSimulationFromPlant(plant), solver, plant };
}
type Sim = ReturnType<typeof hall>;
const room = (s: Sim, id = 'hall') => s.state.flowNodes.get(id)!;
const line = (s: Sim, id: string) => s.state.flowConnections.find(c => c.id === id)!;
const duct = (s: Sim) => line(s, 'flow-hall-fan');
/** Below the air outside at the height of its floor, Pa. */
const vacuum = (s: Sim, id = 'hall') => 101325 - 1.2 * 9.81 * room(s, id).elevation - room(s, id).fluid.pressure;
const between = (x: number, lo: number, hi: number, what: string) => assert(x >= lo && x <= hi, `${what}: ${x}, not ${lo} to ${hi}`);

test('a fan of the size the dialog asks for holds the design vacuum, and a bigger one more', () => {
  between(vacuumHeld({ fanFlow: needs }, needs), DESIGN_VACUUM * 0.999, DESIGN_VACUUM * 1.001, 'said');
  for (const times of [1, 2]) {
    const fanFlow = needs * times, said = vacuumHeld({ fanFlow }, needs);
    const s = hall({ fanFlow });
    run(s, 900, 1);
    const inward = -line(s, leakId('hall')).massFlowRate;
    console.log(`    ${fanFlow.toFixed(2)} m3/s: ${vacuum(s).toFixed(0)} Pa, ${said.toFixed(0)} said; ${inward.toFixed(3)} kg/s in through the walls`);
    between(vacuum(s) / said, 0.9, 1.1, 'held over said');
    assert(inward > 0, 'it leaks outward');
    between(duct(s).massFlowRate / inward, 0.95, 1.05, 'out of the stack over in through the walls');
  }
});

test('it takes the release: noble gas up the stack, aerosol into the filters, nothing by the walls', () => {
  const s = hall({ fanFlow: 2 * needs });
  run(s, 600, 1);
  room(s).fluid.ncg = { ...room(s).fluid.ncg!, Xe: 10, Cs: 10, AeroN: 10 * GAS_PROPERTIES.Cs.molecularWeight * AEROSOL_MOL_PER_KG };
  s.state.environmentalRelease = undefined;
  run(s, 1800, 1);
  const out = s.state.environmentalRelease!, held = room(s);
  const drawn = out.Xe / 10;
  between(drawn, 0.02, 0.2, 'xenon drawn out');
  // Some of the aerosol settled first, so a little less than 1% of the xenon's share
  between(out.Cs / 10 / drawn, 0.008, 0.0101, 'caesium let by, over xenon');
  between((held.fluid.ncg!.Cs + held.deposited!.Cs + out.Cs) / 10, 0.9999, 1.0001, 'caesium accounted for');
  const log = readReleaseLog(s.state)!.segments.filter(x => x.xe > 0);
  const stack = log.filter(x => x.path === 'flow-hall-fan').reduce((a, x) => a + x.xe, 0);
  between(stack / out.Xe, 0.999, 1.001, 'xenon by the stack');
  assert(log.every(x => x.path !== 'flow-hall-fan' || x.height === 60), 'not let go at the top of the stack');
  between(log.reduce((a, x) => a + x.aerosol, 0) / out.Cs, 0.999, 1.001, 'logged');
});

test('without power the vacuum goes', () => {
  const s = hall({ fanFlow: 2 * needs }, 1.01, 'confinement', { electrical: { enabled: true } });
  assert(s.state.electrical!.loads['hall'].kind === 'fan', 'the fan is no load');
  run(s, 60, 1);
  assert(fansOf(s.state, 'hall')[0].effectiveSpeed === 0, 'it turns with nothing feeding it');
  const w = hall({ fanFlow: 2 * needs });
  run(w, 600, 1);
  const before = vacuum(w);
  fansOf(w.state, 'hall')[0].powered = false;
  run(w, 900, 1);
  assert(Math.abs(vacuum(w)) < before / 20, `${before} Pa before, ${vacuum(w)} after`);
  const load = loadSpecFor({ type: 'building', fanFlow: 2 }, new Map())!, d = exhaustDesign({ fanFlow: 2 })!;
  between(load.ratedW / (2 * d.total / 0.7 / 0.95), 0.999, 1.001, 'motor, W');
  assert(loadSpecFor({ type: 'building' }, new Map()) === null, 'a building with no fan wants power');
});

test('stopped, it still vents through the filters; and nothing comes back down', () => {
  const s = hall({ fanFlow: needs, fanRunning: false }, 1.05, 'containment');
  run(s, 60, 0.5);
  assert(duct(s).massFlowRate > 0, 'shut');
  assert(duct(s).exhaust!.filter!.burst === false, 'burst at 5 kPa');
  const low = hall({ fanFlow: needs, fanRunning: false }, 0.95, 'containment');
  run(low, 60, 0.5);
  assert(duct(low).massFlowRate === 0, `${duct(low).massFlowRate} kg/s back down the stack`);
});

test('a blowdown bursts the filters, for good, through saving and edits', () => {
  const s = hall({ fanFlow: needs }, 1.6, 'containment');
  run(s, 20, 0.5);
  assert(duct(s).exhaust!.filter!.burst, 'held 60 kPa');
  assert(duct(s).resistanceCoeff > 0 && duct(s).resistanceCoeff < 5, `form loss ${duct(s).resistanceCoeff}`);
  const back = deserializeSimulationState(JSON.parse(JSON.stringify(serializeSimulationState(s.state))));
  assert(back.flowConnections.find(c => c.exhaust)!.exhaust!.filter!.burst, 'lost in saving');
  fansOf(s.state, 'hall')[0].running = false;
  const now = applyLivePlantEdit(s.state, s.plant, () => {
    s.plant.components.set('shed', { ...s.plant.components.get('hall')!, id: 'shed', position: { x: 90, y: 0 } });
  }).state;
  assert(now.flowConnections.find(c => c.id === 'flow-hall-fan')!.exhaust!.filter!.burst, 'mended by the edit');
  assert(!fansOf(now, 'hall')[0].running, 'started by the edit');
  assert(!now.flowConnections.find(c => c.id === 'flow-shed-fan')!.exhaust!.filter!.burst, 'the new one came burst');
});

test('floors share one fan, and all come under vacuum', () => {
  const s = hall({ fanFlow: 2 * needs, elevation: -10, floors: [-1, 20], floorThickness: [0.5, 0.5] });
  const fans = fansOf(s.state, 'hall');
  assert(fans.map(f => f.id).join() === 'hall-r2-fan,hall-r3-fan', fans.map(f => f.id).join());
  between(fans.reduce((a, f) => a + f.ratedFlow, 0) / (2 * needs * 1.2), 0.999, 1.001, 'flow, all told');
  run(s, 900, 1);
  for (const id of ['hall-r2', 'hall-r3']) assert(vacuum(s, id) > 30, `${id}: ${vacuum(s, id)} Pa`);
});

test('it costs money, filters most', () => {
  const cost = (x: object) => estimateComponentCost('building', { ...shape, pressureRating: 5, sealing: 'confinement', ...x }).total;
  const none = cost({}), bare = cost({ fanFlow: 2, fanFiltered: false, stackHeight: 60 }), full = cost({ fanFlow: 2, fanFiltered: true, stackHeight: 60 });
  assert(none < bare && bare < full, `${none}, ${bare}, ${full}`);
  console.log(`    2 m3/s: $${((full - none) / 1e6).toFixed(2)}M, ${((bare - none) / 1e6).toFixed(2)} of it without filters`);
});

report('building exhaust');
