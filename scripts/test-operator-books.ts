/**
 * What each operator takes from one place it puts in another: water, every gas's
 * atoms, and energy, one operator at a time. The plant's own ledger adds them all
 * up, so an error in one that is small beside a turbine's work does not show
 * there; and core melt, concrete attack and burning never start in a preset, so
 * they are built up here. (Burning hydrogen was found that way to give 14% more
 * heat than it holds.)
 *
 *   npx tsx scripts/test-operator-books.ts   (also part of `npm test`)
 */
import { test, assert, assertBetween, report, buildSimFromFile } from './lib/sim-harness';
import { nodeHeatCapacity, solidHeatContent } from '../src/simulation/operators/rate-operators';
import { HydrogenCombustionRateOperator } from '../src/simulation/operators/combustion';
import { CoriumRelocationRateOperator } from '../src/simulation/operators/corium';
import { McciRateOperator } from '../src/simulation/operators/mcci';
import { withInventory } from '../src/simulation/operators/flushed-node';
import { emptyGasComposition, mixtureEnergy, speciesEnergy, type GasComposition } from '../src/simulation/gas-properties';
import { saturatedVaporEnergy } from '../src/simulation/water-properties';
import type { SimulationState } from '../src/simulation/types';
import type { RateOperator, StateRates } from '../src/simulation/rk45-solver';

const WATER = 0.018015; // kg/mol

interface Book { net: number; gross: number }
/** Water, each gas and energy, over everything the plant holds. What has gone
 *  to a boundary node (the atmosphere) is in the flow nodes too. */
function books(state: SimulationState, r: StateRates): Record<string, Book> {
  const out: Record<string, Book> = {};
  const add = (what: string, x: number): void => {
    const b = out[what] ??= { net: 0, gross: 0 };
    b.net += x;
    b.gross += Math.abs(x);
  };
  for (const [, x] of r.flowNodes) {
    add('water', x.dMass);
    add('energy', x.dEnergy);
    for (const [gas, n] of Object.entries(x.dNcg ?? {})) add(gas, n as number);
  }
  for (const [id, x] of r.thermalNodes) {
    const node = state.thermalNodes.get(id)!;
    add('energy', nodeHeatCapacity(node) * x.dTemperature);
    if (x.dMass) { add('energy', x.dMass * solidHeatContent(node)); add('solid', x.dMass); }
  }
  return out;
}

/** Those that only move things about. */
const MOVERS = ['FluidFlow', 'PathDiffusion', 'Conduction', 'Convection', 'OTSG', 'PebbleSpill'];
for (const name of ['pwr', 'bwr', 'xe100']) {
  test(`${name}: what moves water, gas and heat about makes none`, () => {
    const sim = buildSimFromFile(`src/presets/${name}.json`);
    while (sim.state.time < 5 - 1e-6) sim.state = sim.solver.advance(sim.state, 1).state;
    let moving = 0;
    for (const op of (sim.solver as unknown as { rateOperators: RateOperator[] }).rateOperators) {
      if (!MOVERS.includes(op.name)) continue;
      for (const [what, b] of Object.entries(books(sim.state, op.computeRates(sim.state)))) {
        if (b.gross < 1e-9) continue;
        assert(Math.abs(b.net) < 1e-9 * b.gross + 1e-9, `${op.name} makes ${b.net.toPrecision(3)} of ${what} a second, moving ${b.gross.toPrecision(3)}`);
        moving++;
      }
    }
    assert(moving >= 5, `only ${moving} books had anything in them: have the operators been renamed?`);
  });
}

/** A core half melted, with a pool in the head, the head going and debris on
 *  the floor below. */
function melting(): SimulationState {
  const { state } = buildSimFromFile('scripts/melt-test.json');
  const solid = (id: string) => state.thermalNodes.get(id)!;
  const fuel = solid('cb-1-fuel'), clad = solid('cb-1-clad'), pool = solid('cb-1-corium'), head = solid('rv-1-lowerhead'), debris = solid('cb-1-corium-ex');
  fuel.temperature = clad.temperature = 2950;
  clad.oxidation!.oxidizedFraction = 0.3;
  Object.assign(pool, { temperature: 2900, mass: 15000, metal: { zr: 1500, fe: 200 }, slagMass: 0 });
  fuel.mass -= 12000;
  clad.mass -= 2000;
  head.temperature = 1690;
  Object.assign(debris, { temperature: 2400, mass: 8000, metal: { zr: 700, fe: 900 }, slagMass: 500 });
  return state;
}

test('a melting core loses nothing on its way down', () => {
  const state = melting(), r = new CoriumRelocationRateOperator().computeRates(state), b = books(state, r);
  assert(r.thermalNodes.get('cb-1-fuel')!.dMass! < -1 && r.thermalNodes.get('cb-1-corium-ex')!.dMass! > 1, 'the core is not melting and pouring');
  assert(Math.abs(b.solid.net) < 1e-9 * b.solid.gross, `${b.solid.net} kg/s made`);
  assert(Math.abs(b.energy.net) < 1e-6 * b.energy.gross, `${(b.energy.net / 1e6).toPrecision(3)} MW made of ${(b.energy.gross / 1e6).toPrecision(3)}`);
  // The metal that is still metal goes with it
  const zr = [...r.thermalNodes.values()].reduce((s, x) => s + (x.dMetalZr ?? 0), 0);
  assertBetween(zr / (-0.7 * r.thermalNodes.get('cb-1-clad')!.dMass!), 1 - 1e-9, 1 + 1e-9, 'zirconium arriving, of what the cladding lost');
});

test('concrete attack keeps its atoms and its mass', () => {
  const state = melting(), r = new McciRateOperator().computeRates(state);
  const debris = r.thermalNodes.get('cb-1-corium-ex')!, gas = r.flowNodes.get('bui-1')!, slab = r.thermalNodes.get('bui-1-basemat')!;
  const n = gas.dNcg!, lost = -slab.dMass!;
  assert(lost > 0.01 && n.H2 > 0 && n.CO > 0, 'the concrete is not being attacked');
  const out = gas.dMass + n.H2 * 0.002016 + n.CO * 0.02801 + n.CO2 * 0.04401;
  assertBetween((debris.dMass! + out) / lost, 0.999, 1.001, 'what the slab lost, found in the melt and the gas');
  // Oxygen the metal took: from water, one per hydrogen; from CO2, one per CO
  const took = 2 * -debris.dMetalZr! / 0.09122 + -debris.dMetalFe! / 0.055845;
  assertBetween((n.H2 + n.CO) / took, 0.999, 1.001, 'gas robbed of its oxygen, of what the metal took');
});

test('burning keeps its atoms, and gives the heat of formation', () => {
  const state = buildSimFromFile('scripts/melt-test.json').state, id = 'bui-1', node = state.flowNodes.get(id)!;
  const total = 40 * node.volume, T = 1100; // mol, hot enough to go by itself
  const mix: GasComposition = { ...emptyGasComposition(), N2: 0.55 * total, O2: 0.15 * total, H2: 0.12 * total, CO: 0.08 * total };
  const steam = 0.1 * total * WATER;
  state.flowNodes.set(id, withInventory(node, steam, steam * saturatedVaporEnergy(373) + steam * 1600 * (T - 373) + mixtureEnergy(mix, T), mix));
  const r = new HydrogenCombustionRateOperator().computeRates(state).flowNodes.get(id);
  assert(r && r.dNcg!.H2 < -1e-3 && r.dNcg!.CO < -1e-3, 'it is not burning');
  const n = r.dNcg!, made = r.dMass / WATER;
  assertBetween(made / -n.H2, 0.999, 1.001, 'steam made per hydrogen burnt');
  assertBetween(n.CO2 / -n.CO, 1 - 1e-9, 1 + 1e-9, 'CO2 made per CO burnt');
  assertBetween((made + 2 * n.CO2) / (-n.CO - 2 * n.O2), 0.999, 1.001, 'oxygen atoms out per one in');
  // Shut in at 298 K, steam still steam: 240.6 and 281.7 kJ/mol. What the products and
  // the reactants hold there comes off the node's own scales. (The operator uses the
  // heats at constant pressure, half a percent more.)
  const holds = (gas: keyof GasComposition): number => n[gas] * speciesEnergy(gas, 298.15);
  const release = r.dEnergy - r.dMass * saturatedVaporEnergy(298.15) - holds('H2') - holds('CO') - holds('O2') - holds('CO2');
  assertBetween(release / (-n.H2 * 240.6e3 - n.CO * 281.7e3), 0.99, 1.01, 'heat released, of the heats of formation');
});

report('operator books');
