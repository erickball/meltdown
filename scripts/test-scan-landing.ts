/**
 * A step lands on the time a control loop is due to scan, so when the loops act
 * does not depend on how long the steps are. Loops used to scan at the first
 * step boundary past their period, which no error estimate sees: it put the
 * BWR's startup power 9% out. Nothing else caps a step but its error.
 *
 *   npx tsx scripts/test-scan-landing.ts   (also part of `npm test`)
 */
import { test, assert, report, buildSimFromFile } from './lib/sim-harness';
import { serializeSimulationState, deserializeSimulationState } from '../src/simulation/serialization';

await test('BWR startup: loops scan when they are due, and power is what short steps give', () => {
  const start = buildSimFromFile('src/presets/bwr.json', { minDt: 1e-6, relTol: 1e-3 });
  start.state = start.solver.advance(start.state, 20).state;
  const saved = JSON.stringify(serializeSimulationState(start.state));

  const run = (limit: { maxDt?: number }) => {
    const sim = buildSimFromFile('src/presets/bwr.json', { minDt: 1e-6, relTol: 1e-3, ...limit });
    sim.state = deserializeSimulationState(JSON.parse(saved));
    const scans = new Set<number>(), dts: number[] = [], power: number[] = [];
    let state = sim.state;
    sim.solver.onSubstepComplete = (s, _n, dt) => {
      dts.push(dt);
      for (const c of s.components.controllers!.values()) scans.add(c.lastScanTime!);
      // a replay has the logged step to go on and nothing else
      const replayed = state.time + dt;
      assert(s.time === replayed, `step ended at ${s.time}, its logged dt gives ${replayed}`);
      state = s;
    };
    for (let i = 0; i < 7; i++) {
      sim.state = sim.solver.advance(sim.state, 2).state;
      power.push(sim.state.neutronics.power);
    }
    return { scans: [...scans].sort((a, b) => a - b), dts, power };
  };

  const fine = run({ maxDt: 0.05 }), free = run({});
  assert(free.scans.length === fine.scans.length, `${free.scans.length} scans in long steps, ${fine.scans.length} in short`);
  free.scans.forEach((t, i) => assert(Math.abs(t - fine.scans[i]) < 1e-5, `scan ${i} at ${t} s in long steps, ${fine.scans[i]} s in short`));
  for (let i = 1; i < free.scans.length; i++) {
    assert(Math.abs(free.scans[i] - free.scans[i - 1] - 0.5) < 1e-5, `${free.scans[i] - free.scans[i - 1]} s between scans`);
  }
  const worst = Math.max(...free.power.map((p, i) => Math.abs(p / fine.power[i] - 1)));
  console.log(`      ${free.dts.length} steps against ${fine.dts.length}, power within ${(100 * worst).toFixed(2)}%`);
  assert(worst < 0.01, `power is ${(100 * worst).toFixed(1)}% off what short steps give`);
});

report('Steps land on controller scans');
