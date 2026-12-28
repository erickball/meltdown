/**
 * Spent-fuel racks melt and relocate (CAR XCmawu8J0DjvuAS2mFc0: a drained
 * pool's racks heated almost adiabatically to 4759 C and took the pool gas
 * past the steam tables' 5000 K top, because nothing ever took their heat).
 *
 * Racks that melt now slump straight onto the pool floor - there is no
 * vessel in between - into a debris bed that McciRateOperator sets against
 * the floor slab, the same pair of nodes a core gets once its lower head has
 * gone. And a state saved before relocation was wired explicitly
 * (relocatesTo / meltLocations) is rewired on load, so old saves keep
 * relocating their cores.
 *
 *   npx tsx scripts/test-pool-melt.ts
 */

import { hottest, rackSections } from '../src/simulation/rack-sections';
import * as fs from 'fs';
import * as path from 'path';
import { test, assert, report, buildSimFromPlantJson, run } from './lib/sim-harness';
import { CoriumRelocationRateOperator, fallingMeltHeat, wireSavedRelocation } from '../src/simulation/operators/corium';
import { CladdingOxidationRateOperator, meltFraction, nodeHeatCapacity, solidHeatContent } from '../src/simulation/operators/rate-operators';
import type { SimulationState, ThermalNode } from '../src/simulation/types';

// Run from the repo root, as npm test does
const fixture = JSON.parse(fs.readFileSync(path.resolve('scripts', 'test-plants', 'pool-level1.json'), 'utf-8'));

/** Level 1's pool alone, drained, its racks already at `rackK`, vented to the air. */
function drainedPool(rackK: number) {
  const comps = new Map<string, any>(fixture.components);
  const pool = { ...comps.get('pool') };
  pool.fillLevel = 0.001;
  pool.rackTemperature = rackK;
  pool.fluid = { ...pool.fluid, temperature: 330, pressure: 2000, phase: 'two-phase', quality: 0.5 };
  return buildSimFromPlantJson({
    components: [['pool', pool]],
    connections: fixture.connections.filter((c: any) => c.fromComponentId === 'pool' && c.toComponentId === 'atmosphere'),
  } as any);
}

test('Molten rack cladding slumps onto the pool floor and attacks the slab', () => {
  const sim = drainedPool(2750);
  const s0 = sim.state;
  const rack0 = rackSections(s0, 'pool')!;
  const clad0 = rack0.clad[0], pellets0 = rack0.pellets[0];
  assert(clad0.relocatesTo === 'pool-corium-ex', `clad should relocate to the floor debris bed, got ${clad0.relocatesTo}`);
  assert(pellets0.relocatesTo === 'pool-corium-ex', `pellets should relocate to the floor debris bed, got ${pellets0.relocatesTo}`);
  assert(pellets0.meltLocations?.some(l => l.nodeId === 'pool-corium-ex' && l.releaseTo === 'pool') === true,
    'decay heat and fission products should follow the fuel onto the floor');
  assert(meltFraction(clad0) > 0.5, `clad at 2750 K should be well molten (melt fraction ${meltFraction(clad0).toFixed(2)})`);
  const total = (nodes: Array<{ mass: number }>): number => nodes.reduce((m, n) => m + n.mass, 0);
  const cladMass0 = total(rack0.clad);
  const slab0 = s0.thermalNodes.get('pool-basemat')!.mass;

  let hottestSolid = 0;
  let gasMax = 0;
  run(sim, 900, 0.5, (st) => {
    const rack = rackSections(st, 'pool')!;
    hottestSolid = Math.max(hottestSolid, hottest([...rack.pellets, ...rack.clad, st.thermalNodes.get('pool-corium-ex')!]));
    gasMax = Math.max(gasMax, st.flowNodes.get('pool')!.fluid.temperature);
  });

  const st = sim.state;
  const clad = { mass: total(rackSections(st, 'pool')!.clad) };
  const debris = st.thermalNodes.get('pool-corium-ex')!;
  const slab = st.thermalNodes.get('pool-basemat')!;
  const relocated = cladMass0 - clad.mass;
  console.log(`    after 15 min: clad ${(clad.mass / 1e3).toFixed(1)} of ${(cladMass0 / 1e3).toFixed(1)} t, ` +
    `debris ${(debris.mass / 1e3).toFixed(1)} t at ${(debris.temperature - 273.15).toFixed(0)} C ` +
    `(Zr ${((debris.metal?.zr ?? 0) / 1e3).toFixed(1)} t, slag ${((debris.slagMass ?? 0) / 1e3).toFixed(2)} t), ` +
    `slab eroded ${((slab0 - slab.mass) / 1e3).toFixed(2)} t, gas peak ${(gasMax - 273.15).toFixed(0)} C`);

  assert(relocated > 0.5 * cladMass0, `most of the molten clad should have slumped (${(relocated / 1e3).toFixed(1)} t moved)`);
  assert(debris.mass > 0.9 * relocated, `the floor should hold what left the racks (${(debris.mass / 1e3).toFixed(1)} t)`);
  assert((debris.metal?.zr ?? 0) > 0, 'relocating clad carries its unoxidized zirconium to the floor');
  assert(slab.mass < slab0, 'hot debris on the floor ablates the slab');
  assert(gasMax <= hottestSolid, `the pool gas (${gasMax.toFixed(0)} K) cannot be hotter than the hottest solid heating it (${hottestSolid.toFixed(0)} K)`);
});

test('A save from before explicit relocation wiring keeps relocating its core', () => {
  const node = (id: string, extra: Partial<ThermalNode> = {}): ThermalNode => ({
    id, label: id, temperature: 600, mass: 1000, specificHeat: 300, thermalConductivity: 3,
    characteristicLength: 0.01, surfaceArea: 1, heatGeneration: 0, maxTemperature: 3000, ...extra,
  });
  const state = {
    thermalNodes: new Map<string, ThermalNode>([
      ['core-fuel', node('core-fuel')],
      ['core-clad', node('core-clad')],
      ['core-corium', node('core-corium', { associatedVesselNode: 'rv' })],
      ['core-corium-ex', node('core-corium-ex', { associatedVesselNode: 'bldg' })],
    ]),
  } as unknown as SimulationState;
  wireSavedRelocation(state);
  const fuel = state.thermalNodes.get('core-fuel')!;
  assert(fuel.relocatesTo === 'core-corium', `fuel -> ${fuel.relocatesTo}`);
  assert(state.thermalNodes.get('core-clad')!.relocatesTo === 'core-corium', 'clad -> in-vessel pool');
  assert(JSON.stringify(fuel.meltLocations) ===
    JSON.stringify([{ nodeId: 'core-corium' }, { nodeId: 'core-corium-ex', releaseTo: 'bldg' }]),
    `melt locations ${JSON.stringify(fuel.meltLocations)}`);
});

test('Melt takes all its heat with it, and gives part of it to the water it falls through', () => {
  const comps = new Map<string, any>(fixture.components);
  const pool = { ...comps.get('pool'), fillLevel: 0.1 };
  const s = buildSimFromPlantJson({ components: [['pool', pool]], connections: [] } as any).state;
  const r = rackSections(s, 'pool')!, fuel = r.pellets[r.pellets.length - 1];
  const node = s.flowNodes.get('pool')!, debris = s.thermalNodes.get('pool-corium-ex')!;
  fuel.temperature = 2900; debris.temperature = 1900; debris.mass = 3000;
  const rates = new CoriumRelocationRateOperator().computeRates(s);
  const moved = -rates.thermalNodes.get(fuel.id)!.dMass!;
  const toWater = rates.flowNodes.get('pool')!.dEnergy;
  const debrisRates = rates.thermalNodes.get(debris.id)!;
  const toDebris = debrisRates.dMass! * solidHeatContent(debris) + debrisRates.dTemperature * nodeHeatCapacity(debris);
  const held = solidHeatContent(fuel);
  console.log(`      ${moved.toFixed(1)} kg/s of melt holding ${(held / 1e3).toFixed(0)} kJ/kg: ${(toWater / moved / 1e3).toFixed(0)} to the water, ${(toDebris / moved / 1e3).toFixed(0)} to the bed`);
  assert(moved > 0 && Math.abs((toWater + toDebris) / (moved * held) - 1) < 1e-6, `${toWater + toDebris} W arrives of ${moved * held} W`);
  // About 0.9 MJ/kg to bring UO2 to melting, and 0.27 to melt it
  assert(held > 1.0e6 && held < 1.7e6, `${held} J/kg`);
  const f = [0, 0.1, 1, 5].map(z => fallingMeltHeat(fuel, node, z));
  console.log(`      falling through 0.1, 1 and 5 m of water: ${f.slice(1).map(x => (x / 1e3).toFixed(0)).join(', ')} kJ/kg`);
  assert(f[0] === 0 && f[1] > 0 && f[2] > f[1] && f[3] > f[2] && f[3] < held, `heat given up on the way: ${f}`);
});

test('Cladding that has melted and run off does not go on burning where it was', () => {
  // Burnt as if it were all still there, the last 1% of a section reached 6500 C once air came in
  const state = drainedPool(2300).state, clad = rackSections(state, 'pool')!.clad[4];
  const op = new CladdingOxidationRateOperator();
  const burn = () => { const r = op.computeRates(state).thermalNodes.get(clad.id)!; return { heating: r.dTemperature, fraction: r.dOxidizedFraction! }; };
  const whole = burn();
  clad.mass = 0.02 * clad.initialMass!;
  const scrap = burn();
  console.log(`      heating ${whole.heating.toFixed(2)} K/s whole, ${scrap.heating.toFixed(2)} K/s with 2% left`);
  assert(whole.heating > 0 && whole.fraction > 0, 'it should be burning');
  assert(Math.abs(scrap.heating / whole.heating - 1) < 1e-9, 'a kilogram heats no faster for the rest having gone');
  assert(Math.abs(scrap.fraction / whole.fraction - 1) < 1e-9, 'nor does it burn through faster');
});

report('Pool melt and relocation');
