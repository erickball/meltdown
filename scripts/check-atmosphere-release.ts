/**
 * The boundary release book (state.atmosphereRelease).
 *
 * Water and energy that cross into a boundary node leave the modeled system,
 * so nothing inside holds the other side of the entry: the atmosphere node is
 * fixed and never integrates rates. Unless the transport books what went out,
 * the plant's inventory totals simply fall with no account of where they
 * went - which is exactly what the debug panel's conservation check is for.
 * (That book existed and was displayed, but nothing ever wrote to it.)
 *
 * A torn tank is the clean test of it: the break is the ONLY sink for water,
 * so the drop in inventory and the booked release must be the same number.
 *
 *   npx tsx scripts/check-atmosphere-release.ts
 */

import { test, assert, report, buildSim, run } from './lib/sim-harness';
import { saturationPressure, saturatedLiquidEnergy, saturatedVaporEnergy,
  saturatedLiquidDensity, saturatedVaporDensity } from '../src/simulation/water-properties';
import { applyScriptedBurst } from '../src/simulation/operators/burst-operator';
import type { PlantComponent, Connection } from '../src/types';

const T_WATER = 450;   // K - saturated, ~9.3 bar, so a real blowdown

/**
 * 4 m wide, 16 m tall, half full of saturated water at 450 K, NOT contained
 * by anything - so a tear discharges straight to the atmosphere node. No
 * initial gas: the water book is then the whole mass book, and the released
 * specific enthalpy can be compared against the steam tables directly.
 */
function tank(): [string, PlantComponent] {
  return ['tnk', {
    id: 'tnk', type: 'tank', label: 'Hot Tank',
    position: { x: 0, y: 0 }, rotation: 0, elevation: 0,
    width: 4, height: 16, wallThickness: 0.012, fillLevel: 0.5, pressureRating: 25,
    fluid: {
      temperature: T_WATER, pressure: saturationPressure(T_WATER),
      phase: 'two-phase', quality: 1e-4, flowRate: 0,
    },
    ports: [{ id: 'tnk-top', position: { x: 0, y: -8 }, direction: 'both' }],
  } as unknown as PlantComponent];
}

const connections: Connection[] = [];

/** The tank, torn at `elevation` with a `area` m2 hole. */
function torn(area: number, elevation: number) {
  const sim = buildSim([tank()], connections);
  applyScriptedBurst(sim.state, 'tnk', { area, elevation, openingHeight: 0.2 });
  return sim;
}

function book(sim: ReturnType<typeof torn>) {
  const rel = sim.state.atmosphereRelease;
  assert(rel !== undefined, 'the plant should carry a release book');
  return rel!;
}

test('Water out of a torn tank is booked: the inventory drop and the release agree', () => {
  const sim = torn(0.02, 2);        // below the water line - liquid out
  const water0 = sim.state.flowNodes.get('tnk')!.fluid.mass;
  run(sim, 120, 0.2);
  const water1 = sim.state.flowNodes.get('tnk')!.fluid.mass;
  const rel = book(sim);
  const lost = water0 - water1;
  console.log(`  tank ${(water0 / 1e3).toFixed(2)} -> ${(water1 / 1e3).toFixed(2)} t ` +
    `(lost ${(lost / 1e3).toFixed(2)} t), booked ${(rel.totalMass / 1e3).toFixed(2)} t ` +
    `(${(rel.liquidMass / 1e3).toFixed(2)} t liquid, ${(rel.steamMass / 1e3).toFixed(2)} t steam)`);
  assert(lost > 1e3, `the tank should actually have drained; it lost ${lost.toFixed(1)} kg`);
  // The break is the only sink, so this closes to integration roundoff.
  const err = Math.abs(rel.totalMass - lost) / lost;
  assert(err < 1e-6, `release book ${rel.totalMass.toFixed(3)} kg vs inventory drop ` +
    `${lost.toFixed(3)} kg - relative error ${err.toExponential(2)}`);
  assert(Math.abs(rel.steamMass + rel.liquidMass - rel.totalMass) < 1e-9 * rel.totalMass,
    'the phase split must sum to the total');
  assert(rel.liquidMass > 0.9 * rel.totalMass,
    `a tear under the water line should discharge liquid, booked ` +
    `${(100 * rel.liquidMass / rel.totalMass).toFixed(1)}% liquid`);
});

test('A tear in the steam space books steam, priced at the vapour enthalpy', () => {
  const sim = torn(0.02, 14);       // above the water line - steam out
  const water0 = sim.state.flowNodes.get('tnk')!.fluid.mass;
  run(sim, 60, 0.2);
  const water1 = sim.state.flowNodes.get('tnk')!.fluid.mass;
  const rel = book(sim);
  const lost = water0 - water1;
  const h = rel.totalEnergy / rel.totalMass;
  // Bounds over the blowdown: saturated vapour enthalpy from the start
  // temperature down to the end temperature (it falls as the tank flashes).
  const T1 = sim.state.flowNodes.get('tnk')!.fluid.temperature;
  const hg = (T: number) =>
    saturatedVaporEnergy(T) + saturationPressure(T) / saturatedVaporDensity(T);
  console.log(`  lost ${(lost / 1e3).toFixed(2)} t, booked ${(rel.totalMass / 1e3).toFixed(2)} t ` +
    `(${(100 * rel.steamMass / rel.totalMass).toFixed(1)}% steam), ${(rel.totalEnergy / 1e9).toFixed(2)} GJ ` +
    `= ${(h / 1e6).toFixed(3)} MJ/kg (h_g ${(hg(T1) / 1e6).toFixed(3)}..${(hg(T_WATER) / 1e6).toFixed(3)}), ` +
    `tank ${T_WATER} -> ${T1.toFixed(1)} K`);
  assert(lost > 100, `steam should have blown down; lost ${lost.toFixed(1)} kg`);
  const err = Math.abs(rel.totalMass - lost) / lost;
  assert(err < 1e-6, `release book ${rel.totalMass.toFixed(3)} kg vs inventory drop ` +
    `${lost.toFixed(3)} kg - relative error ${err.toExponential(2)}`);
  assert(rel.steamMass > 0.9 * rel.totalMass,
    `a tear in the steam space should discharge steam, booked ` +
    `${(100 * rel.steamMass / rel.totalMass).toFixed(1)}% steam`);
  // Energy is booked as ENTHALPY (the draw carries its flow work), so the
  // specific figure must land on h_g, not on u_g - a ~10% difference here.
  assert(h > hg(T1) * 0.97 && h < hg(T_WATER) * 1.03,
    `released specific energy ${(h / 1e6).toFixed(3)} MJ/kg is outside the ` +
    `saturated-vapour band ${(hg(T1) / 1e6).toFixed(3)}..${(hg(T_WATER) / 1e6).toFixed(3)}`);
});

test('Liquid is priced at the liquid enthalpy, not the bulk', () => {
  const sim = torn(0.02, 2);
  run(sim, 120, 0.2);
  const rel = book(sim);
  const T1 = sim.state.flowNodes.get('tnk')!.fluid.temperature;
  const h = rel.totalEnergy / rel.totalMass;
  const hf = (T: number) => saturatedLiquidEnergy(T) + saturationPressure(T) / saturatedLiquidDensity(T);
  console.log(`  ${(h / 1e6).toFixed(3)} MJ/kg released vs h_f ` +
    `${(hf(T1) / 1e6).toFixed(3)}..${(hf(T_WATER) / 1e6).toFixed(3)} MJ/kg`);
  assert(h > hf(T1) * 0.95 && h < hf(T_WATER) * 1.05,
    `released specific energy ${(h / 1e6).toFixed(3)} MJ/kg is outside the ` +
    `saturated-liquid band ${(hf(T1) / 1e6).toFixed(3)}..${(hf(T_WATER) / 1e6).toFixed(3)}`);
});

/**
 * A vessel of superheated steam: single-phase, so the nearly-implicit
 * transport scheme will take the connection (it skips two-phase nodes, which
 * is what every torn tank above is). The two schemes book the release in
 * different places - this is the only cover for the implicit one.
 */
function steamVessel(): [string, PlantComponent] {
  return ['tnk', {
    id: 'tnk', type: 'tank', label: 'Steam Vessel',
    position: { x: 0, y: 0 }, rotation: 0, elevation: 0,
    width: 4, height: 16, wallThickness: 0.012, fillLevel: 0, pressureRating: 40,
    fluid: { temperature: 600, pressure: 20e5, phase: 'vapor', quality: 1, flowRate: 0 },
    ports: [{ id: 'tnk-top', position: { x: 0, y: -8 }, direction: 'both' }],
  } as unknown as PlantComponent];
}

test('The implicit transport scheme books the release too', () => {
  const sim = buildSim([steamVessel()], connections,
    { pressureSolver: { implicitAdvection: true } });
  applyScriptedBurst(sim.state, 'tnk', { area: 0.005, elevation: 8, openingHeight: 0.2 });
  const water0 = sim.state.flowNodes.get('tnk')!.fluid.mass;
  run(sim, 20, 0.1);
  const water1 = sim.state.flowNodes.get('tnk')!.fluid.mass;
  const rel = book(sim);
  const lost = water0 - water1;
  const conn = sim.state.flowConnections.find(c => c.id === 'break-tnk')!;
  console.log(`  implicitAdvection=${!!conn.implicitAdvection}, steam ${water0.toFixed(1)} -> ` +
    `${water1.toFixed(1)} kg (lost ${lost.toFixed(1)}), booked ${rel.totalMass.toFixed(1)} kg ` +
    `(${(100 * rel.steamMass / rel.totalMass).toFixed(1)}% steam), ` +
    `${(rel.totalEnergy / rel.totalMass / 1e6).toFixed(3)} MJ/kg`);
  assert(conn.implicitAdvection === true,
    'this case exists to cover the implicit scheme - it must actually be stamped');
  assert(lost > 10, `the vessel should have blown down; it lost ${lost.toFixed(1)} kg`);
  const err = Math.abs(rel.totalMass - lost) / lost;
  assert(err < 1e-6, `release book ${rel.totalMass.toFixed(3)} kg vs inventory drop ` +
    `${lost.toFixed(3)} kg - relative error ${err.toExponential(2)}`);
  assert(rel.steamMass > 0.99 * rel.totalMass,
    `a vapour node discharges steam, booked ${(100 * rel.steamMass / rel.totalMass).toFixed(1)}%`);
});

test('Nothing crossing the boundary books nothing', () => {
  const sim = buildSim([tank()], connections);   // intact, sealed
  run(sim, 60, 0.5);
  const rel = sim.state.atmosphereRelease!;
  console.log(`  sealed tank after 60 s: ${rel.totalMass} kg, ${rel.totalEnergy} J booked`);
  assert(rel.totalMass === 0 && rel.totalEnergy === 0 &&
    rel.steamMass === 0 && rel.liquidMass === 0,
    `a sealed plant must book no release, got ${JSON.stringify(rel)}`);
});

report('Atmosphere release book');
