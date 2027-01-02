/**
 * A fast core in lead: how it answers its own size and the lead round it, in one
 * piece and cut up, and what becomes of its steel-clad pins.
 *
 *   npx tsx scripts/test-lead-core.ts
 */
import * as fs from 'fs';
import { test, assert, assertBetween, report, buildSimFromPlantJson } from './lib/sim-harness';
import { latticeReactivity } from '../src/simulation/lattice';
import { coreStretch, fuelExpansion } from '../src/simulation/operators/core-expansion';
import { NeutronicsRateOperator } from '../src/simulation/operators/rate-operators';
import { nodeLiquidLevel } from '../src/simulation/operators/control-system';
import { solveRegions } from '../src/simulation/operators/region-neutronics';
import { ageSteelPins, STEEL_PIN_PRESSURE, steelPinLife } from '../src/simulation/operators/steel-pins';
import { cannotHold } from '../src/simulation/plant-coolants';
import type { SimulationState } from '../src/simulation/types';

const PLANT = fs.readFileSync(new URL('../src/presets/lfr.json', import.meta.url), 'utf-8');
function build(more: object = {}) {
  const plant = JSON.parse(PLANT);
  Object.assign(plant.components.find(([id]: [string]) => id === 'cb-1')[1], more);
  return buildSimFromPlantJson(plant);
}
const whole = build(), n = whole.state.neutronics, lp = n.latticeParams!;
const REF = { fuelTemp: lp.refFuelTemp, coolantDensity: lp.refModeratorDensity, coolantTemp: lp.refCoolantTemp! };
const base = latticeReactivity(lp, REF), pcm = (more: object): number => 1e5 * (latticeReactivity(lp, { ...REF, ...more }) - base);

test('reactivity per kelvin, each way the core can change', () => {
  // Lead thins by 1.28 kg/m3 a kelvin. Published for ALFRED, of much this size: -0.27 pcm/K in and round the core together
  const inside = pcm({ coolantDensity: REF.coolantDensity - 64 }) / 50, round = pcm({ aroundDensity: lp.refAroundDensity! - 64 }) / 50;
  assertBetween(inside, 0.03, 0.25, 'lead in the core, pcm/K');
  assertBetween(round, -0.6, -0.2, 'lead round it, pcm/K');
  assertBetween(inside + round, -0.45, -0.15, 'both, pcm/K');
  assertBetween(pcm({ fuelStretch: 1.001 }), -25, -4, 'a fuel column 0.1% longer, pcm');
  assertBetween(pcm({ widthStretch: 1.001 }), -60, -15, 'a core 0.1% wider, pcm');
  assertBetween((pcm({ fuelTemp: 1500 }) - pcm({ fuelTemp: 900 })) / Math.log(1500 / 900), -900, -300, 'Doppler constant, pcm');
});

test('without the lead round it the core goes out; without what is in it, up', () => {
  const inside = pcm({ coolantDensity: 50 }), both = pcm({ coolantDensity: 50, aroundDensity: 0 });
  assert(inside > 200, `${inside.toFixed(0)} pcm with the core empty`);
  assert(both < -5000, `${both.toFixed(0)} pcm with the vessel empty`);
});

test('oxide lengthens by 1% in 900 K, without a step where its two fits meet', () => {
  assertBetween(fuelExpansion('uo2', 1173), 0.0088, 0.0108, 'from 273 to 1173 K');
  assert(Math.abs(fuelExpansion('uo2', 922.99) - fuelExpansion('uo2', 923.01)) < 2e-5, 'a step at 923 K');
});

/** The plant's state with its plate or vessel warmer. */
function warmed(state: SimulationState, by: { plate?: number; vessel?: number }): SimulationState {
  const s = { ...state, thermalNodes: new Map(state.thermalNodes), flowNodes: new Map(state.flowNodes) };
  const plate = s.thermalNodes.get('cb-1-plate')!, vessel = s.flowNodes.get('rv-1')!;
  s.thermalNodes.set(plate.id, { ...plate, temperature: plate.temperature + (by.plate ?? 0) });
  s.flowNodes.set(vessel.id, { ...vessel, fluid: { ...vessel.fluid, temperature: vessel.fluid.temperature + (by.vessel ?? 0) } });
  return s;
}

test('nothing has grown where the plant starts, and what warms moves what it should', () => {
  const at = coreStretch(n, whole.state, n.expansion!.refFuel);
  assertBetween(at.fuelStretch!, 1 - 1e-9, 1 + 1e-9, 'fuel'); assertBetween(at.widthStretch!, 1 - 1e-9, 1 + 1e-9, 'width');
  assertBetween(at.aroundDensity! / lp.refAroundDensity!, 1 - 1e-9, 1 + 1e-9, 'lead round it');
  const hot = coreStretch(n, warmed(whole.state, { plate: 100, vessel: 100 }), n.expansion!.refFuel);
  assertBetween(hot.widthStretch!, 1.0008, 1.0011, 'width with the plate 100 K up');
  // (the third of it that is over the core is as warm as what comes out, which has not changed)
  assertBetween(n.expansion!.overShare, 0.25, 0.4, 'share of it over the core');
  assertBetween((at.aroundDensity! - hot.aroundDensity!) / (1 - n.expansion!.overShare), 100, 160, 'kg/m3 lost from the sides and below');
});

test('with the surface half way up the fuel, half the lead beside the core is there', () => {
  const level = nodeLiquidLevel(whole.state.flowNodes.get('rv-1')!), density = (bottom: number): number =>
    coreStretch({ ...n, expansion: { ...n.expansion!, bottom, top: bottom + 0.6 } }, whole.state, 1000).aroundDensity!;
  const over = density(level + 0.1), beside = (bottom: number): number => density(bottom) - over;
  assertBetween(beside(level - 0.3) / beside(level - 2), 0.499, 0.501, 'share');
  assertBetween(over / density(level - 2), n.expansion!.overShare - 0.01, n.expansion!.overShare + 0.01, 'share left when only what is in the barrel is, over the core');
});

test('the plant feels its plate warm', () => {
  const felt = (from: SimulationState): number => {
    const s = { ...from, neutronics: { ...from.neutronics } };
    new NeutronicsRateOperator().computeRates(s);   // (which writes what it found)
    return s.neutronics.reactivityBreakdown!.expansion!;
  };
  assertBetween(1e5 * (felt(warmed(whole.state, { plate: 100, vessel: 100 })) - felt(whole.state)), -110, -30, 'pcm for 100 K at the inlet');
});

test('cut into levels and rings, it is the same core and feels the same', () => {
  const cut = build({ axialNodes: 3, radialRings: 2 }).state, m = cut.neutronics;
  assert(m.regions, 'the core was not cut up');
  const rho = (s: SimulationState): number => solveRegions({ ...m, controlRodPosition: 1 }, s, Infinity).rho;
  const out = rho(cut), hot = rho(warmed(cut, { plate: 100, vessel: 100 }));
  assertBetween(1e5 * (out + m.poisonWorth! - base), -350, 350, 'pcm between them, rods out');
  const one = latticeReactivity(lp, { ...REF, ...coreStretch(n, warmed(whole.state, { plate: 100, vessel: 100 }), n.expansion!.refFuel) }) - base;
  assertBetween(1e5 * (hot - out) / (1e5 * one), 0.75, 1.25, 'warming, cut up over whole');
});

// --- Pins -------------------------------------------------------------------

const fuel = [...whole.state.thermalNodes.values()].find(t => t.rodBundle)!, clad = whole.state.thermalNodes.get(fuel.rodBundle!.cladNodeId)!;
const pin = (T: number, dt: number, fuelT = T): { burst: number } => {
  const f = { ...fuel, temperature: fuelT, rodBundle: { ...fuel.rodBundle! } };
  ageSteelPins({ ...whole.state, pendingEvents: [] }, f, { ...clad, temperature: T }, dt);
  return { burst: f.rodBundle.burst };
};

test('steel pins last at power and split when hot', () => {
  assert(fuel.rodBundle!.steel && !clad.oxidation, 'the cladding is taken for zircaloy');
  const life = (T: number): number => steelPinLife(T, STEEL_PIN_PRESSURE * T / 620, 5e5, 0.0105, 0.0006);
  assert(life(800) > 3e7, `${life(800)} s at 800 K`);
  assertBetween(life(1100), 3e3, 1e5, 's at 1100 K');
  assert(pin(800, 3600).burst === 0 || pin(800, 3600).burst < 1e-6, 'pins split in an hour at power');
  assert(pin(1400, 60).burst > 0.9, `${pin(1400, 60).burst} of the pins split in a minute at 1400 K`);
});

test('the run stops, with a reason, when cladding or fuel melts', () => {
  for (const [T, fuelT, what] of [[1750, 1750, /cladding.*melting/], [900, 3200, /fuel.*melting/]] as const) {
    let said = '';
    try { pin(T, 1, fuelT); } catch (e) { said = (e as Error).message; }
    assert(what.test(said), `it said '${said}'`);
  }
});

test('zircaloy in lead is refused, and so are rods in salt', () => {
  const plant = new Map(JSON.parse(PLANT).components as [string, any][]);
  const refusal = (more: object): string | null => { const core = { ...plant.get('cb-1'), ...more }; return cannotHold(core, core.fluid.coolant, { components: new Map(plant).set('cb-1', core), connections: [] } as never); };
  assert(refusal({}) === null, `the preset's core: ${refusal({})}`);
  assert(/steel/.test(refusal({ cladMaterial: 'zircaloy' }) ?? ''), 'zircaloy in lead');
  assert(refusal({ fluid: { ...plant.get('cb-1').fluid, coolant: 'flibe' } }), 'rods in FLiBe');
});

report('Lead-cooled core');
