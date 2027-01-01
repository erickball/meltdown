/**
 * Every slope with respect to flow that somebody wrote out by hand, against the
 * law it is the slope of, on running plants: a line's resistance and its pump's
 * curve, the work a turbine stage takes, the heat a node's walls give it, and
 * how a boiler tube's pressure answers its water. (The slopes of pressure at a
 * node are test-pressure-slopes.ts.)
 *
 * A pump's falling curve was in the line's slope at the density of the stream
 * in the line and with no allowance for a starved suction, where the head it is
 * the slope of had both, so the two parted by up to 5%.
 *
 *   npx tsx scripts/test-flow-slopes.ts   (also part of `npm test`)
 */
import { test, assert, report, buildSimFromFile } from './lib/sim-harness';
import { computeConnectionHydraulics } from '../src/simulation/operators/connection-hydraulics';
import { evaluateOtsgSections } from '../src/simulation/operators/otsg-operator';
import { ConvectionRateOperator, convectionFlowSlopes, expandTurbines } from '../src/simulation/operators/rate-operators';
import { cloneSimulationState } from '../src/simulation/solver';
import type { FlowConnection, SimulationState } from '../src/simulation/types';

const plants = ['pwr', 'bwr', 'xe100'].map(name => {
  const sim = buildSimFromFile(`src/presets/${name}.json`);
  while (sim.state.time < 10 - 1e-6) sim.state = sim.solver.advance(sim.state, 1).state;
  return { name, state: sim.state };
});

/** `read` with the line's flow set to `w`. */
function flowing<T>(c: FlowConnection, w: number, read: () => T): T {
  const was = c.massFlowRate;
  c.massFlowRate = w;
  try { return read(); } finally { c.massFlowRate = was; }
}
/** Difference of `read` over the line's flow, not crossing zero. */
function slope(c: FlowConnection, read: () => number): number {
  const d = 1e-3 * Math.abs(c.massFlowRate);
  return (flowing(c, c.massFlowRate + d, read) - flowing(c, c.massFlowRate - d, read)) / (2 * d);
}
const near = (what: string, ratio: number, tolerance: number): void =>
  assert(Math.abs(ratio - 1) < tolerance, `${what} is ${ratio.toFixed(3)} of what it should be`);

for (const { name, state } of plants) {
  const lines = state.flowConnections.filter(c => Math.abs(c.massFlowRate) > 0.01);
  const hydraulics = (c: FlowConnection) =>
    computeConnectionHydraulics(state, c, state.flowNodes.get(c.fromNodeId)!, state.flowNodes.get(c.toNodeId)!);

  test(`${name}: what a line and its pump resist`, () => {
    let pumped = 0;
    for (const c of lines) {
      const h = hydraulics(c), w = c.massFlowRate, forward = w > 0;
      // (With the drawn stream as it is: a line at a water level draws a leaner mix the faster it flows)
      const law = slope(c, () => { const x = hydraulics(c); return -x.dP_friction * x.rho_flow / h.rho_flow - x.dP_pump; });
      near(`${c.id}: the resistance slope`, h.resistanceSlope / law, 0.01);
      // The two terms the implicit flow solve takes it in
      const lin = forward ? h.frictionLinForward : h.frictionLinReverse, quad = forward ? h.frictionQuadForward : h.frictionQuadReverse;
      near(`${c.id}: the friction off its two terms`, -(lin * w + quad * w * Math.abs(w)) / h.dP_friction, 1e-6);
      near(`${c.id}: the slope off its two terms`, (lin + 2 * quad * Math.abs(w)) / -slope(c, () => hydraulics(c).dP_friction * hydraulics(c).rho_flow / h.rho_flow), 0.01);
      if (h.pumpQuad > 0 && forward && [...state.components.pumps.values()].some(p => p.connectedFlowPath === c.id && !p.branchFlowPaths?.length)) {
        near(`${c.id}: the pump's head off its terms`, (h.pumpShutoff - h.pumpLin * w - h.pumpQuad * w * w) / h.dP_pump, 1e-9);
        pumped++;
      }
    }
    assert(lines.length > 10 && pumped > 0, `only ${lines.length} lines flowing, ${pumped} of them pumped`);
  });

  test(`${name}: the heat the walls give`, () => {
    const op = new ConvectionRateOperator();
    let checked = 0;
    const mine = new Map<string, Array<[FlowConnection, number]>>();
    convectionFlowSlopes(state, (id, c, s) => { mine.set(id, [...(mine.get(id) ?? []), [c, s]]); });
    for (const [id, all] of mine) {
      const flowingNow = all.filter(([c]) => Math.abs(c.massFlowRate) > 1);
      if (flowingNow.length === 0) continue;
      // One slope serves all a node's lines: they enter as its throughput
      const [c, s] = flowingNow[0];
      const heat = (): number => op.computeRates(state).flowNodes.get(id)?.dEnergy ?? 0;
      const law = slope(c, heat);
      if (Math.abs(law * c.massFlowRate) < 1e3) continue; // W: lost in the difference
      near(`${id} on ${c.id}: the heat slope`, s / law, 0.03);
      checked++;
    }
    assert(checked > 2, `only ${checked} nodes had a slope to check`);
  });
}

test('the work a turbine stage takes', () => {
  let checked = 0;
  for (const { name, state } of plants) {
    for (const machine of expandTurbines(state)) {
      for (const [stage, c, perKg] of machine.workSlopes) {
        if (Math.abs(c.massFlowRate) < 1) continue;
        const work = (): number => expandTurbines(state).find(m => m.machineId === machine.machineId)!.stageWork.find(([id]) => id === stage)![1];
        near(`${name}, ${stage} on ${c.id}: the work slope`, perKg / slope(c, work), 0.02);
        checked++;
      }
    }
  }
  assert(checked >= 3, `only ${checked} stages were expanding with room to spare`);
});

test('the pressure of a boiler tube', () => {
  const from = plants.find(p => p.name === 'xe100')!.state, id = 'hx-1-tube';
  /** Exactly solved, with this much more on its books. */
  const solve = (dm = 0, dU = 0, dm1 = 0, dU1 = 0, dExcess = 0) => {
    const s: SimulationState = cloneSimulationState(from), node = s.flowNodes.get(id)!, o = node.otsg!;
    node.fluid.mass += dm;
    node.fluid.internalEnergy += dU;
    o.m1 += dm1;
    o.U1 += dU1;
    if (o.steamExcess !== undefined) o.steamExcess += dExcess;
    o.partitionCache = o.partitionLin = undefined;
    return evaluateOtsgSections(s, id, node, { exact: true });
  };
  const base = solve(), t = base.ev.tangent, m = from.flowNodes.get(id)!.fluid.mass, h = base.flows.hFeed;
  assert(t, 'the running tube has no tangent');
  const dm = 1e-3 * m, dU = 1e-3 * from.flowNodes.get(id)!.fluid.internalEnergy;
  // The steam section is a hundredth of the tube, so dm is a tenth of it, and
  // there is a kink on the way down that moves with the state: a fifth to a half
  // of dm away in those the Xe-100 has settled to. From a tenth of dm to a
  // two-hundredth the slope holds.
  const dSteam = 0.1 * dm;
  const by = (...x: number[]): number => solve(...x).ev.P - solve(...x.map(v => -v)).ev.P;
  for (const [what, is, was] of [
    ['feed', t.dPdm, by(dm, dm * h, dm, dm * h) / dm], ['heat', t.dPdU, by(0, dU) / dU], ['water moved to the slug', t.dPdm1, by(0, 0, dm) / dm],
    ['heat moved to the slug', t.dPdU1, by(0, 0, 0, dU) / dU], ['steam over', t.dPdExcess, by(0, 0, 0, 0, dSteam) / dSteam],
  ] as const) near(`the slope with ${what}`, is / (was / 2), 0.08);
});

report('flow slopes');
