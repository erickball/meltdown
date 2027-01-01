/**
 * An ice condenser: ice melting at its face (operators/ice-bed.ts), and the
 * bed of it between the two rooms of a building, with doors that only let gas
 * in at the bottom and out at the top.
 *
 * Usage: npx tsx scripts/test-ice-condenser.ts
 */
import { test, assert, assertBetween, report, buildSim, run, nodePressure, assertStateSane, totalMassAndEnergy, buildSimFromFile, type Sim } from './lib/sim-harness';
import {
  filmRunoff, solveIceFace, iceResponse, iceFaceConductance, iceNodeId, iceLevelNodeId, meltwaterEnergy, ICE_LEVELS,
  ICE_MELTING_POINT, ICE_HEAT_OF_FUSION, ICE_SPECIFIC_HEAT,
} from '../src/simulation/operators/ice-bed';
import { iceCondenserPorts, iceCondenserSizes, iceBasketPositions } from '../src/ice-condenser-geometry';
import { fileURLToPath } from 'url';
import type { ConvectionConnection, SimulationState, ThermalNode } from '../src/simulation/types';
import type { Connection, IceCondenserComponent, PlantComponent } from '../src/types';

// ---------------------------------------------------------------------------
// The face
// ---------------------------------------------------------------------------

test('the face of ice sits between the ice and the gas, and stops at its melting point', () => {
  const G = 1000, h = 500;
  const face = (gas: number) => solveIceFace(258, gas, G, T => h * (T - gas));
  const cold = face(268);
  assert(!cold.melting, 'ice in gas below freezing melts');
  assertBetween(cold.temperature, 258 + 10 / 3 - 1e-6, 258 + 10 / 3 + 1e-6, 'K at the face');
  const hot = face(373);
  assert(hot.melting && hot.temperature === ICE_MELTING_POINT, 'ice in steam does not melt');
  // Through the onset the heat has no step in it
  const onset = ICE_MELTING_POINT + G * (ICE_MELTING_POINT - 258) / h;
  const a = face(onset - 1e-4), b = face(onset + 1e-4);
  assert(!a.melting && b.melting && Math.abs(a.heatToGas - b.heatToGas) < 1, `${a.heatToGas} W and ${b.heatToGas} W either side of melting`);
  // Gas colder than the ice takes heat off it
  assert(face(250).heatToGas > 0, 'cold gas does not cool the ice');
});

test('what goes into ice either warms it or melts it, and adds up', () => {
  const ice = { id: 'i', temperature: 263, mass: 800, initialMass: 1000, specificHeat: ICE_SPECIFIC_HEAT, ice: { faceConductance: 15 } } as unknown as ThermalNode;
  const conn = { surfaceArea: 30 } as ConvectionConnection;
  for (const Q of [-2000, 500, 5000, 5e6]) {
    const { melt, dTemperature } = iceResponse(ice, conn, Q);
    const back = melt * (ICE_HEAT_OF_FUSION + ICE_SPECIFIC_HEAT * (ICE_MELTING_POINT - 263)) + 800 * ICE_SPECIFIC_HEAT * dTemperature;
    assertBetween(back, Q - 1e-6 * Math.abs(Q), Q + 1e-6 * Math.abs(Q), 'W accounted for');
    assert(melt >= 0 && (Q > 3660) === (melt > 0), `${melt} kg/s melting at ${Q} W`);
  }
  assertBetween(iceFaceConductance(0.305, 455), 10, 25, 'W/m2K from the face of a basket');
});

test('meltwater runs down the baskets, faster the more there is of it', () => {
  const conn = { surfaceArea: 1e4, tubeHeight: 7 } as ConvectionConnection;
  const off = (film: number): number => filmRunoff({ ice: { faceConductance: 15, film } } as unknown as ThermalNode, conn);
  // 1 t over 1e4 m2 is 0.1 mm thick and falls at 18 mm/s
  assertBetween(off(1000), 2.3, 2.8, 'kg/s off 1 t');
  assertBetween(off(10e3) / off(1000), 999, 1001, 'times as much off ten times the water');
  assert(off(0) === 0, 'water off dry ice');
});

// ---------------------------------------------------------------------------
// A bed between two rooms
// ---------------------------------------------------------------------------

const DECK = 12, AIR = { N2: 0.78, O2: 0.21, Ar: 0.009 };
const bed: IceCondenserComponent = {
  id: 'ice', type: 'iceCondenser', label: 'Ice', position: { x: 0, y: 0 }, rotation: 0, elevation: 8, containedBy: 'bui',
  outerDiameter: 20, bedWidth: 3, arc: 300, height: 14, bedHeight: 11,
  basketCount: 900, basketDiameter: 0.305, iceMass: 330e3, iceTemperature: 264,
  inletDoorPressure: 50, outletDoorPressure: 50, fillLevel: 0, ports: [],
  fluid: { temperature: 264, pressure: 200, phase: 'vapor', quality: 1, flowRate: 0 },
  initialNcg: AIR,
} as unknown as IceCondenserComponent;
bed.ports = iceCondenserPorts(bed);

/** A 20 m round building of two rooms with the bed between them, and a tank of steam that lets go into the lower one. */
function plant(opts: { iceMass?: number; steam?: boolean } = {}): Sim {
  const components: Array<[string, PlantComponent]> = [
    ['bui', {
      id: 'bui', type: 'building', label: 'Containment', position: { x: 0, y: 0 }, rotation: 0, elevation: 0,
      shape: 'cylinder', diameter: 20, height: 30, floors: [DECK], floorThickness: [1], steelFraction: 0.05,
      steelForm: 'rebar', pressureRating: 5, fillLevel: 0, nqa1: true, initialNcg: AIR,
      fluid: { temperature: 305, pressure: 101325, phase: 'vapor', quality: 1, flowRate: 0 },
      ports: ['low', 'high', 'floor', 'break'].map(p => ({ id: `bui-${p}`, position: { x: 0, y: 0 }, direction: 'both' })),
    } as unknown as PlantComponent],
    ['ice', { ...bed, iceMass: opts.iceMass ?? bed.iceMass }],
    ...(opts.steam === false ? [] : [['tan', {
      id: 'tan', type: 'tank', label: 'Steam', position: { x: 0, y: 0 }, rotation: 0, elevation: 1, containedBy: 'bui',
      width: 4, height: 6, wallThickness: 0.05, fillLevel: 0.9, pressureRating: 80,
      fluid: { temperature: 537, pressure: 50e5, phase: 'two-phase', quality: 0.1, flowRate: 0 },
      ports: [{ id: 'tan-top', position: { x: 0, y: -3 }, direction: 'both' }],
    } as unknown as PlantComponent] as [string, PlantComponent]]),
  ];
  const line = (from: string, fromPort: string, to: string, toPort: string, fromElevation: number, toElevation: number, flowArea: number): Connection =>
    ({ fromComponentId: from, fromPortId: fromPort, toComponentId: to, toPortId: toPort, fromElevation, toElevation, flowArea, length: 1 });
  return buildSim(components, [
    line('bui', 'bui-low', 'ice', 'ice-inlet', 9.5, 1.5, 15),
    line('ice', 'ice-outlet', 'bui', 'bui-high', 14, 22, 20),
    line('ice', 'ice-drain', 'bui', 'bui-floor', 0, 1, 0.3),
    ...(opts.steam === false ? [] : [line('tan', 'tan-top', 'bui', 'bui-break', 1, 2, 0.05)]),
  ]);
}

const levels = (s: SimulationState): ThermalNode[] => Array.from({ length: ICE_LEVELS }, (_, k) => s.thermalNodes.get(iceNodeId('ice', k))!);
const iceMass = (s: SimulationState): number => levels(s).reduce((m, n) => m + n.mass, 0);
const film = (s: SimulationState): number => levels(s).reduce((m, n) => m + n.ice!.film, 0);
/** J in the water, gas and solids, ice counted from water at its melting point. */
const energyOf = (s: SimulationState): number => {
  let U = totalMassAndEnergy(s).energy;
  for (const n of s.thermalNodes.values()) {
    U += n.ice ? n.ice.film * meltwaterEnergy() + n.mass * (ICE_SPECIFIC_HEAT * (n.temperature - ICE_MELTING_POINT) - ICE_HEAT_OF_FUSION + meltwaterEnergy()) : 0;
  }
  return U;
};

test('the bed is taken out of the rooms it stands in', () => {
  const { state } = plant(), sizes = iceCondenserSizes(bed), plan = Math.PI * 100;
  const lower = state.flowNodes.get('bui-r1')!, upper = state.flowNodes.get('bui-r2')!;
  const gas = { volume: levels(state).reduce((v, _, k) => v + state.flowNodes.get(iceLevelNodeId('ice', k))!.volume, 0) };
  const solid = sizes.iceCrossSection * bed.bedHeight;
  assertBetween(lower.volume, plan * DECK - sizes.planArea * 4 - 1, plan * DECK - sizes.planArea * 4 + 1, 'm3 in the lower room');
  assertBetween(lower.volume + upper.volume + gas.volume + solid, plan * 29, plan * 29 + sizes.planArea, 'm3 in all of it (the bed fills its own hole in the deck)');
  assertBetween(iceBasketPositions(bed, 60).at.length, 40, 80, 'baskets drawn');
});

test('with nothing happening the doors stay shut and the ice stays', () => {
  const sim = plant({ steam: false }), m0 = iceMass(sim.state);
  run(sim, 120, 0.1);
  assertBetween(iceMass(sim.state), 0.9999 * m0, m0, 'kg of ice after two minutes');
  for (const n of levels(sim.state)) assertBetween(n.temperature, 263.5, 264.5, 'K the ice is');
});

test('steam let in below is condensed on the ice, and only the air comes out on top', () => {
  const sim = plant(), s0 = sim.state;
  const m0 = totalMassAndEnergy(s0).mass + iceMass(s0) + film(s0), U0 = energyOf(s0), ice0 = iceMass(s0);
  const tank0 = s0.flowNodes.get('tan')!.fluid.mass, top0 = s0.flowNodes.get('bui-r2')!.fluid.mass;
  let peak = 0;
  for (let i = 0; i < 40; i++) {
    run(sim, 1, 0.02);
    peak = Math.max(peak, nodePressure(sim.state, 'bui-r1'));
    if (i % 10 === 9) {
      const s = sim.state;
      console.log(`  t=${s.time.toFixed(0)} low=${(nodePressure(s, 'bui-r1') / 1e5).toFixed(3)} bed ${levels(s).map((n, k) => `${(s.flowNodes.get(iceLevelNodeId('ice', k))!.fluid.temperature - 273.15).toFixed(0)}C ${(n.mass / 1e3).toFixed(1)}t ${s.flowNodes.get(iceLevelNodeId('ice', k))!.fluid.mass.toFixed(0)}kg`).join(' | ')} ` +
        `up=${(nodePressure(s, 'bui-r2') / 1e5).toFixed(3)} bar sump=${s.flowNodes.get('bui-r1')!.fluid.mass.toFixed(0)}kg dt=${sim.solver.getMetrics?.().currentDt}`);
    }
  }
  const s = sim.state;
  assertStateSane(s);
  const let_go = tank0 - s.flowNodes.get('tan')!.fluid.mass, melted = ice0 - iceMass(s);
  console.log(`  ${let_go.toFixed(0)} kg let go, ${melted.toFixed(0)} kg melted (${film(s).toFixed(0)} kg of it still on the baskets), peak ${(peak / 1e5).toFixed(2)} bar`);
  assert(let_go > 20e3, `only ${let_go} kg of steam and water`);
  assertBetween(melted / let_go, 0.2, 4, 'kg of ice per kg let go');
  const m1 = totalMassAndEnergy(s).mass + iceMass(s) + film(s);
  assertBetween(m1 - m0, -1e-5 * m0, 1e-5 * m0, 'kg gained overall');
  assert(s.flowNodes.get('bui-r2')!.fluid.mass - top0 < 0.03 * let_go, 'steam reached the upper room past the ice');
  // Nothing outside the fluid and the ice but walls, which only take heat
  const lost = U0 - energyOf(s);
  assertBetween(lost, -1e-3 * Math.abs(U0), 0.1 * Math.abs(U0), 'J into the walls');
});

test('without the ice the same steam pushes the pressure much higher', () => {
  const rise = (iceMass?: number): number => {
    const sim = plant({ iceMass });
    run(sim, 60, 0.02);
    return nodePressure(sim.state, 'bui-r1') - 101325;
  };
  const iced = rise(), bare = rise(1);
  assert(bare > 1.8 * iced, `${(iced / 1e3).toFixed(0)} kPa over with ice, ${(bare / 1e3).toFixed(0)} without`);
});

test('the last of the ice melts away without going past nothing', () => {
  const sim = plant({ iceMass: 600 });
  run(sim, 60, 0.02);
  assertStateSane(sim.state);
  const left = iceMass(sim.state);
  assertBetween(left, 0, 200, 'kg left of 600');
});

test('the return fans open their own dampers, and blow', () => {
  const sim = buildSimFromFile(fileURLToPath(new URL('../src/presets/ice-condenser.json', import.meta.url)));
  for (const id of ['fan-1', 'fan-2']) Object.assign(sim.state.components.pumps.get(id)!, { running: true, effectiveSpeed: 1 });
  run(sim, 12, 0.5);
  for (const id of ['fan-1', 'fan-2']) {
    const out = sim.state.flowConnections.find(c => c.fromNodeId === id)!.massFlowRate;
    assertBetween(out, 15, 45, `kg/s from ${id}, rated 22`);
  }
});

test('spray through the running fans: the puddle in their casings is swept out as it comes, at any step', () => {
  // 30 kg/s of air takes ~0.3 kg of spray off a casing's floor in 20 ms. Steps
  // of 50 ms had that at -0.8 kg on the way, settled the casing at a depth and a
  // flow that were no balance, and could be no longer.
  const sim = buildSimFromFile(fileURLToPath(new URL('../src/presets/ice-condenser.json', import.meta.url)), { maxDt: 0.5, relTol: 1e-3 });
  for (const id of ['fan-1', 'fan-2', 'cs-pump-1']) Object.assign(sim.state.components.pumps.get(id)!, { running: true, effectiveSpeed: 1 });
  run(sim, 8, 0.5);
  const solver = sim.solver as unknown as { totalSteps: number };
  const before = solver.totalSteps, from = sim.state.time;
  run(sim, 6, 0.5);
  const mean = (sim.state.time - from) / (solver.totalSteps - before);
  const water = sim.state.flowNodes.get('fan-1')!.fluid.mass;
  assertBetween(water, 0.4, 1, 'kg of water and steam in the casing');
  assert(mean > 0.12, `steps of ${(1e3 * mean).toFixed(0)} ms on average`);
});

report('Ice condenser');
