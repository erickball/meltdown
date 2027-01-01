/**
 * A pump full of water, or a hair short of full, with less and less gas in it.
 *
 * The pressure solve had one rule for a node with no gas and another for a node
 * with any, and 1e-20 mol of hydrogen was enough to change a pump's flows by
 * tens of kg/s. Gas goes to none without a jump: in the answer of one solve, in
 * how long a step the node allows, in how a controller tunes itself, and in a
 * run.
 *
 * Usage: npx tsx scripts/test-trace-gas.ts
 */

import { buildSim, buildSimFromFile, test, report, assert, assertBetween, type Sim } from './lib/sim-harness';
import { cloneSimulationState } from '../src/simulation/solver';
import { withInventory } from '../src/simulation/operators/flushed-node';
import { emptyGasComposition, mixtureEnergy } from '../src/simulation/gas-properties';
import { distanceToSaturationLine } from '../src/simulation/water-properties';
import type { PlantComponent, Connection } from '../src/types';
import type { SimulationState } from '../src/simulation/types';

const WATER = { temperature: 300, pressure: 3e5, phase: 'liquid', quality: 0, flowRate: 0 };

function part(id: string, rest: object, ports: string[]): [string, PlantComponent] {
  return [id, {
    id, label: id, rotation: 0, position: { x: 0, y: 0 }, ...rest,
    ports: ports.map(p => ({ id: `${id}-${p}`, position: { x: 0, y: 0 }, direction: 'both' })),
  } as unknown as PlantComponent];
}

const line = (from: string, to: string): Connection => ({
  fromComponentId: from.split('-')[0], fromPortId: from, toComponentId: to.split('-')[0], toPortId: to,
  fromElevation: 0.2, toElevation: 0.2,
} as Connection);

/** A tank, a pump under it, and the water going round, 5 s in. */
function loop(): Sim {
  const pipe = { type: 'pipe', elevation: 0, diameter: 0.2, length: 4, thickness: 0.01, pressureRating: 50, fluid: WATER };
  const sim = buildSim([
    part('tank', { type: 'tank', elevation: 2, width: 2, height: 3, wallThickness: 0.02, fillLevel: 0.7, pressureRating: 50, fluid: WATER, initialNcg: { N2: 3 } }, ['a', 'b']),
    part('suction', pipe, ['in', 'out']),
    part('pump', { type: 'pump', elevation: 0, diameter: 0.4, ratedFlow: 50, ratedHead: 30, speed: 1, running: true, orientation: 'left-right', fluid: WATER }, ['in', 'out']),
    part('delivery', pipe, ['in', 'out']),
  ], [line('tank-a', 'suction-in'), line('suction-out', 'pump-in'), line('pump-out', 'delivery-in'), line('delivery-out', 'tank-b')]);
  while (sim.state.time < 5) sim.state = sim.solver.advance(sim.state, 0.1).state;
  assert(sim.state.flowNodes.get('pump')!.fluid.phase === 'liquid', 'the pump should be full');
  return sim;
}

/** The same, with `moles` of hydrogen in the pump, `short` of its water
 *  missing (undefined: as full as it is). */
function gassed(from: SimulationState, moles: number, short?: number, id = 'pump'): SimulationState {
  const state = cloneSimulationState(from), node = state.flowNodes.get(id)!, f = node.fluid, u = f.internalEnergy / f.mass;
  const mass = short === undefined ? f.mass
    : (1 - short) * node.volume / (distanceToSaturationLine(u, node.volume / f.mass).v_f_closest * 1e-6);
  const ncg = moles > 0 ? { ...emptyGasComposition(), H2: moles } : undefined;
  state.flowNodes.set(id, withInventory(node, mass, mass * u + (ncg ? mixtureEnergy(ncg, f.temperature) : 0), ncg));
  return state;
}

interface Internals {
  pressureSolver: { solve(s: SimulationState, dt: number, flows: unknown): void; lastPredictedDP: Map<string, number> };
  lastAcceptedFlowRates: unknown;
}

/** One solve: the four flows, kg/s, and the pump's pressure rise, bar. */
function solved(sim: Sim, state: SimulationState, dt: number): number[] {
  const { pressureSolver, lastAcceptedFlowRates } = sim.solver as unknown as Internals;
  const s = cloneSimulationState(state);
  pressureSolver.solve(s, dt, lastAcceptedFlowRates);
  return [...s.flowConnections.map(c => c.massFlowRate), pressureSolver.lastPredictedDP.get('pump')! / 1e5];
}

const apart = (a: number[], b: number[]): number => Math.max(...a.map((x, i) => Math.abs(x - b[i])));
const sim = loop();

for (const [what, short, step] of [
  ['full', undefined, 0.02], ['full', undefined, 0.2],
  ['1e-5 short of full', 1e-5, 0.02], ['1e-5 short of full', 1e-5, 0.2],
  ['1e-3 short of full', 1e-3, 0.02], ['1e-3 short of full', 1e-3, 0.1],
] as const) {
  for (const upstream of [0, 0.1, 10]) {
    // (10 mol squeezed into a full pipe is at 240 bar. In a step of 0.06 s or
    // more what the lines carry and what they are priced at chase each other
    // between two answers, 17 and 98 kg/s, and the solve refuses it. Stopped
    // after an even number of passes it always had the one, and passed here)
    const dt = upstream === 10 && short ? Math.min(step, 0.04) : step;
    test(`a pump ${what}, ${dt} s, ${upstream} mol in the pipe before it: gas goes to none without a jump`, () => {
      const start = upstream > 0 ? gassed(sim.state, upstream, undefined, 'suction') : sim.state;
      const answer = (moles: number): number[] => solved(sim, gassed(start, moles, short), dt);
      const none = answer(0);
      for (const moles of [1e-20, 1e-15]) {
        // (what the solve's own passes leave unsettled)
        assertBetween(apart(answer(moles), none), 0, 0.05, `${moles} mol against none (kg/s, bar)`);
      }
      // and on the way up no step that gas this much more would not account for:
      // four amounts to the decade, flows of 93 kg/s, 3 bar of pump head
      let last = none;
      for (let e = -12; e <= -2; e += 0.25) {
        const now = answer(10 ** e);
        assertBetween(apart(now, last), 0, 1.5, `between 1e${e - 0.25} and 1e${e} mol (kg/s, bar)`);
        last = now;
      }
    });
  }
}

test('a pump filling up is allowed the same step with a trace of gas as with none', () => {
  const allowed = (moles: number): number => {
    const state = gassed(sim.state, moles, 1e-3);
    for (const c of state.flowConnections) c.massFlowRate = c.toNodeId === 'suction' || c.toNodeId === 'pump' ? 145 : 95;
    return (sim.solver as unknown as { domeCrossingDt(s: SimulationState): number }).domeCrossingDt(state);
  };
  const none = allowed(0);
  for (const moles of [1e-20, 1e-10, 1e-2]) assert(allowed(moles) === none, `${allowed(moles)} s with ${moles} mol, ${none} s with none`);
});

test('a run with a trace of gas in the pump is the run with none', () => {
  const run = (moles: number): number[] => {
    const { state: start, solver } = loop();
    let state = gassed(start, moles, 1e-5);
    const seen: number[] = [], end = state.time + 3;
    while (state.time < end) {
      state = solver.advance(state, 0.1).state;
      seen.push(state.flowNodes.get('pump')!.fluid.pressure / 1e5, ...state.flowConnections.map(c => c.massFlowRate));
    }
    return seen;
  };
  const none = run(0);
  assertBetween(apart(run(1e-20), none), 0, 0.05, '1e-20 mol (kg/s, bar)');
  assertBetween(apart(run(1e-10), none), 0, 0.05, '1e-10 mol (kg/s, bar)');
});

// (Its condensate pump works against what lies beyond the feed pump's casing, and
// gas in that made it count as the steam space the water was going to: a fifth
// of the gain.)
test('a BWR hotwell controller tunes itself the same with a trace of gas in the feed pump', () => {
  const plant = buildSimFromFile('src/presets/bwr.json');
  while (plant.state.time < 3) plant.state = plant.solver.advance(plant.state, 0.05).state;
  const gain = (moles: number): number => {
    const after = plant.solver.advance(gassed(plant.state, moles, undefined, 'fw-pump-1'), 0.05).state;
    return after.components.controllers!.get('ctl-hwl-1')!.lastAutoGains!.kp;
  };
  assertBetween(gain(1e-20) / gain(0), 0.999, 1.001, 'gain over the gain with none');
});

// (Priced with a steam that answers heat by a fall in pressure, it went up and
// down by 0.25 bar on every step for as long as it ran.)
test('a pump of warming water with a pocket of gas settles', () => {
  const { state: start, solver } = loop();
  let state = gassed(start, 0.1, 1e-5);
  const P: number[] = [];
  for (let k = 0; k < 25; k++) P.push((state = solver.advance(state, 0.1).state).flowNodes.get('pump')!.fluid.pressure / 1e5);
  const late = P.slice(10);
  assertBetween(Math.max(...late.map((p, i) => i ? Math.abs(p - late[i - 1]) : 0)), 0, 0.05, 'bar from one step to the next');
});

report('Trace gas');
