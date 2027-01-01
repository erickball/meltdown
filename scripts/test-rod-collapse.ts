/**
 * Fuel rods coming down as rubble (operators/rod-collapse.ts).
 *
 *   npx tsx scripts/test-rod-collapse.ts
 */
import { buildSimFromFile, test, assert, assertBetween, report } from './lib/sim-harness';
import { RodCollapseOperator, coreShape, rodLife } from '../src/simulation/operators/rod-collapse';
import { candlingRate } from '../src/simulation/operators/corium';
import { fuelToHole } from '../src/simulation/core-cells';
import { createFluidState } from '../src/simulation/operators/heat-transfer';
import { convectionPairHeat, makeConvectionNodeProps } from '../src/simulation/operators/rate-operators';
import { connectionFrictionPassages } from '../src/simulation/operators/connection-hydraulics';
import { divideFlow, passageFriction, type FrictionPassage } from '../src/simulation/pipe-friction';
import type { SimulationState } from '../src/simulation/types';

/** The PWR dry, in steam at 4 bar, its fuel at `T` K for `hours`. */
function hotCore(T: number, hours: number): SimulationState {
  const s = buildSimFromFile('src/presets/pwr.json').state;
  for (const id of ['cb-1', 'rv-1']) {
    const n = s.flowNodes.get(id)!;
    n.fluid = createFluidState(1200, 4e5, 'vapor', 1, n.volume);
  }
  for (const c of s.flowConnections) c.massFlowRate = [c.fromNodeId, c.toNodeId].includes('cb-1') ? 12 : 0;
  s.thermalNodes.get('cb-1-fuel')!.temperature = T;
  s.thermalNodes.get('cb-1-clad')!.temperature = T;
  const op = new RodCollapseOperator();
  return hours > 0 ? op.applyConstraints(s, hours * 3600) : s;
}
const shapeOf = (s: SimulationState) => coreShape(s, s.thermalNodes.get('cb-1-fuel')!)!;
const near = (a: number, b: number, tol: number, what: string): void => assertBetween(a, b - Math.abs(b) * tol, b + Math.abs(b) * tol, what);
/** Pressure lost across the whole core at `m` kg/s of that steam, Pa. */
const loss = (s: SimulationState, m: number): number => passageFriction([s.flowNodes.get('cb-1')!.fuelPassage!.passage], m, 0.72, 4.4e-5).dP;

test('rods stand as long as the table says, and years in normal running', () => {
  // NUREG/CR-7008 Table 3-1, linear in between
  for (const [T, t] of [[2100, 36000], [2300, 19800], [2500, 3600], [2600, 300]]) near(rodLife(T), t, 1e-9, `s at ${T} K`);
  assert(rodLife(2090) === Infinity && rodLife(2095) === 72000 && rodLife(2700) < 30, 'below and beyond');
});

test('metal inside the oxide holds rods up', () => {
  const s = hotCore(2300, 0), clad = s.thermalNodes.get('cb-1-clad')!, damage = () => s.thermalNodes.get('cb-1-fuel')!.rodBundle!.damage;
  clad.oxidation!.oxidizedFraction = 0.8;
  new RodCollapseOperator().applyConstraints(s, 3600);
  assert(damage() === 0, 'they age with a fifth of the metal left');
  clad.oxidation!.oxidizedFraction = 0.95;
  new RodCollapseOperator().applyConstraints(s, 3600);
  near(damage(), 1 / 5.5, 1e-9, 'lives in an hour');
});

test('half are down after one life, and none at power', () => {
  near(shapeOf(hotCore(2500, 1)).standing, 0.5, 1e-6, 'standing');
  const s = hotCore(1000, 100);
  assert(!s.convectionConnections.some(c => c.id.endsWith('rubble')), 'an intact core was touched');
});

test('the rubble is the rods there were', () => {
  const s = hotCore(2500, 1), shape = shapeOf(s), b = s.thermalNodes.get('cb-1-fuel')!.rodBundle!;
  const solid = b.fuelVolume + b.cladVolume;
  near(shape.rubbleHeight * b.coreArea * (1 - shape.standing) * 0.61, solid / 2, 1e-6, 'm3');
  assertBetween(shape.rubbleHeight, 0.4 * b.height, 0.95 * b.height, 'm deep');
});

test('a flow divides so that both ways lose the same', () => {
  const rods: FrictionPassage = { length: 3.66, flowArea: 2.5, hydraulicDiameter: 0.0117 };
  const bed: FrictionPassage = { length: 2.5, flowArea: 3, hydraulicDiameter: 0.01, pebbleDiameter: 0.01 };
  for (const m of [1e-3, 1, 100, 1e4]) {
    const { beside, dP, slope } = divideFlow({ ...rods, beside: bed }, m, 0.72, 4.4e-5);
    near(passageFriction([rods], m * (1 - beside), 0.72, 4.4e-5).dP, dP, 1e-6, 'Pa through the rods');
    near(passageFriction([bed], m * beside, 0.72, 4.4e-5).dP, dP, 1e-6, 'Pa through the bed');
    const up = divideFlow({ ...rods, beside: bed }, m * 1.0001, 0.72, 4.4e-5).dP, down = divideFlow({ ...rods, beside: bed }, m * 0.9999, 0.72, 4.4e-5).dP;
    near(slope, (up - down) / (m * 2e-4), 1e-3, 'Pa per kg/s');
  }
});

test('a few rods down hardly matter to the flow; all of them do', () => {
  const whole = loss(hotCore(2500, 0), 12), some = loss(hotCore(2500, 0.3), 12), all = loss(hotCore(2500, 1000), 12);
  assertBetween(some / whole, 1, 1.5, 'times the loss with a tenth down');
  assert(all / whole > 10, `only ${all / whole} times with all down`);
  // ...and the lines that carry the fuel's resistance know it
  const s = hotCore(2500, 1);
  const among = s.flowConnections.flatMap(c => connectionFrictionPassages(c)).filter(p => p.rods);
  assert(among.length >= 2 && among.every(p => p.beside), 'a line through the core still has all its rods');
  near(passageFriction(among, 12, 0.72, 4.4e-5).dP, loss(s, 12), 1e-3, 'Pa, in halves');
  const hole = fuelToHole(s.flowNodes.get('cb-1')!, 0)!;
  near(passageFriction(hole, 12, 0.72, 4.4e-5).dP, loss(s, 12) / 2, 1e-6, 'Pa to a hole at the foot');
});

test('each part is cooled by its own flow', () => {
  const s = hotCore(2500, 1), rods = s.convectionConnections.find(c => c.id === 'convection-cb-1')!;
  const bed = s.convectionConnections.find(c => c.id === 'convection-cb-1-rubble')!, b = s.thermalNodes.get('cb-1-fuel')!.rodBundle!;
  near(rods.surfaceArea, rods.builtArea! / 2, 1e-6, 'm2 of rods');
  const inRods = (b.freeArea / 2 + b.bypassArea) / rods.flowPassageArea!, inBed = b.coreArea / 2 / bed.pebbleBedArea!;
  near(inRods + inBed, 1, 1e-6, 'of the flow');
  assert(inBed < 0.5 * inRods, `${inBed} of the flow is in the rubble`);
  const cache = makeConvectionNodeProps(s);
  assert(convectionPairHeat(s, bed, cache) > 0 && convectionPairHeat(s, rods, cache) > 0, 'no heat');
});

test('pellets do not stand without cladding', () => {
  const s = hotCore(1000, 0), clad = s.thermalNodes.get('cb-1-clad')!;
  clad.mass = clad.initialMass! * 0.3;
  near(shapeOf(new RodCollapseOperator().applyConstraints(s, 1)).standing, 0.3, 1e-4, 'standing');
});

test('oxide holds the metal in until 2400 K, and does not melt with it', () => {
  const s = hotCore(2250, 0), clad = s.thermalNodes.get('cb-1-clad')!;
  assert(candlingRate(clad) > 0, 'bare molten cladding stays put');
  clad.oxidation!.oxidizedFraction = 0.3;
  assert(candlingRate(clad) === 0, 'it ran through its oxide');
  clad.temperature = 2500;
  assert(candlingRate(clad) > 0, 'the oxide held at 2500 K');
  clad.oxidation!.oxidizedFraction = 1;
  assert(candlingRate(clad) === 0, 'zirconia melted at 2500 K');
});

report('rod collapse');
