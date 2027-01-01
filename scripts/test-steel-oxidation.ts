/**
 * Hot steel rusting in steam and air (operators/steel-oxidation.ts): at the
 * published rates, no longer than there is something to rust in, with every
 * atom and joule accounted for, nothing at all in a plant running normally, and
 * no rust counted as iron when a vessel's head melts into the debris.
 *
 *   npx tsx scripts/test-steel-oxidation.ts   (also part of `npm test`)
 */
import { test, assert, assertBetween, report, buildSim, buildSimFromFile, type Sim } from './lib/sim-harness';
import {
  bookSteelReaction, steelOxidizedFraction, steelReactions, SteelOxidationRateOperator, STEEL_CHEMISTRY,
} from '../src/simulation/operators/steel-oxidation';
import { AIR_REACTION_ENTHALPY, nodeHeatCapacity, STEAM_REACTION_ENTHALPY } from '../src/simulation/operators/rate-operators';
import { CoriumRelocationRateOperator } from '../src/simulation/operators/corium';
import { clearStarvedOxidant, planStarvedOxidant } from '../src/simulation/operators/starved-oxidant';
import { withInventory } from '../src/simulation/operators/flushed-node';
import { thinSteamEnergy } from '../src/simulation/operators/connection-hydraulics';
import { createZeroRates } from '../src/simulation/rk45-solver';
import { createGasComposition, mixtureEnergy, speciesEnergy, T_REF, type GasComposition } from '../src/simulation/gas-properties';
import type { PlantComponent } from '../src/types';

const M_H2O = 0.018015, M_O = 0.015999, ID = 'tank';
type Steel = 'carbon-steel' | 'stainless-steel';

/** A closed tank at `T`, in steam (kg) and gas (mol), its steel facing nothing outside. */
function tank(steel: Steel, T: number, steam: number, gas: Partial<GasComposition> = { N2: 1 }): Sim & { face: string } {
  const sim = buildSim([[ID, {
    id: ID, type: 'tank', label: 'Tank', position: { x: 0, y: 0 }, rotation: 0, elevation: 0,
    width: 1, height: 2, wallThickness: 0.005, pressureRating: 20, fillLevel: 0,
    material: steel === 'carbon-steel' ? 'low-alloy-steel' : 'stainless-304',
    fluid: { temperature: 500, pressure: 1e5, phase: 'vapor', quality: 1, flowRate: 0 },
    ports: [],
  } as unknown as PlantComponent]], []);
  const { state } = sim;
  state.convectionConnections = state.convectionConnections.filter(c => c.flowNodeId === ID);
  state.burstStates?.clear(); // (and strong enough at any heat to stay shut)
  for (const n of state.thermalNodes.values()) n.temperature = T;
  const ncg = createGasComposition(gas);
  state.flowNodes.set(ID, withInventory(state.flowNodes.get(ID)!, steam, steam * thinSteamEnergy(T) + mixtureEnergy(ncg, T), ncg));
  const conn = state.convectionConnections[0];
  assert(state.thermalNodes.get(conn.thermalNodeId)!.specificHeatModel === steel, 'the tank is not of the steel asked for');
  return { ...sim, face: conn.id };
}

/** kg/m2 of oxygen a face takes up in an hour, held at T with the gas no obstacle. */
function hour(steel: Steel, T: number, gas: 'steam' | 'O2'): number {
  const { state } = tank(steel, T, gas === 'steam' ? 0.4 : 1e-9, { N2: 5, O2: gas === 'O2' ? 5 : 0 });
  const conn = state.convectionConnections[0], node = state.thermalNodes.get(conn.thermalNodeId)!;
  conn.characteristicDiameter = 1e-5; // a film nothing waits at
  const c = STEEL_CHEMISTRY[steel];
  node.steelOxidized = { [conn.id]: 0 };
  for (let t = 0; t < 3600;) {
    const dt = Math.min(0.02 * (t + 0.01), 3600 - t);
    const at = (): number => {
      const [{ reaction: r }] = steelReactions(state);
      return (r.steam.rate + 2 * r.O2.rate) / c.oxygen;
    };
    const w = node.steelOxidized[conn.id], k = at();
    node.steelOxidized[conn.id] = w + 0.5 * dt * k;
    node.steelOxidized[conn.id] = w + dt * at();
    t += dt;
  }
  return node.steelOxidized[conn.id] / conn.surfaceArea * c.oxygen * M_O;
}

test('stainless in steam gains what Bittel, Sjodahl and White weighed; in air a thousandth of it squared', () => {
  for (const T of [1373, 1573]) {
    const weighed = 0.01 * Math.sqrt(2.4e12 * Math.exp(-84300 / (1.987 * T)) * 3600); // mg/cm2 to kg/m2
    assertBetween(hour('stainless-steel', T, 'steam') / weighed, 0.9, 1.01, `${T} K`);
  }
  const { steam, o2 } = STEEL_CHEMISTRY['stainless-steel'];
  assertBetween(steam(1500) / o2(1500), 999, 1001, 'steam over air');
  // MELCOR's constant for the same steel, kg2 of metal per m4 s
  for (const T of [1300, 1650]) assertBetween(steam(T) / (2.42e9 * Math.exp(-42400 / T)), 1, 1.2, `of MELCOR's, ${T} K`);
});

test('iron grows the scale Paidassi measured, in steam or air', () => {
  for (const T of [1173, 1473]) {
    const scale = Math.sqrt(6.1e-4 * Math.exp(-169452 / (8.314 * T)) * 3600); // m of wustite
    const weighed = scale * 5700 * M_O / (M_O + 0.055845);
    for (const gas of ['steam', 'O2'] as const) assertBetween(hour('carbon-steel', T, gas) / weighed, 0.93, 1.01, `${gas}, ${T} K`);
  }
});

test('iron in steam and air together scales no faster than in either, and in the oxygen while there is enough', () => {
  const at = (steam: number, gas: Partial<GasComposition>): { steam: number; O2: number } => {
    const { state } = tank('carbon-steel', 1200, steam, gas);
    state.convectionConnections[0].characteristicDiameter = 1e-5;
    const [{ reaction: r }] = steelReactions(state);
    return { steam: r.steam.rate, O2: 2 * r.O2.rate };
  };
  const both = at(0.4, { N2: 5, O2: 5 }), steam = at(0.4, { N2: 5 }).steam;
  assertBetween((both.steam + both.O2) / steam, 0.95, 1.05, 'both over steam alone');
  assert(both.steam === 0, `steam took ${both.steam} mol/s beside plenty of oxygen`);
  const scarce = at(0.4, { N2: 5, O2: 1e-6 });
  assertBetween((scarce.steam + scarce.O2) / steam, 0.95, 1.05, 'and with a trace of oxygen');
  assert(scarce.steam > scarce.O2, 'the steam should do most of it then');
});

test('a vessel wall gets its steam by free convection, near the cited rate in plenty of it', () => {
  // 4 m across, standing still: ten times and more what diffusion alone would bring
  const { state, face } = tank('stainless-steel', 1600, 0.2, { N2: 1e-3 });
  const conn = state.convectionConnections[0], node = state.thermalNodes.get(conn.thermalNodeId)!;
  conn.characteristicDiameter = 4;
  node.steelOxidized = { [face]: 1e-4 * 7900 * conn.surfaceArea };
  const [{ reaction: { steam } }] = steelReactions(state);
  const mps = steam.perMol * state.flowNodes.get(ID)!.volume / conn.surfaceArea;
  assertBetween(mps, 3e-3, 0.1, 'm/s of steam to the wall');
  assertBetween(steam.rate / steam.most, 0.1, 1, "of the metal's own rate");
});

test('the heats are those of formation, and agree with burning the hydrogen', () => {
  // At T_REF, gas to gas: what the gases hold there comes off the stored scale
  const atRef = (steel: Steel): number => STEEL_CHEMISTRY[steel].steamHeat + M_H2O * thinSteamEnergy(T_REF) - speciesEnergy('H2', T_REF);
  assertBetween(atRef('carbon-steel'), 28e3, 32e3, 'Fe + H2O (mcci.ts has 30 kJ/mol)');
  assertBetween(atRef('stainless-steel'), 58e3, 66e3, '304 + H2O');
  for (const steel of ['carbon-steel', 'stainless-steel'] as const) {
    const c = STEEL_CHEMISTRY[steel];
    assertBetween((c.o2Heat - c.steamHeat) / ((AIR_REACTION_ENTHALPY - STEAM_REACTION_ENTHALPY) / 2), 1 - 1e-9, 1 + 1e-9, `${steel}: O2 over steam, as zirconium has it`);
  }
});

test('atoms and energy balance as it goes', () => {
  const { state, face } = tank('stainless-steel', 1500, 0.3, { N2: 3, O2: 2 });
  const conn = state.convectionConnections[0], node = state.thermalNodes.get(conn.thermalNodeId)!;
  const r = createZeroRates(), c = STEEL_CHEMISTRY['stainless-steel'];
  bookSteelReaction(r, state, conn, 0.02, 0.005);
  const gas = r.flowNodes.get(ID)!, metal = r.thermalNodes.get(node.id)!;
  assertBetween(gas.dNcg!.H2 / (-gas.dMass / M_H2O), 1 - 1e-12, 1 + 1e-12, 'H2 per steam');
  assertBetween(metal.dSteelOxidized![face] * c.oxygen / (0.02 + 2 * 0.005), 1 - 1e-12, 1 + 1e-12, 'oxygen in the rust');
  const energy = gas.dEnergy + metal.dTemperature * nodeHeatCapacity(node);
  assertBetween(energy / (0.02 * c.steamHeat + 0.01 * c.o2Heat), 1 - 1e-9, 1 + 1e-9, 'energy made, over the reaction heat');
});

test('run shut in, the steam is used up and the rust stops with it', () => {
  const sim = tank('carbon-steel', 1600, 0.02, { N2: 10 });
  const wall = [...sim.state.thermalNodes.values()][0].id;
  const water0 = sim.state.flowNodes.get(ID)!.fluid.mass / M_H2O;
  const oxygenIn = (): number => {
    const n = sim.state.thermalNodes.get(wall)!;
    return steelOxidizedFraction(n) * n.mass * STEEL_CHEMISTRY['carbon-steel'].oxygen;
  };
  const go = (until: number): void => { while (sim.state.time < until - 1e-6) sim.state = sim.solver.advance(sim.state, 5).state; };
  go(600);
  const f = sim.state.flowNodes.get(ID)!.fluid, h2 = f.ncg!.H2, rust = oxygenIn();
  assertBetween((f.mass / M_H2O + h2) / water0, 1 - 1e-6, 1 + 1e-6, 'hydrogen atoms');
  assertBetween(rust / h2, 1 - 1e-6, 1 + 1e-6, 'oxygen in the rust, per hydrogen');
  assertBetween(h2 / water0, 0.999, 1, 'steam used');
  assert(f.ncg!.O2 === 0 && f.ncg!.N2 === 10, 'the other gases are not its business');
  go(660);
  assertBetween(oxygenIn() / rust, 1 - 1e-9, 1.001, 'rust a minute later');
});

test('steel and a step longer than the steam lasts: hot steel takes what comes, cool steel lets it build up', () => {
  for (const [T, starved] of [[1650, true], [700, false]] as const) {
    const { state } = tank('carbon-steel', T, 1e-12, { H2: 10 });
    const live = new SteelOxidationRateOperator().computeRates(state);
    const gas = live.flowNodes.get(ID) ?? { dMass: 0, dEnergy: 0 };
    gas.dMass += 1e-3 * M_H2O; // mol/s coming in
    live.flowNodes.set(ID, gas);
    clearStarvedOxidant(state);
    planStarvedOxidant(state, live, 1e4);
    assert((state.flowNodes.get(ID)!.starvedOxidant?.steam !== undefined) === starved, `${T} K: ${starved ? 'should' : 'should not'} be planned as starved`);
    if (starved) assertBetween(live.flowNodes.get(ID)!.dNcg!.H2, 0.99e-3, 1.01e-3, 'hydrogen made of it, mol/s');
  }
});

test('it does not run away: near melting, a tenth of a millimetre in, it radiates far more than it makes', () => {
  const T = 1690, radiated = 0.7 * 5.67e-8 * T ** 4;
  for (const steel of ['carbon-steel', 'stainless-steel'] as const) {
    const { state, face } = tank(steel, T, 0.3);
    const conn = state.convectionConnections[0], node = state.thermalNodes.get(conn.thermalNodeId)!;
    conn.characteristicDiameter = 1e-5;
    node.steelOxidized = { [face]: 1e-4 * 7850 * conn.surfaceArea };
    const [{ reaction }] = steelReactions(state), r = createZeroRates();
    bookSteelReaction(r, state, conn, reaction.steam.rate, 0);
    const made = r.thermalNodes.get(node.id)!.dTemperature * nodeHeatCapacity(node) / conn.surfaceArea;
    assertBetween(made / radiated, 0.02, 0.2, `${steel}: ${(made / 1e3).toFixed(0)} kW/m2 made over ${(radiated / 1e3).toFixed(0)} radiated`);
  }
});

test('no steel reacts in a plant at its operating temperatures', () => {
  for (const name of ['pwr', 'bwr', 'w4loop', 'xe100']) {
    const { state } = buildSimFromFile(`src/presets/${name}.json`);
    const going = steelReactions(state);
    assert(going.length === 0, `${name}: ${going.map(f => f.conn.id).join(', ')}`);
    assert(new SteelOxidationRateOperator().computeRates(state).flowNodes.size === 0, `${name}: gas made`);
  }
  // and the same plants' steel does join in by being hot, nobody listing it
  const { state } = buildSimFromFile('src/presets/pwr.json');
  for (const n of state.thermalNodes.values()) n.temperature = 1500;
  const joined = new Set(steelReactions(state).map(f => f.conn.thermalNodeId));
  assert([...joined].some(id => id.endsWith('-lowerhead')) && joined.size > 10, `only ${[...joined].join(', ')}`);
});

test('rust on a head that melts is not fresh iron', () => {
  const { state } = buildSimFromFile('scripts/melt-test.json');
  const head = state.thermalNodes.get('rv-1-lowerhead')!;
  head.temperature = 1700;
  const pour = (): { fe: number; slag: number; steel: number } => {
    const r = new CoriumRelocationRateOperator().computeRates(state), debris = r.thermalNodes.get('cb-1-corium-ex')!;
    return { fe: debris.dMetalFe ?? 0, slag: debris.dSlag ?? 0, steel: -r.thermalNodes.get(head.id)!.dMass! };
  };
  const clean = pour();
  assertBetween(clean.fe / clean.steel, 1 - 1e-9, 1 + 1e-9, 'iron from a clean head');
  head.steelOxidized = { 'convection-rv-1-lowerhead': 0.25 * head.initialMass! };
  const rusty = pour();
  assertBetween(rusty.fe / rusty.steel, 0.75 - 1e-9, 0.75 + 1e-9, 'iron from one a quarter rust');
  assertBetween(rusty.slag / rusty.steel, 0.25 - 1e-9, 0.25 + 1e-9, 'oxide from it');
  // Half of it gone, what is left is as rusty as it was
  head.mass *= 0.5;
  assertBetween(pour().fe / pour().steel, 0.75 - 1e-9, 0.75 + 1e-9, 'iron from the second half');
});

test('a lower head under melt has no steam to rust in', () => {
  const { state } = buildSimFromFile('scripts/melt-test.json');
  const head = state.thermalNodes.get('rv-1-lowerhead')!, pool = state.thermalNodes.get('cb-1-corium')!;
  head.temperature = 1500;
  const taken = (mass: number): number => {
    pool.mass = mass;
    const { steam } = steelReactions(state).find(f => f.conn.thermalNodeId === head.id)!.reaction;
    return steam.rate;
  };
  const open = taken(pool.initialMass ?? 1), half = taken(0.5 * 0.05 * 8000 * pool.surfaceArea);
  assert(open > 0, 'a bare head should react');
  assertBetween(half / open, 0.3, 0.7, 'with melt over about half of it');
  assert(taken(50e3) === 0, 'and with melt all over it');
});

report('Steel Oxidation');
