/**
 * Water lying on a floor: what it reaches, and what it does not.
 *
 * A blacked-out PWR whose vessel split open to the containment floor cooled
 * its core to 160 C on a puddle a few centimetres deep, because the bottom of
 * the core barrel, open three metres across, was taken to stand upright and
 * so lifted the puddle half a metre into the core. Meanwhile the same water
 * outside the vessel wetted next to none of it.
 *
 *   npx tsx scripts/test-floor-water.ts
 */
import * as fs from 'fs';
import { test, assert, assertBetween, report, buildSimFromPlantJson } from './lib/sim-harness';
import { pathExchange } from '../src/simulation/operators/exchange-flow';
import { convectionPairHeat, effectiveSurfaceAreas, makeConvectionNodeProps } from '../src/simulation/operators/rate-operators';
import { drawAtEnd } from '../src/simulation/operators/connection-hydraulics';
import { applyScriptedBurst } from '../src/simulation/operators/burst-operator';
import { updatePhaseTraffic } from '../src/simulation/operators/phase-traffic';
import * as Water from '../src/simulation/water-properties';
import type { FlowNode } from '../src/simulation/types';

const T = 420;

/** Fill a node with steam over `depth` metres of water, both at T. */
function fill(node: FlowNode, depth: number): void {
  const wet = depth / node.height!, rhoF = Water.saturatedLiquidDensity(T), rhoG = Water.saturatedVaporDensity(T);
  const mF = wet * node.volume * rhoF, mG = (1 - wet) * node.volume * rhoG;
  const { ncg: _gone, gasVolume: _old, ...was } = node.fluid;
  node.fluid = {
    ...was, mass: mF + mG, temperature: T, pressure: Water.saturationPressure(T),
    internalEnergy: mF * Water.saturatedLiquidEnergy(T) + mG * Water.saturatedVaporEnergy(T),
    phase: depth > 0 ? 'two-phase' : 'vapor', quality: mG / (mF + mG),
  };
  node.separation = 1;
  node.layers = undefined;
  node.phaseTraffic = undefined;
}

function plant(rv: number, core: number, floor = 0) {
  const { state } = buildSimFromPlantJson(JSON.parse(fs.readFileSync('src/presets/pwr.json', 'utf8')), {});
  const at = (id: string) => state.flowNodes.get(id)!;
  fill(at('rv-1'), rv); fill(at('cb-1'), core); fill(at('bui-1'), floor);
  const inlet = state.flowConnections.find(c => c.id === 'flow-rv-1-cb-1')!;
  inlet.massFlowRate = 0;
  return { state, inlet };
}

test('a puddle on the vessel floor does not climb into the core', () => {
  for (const depth of [0.02, 0.09, 0.3]) {
    const { state, inlet } = plant(depth, 0);
    const trade = pathExchange(state, inlet);
    assert(!trade || trade.heavy.draw.wLiquid === 0,
      `${depth} m of water under the barrel: ${trade?.heavy.massFlow} kg/s went up into it`);
    const drawn = drawAtEnd(state.flowNodes.get('rv-1')!, inlet, true, 5);
    assert(drawn.wLiquid === 0, `steam going up over ${depth} m of water took ${drawn.wLiquid} of its weight in water along`);
  }
});

test('water in the core still falls out past the steam coming up', () => {
  const { state, inlet } = plant(0, 1);
  const trade = pathExchange(state, inlet);
  assert(trade !== null && !trade.heavy.fromIsDonor && trade.heavy.draw.wLiquid > 0.9,
    `a metre of water over an open bottom should run down: ${JSON.stringify(trade?.heavy.draw)}`);
});

test('floor water comes in at the foot of a tall tear, not as rain down all of it', () => {
  const { state } = plant(0.02, 0, 0.09);
  applyScriptedBurst(state, 'rv-1', { area: 4, elevation: 6, openingHeight: 12 });
  const tear = state.flowConnections.find(c => c.id === 'break-rv-1')!;
  assert(tear.fromNodeId === 'rv-1', 'the tear runs the other way');
  tear.massFlowRate = -20;
  updatePhaseTraffic(state, undefined, 1);
  const ends = state.flowNodes.get('rv-1')!.phaseTraffic!.ends.filter(e => e.id.startsWith('break-rv-1'));
  const water = ends.find(e => e.liquid > 0)!, gas = ends.find(e => e.steam > 0)!;
  assert(water.lo === 0 && water.hi < 0.5, `the water comes in between ${water.lo} and ${water.hi} m`);
  assert(gas.hi - gas.lo > 11, `the steam comes in between ${gas.lo} and ${gas.hi} m`);
});

test('water on the containment floor wets the vessel up to its level', () => {
  const { state } = plant(0, 0, 0.5), room = state.flowNodes.get('bui-1')!;
  const wet = (id: string) => effectiveSurfaceAreas(state.convectionConnections.find(c => c.id === id)!, room).liquidArea;
  // 4 m across: pi D per metre, on the shell and on the round head alike
  assertBetween(['-s1', '-s2', ''].reduce((sum, s) => sum + wet('convection-rv-1-wall-outer' + s), 0), 6.1, 6.5, 'shell, m2');
  assertBetween(wet('convection-rv-1-lowerhead-outer'), 6.1, 6.5, 'lower head, m2');
});

test('and takes more heat from a hot lower head than the air does', () => {
  const heat = (floor: number) => {
    const { state } = plant(0, 0, floor);
    state.thermalNodes.get('rv-1-lowerhead')!.temperature = 900;
    return convectionPairHeat(state, state.convectionConnections.find(c => c.id === 'convection-rv-1-lowerhead-outer')!, makeConvectionNodeProps(state));
  };
  const dry = heat(0), flooded = heat(3);
  assert(dry > 0 && flooded > 2 * dry, `dry ${dry} W, flooded ${flooded} W`);
});

report('floor water');
