/**
 * Reactor power against the length of the step. Power follows the coolant in
 * the core at once, and the flow solve decides how much there is, so what that
 * solve gets wrong shows in the power first.
 *
 *   npx tsx scripts/test-power-step-error.ts   (also part of `npm test`)
 */
import { test, assert, report, buildSimFromFile } from './lib/sim-harness';
import { withInventory } from '../src/simulation/operators/flushed-node';
import type { Misplaced } from '../src/simulation/operators/pressure-solver';
import type { ConstraintOperator } from '../src/simulation/rk45-solver';
import type { SimulationState } from '../src/simulation/types';

const PWR = 'src/presets/pwr.json';
type Insides = {
  constraintOperators: ConstraintOperator[];
  config: { relTol: number; closureTol: number; maxDt: number };
  currentDt: number;
};

const sim = buildSimFromFile(PWR);
let state = sim.state;
const runTo = (t: number): void => { while (state.time < t - 1e-6) state = sim.solver.advance(state, 1).state; };
const insides = sim.solver as unknown as Insides;

/** Over how many starts, because one is luck: a single half second comes out
 *  anything from 0 to 0.16% off. */
const STARTS = [20, 24, 28, 32, 36, 40, 44, 48, 52, 56, 60];
await test('a half-second step gives a PWR the power that short steps do', () => {
  const run = (steps: number): number => {
    const s = buildSimFromFile(PWR), inner = s.solver as unknown as Insides;
    Object.assign(inner.config, { relTol: 1, closureTol: 1, maxDt: 0.5 / steps * 1.0001 });
    inner.currentDt = 0.5 / steps;
    s.solver.setFlowRatesContext(sim.solver.getFlowRatesContext());
    let at = structuredClone(state);
    for (let i = 0; i < steps; i++) at = s.solver.advance(at, 0.5 / steps).state;
    return at.neutronics.power;
  };
  const off = STARTS.map(t => { runTo(t); return run(1) / run(20) - 1; });
  const rms = Math.sqrt(off.reduce((sum, x) => sum + x * x, 0) / off.length);
  console.log(`      off by ${off.map(x => (100 * x).toFixed(3)).join(', ')}%`);
  assert(rms < 1e-3, `off by ${(100 * rms).toFixed(3)}% rms`);
});

await test('the step is told what misplaced coolant does to the power', () => {
  const kinetics = insides.constraintOperators.find(o => o.name === 'Neutronics')!;
  const id = state.neutronics.coolantNodeId!, node = state.flowNodes.get(id)!;
  const powerWith = (kg: number, J: number): number => {
    const moved: SimulationState = { ...state, neutronics: { ...state.neutronics }, flowNodes: new Map(state.flowNodes) };
    moved.flowNodes.set(id, withInventory(node, node.fluid.mass + kg, node.fluid.internalEnergy + J, node.fluid.ncg));
    return kinetics.applyConstraints(moved).neutronics.power;
  };
  for (const [water, energy] of [[5, 5 * 1.3e6], [-5, -5 * 1.3e6], [0, 2e7]]) {
    const told = kinetics.stepError!(state, 0.5, new Map<string, Misplaced>([[id, { water, gas: 0, energy }]])).relative;
    const real = Math.abs(powerWith(water, energy) / powerWith(0, 0) - 1);
    assert(real > 1e-5 && Math.abs(told / real - 1) < 0.05, `${water} kg, ${energy} J: told ${told}, really ${real}`);
  }
  assert(kinetics.stepError!(state, 0.5, new Map()).relative === 0, 'nothing misplaced, nothing wrong');
});

report('Power and the length of the step');
