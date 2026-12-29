/**
 * Relief valves and blowout panels act at the pressure they are set for,
 * however long the steps are. They act when a step ends, which put them up to
 * a whole step late; the step now ends where the pressure is heading for the
 * mark (ControlSystemOperator.nextEvent), and how far off it that was is part
 * of the step's error (stepError).
 *
 *   npx tsx scripts/test-relief-timing.ts   (also part of `npm test`)
 */
import { test, assert, report, buildSimFromFile } from './lib/sim-harness';
import { ControlSystemOperator } from '../src/simulation';
import { serializeSimulationState, deserializeSimulationState } from '../src/simulation/serialization';
import type { SimulationState, ValveState } from '../src/simulation/types';

const VALVE = 'val-prel-1';

await test('Xe-100 tube rupture: the helium relief lifts and reseats at its marks, for no more steps', () => {
  const settings = { minDt: 1e-6, relTol: 1e-3 };
  const start = buildSimFromFile('src/presets/xe100-sgtr.json', settings);
  start.state = start.solver.advance(start.state, 80).state;
  const saved = JSON.stringify(serializeSimulationState(start.state));
  const run = (above: number) => {
    const sim = buildSimFromFile('src/presets/xe100-sgtr.json', settings);
    sim.state = deserializeSimulationState(JSON.parse(saved));
    const valve = sim.state.components.valves.get(VALVE)!;
    const pressure = (s: SimulationState) => s.flowNodes.get(valve.relief!.senseNodeId)!.fluid.pressure;
    valve.relief = { ...valve.relief!, setpoint: pressure(sim.state) + above };
    let open = false, steps = 0;
    const off: number[] = [];
    sim.solver.onSubstepComplete = s => {
      steps++;
      const v = s.components.valves.get(VALVE)!;
      if (v.reliefOpen === open || v.reliefOpen === undefined) return;
      open = v.reliefOpen;
      const mark = v.relief!.setpoint * (open ? 1 : 1 - v.relief!.blowdown);
      off.push(Math.abs(pressure(s) / mark - 1));
    };
    sim.state = sim.solver.advance(sim.state, 7).state;
    return { off, steps };
  };
  const lifting = run(0.5e5), shut = run(1e9);
  console.log(`      off by ${lifting.off.map(x => (100 * x).toFixed(3) + '%').join(', ')}; ${lifting.steps} steps, ${shut.steps} without a lift`);
  assert(lifting.off.length === 2, `expected a lift and a reseat, got ${lifting.off.length} changes`);
  assert(Math.max(...lifting.off) < 1e-3, 'it acted more than 0.1% off its mark');
  assert(lifting.steps < 1.3 * shut.steps + 10, `${lifting.steps} steps against ${shut.steps} without a lift`);
});

/** One valve on a node of the plant, whose pressure the test sets. */
function rig(kind: 'relief' | 'blowout') {
  const state = buildSimFromFile('src/presets/xe100-sgtr.json').state;
  state.components.controllers = new Map();
  const valve = state.components.valves.get(VALVE)!;
  const node = valve.relief!.senseNodeId, other = [...state.flowNodes.keys()].find(id => id !== node)!;
  state.components.valves = new Map([[VALVE, valve]]);
  if (kind === 'relief') valve.relief = { ...valve.relief!, setpoint: 100e5, blowdown: 0.05 };
  else {
    valve.relief = undefined;
    valve.blowout = { fromNodeId: node, toNodeId: other, differential: 100e5, ratedDifferential: 100e5, scatter: 0 };
    state.flowNodes.get(other)!.fluid.pressure = 0;
  }
  const op = new ControlSystemOperator();
  let s = state;
  /** The valve after a step of dt that ends at this pressure, and what the step got wrong. */
  const step = (pressure: number, dt: number): { valve: ValveState; error: number; during: number } => {
    op.beginStep(s, dt);
    const during = s.components.valves.get(VALVE)!.position;
    s.flowNodes.get(node)!.fluid.pressure = pressure;
    const error = op.stepError(s, dt).relative;
    s = op.applyConstraints(s, dt);
    return { valve: s.components.valves.get(VALVE)!, error, during };
  };
  step(90e5, 1);
  for (let P = 91; P <= 98; P++) step(P * 1e5, 1);   // rising a bar a second
  return { step, next: () => op.nextEvent(s).dt };
}

for (const kind of ['relief', 'blowout'] as const) {
  const isOpen = (v: ValveState): boolean => !!(kind === 'relief' ? v.reliefOpen : v.blowoutOpen);

  await test(`${kind}: the step ends where the pressure gets to the mark, and it acts there`, () => {
    const { step, next } = rig(kind);
    const due = next();
    assert(Math.abs(due - 2) < 0.1, `2 bar to go at 1 bar/s, but due in ${due.toFixed(2)} s`);
    const at = step(99.98e5, due);
    assert(isOpen(at.valve), 'due, and a hair short, it should have acted');
    assert(at.error > 1.9e-4 && at.error < 2.1e-4, `the shortfall is part of the error: ${at.error}`);
    const after = step(99e5, 0.6);
    assert(Math.abs(after.during - 0.75) < 1e-9, `it is 3/4 open on average over twice its stroke, got ${after.during}`);
    assert(after.valve.position === 1, 'and open at the end');
  });

  await test(`${kind}: a jump past the mark is the step's error, one short of it is not`, () => {
    assert(rig(kind).step(99e5, 1).error === 0, 'nothing was due and nothing was passed');
    const jump = rig(kind).step(103e5, 1);
    assert(Math.abs(jump.error - 0.03) < 1e-9, `3% past the mark, got ${jump.error}`);
  });
}

report('Relief valve timing');
