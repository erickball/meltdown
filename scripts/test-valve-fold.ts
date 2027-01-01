/**
 * In-line valve folding (src/simulation/collapse-valves.ts).
 *
 * A valve body is a sliver node with a huge throughput, and the closure error
 * is measured relative to node inventory, so leaving one in the network drives
 * the step-size controller. The fold removes it by giving its volume to a
 * neighbour. EITHER neighbour will do - the body's fluid is contiguous with
 * both sides of an open valve, and which connection holds connectedFlowPath
 * is preset ordering, not a fact about the valve - so when the open side
 * cannot host (a boundary, or a moving-boundary OTSG tube) the fold falls
 * back to the seat side instead of keeping the node.
 *
 * That fallback is what lets the Xe-100 MSIVs fold: OTSG tube on the open
 * side, ordinary main-steam pipe on the seat side. Keeping them cost 1402 of
 * 2574 step rejections on the SGTR preset.
 *
 *   npx tsx scripts/test-valve-fold.ts   (also part of `npm test`)
 */

import { test, assert, report, buildSimFromFile } from './lib/sim-harness';
import { collapseInlineValves, valveBodyNodeId } from '../src/simulation/collapse-valves';
import { connectionDrawEnthalpy, getConvectionHeatRates } from '../src/simulation/operators/rate-operators';
import { lineValves } from '../src/simulation/operators/connection-hydraulics';
import type { SimulationState, FlowNode, FlowConnection } from '../src/simulation/types';

function node(id: string, volume: number, extra: Partial<FlowNode> = {}): FlowNode {
  return {
    id, label: id, volume,
    hydraulicDiameter: 0.3, flowArea: 0.07, elevation: 0,
    fluid: {
      mass: volume * 10, internalEnergy: volume * 10 * 2.5e6, temperature: 500,
      pressure: 1e6, phase: 'vapor', quality: 1, flowRate: 0,
    },
    ...extra,
  } as unknown as FlowNode;
}

function conn(id: string, fromNodeId: string, toNodeId: string): FlowConnection {
  return {
    id, fromNodeId, toNodeId,
    flowArea: 0.07, hydraulicDiameter: 0.3, length: 4, elevation: 0,
    resistanceCoeff: 2, massFlowRate: 0,
    fromElevation: 0, toElevation: 0,
    fromPhaseTolerance: 0, toPhaseTolerance: 0,
    fromOpeningHeight: 0, toOpeningHeight: 0,
  } as unknown as FlowConnection;
}

/**
 * up --c-up--> valve --c-dn--> down, with `seat` naming which connection
 * carries connectedFlowPath (so the OTHER one is the "open" side).
 */
function rig(seat: 'c-up' | 'c-dn', upExtra: Partial<FlowNode> = {}): SimulationState {
  const valves = new Map<string, unknown>();
  valves.set('v', { id: 'v', position: 1, connectedFlowPath: seat });
  const flowNodes = new Map<string, FlowNode>();
  flowNodes.set('up', node('up', 20, upExtra));
  flowNodes.set('v', node('v', 0.15));
  flowNodes.set('down', node('down', 8));
  return {
    flowNodes,
    flowConnections: [conn('c-up', 'up', 'v'), conn('c-dn', 'v', 'down')],
    components: { valves, pumps: new Map(), checkValves: new Map(), controllers: new Map() },
    convectionConnections: [],
  } as unknown as SimulationState;
}

test('by default the body goes to the OPEN side, and the seat connection survives', () => {
  // seat = c-dn, so the open side is c-up and its neighbour is 'up'.
  const state = rig('c-dn');
  const r = collapseInlineValves(state);
  assert(r.kept.length === 0, `nothing should be kept, got ${JSON.stringify(r.kept)}`);
  assert(r.collapsed.length === 1, `one fold expected, got ${r.collapsed.length}`);
  assert(r.collapsed[0].hostId === 'up', `expected host 'up', got '${r.collapsed[0].hostId}'`);
  assert(!state.flowNodes.has('v'), 'the valve node should be gone');
  assert(state.flowConnections.length === 1, 'the absorbed connection should be gone');
  assert(state.flowConnections[0].id === 'c-dn', 'the seat connection should survive');
  // The host grew by the body's volume, and the survivor now spans up -> down.
  assert(Math.abs(state.flowNodes.get('up')!.volume - 20.15) < 1e-9,
    `host volume should be 20.15, got ${state.flowNodes.get('up')!.volume}`);
  assert(state.flowConnections[0].fromNodeId === 'up', 'survivor should start at the host');
  assert(state.flowConnections[0].toNodeId === 'down', 'survivor should still end at down');
});

test('an OTSG tube on the open side sends the body to the seat side instead', () => {
  // seat = c-dn, open side neighbour 'up' is a moving-boundary OTSG tube, so
  // the body must go to 'down' and c-up must become the valve's path.
  const state = rig('c-dn', { otsg: {} as never });
  const r = collapseInlineValves(state);
  assert(r.kept.length === 0, `nothing should be kept, got ${JSON.stringify(r.kept)}`);
  assert(r.collapsed[0].hostId === 'down', `expected host 'down', got '${r.collapsed[0].hostId}'`);
  assert(!state.flowNodes.has('v'), 'the valve node should be gone');
  assert(Math.abs(state.flowNodes.get('down')!.volume - 8.15) < 1e-9,
    `host volume should be 8.15, got ${state.flowNodes.get('down')!.volume}`);
  // The OTSG tube is untouched - its geometry is not the node volume alone.
  assert(state.flowNodes.get('up')!.volume === 20, 'the OTSG tube must not grow');
  // c-up survives and now carries the valve.
  assert(state.flowConnections.length === 1 && state.flowConnections[0].id === 'c-up',
    'the open connection should survive as the valve path');
  const valve = state.components.valves.get('v')!;
  assert(valve.connectedFlowPath === 'c-up',
    `the valve should now throttle c-up, got '${valve.connectedFlowPath}'`);
  assert(valveBodyNodeId(valve) === 'down', 'the body should resolve to the new host');
  // The survivor spans the whole path.
  assert(state.flowConnections[0].fromNodeId === 'up', 'survivor should start at the OTSG tube');
  assert(state.flowConnections[0].toNodeId === 'down', 'survivor should end at the new host');
});

test('a boundary on the open side also falls back rather than keeping the node', () => {
  const state = rig('c-dn', { isBoundary: true });
  const r = collapseInlineValves(state);
  assert(r.kept.length === 0, `nothing should be kept, got ${JSON.stringify(r.kept)}`);
  assert(r.collapsed[0].hostId === 'down', `expected host 'down', got '${r.collapsed[0].hostId}'`);
  assert(state.flowNodes.get('up')!.volume === 20, 'the boundary must not absorb the body');
});

test('the absorbed run is added to the survivor, not discarded', () => {
  const state = rig('c-dn');
  const before = state.flowConnections.find(c => c.id === 'c-dn')!;
  const r0 = before.resistanceCoeff;
  const passages0 = before.frictionPassages?.length ?? 0;
  collapseInlineValves(state);
  const survivor = state.flowConnections[0];
  // Equal bores here, so the area ratio is 1 and the resistances simply add.
  assert(Math.abs(survivor.resistanceCoeff - 2 * r0) < 1e-9,
    `resistance should have doubled, got ${survivor.resistanceCoeff} from ${r0}`);
  assert((survivor.frictionPassages?.length ?? 0) > passages0,
    'the absorbed run should have become a friction passage');
  assert((survivor.inertiaLength ?? 0) > survivor.length,
    `inertiaLength should carry the absorbed run, got ${survivor.inertiaLength}`);
});

test('a boiler tube on one side and a boundary on the other drops the volume', () => {
  for (const seat of ['c-up', 'c-dn'] as const) {
    const state = rig(seat, { otsg: {} as never, elevation: 3 });
    state.flowNodes.get('down')!.isBoundary = true;
    state.flowConnections[0].fromElevation = 14;
    state.convectionConnections = [{ id: 'cv', thermalNodeId: 'v-wall', flowNodeId: 'v', surfaceArea: 1 }];
    state.burstStates = new Map([['v', { nodeId: 'v', boundaryId: 'v' }]]) as never;
    const r = collapseInlineValves(state);
    assert(r.kept.length === 0 && r.collapsed[0].dropped, `expected a drop, got ${JSON.stringify(r)}`);
    assert(!state.flowNodes.has('v'), 'the valve node should be gone');
    assert(state.flowNodes.get('up')!.volume === 20, 'the tube must not grow');
    assert(state.flowNodes.get('down')!.volume === 8, 'the boundary must not grow');
    const [line, ...rest] = state.flowConnections;
    assert(rest.length === 0 && line.fromNodeId === 'up' && line.toNodeId === 'down', 'one line, tube to boundary');
    const valve = state.components.valves.get('v')!;
    assert(valve.connectedFlowPath === line.id, 'the valve must throttle the line that is left');
    assert(valveBodyNodeId(valve) === 'up' && valve.bodyAtNozzle === true, 'the body stands at the tube nozzle');
    assert(state.convectionConnections[0].flowNodeId === 'up' &&
      state.convectionConnections[0].nozzleFlowId === line.id, 'the wall should see the nozzle, not the whole tube');
    const burst = (state.burstStates as SimulationState['burstStates'])!.get('v')!;
    assert(burst.nodeId === 'up' && burst.fixedBreakElevation === 17, `break at 17 m, got ${burst.fixedBreakElevation}`);
  }
});

test('the Xe-100 safety valves: no node, metal at the outlet steam temperature, lift and vent steam', () => {
  const sim = buildSimFromFile('src/presets/xe100.json', { minDt: 1e-6, maxDt: 0.5, relTol: 1e-3 });
  const run = (until: number): void => {
    while (sim.state.time < until) sim.state = sim.solver.advance(sim.state, 0.5).state;
  };
  assert(!sim.state.flowNodes.has('val-mssv-1'), 'val-mssv-1 should have no node');
  const cv = sim.state.convectionConnections.find(c => c.id === 'convection-val-mssv-1-wall')!;
  run(5);
  const wall = sim.state.thermalNodes.get(cv.thermalNodeId)!;
  const tube = sim.state.flowNodes.get('hx-1-tube')!;
  // Metal halfway between the two temperatures it could be seeing: the steam
  // at the outlet heats it, where the tube's average would cool it
  wall.temperature = (tube.otsg!.lastEval!.TSteamOut + tube.fluid.temperature) / 2;
  run(5.5);
  const outlet = sim.state.flowNodes.get('hx-1-tube')!.otsg!.lastEval!.TSteamOut;
  const intoSteam = getConvectionHeatRates().get(cv.id)!;
  assert(outlet > wall.temperature && wall.temperature > tube.fluid.temperature && intoSteam < 0,
    `wall at ${wall.temperature.toFixed(1)} K gives its steam ${intoSteam.toFixed(0)} W; the outlet steam's ${outlet.toFixed(0)} K should heat it ` +
    `(the tube's average is ${tube.fluid.temperature.toFixed(0)} K)`);
  // Held open by hand: it passes steam, straight from the tube to the outside
  const valve = sim.state.components.valves.get('val-mssv-1')!;
  valve.relief = { ...valve.relief!, controlMode: 'open' };
  // Valves move at the end of a step and one step can be the whole 0.5 s, so
  // the flow is read after several
  run(7);
  const line = sim.state.flowConnections.find(c => c.id === valve.connectedFlowPath)!;
  const h = connectionDrawEnthalpy(sim.state.flowNodes.get('hx-1-tube')!, line);
  assert(line.toNodeId === 'atmosphere' && line.massFlowRate > 5, `flow to outside air, got ${line.massFlowRate} kg/s`);
  assert(h > 2.8e6, `superheated steam should leave, got ${(h / 1e6).toFixed(2)} MJ/kg`);
});

test('neither side usable and no boundary: the node is kept, and says why for each side', () => {
  const state = rig('c-dn', { otsg: {} as never });
  state.flowNodes.get('down')!.otsg = {} as never;
  const r = collapseInlineValves(state);
  assert(r.collapsed.length === 0, 'nothing should fold');
  assert(r.kept.length === 1, `the node should be kept, got ${JSON.stringify(r.kept)}`);
  assert(/open side.*OTSG/.test(r.kept[0].reason) && /seat side.*OTSG/.test(r.kept[0].reason),
    `the reason should name both refusals, got '${r.kept[0].reason}'`);
  assert(state.flowNodes.has('v'), 'the valve node should still be there');
});

test('two valves in series: every folded run still resolves to a live connection', () => {
  // up --c-up--> v --c-mid--> w --c-dn--> down. v folds c-up onto c-mid, then
  // w folds c-mid onto c-dn: the views ask for c-up, which must follow.
  const state = rig('c-dn');
  state.components.valves.get('v')!.connectedFlowPath = 'c-mid';
  state.components.valves.set('w', { id: 'w', position: 1, connectedFlowPath: 'c-dn' } as never);
  state.flowNodes.set('w', node('w', 0.15));
  state.flowConnections = [conn('c-up', 'up', 'v'), conn('c-mid', 'v', 'w'), conn('c-dn', 'w', 'down')];
  const r = collapseInlineValves(state);
  assert(r.collapsed.length === 2, `both should fold, got ${JSON.stringify(r)}`);
  for (const id of ['c-up', 'c-mid']) {
    const to = state.collapsedConnections?.get(id);
    assert(to === 'c-dn', `${id} should resolve to c-dn, got '${to}'`);
  }
});

/** up -> v -> w -> down, folded onto c-dn, the valves that far open. */
function series(v: number, w: number, more: object = {}): SimulationState {
  const state = rig('c-dn');
  Object.assign(state.components.valves.get('v')!, { connectedFlowPath: 'c-mid', position: v });
  state.components.valves.set('w', { id: 'w', position: w, connectedFlowPath: 'c-dn', ...more } as never);
  state.flowNodes.set('w', node('w', 0.15));
  state.flowConnections = [conn('c-up', 'up', 'v'), conn('c-mid', 'v', 'w'), conn('c-dn', 'w', 'down')];
  collapseInlineValves(state);
  return state;
}

test('two valves in series: either one shuts the line, and their losses add', () => {
  const opening = (v: number, w: number): number => lineValves(series(v, w), 'c-dn').opening;
  assert(opening(0, 1) === 0 && opening(1, 0) === 0, 'either one shut should shut the line');
  assert(opening(1, 1) === 1, 'both wide open should leave it open');
  assert(Math.abs(opening(0.3, 1) - 0.3) < 1e-12 && Math.abs(opening(1, 0.3) - 0.3) < 1e-12, 'one throttled is that one alone');
  // Half open is four velocity heads: 1 / sqrt(4 + 4 - 1)
  assert(Math.abs(opening(0.5, 0.5) - 1 / Math.sqrt(7)) < 1e-12, `two half open: ${opening(0.5, 0.5)}`);
});

test('a relief valve behind a folded block valve still feels the vessel', () => {
  const state = series(1, 0, { relief: { senseNodeId: 'v', setpoint: 1e6, blowdown: 0.05 } });
  const sensed = state.components.valves.get('w')!.relief!.senseNodeId;
  assert(state.flowNodes.has(sensed), `it senses '${sensed}', which is gone`);
  assert(sensed === 'up', `it should sense 'up', got '${sensed}'`);
});

report('In-line valve folding');
