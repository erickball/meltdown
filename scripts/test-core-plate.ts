/**
 * The plate under a core (operators/core-plate.ts), cladding that bursts
 * (rod-burst.ts), and how fast water gets into rubble (rod-collapse.ts).
 *
 *   npx tsx scripts/test-core-plate.ts
 */
import { buildSimFromFile, test, assert, assertBetween, report } from './lib/sim-harness';
import { FP_SPECIES, GAP_BEARING } from '../src/simulation/fission-products';
import { CorePlateOperator, bedToSteel, plateThickness, rubbleConductivity } from '../src/simulation/operators/core-plate';
import { burstTemperature } from '../src/simulation/operators/rod-burst';
import { RUBBLE_DIAMETER, RodCollapseOperator, dryoutFlux } from '../src/simulation/operators/rod-collapse';
import { CoriumRelocationRateOperator } from '../src/simulation/operators/corium';
import { createFluidState } from '../src/simulation/operators/heat-transfer';
import {
  FissionProductReleaseOperator, convectionPairHeat, makeConvectionNodeProps, nodeHeatCapacity, solidHeatContent,
} from '../src/simulation/operators/rate-operators';
import { PEBBLE_BED_VOID_FRACTION } from '../src/simulation/graphite';
import { passageFriction } from '../src/simulation/pipe-friction';
import { saturatedLiquidDensity, saturatedVaporDensity, saturationTemperature } from '../src/simulation/water-properties';
import type { SimulationState } from '../src/simulation/types';

const near = (a: number, b: number, what: string): void => assertBetween(a / b, 1 - 1e-9, 1 + 1e-9, what);
const solid = (s: SimulationState, id: string) => s.thermalNodes.get(id)!;
/** The PWR with its fuel at `T` K in steam (or, with `water`, under boiling water) at `bar`. */
function core(T: number, bar: number, water = false): SimulationState {
  const s = buildSimFromFile('src/presets/pwr.json').state;
  for (const id of ['cb-1', 'rv-1']) {
    const n = s.flowNodes.get(id)!;
    n.fluid = water ? createFluidState(saturationTemperature(bar * 1e5), bar * 1e5, 'two-phase', 1e-4, n.volume) : createFluidState(900, bar * 1e5, 'vapor', 1, n.volume);
  }
  for (const c of s.flowConnections) c.massFlowRate = 0;
  solid(s, 'cb-1-fuel').temperature = solid(s, 'cb-1-clad').temperature = T;
  return s;
}
/** Minutes until the plate goes, held at `T`. */
function plateLife(T: number, share = 1): number {
  const s = core(1000, 4), op = new CorePlateOperator();
  for (const id of ['cb-1-fuel', 'cb-1-clad']) solid(s, id).mass *= share;
  solid(s, 'cb-1-plate').temperature = T;
  for (let t = 1; t < 6000; t++) { op.applyConstraints(s, 60); if (solid(s, 'cb-1-plate').corePlate!.failed) return t; }
  return Infinity;
}

test('the plate is as thick as its load needs', () => {
  assertBetween(plateThickness(98e3, 3.1), 0.09, 0.14, 'm under 98 t');
  // Same stress: thickness goes as the span times the root of the pressure
  assertBetween(plateThickness(4 * 98e3, 3.1) / plateThickness(98e3, 3.1), 2 - 1e-9, 2 + 1e-9, 'for four times the load');
});
test('it lets go near where MELCOR has it, and never at power', () => {
  assert(plateLife(1273) === 1, 'it holds a minute at 1273 K');
  assertBetween(plateLife(1200), 30, 90, 'minutes at 1200 K');
  assert(plateLife(1100) > 600, 'gone in ten hours at 1100 K');
  assert(plateLife(600) === Infinity, 'gone at 600 K');
  assert(plateLife(1200, 0.3) > 3 * plateLife(1200), 'a third of the load makes no difference');
});
test('then the core falls, and nothing is lost on the way', () => {
  for (const water of [false, true]) {
    const s = core(2300, 4, water), op = new CorePlateOperator();
    solid(s, 'cb-1-plate').temperature = 1600;
    op.applyConstraints(s, 1);
    assert(solid(s, 'cb-1-fuel').unsupported === true && s.pendingEvents!.some(e => e.message.includes('CORE PLATE')), 'it still stands');
    const r = new CoriumRelocationRateOperator().computeRates(s);
    let mass = 0, energy = 0, moved = 0;
    for (const [id, x] of r.thermalNodes) {
      const n = solid(s, id), e = nodeHeatCapacity(n) * x.dTemperature + (x.dMass ?? 0) * solidHeatContent(n);
      mass += x.dMass ?? 0; energy += e; moved += Math.abs(e);
    }
    for (const x of r.flowNodes.values()) energy += x.dEnergy;
    assertBetween(r.thermalNodes.get('cb-1-corium')!.dMass!, 1000, 2500, 'kg/s');
    assert(Math.abs(mass) < 1e-6 && Math.abs(energy) < 1e-6 * moved, `${mass} kg/s and ${energy} W of ${moved} made`);
    // Dry, the pieces land as hot as they were
    if (!water) {
      const landed = { ...solid(s, 'cb-1-corium'), temperature: 2300 };
      assertBetween(solidHeatContent(landed) / solidHeatContent(solid(s, 'cb-1-fuel')), 0.93, 1.07, "J/kg, of the fuel's at 2300 K");
    }
    const steam = r.flowNodes.get('rv-1')?.dEnergy ?? 0;
    assert(water ? steam > 1e8 : steam === 0, `the water got ${steam} W`);
  }
});
test('standing rods go down with it and leave the place open', () => {
  const s = core(1500, 4), fuel = solid(s, 'cb-1-fuel'), clad = solid(s, 'cb-1-clad');
  for (const n of [fuel, clad]) { n.initialMass = n.mass; n.mass *= 0.4; }
  new RodCollapseOperator().applyConstraints(s, 0);
  const p = s.flowNodes.get('cb-1')!.fuelPassage!.passage, b = fuel.rodBundle!;
  assert(!p.beside, 'a bed of nothing');
  assertBetween(p.flowArea, 0.99 * (0.4 * b.freeArea + 0.6 * b.coreArea), 1.01 * (0.4 * b.freeArea + 0.6 * b.coreArea), 'm2 open');
});
test('rubble on the plate heats it, the more the hotter', () => {
  const s = core(2500, 4);
  new RodCollapseOperator().applyConstraints(s, 1e6);
  new CorePlateOperator().applyConstraints(s, 0);
  const G = s.thermalConnections.find(c => c.id === 'conduction-cb-1-rubble-plate')!.conductance;
  assertBetween(G / 7.55, 2, 60, 'W/m2-K');
  // 0.3 MW/m3 in 5 W/m-K, 1800 K over the steel, is chilled 0.25 m deep and passes some 70 kW/m2
  assertBetween(1800 * bedToSteel(2500, 700, 0.2, 3e5, 2), 4e4, 1e5, 'W/m2');
  near(bedToSteel(2500, 700, 0.2, 3e5, 0.1) * 0.1, bedToSteel(2500, 700, 0.2, 0, 2) * 2, 'a thin bed is all layer');
  assert(rubbleConductivity(2500, 0.2) > 2 * rubbleConductivity(1000, 0.2), 'no radiation between the pieces');
});

test('cladding bursts where NUREG-0630 has it', () => {
  assertBetween(burstTemperature(10 * 6.895e6) - 273.15, 700, 730, 'C at 10 kpsi');
  assertBetween(burstTemperature(6.895e6) - 273.15, 980, 1010, 'C at 1 kpsi');
});
test('rods burst when the coolant is gone and hold while it is at pressure', () => {
  const op = new RodCollapseOperator();
  const held = op.applyConstraints(core(1100 - 150, 155), 1), lost = op.applyConstraints(core(1100, 3), 1);
  const b = solid(lost, 'cb-1-fuel').rodBundle!;
  assert(solid(held, 'cb-1-fuel').rodBundle!.burst === 0, 'burst inward');
  assert(b.burst > 0.99 && b.ballooned > 0.99, `${b.burst} burst, ${b.ballooned} swollen`);
  const loss = (s: SimulationState) => passageFriction([s.flowNodes.get('cb-1')!.fuelPassage!.passage], 12, 0.72, 4.4e-5).dP;
  assertBetween(loss(lost) / loss(held), 1.1, 2, 'times the pressure loss');
  // Brittle cladding cracks without swelling
  const s = core(1100, 3);
  solid(s, 'cb-1-clad').oxidation!.oxidizedFraction = 0.3;
  const c = solid(op.applyConstraints(s, 1), 'cb-1-fuel').rodBundle!;
  assert(c.burst > 0.99 && c.ballooned === 0, 'oxide swelled');
});
test('burst rods let out a twentieth of what they hold, once', () => {
  let s = core(950, 3);
  const op = new RodCollapseOperator(), fp = new FissionProductReleaseOperator();
  const all = solid(s, 'cb-1-fuel').fissionProducts!.initial!;
  const out: Record<string, number> = {};
  for (let t = 0; t < 1200; t++) {
    const d = fp.computeRates(s).thermalNodes.get('cb-1-fuel')?.dFp;
    for (const sp of FP_SPECIES) out[sp] = (out[sp] ?? 0) - (d?.[sp] ?? 0);
    s = op.applyConstraints(s, 1);
  }
  // 950 K fuel diffuses at 1e-15 a second, so all of this is the gap - and
  // only the classes that have a gap inventory have one (fission-products.ts).
  for (const sp of FP_SPECIES) {
    if (GAP_BEARING[sp]) assertBetween(out[sp] / all[sp]!, 0.049, 0.051, `of the ${sp} class`);
    else assertBetween(out[sp] / all[sp]!, 0, 1e-9, `of the ${sp} class`);
  }
});

test('a boiling bed takes what Lipinski lets in', () => {
  // 10 mm at 1 bar: 2 to 3 MW/m2; more at pressure
  assertBetween(dryoutFlux(1e5), 1.5e6, 3.5e6, 'W/m2');
  assert(dryoutFlux(7e6) > 2 * dryoutFlux(1e5), 'pressure is no help');
  // The heat of boiling in it at 70 bar is the steam tables' 1505 kJ/kg: the flux over the mass of steam let out
  const T = saturationTemperature(7e6), v = saturatedVaporDensity(T), l = saturatedLiquidDensity(T), e = PEBBLE_BED_VOID_FRACTION;
  const steam = Math.sqrt(v * (l - v) * 9.81 * RUBBLE_DIAMETER * e ** 3 / (1.75 * (1 - e))) / (1 + (v / l) ** 0.25) ** 2;
  assertBetween(dryoutFlux(7e6) / steam, 1.49e6, 1.52e6, 'J/kg to boil at 70 bar');
  const s = core(2500, 4, true);
  new RodCollapseOperator().applyConstraints(s, 1e6);
  const bed = s.convectionConnections.find(c => c.id === 'convection-cb-1-rubble')!, cache = makeConvectionNodeProps(s);
  const held = convectionPairHeat(s, bed, cache), free = convectionPairHeat(s, { ...bed, boilingLimit: undefined }, cache);
  assert(free > 5 * bed.boilingLimit!, `the limit hardly matters: ${free} W without it`);
  assertBetween(held / bed.boilingLimit!, 0.7, 1.3, 'of the limit');
});

report('core plate');
