/**
 * The slopes the flow solve is built on, against the water properties they are
 * slopes of: how a node's pressure answers heat (dP/dU) and its own fluid
 * arriving (dP/dm), at fixed volume, over every phase and the whole range of
 * temperature and pressure plants run in.
 *
 * Each is written out in closed form or read off the tables somewhere in
 * pressure-solver.ts, and a wrong one shows in a plant only as flows a little
 * off on every step. The heat slope of water was a third too steep at reactor
 * temperature for three days, and that of steam 15% too shallow at 70 bar for
 * longer, with every plant test passing.
 *
 * (The saturation table is straight lines between its rows, so the slope of a wet
 * mixture steps at each: by 2% where it is coldest, 0.3 K from row to row.)
 *
 *   npx tsx scripts/test-pressure-slopes.ts   (also part of `npm test`)
 */
import { test, assert, report, buildSimFromFile } from './lib/sim-harness';
import { withInventory } from '../src/simulation/operators/flushed-node';
import { emptyGasComposition, mixtureEnergy, scaleComposition, totalMass, type GasComposition } from '../src/simulation/gas-properties';
import {
  calculateState, liquidCv, bulkModulus, saturatedLiquidDensity, saturatedLiquidEnergy, saturatedVaporDensity, saturatedVaporEnergy,
} from '../src/simulation/water-properties';
import type { FlowNode, SimulationState } from '../src/simulation/types';

interface Solver {
  energyComplianceSlope(n: FlowNode): { beta: number };
  getEffectiveBulkModulus(n: FlowNode, rho: number): number;
  gasCushion(n: FlowNode): { perKgWater: number } | null;
  referenceEnthalpy(n: FlowNode): number;
  solve(s: SimulationState, dt: number, ...rest: unknown[]): unknown;
  lastClosure: { ids: string[]; c: Float64Array; beta: Float64Array };
  lastSecantNodes: Map<string, string>;
}
const PWR = 'src/presets/pwr.json';
const sim = buildSimFromFile(PWR);
const solver = (sim.solver as unknown as { pressureSolver: Solver }).pressureSolver;

const V = 10;
const holding = (mass: number, energy: number, T: number, ncg?: GasComposition): FlowNode => withInventory({
  id: 'n', label: 'n', volume: V, height: 2, hydraulicDiameter: 2, flowArea: 5, elevation: 0,
  fluid: { mass, internalEnergy: energy, temperature: T, pressure: 1e5, phase: 'liquid', quality: 0, flowRate: 0 },
} as unknown as FlowNode, mass, energy, ncg);

/** What the properties say, by differences that stay in the node's phase. */
function real(node: FlowNode): { heat: number; mass: number } {
  const f = node.fluid, vapor = f.phase === 'vapor', liquid = f.phase === 'liquid';
  const per = vapor && f.ncg ? f.mass + totalMass(f.ncg) : f.mass;
  const P = (share: number, dU: number): number => {
    const s = withInventory(node, f.mass * (1 + share), f.internalEnergy + dU, vapor && f.ncg ? scaleComposition(f.ncg, 1 + share) : f.ncg).fluid;
    assert(s.phase === f.phase, `the difference leaves the ${f.phase} at ${f.temperature} K`);
    return s.pressure;
  };
  const h = solver.referenceEnthalpy(node);
  // A full pipe stays full if it is warmed or filled
  const back = liquid ? 0 : 1, share = liquid ? 1e-5 : 3e-4;
  const dU = liquid ? f.mass * (f.temperature < 277.13 ? -40 : 40) : 3e-4 * Math.abs(f.internalEnergy);
  return {
    heat: (P(0, dU) - P(0, -back * dU)) / ((1 + back) * dU),
    mass: (P(share, share * per * h) - P(-back * share, -back * share * per * h)) / ((1 + back) * share * per),
  };
}

function check(what: string, node: FlowNode, phase: string, heatWithin: number, massWithin: number): void {
  const f = node.fluid;
  assert(f.phase === phase, `${what} came out ${f.phase}`);
  const per = phase === 'vapor' && f.ncg ? f.mass + totalMass(f.ncg) : f.mass;
  const is = real(node);
  const heat = solver.energyComplianceSlope(node).beta / is.heat;
  const mass = (solver.getEffectiveBulkModulus(node, per / V) / per + (solver.gasCushion(node)?.perKgWater ?? 0)) / is.mass;
  const at = `${what}, ${(f.pressure / 1e5).toPrecision(4)} bar`;
  assert(Math.abs(heat - 1) < heatWithin, `${at}: dP/dU is ${heat.toFixed(3)} of what it should be`);
  assert(Math.abs(mass - 1) < massWithin, `${at}: dP/dm is ${mass.toFixed(3)} of what it should be`);
}
const nitrogen = (n: number): GasComposition => ({ ...emptyGasComposition(), N2: n });
const helium = (n: number): GasComposition => ({ ...emptyGasComposition(), He: n });

test('water', () => {
  for (const T of [275, 285, 300, 330, 360, 400, 440, 480, 520, 560, 590, 610]) {
    for (const over of [3e4, 2e5, 2e6, 7e6]) {
      const m = V * saturatedLiquidDensity(T) / (1 - over / bulkModulus(T - 273.15));
      check(`water at ${T} K, ${over / 1e5} bar above boiling`, holding(m, m * saturatedLiquidEnergy(T), T), 'liquid', 0.01, 0.06);
    }
  }
});

test('water and steam', () => {
  for (const T of [300, 330, 373, 450, 520, 560, 600, 640]) {
    for (const x of [0.01, 0.1, 0.5, 0.95]) {
      const m = V / ((1 - x) / saturatedLiquidDensity(T) + x / saturatedVaporDensity(T));
      check(`${100 * x}% steam at ${T} K`, holding(m, m * ((1 - x) * saturatedLiquidEnergy(T) + x * saturatedVaporEnergy(T)), T), 'two-phase', 0.03, 0.03);
    }
  }
});

test('a cold mixture, wherever it falls between the rows of the table', () => {
  for (let T = 276; T < 340; T += 0.37) {
    const x = 0.5, m = V / ((1 - x) / saturatedLiquidDensity(T) + x / saturatedVaporDensity(T));
    check(`half steam at ${T.toFixed(2)} K`, holding(m, m * ((1 - x) * saturatedLiquidEnergy(T) + x * saturatedVaporEnergy(T)), T), 'two-phase', 0.03, 0.03);
  }
});

test('steam', () => {
  for (const T of [300, 373, 450, 520, 560, 600, 630]) {
    for (const [thinner, more] of [[1.02, 2e4], [1.3, 2e5], [2, 6e5]]) {
      const m = V * saturatedVaporDensity(T) / thinner;
      check(`steam ${thinner} times as thin as at ${T} K`, holding(m, m * (saturatedVaporEnergy(T) + more), T + 30), 'vapor', 0.01, T > 600 ? 0.1 : 0.05);
    }
  }
});

test('with gas in it', () => {
  for (const T of [300, 360, 440]) {
    for (const n of [1, 400]) {
      const gas = nitrogen(n), U = mixtureEnergy(gas, T);
      const wet = 0.9 * V * saturatedLiquidDensity(T);
      check(`tank nine tenths full at ${T} K under ${n} mol of N2`, holding(wet, wet * saturatedLiquidEnergy(T) + U, T, gas), 'two-phase', 0.05, 0.05);
      const m = V / (0.7 / saturatedLiquidDensity(T) + 0.3 / saturatedVaporDensity(T));
      check(`30% steam at ${T} K with ${n} mol of N2`,
        holding(m, m * (0.7 * saturatedLiquidEnergy(T) + 0.3 * saturatedVaporEnergy(T)) + U, T, gas), 'two-phase', 0.05, 0.05);
    }
  }
  // Full of water, with the gas in a pocket it squeezes open
  for (const T of [300, 440, 566]) {
    for (const n of [1e-8, 1e-3, 1, 100]) {
      for (const over of [1e5, 5e5, 4e6]) {
        const m = V * saturatedLiquidDensity(T) / (1 - over / bulkModulus(T - 273.15));
        check(`full at ${T} K, ${over / 1e5} bar above boiling, with ${n} mol of N2`,
          holding(m, m * saturatedLiquidEnergy(T) + mixtureEnergy(nitrogen(n), T), T, nitrogen(n)), 'liquid', 0.05, 0.05);
      }
    }
  }
  for (const T of [300, 600, 1000]) {
    for (const n of [400, 12000]) {
      check(`${n} mol of helium with a gram of steam at ${T} K`, holding(1e-3, 2600 + mixtureEnergy(helium(n), T), T, helium(n)), 'vapor', 0.01, 0.01);
    }
  }
  for (const n of [100, 3000]) {
    const m = V * saturatedVaporDensity(560) / 1.3;
    check(`steam with ${n} mol of N2`, holding(m, m * (saturatedVaporEnergy(560) + 2e5) + mixtureEnergy(nitrogen(n), 640), 640, nitrogen(n)), 'vapor', 0.01, 0.05);
  }
});

test('the heat capacity of water', () => {
  for (const T of [280, 330, 440, 520, 560, 600, 630]) {
    const m = 1.003 * V * saturatedLiquidDensity(T), U = m * saturatedLiquidEnergy(T), dU = m * 400;
    const is = dU / (calculateState(m, U + dU, V).temperature - calculateState(m, U, V).temperature) / m;
    assert(Math.abs(liquidCv(T) / is - 1) < 0.02, `${T} K: ${liquidCv(T).toFixed(0)} J/kg-K, warming it takes ${is.toFixed(0)}`);
  }
});

test('and what a solve ends up using, once it has adjusted them', () => {
  let state = sim.state, checked = 0;
  for (const t of [20, 40, 60]) {
    while (state.time < t - 1e-6) state = sim.solver.advance(state, 1).state;
    const solve = solver.solve.bind(solver);
    let from = state, dt = NaN;
    solver.solve = (s, step, ...rest) => {
      from = structuredClone(s);
      dt = step;
      return solve(s, step, ...rest);
    };
    sim.solver.advance(structuredClone(state), 0.2);
    solver.solve = solve;
    const { ids, c, beta } = solver.lastClosure;
    for (const [i, id] of ids.entries()) {
      const node = from.flowNodes.get(id)!, f = node.fluid;
      // (Where it priced a finite step and not a slope there is nothing to compare)
      if (node.layers || solver.lastSecantNodes.has(id) || (f.phase !== 'liquid' && f.phase !== 'vapor') || (f.ncg && totalMass(f.ncg) > 0)) continue;
      const is = real(node);
      const heat = beta[i] / is.heat, mass = 1 / (c[i] * dt) / is.mass;
      assert(Math.abs(heat - 1) < 0.02 && Math.abs(mass - 1) < 0.06, `${id} at ${t} s, ${f.phase} at ${f.temperature.toFixed(0)} K: ${heat} of dP/dU, ${mass} of dP/dm`);
      checked++;
    }
  }
  assert(checked >= 20, `only ${checked} rows to check`);
});

report('Pressure slopes');
