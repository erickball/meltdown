/**
 * A shut valve's flow dies away towards nothing, and at 1e-308 kg/s what it
 * brings no longer changes the mass of the tank it leads to. The pressure solve
 * must not read a stiffness off it: dividing that inflow by a pressure change
 * that heat had made gave a compliance of zero, a zero pivot, and a run that
 * stopped. TMI-2's letdown valve, four minutes after it was shut.
 *
 *   npx tsx scripts/test-dying-flow.ts   (also part of `npm test`)
 */
import { test, assert, report, buildSimFromFile } from './lib/sim-harness';

for (const warmer of [-20, 20]) for (const flow of [1e-300, 1e-308, 1e-310, 1e-312]) {
  await test(`a tank with a wall ${warmer} K off its own temperature, behind a shut valve passing ${flow} kg/s`, () => {
    const sim = buildSimFromFile('src/presets/tmi2.json');
    const conn = sim.state.flowConnections.find(c => c.id === 'flow-val-letdown-1-bleed-1');
    const wall = sim.state.thermalNodes.get('bleed-1-wall');
    assert(!!conn && !!wall, 'the letdown line and the tank wall are there');
    conn!.massFlowRate = flow;
    wall!.temperature += warmer;
    const { state } = sim.solver.advance(sim.state, 0.1);
    assert(state.time > 0.099, `it steps on (t = ${state.time})`);
  });
}

report('Flow dying away behind a shut valve');
