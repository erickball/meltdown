/**
 * A small fast core in a pool of sodium, EBR-II's size: what it feels, by where the
 * sodium is and by what has warmed; its bonded fuel; electromagnetic pumps; sodium
 * boiling in it; and NaK carrying its heat to an air cooler, from cold.
 *
 *   npx tsx scripts/test-sodium-core.ts   (also part of `npm test`)
 */
import * as fs from 'fs';
import { test, assert, assertBetween, report, buildSimFromPlantJson, flowRate } from './lib/sim-harness';
import { latticeReactivity } from '../src/simulation/lattice';
import { rodsLowered } from '../src/simulation/operators/core-expansion';
import { EM_FIELD_TIME } from '../src/simulation/operators/pump-curve';
import { solveRegions } from '../src/simulation/operators/region-neutronics';
import { cannotHold } from '../src/simulation/plant-coolants';
import { SODIUM } from '../src/simulation/plain-liquid';
import type { SimulationState } from '../src/simulation/types';

const PLANT = fs.readFileSync(new URL('../src/presets/sfr.json', import.meta.url), 'utf-8');
const parts = new Map(JSON.parse(PLANT).components as [string, any][]);
const POOL = ['bui-1', 'rv-1', 'cb-1', 'bui-ctl', 'pump-1', 'pump-2', 'pump-aux'];
const NAK = ['dhx-1', 'air-1', 'stack-1', 'val-damper-1', 'pipe-nak-hot', 'pipe-nak-cold', 'nak-tank'];

/** The preset's tank with its core and pumps, what leaves the core going straight back in the pool, and no steam anywhere. */
function pool(core: object = {}, more: string[] = [], change?: (c: Map<string, any>) => void) {
  const plant = JSON.parse(PLANT), keep = new Set([...POOL, ...more]);
  plant.components = plant.components.filter(([id]: [string]) => keep.has(id));
  const c = new Map<string, any>(plant.components);
  plant.connections = plant.connections.filter((k: any) => [k.fromComponentId, k.toComponentId].every(id => keep.has(id) || id === 'atmosphere' && more.length));
  plant.connections.push({ fromComponentId: 'pump-aux', fromPortId: 'pump-aux-outlet', toComponentId: 'rv-1', toPortId: 'rv-1-ihx-return',
    fromElevation: 0.3, toElevation: 3, flowArea: 0.1, length: 3, resistanceCoeff: 2, initialFlowRate: 485 });
  Object.assign(c.get('cb-1'), core);
  change?.(c);
  return buildSimFromPlantJson(plant);
}
type Sim = ReturnType<typeof pool>;
const run = (sim: Sim, until: number, each?: () => void): void => {
  while (sim.state.time < until) { sim.state = sim.solver.advance(sim.state, 0.25).state; sim.state.pendingEvents = []; each?.(); }
};

const whole = pool(), n = whole.state.neutronics, lp = n.latticeParams!;
const REF = { fuelTemp: lp.refFuelTemp, coolantDensity: lp.refModeratorDensity, coolantTemp: lp.refCoolantTemp! };
const base = latticeReactivity(lp, REF), pcm = (more: object): number => 1e5 * (latticeReactivity(lp, { ...REF, ...more }) - base);

test('reactivity per kelvin: all of it negative, and hardly any of it Doppler', () => {
  const thins = 0.236;    // kg/m3 a kelvin
  const inside = pcm({ coolantDensity: REF.coolantDensity - 20 }) / 20 * thins, round = pcm({ aroundDensity: lp.refAroundDensity! - 20 }) / 20 * thins;
  const width = pcm({ widthStretch: 1.001 }) * 1.85e-2, long = pcm({ fuelStretch: 1.001 }) * 1.76e-2;
  const doppler = (pcm({ fuelTemp: REF.fuelTemp + 100 }) - pcm({ fuelTemp: REF.fuelTemp - 100 })) / 200;
  assertBetween(inside, -1.5, -0.5, 'sodium in it, pcm/K'); assertBetween(round, -3, -1.2, 'sodium round it, pcm/K');
  assertBetween(width, -1.6, -0.6, 'its width, pcm/K'); assertBetween(long, -0.6, -0.1, 'its fuel lengthening, pcm/K');
  assertBetween(doppler, -0.2, 0, 'Doppler, pcm/K');
  // EBR-II measured 0.72 cents/K at the inlet, -4.9 pcm/K. The steel round this core was chosen to come near it
  assertBetween(inside + round + width + long + doppler, -5.5, -3.8, 'all of it, pcm/K');
});

test('with sodium in its fuel gap the fuel is within 100 K of its cladding', () => {
  const gap = (gapFill?: string): number => {
    const s = pool({ gapFill, pelletCladGap: gapFill ? 250 : 40 }); run(s, 20);
    return s.state.thermalNodes.get('cb-1-fuel')!.temperature - s.state.thermalNodes.get('cb-1-clad')!.temperature;
  };
  const bonded = gap('sodium'), helium = gap();
  assertBetween(bonded, 15, 100, 'K, sodium'); assert(helium > 2 * bonded, `${helium.toFixed(0)} K through 40 um of helium, ${bonded.toFixed(0)} K through 250 um of sodium`);
});

test('hot drives lower the rods and a hot vessel lifts them off again', () => {
  const warm = (id: string, by: number): number => {
    const s = { ...whole.state, thermalNodes: new Map(whole.state.thermalNodes) }, t = s.thermalNodes.get(id)!;
    s.thermalNodes.set(id, { ...t, temperature: t.temperature + by });
    return rodsLowered(n, s) * lp.activeHeight * 1000;
  };
  assertBetween(warm('cb-1-drives', 0), -1e-9, 1e-9, 'mm with nothing warmed');
  assertBetween(warm('cb-1-drives', 100), 2, 3.5, 'mm down, drives 100 K up');
  assertBetween(warm('rv-1-wall', 100), -4, -2.5, 'mm down, vessel 100 K up');
});

// --- Where the sodium goes --------------------------------------------------

/** pcm with each level of the core emptied, bottom first, then all of them; rods out. */
function emptied(core: object): number[] {
  const { state } = pool({ axialNodes: 5, ...core }), m = state.neutronics, levels = [...new Set(m.regions!.cells.map(c => c.coolant))];
  const rho = (empty: string[]): number => {
    const flowNodes = new Map(state.flowNodes);
    for (const id of empty) { const f = flowNodes.get(id)!; flowNodes.set(id, { ...f, fluid: { ...f.fluid, mass: f.volume } }); }
    return 1e5 * solveRegions({ ...m, controlRodPosition: 1 }, { ...state, flowNodes } as SimulationState, Infinity).rho;
  };
  const full = rho([]);
  return [...levels.map(id => [id]), levels].map(ids => rho(ids) - full);
}

test('a small core loses by a void anywhere; the middle of a big plutonium one gains', () => {
  const small = emptied({});
  assert(small.every(x => x < -400), `small: ${small.map(x => x.toFixed(0))} pcm`);
  const big = emptied({ coreDiameter: 1.9, activeFuelHeight: 1, actualFuelRodCount: 54096, enrichment: 0.0025, plutonium: 0.15 });
  assert(big[2] > 150 && big[0] < 0 && big[4] < 0, `big: ${big.map(x => x.toFixed(0))} pcm`);
  console.log(`  an empty fifth of the core, bottom to top, then all: small ${small.map(x => x.toFixed(0)).join(' ')}; big ${big.map(x => x.toFixed(0)).join(' ')} pcm`);
});

test('sodium that boils out of the core takes the power down, and runs back in', () => {
  const sim = pool({ axialNodes: 4 }, [], c => { for (const i of ['pump-1', 'pump-2']) c.get(i).flywheelInertia = 5; });
  const levels = [...new Set(sim.state.neutronics.regions!.cells.map(c => c.coolant))];
  const sodium = (): number => [...sim.state.flowNodes.values()].filter(f => f.fluid.coolant === 'sodium').reduce((sum, f) => sum + f.fluid.mass, 0);
  // (without its size to hold it, and with rods drawn a little: as it is, it does not get near boiling)
  delete sim.state.neutronics.expansion;
  sim.state.neutronics.controlRodPosition += 0.08;
  for (const i of ['pump-1', 'pump-2', 'pump-aux']) sim.state.components.pumps.get(i)!.running = false;
  const start = sodium();
  let least = Infinity, before = 0, rho = 0, hottest = 0, back = false;
  run(sim, 28, () => {
    const s = sim.state, fill = Math.min(...levels.map(id => { const f = s.flowNodes.get(id)!; return f.fluid.mass / f.volume; }));
    hottest = Math.max(hottest, ...levels.map(id => s.flowNodes.get(id)!.fluid.temperature));
    if (least > 700) before = s.neutronics.power;
    if (fill < least) { least = fill; rho = s.neutronics.reactivity; }
    if (least < 300 && fill > 700) back = true;
  });
  assertBetween(hottest, 1120, 1260, 'K, the hottest sodium (it boils at 1154 K at 1 atm)');
  assert(least < 300, `the core held ${least.toFixed(0)} kg/m3 or more throughout`);
  assert(rho < -0.003, `${(rho * 1e5).toFixed(0)} pcm with sodium out of it`);
  assert(back, 'it never filled again');
  assert(Math.abs(sodium() / start - 1) < 1e-6, `${start} kg of sodium became ${sodium()}`);
  console.log(`  down to ${least.toFixed(0)} kg/m3 and ${(rho * 1e5).toFixed(0)} pcm, from ${(before / 1e6).toFixed(0)} MW`);
});

// --- Pumps and what may stand where ------------------------------------------

test('an electromagnetic pump stops with its current, and a spinning one does not', () => {
  const sim = pool(), flow = (): number => sim.state.components.pumps.get('pump-aux')!.effectiveSpeed;
  run(sim, 2);
  for (const i of ['pump-1', 'pump-aux']) sim.state.components.pumps.get(i)!.running = false;
  const until = sim.state.time + 5 * EM_FIELD_TIME;
  run(sim, until);
  assert(flow() < 0.03, `its field is still at ${flow().toFixed(3)}`);
  assert(sim.state.components.pumps.get('pump-1')!.effectiveSpeed > 0.8, 'the flywheel has stopped too');
  const pump = parts.get('pump-aux'), plant = { components: parts, connections: [] } as never;
  assert(cannotHold(pump, 'sodium', plant) === null, 'refused sodium');
  for (const c of ['water', 'flibe']) assert(/liquid metal/.test(cannotHold(pump, c, plant) ?? ''), `it would pump ${c}`);
});

test('what stands in the pool holds the same sodium, but for what is inside its tubes', () => {
  const plant = { components: parts, connections: [] } as never;
  assert(cannotHold(parts.get('dhx-1'), 'nak', plant, 'tube') === null, 'NaK in tubes, sodium round them');
  const lead = structuredClone(parts.get('pump-1')); lead.fluid.coolant = 'lead';
  assert(/same liquid/.test(cannotHold(lead, 'lead', plant) ?? ''), 'a lead pump standing in sodium');
});

test('NaK starts at 20 C with no heating and is soon carrying heat to the air', () => {
  const sim = pool({}, NAK, c => {
    for (const i of NAK) { const p = c.get(i); for (const f of ['fluid', 'primaryFluid']) if (p[f]?.coolant === 'nak') p[f].temperature = 293; assert(!p.traceHeating, `${i} is heated`); }
    c.get('val-damper-1').opening = 1;
  });
  assert(293 < SODIUM.freezes, 'sodium would have done as well');
  run(sim, 75);
  const air = flowRate(sim.state, 'air-1', 'stack-1'), stack = sim.state.flowNodes.get('stack-1')!.fluid.temperature;
  assertBetween(flowRate(sim.state, 'dhx-1', 'pipe-nak-hot'), 2, 12, 'kg/s of NaK going round by itself');
  assertBetween(1005 * air * (stack - 293) / 1e3, 40, 800, 'kW up the stack');
  console.log(`  ${flowRate(sim.state, 'dhx-1', 'pipe-nak-hot').toFixed(1)} kg/s of NaK, ${air.toFixed(1)} kg/s of air, ${(1.005 * air * (stack - 293)).toFixed(0)} kW`);
});

report('Sodium pool');
