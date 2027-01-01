/**
 * What leaves a node during a step (src/simulation/operators/flushed-node.ts),
 * the heat the flow solve believes a node is given, what heat does to a full
 * pipe, the resistance a line is solved with, and the gain a feedwater loop is
 * scheduled on. Together these held the PWR and BWR to ~90 ms steps. And how a
 * choked opening drains the small node behind it, which held the Xe-100 with its
 * defuelling chute broken to ~40 ms; and what the choke test makes of a turbine
 * shut in behind its check valves.
 *
 *   npx tsx scripts/test-draws-follow-step.ts   (also part of `npm test`)
 */
import { cloneGasComposition } from '../src/simulation/gas-properties';
import * as fs from 'fs';
import { test, assert, report, buildSimFromFile, buildSimFromPlantJson } from './lib/sim-harness';
import { averageState, flushes, outEnthalpy, outGasShare, turnover, withInventory, type OutLine } from '../src/simulation/operators/flushed-node';
import { PressureSolver } from '../src/simulation/operators/pressure-solver';
import { emptyGasComposition, mixtureEnergy, totalMass } from '../src/simulation/gas-properties';
import { sharpProfile, SmearedProfile } from '../src/simulation/operators/phase-profile';
import { saturatedLiquidEnergy, saturatedVaporDensity, saturatedVaporEnergy } from '../src/simulation/water-properties';
import type { FlowConnection, FlowNode, SimulationState } from '../src/simulation/types';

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
    const end = averageState(duct, dt, { dMass: 0, dEnergy: 0 }, [line(163)]);
    assert(Math.abs(end.fluid.internalEnergy / duct.fluid.internalEnergy - 1) < 1e-3,
      `dt ${dt}: energy moved to ${end.fluid.internalEnergy} from ${duct.fluid.internalEnergy} J`);
  }
});

await test('a flushed node takes on what is flowing in, without overshoot', () => {
  const out = [line(163)], hIn = outEnthalpy(duct, out[0]) + 5e4;
  let last = outEnthalpy(duct, out[0]);
  for (const dt of [0.05, 0.2, 1, 10]) {
    const net = { dMass: 0, dEnergy: 163 * 5e4 };
    const h = outEnthalpy(averageState(duct, dt, net, out), out[0]);
    assert(h > last && h < hIn + 500, `dt ${dt}: sends out ${h} J/kg, before ${last}, entering ${hIn}`);
    last = h;
  }
  assert(hIn - last < 1500, `after 240 replacements it still sends out ${hIn - last} J/kg less than enters`);
});

await test('a duct replaced hundreds of times in a step has an average state, whatever it is fed', () => {
  // The answer needs what leaves to ~1 J/kg. The steam tables once gave it in
  // steps of 7, and 4 of these in 10 had none.
  for (let i = 0; i < 400; i++) {
    const flow = 115 + 0.25 * i, out = [line(flow)], extra = 2e4 + 6e4 * ((i * 0.618034) % 1);
    const hIn = outEnthalpy(duct, out[0]) + extra;
    const h = outEnthalpy(averageState(duct, 10, { dMass: 0, dEnergy: flow * extra }, out), out[0]);
    assert(Math.abs(hIn - h) < 0.03 * extra, `${flow} kg/s with ${extra.toFixed(0)} J/kg more than the duct sends out: ${(hIn - h).toFixed(0)} short`);
  }
});

await test('what leaves over a step is what fine steps would let out', () => {
  const out = [line(163)], h0 = outEnthalpy(duct, out[0]);
  for (const z of [0.3, 0.99, 1.01, 3]) {
    const dt = z * 6.7 / 163, net = { dMass: 0, dEnergy: 163 * 5e4 };
    const h = outEnthalpy(averageState(duct, dt, net, out), out[0]);
    let node = duct, sum = 0;
    for (let i = 0, n = 400; i < n; i++) {
      const leaving = outEnthalpy(node, out[0]);
      sum += leaving / n;
      node = withInventory(node, 6.7, node.fluid.internalEnergy + dt / n * 163 * (h0 + 5e4 - leaving), undefined);
    }
    assert(Math.abs(h - sum) < 0.03 * (sum - h0) + 300, `replaced ${z} times: ${h - h0} J/kg more leaves, fine steps say ${sum - h0}`);
  }
});

await test('a node whose supply warms up during the step dips and comes back, and is priced for it', () => {
  // As a separator under a boiler whose steam gets drier through the step: 10 kJ/kg
  // below what leaves at first, as much above it at the end
  const out = [line(163)], h0 = outEnthalpy(duct, out[0]), ramp = 163 * 1e4;
  for (const z of [0.1, 0.85, 1.5, 3]) {
    const dt = z * 6.7 / 163;
    const h = outEnthalpy(averageState(duct, dt, { dMass: 0, dEnergy: 0, ramp }, out), out[0]);
    let node = duct, sum = 0;
    for (let i = 0, n = 400; i < n; i++) {
      const leaving = outEnthalpy(node, out[0]);
      sum += leaving / n;
      node = withInventory(node, 6.7, node.fluid.internalEnergy
        + dt / n * (163 * (h0 - leaving) + ramp * (2 * (i + 0.5) / n - 1)), undefined);
    }
    assert(sum < h0 - 50 && Math.abs(h - sum) < 0.1 * (h0 - sum) + 20,
      `replaced ${z} times: ${(h - h0).toFixed(0)} J/kg leaves, fine steps say ${(sum - h0).toFixed(0)}`);
  }
});

await test('a trace of steam in a flushed gas decays toward what arrives, never past it', () => {
  // The Xe-100's broken chute: 0.38 kg of helium, 0.5 g of steam, 13 kg/s through
  const ncg = { ...emptyGasComposition(), He: 94 };
  const m = 4.65e-4, chute = withInventory({ ...blank, volume: 0.577 } as FlowNode, m, 1.17e6, ncg);
  const held = m + totalMass(ncg), out = [line(13.3)], steamOut = 13.3 * m / held;
  // Dry helium arriving, as much of it as leaves
  const dHe = 94 / totalMass(ncg) * steamOut;
  for (const dt of [0.01, 0.06, 0.5]) {
    const end = averageState(chute, dt, { dMass: -steamOut, dEnergy: 0, dNcg: { He: dHe } }, out);
    const z = dt * 13.3 / held, exact = m * -Math.expm1(-z) / z;
    assert(Math.abs(end.fluid.mass / exact - 1) < 0.01,
      `dt ${dt}: ${end.fluid.mass} kg of steam on average, should be ${exact}`);
    const total = end.fluid.mass + totalMass(end.fluid.ncg!);
    assert(Math.abs(total / held - 1) < 1e-6, `dt ${dt}: ${total} kg in all, of ${held}`);
  }
});

// An ice condenser's return fan: 28 kg of air, and a puddle the air sweeps out
// through a 1.5 m duct in the floor while the spray brings it back
const air = { ...emptyGasComposition(), N2: 760, O2: 202 }, casingT = 293;
const casing = (puddle: number): FlowNode => {
  const steam = 23.7 * saturatedVaporDensity(casingT);
  return withInventory({ ...blank, id: 'fan', volume: 23.7, height: 2.1, fluid: { ...blank.fluid, temperature: casingT } } as FlowNode,
    steam + puddle, steam * saturatedVaporEnergy(casingT) + puddle * saturatedLiquidEnergy(casingT) + mixtureEnergy(air, casingT), air);
};
const fanDuct: OutLine = {
  conn: { id: 'out', fromNodeId: 'fan', toNodeId: 'x', flowArea: 1.8, hydraulicDiameter: 1.51, length: 12, elevation: -8.5,
    fromElevation: 0, fromPhaseTolerance: 0, massFlowRate: 33 } as unknown as FlowConnection,
  fromEnd: true, flow: 33,
};

await test('a puddle swept out many times in a step is drawn as fine steps would draw it', () => {
  const waterIn = 5, airIn = 28, kgAir = totalMass(air), h0 = 2.94e5 * 33;
  for (const [puddle, dt] of [[0.1, 0.05], [0.45, 0.05], [0.45, 0.2], [0.45, 0.5], [0.3, 0.5]]) {
    const node = casing(puddle), leaves = 33 * (1 - outGasShare(node, fanDuct));
    const perKg = (airIn - (33 - leaves)) / kgAir;
    const net = { dMass: waterIn - leaves, dEnergy: h0 - 33 * outEnthalpy(node, fanDuct), dNcg: { N2: perKg * air.N2, O2: perKg * air.O2 } };
    const average = averageState(node, dt, net, [fanDuct]);
    const drawn = 33 * (1 - outGasShare(average, fanDuct));
    let at = node, sum = 0;
    const n = Math.ceil(dt / 2.5e-4);
    for (let i = 0; i < n; i++) {
      const gone = 33 * (1 - outGasShare(at, fanDuct)), gas = at.fluid.ncg!, share = dt / n * (airIn - (33 - gone)) / totalMass(gas);
      sum += gone / n;
      at = withInventory(at, at.fluid.mass + dt / n * (waterIn - gone),
        at.fluid.internalEnergy + dt / n * (h0 - 33 * outEnthalpy(at, fanDuct)), { ...gas, N2: gas.N2 * (1 + share), O2: gas.O2 * (1 + share) });
    }
    assert(Math.abs(drawn - sum) < 0.1 * Math.abs(leaves - sum) + 0.15,
      `${puddle} kg over ${dt} s: ${drawn.toFixed(2)} kg/s of water leaves, fine steps say ${sum.toFixed(2)} (${leaves.toFixed(2)} at the start)`);
  }
});

await test('it counts as flushed long before its air is', () => {
  const node = casing(0.45);
  assert(turnover(node, [fanDuct], 0.1) < 0.2, 'the air is replaced too, so this test shows nothing');
  const times = flushes(node, [fanDuct], 0.1);
  assert(times > 1, `the puddle is replaced ${times} times in 0.1 s`);
});

await test('a film of water thins to nothing without a jump in what a nozzle meets', () => {
  // (Averages over less than 1e-7 of the height were read at their middle)
  const over = 1e-7, mean = (film: number): number => {
    const p = sharpProfile(2, film);
    p.clearTo = -Infinity; p.dryFrom = Infinity;   // as with a bubble in it, and spray over it
    return new SmearedProfile().set(p, 0).mean(0, over);
  };
  for (const share of [0.1, 0.49, 0.51, 0.9]) {
    const got = mean(share * over);
    assert(Math.abs(got - (1 - share)) < 1e-6, `water over ${share} of it: void ${got}`);
  }
});

const water = (s: { flowNodes: Map<string, FlowNode> }): number => {
  let m = 0;
  for (const n of s.flowNodes.values()) if (!n.isBoundary) m += n.fluid.mass;
  return m;
};

await test('PWR: a separator is given no heat, long steps hold, no water is lost, and feedwater settles', () => {
  // With its turbine exhausting through a 2 m pipe, a few kg of steam replaced
  // many times a second. The preset itself exhausts straight into the condenser.
  const data = JSON.parse(fs.readFileSync('src/presets/pwr.json', 'utf-8'));
  const wet = { temperature: 306, pressure: 5000, phase: 'two-phase', quality: 0.9, flowRate: 0 };
  data.components.push([DUCT, { id: DUCT, type: 'pipe', label: 'Exhaust pipe', position: { x: 88.5, y: 75 }, rotation: 0,
    diameter: 2, thickness: 0.035, length: 8.73, pressureRating: 60, elevation: 8, endPosition: { x: 88.5, y: 75 }, endElevation: 7,
    ports: [{ id: `${DUCT}-left`, position: { x: 0, y: 0 }, direction: 'both' }, { id: `${DUCT}-right`, position: { x: 8.73, y: 0 }, direction: 'both' }],
    fluid: wet }]);
  const exhaust = data.connections.findIndex((c: { fromComponentId: string }) => c.fromComponentId === 'turbine-1');
  data.connections.splice(exhaust, 1,
    { fromComponentId: 'turbine-1', fromPortId: 'outlet', toComponentId: DUCT, toPortId: `${DUCT}-left`, fromElevation: 0, toElevation: 1 },
    { fromComponentId: DUCT, fromPortId: `${DUCT}-right`, toComponentId: 'condenser-1', toPortId: 'condenser-1-inlet', fromElevation: 1, toElevation: 6 });
  const sim = buildSimFromPlantJson(data, { minDt: 1e-6, maxDt: 0.5, relTol: 1e-3 });
  const m0 = water(sim.state);
  let stamped = 0;
  for (let i = 0; i < 30; i++) {
    sim.state = sim.solver.advance(sim.state, 0.5).state;
    for (const n of sim.state.flowNodes.values()) if (n.outflowState) stamped++;
  }
  assert(stamped === 0, 'an accepted state still carries an average-state stamp');
  const solver = sim.solver as unknown as { totalSteps: number; rejectedSteps: number; flushedNodeSteps: number };
  assert(solver.flushedNodeSteps > 0, `the exhaust line ${DUCT} was never replaced within a step`);
  const source = sim.solver.getFlowRatesContext()!.get('sep-1')!.source!;
  assert(Math.abs(source) < 2e5, `the separator reads ${(source / 1e6).toFixed(2)} MW of heat`);
  assert(solver.totalSteps < 150, `${solver.totalSteps} steps for 15 s`);
  assert(Math.abs(water(sim.state) - m0) < 1e-6 * m0, `water went from ${m0} to ${water(sim.state)} kg`);

  // Run on: feedwater settles after the cold start instead of swinging
  const feed: number[] = [];
  while (sim.state.time < 90) {
    sim.state = sim.solver.advance(sim.state, 0.5).state;
    sim.state.pendingEvents = [];
    if (sim.state.time > 45) feed.push(sim.state.flowConnections.find(c => c.id === 'flow-val-fwcv-1-sg-1')!.massFlowRate);
  }
  const lo = Math.min(...feed), hi = Math.max(...feed);
  assert(lo > 90 && hi < 180, `feed swings between ${lo.toFixed(0)} and ${hi.toFixed(0)} kg/s from 45 to 90 s`);
});

await test('BWR: long steps give the flows and the pump pressure that short ones do', () => {
  const sim = buildSimFromFile('src/presets/bwr.json', { minDt: 1e-6, maxDt: 0.5, relTol: 1e-3 });
  const run = (until: number, tick: number): void => {
    while (sim.state.time < until - 1e-9) {
      sim.state = sim.solver.advance(sim.state, tick).state;
      sim.state.pendingEvents = [];
    }
  };
  run(30, 0.5);
  const start = structuredClone(sim.state), rates = sim.solver.getFlowRatesContext();
  const suction = (): number => sim.state.flowNodes.get('cond-pump-1')!.fluid.pressure / 1e5;
  run(35, 0.5);
  const long = suction();
  sim.state = structuredClone(start);
  sim.solver.setFlowRatesContext(rates);
  run(35, 0.05);
  assert(Math.abs(long - suction()) < 0.1, `condensate pump at ${long.toFixed(2)} bar, ${suction().toFixed(2)} at 50 ms steps`);

  // A separator starting a step 10 kPa under its vessel points its steam line
  // backwards; the step has to bring it back without emptying it down the drain
  const drainFlow = (dt: number): number => {
    const s = structuredClone(start);
    s.flowNodes.get('sep-1')!.fluid.pressure -= 1e4;
    solver.pressureSolver.solve(s, dt, rates);
    return s.flowConnections.find(c => c.id.endsWith('separator-drain'))!.massFlowRate;
  };
  const solver = sim.solver as unknown as { pressureSolver: PressureSolver };
  const short = drainFlow(0.05), slow = drainFlow(0.4);
  assert(Math.abs(slow / short - 1) < 0.25, `drain ${short.toFixed(0)} kg/s over 50 ms, ${slow.toFixed(0)} over 400 ms`);
});

await test('Xe-100, chute broken: a small node behind a choked hole empties smoothly in long steps', () => {
  const sim = buildSimFromFile('src/presets/xe100-chute.json', { minDt: 1e-6, maxDt: 0.5, relTol: 1e-3 });
  const until = (t: number, each?: () => void): void => {
    while (sim.state.time < t - 1e-9) {
      sim.state = sim.solver.advance(sim.state, 0.5).state;
      sim.state.pendingEvents = [];
      each?.();
    }
  };
  until(65);   // the circulators, tripped at 40 s, have stopped and the core has settled to it
  const solver = sim.solver as unknown as {
    totalSteps: number; rejectionStats: Map<string, number>; pressureSolver: { lastPredictedDP: Map<string, number> };
    onSubstepComplete?: (s: typeof sim.state) => void;
  };
  const P = (id: string): number => sim.state.flowNodes.get(id)!.fluid.pressure;
  const before = solver.totalSteps;
  solver.rejectionStats.clear();
  const chute = [P('pipe-chute-1')];
  let last = sim.state;
  const worst: Record<string, number> = { 'rv-1': 0, 'cb-1': 0 };
  solver.onSubstepComplete = s => {
    chute.push(s.flowNodes.get('pipe-chute-1')!.fluid.pressure);
    for (const id of Object.keys(worst)) {
      const was = last.flowNodes.get(id)!.fluid.pressure;
      worst[id] = Math.max(worst[id], Math.abs(s.flowNodes.get(id)!.fluid.pressure - was - solver.pressureSolver.lastPredictedDP.get(id)!) / was);
    }
    last = s;
  };
  until(75);
  let turns = 0;
  for (let i = 2; i < chute.length; i++) {
    if ((chute[i] - chute[i - 1]) * (chute[i - 1] - chute[i - 2]) < 0) turns++;
  }
  const steps = solver.totalSteps - before;
  console.log(`      ${steps} steps, ${turns} turns, vessel pressure predicted within ${worst['rv-1'].toExponential(1)}, core ${worst['cb-1'].toExponential(1)}`);
  assert(steps < 80, `${steps} steps for 10 s`);
  assert(!solver.rejectionStats.has('stage-failure'), `${solver.rejectionStats.get('stage-failure')} steps could not be taken at all`);
  assert(turns < 0.25 * steps, `the chute's pressure turned round ${turns} times in ${steps} steps`);
  assert(worst['rv-1'] < 2e-4, `the solve mispredicts the vessel by ${worst['rv-1']} of its pressure in a step`);
  // The core's helium follows its pebbles within a few tenths of a second, so
  // what heat it takes up depends on the length of the step, and the solve goes
  // by the last step's: it is out where a long step follows a short one. That
  // does not add up (at 75 s, within 0.01% of the pressure 0.03 s steps give).
  assert(worst['cb-1'] < 1e-3, `the solve mispredicts the core by ${worst['cb-1']} of its pressure in a step`);

  // The turbine is shut in by now and its stages stand at condenser vacuum,
  // behind check valves on lines from a hot deaerator and heaters. Nothing is
  // left to choke the lines between them.
  until(80);
  let choked = 0;
  solver.onSubstepComplete = s => {
    for (const c of s.flowConnections) {
      if (!c.isChoked || !c.fromNodeId.startsWith('turbine-1')) continue;
      const ratio = (at: typeof s): number => {
        const a = at.flowNodes.get(c.fromNodeId)!.fluid.pressure, b = at.flowNodes.get(c.toNodeId)!.fluid.pressure;
        return Math.min(a, b) / Math.max(a, b);
      };
      if (Math.min(ratio(last), ratio(s)) > 0.7) choked++;
    }
    last = s;
  };
  last = sim.state;
  until(95);
  assert(choked === 0, `a line inside the shut-in turbine was called choked ${choked} times with next to no pressure across it`);
});

test('A tank whose top outlet uncovers during the step has an average state', () => {
  // 43 kg of water at 75 C in a 90 L tank, emptying backwards through its inlet
  // at 53 kg/s. The surface leaves that opening part way through the step, and
  // within a few per cent of the tank's energy what goes out turns from water
  // (300 kJ/kg) to steam (2600 kJ/kg).
  const tank = {
    id: 'tank', label: 'tank', volume: 0.0901209, height: 0.9971267, flowArea: 0.115076, hydraulicDiameter: 0.339229, elevation: 14.7,
    fluid: {
      mass: 42.5274915, internalEnergy: 13424723.644, temperature: 348.426631, pressure: 39063.296, phase: 'two-phase',
      quality: 0.00026752173, gasVolume: 0.0464994592, iceFraction: 0,
    },
    phaseTraffic: {
      ends: [
        { id: 'inlet>', lo: 0.8013212, hi: 0.9971267, liquid: -9.36496, steam: -0.01276666, gas: 0 },
        { id: 'drain<', lo: 0, hi: 0.065681, liquid: -2.175965, steam: -0.00002869, gas: 0 },
      ],
      boiling: 0.0156872, made: [],
    },
  } as unknown as FlowNode;
  const out = [
    { flow: 53.2563776, fromEnd: false, conn: { id: 'inlet', fromNodeId: 'x', toNodeId: 'tank', flowArea: 0.120448, hydraulicDiameter: 0.391611, fromElevation: 1.5, toElevation: 0.9971267 } },
    { flow: 4.8939498, fromEnd: true, conn: { id: 'drain', fromNodeId: 'tank', toNodeId: 'x', flowArea: 0.0065722, hydraulicDiameter: 0.0914767, fromElevation: 0.0199425, toElevation: 0 } },
  ] as unknown as OutLine[];
  const end = averageState(tank, 0.13578537, { dMass: -58.121223, dEnergy: -18419522.6 }, out);
  assert(end.fluid.mass > 0 && end.fluid.internalEnergy < tank.fluid.internalEnergy, 'it is emptying');
});

await test('water dragging gas out of a half-drained casing has one answer, whatever the step', () => {
  // A PWR's loop seal as its core boils dry: 75 kg/s of water sloshes from the
  // pump casing (pump-1) back to the steam generator, and the harder it is pulled
  // the more gas comes with it. Re-priced from one solve to the next without its
  // slope, the flow was 75 kg/s over 20 ms and 104 over 25.
  const at = JSON.parse(fs.readFileSync('scripts/test-plants/loop-seal-slosh.json', 'utf-8')) as { nodes: FlowNode[]; conns: FlowConnection[] };
  for (const n of at.nodes) if (n.fluid.ncg) n.fluid.ncg = cloneGasComposition(n.fluid.ncg);   // (gases added since it was saved)
  const flow = (dt: number): number => {
    const { nodes, conns } = structuredClone(at);
    const state = { time: 0, flowNodes: new Map(nodes.map(n => [n.id, n])), thermalNodes: new Map(), flowConnections: conns,
      convectionConnections: [], thermalConnections: [], components: { pumps: new Map(), valves: new Map(), checkValves: new Map() },
    } as unknown as SimulationState;
    new PressureSolver().solve(state, dt);
    return -conns.find(c => c.toNodeId === 'pump-1')!.massFlowRate;
  };
  let last = flow(0.005);
  for (let ms = 10; ms <= 60; ms += 5) {
    const now = flow(ms / 1000);
    assert(Math.abs(now - last) < 3, `${last.toFixed(1)} kg/s over ${ms - 5} ms, ${now.toFixed(1)} over ${ms}`);
    last = now;
  }
});

report('Draws that follow the step');
