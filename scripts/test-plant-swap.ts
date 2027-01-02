/**
 * Nothing the last plant reported is left when another is put in its place.
 *
 * Operators publish what they last worked out (cladding fire power, core
 * power, turbine output...) for the displays, keyed by node id - and every
 * preset's core is in `cb-1`. A burning Meltdown Demo used to leave its fire
 * standing on the FLiBe plant loaded after it, whose graphite core has no
 * cladding to overwrite the figure.
 *
 *   npx tsx scripts/test-plant-swap.ts
 */
import * as fs from 'fs';
import { test, assert, report } from './lib/sim-harness';
import { GameLoop } from '../src/game/loop';
import {
  createSimulationFromPlant, getConvectionHeatRates, getReactorPowerState, getTurbineCondenserState,
} from '../src/simulation';
import { deserializePlantDesign } from '../src/simulation/serialization';
import { CladdingOxidationRateOperator, getCladdingOxidationPower } from '../src/simulation/operators/rate-operators';
import { claddingPower, fireIntensity } from '../src/render/fire-fx';

const build = (preset: string) => createSimulationFromPlant(
  deserializePlantDesign(JSON.parse(fs.readFileSync(`src/presets/${preset}.json`, 'utf8'))));
const fire = () => fireIntensity(claddingPower('cb-1', getCladdingOxidationPower()) ?? 0);

/** The demo with its cladding already hot enough to burn in its steam. */
function burningDemo() {
  const state = build('meltdown-demo');
  for (const node of state.thermalNodes.values()) if (node.oxidation) node.temperature = 1700;
  return state;
}

test('a fire does not outlive the plant it burned in', () => {
  const loop = new GameLoop(burningDemo());
  loop.setSimulationState(burningDemo());
  loop.singleStep();
  assert(fire() > 0, 'the demo burns (or this tests nothing)');
  assert(getReactorPowerState().coreId !== null, 'the demo reports its core');

  loop.setSimulationState(build('fhr'));
  assert(fire() === 0, `no fire on the FLiBe plant before it runs, got ${fire()}`);
  assert(getReactorPowerState().coreId === null, 'no core power from the last plant');
  assert(getConvectionHeatRates().size === 0, 'no wall heat from the last plant');
  assert(getTurbineCondenserState().turbinePower === 0, 'no turbine power from the last plant');

  loop.singleStep();
  assert(fire() === 0, `nor once it has, got ${fire()}`);
});

test('each evaluation reports only the cladding of its own plant', () => {
  const op = new CladdingOxidationRateOperator();
  op.computeRates(burningDemo());
  assert(fire() > 0, 'the demo burns');
  op.computeRates(build('fhr'));
  assert(fire() === 0, `a core with no cladding has no cladding fire, got ${fire()}`);
});

report('Plant swap');
