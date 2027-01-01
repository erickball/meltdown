/**
 * Passive autocatalytic recombiners (operators/recombiner.ts): hydrogen taken
 * out of a closed room at the rate of the correlation, stopping as the oxygen
 * runs out, with every atom and joule accounted for.
 *
 * Usage: npx tsx scripts/test-recombiner.ts
 */
import { test, assert, assertBetween, report, buildSim, run, assertStateSane, totalMassAndEnergy, type Sim } from './lib/sim-harness';
import {
  catalystConvectionId, catalystNodeId, recombinerReading, RecombinerRateOperator, PAR_EFFICIENCY, PAR_EXPONENT, PAR_FLOW, ratedRemoval,
} from '../src/simulation/operators/recombiner';
import { HydrogenCombustionRateOperator } from '../src/simulation/operators/combustion';
import { recombinerBank, recombinerCapacity } from '../src/recombiner-geometry';
import { nodeHeatCapacity } from '../src/simulation/operators/rate-operators';
import { nodeGasVolume } from '../src/simulation/mixture-properties';
import { M_H2O_KG_PER_MOL, totalMoles } from '../src/simulation/gas-properties';
import type { SimulationState } from '../src/simulation/types';
import { writeSimulationStateToPlant } from '../src/simulation/resume';
import { createSimulationFromPlant } from '../src/simulation/factory';
import { ConstructionManager } from '../src/construction/construction-manager';
import { componentDefinitions } from '../src/construction/component-config';
import { estimateComponentCost } from '../src/construction/cost-estimation';
import { componentFootprint } from '../src/render/grid-geometry';
import type { PlantComponent, PlantState, RecombinerComponent } from '../src/types';

interface Room {
  /** bar each */
  gas: Record<string, number>;
  T?: number; steam?: number;
  units?: number; size?: RecombinerComponent['size'];
  /** m3 and m */
  volume?: number; height?: number;
  floors?: number[]; elevation?: number; contained?: boolean;
  catalyst?: number; fill?: number;
}

/** A closed building with recombiners in it. */
function room(r: Room): Sim {
  const height = r.height ?? 10, T = r.T ?? 300;
  // (a building's stated pressure is the total)
  const pressure = (r.steam ?? 0.01) * 1e5 + Object.values(r.gas).reduce((a, b) => a + b, 0) * 1e5;
  const parts: Array<[string, PlantComponent]> = [['bui', {
    id: 'bui', type: 'building', label: 'Room', position: { x: 0, y: 0 }, rotation: 0, elevation: 0,
    shape: 'cylinder', diameter: Math.sqrt((r.volume ?? 1000) / height * 4 / Math.PI), height,
    ...(r.floors ? { floors: r.floors, floorThickness: r.floors.map(() => 0.5) } : {}),
    steelFraction: 0.05, steelForm: 'rebar', pressureRating: 20, fillLevel: r.fill ?? 0, nqa1: true, initialNcg: r.gas,
    fluid: { temperature: T, pressure, phase: r.fill ? 'two-phase' : 'vapor', quality: 1, flowRate: 0 }, ports: [],
  } as unknown as PlantComponent]];
  if (r.units !== 0) {
    parts.push(['par', {
      id: 'par', type: 'recombiner', label: 'PAR', position: { x: 0, y: 0 }, rotation: 0, elevation: r.elevation ?? 1,
      ...(r.contained === false ? {} : { containedBy: 'bui' }),
      size: r.size ?? 'large', units: r.units ?? 1, width: 1.5, height: 1.4, ports: [],
      ...(r.catalyst ? { catalystTemperature: r.catalyst } : {}),
    } as unknown as PlantComponent]);
  }
  const sim = buildSim(parts, []);
  // (closed: without what the best-sealed building leaks)
  sim.state.flowConnections = sim.state.flowConnections.filter(c => c.fromNodeId !== 'atmosphere' && c.toNodeId !== 'atmosphere');
  return sim;
}
const air = (h2: number, more: Record<string, number> = {}): Record<string, number> =>
  ({ N2: 0.78 * (1 - h2), O2: 0.21 * (1 - h2), Ar: 0.01 * (1 - h2), H2: h2, ...more });
const ncg = (s: SimulationState, id = 'bui') => s.flowNodes.get(id)!.fluid.ncg!;
const catalyst = (s: SimulationState) => s.thermalNodes.get(catalystNodeId('par'))!;
const fraction = (s: SimulationState, id = 'bui'): number => {
  const f = s.flowNodes.get(id)!.fluid;
  return ncg(s, id).H2 / (totalMoles(ncg(s, id)) + f.mass / M_H2O_KG_PER_MOL);
};

/** What the correlation says one large unit takes out of this gas, mol/s. */
const byCorrelation = (s: SimulationState): number =>
  PAR_EFFICIENCY * ncg(s).H2 / nodeGasVolume(s.flowNodes.get('bui')!) * PAR_FLOW * Math.pow(fraction(s), PAR_EXPONENT);

/** The steady catalyst temperature: hold the gas, and let the catalyst alone come to balance. */
function settle(s: SimulationState): void {
  const c = catalyst(s);
  for (let i = 0; i < 400; i++) {
    const r = recombinerReading(s, 'par')!;
    c.temperature += 5 * (r.heat - r.toGas) / nodeHeatCapacity(c);
  }
}

test('a warm recombiner takes hydrogen out at the rate of the correlation', () => {
  for (const [h2, bar] of [[0.005, 1], [0.02, 1], [0.04, 1], [0.04, 3], [0.08, 1.5]]) {
    const gas = Object.fromEntries(Object.entries(air(h2)).map(([k, v]) => [k, v * bar]));
    const { state } = room({ gas });
    settle(state);
    const rate = recombinerReading(state, 'par')!.h2, law = byCorrelation(state);
    assertBetween(rate / law, 0.95, 1.01, `of the correlation in ${100 * h2}% hydrogen at ${bar} bar`);
  }
});

test('and that is about what the makers say of theirs', () => {
  // APR1400 DCD Table 6.2.5-3: kg/h at 1.5 bar and 60 C
  for (const [size, h2, kgPerHour] of [['large', 0.04, 4.0], ['large', 0.08, 8.0], ['medium', 0.04, 1.8], ['small', 0.08, 1.8]] as const) {
    const gas = Object.fromEntries(Object.entries(air(h2)).map(([k, v]) => [k, v * 1.49]));
    const { state } = room({ gas, T: 333, size });
    settle(state);
    assertBetween(recombinerReading(state, 'par')!.h2 * 2.016e-3 * 3600 / kgPerHour, 0.75, 1.1, `of the published ${kgPerHour} kg/h`);
  }
});

test('a closed room is cleared as the correlation says, with every atom and joule kept', () => {
  const sim = room({ gas: air(0.04), catalyst: 700 });
  const c = sim.state.thermalNodes.get(catalystNodeId('par'))!, s0 = sim.state, before = { ...ncg(s0) };
  const mass0 = totalMassAndEnergy(s0).mass;
  let law = before.H2;
  const op = new RecombinerRateOperator();
  for (let t = 0; t < 1800; t += 10) {
    const r = op.computeRates(sim.state), flow = r.flowNodes.get('bui')!, solid = r.thermalNodes.get(c.id)!;
    const gained = flow.dEnergy + solid.dTemperature * nodeHeatCapacity(catalyst(sim.state)), n = -flow.dNcg!.H2;
    assertBetween(gained / n / 1000, 270, 282, 'kJ out of each mole, on the scale nodes keep theirs');
    assertBetween(flow.dNcg!.O2, -0.5 * n * (1 + 1e-9), -0.5 * n * (1 - 1e-9), 'mol/s of oxygen');
    law -= 10 * byCorrelation(sim.state);
    run(sim, 10, 1);
  }
  const after = ncg(sim.state), burnt = before.H2 - after.H2;
  const water = totalMassAndEnergy(sim.state).mass - mass0;
  assertBetween(burnt / (before.H2 - law), 0.9, 1.1, 'of what the correlation takes in half an hour');
  assert(burnt > 0.3 * before.H2, `only ${burnt} of ${before.H2} mol went`);
  assertBetween((before.O2 - after.O2) / burnt, 0.49999, 0.50001, 'mol of oxygen for each of hydrogen');
  const taken = burnt * 2.01588e-3 + burnt / 2 * 31.9988e-3;
  assertBetween(water / taken, 0.999, 1.001, 'kg of water for each of hydrogen and oxygen');
  assertBetween(before.N2, after.N2 * (1 - 1e-9), after.N2 * (1 + 1e-9), 'mol of nitrogen');
  assertStateSane(sim.state);
});

test('what the catalyst gives the gas is what it loses', () => {
  const sim = room({ gas: air(0.03), catalyst: 600 });
  run(sim, 1, 0.1);
  const conv = (sim.solver as unknown as { rateOperators: Array<{ name: string; computeRates(s: SimulationState): import('../src/simulation/rk45-solver').StateRates }> }).rateOperators
    .find(o => o.name === 'Convection')!;
  const alone: SimulationState = { ...sim.state, convectionConnections: sim.state.convectionConnections.filter(x => x.id === catalystConvectionId('par')) };
  const r = conv.computeRates(alone), gas = r.flowNodes.get('bui')!.dEnergy;
  const solid = r.thermalNodes.get(catalystNodeId('par'))!.dTemperature * nodeHeatCapacity(catalyst(sim.state));
  assert(gas > 1e4, `${gas} W from a catalyst 300 K over the room`);
  assertBetween(gas + solid, -1e-6 * gas, 1e-6 * gas, 'W made on the way');
});

test('a cold one starts by itself in minutes, and later in less hydrogen', () => {
  const half = (h2: number): number => {
    const sim = room({ gas: air(h2), volume: 50000, height: 40 });
    assertBetween(recombinerReading(sim.state, 'par')!.h2 / byCorrelation(sim.state), 1e-5, 0.02, 'of the full rate from cold');
    for (let t = 0; t < 7200; t += 5) {
      const r = recombinerReading(sim.state, 'par')!;
      const ready = (r.catalyst - r.room) / (100 * fraction(sim.state));
      if (ready > 70) { assertBetween(r.h2 / byCorrelation(sim.state), 0.8, 1.02, 'of the full rate'); return t; }
      run(sim, 5, 1);
    }
    throw new Error(`still cold after two hours in ${100 * h2}% hydrogen`);
  };
  const four = half(0.04), one = half(0.01);
  assertBetween(four, 60, 900, 's to warm in 4%');
  assert(one > 1.2 * four, `${one} s in 1%, ${four} s in 4%`);
});

test('it starves as the oxygen runs out, without a step', () => {
  const sim = room({ gas: { N2: 1, H2: 0.06, O2: 0.01 }, catalyst: 500, volume: 200 });
  const O0 = ncg(sim.state).O2, H0 = ncg(sim.state).H2;
  run(sim, 6 * 3600, 5);
  const { O2, H2 } = ncg(sim.state);
  assertBetween(O2 / O0, 0, 0.02, 'of the oxygen left');
  assertBetween(H0 - H2, 1.95 * O0, 2 * O0, 'mol of hydrogen gone');
  assertBetween(catalyst(sim.state).temperature - sim.state.flowNodes.get('bui')!.fluid.temperature, -1, 15, 'K over the room, with nothing to burn');
  // None at all
  const inert = room({ gas: { N2: 1, H2: 0.06 }, catalyst: 500 });
  assert(recombinerReading(inert.state, 'par')!.h2 === 0, 'hydrogen burns with no oxygen');
  // And the rate falls smoothly with it
  let last = Infinity;
  for (const o2 of [0.2, 0.1, 0.05, 0.03, 0.02, 0.01, 0.003, 0.0003]) {
    const { state } = room({ gas: { N2: 0.95 - o2, H2: 0.04, O2: o2 } });
    settle(state);
    const rate = recombinerReading(state, 'par')!.h2;
    assert(rate < last, `${rate} mol/s with ${o2} bar of oxygen, ${last} with more`);
    last = rate;
  }
});

test('carbon monoxide goes too, at half the rate, once hydrogen has warmed the catalyst', () => {
  const { state } = room({ gas: air(0.03, { CO: 0.03 }) });
  settle(state);
  const r = recombinerReading(state, 'par')!;
  assertBetween(r.co / r.h2, 0.47, 0.51, 'of the hydrogen rate, mole for mole');
  const d = new RecombinerRateOperator().computeRates(state).flowNodes.get('bui')!.dNcg!;
  assertBetween(d.CO + d.CO2, -1e-12, 1e-12, 'mol/s of carbon');
  assertBetween(2 * d.O2 + d.CO + 2 * d.CO2 - d.H2, -1e-9, 1e-9, 'mol/s of oxygen atoms, those in the water too');
  const cold = room({ gas: air(0, { CO: 0.05 }) });
  assert(recombinerReading(cold.state, 'par')!.co === 0, 'a cold catalyst burns carbon monoxide');
});

/** The least hydrogen (% of the gas) whose steady catalyst lights the room it is in. */
function lightsAt(steam: number): number {
  for (let h2 = 0.03; h2 < 0.2; h2 += 0.0025) {
    const { state } = room({ gas: { N2: 0.78, O2: 0.21, H2: h2 * (0.99 + steam) / (1 - h2) }, T: steam > 0.05 ? 385 : 300, steam });
    settle(state);
    const burning = -(new HydrogenCombustionRateOperator().computeRates(state).flowNodes.get('bui')?.dNcg?.H2 ?? 0);
    if (burning > 3 * recombinerReading(state, 'par')!.h2) return 100 * fraction(state);
  }
  return Infinity;
}

test('its catalyst lights a room with too much hydrogen in it, and steam puts that off', () => {
  const dry = lightsAt(0.01), wet = lightsAt(0.8);
  console.log(`   lit at ${dry.toFixed(1)}% dry, ${wet.toFixed(1)}% in 45% steam`);
  // THAI: about 5.5% dry, 8-9% in steam; BMC and KALI 7% and up
  assertBetween(dry, 5, 7, '% hydrogen when it lit, dry');
  assertBetween(wet, dry + 1, 10, '% hydrogen when it lit, in steam');
  // And it is a fire: over in a minute or two, where the recombiner would take hours
  for (const [h2, burns] of [[0.04, false], [0.08, true]] as const) {
    const sim = room({ gas: air(h2), catalyst: 300 + 9700 * h2 }), n = ncg(sim.state).H2;
    let P = 0;
    for (let t = 0; t < 120; t++) { run(sim, 1, 0.5); P = Math.max(P, sim.state.flowNodes.get('bui')!.fluid.pressure); }
    const left = ncg(sim.state).H2 / n;
    assert(burns ? left < 0.3 && P > 1.8e5 : left > 0.9 && P < 1.2e5, `${100 * h2}%: ${left} of it left after two minutes, ${P} Pa at most`);
  }
});

test('it works on the room it stands in', () => {
  const low = room({ gas: air(0.03), floors: [5], elevation: 1 }), high = room({ gas: air(0.03), floors: [5], elevation: 6 });
  assert(recombinerReading(low.state, 'par')!.roomId === 'bui-r1' && recombinerReading(high.state, 'par')!.roomId === 'bui-r2', 'in the wrong room');
  const was = [ncg(high.state, 'bui-r1').H2, ncg(high.state, 'bui-r2').H2];
  run(high, 600, 1);
  assert(ncg(high.state, 'bui-r1').H2 === was[0], 'hydrogen went from the room it is not in');
  assert(ncg(high.state, 'bui-r2').H2 < 0.99 * was[1], 'no hydrogen went from the room it is in');
});

test('under water it does nothing', () => {
  const sunk = room({ gas: air(0.03), fill: 0.5, elevation: 1 }), dry = room({ gas: air(0.03), fill: 0.05, elevation: 1 });
  assert(recombinerReading(sunk.state, 'par')!.h2 === 0, 'it burns hydrogen under water');
  assert(recombinerReading(dry.state, 'par')!.h2 > 0, 'over the water it does nothing');
  run(dry, 300, 1);
  assertStateSane(dry.state);
});

test('a hot catalyst is saved with the plant', () => {
  const { state } = room({ gas: air(0.03), catalyst: 650 });
  const plant = { components: new Map([['par', { id: 'par', type: 'recombiner' }]]), connections: [] } as unknown as PlantState;
  writeSimulationStateToPlant(state, plant);
  assertBetween((plant.components.get('par') as RecombinerComponent).catalystTemperature!, 650, 650, 'K written');
});

test('a building without one is as it was, and so is one with it outdoors', () => {
  const runOf = (r: Partial<Room>): string => {
    const sim = room({ gas: air(0.03), ...r });
    run(sim, 60, 1);
    return JSON.stringify(sim.state.flowNodes.get('bui')!.fluid);
  };
  const { state } = room({ gas: air(0.03), units: 0 });
  assert(new RecombinerRateOperator().computeRates(state).flowNodes.size === 0, 'it finds something to do');
  assert(new RecombinerRateOperator().getMaxStableDt(state) === Infinity, 'it limits the step');
  assert(runOf({ units: 0 }) === runOf({ contained: false }), 'one outdoors changes the building');
});

test('a bank of them adds up, and stands without overlapping', () => {
  const rate = (units: number, size: RecombinerComponent['size']): number => {
    const { state } = room({ gas: air(0.04), units, size });
    settle(state);
    return recombinerReading(state, 'par')!.h2;
  };
  assertBetween(rate(6, 'large') / rate(1, 'large'), 6 - 1e-6, 6 + 1e-6, 'times one unit');
  assertBetween(recombinerCapacity({ size: 'small', units: 4 }), 0.9, 0.9, 'large units in four small ones');
  for (const units of [1, 2, 5, 12, 47]) {
    const bank = recombinerBank({ size: 'large', units });
    assert(bank.at.length === units && new Set(bank.at.map(p => `${p.x},${p.y}`)).size === units, `${units} are not all there`);
    for (const p of bank.at) assert(Math.abs(p.x) + bank.unitWidth / 2 <= bank.width / 2 + 1e-9, 'one sticks out of the bank');
  }
});

test('one placed from the palette stands in its building and works as its dialog says', () => {
  const plant: PlantState = { components: new Map(), connections: [], simTime: 0, simSpeed: 1, isPaused: true };
  const manager = new ConstructionManager(plant);
  const place = (type: string, more: Record<string, unknown> = {}, containedBy?: string): string => {
    const properties = Object.fromEntries(componentDefinitions[type].options.filter(o => o.type !== 'calculated').map(o => [o.name, o.default]));
    return manager.createComponent({ type, name: type, position: { x: 0, y: 0 }, properties: { ...properties, ...more }, ...(containedBy ? { containedBy } : {}) } as never)!;
  };
  const building = place('building'), id = place('recombiner', { units: 6 }, building);
  const par = (): RecombinerComponent => plant.components.get(id) as RecombinerComponent;
  assert(par().width === recombinerBank(par()).width, 'drawn at some other width');
  manager.updateComponent(id, { size: 'small', units: 12 });
  assert(par().size === 'small' && par().units === 12 && par().width === recombinerBank(par()).width, 'the edit did not take');
  assert(componentFootprint(par()).w >= par().width, 'its footprint is narrower than it is');
  assertBetween(createSimulationFromPlant(plant).thermalNodes.get(catalystNodeId(id))!.recombiner!.capacity, 2.7 - 1e-9, 2.7 + 1e-9, 'large units in the simulation');
  const cost = (units: number): number => estimateComponentCost('recombiner', { size: 'large', units, nqa1: true }).total;
  assertBetween(cost(4) / cost(1), 4 - 1e-9, 4 + 1e-9, 'cost of four over one');

  const { state } = room({ gas: { H2: 0.06, O2: 0.3, N2: 1.13 }, T: 333.15, steam: 0.01 });
  settle(state);
  assertBetween(ratedRemoval(1, 0.04) / (recombinerReading(state, 'par')!.h2 * 2.016e-3 * 3600), 0.9, 1.1, 'the dialog\'s rate over the one it runs at');
});

report('recombiners');
