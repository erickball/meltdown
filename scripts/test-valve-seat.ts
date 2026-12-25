/**
 * A valve with a seat narrower than its line (ValveComponent.seatDiameter):
 * where its throat and its loss come from (connectionRestriction,
 * throttledFormK), and the spool the views draw at its outlet.
 *
 *   npx tsx scripts/test-valve-seat.ts   (also part of `npm test`)
 */
import { test, assert, report } from './lib/sim-harness';
import { connectionRestriction, seatFormLoss, throttledFormK } from '../src/simulation/operators/connection-hydraulics';
import type { SimulationState, FlowConnection, FlowNode } from '../src/simulation/types';
import { valveSpool, withSpool } from '../src/render/valve-spool';
import { tubeGeometry } from '../src/render/scene3d/pipework';
import type { Connection, PlantComponent } from '../src/types';

const PIPE = 0.05;
const conn = { id: 'c', fromNodeId: 'a', toNodeId: 'b', flowArea: PIPE } as FlowConnection;
const to = { id: 'b' } as FlowNode;
const at = (position: number, seatArea?: number) => connectionRestriction({
  flowNodes: new Map(),
  components: { valves: new Map([['v', { id: 'v', position, connectedFlowPath: 'c', ...(seatArea ? { seatArea } : {}) }]]) },
} as unknown as SimulationState, conn, to);
const near = (a: number, b: number, tol = 1e-9) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(b));

test('a valve with no seat of its own scales its line, as it always has', () => {
  assert(near(at(0.4).throatArea, 0.4 * PIPE), 'throat');
  assert(near(throttledFormK(2, at(0.4)), 2 / 0.16), 'K');
});

test('a seat adds its loss to the line and is the throat', () => {
  const r = at(0.5, 0.01);
  assert(near(r.throatArea, 0.005), `throat ${r.throatArea}`);
  assert(near(throttledFormK(2, r), 2 + seatFormLoss(0.1)), 'K is the line plus the seat');
});

test('the seat loss is continuous through full bore, never negative, and falls as the valve opens', () => {
  assert(seatFormLoss(1) === 0, 'nothing at full bore');
  assert(near(seatFormLoss(1 - 1e-6), 0, 1e-5) && near(seatFormLoss(1 + 1e-6), 0, 1e-5), 'no step at full bore');
  let last = Infinity;
  for (let r = 0.001; r <= 1; r += 0.001) { const K = seatFormLoss(r); assert(K < last && K >= 0, `K ${K} at ${r}`); last = K; }
});

test('a nearly shut seat passes what its own area does, whatever pipe it is in', () => {
  // m ~ A / sqrt(K): with the seat far the narrowest thing, the pipe's area drops out
  const flow = (pipe: number) => pipe / Math.sqrt(seatFormLoss(1e-5 / pipe));
  assert(near(flow(0.05), flow(0.2), 1e-3), `${flow(0.05)} against ${flow(0.2)}`);
});

test('a seat wider than its pipe leaves the pipe the throat', () => {
  assert(near(at(1, 0.2).throatArea, PIPE), 'throat is the pipe');
});

const valve = { id: 'v', type: 'valve', seatDiameter: 0.08, ports: [{ id: 'in' }, { id: 'out' }] } as unknown as PlantComponent;
const parts = new Map([['v', valve]]);
const line = (fromPort: string, toPort: string, fromId = 'v', toId = 'x') =>
  ({ fromComponentId: fromId, fromPortId: fromPort, toComponentId: toId, toPortId: toPort }) as Connection;

test('only the outlet line is narrowed, at whichever end the valve is', () => {
  assert(valveSpool(line('out', 'p'), 0.25, parts)?.end === 'from', 'leaving the valve');
  assert(valveSpool(line('p', 'out', 'x', 'v'), 0.25, parts)?.end === 'to', 'drawn toward the valve');
  assert(valveSpool(line('p', 'in', 'x', 'v'), 0.25, parts) === null, 'the inlet keeps its bore');
  assert(valveSpool(line('out', 'p'), 0.05, parts) === null, 'a line narrower than the seat has nothing to open out to');
});

test('the drawn run keeps its ends and reaches its full bore within its first leg', () => {
  const path = [{ x: 0, y: 0, z: 1 }, { x: 0.3, y: 0, z: 1 }, { x: 0.3, y: 4, z: 1 }];
  for (const end of ['from', 'to'] as const) {
    const run = withSpool(path, 0.25, { end, bore: 0.08 });
    assert(run[0].x === 0 && run[run.length - 1].y === 4, 'ends stay put');
    const bores = end === 'from' ? run.map(p => p.bore) : run.map(p => p.bore).reverse();
    assert(bores[0] === 0.08 && near(bores[bores.length - 1], 0.25), `bores ${bores}`);
    assert(bores.every((b, i) => i === 0 || b >= bores[i - 1] - 1e-12), 'only opens out');
  }
});

test('the 3D pipe is the seat\'s size at the valve and its own at the far end', () => {
  // three's axes: model (x, y, z) is (x, z, -y)
  for (const end of ['from', 'to'] as const) {
    const g = tubeGeometry({
      id: 't', shape: 'tube', material: 'steel', radius: 0.125, wall: 0.01, spool: { end, radius: 0.04 },
      path: [{ x: 0, y: 0, z: 5 }, { x: 2, y: 0, z: 5 }],
    }, () => 0)!;
    const p = g.getAttribute('position');
    const widest = (x: number) => {
      let r = 0;
      for (let i = 0; i < p.count; i++) if (Math.abs(p.getX(i) - x) < 1e-6) r = Math.max(r, Math.hypot(p.getY(i) - 5, p.getZ(i)));
      return r;
    };
    const [narrow, wide] = end === 'from' ? [0, 2] : [2, 0];
    assert(near(widest(narrow), 0.04, 1e-6) && near(widest(wide), 0.125, 1e-6), `${end}: ${widest(narrow)} and ${widest(wide)}`);
  }
});

report('Valve seats');
