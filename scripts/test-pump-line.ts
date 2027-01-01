/**
 * Regression suite for CAR BZ1bOwQ0oLXY0q8jG1hU (a service-water pump that
 * drained a spent fuel pool into the sea and then froze):
 *
 *   1. A pump connection drawn from the pump's INLET port is oriented by its
 *      ports (inlet on the to-side), the route reversed, and the factory
 *      refuses a plant that still runs against its pump.
 *   2. Built that way, the pump moves water from the tank on its inlet to the
 *      tank on its outlet - whichever end the user started the pipe at.
 *   3. Draw pricing: an air-blanketed tank draining through an opening that
 *      straddles its interface hands each kilogram over at the enthalpy of
 *      the water actually leaving. The upstream tank's temperature must not
 *      run away (it fell 5 K/s in the report).
 *   4. A pump that has stopped with a little gas under its discharge nozzle,
 *      its check valve held shut by the water it delivers into, starts again.
 *
 *   npx tsx scripts/test-pump-line.ts
 */

import { test, assert, report, buildSim, run, nodeMass } from './lib/sim-harness';
import {
  orientConnectionByPumpPorts,
  runsAgainstPump,
  pumpPortRole,
} from '../src/construction/connection-orientation';
import { createSimulationFromPlant } from '../src/simulation';
import { computeConnectionHydraulics } from '../src/simulation/operators/connection-hydraulics';
import { saturationPressure } from '../src/simulation/water-properties';
import { emptyGasComposition } from '../src/simulation/gas-properties';
import type { PlantComponent, PlantState, Connection } from '../src/types';

// ---------------------------------------------------------------------------
// A small plant: two atmospheric tanks at the same elevation, a pump between
// them, drawn the "wrong way" (suction line started at the pump).
// ---------------------------------------------------------------------------

function tank(id: string, x: number, level: number, T: number): [string, PlantComponent] {
  // Same conventions as the level/preset JSON: a square tank `width` on a
  // side, `fillLevel`, fluid.pressure = the STEAM partial (saturation at T)
  // with the air blanket given as partial pressures in bar
  return [id, {
    id, type: 'tank', label: id,
    position: { x, y: 0 }, rotation: 0,
    elevation: 0, height: 6, width: 4, fillLevel: level, pressureRating: 2,
    fluid: { temperature: T, pressure: saturationPressure(T), phase: 'two-phase', quality: 1e-4, flowRate: 0 },
    initialNcg: { N2: 0.79, O2: 0.21 },
    ports: [
      { id: `${id}-bottom`, position: { x: 0, y: 0 }, direction: 'both' },
      { id: `${id}-side`, position: { x: 2, y: 3 }, direction: 'both' },
    ],
  } as unknown as PlantComponent];
}

function pump(id: string, x: number): [string, PlantComponent] {
  return [id, {
    id, type: 'pump', label: id,
    position: { x, y: 0 }, rotation: 0,
    elevation: 0, diameter: 0.4, orientation: 'bottom-top',
    running: true, speed: 1, ratedFlow: 50, ratedHead: 20, pumpType: 'centrifugal',
    ports: [
      { id: `${id}-inlet`, position: { x: 0, y: 0 }, direction: 'in' },
      { id: `${id}-outlet`, position: { x: 0, y: 0.4 }, direction: 'out' },
    ],
  } as unknown as PlantComponent];
}

function backwardsPlant(): { components: Array<[string, PlantComponent]>; connections: Connection[] } {
  const components: Array<[string, PlantComponent]> = [
    tank('src', 0, 0.8, 300), pump('pum', 10), tank('dst', 20, 0.2, 300),
  ];
  const connections: Connection[] = [
    // Suction line drawn FROM the pump's inlet TO the source tank
    { fromComponentId: 'pum', fromPortId: 'pum-inlet', toComponentId: 'src', toPortId: 'src-bottom',
      fromElevation: 0, toElevation: 0, flowArea: 0.05, length: 10, route: [{ x: 10, y: 0 }, { x: 0, y: 0 }] },
    // Discharge drawn FROM the destination tank TO the pump's outlet
    { fromComponentId: 'dst', fromPortId: 'dst-bottom', toComponentId: 'pum', toPortId: 'pum-outlet',
      fromElevation: 0, toElevation: 0.4, flowArea: 0.05, length: 10 },
  ];
  return { components, connections };
}

// ---------------------------------------------------------------------------
// 1. Orientation
// ---------------------------------------------------------------------------

test('a pump connection drawn from the inlet is reversed, ports and route included', () => {
  const { components, connections } = backwardsPlant();
  const comps = new Map(components);
  assert(pumpPortRole(comps.get('pum'), 'pum-inlet') === 'inlet', 'inlet role');
  assert(pumpPortRole(comps.get('pum'), 'pum-outlet') === 'outlet', 'outlet role');
  assert(pumpPortRole(comps.get('src'), 'src-bottom') === null, 'tank ports have no pump role');
  assert(runsAgainstPump(connections[0], comps) && runsAgainstPump(connections[1], comps), 'both drawn against the pump');

  assert(orientConnectionByPumpPorts(connections[0], comps), 'suction line reversed');
  assert(connections[0].fromComponentId === 'src' && connections[0].toComponentId === 'pum', 'suction now src -> pump');
  assert(connections[0].toPortId === 'pum-inlet' && connections[0].fromPortId === 'src-bottom', 'ports swapped with the ends');
  assert(connections[0].route![0].x === 0 && connections[0].route![1].x === 10, 'route reversed');
  assert(orientConnectionByPumpPorts(connections[1], comps), 'discharge line reversed');
  assert(connections[1].fromComponentId === 'pum' && connections[1].fromElevation === 0.4 && connections[1].toElevation === 0,
    'elevations travelled with their ends');
  assert(!orientConnectionByPumpPorts(connections[0], comps) && !orientConnectionByPumpPorts(connections[1], comps),
    'already-oriented connections are left alone');
  assert(!runsAgainstPump(connections[0], comps) && !runsAgainstPump(connections[1], comps), 'nothing runs against the pump now');
});

test('the factory refuses a plant whose connection still runs against its pump', () => {
  const { components, connections } = backwardsPlant();
  const plant: PlantState = { components: new Map(components), connections } as PlantState;
  let message = '';
  try {
    createSimulationFromPlant(plant);
  } catch (e) {
    message = e instanceof Error ? e.message : String(e);
  }
  assert(message.includes('runs against its pump'), `expected the orientation error, got: ${message || 'no error'}`);
});

// ---------------------------------------------------------------------------
// 2. The pump pumps inlet -> outlet once oriented
// ---------------------------------------------------------------------------

test('once oriented, the pump moves water from its inlet tank to its outlet tank', () => {
  const { components, connections } = backwardsPlant();
  const comps = new Map(components);
  for (const c of connections) orientConnectionByPumpPorts(c, comps);
  const sim = buildSim(components, connections);
  const src0 = nodeMass(sim.state, 'src');
  const dst0 = nodeMass(sim.state, 'dst');
  const state = run(sim, 20, 0.1);
  const moved = nodeMass(state, 'dst') - dst0;
  const lost = src0 - nodeMass(state, 'src');
  const flows = state.flowConnections.map(c => `${c.id}=${c.massFlowRate.toFixed(1)}`).join(' ');
  assert(moved > 200, `destination tank gained water: ${moved.toFixed(1)} kg in 20 s (${flows})`);
  assert(Math.abs(moved - lost) < 0.05 * moved, `water conserved between the tanks (moved ${moved.toFixed(1)}, lost ${lost.toFixed(1)})`);
  const pumpState = state.components.pumps.get('pum')!;
  assert(pumpState.connectedFlowPath === 'flow-pum-dst', `head drives the discharge line, got ${pumpState.connectedFlowPath}`);
});

// ---------------------------------------------------------------------------
// 2b. Several discharge lines off one outlet
// ---------------------------------------------------------------------------

/** One pump feeding tanks a and b, which stand at different heights. */
function forkedPlant(liftB: number, areaB = 0.005): { components: Array<[string, PlantComponent]>; connections: Connection[] } {
  const b = tank('b', 20, 0.3, 300);
  (b[1] as unknown as { elevation: number }).elevation = liftB;
  // The casing starts at the tanks' temperature: flushing a hot one shrinks its
  // water, and the lines are then out of balance for as long as that lasts.
  const p = pump('pum', 10);
  (p[1] as unknown as { fluid: unknown }).fluid =
    { temperature: 300, pressure: 1.5e5, phase: 'liquid', quality: 0, flowRate: 0 };
  const line = (to: string, flowArea: number, dz: number) => ({
    fromComponentId: 'pum', fromPortId: 'pum-outlet', toComponentId: to, toPortId: `${to}-bottom`,
    fromElevation: 0.4, toElevation: 0, flowArea, length: 10 + dz, resistanceCoeff: 5,
  }) as Connection;
  return {
    components: [tank('src', 0, 0.9, 300), p, tank('a', 20, 0.3, 300), b],
    connections: [
      { fromComponentId: 'src', fromPortId: 'src-bottom', toComponentId: 'pum', toPortId: 'pum-inlet',
        fromElevation: 0, toElevation: 0, flowArea: 0.05, length: 10 } as Connection,
      line('a', 0.005, 0), line('b', areaB, liftB),
    ],
  };
}
const flowOn = (s: ReturnType<typeof run>, id: string) => s.flowConnections.find(c => c.id === id)!.massFlowRate;

test('a pump drives all its discharge lines, with one head set by their total flow', () => {
  const { components, connections } = forkedPlant(0);
  const state = run(buildSim(components, connections), 10, 0.1);
  const a = flowOn(state, 'flow-pum-a');
  const b = flowOn(state, 'flow-pum-b');
  assert(a > 10 && Math.abs(a - b) < 0.01 * a, `identical lines share the flow: ${a.toFixed(2)} / ${b.toFixed(2)} kg/s`);
  // Curve at the total: H = 20 (1.25 - 0.25 (Q/50)^2)
  const conn = state.flowConnections.find(c => c.id === 'flow-pum-a')!;
  const h = computeConnectionHydraulics(state, conn, state.flowNodes.get('pum')!, state.flowNodes.get('a')!);
  const head = h.dP_pump / (h.rho_flow * 9.81);
  const expected = 20 * (1.25 - 0.25 * ((a + b) / 50) ** 2);
  assert(Math.abs(head - expected) < 0.01 * expected, `head ${head.toFixed(2)} m, curve at total flow gives ${expected.toFixed(2)} m`);
  // ... and the solved flow is in balance with that head
  const residual = h.dP_driving + h.dP_friction;
  assert(Math.abs(residual) < 0.02 * h.dP_pump, `line in balance: residual ${residual.toFixed(0)} Pa of ${h.dP_pump.toFixed(0)} Pa`);
});

test('the higher of two tanks on one pump fills rather than draining into the lower', () => {
  const { components, connections } = forkedPlant(8);
  const sim = buildSim(components, connections);
  const b0 = nodeMass(sim.state, 'b');
  const state = run(sim, 10, 0.1);
  const a = flowOn(state, 'flow-pum-a');
  const b = flowOn(state, 'flow-pum-b');
  assert(b > 1 && b < a, `both lines forward, the lifted one less: ${a.toFixed(2)} / ${b.toFixed(2)} kg/s`);
  assert(nodeMass(state, 'b') > b0, 'the higher tank gains water');
});

test('the split does not depend on the time step or on which line was drawn first', () => {
  const at = (dt: number, flip: boolean) => {
    const { components, connections } = forkedPlant(5, 0.003);
    if (flip) connections.push(connections.splice(1, 1)[0]);
    const s = run(buildSim(components, connections), 10, dt);
    return [flowOn(s, 'flow-pum-a'), flowOn(s, 'flow-pum-b')];
  };
  const ref = at(0.005, false);
  for (const [dt, flip] of [[0.1, false], [0.02, true]] as const) {
    const got = at(dt, flip);
    got.forEach((w, i) => assert(Math.abs(w - ref[i]) < 0.01 * ref[0],
      `dt=${dt}${flip ? ', other line first' : ''}: line ${i} ${w.toFixed(3)} vs ${ref[i].toFixed(3)} kg/s`));
  }
});

test('a discharge check guards every line of a stopped pump', () => {
  const { components, connections } = forkedPlant(8);
  const p = components.find(([id]) => id === 'pum')![1] as unknown as { running: boolean; speed: number; dischargeCheck: boolean };
  p.running = false; p.speed = 0; p.dischargeCheck = true;
  const state = run(buildSim(components, connections), 5, 0.1);
  const b = flowOn(state, 'flow-pum-b');
  assert(b > -0.01, `the higher tank does not drain back: ${b.toFixed(3)} kg/s`);
});

// ---------------------------------------------------------------------------
// 3. Draw pricing across an air-blanketed interface
// ---------------------------------------------------------------------------

test('a mostly-air pump pot draining its water does not chill', () => {
  // The report's node: a zero-height pump pot (7 m3 of casing + piping
  // inventory) holding a few hundred kg of warm water under 94% air by
  // volume. With no height to stratify over, the froth model draws a
  // liquid/gas PAIR split by the void - about 2% gas by mass - and that gas
  // is 95% air. The old pricing billed the gas share of the draw at the
  // steam enthalpy for its whole mass: ~45 kJ per kg of water leaving on
  // top of what the water held, 5 K/s of cooling until the pot froze.
  const components: Array<[string, PlantComponent]> = [
    pump('pot', 0),
    tank('low', 20, 0.10, 290),
    tank('air', -20, 0.10, 320),   // the pool's gas space in the report: keeps the pot fed with air
  ];
  Object.assign(components[0][1] as unknown as Record<string, unknown>, {
    running: false, volume: 7,
    fluid: { temperature: 320, pressure: saturationPressure(320), phase: 'liquid', quality: 0, flowRate: 0 },
    initialNcg: { N2: 0.79, O2: 0.21 },
  });
  (components[1][1] as unknown as { elevation: number }).elevation = -8;
  const connections: Connection[] = [
    { fromComponentId: 'pot', fromPortId: 'pot-outlet', toComponentId: 'low', toPortId: 'low-side',
      fromElevation: 0, toElevation: 3.0, flowArea: 0.02, length: 12 },
    { fromComponentId: 'air', fromPortId: 'air-side', toComponentId: 'pot', toPortId: 'pot-inlet',
      fromElevation: 3.0, toElevation: 0, flowArea: 0.02, length: 12 },
  ];
  const sim = buildSim(components, connections);

  // The factory fills a pump pot with liquid; set the reported inventory
  // directly: 450 kg of 320 K water and 7 m3 of air at ~1 bar, energy books
  // consistent (u_f(320 K) for the water, Cv*T for the gas)
  const pot = sim.state.flowNodes.get('pot')!;
  const nAir = 101325 * 7 / (8.314 * 320);
  pot.fluid.mass = 450;
  pot.fluid.ncg = { ...pot.fluid.ncg!, N2: 0.79 * nAir, O2: 0.21 * nAir };
  pot.fluid.internalEnergy = 450 * 196.4e3 + nAir * 20.8 * 320;
  pot.fluid.phase = 'two-phase';
  pot.fluid.quality = 1e-3;

  const m0 = pot.fluid.mass;
  let T0 = 0;
  let minT = Infinity;
  const state = run(sim, 80, 0.1, (s) => {
    const T = s.flowNodes.get('pot')!.fluid.temperature;
    if (T0 === 0) T0 = T;  // after the first constraint pass has priced the edited inventory
    minT = Math.min(minT, T);
  });
  const end = state.flowNodes.get('pot')!;
  const drainedFraction = 1 - end.fluid.mass / m0;
  const story = `${(drainedFraction * 100).toFixed(1)}% of ${m0.toFixed(0)} kg left in 80 s; T fell ` +
    `${(T0 - minT).toFixed(3)} K from ${(T0 - 273.15).toFixed(2)} C, now ${(end.fluid.temperature - 273.15).toFixed(2)} C`;
  // The water lies ~4 cm deep over a 16 cm drain, so the drain runs as a weir
  // with air coming through, not as a full pipe: a fifth of it in 20 s, where
  // it used to be all of it (pull-through, 2026-12-23) - hence the longer run.
  assert(drainedFraction > 0.4, `the pot drained (${story})`);
  // What a draining pot legitimately loses: the steam its gas space holds
  // (Dalton: ~0.5 kg over 6.5 m3 at 320 K, priced properly since the gas
  // was moved to the vapour space on 2026-09-10) leaves with the froth at
  // its latent heat - about a megajoule, most of it off the last of the
  // water, a few kelvin. The report's 5 K/s, 45 kJ per kg, is what must
  // not come back. (3 K until 2026-09-11, when a vapour draw off a
  // two-phase node started costing the steam tables' h_g: h_g - h_f is
  // 2391 kJ/kg at 320 K, where the old fit said 2200, so the same steam
  // takes ~9% more latent heat with it - 3.16 K here.)
  // 2026-12-11: 4 -> 5 K. Counter-current exchange on ordinary lines
  // (exchange-flow.ts, formerly breaks only) gives the last of the water a
  // second way out: this pot sits 5 m above a tank whose nozzle sees gas, so
  // once it is nearly dry the liquid runs down while gas comes back up, and
  // what leaves flashes. The DRAIN is unchanged - 99.9% in 20 s either way -
  // and the fall goes 2.860 K -> 4.497 K. The pathology this test exists for
  // is 45 kJ per kg of water and 5 K/s until the pot froze; 4.5 K over 20 s
  // is not a return of it.
  assert(T0 - minT < 5, `pot stayed near its temperature (${story})`);
});

// ---------------------------------------------------------------------------
// 4. Starting against a shut check valve with gas under the nozzle
// ---------------------------------------------------------------------------
// The casing's discharge nozzle is at its very top. With no flow it draws only
// what is right there, so a film of gas 0.05 mm deep priced the pump's head at
// the density of air: no head, no flow, and the pump ran for good against a
// check valve it could not open (hot-and-dry level, 2026-12-24).
//
// The delivery line stays full of water behind its check valve, 57 kPa of it. A
// rated head of 20 m is 2 kPa short of lifting that with 1 mol in the casing:
// that pump is gas-bound. (It started until 2027-01-01, when the line was weighed
// as gas because gas stood at the nozzle.) So these have 24 m.

for (const moles of [0.05, 1]) {
  test(`a stopped pump with ${moles} mol of gas in its casing starts again`, () => {
    const [, high] = tank('high', 20, 0.5, 288);
    (high as { elevation: number }).elevation = 6;
    const [, p] = pump('pmp', 10) as [string, PlantComponent & Record<string, unknown>];
    p.dischargeCheck = true;
    p.ratedHead = 24;   // (see below)
    const line = (from: string, fp: string, to: string, tp: string, fe: number, te: number): Connection => ({
      fromComponentId: from, fromPortId: fp, toComponentId: to, toPortId: tp,
      fromElevation: fe, toElevation: te, flowArea: 0.03, length: 12,
    } as Connection);
    const vent = (id: string): Connection => ({
      fromComponentId: id, fromPortId: `${id}-side`, toComponentId: 'atmosphere', toPortId: 'environment',
      fromElevation: 6, toElevation: 6, flowArea: 0.05, length: 1,
    } as Connection);
    const top = createSimulationFromPlant({
      components: new Map([tank('low', 0, 0.5, 288), pump('pmp', 10)]), connections: [], simTime: 0,
    } as unknown as PlantState).flowNodes.get('pmp')!.height!;
    const sim = buildSim([tank('low', 0, 0.5, 288), ['high', high], ['pmp', p]], [
      line('low', 'low-bottom', 'pmp', 'pmp-inlet', 0.4, 0),
      line('pmp', 'pmp-outlet', 'high', 'high-bottom', top, 0.4),
      vent('low'), vent('high'),
    ]);
    const thePump = () => [...sim.state.components.pumps.values()][0];
    const delivered = () => sim.state.flowConnections.find(c => c.fromNodeId === 'pmp')!.massFlowRate;
    run(sim, 40, 0.1);   // long enough to push the line's air out
    const before = delivered();
    thePump().running = false;
    run(sim, 20, 0.1);

    // Swap a bubble of nitrogen for the water it displaces
    const casing = sim.state.flowNodes.get('pmp')!;
    const share = moles * 8.314 * casing.fluid.temperature / casing.fluid.pressure / casing.volume;
    casing.fluid.ncg = { ...emptyGasComposition(), N2: moles };
    casing.fluid.mass *= 1 - share;
    casing.fluid.internalEnergy *= 1 - share;
    run(sim, 2, 0.1);
    assert(Math.abs(delivered()) < 0.01, `the check valve holds the delivery head (${delivered().toFixed(3)} kg/s)`);

    thePump().running = true;
    run(sim, 40, 0.1);
    assert(before > 10, `the pump delivered before it was stopped (${before.toFixed(1)} kg/s)`);
    assert(Math.abs(delivered() / before - 1) < 0.1,
      `and delivers the same again: ${delivered().toFixed(1)} kg/s against ${before.toFixed(1)}`);
  });
}

report('Pump line (CAR BZ1bOwQ0oLXY0q8jG1hU)');
