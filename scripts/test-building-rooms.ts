/**
 * A building divided into rooms by its floors.
 *
 * The worked example is a four-room stack on round numbers, chosen to
 * exercise every case at once: slabs of three different thicknesses, and a
 * clear height per room that is NOT the floor-to-floor pitch because the
 * slabs take real thickness out of the stack.
 */
import { buildingRooms, roomAt, type BuildingRoomSpec } from '../src/simulation/building-rooms';

let failures = 0;
const check = (ok: boolean, what: string, detail = ''): void => {
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${what}${ok || !detail ? '' : ` - ${detail}`}`);
  if (!ok) failures++;
};
const near = (a: number, b: number, tol = 1e-9) => Math.abs(a - b) <= tol;

console.log('\nAN UNDIVIDED BUILDING IS UNCHANGED');
{
  // Every building that existed before this has no floors, and must come back
  // as one room with the BARE id - the empty suffix is what keeps a
  // building's node id from moving for the many places that reference it.
  const one = buildingRooms({ elevation: 0, height: 40, label: 'bui-1' });
  check(one.length === 1, 'no floors gives one room', `got ${one.length}`);
  check(one[0].suffix === '', 'and its node suffix is empty, so the id does not move',
    `got '${one[0].suffix}'`);
  check(one[0].volumeFraction === 1, 'and it holds the whole building');
  check(one[0].slabBelow === undefined && one[0].slabAbove === undefined,
    "with no internal slabs - its floor and roof are the building's own");
  check(buildingRooms({ elevation: 0, height: 10, floors: [], label: 'x' }).length === 1,
    'an empty floor list is the same as none');
}

console.log('\nA FOUR-ROOM STACK');
{
  // Floors are the slab BOTTOMS: the surface the room below sees as its
  // ceiling. Each carries a thickness, and the room above starts on top of it.
  const spec: BuildingRoomSpec = {
    elevation: 0,
    height: 40,
    floors: [5, 10, 30],
    floorThickness: [1, 2, 0.5],
    label: 'bui-1',
  };
  const rooms = buildingRooms(spec);
  check(rooms.length === 4, 'three floors give four rooms', `got ${rooms.length}`);

  const [bottom, second, third, top] = rooms;
  check(near(bottom.bottom, 0) && near(bottom.top, 5),
    'the bottom room runs from the base to the first floor');
  check(near(second.bottom, 6) && near(second.top, 10),
    'the next starts on TOP of the 1 m slab, not at the ceiling below it',
    `${second.bottom} - ${second.top}`);
  check(near(third.bottom, 12) && near(third.top, 30),
    'and the next above the 2 m slab', `${third.bottom} - ${third.top}`);
  check(near(top.bottom, 30.5) && near(top.top, 40),
    'the top room closes at the building roof', `${top.bottom} - ${top.top}`);
  check(near(second.height, 4),
    'a room is the gap between the slabs bounding it', `got ${second.height}`);

  // The slabs take thickness out: the rooms must NOT fill the envelope
  const filled = rooms.reduce((s, r) => s + r.volumeFraction, 0);
  check(filled < 1, 'the rooms hold less than the envelope, because slabs are solid',
    `fraction ${filled.toFixed(4)}`);
  const slabSpan = spec.floorThickness!.reduce((s, t) => s + t, 0);
  check(near(filled, 1 - slabSpan / spec.height),
    "and exactly the slabs' share less", `${filled} vs ${1 - slabSpan / spec.height}`);

  // A shared slab is one piece of structure seen from both sides
  check(third.slabAbove !== undefined && near(third.slabAbove!.thickness, 0.5),
    'a room knows the slab above it');
  check(third.slabAbove?.neighbourIndex === 4,
    'and which room is on its other side', `got ${third.slabAbove?.neighbourIndex}`);
  check(top.slabBelow !== undefined && near(top.slabBelow!.thickness, 0.5),
    'which that room sees as the same slab, same thickness');
  check(top.slabBelow?.neighbourIndex === 3, 'pointing back');
  check(bottom.slabBelow === undefined && top.slabAbove === undefined,
    "the stack's outer ends have no shared slab - those are the building's own");

  check(rooms.map(r => r.suffix).join(',') === '-r1,-r2,-r3,-r4',
    'rooms are numbered from the bottom', rooms.map(r => r.suffix).join(','));

  console.log('\n  ROOM AT AN ELEVATION');
  check(roomAt(rooms, 8).index === 2, 'an elevation inside a room finds it',
    `got ${roomAt(rooms, 8).index}`);
  check(roomAt(rooms, 12).index === 3, 'a floor belongs to the room above it');
  // Inside the 10 - 12 m slab: nearest by edge distance, and a tie goes to the
  // lower room, which is only to make the answer deterministic rather than
  // because the lower room has a better claim.
  check(roomAt(rooms, 11.6).index === 3,
    'an elevation inside a slab takes the nearer room', `got ${roomAt(rooms, 11.6).index}`);
  check(roomAt(rooms, 10.4).index === 2,
    'from the other side of the same slab, the other room', `got ${roomAt(rooms, 10.4).index}`);
  check(roomAt(rooms, 11).index === 2, 'and a dead tie resolves downward, deterministically');
  check(roomAt(rooms, -5).index === 1, 'below the building, the bottom room');
  check(roomAt(rooms, 500).index === 4, 'above it, the top room');
}

console.log('\nA FLOOR THAT IS NOT A FLOOR IS REFUSED');
{
  const base = { elevation: 10, height: 20, label: 'b' };
  const refuses = (floors: number[], thickness: number[] | undefined, fragment: string, what: string) => {
    let msg = '';
    try { buildingRooms({ ...base, floors, floorThickness: thickness }); }
    catch (e) { msg = (e as Error).message; }
    check(msg.includes(fragment), what, msg ? msg.slice(0, 90) : 'did not throw');
  };
  refuses([10], undefined, 'at or below', "a floor at the building's own base");
  refuses([5], undefined, 'at or below', 'a floor below the building');
  refuses([30], undefined, 'at or above', 'a floor at the roof');
  refuses([29.5], [1], 'at or above', 'a floor whose slab pokes through the roof');
  refuses([15, 12], undefined, 'bottom to top', 'floors given out of order');
  refuses([15, 15], undefined, 'bottom to top', 'two floors at the same elevation');
  refuses([15, 15.5], [1, 0], 'bottom to top', 'a floor inside the slab below it');
  refuses([15], [1, 2], 'one thickness per floor', 'more thicknesses than floors');

  let msg = '';
  try { buildingRooms({ elevation: 0, height: 0, label: 'b' }); }
  catch (e) { msg = (e as Error).message; }
  check(msg.includes('a building needs one'), 'a building with no height');
}

console.log('\nGEOMETRY HOLDS FOR ANY STACK');
{
  // Fuzz: random valid stacks must always tile the building without overlap
  // or gap, in order, with every room positive
  let bad = '';
  for (let trial = 0; trial < 300 && !bad; trial++) {
    const elevation = Math.round(Math.random() * 40) - 20;
    const height = 5 + Math.round(Math.random() * 100);
    const n = Math.floor(Math.random() * 5);
    const cuts: number[] = [];
    const thick: number[] = [];
    let z = elevation;
    for (let i = 0; i < n; i++) {
      z += (height / (n + 2)) * (0.3 + Math.random() * 0.7);
      const t = Math.random() * (height / (n + 4));
      if (z + t >= elevation + height) break;
      cuts.push(z);
      thick.push(t);
      z += t;
    }
    const rooms = buildingRooms({ elevation, height, floors: cuts, floorThickness: thick, label: 'f' });
    if (rooms.length !== cuts.length + 1) bad = `room count ${rooms.length} for ${cuts.length} cuts`;
    if (!near(rooms[0].bottom, elevation)) bad = 'bottom room does not start at the base';
    if (!near(rooms[rooms.length - 1].top, elevation + height)) bad = 'top room does not reach the roof';
    for (let i = 0; i < rooms.length && !bad; i++) {
      if (!(rooms[i].height > 0)) bad = `room ${i + 1} has height ${rooms[i].height}`;
      if (i > 0 && !(rooms[i].bottom > rooms[i - 1].top)) bad = `room ${i + 1} overlaps the one below`;
      if (i > 0 && !near(rooms[i].bottom - rooms[i - 1].top, thick[i - 1])) {
        bad = `the gap between rooms ${i} and ${i + 1} is not its slab`;
      }
    }
  }
  check(bad === '', 'random stacks tile the building exactly', bad);
}

console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
