/**
 * The node outside a reactor vessel's barrel holds everything in the vessel
 * that is not in the barrel: ring, lower plenum and the space over the core.
 * A preset that states no volume used to get the ring alone, on a node as
 * tall as the whole vessel (66 m3 of a BWR's 283).
 *
 * Run: npx tsx scripts/test-vessel-volume.ts
 */
import { test, assert, report, buildSimFromPlantJson, buildSimFromFile } from './lib/sim-harness';
import { ConstructionManager } from '../src/construction/construction-manager';
import { reactorVolumes } from '../src/reactor-geometry';
import type { PlantState } from '../src/types';

const close = (a: number, b: number, rel = 1e-9) => Math.abs(a - b) <= rel * Math.abs(b);

test('A vessel built in the construction tool simulates the same with and without its stored volume', () => {
  const plant = { components: new Map(), connections: [] } as unknown as PlantState;
  const cm = new ConstructionManager(plant);
  const id = cm.createComponent({ type: 'reactor-vessel', name: 'RV', position: { x: 10, y: 10 },
    properties: { height: 20, innerDiameter: 5, barrelDiameter: 4, barrelThickness: 0.06, barrelBottomGap: 1.5, barrelTopGap: 8 } })!;
  const nodes = () => {
    const s = buildSimFromPlantJson({ components: Array.from(plant.components.entries()), connections: [] }).state;
    return [s.flowNodes.get(id)!.volume, s.flowNodes.get(`${id}-core`)!.volume];
  };
  const stored = nodes();
  for (const c of plant.components.values()) delete (c as { volume?: number }).volume;
  const worked = nodes();
  assert(stored.every((v, i) => close(worked[i], v)), `stored ${stored.join(' / ')} m3, worked out ${worked.join(' / ')} m3`);
});

test('Ring, plenums and barrel add up to the vessel', () => {
  const v = { height: 20, innerDiameter: 5, barrelDiameter: 4, barrelThickness: 0.06 };
  const { total, core, outside, barrelOuterRadius: ro, barrelInnerRadius: ri } = reactorVolumes(v, 6);
  const steel = Math.PI * (ro * ro - ri * ri) * 6;
  assert(close(core + outside + steel, total), `${core} + ${outside} + ${steel} != ${total}`);
  assert(close(total, Math.PI * 6.25 * 15 + (4 / 3) * Math.PI * 2.5 ** 3), `cavity ${total} m3`);
});

test('The BWR preset holds its whole vessel', () => {
  const V = buildSimFromFile('src/presets/bwr.json').state.flowNodes.get('rv-1')!.volume;
  assert(Math.abs(V - 282) < 2, `expected 282 m3 outside the barrel, got ${V.toFixed(1)}`);
});

report('Vessel volume');
