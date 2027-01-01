/**
 * A pool under air in a vessel of two regions: heat and vapour across its
 * still surface (operators/water-surface.ts), and steam and air let in under
 * it through the side or a sparger (operators/vessel-layers.ts).
 *
 * Usage: npx tsx scripts/test-suppression-pool.ts
 */
import { WATER } from '../src/simulation/coolant';
import { test, assert, assertBetween, report, buildSim, type Sim } from './lib/sim-harness';
import { surfaceFlux, type SurfaceFlux } from '../src/simulation/operators/water-surface';
import { stirringOf } from '../src/simulation/operators/vessel-layers';
import { solveMixtureState } from '../src/simulation/mixture-properties';
import { emptyGasComposition } from '../src/simulation/gas-properties';
import { saturatedLiquidDensity, saturationPressure, saturationTemperature } from '../src/simulation/water-properties';
import type { FlowNode, SimulationState } from '../src/simulation/types';
import type { Connection, PlantComponent } from '../src/types';

const ATM = 101325, R = 8.314;
const region = (T: number, P: number, m: number, phase: 'liquid' | 'vapor', air = 0): FlowNode => ({
  id: 'r', volume: 1, fluid: {
    temperature: T, pressure: P, phase, quality: phase === 'vapor' ? 1 : 0, mass: m, gasVolume: phase === 'vapor' ? 1 : 0,
    ncg: air > 0 ? { ...emptyGasComposition(), N2: 0.79 * air, O2: 0.21 * air } : undefined,
  },
} as unknown as FlowNode);
/** Off `area` m2 of water at Tl under air at Tg, C. */
function underAir(Tl: number, Tg: number, humidity: number, area = 100): SurfaceFlux {
  const T = Tg + 273.15, pv = humidity * saturationPressure(T);
  return surfaceFlux(region(Tl + 273.15, ATM, saturatedLiquidDensity(Tl + 273.15), 'liquid'),
    region(T, ATM, pv * 0.018015 / (R * T), 'vapor', (ATM - pv) / (R * T)), area)!;
}

test('a pool gives off what a swimming pool does, and one under wetter air takes it back', () => {
  // A quiet indoor pool: 0.1 to 0.2 kg/m2 an hour
  assertBetween(underAir(28, 27, 0.5).m * 3600, 0.08, 0.2, 'kg/m2 an hour off a quiet pool at 28 C');
  let last = 0;
  for (const T of [30, 50, 70, 90, 99]) {
    const { m, H } = underAir(T, 27, 0.5);
    assert(m > last && H > 2.4e6 * m, `${m} kg/m2s and ${H} W/m2 at ${T} C, ${last} kg/m2s at less`);
    last = m;
  }
  const wetter = underAir(27, 67, 0.9), even = underAir(27, 27, 1), dry = underAir(27, 27, 0);
  assert(wetter.m < 0 && wetter.H < 0, 'hot wet air does not condense on a cold pool');
  assert(Math.abs(even.m) < 1e-7, `${even.m} kg/m2s between pool and air that are even`);
  assert(dry.m > 0 && dry.T < 273.15 + 27, 'bone-dry air does not cool the surface it dries');
});

test('steam lying over cooler water hardly heats it: a pressurizer stays as it is', () => {
  const P = 155e5, Ts = saturationTemperature(P), area = 4;
  const { m, H, T } = surfaceFlux(region(Ts - 10, P, saturatedLiquidDensity(Ts - 10), 'liquid'), region(Ts + 20, P, 95, 'vapor'), area)!;
  assertBetween(T - Ts, -1e-6, 1e-6, 'K the surface is over saturation');
  assert(m < 0 && H * area > -5e4 && H < 0, `${m} kg/m2s and ${H * area} W into the water`);
});

test('the first drops of a fog do not move the pressure', () => {
  // Humid air at 34 C, 1.1 bar, with room for just all its steam and a hair less
  const gas = { ...emptyGasComposition(), N2: 17910.74966824759, O2: 4761.085354850626 };
  const P: number[] = [];
  for (let i = -20; i <= 20; i++) P.push(solveMixtureState(20.988126767177768, 195740483.41634274, 551.246972892 - i * 1e-4, gas, 353, WATER).pressure);
  assertBetween(Math.max(...P) / Math.min(...P), 1, 1.0002, 'highest pressure over lowest');
});

// ---------------------------------------------------------------------------

const fluid = (T: number, phase: string, P = saturationPressure(T)) => ({ temperature: T, pressure: P, phase, quality: phase === 'vapor' ? 1 : 1e-5, flowRate: 0 });
const tank = (id: string, more: object): [string, PlantComponent] => [id, {
  id, type: 'tank', label: id, position: { x: 0, y: 0 }, rotation: 0, elevation: 0, height: 10, width: 12, pressureRating: 30,
  ports: [{ id: `${id}-p`, position: { x: 0, y: 0 }, direction: 'both' }], ...more,
} as unknown as PlantComponent];
const wetwell = tank('pool', { fillLevel: 0.5, twoRegions: true, fluid: fluid(300, 'two-phase'), initialNcg: { N2: 0.79, O2: 0.21 } });
const pool = (s: SimulationState): FlowNode => s.flowNodes.get('pool')!;
/** What stands in the drywell, let in 1.5 m up the pool's side. */
function vented(drywell: object, line: Partial<Connection> = {}, into = wetwell): Sim {
  const sim = buildSim([into, tank('dry', { fillLevel: 0, ...drywell })], [{
    fromComponentId: 'dry', fromPortId: 'dry-p', toComponentId: 'pool', toPortId: 'pool-p',
    fromElevation: 5, toElevation: 1.5, flowArea: Math.PI * 0.15 ** 2, length: 10, ...line,
  } as Connection], { minDt: 1e-6, relTol: 1e-3 });
  sim.state.flowNodes.get('dry')!.isBoundary = true;
  return sim;
}
function runTo(sim: Sim, t: number, most = 10): Sim {
  while (sim.state.time < t - 1e-9) sim.state = sim.solver.advance(sim.state, Math.min(most, t - sim.state.time)).state;
  return sim;
}
const STEAM = { fluid: fluid(406.7, 'vapor', 3e5) }, AIR = { fluid: fluid(400, 'vapor', 2e3), initialNcg: { N2: 2.4, O2: 0.6 } };

test('a pool made hot steams until the air over it is as wet, and the pressure solve sees it', () => {
  const sim = buildSim([wetwell], [], { minDt: 1e-6, relTol: 1e-3 });
  sim.state.convectionConnections = []; // (its walls would take a share)
  const n = pool(sim.state);
  n.fluid.internalEnergy += 53 * 4190 * n.layers!.at.lower.m;
  runTo(sim, 5, 1);
  const m = pool(sim.state).fluid.mass, U = pool(sim.state).fluid.internalEnergy, P = pool(sim.state).fluid.pressure;
  const solver = sim.solver as unknown as { totalSteps: number; onSubstepComplete?: (s: SimulationState) => void; pressureSolver: { lastPredictedDP: Map<string, number> } };
  let was = P, moved = 0, off = 0;
  solver.onSubstepComplete = s => {
    const dP = pool(s).fluid.pressure - was;
    was += dP; moved += Math.abs(dP); off += Math.abs(dP - solver.pressureSolver.lastPredictedDP.get('pool')!);
  };
  runTo(sim, 60, 1);
  solver.onSubstepComplete = undefined;
  assert(off < 0.03 * moved, `the solve is off by ${(100 * off / moved).toFixed(1)}% of what the pressure moves`);
  runTo(sim, 7200);
  const { lower, upper } = pool(sim.state).layers!.at, end = pool(sim.state).fluid;
  // (Nothing leaves, so the steam that came up squeezed the air and warmed it)
  assertBetween(lower.state!.temperature - upper.state!.temperature, -5, 3, 'K the pool is over its air after two hours');
  assertBetween(upper.state!.steamPressure / saturationPressure(lower.state!.temperature), 0.9, 1.001, 'steam in the air over what the pool would hold there');
  assert(end.pressure > P + 0.3e5, `pressure only went from ${P} to ${end.pressure} Pa`);
  assertBetween(end.mass / m, 1 - 1e-9, 1 + 1e-9, 'water over what there was');
  assertBetween(end.internalEnergy / U, 1 - 1e-6, 1 + 1e-6, 'energy over what there was');
  assert(solver.totalSteps < 1500, `${solver.totalSteps} steps for two quiet hours`);
});

test('steam let in through the side heats the water; air comes up through it', () => {
  const steam = runTo(vented(STEAM), 60).state, air = runTo(vented(AIR), 20).state;
  const s = pool(steam).layers!.at, a = pool(air).layers!.at;
  assert(s.lower.state!.temperature > 301 && pool(steam).fluid.pressure < 1.06e5,
    `${s.lower.state!.temperature} K and ${pool(steam).fluid.pressure} Pa with the steam condensed`);
  assert(a.P > 1.5e5, `${a.P} Pa with the air come up`);
  const by = stirringOf(steam, pool(steam)), byAir = stirringOf(air, pool(air));
  assert(by > 0 && by < 0.02 * byAir, `${by} m3/s carried under by condensing steam, ${byAir} by air`);
});

test('water already boiling lets steam through that a cold pool condenses', () => {
  const boiling = tank('pool', { fillLevel: 0.5, twoRegions: true, fluid: fluid(373, 'two-phase') });
  const cold = runTo(vented(STEAM), 5).state, hot = runTo(vented(STEAM, {}, boiling), 5).state;
  const a = stirringOf(cold, pool(cold)), b = stirringOf(hot, pool(hot));
  assert(b > 100 * a, `${b} m3/s carried under in boiling water, ${a} in cold`);
});

test('a sparger works by its own holes, whichever end of the line it is', () => {
  const open = runTo(vented(STEAM), 10).state, holes = runTo(vented(STEAM, { toHoleDiameter: 0.01 }), 10).state;
  const a = stirringOf(open, pool(open)), b = stirringOf(holes, pool(holes));
  assert(b > 0 && a !== b, `${b} m3/s with holes, ${a} without`);
  const c = holes.flowConnections[0];
  Object.assign(c, { fromNodeId: c.toNodeId, toNodeId: c.fromNodeId, fromElevation: c.toElevation, toElevation: c.fromElevation,
    fromHoleDiameter: c.toHoleDiameter, toHoleDiameter: undefined, massFlowRate: -c.massFlowRate });
  assertBetween(stirringOf(holes, pool(holes)) / b, 1 - 1e-9, 1 + 1e-9, 'the same line drawn the other way, over this');
});

report('Suppression Pool');
