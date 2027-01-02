/**
 * Control loops act continuously, and how long the steps are does not decide
 * when. They used to scan at the first step boundary past their period, which
 * no error estimate sees: it put the BWR's startup power up to 9% out, behind a
 * 500 ms cap on every step. Nothing caps a step now but its own error, so this
 * holds both: the loops do what they do in short steps, and steps are long.
 *
 *   npx tsx scripts/test-continuous-loops.ts   (also part of `npm test`)
 */
import { test, assert, report, buildSimFromFile } from './lib/sim-harness';
import { serializeSimulationState, deserializeSimulationState } from '../src/simulation/serialization';
import type { SimulationState } from '../src/simulation/types';

/** A preset run on from `from` s, in 40 ms steps and in whatever steps its error
 *  allows, up to `longest`. */
function compare(preset: string, from: number, span: number, upset?: (s: SimulationState) => void, longest?: number) {
  const build = (maxDt?: number) =>
    buildSimFromFile(`src/presets/${preset}.json`, { minDt: 1e-6, relTol: 1e-3, ...(maxDt ? { maxDt } : {}) });
  const start = build(0.1);
  start.state = start.solver.advance(start.state, from).state;
  upset?.(start.state);
  const saved = JSON.stringify(serializeSimulationState(start.state));
  const run = (maxDt?: number) => {
    const sim = build(maxDt), at: SimulationState[] = [];
    sim.state = deserializeSimulationState(JSON.parse(saved));
    for (let i = 0; i < 8; i++) at.push(sim.state = sim.solver.advance(sim.state, span / 8).state);
    return { at, steps: sim.solver.getMetrics().totalSteps };
  };
  const fine = run(0.04), free = run(longest);
  const worst = (of: (s: SimulationState) => number): number =>
    Math.max(...free.at.map((s, i) => Math.abs(of(s) / of(fine.at[i]) - 1)));
  return { steps: free.steps, worst, seen: [...fine.at, ...free.at] };
}

await test('BWR startup: power is what short steps give', () => {
  // The governor loop is still ringing from the start here, which carries small
  // differences along. They grow with the step, which no error estimate sees:
  // 0.1% at 0.1 s, 0.2% to 0.7% at 0.2 s, and in free steps of up to 0.5 s
  // 0.1% to 1%, with where the run starts, so each is taken over three starts.
  for (const [longest, limit, starts] of [[0.2, 5e-3, [18, 20, 22]], [undefined, 1e-2, [18, 20, 22]]] as const) {
    const off = starts.map(from => {
      const { steps, worst } = compare('bwr', from, 8, undefined, longest), power = worst(s => s.neutronics.power);
      console.log(`      from ${from} s, steps ${longest ? `up to ${longest} s` : 'free'}: ${steps} for 8 s, power within ${(100 * power).toFixed(3)}%`);
      return power;
    });
    const rms = Math.sqrt(off.reduce((sum, x) => sum + x * x, 0) / off.length);
    assert(rms < limit, `power is ${(100 * rms).toFixed(2)}% off what short steps give`);
  }
});

await test('BWR on its rods: the demand is solved with the power it causes, so they do not chatter', () => {
  const { steps, worst } = compare('bwr', 60, 6);
  const power = worst(s => s.neutronics.power);
  console.log(`      ${steps} steps for 6 s, power within ${(100 * power).toFixed(3)}%`);
  assert(steps < 60, `${steps} steps for 6 s`);
  assert(power < 2e-3, `power is ${(100 * power).toFixed(2)}% off what short steps give`);
});

await test('Xe-100, governor shut: the bypass catches the header the same in long steps', () => {
  // Shut as far as the bypass can catch by itself. Further (5%) and the tube
  // reaches the safety valves' 185 bar inside the run: they lift and reseat, and
  // then even 10 and 40 ms steps differ by more than the limit below.
  const { steps, worst, seen } = compare('xe100', 6, 8, s => {
    const governor = [...s.components.controllers.values()].find(c => c.actuator.kind === 'governor-valve')!;
    governor.mode = 'manual';
    governor.manualOutput = 0.1;
  });
  const header = worst(s => s.flowNodes.get('pipe-ms-1')!.fluid.pressure);
  console.log(`      ${steps} steps for 8 s, header pressure within ${(100 * header).toFixed(3)}%`);
  const relief = Math.max(...seen.flatMap(s => s.flowConnections
    .filter(c => c.id.includes('mssv')).map(c => Math.abs(c.massFlowRate))));
  assert(relief < 0.1, `a safety valve is passing ${relief.toFixed(1)} kg/s: the bypass has not caught the header`);
  const bypass = Math.max(...seen.map(s => s.components.valves.get('val-msv-1')!.position));
  assert(bypass > 0.2, `the bypass only opened to ${(100 * bypass).toFixed(0)}%`);
  assert(header < 3e-3, `header pressure is ${(100 * header).toFixed(2)}% off what short steps give`);
});

await test('Xe-100 at power: loops with nothing to do cost no steps', () => {
  // From just after the rods' second small pull (8.5 s): each one costs about five steps
  const { steps, worst, seen } = compare('xe100', 9, 4);
  const rods = seen.map(s => s.neutronics.controlRodPosition);
  assert(Math.max(...rods) - Math.min(...rods) < 1e-6, 'the rods moved, so their loop had something to do: start this test at another time');
  assert(steps < 20, `${steps} steps for 4 s`);
  const power = worst(s => s.neutronics.power);
  assert(power < 2e-3, `power is ${(100 * power).toFixed(2)}% off what short steps give`);
});

report('Continuous control loops');
