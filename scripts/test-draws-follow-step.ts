/**
 * What leaves a node during a step (src/simulation/operators/flushed-node.ts),
 * the heat the flow solve believes a node is given, and the gain a feedwater
 * loop is scheduled on. Together these held the PWR and BWR to ~90 ms steps.
 *
 *   npx tsx scripts/test-draws-follow-step.ts   (also part of `npm test`)
 */
import { test, assert, report, buildSimFromFile } from './lib/sim-harness';
import { flushedState, outEnthalpy, withInventory, type OutLine } from '../src/simulation/operators/flushed-node';
import type { FlowConnection, FlowNode } from '../src/simulation/types';

const DUCT = 'pipe-turbine-1-condenser-1';

// 7 kg of wet steam, 27 m3, 0.3 bar
const blank = {
  id: 'duct', label: 'duct', volume: 27.4, height: 0, hydraulicDiameter: 2, flowArea: 3.14, elevation: 0,
  fluid: { mass: 6.7, internalEnergy: 0, temperature: 343, pressure: 3e4, phase: 'two-phase', quality: 0.8, flowRate: 0 },
} as unknown as FlowNode;
const duct = withInventory(blank, 6.7, 6.7 * 2.05e6, undefined);
const line = (flow: number): OutLine => ({
  conn: { id: 'out', fromNodeId: 'duct', toNodeId: 'x', flowArea: 3.14, hydraulicDiameter: 2, length: 4, elevation: 0,
    fromElevation: 0, massFlowRate: flow } as unknown as FlowConnection,
  fromEnd: true, flow,
});

await test('a node in balance stays put however often it is replaced', () => {
  for (const dt of [0.05, 0.5, 5]) {
    const end = flushedState(duct, dt, { dMass: 0, dEnergy: 0 }, [line(163)]);
    assert(Math.abs(end.fluid.internalEnergy / duct.fluid.internalEnergy - 1) < 1e-3,
      `dt ${dt}: energy moved to ${end.fluid.internalEnergy} from ${duct.fluid.internalEnergy} J`);
  }
});

await test('a flushed node takes on what is flowing in, without overshoot', () => {
  const out = [line(163)], hIn = outEnthalpy(duct, out[0]) + 5e4;
  let last = outEnthalpy(duct, out[0]);
  for (const dt of [0.05, 0.2, 1, 10]) {
    const net = { dMass: 0, dEnergy: 163 * 5e4 };
    const h = outEnthalpy(flushedState(duct, dt, net, out), out[0]);
    assert(h > last && h < hIn + 500, `dt ${dt}: sends out ${h} J/kg, before ${last}, entering ${hIn}`);
    last = h;
  }
  assert(hIn - last < 1500, `after 240 replacements it still sends out ${hIn - last} J/kg less than enters`);
});

const water = (s: { flowNodes: Map<string, FlowNode> }): number => {
  let m = 0;
  for (const n of s.flowNodes.values()) if (!n.isBoundary) m += n.fluid.mass;
  return m;
};

await test('PWR: a separator is given no heat, long steps hold, and no water is lost', () => {
  const sim = buildSimFromFile('src/presets/pwr.json', { minDt: 1e-6, maxDt: 0.5, relTol: 1e-3 });
  const m0 = water(sim.state);
  let stamped = 0;
  for (let i = 0; i < 30; i++) {
    sim.state = sim.solver.advance(sim.state, 0.5).state;
    for (const n of sim.state.flowNodes.values()) if (n.outflowState) stamped++;
  }
  assert(stamped === 0, 'an accepted state still carries an end-of-step stamp');
  const solver = sim.solver as unknown as { totalSteps: number; rejectedSteps: number; flushedNodeSteps: number };
  assert(solver.flushedNodeSteps > 0, `the exhaust line ${DUCT} was never replaced within a step`);
  const source = sim.solver.getFlowRatesContext()!.get('sep-1')!.source!;
  assert(Math.abs(source) < 2e5, `the separator reads ${(source / 1e6).toFixed(2)} MW of heat`);
  assert(solver.totalSteps < 150, `${solver.totalSteps} steps for 15 s`);
  assert(Math.abs(water(sim.state) - m0) < 1e-6 * m0, `water went from ${m0} to ${water(sim.state)} kg`);
});

await test('PWR: feedwater settles after a cold start instead of swinging', () => {
  const sim = buildSimFromFile('src/presets/pwr.json', { minDt: 1e-6, maxDt: 0.5, relTol: 1e-3 });
  const feed: number[] = [];
  while (sim.state.time < 90) {
    sim.state = sim.solver.advance(sim.state, 0.5).state;
    sim.state.pendingEvents = [];
    if (sim.state.time > 65) feed.push(sim.state.flowConnections.find(c => c.id === 'flow-val-fwcv-1-sg-1')!.massFlowRate);
  }
  const lo = Math.min(...feed), hi = Math.max(...feed);
  assert(lo > 60 && hi < 260, `feed swings between ${lo.toFixed(0)} and ${hi.toFixed(0)} kg/s from 65 to 90 s`);
});

report('Draws that follow the step');
