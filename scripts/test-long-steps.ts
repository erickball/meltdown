/**
 * What let a quiet plant take long steps, and what kept it honest in them:
 * decay heat solved over the step, lines that hold their own water when their
 * flow turns round, and the closures that stopped a run on the way.
 *
 *   npx tsx scripts/test-long-steps.ts   (also part of `npm test`)
 */
import { test, assert, report } from './lib/sim-harness';
import { DECAY_HEAT_GROUPS, decayPoolHeat, decayPoolRates } from '../src/simulation/operators/neutronics';
import { computeConnectionHydraulics, connectionInertiaLength, updateLineColumns } from '../src/simulation/operators/connection-hydraulics';
import { createSimulationState } from '../src/simulation/factory';
import { economizerOverlaps, fitLiquidShape, marchLiquidStreams } from '../src/simulation/otsg';
import { settle } from '../src/simulation/two-region';
import { saturatedLiquidDensity } from '../src/simulation/water-properties';
import type { FlowConnection, FlowNode, NeutronicsState, SimulationState } from '../src/simulation/types';

await test('decay heat over a step is its solution, and gives the fuel what the pools lose', () => {
  const P = 1e6, from = DECAY_HEAT_GROUPS.map(g => g.fraction * 1e9);
  for (const dt of [0.01, 3, 60, 3600]) {
    const n = { power: P, decayHeatPools: from, decayHeatStep: { from, dt } } as unknown as NeutronicsState;
    const rates = decayPoolRates(n);
    let released = 0;
    DECAY_HEAT_GROUPS.forEach((g, i) => {
      const fed = g.fraction * P, end = fed + (from[i] - fed) * Math.exp(-g.lambda * dt);
      assert(Math.abs(from[i] + rates[i] * dt - end) < 1e-9 * from[i], `group ${i} over ${dt} s ends at ${from[i] + rates[i] * dt} W, not ${end}`);
      // A pool of Q watts holds Q / lambda joules
      released += fed * dt - (end - from[i]) / g.lambda;
    });
    const heat = decayPoolHeat(n) * dt;
    assert(Math.abs(heat / released - 1) < 1e-7, `${dt} s gives the fuel ${heat} J of the pools' ${released}`);
  }
});

/** A line rising 5 m between two tanks of water, each at its own temperature. */
function riser(Tbottom: number, Ttop: number, flow: number): { state: SimulationState; line: FlowConnection } {
  const tank = (id: string, T: number, elevation: number): FlowNode => ({
    id, label: id, volume: 10, flowArea: 1, hydraulicDiameter: 1, elevation, height: 2,
    fluid: { mass: 10 * saturatedLiquidDensity(T), internalEnergy: 0, temperature: T, pressure: 80e5, phase: 'liquid', quality: 0 },
  } as unknown as FlowNode);
  const line = {
    id: 'riser', fromNodeId: 'bottom', toNodeId: 'top', flowArea: 0.5, hydraulicDiameter: 0.8, length: 8,
    elevation: 5, fromElevation: 1, toElevation: 1, resistanceCoeff: 1.5, massFlowRate: flow,
  } as FlowConnection;
  const state = createSimulationState();
  state.flowNodes.set('bottom', tank('bottom', Tbottom, 0));
  state.flowNodes.set('top', tank('top', Ttop, 6));
  state.flowConnections.push(line);
  return { state, line };
}

await test('a line keeps its own water when its flow turns round', () => {
  const { state, line } = riser(560, 550, 20);
  const weight = (): number => computeConnectionHydraulics(state, line, state.flowNodes.get('bottom')!, state.flowNodes.get('top')!).dP_gravity;
  updateLineColumns(state, 1);
  const forward = weight();
  line.massFlowRate = -1e-3;
  updateLineColumns(state, 1);
  assert(Math.abs(weight() - forward) < 0.01, `a flow of 1 g/s the other way changed the column's weight by ${weight() - forward} Pa`);
  // One line's worth of the water above, and most of what stood there is out
  const held = saturatedLiquidDensity(550) * line.flowArea * connectionInertiaLength(line);
  line.massFlowRate = -20;
  updateLineColumns(state, held / 20);
  const full = riser(560, 550, -20);
  updateLineColumns(full.state, 1);
  const top = -full.line.columnDensity! * 9.81 * 5;
  const left = (weight() - top) / (forward - top);
  assert(Math.abs(left - Math.exp(-1)) < 1e-3, `${left} of the old column left after one line's worth`);
});

await test('a duct of air over a puddle does not turn to water when its flow stops', () => {
  // A fan casing with a few hundred grams of water on its floor, where its duct starts down to a dry room
  const T = 295, air = (volume: number): object => ({ N2: 101325 * volume / (8.314 * T) });
  const node = (id: string, volume: number, height: number, elevation: number, water: number, phase: string): FlowNode => ({
    id, label: id, volume, flowArea: volume / height, hydraulicDiameter: 1.5, elevation, height,
    fluid: { mass: water, internalEnergy: 0, temperature: T, pressure: 103e3, phase, quality: phase === 'vapor' ? 1 : 0.5,
      gasVolume: phase === 'vapor' ? volume : volume - water / 2 / 997, ncg: air(volume) },
  } as unknown as FlowNode);
  const line = {
    id: 'duct', fromNodeId: 'fan', toNodeId: 'room', flowArea: 1.8, hydraulicDiameter: 1.5, length: 12,
    elevation: -8.5, fromElevation: 0, toElevation: 6, fromPhaseTolerance: 0, resistanceCoeff: 5, massFlowRate: 20,
  } as FlowConnection;
  const state = createSimulationState();
  state.flowNodes.set('fan', node('fan', 23.7, 2.1, 14.5, 0.8, 'two-phase'));
  state.flowNodes.set('room', node('room', 1e4, 12, 0, 100, 'vapor'));
  state.flowConnections.push(line);
  const weight = (): number => computeConnectionHydraulics(state, line, state.flowNodes.get('fan')!, state.flowNodes.get('room')!).dP_gravity;
  updateLineColumns(state, 1);
  const moving = weight();
  assert(moving > 50 && moving < 300, `8.5 m of damp air weighs ${moving} Pa`);
  line.massFlowRate = 0;
  assert(computeConnectionHydraulics(state, line, state.flowNodes.get('fan')!, state.flowNodes.get('room')!).rho_flow > 900,
    'the nozzle does not draw the puddle at rest, so this test shows nothing');
  updateLineColumns(state, 1);
  assert(Math.abs(weight() - moving) < 1, `it weighs ${weight()} Pa with the flow stopped, ${moving} before`);
});

await test('water standing part-way up a line stays there', () => {
  const { state, line } = riser(300, 300, 0);
  const top = state.flowNodes.get('top')!, bottom = state.flowNodes.get('bottom')!;
  top.fluid = { ...top.fluid, mass: 1, phase: 'vapor', quality: 1, pressure: bottom.fluid.pressure - 20e3 };
  line.columnDensity = 1;   // full of gas until now
  updateLineColumns(state, 1);
  const h = computeConnectionHydraulics(state, line, bottom, top);
  assert(h.stagnant && Math.abs(h.dP_driving) < 1e-6, `driven by ${h.dP_driving} Pa`);
  assert(Math.abs(line.columnDensity! * 9.81 * 5 - h.dP_pressure) < 1e-6, 'what stands in the line does not balance it');
  assert(line.columnDensity! > 100 && line.columnDensity! < 900, `${line.columnDensity} kg/m3 stands in it`);
});

await test('the economizer profile does not step as its length passes a zone edge', () => {
  // A blacked-out Xe-100 boiler: water trickling down out of the saturated
  // section, past metal at its own temperature. Its length and its shape are
  // solved together, and a step of 2e-4 between them had no solution.
  const metal = [512.5, 496.0, 497.7, 503.2, 509.0, 514.8, 520.5, 526.1, 531.8, 537.4, 542.9, 548.4, 553.8, 559.2, 564.5, 569.9, 575.1, 580.3, 585.5, 590.7, 596.1, 601.3, 606.3, 611.2, 616.1, 621.0, 625.8, 629.8, 618.6, 615.8, 615.5, 615.5, 615.5, 615.5, 615.5, 615.5, 615.5, 615.4, 615, 615];
  const nozzles = [{ zone: 0, W: 0.008572, h: 880518 }, { zone: 0, W: -0.1693, h: 0 }, { zone: 0, W: 0.1585, h: 880518 }];
  const shape = (length: number): number => {
    const trace = { s: [] as number[], T: [] as number[], w: [] as number[] };
    marchLiquidStreams(metal, economizerOverlaps(40, length), 21662320, nozzles, 626.019, 626.019, 17119991, trace);
    return fitLiquidShape(trace.T, trace.s, 1283870, 1664548, 17119991, undefined, trace.w).vRatio;
  };
  const step = shape(0.725 + 1e-7) - shape(0.725 - 1e-7);
  assert(Math.abs(step) < 1e-7, `the volume factor steps by ${step} at the edge`);
});

await test('steam on its saturation line still finds a level', () => {
  // The pressurizer of a PWR 6.5 hours into a blackout. The steam tables step
  // by 2e-4 where the steam starts to condense, and the two pressures cross there.
  const water = { m: 14943.585081181835, U: 19839793867.42659 }, steam = { m: 1103.0628841064931, U: 2829294634.612665 };
  const v = settle(water, steam, 45.23893421169302);
  const apart = Math.log(v.lower.state!.pressure / v.upper.state!.pressure);
  assert(Math.abs(apart) < 3e-4, `pressures e^${apart} apart`);
  // Two regions that have no level in common are still an error
  let threw = false;
  try { settle({ m: 60000, U: 60000 * 1.3e6 }, steam, 45); } catch { threw = true; }
  assert(threw, 'more water than fits was given a level');
});

report('Long steps');
