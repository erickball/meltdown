/**
 * How fast a flame crosses a room (operators/flame-acceleration.ts): against the
 * FLAME channel, and that what it burns still adds up.
 *
 *   npx tsx scripts/check-flame-acceleration.ts
 */
import { test, assert, assertBetween, report, buildSim, buildSimFromFile, nodePressure, run } from './lib/sim-harness';
import { CLOSED_ROOM_FLOW, flameMixture, flameSpace, flameSpeed, type FlameSpace } from '../src/simulation/operators/flame-acceleration';
import { HydrogenCombustionRateOperator, laminarBurningVelocity } from '../src/simulation/operators/combustion';
import { detonates, detonationCellWidth } from '../src/simulation/operators/detonation';
import { createGasComposition, gasParticipant, reactionEnergyRelease } from '../src/simulation/gas-properties';
import { waterVaporParticipant } from '../src/simulation/graphite';
import { iceLevelNodeId, iceNodeId } from '../src/simulation/operators/ice-bed';
import type { SimulationState } from '../src/simulation/types';

const DU_H2 = reactionEnergyRelease([gasParticipant('H2', 1), gasParticipant('O2', 0.5)], [waterVaporParticipant(1)]);
const DU_CO = reactionEnergyRelease([gasParticipant('CO', 1), gasParticipant('O2', 0.5)], [gasParticipant('CO2', 1)]);

/** m/s through hydrogen in air at 298 K and 1 atm, `steam` of it steam. */
function speed(h2: number, space: FlameSpace, steam = 0): number {
  const air = 1 - h2 - steam, g = createGasComposition({ H2: h2, O2: 0.21 * air, N2: 0.79 * air });
  return flameSpeed(laminarBurningVelocity(g, steam, 298, DU_H2, DU_CO), flameMixture(g, steam, 298, 8.314 * 298 / 101325), space);
}

// 30.5 m long, 1.83 by 2.44 m. The baffles shut a third of it; their spacing is not
// in the report's text and is taken as the channel's height, each losing 1.3 heads.
const around = 2 * (1.83 + 2.44) / (1.83 * 2.44);
const BARE: FlameSpace = { areaPerVolume: around, drag: 0.005 * around, path: 30.5, gasFlow: 1 };
const BAFFLES: FlameSpace = { ...BARE, drag: BARE.drag + 1.3 / 2.44 };

test('burnt hydrogen takes the room and carries sound as it does', () => {
  const g = createGasComposition({ H2: 0.296, O2: 0.148, N2: 0.556 }), m = flameMixture(g, 0, 298, 0.02445);
  assertBetween(m.expansion, 6.5, 7.5, 'expansion ratio at stoichiometric (6.9)');
  assertBetween(m.burntSoundSpeed, 900, 1100, 'm/s in the burnt gas');
});

test('flames go as they did in the FLAME channel (NUREG/CR-5275, Table 6.1, closed top)', () => {
  const seen: Array<[string, FlameSpace, number, number, number, number]> = [
    // what, H2, measured m/s, model over measured from .. to
    ['bare F-10', BARE, 0.123, 17, 1, 4.5],
    ['bare F-11', BARE, 0.129, 30, 1, 3],
    ['bare F-8', BARE, 0.184, 170, 0.8, 1.8],
    ['bare F-12', BARE, 0.247, 374, 0.8, 1.7],
    ['bare F-14', BARE, 0.30, 932, 0.6, 1.2],
    ['baffles F-23', BAFFLES, 0.145, 540, 0.7, 1.4],
    ['baffles F-22', BAFFLES, 0.15, 700, 0.7, 1.4],
  ];
  for (const [what, space, h2, measured, lo, hi] of seen) {
    const S = speed(h2, space);
    console.log(`    ${what}: ${(100 * h2).toFixed(1)}% H2, ${S.toFixed(0)} m/s against ${measured}`);
    assertBetween(S / measured, lo, hi, `${what}, of the speed measured`);
  }
});

test('more hydrogen and more in the way make it faster, steam slower, and nothing passes the sound in the burnt gas', () => {
  for (const channel of [BARE, BAFFLES]) {
    const space = { ...channel, gasFlow: CLOSED_ROOM_FLOW };
    let last = 0;
    for (let h2 = 0.04; h2 < 0.3; h2 += 0.01) { const S = speed(h2, space); assert(S > last, `${S} m/s at ${h2}`); last = S; }
    assert(speed(0.2, space, 0.3) < 0.5 * speed(0.2, space), 'steam does not slow it');
  }
  for (const h2 of [0.06, 0.12, 0.3]) assert(speed(h2, BAFFLES) > speed(h2, BARE), 'obstacles do not speed it up');
  assert(speed(0.3, { areaPerVolume: 20, drag: 50, path: 100, gasFlow: 1 }) < 1100, 'faster than the burnt gas can leave');
});

const ICE = buildSimFromFile('src/presets/ice-condenser.json').state;
const spaceOf = (state: SimulationState, id: string): FlameSpace =>
  flameSpace(state, state.flowNodes.get(id)!, state.convectionConnections.filter(c => c.flowNodeId === id));

test('an ice bed is the most cluttered room of its building, until it has melted', () => {
  const upper = spaceOf(ICE, 'bui-1-r2'), lower = spaceOf(ICE, 'bui-1-r1'), id = iceLevelNodeId('ice-1', 1), bed = spaceOf(ICE, id);
  assert(bed.drag > 5 * lower.drag && lower.drag > 5 * upper.drag, `heads lost per metre: bed ${bed.drag}, lower room ${lower.drag}, upper ${upper.drag}`);
  for (const [what, space] of [['upper', upper], ['lower', lower], ['bed', bed]] as const)
    console.log(`    ${what}: ` + [0.04, 0.06, 0.08, 0.12, 0.2, 0.3].map(x => `${100 * x}% ${speed(x, space).toFixed(1)}`).join(', ') + ' m/s');
  for (const space of [upper, lower, bed]) assert(speed(0.04, space) < 5, `${speed(0.04, space)} m/s at the lean limit`);
  assert(speed(0.15, bed) > 150 && speed(0.15, upper) < 0.5 * speed(0.15, bed), 'the bed does not run away first');
  const ice = ICE.thermalNodes.get(iceNodeId('ice-1', 1))!, was = ice.mass;
  ice.mass = was / 10;
  assert(spaceOf(ICE, id).drag < 0.11 * bed.drag, 'melted baskets are still in the way');
  ice.mass = was;
});

for (const [what, shape] of Object.entries({
  'a tank': { type: 'tank', width: 4, height: 5.2, wallThickness: 0.08, fillLevel: 0 },
  'a pipe': { type: 'pipe', diameter: 0.5, length: 30, thickness: 0.05 },
})) test(`rich gas shut in ${what} and lit burns what it has and no more`, () => {
  const sim = buildSim([['ves', {
    id: 'ves', label: 'Vessel', position: { x: 0, y: 0 }, rotation: 0, elevation: 0, pressureRating: 60, ports: [], ...shape,
    fluid: { temperature: 400, pressure: 5000, phase: 'vapor', quality: 1, flowRate: 0 },
    initialNcg: { N2: 0.9, O2: 0.24, H2: 0.45 },
  }]] as never, []);
  const held = (): { h2: number; o2: number; water: number; energy: number } => {
    const f = sim.state.flowNodes.get('ves')!.fluid;
    return { h2: f.ncg!.H2, o2: f.ncg!.O2, water: f.mass, energy: f.internalEnergy };
  };
  run(sim, 1, 0.2);
  const before = held(), p0 = sim.state.flowNodes.get('ves')!.fluid.pressure;
  // A spark: a speck of wall at 1500 K, met in the middle of an ordinary long step
  const wall = [...sim.state.thermalNodes.values()].find(t => t.id === 'ves-wall')!;
  sim.state.thermalNodes.set('spark', { ...wall, id: 'spark', temperature: 1500, mass: 1e3, surfaceArea: 1e-4 });
  sim.state.convectionConnections.push({ id: 'spark-gas', thermalNodeId: 'spark', flowNodeId: 'ves', surfaceArea: 1e-4, characteristicDiameter: 0.01 });
  const walls = (): number => [...sim.state.thermalNodes.values()].reduce((q, t) => q + t.mass * t.specificHeat * t.temperature, 0);
  const w0 = walls();
  let peak = 0;
  for (let i = 0; i < 5; i++) { run(sim, 0.1, 0.1); peak = Math.max(peak, sim.state.flowNodes.get('ves')!.fluid.pressure); }
  const after = held(), burnt = before.h2 - after.h2;
  console.log(`    ${(100 * burnt / before.h2).toFixed(0)}% burnt in 0.5 s, ${(p0 / 1e5).toFixed(2)} bar to ${(peak / 1e5).toFixed(2)}`);
  assert(burnt > 0.6 * before.h2 && after.h2 >= 0 && after.o2 >= 0, `${burnt} of ${before.h2} mol burnt, ${after.o2} mol O2 left`);
  assertBetween((before.o2 - after.o2) / burnt, 0.4999, 0.5001, 'O2 per H2');
  assertBetween((after.water - before.water) / (burnt * 0.018), 0.999, 1.001, 'steam made, of what the hydrogen makes');
  assertBetween((after.energy - before.energy + walls() - w0) / (burnt * DU_H2), 0.98, 1.02, 'heat found, of what the hydrogen gives');
  assertBetween(peak / p0, 4, 8, 'pressure rise (8 is the most there is, NUREG/CR-5275)');
});

test('gas over water of another temperature burns as gas, and water there is not takes no heat', () => {
  const rise = (twoRegions: boolean, fillLevel: number): number => {
    const sim = buildSim([['ves', {
      id: 'ves', type: 'tank', label: 'Vessel', position: { x: 0, y: 0 }, rotation: 0, elevation: 0, pressureRating: 60, ports: [],
      width: 4, height: 5.2, wallThickness: 0.08, fillLevel, twoRegions,
      fluid: { temperature: 320, pressure: 5000, phase: fillLevel > 0 ? 'two-phase' : 'vapor', quality: fillLevel > 0 ? 0 : 1, flowRate: 0 },
      initialNcg: { N2: 0.9, O2: 0.24, H2: 0.45 },
    }]] as never, []);
    run(sim, 1, 0.2);
    const wall = [...sim.state.thermalNodes.values()].find(t => t.id === 'ves-wall')!, p0 = nodePressure(sim.state, 'ves');
    sim.state.thermalNodes.set('spark', { ...wall, id: 'spark', temperature: 1500, mass: 1e3, surfaceArea: 1e-4 });
    sim.state.convectionConnections.push({ id: 'spark-gas', thermalNodeId: 'spark', flowNodeId: 'ves', surfaceArea: 1e-4, characteristicDiameter: 0.01 });
    const h2 = sim.state.flowNodes.get('ves')!.fluid.ncg!.H2;
    let peak = 0;
    for (let i = 0; i < 50; i++) { run(sim, 0.01, 0.01); peak = Math.max(peak, nodePressure(sim.state, 'ves')); }
    const left = sim.state.flowNodes.get('ves')!.fluid.ncg!.H2;
    console.log(`    ${twoRegions ? 'two regions' : 'one'}, ${100 * fillLevel}% full: ${(peak / p0).toFixed(1)} times the pressure, ${(100 * (1 - left / h2)).toFixed(0)}% burnt`);
    assert(left < 0.5 * h2, 'it does not burn');
    return peak / p0;
  };
  const dry = rise(false, 0);
  assertBetween(rise(true, 0) / dry, 0.99, 1.01, 'of the rise in a dry tank, with two regions');
  assert(rise(true, 0.3) > 0.7 * dry, 'the water puts the flame out');
});

const cellMm = (h2: number, steam = 0): number => {
  const air = 1 - h2 - steam;
  return 1e3 * detonationCellWidth(createGasComposition({ H2: h2, O2: 0.21 * air, N2: 0.79 * air }), steam);
};

test('detonation cells are as wide as measured', () => {
  // NUREG/CR-6213 tables B-3 and B-7 (300 K; with steam 410 K, and 30% of what is not steam hydrogen)
  for (const [h2, steam, mm] of [[0.30, 0, 9], [0.25, 0, 12], [0.20, 0, 42], [0.175, 0, 84], [0.27, 0.10, 15], [0.255, 0.15, 30]]) {
    console.log(`    ${100 * h2}% H2, ${100 * steam}% steam: ${cellMm(h2, steam).toFixed(0)} mm against ${mm}`);
    assertBetween(cellMm(h2, steam) / mm, 0.4, 3, 'of the width measured');
  }
  assert(cellMm(0.14) > 400 && cellMm(0.10) > 1e4 && cellMm(0.15, 0.3) > 500, 'lean or steamy gas detonates as easily');
});

test('a flame detonates where it did in the FLAME channel', () => {
  // (F-23, at 14.5% with baffles, did not and F-22, at 15%, did: too near to hold the model to)
  for (const [what, space, h2, did] of [
    ['bare F-10', BARE, 0.123, false], ['bare F-11', BARE, 0.129, false], ['bare F-8', BARE, 0.184, false],
    ['bare F-12', BARE, 0.247, true], ['bare F-14', BARE, 0.30, true], ['baffles F-22', BAFFLES, 0.15, true],
  ] as Array<[string, FlameSpace, number, boolean]>) {
    const g = createGasComposition({ H2: h2, O2: 0.21 * (1 - h2), N2: 0.79 * (1 - h2) });
    const { burntSoundSpeed } = flameMixture(g, 0, 298, 8.314 * 298 / 101325), S = speed(h2, space);
    console.log(`    ${what}: ${S.toFixed(0)} m/s, goes over at ${(burntSoundSpeed / 2).toFixed(0)}; cells ${cellMm(h2).toFixed(0)} mm`);
    assert(detonates({ speed: S, burntSoundSpeed }, 4 / space.areaPerVolume, detonationCellWidth(g, 0)) === did, `${what} ${did ? 'does not detonate' : 'detonates'}`);
  }
});

test('a burn says once that it would detonate, and a lean one does not', () => {
  const said = (h2: number, length: number): number => {
    const sim = buildSim([['p', {
      id: 'p', type: 'pipe', label: 'Pipe', position: { x: 0, y: 0 }, rotation: 0, elevation: 0, diameter: 0.5, length, thickness: 0.05,
      pressureRating: 60, ports: [], fluid: { temperature: 320, pressure: 1000, phase: 'vapor', quality: 1, flowRate: 0 },
      initialNcg: { N2: 0.79 * (1 - h2), O2: 0.21 * (1 - h2), H2: h2 },
    }]] as never, []);
    let events = 0;
    // (run() throws events away)
    const go = (steps: number, dt: number): void => {
      for (let k = 0; k < steps; k++) {
        sim.state = sim.solver.advance(sim.state, dt).state;
        for (const e of sim.state.pendingEvents ?? []) if (e.type === 'detonation') { events++; console.log(`    ${e.message}`); }
        sim.state.pendingEvents = [];
      }
    };
    go(5, 0.2);
    assert(events === 0, 'it detonates unlit');
    const wall = sim.state.thermalNodes.get('p-wall')!;
    sim.state.thermalNodes.set('spark', { ...wall, id: 'spark', temperature: 1500, mass: 1e3, surfaceArea: 1e-4 });
    sim.state.convectionConnections.push({ id: 'spark-gas', thermalNodeId: 'spark', flowNodeId: 'p', surfaceArea: 1e-4, characteristicDiameter: 0.01 });
    go(20, 0.05);
    return events;
  };
  assert(said(0.3, 30) === 1, 'rich gas in a pipe does not say so once');
  assert(said(0.1, 30) === 0, '10% hydrogen detonates');
});

test('a flame in a pipe has the pipe to run up in', () => {
  const pipe = (length: number): FlameSpace => {
    const { state } = buildSim([['p', {
      id: 'p', type: 'pipe', label: 'Pipe', position: { x: 0, y: 0 }, rotation: 0, elevation: 0, diameter: 0.5, length,
      thickness: 0.02, pressureRating: 60, ports: [], fluid: { temperature: 300, pressure: 3000, phase: 'vapor', quality: 1, flowRate: 0 },
      initialNcg: { N2: 0.55, O2: 0.15, H2: 0.3 },
    }]] as never, []);
    return spaceOf(state, 'p');
  };
  const short = pipe(3), long = pipe(30);
  assertBetween(long.path, 30 - 1e-9, 30 + 1e-9, 'm to go');
  assertBetween(long.areaPerVolume, 7.5, 8.5, 'm2/m3 of wall (4/D)');
  for (const h2 of [0.12, 0.2, 0.3]) {
    console.log(`    ${100 * h2}% H2: ${speed(h2, short).toFixed(0)} m/s in 3 m, ${speed(h2, long).toFixed(0)} in 30`);
    assert(speed(h2, long) > speed(h2, short), 'the longer pipe is no faster');
    assert(long.path / speed(h2, long) > 3 * short.path / speed(h2, short), 'ten times the pipe burns as soon');
  }
});

test('the fittings of a pipe stir its flame, and a small tap hardly does', () => {
  const at = (id: string, more: object): [string, object] => [id, {
    id, label: id, position: { x: 0, y: 0 }, rotation: 0, elevation: 0, pressureRating: 60, ports: [],
    fluid: { temperature: 300, pressure: 3000, phase: 'vapor', quality: 1, flowRate: 0 }, initialNcg: { N2: 0.8, O2: 0.2 }, ...more,
  }];
  const tank = { type: 'tank', width: 2, height: 3, wallThickness: 0.05, fillLevel: 0 };
  const build = (K: number | undefined, tap: boolean) => {
    const line = (from: string, fp: string, to: string, tp: string, more: object) =>
      ({ fromComponentId: from, fromPortId: fp, toComponentId: to, toPortId: tp, fromElevation: 0, toElevation: 0, ...more });
    const { state } = buildSim([
      at('a', tank), at('b', tank), at('p', { type: 'pipe', diameter: 0.5, length: 10, thickness: 0.02 }),
    ] as never, [
      line('a', 'a-1', 'p', 'p-left', { resistanceCoeff: K }), line('p', 'p-right', 'b', 'b-1', { resistanceCoeff: K }),
      ...(tap ? [line('p', 'p-right', 'b', 'b-2', { resistanceCoeff: 100, flowArea: 1e-4 })] : []),
    ] as never);
    return { fittings: state.flowNodes.get('p')!.fittings!, space: spaceOf(state, 'p') };
  };
  const plain = build(0, false), bent = build(4, false), tapped = build(4, true), unstated = build(undefined, false);
  assertBetween(bent.fittings, 7.999, 8.001, 'heads, 4 at each end');
  assertBetween(tapped.fittings, 8, 8.1, 'heads with a small tap as well');
  assertBetween(unstated.fittings, 9.999, 10.001, 'heads where nothing is said (5 a line)');
  assertBetween(bent.space.drag - plain.space.drag, 0.799, 0.801, 'heads a metre from 8 in 10 m');
  for (const h2 of [0.08, 0.12, 0.2, 0.3]) {
    console.log(`    ${100 * h2}% H2: ${[plain, build(1, false), bent].map(x => speed(h2, x.space).toFixed(0)).join(', ')} m/s with 0, 2, 8 heads in 10 m`);
    assert(speed(h2, bent.space) > speed(h2, plain.space), 'bends do not speed it up');
  }
});

test('gas that is not alight does not hold the plant back', () => {
  const sim = buildSimFromFile('scripts/melt-test.json'), g = sim.state.flowNodes.get('bui-1')!.fluid.ncg!;
  g.H2 = 0.2 * g.N2;
  assert(new HydrogenCombustionRateOperator().getMaxStableDt(sim.state) === Infinity, 'it asks for short steps');
});

report('flame acceleration');
