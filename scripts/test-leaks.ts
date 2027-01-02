/**
 * Breaks between salt or metal and air or water (simulation/crossing.ts,
 * operators/spill-bed.ts): that the run goes on, that nothing is made or lost
 * in changing from one kind of stuff to the other, and that what comes of it
 * is what should.
 *
 *   npx tsx scripts/test-leaks.ts
 */
import { assert, assertBetween, buildSim, buildSimFromFile, report, run, test, type Sim } from './lib/sim-harness';
import { LiquidsMeet, WATER } from '../src/simulation/coolant';
import { STEAM_OFFSET } from '../src/simulation/crossing';
import { emptyGasComposition, M_H2O_KG_PER_MOL, mixtureEnergy, totalMass } from '../src/simulation/gas-properties';
import { FLIBE, LEAD, NAK, NITRATE, SODIUM } from '../src/simulation/plain-liquid';
import { applyScriptedBurst } from '../src/simulation/operators/burst-operator';
import { GraphiteOxidationRateOperator } from '../src/simulation/operators/graphite-oxidation';
import { pebbleSpillFlows } from '../src/simulation/operators/pebble-spill';
import { spillState } from '../src/simulation/operators/spill-bed';
import type { Coolant } from '../src/simulation/coolant';
import type { FlowConnection, FlowNode, SimulationState } from '../src/simulation/types';
import type { PlantComponent } from '../src/types';

const near = (a: number, b: number, tol: number, what: string): void => assertBetween(a, b - Math.abs(b) * tol, b + Math.abs(b) * tol, what);

/** What everything weighs and holds, steam counted on water's energy scale wherever it is. */
function books(state: SimulationState): { mass: number; energy: number; water: number } {
  let mass = 0, energy = 0, water = 0;
  for (const n of state.flowNodes.values()) {
    if (n.isBoundary) continue;
    const steam = (n.fluid.ncg?.H2O ?? 0) * M_H2O_KG_PER_MOL;
    mass += n.fluid.mass + (n.fluid.ncg ? totalMass(n.fluid.ncg) : 0);
    energy += n.fluid.internalEnergy + steam * STEAM_OFFSET;
    water += steam + (n.fluid.coolant === undefined ? n.fluid.mass : 0);
  }
  for (const b of state.spills?.values() ?? []) { mass += b.mass; energy += b.energy; }
  return { mass, energy, water };
}

interface Vessel { T: number; P: number; fill: number; coolant?: Coolant }

/** Two tanks of 12.6 m3 with a hole between them, and no walls to take heat. */
function pair(a: Vessel, b: Vessel, hole: { area?: number; from?: number; to?: number } = {}): Sim {
  const tank = (id: string, x: number, v: Vessel): [string, PlantComponent] => [id, {
    id, type: 'tank', label: id, position: { x, y: 0 }, rotation: 0, elevation: 0, width: 2, height: 4, wallThickness: 0.05,
    pressureRating: 300, fillLevel: v.fill,
    fluid: { temperature: v.T, pressure: v.P, phase: v.coolant || v.fill > 0 ? 'liquid' : 'vapor', quality: 0, flowRate: 0, coolant: v.coolant?.id },
    ports: [{ id: `${id}-a`, position: { x: 1, y: 0 }, direction: 'both' }, { id: `${id}-b`, position: { x: -1, y: 0 }, direction: 'both' }],
  } as unknown as PlantComponent];
  const sim = buildSim([tank('a', 0, a), tank('b', 10, b)], []);
  const s = sim.state;
  s.thermalNodes.clear(); s.thermalConnections = []; s.convectionConnections = [];
  for (const [id, v] of [['a', a], ['b', b]] as const) if (!v.coolant && v.fill === 0) fillWithAir(s.flowNodes.get(id)!, v);
  s.flowConnections = [{ id: 'hole', fromNodeId: 'a', toNodeId: 'b', flowArea: hole.area ?? 0.002, hydraulicDiameter: 0.05, length: 0.1,
    fromElevation: hole.from ?? 0.1, toElevation: hole.to ?? 3.5, elevation: 0, resistanceCoeff: 1.5, massFlowRate: 0 } as unknown as FlowConnection];
  return sim;
}

/** Air with a little steam: a room. */
function fillWithAir(n: FlowNode, v: Vessel): void {
  const steam = WATER.saturatedVaporDensity(280) * n.volume, moles = v.P * n.volume / (8.314462618 * v.T);
  const ncg = { ...emptyGasComposition(), N2: 0.79 * moles, O2: 0.21 * moles };
  n.fluid = { ...n.fluid, phase: 'vapor', quality: 1, mass: steam, temperature: v.T, pressure: v.P, ncg,
    internalEnergy: steam * WATER.thinVaporEnergy(v.T) + mixtureEnergy(ncg, v.T), gasVolume: undefined };
}

function keeps(sim: Sim, seconds: number, dt = 0.25): { was: ReturnType<typeof books>; is: ReturnType<typeof books> } {
  run(sim, 0.001, 0.001);
  const was = books(sim.state);
  run(sim, seconds, dt);
  const is = books(sim.state);
  assert(Math.abs(is.mass / was.mass - 1) < 1e-9, `mass off by ${(is.mass - was.mass).toExponential(2)} kg of ${was.mass.toFixed(0)}`);
  const turned = Math.max(...[...sim.state.flowNodes.values()].filter(n => !n.isBoundary).map(n => Math.abs(n.fluid.internalEnergy)));
  assert(Math.abs(is.energy - was.energy) < 1e-7 * turned, `energy off by ${(is.energy - was.energy).toExponential(2)} J of ${turned.toExponential(2)}`);
  return { was, is };
}

for (const c of [NITRATE, FLIBE, LEAD]) {
  const hot = { T: c.freezes + 100, P: 3e5, fill: 0.6, coolant: c };
  test(`${c.name} running into a room of air lies on its floor and warms it`, () => {
    const sim = pair(hot, { T: 300, P: 1e5, fill: 0 });
    const a = sim.state.flowNodes.get('a')!.fluid.mass;
    keeps(sim, 60);
    const room = sim.state.flowNodes.get('b')!, [[id, bed]] = [...sim.state.spills!], lies = spillState(sim.state, bed);
    assert(id === `${c.id}-on-b` && room.fluid.coolant === undefined, `${id}, in a room of ${room.fluid.coolant}`);
    near(bed.mass, a - sim.state.flowNodes.get('a')!.fluid.mass, 1e-9, 'kg on the floor');
    assert(bed.mass > 500, `only ${bed.mass.toFixed(0)} kg ran out`);
    near(lies.area * lies.depth * c.saturatedLiquidDensity(lies.temperature), bed.mass, 1e-9, 'the bed and its weight');
    assertBetween(lies.area, 0, room.volume / room.height! * (1 + 1e-9), 'm2 covered');
    assert(room.fluid.temperature > 320 && lies.temperature < hot.T, `air at ${room.fluid.temperature.toFixed(0)} K over ${lies.temperature.toFixed(0)} K`);
  });
  test(`${c.name} running into water boils some of it`, () => {
    const sim = pair(hot, { T: 350, P: 1e5, fill: 0.3 }), P = sim.state.flowNodes.get('b')!.fluid.pressure;
    const { was, is } = keeps(sim, 30);
    const pool = sim.state.flowNodes.get('b')!, bed = spillState(sim.state, [...sim.state.spills!.values()][0]);
    near(is.water, was.water, 1e-9, 'kg of water');
    assert(pool.fluid.pressure > P && pool.fluid.temperature > 350.5, `${pool.fluid.pressure} Pa, ${pool.fluid.temperature} K`);
    assert(bed.temperature < hot.T - 20, `the bed is still at ${bed.temperature.toFixed(0)} K`);
  });
}

test('sodium meeting air or water stops the run, and lies quietly in nitrogen', () => {
  const sodium: Vessel = { T: 700, P: 3e5, fill: 0.6, coolant: SODIUM };
  const refused = (a: Vessel, b: Vessel, about: RegExp, hole = {}): void => {
    let said = '';
    try { run(pair(a, b, hole), 5, 0.25); } catch (e) { said = (e as Error).message; assert(e instanceof LiquidsMeet, said); }
    assert(about.test(said), said || 'went on');
  };
  refused(sodium, { T: 300, P: 1e5, fill: 0 }, /sodium has met air/);
  refused(sodium, { T: 350, P: 1e5, fill: 0.3 }, /sodium has met water/);
  refused({ T: 560, P: 1e7, fill: 0.7 }, sodium, /sodium has met water/, { area: 2e-5, to: 1 });
  refused({ T: 300, P: 5e5, fill: 0 }, { ...sodium, P: 1e5, coolant: NAK }, /NaK has met air/, { from: 3.5, to: 3.8 });
  const sim = pair(sodium, { T: 300, P: 1e5, fill: 0 }), room = sim.state.flowNodes.get('b')!.fluid;
  room.ncg!.N2 += room.ncg!.O2; room.ncg!.O2 = 0;
  keeps(sim, 60);
  assert(sim.state.spills!.get('sodium-on-b')!.mass > 500, 'none on the floor');
});

test('water at 100 bar into hot salt is steam, and its heat comes from the salt', () => {
  const sim = pair({ T: 560, P: 1e7, fill: 0.7 }, { T: 800, P: 3e5, fill: 0.5, coolant: NITRATE }, { area: 2e-5, to: 1 });
  run(sim, 0.001, 0.001);
  const salt = (): FlowNode => sim.state.flowNodes.get('b')!, T = salt().fluid.temperature, P = salt().fluid.pressure, m = salt().fluid.mass;
  const u = WATER.saturatedLiquidEnergy(560);
  const { was, is } = keeps(sim, 60);
  const steam = salt().fluid.ncg!.H2O * M_H2O_KG_PER_MOL;
  assert(steam > 20, `${steam.toFixed(1)} kg of steam`);
  near(is.water, was.water, 1e-9, 'kg of water');
  near(salt().fluid.mass, m, 1e-9, 'kg of salt');
  // By hand: what water wants to be steam at the salt's temperature, over the salt's heat capacity
  const expected = steam * (WATER.thinVaporEnergy(T) - u) / (m * NITRATE.liquidSpecificHeat(T));
  near(T - salt().fluid.temperature, expected, 0.12, 'K the salt has cooled');
  const room = salt().volume - m / NITRATE.saturatedLiquidDensity(T);
  near(salt().fluid.pressure - P, steam / M_H2O_KG_PER_MOL * 8.314 * T / room, 0.05, 'Pa the cover gas has risen');
});

test('steam over salt is water again in the room it escapes to', () => {
  const sim = pair({ T: 800, P: 3e5, fill: 0.5, coolant: NITRATE }, { T: 400, P: 1e5, fill: 0 }, { from: 3.8, area: 5e-4 });
  const f = sim.state.flowNodes.get('a')!.fluid, n = 400;
  f.ncg!.H2O += n; f.internalEnergy += mixtureEnergy({ ...emptyGasComposition(), H2O: n }, f.temperature);
  run(sim, 0.001, 0.001);
  const room = (): FlowNode => sim.state.flowNodes.get('b')!, before = room().fluid.mass, held = sim.state.flowNodes.get('a')!.fluid.ncg!.H2O;
  const { was, is } = keeps(sim, 60);
  near(is.water, was.water, 1e-9, 'kg of water');
  const left = sim.state.flowNodes.get('a')!.fluid.ncg!.H2O;
  assert(left < 0.9 * n, `${left.toFixed(0)} of ${n} mol still there`);
  near(room().fluid.mass - before, (held - left) * M_H2O_KG_PER_MOL, 1e-6, 'kg of steam come to the room');
  assert(!(room().fluid.ncg!.H2O > 0), 'the room has steam twice over');
});

test('damp air into an empty salt vessel brings its steam with it', () => {
  const sim = pair({ T: 800, P: 1e5, fill: 0.1, coolant: NITRATE }, { T: 360, P: 2e5, fill: 0 }, { from: 3, to: 3 });
  const { was, is } = keeps(sim, 60);
  near(is.water, was.water, 1e-9, 'kg of water');
  const gas = sim.state.flowNodes.get('a')!.fluid.ncg!;
  assert(gas.O2 > 10 && gas.H2O > 0.1, `${gas.O2.toFixed(1)} mol of oxygen, ${gas.H2O.toFixed(2)} of steam`);
});

const refused = (f: () => void, about: RegExp): void => {
  let said: unknown;
  try { f(); } catch (e) { said = e; }
  assert(said instanceof Error && about.test(said.message), said ? `said "${(said as Error).message}"` : 'went on');
};

test('what is not modelled still stops the run, by name', () => {
  refused(() => run(pair({ T: 700, P: 3e5, fill: 0.6, coolant: NITRATE }, { T: 900, P: 1e5, fill: 0.3, coolant: FLIBE }), 1, 0.1), /nitrate salt/);
  // Salt at 260 C under 60 bar does not boil water
  refused(() => run(pair({ T: 500, P: 1e7, fill: 0.9 }, { T: 533, P: 6e6, fill: 0.5, coolant: NITRATE }), 1, 0.1), /no longer boils it/);
  assert(new LiquidsMeet('x') instanceof Error, 'an error');
});

test('a salt pipe torn open indoors runs out onto the floor, and the core does not burst', () => {
  const sim = buildSimFromFile('src/presets/fhr.json');
  run(sim, 5, 0.5);
  applyScriptedBurst(sim.state, 'pipe-hot-flibe', { area: 0.05, elevation: 0.1 });
  run(sim, 65, 0.5);
  const bed = sim.state.spills!.get('flibe-on-bui-1')!;
  assertBetween(bed.mass, 8e3, 20e3, 'kg on the floor');
  // Air getting to a core full to the brim once made 14 mol of carbon monoxide at once, and 250 bar
  const broken = [...sim.state.burstStates!.values()].filter(b => b.isBurst).map(b => b.componentId);
  assert(broken.length === 1, `burst: ${broken}`);
});

test('a boiler tube torn across bursts the shell of salt round it', () => {
  const sim = buildSimFromFile('src/presets/htgr-salt.json');
  run(sim, 5, 0.5);
  applyScriptedBurst(sim.state, 'boiler-1-tube', { area: 0.003, elevation: 1 });
  run(sim, 4, 0.25);
  const shell = sim.state.flowNodes.get('boiler-1-shell')!;
  assert([...sim.state.burstStates!.values()].some(b => b.isBurst && b.nodeId === 'boiler-1-shell'), 'the shell held');
  assert(shell.fluid.ncg!.H2O * M_H2O_KG_PER_MOL > 5, 'no steam in it');
  assert(sim.state.spills!.get('nitrate-on-atmosphere')!.mass > 2e4, 'no salt on the ground');
});

test('pebbles that float do not fall out of a hole under them until the salt has gone', () => {
  const state = buildSimFromFile('src/presets/fhr.json').state;
  applyScriptedBurst(state, 'cb-1', { area: 0.2, elevation: 0.5 });
  const core = state.flowNodes.get('cb-1')!, full = core.fluid;
  const conn = state.flowConnections.find(c => c.id === 'break-cb-1')!;
  conn.flowArea = 0.2;
  const pours = (share: number): number => {
    core.fluid = share === 1 ? full : { ...full, phase: share > 0 ? 'two-phase' : 'vapor', quality: 0, mass: Math.max(1e-6, share * full.mass), gasVolume: (1 - share) * core.volume,
      ncg: { ...emptyGasComposition(), Ar: 100 } };
    return pebbleSpillFlows(state).reduce((a, f) => a + f.massFlow, 0);
  };
  assert(pours(1) === 0, `${pours(1)} kg/s with the core full`);
  const dry = pours(0), half = pours(0.4);
  assert(dry > 100, `${dry} kg/s dry`);
  assertBetween(half, 0.3 * dry, 0.95 * dry, 'kg/s standing partly in salt');
});

test('a trace of air in a core full of salt burns no faster than it can', () => {
  const state = buildSimFromFile('src/presets/fhr.json').state, core = state.flowNodes.get('cb-1')!;
  const perSecond = (moles: number): number => {
    core.fluid = { ...core.fluid, ncg: { ...emptyGasComposition(), O2: moles, N2: 4 * moles }, gasVolume: 5 * moles * 8.314 * core.fluid.temperature / core.fluid.pressure };
    return -new GraphiteOxidationRateOperator().computeRates(state).flowNodes.get('cb-1')!.dNcg!.O2 / moles;
  };
  const trace = perSecond(1e-6);
  assertBetween(trace, 1e-4, 50, 'share of its oxygen used in a second');
  near(perSecond(1e-3), trace, 0.01, 'and a thousand times as much');
});

report('leaks');
