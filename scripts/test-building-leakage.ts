/**
 * Buildings leak (src/simulation/building-leakage.ts): how much for how they
 * were sealed, how that grows with heat and load, and what a blowout panel does.
 *
 *   npx tsx scripts/test-building-leakage.ts
 */
import { test, assert, report, run } from './lib/sim-harness';
import {
  tearOpening, wallStretch, BuildingLeakOperator, leakArea, leakFigures, leakId, sealDamageRate, sealsLost, SEALING, shellAreas, ventId, type Sealing,
} from '../src/simulation/building-leakage';
import { estimateBuildingCost } from '../src/construction/cost-estimation';
import { createZeroRates } from '../src/simulation/rk45-solver';
import { emptyGasComposition } from '../src/simulation/gas-properties';
import { REBAR_YIELD_SHARE, buildingBurstPressure, buildingRatingForWall, buildingRings, buildingSpecOf, roundBuildingCollapse, buildingWalls } from '../src/simulation/wall-sizing';
import { deserializePlantDesign, serializeSimulationState, deserializeSimulationState } from '../src/simulation/serialization';
import {
  addStandardOperators, applyLivePlantEdit, createSimulationFromPlant, RK45Solver, setSimulationRandomSeed,
} from '../src/simulation';
import type { PlantComponent, PlantState } from '../src/types';

const DAY = 86400;
const shape = { shape: 'cylinder' as const, diameter: 36, height: 45, steelFraction: 0.05, steelForm: 'rebar' as const, nqa1: true };
const wallThickness = 1.2;
const rating = buildingRatingForWall(buildingSpecOf(shape), wallThickness);

function hall(sealing: Sealing, bar: number, temperature = 300, extra: Record<string, unknown> = {}) {
  const b = {
    id: 'hall', type: 'building', label: 'Hall', position: { x: 0, y: 0 }, rotation: 0, elevation: 0,
    ...shape, wallThickness, pressureRating: rating, fillLevel: 0, ports: [], sealing,
    fluid: { temperature, pressure: bar * 1e5, phase: 'vapor', quality: 1, flowRate: 0 },
    initialNcg: { N2: 0.78 * bar, O2: 0.21 * bar }, ...extra,
  } as unknown as PlantComponent;
  const plant = { components: new Map([['hall', b]]), connections: [], ambient: { temperature: 293.15, windSpeed: 0 } } as unknown as PlantState;
  setSimulationRandomSeed(0);
  const solver = new RK45Solver({});
  addStandardOperators(solver);
  return { state: createSimulationFromPlant(plant), solver, plant };
}
type Sim = ReturnType<typeof hall>;
const inside = (s: Sim) => s.state.flowNodes.get('hall')!;
const leak = (s: Sim) => s.state.flowConnections.find(c => c.id === leakId('hall'))!;
const between = (x: number, lo: number, hi: number, what: string) => assert(x >= lo && x <= hi, `${what}: ${x}, not ${lo} to ${hi}`);

test('a containment at its rating leaks about 0.1% a day, and runs as its dialog says', () => {
  const said = 100 * leakFigures({ ...shape, sealing: 'containment' }, rating).perDayAtRating;
  between(said, 0.05, 0.2, '%/day');
  const s = hall('containment', 1.01325 + rating, 293);
  run(s, 20, 0.5);
  const gas = inside(s).fluid.ncg!;
  const got = 100 * DAY * leak(s).massFlowRate / (inside(s).fluid.mass + gas.N2 * 0.028 + gas.O2 * 0.032);
  between(got / said, 0.9, 1.1, `running, over the ${said} said`);
});

test('an ordinary building holds no pressure', () => {
  const s = hall('ordinary', 1.05);
  run(s, 60, 0.5);
  between(inside(s).fluid.pressure, 1.0e5, 1.015e5, 'Pa');
});

test('a hot ordinary building breathes by draft; a containment hardly does', () => {
  const xenonLeft = (sealing: Sealing) => {
    const s = hall(sealing, 1.01325, 350);
    inside(s).fluid.ncg = { ...inside(s).fluid.ncg!, Xe: 10 };
    run(s, 120, 0.5);
    return s.state.environmentalRelease!.Xe / 10;
  };
  const ordinary = xenonLeft('ordinary'), tight = xenonLeft('containment');
  between(ordinary, 0.005, 0.5, 'share out of the ordinary one');
  assert(tight < ordinary * 1e-3, `${tight} out of the containment`);
});

test('gaskets last through a design accident and not through 345 C', () => {
  assert(sealsLost(DAY * sealDamageRate(423)) < 1e-6, 'gone after a day at 150 C');
  between(sealsLost(3600 * sealDamageRate(615)), 0.49, 0.51, 'share gone after an hour at 615 K');
  assert(sealsLost(3 * 3600 * sealDamageRate(627)) > 0.99, 'still there after hours above every test');
  // The tests' spread: all between 603 and 627 K
  between(sealsLost(3600 * sealDamageRate(603)), 0.05, 0.25, 'share gone at the coolest failure');
});

test('a reinforced wall tears as the 1:6 containment did, and not before its bars yield', () => {
  // That model, 237 m2 and 358 m3 (from memory), ended about 1.75% stretched at 1.0 MPa, losing 5000% a day
  let load = REBAR_YIELD_SHARE;
  while (wallStretch(load) < 0.0155) load += 1e-5;
  const p = 1.0e6 + 101325, rt = 297 * 293;
  between(100 * DAY * 0.62 * 0.685 * 237 * tearOpening(load) * p / Math.sqrt(rt) / (358 * p / rt), 3500, 7000, '%/day (about 5000 measured)');
  assert(tearOpening(0.66) === 0 && tearOpening(0.7) > 0, 'torn before yield, or not after');
  for (let q = 0.67; q < 1.005; q += 0.005) assert(tearOpening(q + 0.005) >= tearOpening(q), `closes at ${q}`);
});

/** Nitrogen let in at a rate that would burst it in `minutes` if nothing got out, for twice as long. */
function pumpedUp(steel: boolean, minutes: number) {
  const s = hall('containment', 1.01325, 293, steel ? { steelForm: 'plate', steelFraction: 1, wallThickness: undefined, pressureRating: 4 } : {});
  const wall = () => s.state.burstStates!.get('hall')!;
  const molPerS = wall().burstPressure * inside(s).volume / (8.314 * 293) / (60 * minutes);
  s.solver.addRateOperator({ name: 'Pump', computeRates: () => {
    const rates = createZeroRates();
    rates.flowNodes.set('hall', { dMass: 0, dEnergy: molPerS * 3.5 * 8.314 * 293, dNcg: { ...emptyGasComposition(), N2: molPerS } });
    return rates;
  } });
  // Until well after the tear has run, if it bursts
  while (s.state.time < 120 * minutes && !(s.state.time > (wall().burstTime ?? Infinity) + 1)) run(s, 2, 2);
  return { wall: wall(), tears: leakArea(leak(s).leak!).tears, hole: wall().currentBreakFraction * inside(s).flowArea };
}

test('pressurized over an hour, concrete leaks enough not to burst; steel splits end to end', () => {
  const concrete = pumpedUp(false, 60), steel = pumpedUp(true, 60);
  assert(!concrete.wall.isBurst, 'the concrete one burst');
  between(concrete.tears, 0.03, 0.3, 'm2 of tears holding it');
  assert(steel.wall.isBurst && steel.tears === 0, `steel: burst ${steel.wall.isBurst}, ${steel.tears} m2 of tears`);
  between((steel.wall.tearEnd! - steel.wall.tearStart!) / shape.height, 0.99, 1.01, 'of its height, split');
  assert(steel.hole > 20, `${steel.hole} m2`);
});

test('pressurized in five minutes, concrete bursts', () => assert(pumpedUp(false, 5).wall.isBurst, 'it held'));

test('a vacuum caves in a steel shell, and not concrete', () => {
  const steel = { steelForm: 'plate', steelFraction: 1, wallThickness: undefined, pressureRating: 4 };
  const holds = (extra: Record<string, unknown>) => hall('containment', 1.01325, 293, extra).state.burstStates!.get('hall')!;
  // The same shell as a tank goes at what the tank formula says: Windenburg and Trilling, 39 mm on 36 x 45 m
  const shell = holds(steel), t = buildingWalls(buildingSpecOf({ ...shape, ...steel }), 4).wall, x = t / 36;
  const byHand = 2.42 * 2e11 * x ** 2.5 / (0.91 ** 0.75 * (45 / 36 - 0.45 * Math.sqrt(x)));
  between(shell.collapsePressure / shell.strengthFactor / byHand, 0.9, 1.1, `of ${byHand} Pa`);
  assert(holds({}).collapsePressure > 5e5, `concrete: ${holds({}).collapsePressure} Pa`);
  // Plate with ever less concrete between comes to the same shell
  between(holds({ ...steel, steelFraction: 0.999 }).collapsePressure / shell.collapsePressure, 0.98, 1.02, 'of it');
  const into = (extra: Record<string, unknown>, bar: number) => { const s = hall('containment', bar, 293, extra); run(s, 2, 0.1); return s.state.burstStates!.get('hall')!; };
  assert(into(steel, 0.7).isCollapse === true && into({}, 0.5).isBurst === false, 'wrong one caved in');
  assert(into(steel, 0.95).isBurst === false, 'the shell caved in at 0.06 bar');
});

test('rings hold a steel shell round until its dome goes, and cost steel', () => {
  const steel = { ...shape, steelForm: 'plate', steelFraction: 1, wallThickness: undefined };
  const shell = (ringSpacing: number, bar = 4, extra: object = {}) => {
    const spec = { ...buildingSpecOf({ ...steel, ringSpacing }), ...extra }, walls = buildingWalls(spec, bar);
    const c = roundBuildingCollapse(spec, walls);
    return { ...c, holds: Math.min(c.elastic, c.yield), walls, rings: buildingRings(spec, walls) };
  };
  const bare = shell(0), wide = shell(15), close = shell(3);
  assert(bare.first === 'wall' && !bare.rings && wide.holds > 2.5 * bare.holds, `${bare.holds} Pa bare, ${wide.holds} with two rings`);
  // A sphere of the dome's radius and thickness, at about a fifth of what a perfect one holds
  assert(close.first === 'dome', `the ${close.first} went`);
  between(close.holds / (2 * 2e11 * (close.walls.roof / 18) ** 2 / Math.sqrt(3 * 0.91)), 0.15, 0.25, 'of a perfect sphere');
  // A room with a floor over it has no dome, and the rings are then good for an atmosphere
  between(shell(3, 4, { internalFaces: ['roof'] }).holds, 101000, 102000, 'Pa');
  const r = close.rings!;
  assert(r.count === 14 && Math.abs(r.bay - 3) < 1e-9, `${r.count} rings ${r.bay} m apart`);
  // Each alone, as a free ring: 24 E I / D^3 over its share of the wall
  between(24 * 2e11 * r.thickness * r.depth ** 3 / 3 / 36 ** 3 / r.bay, 100000, 103000, 'Pa held round by a ring');
  between(r.volume / close.walls.steelVolume, 0.05, 0.4, 'of the shell, more steel');
  const held = (ringSpacing: number) => { const s = hall('containment', 0.7, 293, { ...steel, pressureRating: 4, ringSpacing }); run(s, 2, 0.1); return !s.state.burstStates!.get('hall')!.isBurst; };
  assert(held(3) && !held(0), 'rings made no difference in the plant');
  assert(buildingRings(buildingSpecOf({ ...shape, ringSpacing: 3 }), buildingWalls(buildingSpecOf(shape), 4)) === undefined, 'rings on concrete');
});

test('a wall saved before the steel form keeps its thickness and its strength', () => {
  const old = { ...shape, steelForm: undefined, type: 'building', label: 'Old', wallThickness: 1.2, pressureRating: 4 };
  const plant = (b: object) => deserializePlantDesign({ components: [['old', b]], connections: [] }).components.get('old') as unknown as typeof old;
  const now = plant(old), strength = (b: typeof old) => buildingBurstPressure(buildingSpecOf(b), buildingWalls(buildingSpecOf(b), 4), 1);
  assert(now.wallThickness === 1.2 && now.pressureRating === 4, `${now.wallThickness} m, ${now.pressureRating} bar`);
  between(buildingWalls(buildingSpecOf(now), 4).wall, 1.199, 1.201, 'm that runs');
  between(strength(now) / strength(old), 0.999, 1.001, 'of its strength');
  // Too thin even as solid bar: as thick as it must be
  const thin = plant({ ...old, wallThickness: 0.01 });
  between(thin.wallThickness, 0.8, 0.95, 'm');
});

test('running, tears and ruined seals stay after the load has gone', () => {
  const s = hall('containment', 2);
  const wall = s.state.burstStates!.get('hall')!, op = new BuildingLeakOperator();
  const fluid = inside(s).fluid, was = leak(s).flowArea;
  fluid.pressure = 101325 + 0.8 * wall.burstPressure;
  fluid.temperature = 640;
  const loaded = op.applyConstraints(s.state, 7200);
  const c = loaded.flowConnections.find(x => x.leak)!, parts = leakArea(c.leak!);
  assert(parts.tears > 10 * was && parts.seals > 10 * was, `tears ${parts.tears}, seals ${parts.seals}, built ${was}`);
  assert(leak(s).flowArea === was && leak(s).leak!.sealDamage === 0, 'the state before it was changed too');
  Object.assign(loaded.flowNodes.get('hall')!.fluid, { pressure: 101325, temperature: 300 });
  const after = op.applyConstraints(loaded, 1).flowConnections.find(x => x.leak)!;
  assert(after.flowArea >= c.flowArea, 'it closed up again');
});

test('damage survives an edit elsewhere, and saving', () => {
  const s = hall('containment', 1.3, 300, { ventArea: 2, ventPressure: 0.1 });
  run(s, 10, 0.5);
  const l = leak(s);
  l.leak = { ...l.leak!, sealDamage: 2 };
  const back = deserializeSimulationState(JSON.parse(JSON.stringify(serializeSimulationState(s.state))));
  assert(back.flowConnections.find(c => c.leak)!.leak!.sealDamage === 2, 'lost in saving');
  const edited = applyLivePlantEdit(s.state, s.plant, () => {
    s.plant.components.set('shed', { ...s.plant.components.get('hall')!, id: 'shed', position: { x: 90, y: 0 } });
  });
  const now = edited.state;
  assert(now.flowConnections.find(c => c.id === leakId('hall'))!.leak!.sealDamage === 2, 'lost in the edit');
  assert(now.components.valves.get(ventId('hall'))!.blowoutOpen === true, 'the panel mended itself');
  assert(now.components.valves.get(ventId('shed'))!.blowoutOpen === false, 'the new one is open');
});

test('a blowout panel opens at its setting, empties the building and stays open', () => {
  const vent = { ventArea: 2, ventPressure: 0.1 };
  const shut = hall('containment', 1.05, 300, vent), blown = hall('containment', 1.3, 300, vent);
  run(shut, 10, 0.5);
  run(blown, 60, 0.5);
  const v = (s: Sim) => s.state.components.valves.get(ventId('hall'))!;
  assert(!v(shut).blowoutOpen && inside(shut).fluid.pressure > 1.049e5, 'opened below its setting');
  assert(v(blown).blowoutOpen === true && v(blown).position === 1, 'did not open');
  between(inside(blown).fluid.pressure, 1.0e5, 1.02e5, 'Pa');
});

test('a building with floors leaks from every room, a cellar from none', () => {
  const s = hall('ordinary', 1.01325, 300, { elevation: -10, floors: [-1, 20], floorThickness: [0.5, 0.5] });
  const rooms = s.state.flowConnections.filter(c => c.leak);
  assert(rooms.map(c => c.fromNodeId).join() === 'hall-r2,hall-r3', rooms.map(c => c.fromNodeId).join());
  const { perimeter, roof } = shellAreas(shape);
  // 0 to 20 m and 20.5 to 35 m, and the dome
  between(rooms.reduce((a, c) => a + c.leak!.envelope, 0) / (perimeter * 34.5 + roof), 0.999, 1.001, 'envelope');
});

test('tighter costs more', () => {
  const costs = (Object.keys(SEALING) as Sealing[]).map(sealing =>
    estimateBuildingCost({ spec: buildingSpecOf(shape), pressureRating: rating, nqa1: true, sealing, ventArea: 0 }).total);
  assert(costs.every((c, i) => i === 0 || c > costs[i - 1]), costs.join());
  console.log(`    $M: ${costs.map(c => (c / 1e6).toFixed(0)).join(', ')}`);
  for (const sealing of Object.keys(SEALING)) {
    const f = leakFigures({ ...shape, sealing }, rating);
    console.log(`    ${sealing}: ${(100 * f.perDayAtRating).toPrecision(2)} %/day at ${rating.toFixed(1)} bar, fan ${f.fanFlow.toPrecision(2)} m3/s`);
  }
});

report('building leakage');
