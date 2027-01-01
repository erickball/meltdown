/**
 * Steam and oxygen that hot cladding uses up within a step (starved-oxidant.ts).
 *
 * The plan a step makes for such a pool is held against the same pool followed
 * in steps of a thousandth of its lifetime by the live reaction. Then the
 * books: what the stages are given still closes on the reaction heat, and
 * takes up whatever a later stage's supply turns out to be.
 *
 * Usage: npx tsx scripts/test-starved-oxidant.ts
 */
import { buildSimFromFile, test, assert, assertBetween, report } from './lib/sim-harness';
import {
  AIR_REACTION_ENTHALPY, CladdingOxidationRateOperator, STEAM_REACTION_ENTHALPY, nodeHeatCapacity,
} from '../src/simulation/operators/rate-operators';
import { clearStarvedOxidant, feedStarvedMetal, planStarvedOxidant } from '../src/simulation/operators/starved-oxidant';
import { steelOf } from '../src/simulation/operators/steel-oxidation';
import { createGasComposition } from '../src/simulation/gas-properties';
import { createZeroRates, type StateRates } from '../src/simulation/rk45-solver';

const M = 0.018015;
type Oxidant = 'steam' | 'O2';
const op = new CladdingOxidationRateOperator();

/** Hot cladding in hydrogen, with `moles` of the oxidant in it. */
function core(oxidant: Oxidant, moles: number, T = 1700) {
  const { state } = buildSimFromFile('src/presets/pwr.json');
  const clad = [...state.thermalNodes.values()].filter(n => n.oxidation);
  // Zirconium's books alone: the vessel's steel would take its (tiny) share too
  state.convectionConnections = state.convectionConnections.filter(c => !steelOf(state.thermalNodes.get(c.thermalNodeId)!));
  const node = state.flowNodes.get(clad[0].oxidation!.associatedCoolantNode)!;
  for (const c of clad) { c.temperature = T; c.oxidation!.oxidizedFraction = 0.01; }
  const gas = 1e5 * node.volume / (8.31446 * T);
  Object.assign(node.fluid, { temperature: T, pressure: 1e5, phase: 'vapor', quality: 1, iceFraction: 0, gasVolume: node.volume });
  const put = (n: number): void => {
    const steam = oxidant === 'steam' ? n : 1e-9;
    node.fluid.ncg = createGasComposition({ H2: gas, O2: oxidant === 'O2' ? n : 0 });
    node.fluid.mass = steam * M;
    node.fluid.internalEnergy = gas * 20.8 * T + steam * M * 3e6;
  };
  put(moles);
  const gain = (r: StateRates): number => {
    const f = r.flowNodes.get(node.id);
    return oxidant === 'steam' ? (f?.dMass ?? 0) / M : f?.dNcg?.O2 ?? 0;
  };
  /** The other operators' part of a stage: `supply` mol/s coming in. */
  const supplied = (supply: number, r = createZeroRates()): StateRates => {
    const f = r.flowNodes.get(node.id) ?? { dMass: 0, dEnergy: 0 };
    if (oxidant === 'steam') f.dMass += supply * M;
    else { f.dNcg ??= createGasComposition({}); f.dNcg.O2 += supply; }
    r.flowNodes.set(node.id, f);
    return r;
  };
  const live = (n: number): number => { put(n); return -gain(op.computeRates(state)); };
  return { state, clad, node, put, gain, supplied, live };
}

for (const oxidant of ['steam', 'O2'] as const) {
  test(`${oxidant}: the planned gain is the live reaction's, followed finely`, () => {
    const n0 = 1e-3, c = core(oxidant, n0);
    const K = c.live(n0) / n0;
    assert(K > 1, `the case is meant to be a fast one, got ${K} per second`);
    for (const supply of [0, 0.3 * K * n0, 20 * K * n0]) {
      for (const lives of [2, 20, 500]) {
        const dt = lives / K, h = 1e-3 / K;
        let n = n0;
        clearStarvedOxidant(c.state);
        for (let t = 0; t < Math.min(lives, 30); t += 1e-3) {
          const half = n + 0.5 * h * (supply - c.live(n));
          n += h * (supply - c.live(half));
        }
        c.put(n0);
        const k0 = c.supplied(supply, op.computeRates(c.state));
        planStarvedOxidant(c.state, k0, dt);
        assert(c.node.starvedOxidant?.[oxidant] !== undefined, 'the pool should be planned');
        const end = n0 + dt * c.gain(k0);
        assert(end > -1e-12 * n0, `ends at ${end} mol`);
        assertBetween((end + 1e-3 * n0) / (n + 1e-3 * n0), 0.95, 1.05, `supply ${supply.toPrecision(2)}, ${lives} lives: ${end} against ${n} mol`);
      }
    }
  });

  test(`${oxidant}: a later stage's supply all reacts, and the heat adds up`, () => {
    const n0 = 1e-3, c = core(oxidant, n0), K = c.live(n0) / n0, dt = 1000 / K;
    c.put(n0);
    planStarvedOxidant(c.state, c.supplied(K * n0, op.computeRates(c.state)), dt);
    const planned = [K * n0, 1.7 * K * n0].map(supply => {
      const r = c.supplied(supply, op.computeRates(c.state));
      feedStarvedMetal(c.state, r);
      return { r, supply };
    });
    const [a, b] = planned.map(p => c.gain(p.r));
    assert(Math.abs(a - b) < 1e-9 * K * n0, `gain ${a} against ${b} mol/s with more supply`);
    for (const { r, supply } of planned) {
      const used = supply - c.gain(r);
      const heat = oxidant === 'steam' ? used / 2 * STEAM_REACTION_ENTHALPY : used * AIR_REACTION_ENTHALPY;
      const metal = c.clad.reduce((s, x) => s + (r.thermalNodes.get(x.id)?.dTemperature ?? 0) * nodeHeatCapacity(x), 0);
      assertBetween((metal + r.flowNodes.get(c.node.id)!.dEnergy) / heat, 1 - 1e-9, 1 + 1e-9, 'heat to metal and gas over reaction heat');
    }
  });

  test(`${oxidant}: a step that can follow the pool is left alone`, () => {
    const n0 = 1e-3, c = core(oxidant, n0), K = c.live(n0) / n0;
    c.put(n0);
    planStarvedOxidant(c.state, op.computeRates(c.state), 0.9 / K);
    assert(c.node.starvedOxidant?.[oxidant] === undefined, 'planned below its own lifetime');
  });
}

test('steam supplied to a pool of next to nothing brings its own energy, not the rounding of the gas', () => {
  const metalHeat = [1e-6, 1e-24, 1e-60].map(n0 => {
    const c = core('steam', n0), supply = 1e-3;
    planStarvedOxidant(c.state, c.supplied(supply, op.computeRates(c.state)), 1);
    const r = c.supplied(supply, op.computeRates(c.state));
    feedStarvedMetal(c.state, r);
    return c.clad.reduce((s, x) => s + (r.thermalNodes.get(x.id)?.dTemperature ?? 0) * nodeHeatCapacity(x), 0);
  });
  for (const q of metalHeat) assertBetween(q / metalHeat[0], 0.99, 1.01, `heat to the metal ${metalHeat} W`);
});

report('Starved Oxidant');
