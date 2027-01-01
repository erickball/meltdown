/**
 * The release log (src/simulation/release-log.ts): what it books is what the
 * plant's own release totals say left, and turning it on changes nothing else.
 *
 *   npx tsx scripts/test-release-log.ts
 */
import { test, assert, report, buildSimFromPlantJson, run } from './lib/sim-harness';
import { applyScriptedBurst } from '../src/simulation/operators/burst-operator';
import { readReleaseLog } from '../src/simulation/release-log';
import { AEROSOL_MOL_PER_KG } from '../src/simulation/aerosol';
import { GAS_PROPERTIES } from '../src/simulation/gas-properties';
import { serializeSimulationState, deserializeSimulationState } from '../src/simulation/serialization';
import type { PlantComponent } from '../src/types';

/** A warm gas tank carrying fission products, torn 14 m up. */
function torn(consequences: boolean) {
  const tank = {
    id: 'tnk', type: 'tank', label: 'Tank', position: { x: 0, y: 0 }, rotation: 0, elevation: 2,
    width: 4, height: 16, wallThickness: 0.012, fillLevel: 0.3, pressureRating: 25,
    fluid: { temperature: 420, pressure: 6e5, phase: 'two-phase', quality: 1e-4, flowRate: 0 },
    initialNcg: { N2: 1, Xe: 0.02, Cs: 0.01 },
    ports: [{ id: 'tnk-top', position: { x: 0, y: -8 }, direction: 'both' }],
  } as unknown as PlantComponent;
  const sim = buildSimFromPlantJson({ components: [['tnk', tank]], connections: [], consequences: { enabled: consequences } });
  const node = sim.state.flowNodes.get('tnk')!;
  node.fluid.ncg = { ...node.fluid.ncg!, N2: 2000, Xe: 20, Cs: 5,
    AeroN: 5 * GAS_PROPERTIES.Cs.molecularWeight * AEROSOL_MOL_PER_KG };
  applyScriptedBurst(sim.state, 'tnk', { area: 0.004, elevation: 12, openingHeight: 0.1 });
  if (sim.state.releaseLog) sim.state.releaseLog.binLength = 20;
  return sim;
}
const near = (a: number, b: number, what: string, tol = 1e-9) =>
  assert(Math.abs(a - b) <= tol * Math.max(Math.abs(a), Math.abs(b)), `${what}: ${a} against ${b}`);

const on = torn(true), off = torn(false);
run(on, 130, 0.5);
run(off, 130, 0.5);

test('off, there is no log', () => assert(off.state.releaseLog === undefined, 'a log nobody asked for'));

test('on, the plant computes the same numbers', () => {
  const strip = (s: typeof on.state) => {
    const copy = JSON.parse(JSON.stringify(serializeSimulationState(s)));
    delete copy.releaseLog;
    return JSON.stringify(copy);
  };
  assert(strip(on.state) === strip(off.state), 'the log changed the run');
});

test('what it books is what the release totals say', () => {
  const log = readReleaseLog(on.state)!;
  const sum = (k: 'xe' | 'aerosol' | 'steamMass' | 'liquidMass') => log.segments.reduce((s, x) => s + x[k], 0);
  const env = on.state.environmentalRelease!, atm = on.state.atmosphereRelease!;
  assert(env.Xe > 1 && env.Cs > 0.1, `hardly anything left: ${env.Xe} mol Xe, ${env.Cs} mol Cs`);
  near(sum('xe'), env.Xe, 'Xe');
  near(sum('aerosol'), env.Cs, 'aerosol');
  near(sum('steamMass'), atm.steamMass, 'steam');
  near(sum('liquidMass'), atm.liquidMass, 'liquid');
});

test('in bins that meet, from the height of the tear', () => {
  const log = readReleaseLog(on.state)!;
  assert(log.history.length >= 6, `${log.history.length} bins of 20 s in 130 s`);
  log.history.forEach((b, i) => assert(i === 0 || b.start === log.history[i - 1].end, `a gap before bin ${i}`));
  near(log.history[log.history.length - 1].end, on.state.time, 'the end of the last bin');
  for (const s of log.segments) near(s.height, 14, 'height of the opening');
  const s = log.segments[0], T = s.molK / (s.steamMass / 0.018015 + (s.gasMass - s.xe * 0.1313) / 0.03);
  assert(T > 300 && T < 450, `gas at about ${T.toFixed(0)} K out of a 420 K tank`);
});

test('it survives being saved', () => {
  const back = deserializeSimulationState(JSON.parse(JSON.stringify(serializeSimulationState(on.state))));
  assert(JSON.stringify(readReleaseLog(back)) === JSON.stringify(readReleaseLog(on.state)), 'the saved log reads differently');
});

report('release log');
