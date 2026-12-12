/**
 * The core barrel's steel as a thermal node.
 *
 *   npx tsx scripts/check-core-barrel.ts
 *
 * A barrel behind a graphite reflector wraps the reflector: it takes heat by
 * conduction out of the graphite, loses it to the gas outside and radiates
 * to the vessel wall, and the reflector no longer sees the vessel at all. A
 * bare barrel (water reactors) is steel between the core coolant and the
 * downcomer.
 */
import { buildSimFromFile, test, assert, assertBetween, report } from './lib/sim-harness';
import { ConductionRateOperator } from '../src/simulation/operators/rate-operators';
import { nodeHeatCapacity } from '../src/simulation';
import { graphiteThermalConductivity, NBG_18 } from '../src/simulation/graphite';
import { solidThermalConductivity } from '../src/simulation/solid-properties';

test('a barrel around a reflector conducts from the graphite and shields the vessel', () => {
  const s = buildSimFromFile('src/presets/xe100.json').state;
  const barrel = s.thermalNodes.get('cb-1-wall');
  assert(!!barrel, 'the Xe-100 core barrel must have a steel node');
  // 4.4 m shell (2.4 m core + 1 m reflector each side), 11 m tall, 60 mm
  assertBetween(barrel!.mass, 70e3, 73e3, 'barrel steel mass (kg)');

  const ids = s.thermalConnections.map(c => c.id);
  assert(ids.includes('conduction-cb-1-reflector-barrel'), 'reflector must conduct into the barrel');
  assert(ids.includes('radiation-cb-1-wall-rv-1-wall'), 'barrel must radiate to the vessel wall');
  assert(!s.thermalConnections.some(c => c.fromNodeId.startsWith('cb-1-reflector') && c.toNodeId === 'rv-1-wall'),
    'the reflector must not radiate past the barrel to the vessel wall');

  const conv = s.convectionConnections.filter(c => c.thermalNodeId === 'cb-1-wall');
  assert(conv.length === 1 && conv[0].flowNodeId === 'rv-1',
    `the barrel's only wetted face is the vessel gas outside it, got ` +
    conv.map(c => c.flowNodeId).join(', '));
  assert(barrel!.temperature === s.flowNodes.get('rv-1')!.fluid.temperature,
    'behind a reflector the barrel starts at the gas outside it');
});

test('reflector-to-barrel conduction follows live graphite conductivity', () => {
  const s = buildSimFromFile('src/presets/xe100.json').state;
  const conn = s.thermalConnections.find(c => c.id === 'conduction-cb-1-reflector-barrel')!;
  const path = conn.graphiteConduction!;
  assert(conn.fromNodeId === 'cb-1-reflector-outer', 'the barrel is fed by the outer reflector shell');
  const reflector = s.thermalNodes.get(conn.fromNodeId)!;
  const barrel = s.thermalNodes.get('cb-1-wall')!;
  // Isolate the one link and put a known difference across it
  s.thermalConnections = [conn];
  const duty = (Tr: number, Tb: number) => {
    reflector.temperature = Tr;
    barrel.temperature = Tb;
    const rate = new ConductionRateOperator().computeRates(s).thermalNodes.get('cb-1-wall')!;
    return rate.dTemperature * nodeHeatCapacity(barrel);
  };
  // Both halves of the path are live in temperature now: the graphite at the
  // mean of the two nodes (it spans between them) and the barrel's own inner
  // half-thickness at the barrel's temperature (it is the barrel's steel).
  // Carbon steel's k falls from 54 to 27 W/m-K over this range, so freezing it
  // at the build value overstated the path on a hot barrel.
  const expected = (Tr: number, Tb: number) => {
    const k = graphiteThermalConductivity(0.5 * (Tr + Tb), NBG_18);
    const kSteel = solidThermalConductivity(path.seriesSolid!.material, Tb);
    return (Tr - Tb) / (
      1 / (k * path.shapeFactor) + 1 / (kSteel * path.seriesSolid!.shapeFactor));
  };
  const cold = duty(500, 400), hot = duty(1500, 1400);
  assertBetween(cold / expected(500, 400), 0.999, 1.001, 'duty vs formula at 450 K');
  assertBetween(hot / expected(1500, 1400), 0.999, 1.001, 'duty vs formula at 1450 K');
  assert(cold > 0 && hot > 0, 'heat must run from the hot reflector into the barrel');
  assert(hot !== cold, 'the path must respond to graphite temperature');
  // The steel is the smaller part of the resistance, not the whole of it
  const k = graphiteThermalConductivity(450, NBG_18);
  const steelConductance =
    solidThermalConductivity(path.seriesSolid!.material, 400) * path.seriesSolid!.shapeFactor;
  assert(steelConductance > 2 * k * path.shapeFactor,
    'barrel half-thickness should resist less than the quarter metre of graphite behind it');
  // And it responds to its own temperature, which is the point of making it
  // live rather than a frozen conductance.
  assert(solidThermalConductivity(path.seriesSolid!.material, 1000) <
    0.7 * solidThermalConductivity(path.seriesSolid!.material, 400),
    'the barrel steel must lose conductivity as it heats, or the series term ' +
    'may as well have stayed a constant');
});

test('the reflector is two shells with graphite between them', () => {
  const s = buildSimFromFile('src/presets/xe100.json').state;
  const inner = s.thermalNodes.get('cb-1-reflector')!;
  const outer = s.thermalNodes.get('cb-1-reflector-outer')!;
  assert(!!inner && !!outer, 'both reflector shells must exist');
  // 2.4 m core, 8.9 m tall, 1 m of graphite all round: 232 t in total
  assertBetween(inner.mass + outer.mass, 231e3, 233e3, 'total reflector mass (kg)');
  assert(outer.mass > inner.mass, 'the outer shell is the larger one');

  const faces = (id: string) => s.convectionConnections
    .filter(c => c.thermalNodeId === id).map(c => c.flowNodeId).join(',');
  assert(faces('cb-1-reflector') === 'cb-1', `inner shell faces the core gas only, got ${faces('cb-1-reflector')}`);
  assert(faces('cb-1-reflector-outer') === 'rv-1', `outer shell faces the vessel gas only, got ${faces('cb-1-reflector-outer')}`);

  const link = s.thermalConnections.find(c => c.id === 'conduction-cb-1-reflector-shells')!;
  assert(!!link?.graphiteConduction, 'the shells must be joined by graphite conduction');
  const bed = s.thermalConnections.find(c => c.id === 'conduction-cb-1-bed-reflector')!;
  assert(bed.toNodeId === 'cb-1-reflector', 'the bed conducts into the inner shell');

  // Inner shell starts between the core gas and the cold side; outer on the cold side
  const Tcore = s.flowNodes.get('cb-1')!.fluid.temperature;
  const Tcold = s.flowNodes.get('rv-1')!.fluid.temperature;
  assert(outer.temperature === Tcold, 'outer shell starts at the inlet gas temperature');
  assertBetween(inner.temperature, Tcold + 1, Tcore - 1, 'inner shell start temperature (K)');
});

test('a bare barrel is steel between the core coolant and the downcomer', () => {
  const s = buildSimFromFile('src/presets/pwr.json').state;
  const walls = s.convectionConnections.filter(c =>
    /-wall$/.test(c.thermalNodeId) && s.flowNodes.has(c.thermalNodeId.replace(/-wall$/, '')));
  const barrelIds = [...s.thermalNodes.keys()].filter(id =>
    id.endsWith('-wall') && !s.thermalConnections.some(c => c.graphiteConduction && c.toNodeId === id) &&
    walls.filter(c => c.thermalNodeId === id).length === 2 &&
    s.thermalNodes.get(id.replace(/-wall$/, '-fuel')));
  assert(barrelIds.length === 1, `expected one fuelled barrel wall in the PWR, found ${barrelIds.join(', ') || 'none'}`);
  const id = barrelIds[0];
  const coreId = id.replace(/-wall$/, '');
  const faces = walls.filter(c => c.thermalNodeId === id).map(c => c.flowNodeId);
  assert(faces.includes(coreId), 'inner face must be wetted by the core coolant');
  const outside = faces.find(f => f !== coreId)!;
  const T = s.thermalNodes.get(id)!.temperature;
  const Tin = s.flowNodes.get(coreId)!.fluid.temperature;
  const Tout = s.flowNodes.get(outside)!.fluid.temperature;
  assertBetween(T, Math.min(Tin, Tout) - 1e-9, Math.max(Tin, Tout) + 1e-9,
    'bare barrel starts between the fluids on its two faces');
});

report('Core Barrel Suite');
