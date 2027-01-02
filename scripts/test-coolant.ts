/**
 * One liquid to a node, asked for by name (simulation/coolant.ts).
 *
 * The models of everything that flows take their properties from the node's
 * liquid. Put a copy of water in under another name and they must not notice;
 * the ones that are about water alone must stop. And so that none is missed,
 * only the files listed here may look anything up in the water tables.
 *
 *   npx tsx scripts/test-coolant.ts
 */
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { assert, buildSim, buildSimFromFile, report, run, test, type Sim } from './lib/sim-harness';
import { COOLANTS, WATER, coolantOf } from '../src/simulation/coolant';
import { createFluidState } from '../src/simulation/operators/heat-transfer';
import { claddingReaction } from '../src/simulation/operators/rate-operators';
import { steelReactions } from '../src/simulation/operators/steel-oxidation';
import { checkPreConstraintSanity } from '../src/simulation/rk45-solver';
import type { Connection, PlantComponent } from '../src/types';
import type { FlowNode, SimulationState } from '../src/simulation/types';

COOLANTS.twin = { ...WATER, id: 'twin', name: 'twin' };
const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'simulation');

/** Files that may use the water tables, and why. '*' is the whole of them;
 *  otherwise the only names it may take. */
const WATER_ONLY: Record<string, string> = {
  // The tables themselves, and the liquid made of them
  'coolant.ts': '*', 'water-properties.ts': '*', 'water-inverse.ts': '*', 'steam-transport.ts': '*',
  'gas-properties.ts': 'waterViscosity', 'index.ts': '*',
  // Models of water alone, which refuse any other liquid
  'otsg.ts': '*', 'operators/otsg-operator.ts': '*', 'turbine-expansion.ts': '*', 'operators/condenser.ts': '*',
  'operators/ice-bed.ts': '*', 'operators/mcci.ts': '*', 'operators/rod-collapse.ts': '*', 'operators/corium.ts': '*',
  'operators/diffusion-flame.ts': '*', 'two-region.ts': '*', 'operators/water-surface.ts': '*',
  'operators/connection-hydraulics.ts': 'saturatedLiquidEnthalpy', // a break in a boiler tube
  // Boiling: for liquids with `boilingCurve` set
  'operators/rate-operators.ts': '*', 'operators/steam-film.ts': '*',
  // No property of a liquid
  'operators/pressure-solver.ts': 'softenedStiffness', 'mixture-properties.ts': 'WaterState', 'plain-liquid.ts': 'WaterState',
  'graphite.ts': 'saturatedVaporEnergy', // the heat of its reaction with steam
  // Building a plant: water until one can be given another liquid
  'factory.ts': '*', 'test-suite.ts': '*',
};
/** The functions of rate-operators that may: boiling, and a steam turbine. */
const IN_RATES = ['zuberCriticalHeatFlux', 'subcooledChfFactor', 'minFilmBoilingSuperheat', 'filmBoilingCoeff', 'expandTurbines'];

test('only the models of water look in the water tables', () => {
  const files = (fs.readdirSync(SRC, { recursive: true }) as string[]).filter(f => f.endsWith('.ts')).map(f => f.replace(/\\/g, '/'));
  const used = new Set<string>();
  for (const f of files) {
    const text = fs.readFileSync(path.join(SRC, f), 'utf-8');
    for (const m of text.matchAll(/^import ([^;]*?) from '[./]*(?:water-properties(?:-v4)?|water-inverse|steam-transport)'/gm)) {
      const allowed = WATER_ONLY[f];
      assert(allowed !== undefined, `${f} takes ${m[1].replace(/\s+/g, ' ')} from the water tables: ask coolantOf(node) instead`);
      used.add(f);
      if (allowed === '*') continue;
      const names = m[1].replace(/[{}]|\btype\b/g, '').split(',').map(s => s.trim()).filter(Boolean);
      for (const n of names) assert(allowed.split(' ').includes(n), `${f} takes ${n} from the water tables: ask coolantOf(node) instead`);
    }
  }
  for (const f of Object.keys(WATER_ONLY)) assert(used.has(f) || fs.existsSync(path.join(SRC, f)), `${f} is listed here and gone`);

  // rate-operators is most of the flow code as well as boiling
  let fn = '';
  for (const line of fs.readFileSync(path.join(SRC, 'operators/rate-operators.ts'), 'utf-8').split('\n')) {
    fn = /^(?:export )?(?:function|class|const) (\w+)/.exec(line)?.[1] ?? fn;
    if (!/\bWater\.\w+\(/.test(line) || line.includes('setDebugNodeId')) continue;
    assert(IN_RATES.includes(fn), `rate-operators' ${fn} asks the water tables: ${line.trim()}`);
  }
});

const tank = (id: string, x: number, level: number, T: number, P: number, gas: Record<string, number>, elevation = 0): [string, PlantComponent] => [id, {
  id, type: 'tank', label: id, position: { x, y: 0 }, rotation: 0, elevation, width: 2, height: 4, wallThickness: 0.05,
  pressureRating: 200, fillLevel: level, initialNcg: gas,
  fluid: { temperature: T, pressure: P, phase: 'two-phase', quality: 0.01, flowRate: 0 },
  ports: [{ id: `${id}-a`, position: { x: -1, y: 1.5 }, direction: 'both' }, { id: `${id}-b`, position: { x: 1, y: 1.5 }, direction: 'both' }],
} as unknown as PlantComponent];

/** A pumped loop through a tank of warm water under nitrogen, heated in an
 *  exchanger by a hot tank that boils and condenses. */
function loop(): Sim {
  const fluid = (T: number, P: number) => ({ temperature: T, pressure: P, phase: 'liquid', quality: 0, flowRate: 0 });
  const line = (id: string, x: number, length: number): [string, PlantComponent] => [id, {
    id, type: 'pipe', label: id, position: { x, y: 0 }, rotation: 0, elevation: 0, diameter: 0.3, thickness: 0.01, length, pressureRating: 200,
    fluid: fluid(360, 8e5), ports: [{ id: `${id}-left`, position: { x: 0, y: 0 }, direction: 'both' }, { id: `${id}-right`, position: { x: length, y: 0 }, direction: 'both' }],
  } as unknown as PlantComponent];
  const parts: [string, PlantComponent][] = [
    tank('cool', 0, 0.6, 360, 8e5, { N2: 7 }), tank('hot', 30, 0.5, 440, 7.3e5, { N2: 0.2 }, 3), tank('sink', 50, 0.3, 380, 1.3e5, { N2: 0.5 }),
    line('p1', 3, 4), line('p2', 12, 6), line('p3', 33, 15),
    ['pump', { id: 'pump', type: 'pump', label: 'pump', position: { x: 9, y: 0 }, rotation: 0, elevation: 0, diameter: 0.3, running: true, speed: 1,
      ratedFlow: 80, ratedHead: 30, pumpType: 'centrifugal', orientation: 'left-right', fluid: fluid(360, 8e5),
      ports: [{ id: 'pump-inlet', position: { x: -0.3, y: 0 }, direction: 'in' }, { id: 'pump-outlet', position: { x: 0.3, y: 0 }, direction: 'out' }] } as unknown as PlantComponent],
  ];
  const join = (a: string, ap: string, b: string, bp: string): Connection => ({
    fromComponentId: a, fromPortId: `${a}-${ap}`, toComponentId: b, toPortId: `${b}-${bp}`, flowArea: 0.05, length: 1, fromElevation: 0.3, toElevation: 0.1,
  } as unknown as Connection);
  return buildSim(parts, [join('cool', 'b', 'p1', 'left'), join('p1', 'right', 'pump', 'inlet'), join('pump', 'outlet', 'p2', 'left'),
    join('p2', 'right', 'cool', 'a'), join('hot', 'b', 'p3', 'left'), join('p3', 'right', 'sink', 'a')]);
}

const rename = (s: SimulationState, which: (id: string) => boolean = () => true): void => {
  for (const [id, n] of s.flowNodes) if (which(id)) n.fluid = { ...n.fluid, coolant: 'twin' };
};
const told = (s: SimulationState): string[] => [
  ...[...s.flowNodes].map(([id, n]) => `${id} ${n.fluid.mass} ${n.fluid.internalEnergy} ${n.fluid.pressure} ${n.fluid.temperature} ${n.fluid.phase} ${n.fluid.gasVolume}`),
  ...s.flowConnections.map(c => `${c.id} ${c.massFlowRate}`), ...[...s.thermalNodes].map(([id, n]) => `${id} ${n.temperature}`)];
const stops = (f: () => void, about: RegExp, what: string): void => {
  let said = '';
  try { f(); } catch (e) { said = (e as Error).message; }
  assert(about.test(said), `${what}: ${said ? `said "${said.slice(0, 200)}"` : 'went on'}`);
};

test('water by another name does the same to the last bit, and keeps its name', () => {
  const a = loop(), b = loop();
  rename(b.state);
  const before = told(a.state);
  run(a, 20, 0.05); run(b, 20, 0.05);
  const was = told(a.state), is = told(b.state);
  assert(was.some((l, i) => l !== before[i]), 'nothing happened');
  const flow = Math.max(...a.state.flowConnections.map(c => Math.abs(c.massFlowRate)));
  assert(flow > 20, `the loop stands still: ${flow.toFixed(1)} kg/s`);
  was.forEach((l, i) => assert(l === is[i], `${l}\n became ${is[i]}`));
  for (const [id, n] of b.state.flowNodes) assert(n.fluid.coolant === 'twin' && coolantOf(n).id === 'twin', `${id} went back to being water`);
  for (const n of a.state.flowNodes.values()) assert(n.fluid.coolant === undefined, `${n.id} was given a name`);
});

test('two liquids do not meet', () => {
  const s = loop();
  rename(s.state, id => id !== 'sink');
  s.state.flowNodes.get('sink')!.fluid.coolant = 'nitrate';
  stops(() => run(s, 5, 0.05), /brings together .*twin/, 'twin into nitrate');
});

test('a core, a turbine and a boiler tube take nothing but water', () => {
  const plant = (file: string, which: (n: FlowNode) => unknown, about: RegExp): void => {
    const s = buildSimFromFile(`src/presets/${file}`), chosen = [...s.state.flowNodes.values()].filter(which).map(n => n.id);
    assert(chosen.length > 0, `${file} has none`);
    rename(s.state, id => chosen.includes(id));
    stops(() => run(s, 0.5, 0.05), about, file);
  };
  plant('pwr.json', () => true, /reactivity of a core with stated coefficients is a model of water/);
  plant('pwr.json', n => n.steamTurbine, /steam turbine is a model of water|brings together/);
  plant('xe100.json', n => n.otsg, /boiler tube is a model of water/);
});

test('hot metal rusts under water, and not under a liquid with no oxygen to give', () => {
  COOLANTS.inert = { ...WATER, id: 'inert', name: 'inert', oxidises: false };
  for (const [id, rusts] of [[undefined, true], ['inert', false]] as const) {
    const s = loop().state, sim = buildSimFromFile('src/presets/pwr.json').state;
    for (const t of [...s.thermalNodes.values(), ...sim.thermalNodes.values()]) t.temperature = 1300;
    for (const n of [...s.flowNodes.values(), ...sim.flowNodes.values()]) if (id) n.fluid.coolant = id;
    const steel = steelReactions(s).reduce((a, f) => a + f.reaction.steam.rate + f.reaction.steam.most, 0);
    const clad = claddingReaction(sim, 'cb-1-clad')!;
    assert(steel > 0 === rusts && clad.steam.rate > 0 === rusts, `${id ?? 'water'}: steel ${steel}, cladding ${clad.steam.rate} mol/s`);
  }
});

test('an unknown liquid stops, by name', () => {
  const s = loop();
  for (const n of s.state.flowNodes.values()) n.fluid.coolant = 'custard';
  stops(() => run(s, 0.05, 0.05), /no liquid called 'custard'/, 'custard');
});

test('how dense is too dense goes by the liquid', () => {
  COOLANTS.heavy = { ...WATER, id: 'heavy', name: 'heavy', densest: 10000 };
  for (const [id, fine] of [[undefined, false], ['heavy', true]] as const) {
    const s = loop().state, n = s.flowNodes.get('p1')!;
    n.fluid = { ...createFluidState(360, 8e5, 'liquid', 0, n.volume, undefined, id), mass: 2000 * n.volume };
    n.fluid.internalEnergy = 2000 * n.volume * 3e5;
    const said = checkPreConstraintSanity(s);
    assert(said.safe === fine, `${id ?? 'water'} at 2000 kg/m3: ${said.safe ? 'let by' : said.reason}`);
  }
});

report('coolant');
