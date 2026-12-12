/**
 * Where a building is DRAWN, and what its pressure gauge measures against.
 *
 * Two conventions the readouts had quietly broken, both of which only show up
 * on a building and both of which are decisive there:
 *
 *   1. A building's `elevation` is its CAVITY FLOOR - the bottom of the clear
 *      volume the simulation fills, and the frame its `floors` are given in
 *      (simulation/building-rooms.ts). The renderer projected every building
 *      from the ground line instead, so a cavity on a raised slab was drawn
 *      one floor elevation low with the equipment inside it standing through
 *      the roof.
 *   2. A pressure RATING is a gauge figure - wall-sizing.ts sizes every wall
 *      from the differential it carries - while the dial and the component
 *      panel read absolute. A cavity rated 0.88 bar gauge then sat
 *      permanently in its own redline while holding nothing but air.
 */
import { buildingExtent, designPressureAbsBar } from '../src/render/components';
import type { FlowNode, SimulationState } from '../src/simulation/types';

let failures = 0;
const check = (ok: boolean, what: string, detail = ''): void => {
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${what}${ok || !detail ? '' : ` - ${detail}`}`);
  if (!ok) failures++;
};
const near = (a: number, b: number, tol = 1e-9) => Math.abs(a - b) <= tol;

console.log('\nWHERE A BUILDING STANDS');
{
  // A building at grade: unchanged from before any of this, which is every
  // building that predates a raised cavity.
  const grade = buildingExtent({ elevation: 0, height: 40 });
  check(grade.floor === 0 && grade.roof === 40 && grade.bottom === 0,
    'a building at grade spans 0 to its height', JSON.stringify(grade));
  check(buildingExtent({ height: 40 } as { elevation?: number; height: number }).roof === 40,
    'and so does one with no elevation field at all');

  // A cavity on a raised floor - the case that broke. The room is up in the
  // air; the concrete under it reaches down to grade, because something has
  // to carry it and that something is not a modelled node.
  const raised = buildingExtent({ elevation: 11.481, height: 20.193 });
  check(near(raised.floor, 11.481), 'a raised cavity keeps its floor at its own elevation',
    `got ${raised.floor}`);
  check(near(raised.roof, 31.674), 'and its roof an own-height above that', `got ${raised.roof}`);
  check(raised.bottom === 0, 'with the envelope reaching down to grade', `got ${raised.bottom}`);

  // Sunk below grade: the basemat is buried, so the envelope bottoms out on
  // the cavity floor rather than being dragged up to the ground line.
  const sunk = buildingExtent({ elevation: -8, height: 20 });
  check(sunk.floor === -8 && sunk.roof === 12 && sunk.bottom === -8,
    'a cavity below grade bottoms out on its own buried floor', JSON.stringify(sunk));
}

console.log('\nWHAT A GAUGE MEASURES A RATING AGAINST');
{
  const node = (id: string, pressure: number, containerId?: string): FlowNode =>
    ({ id, containerId, fluid: { pressure } } as unknown as FlowNode);
  const stateOf = (...nodes: FlowNode[]): SimulationState =>
    ({ flowNodes: new Map(nodes.map(n => [n.id, n])) } as unknown as SimulationState);

  // Outdoors: the rating is reached one atmosphere above itself. This is the
  // SG cavity's own numbers - 0.88 bar gauge, standing in ambient air.
  const cavity = node('bui-sg', 101325);
  const outdoors = stateOf(cavity);
  check(near(designPressureAbsBar(cavity, 0.88, outdoors), 0.88 + 1.01325),
    'a rating on something standing outdoors is reached 1 atm above itself',
    `got ${designPressureAbsBar(cavity, 0.88, outdoors)}`);
  check(cavity.fluid.pressure / 1e5 < designPressureAbsBar(cavity, 0.88, outdoors),
    'so a 0.88 bar cavity at ambient is NOT over its design');

  // And it is still over its design when it genuinely is: 2.0 bar absolute is
  // 0.99 bar gauge, past the 0.88 the wall carries.
  const loaded = node('bui-sg', 2.0e5);
  check(loaded.fluid.pressure / 1e5 > designPressureAbsBar(loaded, 0.88, stateOf(loaded)),
    'while 2.0 bar absolute in it is');

  // Inside a container, the load is the differential: a vessel inside a
  // pressurised cavity is measured against the cavity, exactly as the burst
  // check measures it (burst-operator.ts externalPressureFor).
  const room = node('bui-rx', 3e5);
  const inside = node('tank-1', 5e5, 'bui-rx');
  check(near(designPressureAbsBar(inside, 10, stateOf(room, inside)), 13),
    'a contained component is rated against its container, not the atmosphere',
    `got ${designPressureAbsBar(inside, 10, stateOf(room, inside))}`);

  // A container that is not in the state at all (a stale id) falls back to
  // atmosphere rather than throwing in the middle of a repaint.
  const orphan = node('tank-2', 5e5, 'gone');
  check(near(designPressureAbsBar(orphan, 10, stateOf(orphan)), 10 + 1.01325),
    'a missing container falls back to atmosphere');
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
