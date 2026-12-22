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
 * When NEITHER side can host, a boundary side is taken as a last resort and
 * the body's volume is discarded - a boundary is an infinite reservoir at a
 * prescribed pressure, so there is nothing to conserve into. That is the
 * Xe-100 SG reliefs (OTSG tube one side, atmosphere the other). It is tried
 * last so that a boundary never pre-empts a real node, which would throw away
 * volume that currently transfers correctly.
 *
 *   npx tsx scripts/test-valve-fold.ts   (also part of `npm test`)
 */

import { test, assert, report } from './lib/sim-harness';
import { collapseInlineValves, valveBodyNodeId } from '../src/simulation/collapse-valves';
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

test('an OTSG tube on the seat side sends the body to the boundary as a last resort', () => {
  // The Xe-100 SG reliefs: OTSG tube one side, atmosphere the other, so both
  // the open-side rule and the seat-side fallback refuse and the body used to
  // be kept. A boundary CAN host - its state is prescribed, so there is
  // nothing to conserve into - by discarding the body's volume.
  const state = rig('c-dn', { isBoundary: true });
  state.flowNodes.get('down')!.otsg = {} as never;
  const up = state.flowNodes.get('up')!;
  const volumeBefore = up.volume;
  const massBefore = up.fluid.mass;
  const r = collapseInlineValves(state);
  assert(r.kept.length === 0, `nothing should be kept, got ${JSON.stringify(r.kept)}`);
  assert(r.collapsed.length === 1, `one fold expected, got ${r.collapsed.length}`);
  assert(r.collapsed[0].hostId === 'up', `expected host 'up', got '${r.collapsed[0].hostId}'`);
  assert(!state.flowNodes.has('v'), 'the valve node should be gone');
  // The body's VOLUME is discarded rather than carried across: a boundary is an
  // infinite reservoir and growing it is meaningless.
  assert(up.volume === volumeBefore,
    `the boundary should not grow, ${volumeBefore} -> ${up.volume}`);
  assert(up.fluid.mass === massBefore,
    `the boundary's inventory should not be scaled, ${massBefore} -> ${up.fluid.mass}`);
  // The GEOMETRY still transfers - that is the part the momentum equation reads.
  const survivor = state.flowConnections[0];
  assert((survivor.inertiaLength ?? 0) > survivor.length,
    `inertiaLength should carry the absorbed run, got ${survivor.inertiaLength}`);
  assert(valveBodyNodeId(state.components.valves.get('v') as never) === 'up',
    'the valve body should resolve to the boundary');
});

test('a boundary never wins against a usable real node', () => {
  // Boundary on the OPEN side, ordinary node on the seat side. The last-resort
  // pass must not pre-empt the seat-side fallback, or a fold that used to
  // carry the body's volume across would start throwing it away.
  const state = rig('c-dn', { isBoundary: true });
  const r = collapseInlineValves(state);
  assert(r.collapsed.length === 1, `one fold expected, got ${r.collapsed.length}`);
  assert(r.collapsed[0].hostId === 'down',
    `expected the real node 'down' to host, got '${r.collapsed[0].hostId}'`);
  assert(state.flowNodes.get('down')!.volume > 8,
    'the real host should have grown by the body volume');
});

test('both sides unusable keeps the node, and says why for each side', () => {
  // Two OTSG tubes - the one pairing with no host of any kind left.
  const state = rig('c-dn', { otsg: {} as never });
  state.flowNodes.get('down')!.otsg = {} as never;
  const r = collapseInlineValves(state);
  assert(r.collapsed.length === 0, 'nothing should fold');
  assert(r.kept.length === 1, `the node should be kept, got ${JSON.stringify(r.kept)}`);
  assert(/open side is the OTSG tube/.test(r.kept[0].reason) &&
         /seat side is the OTSG tube/.test(r.kept[0].reason),
    `the reason should name both refusals, got '${r.kept[0].reason}'`);
  assert(state.flowNodes.has('v'), 'the valve node should still be there');
});

report('In-line valve folding');
