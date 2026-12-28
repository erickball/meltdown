/**
 * A floor slab giving way, from the simulation's record of it to what the
 * views draw.
 *
 * What has to hold: the slab remembers when it went and which way it was
 * pushed; every view is drawn from that record, so the debris goes the way
 * the pressure did; and a rewind puts the slab back, able to fail again.
 */
import { readFileSync } from 'fs';
import { buildSimFromPlantJson } from './lib/sim-harness';
import { buildingRatingForWall } from '../src/simulation/wall-sizing';
import { BurstCheckOperator } from '../src/simulation/operators/burst-operator';
import { cloneSimulationState } from '../src/simulation/solver';
import { brokenSlabKey, brokenSlabs, dustNow, isSlabFlow, piecesNow } from '../src/render/slab-break';
import { buildScene3D } from '../src/render/scene3d/scene-model';
import { frothColor } from '../src/render/scene3d/scene-colors';
import { roomsOf } from '../src/render/scene3d/sunshade';
import type { BuildingComponent, Fluid, PlantState } from '../src/types';

let failures = 0;
const check = (ok: boolean, what: string, detail = ''): void => {
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${what}${ok || !detail ? '' : ` - ${detail}`}`);
  if (!ok) failures++;
};

type Shape = 'rectangle' | 'cylinder';

/** The rating the factory asks for: the one its 1 m walls give. */
const rating = (shape: Shape) => +buildingRatingForWall({
  shape, ...(shape === 'cylinder' ? { diameter: 20 } : { width: 20, length: 14 }), height: 40,
  steelFraction: 0.05, steelForm: 'rebar', nqa1: true, label: 'b',
}, 1).toFixed(2);

const plant = (shape: Shape) => ({
  components: [['bui-1', {
    id: 'bui-1', type: 'building', label: 'Stack',
    position: { x: 40, y: 100 }, rotation: 0, elevation: 0, shape,
    ...(shape === 'cylinder' ? { diameter: 20 } : { width: 20, length: 14 }),
    height: 40, wallThickness: 1, steelFraction: 0.05, steelForm: 'rebar',
    pressureRating: rating(shape), fillLevel: 0, nqa1: true, floors: [18], floorThickness: [0.5],
    initialNcg: { N2: 0.78, O2: 0.21, Ar: 0.009 },
    fluid: { temperature: 300, pressure: 101325, phase: 'vapor', quality: 1, flowRate: 0 },
    ports: [],
  }] as [string, any]],
  connections: [] as any[],
});

/** The plant's state, and the building as the views have it. */
function rig(shape: Shape) {
  const p = plant(shape), log = console.log;
  console.log = () => {};
  try {
    const { state } = buildSimFromPlantJson(JSON.parse(JSON.stringify(p)));
    state.time = 12;
    return { state, building: p.components[0][1] as BuildingComponent };
  } finally { console.log = log; }
}

const quietly = <T>(f: () => T): T => {
  const log = console.log;
  console.log = () => {};
  try { return f(); } finally { console.log = log; }
};

const op = new BurstCheckOperator();
const faceOf = (s: ReturnType<typeof rig>['state']) => s.burstStates!.get('bui-1-r1')!.neighbourFaces![0];
/** The pressure difference (Pa) that breaks the slab `way` with `times` its strength: weight resists up and helps down. */
const breaking = (s: ReturnType<typeof rig>['state'], way: 1 | -1, times: number) =>
  times * faceOf(s).threshold + way * faceOf(s).ownWeight;

for (const shape of ['rectangle', 'cylinder'] as const) {
  for (const way of [1, -1] as const) {
    console.log(`\n${shape.toUpperCase()}, PUSHED ${way > 0 ? 'UP' : 'DOWN'}`);
    const { state, building } = rig(shape);
    check(brokenSlabs(building, state).length === 0, 'an intact slab draws nothing');

    const earlier = cloneSimulationState(state);   // what the rewind history holds
    const pushed = cloneSimulationState(state);
    pushed.flowNodes.get(way > 0 ? 'bui-1-r1' : 'bui-1-r2')!.fluid.pressure += breaking(state, way, 1.5);
    const after = quietly(() => op.applyConstraints(pushed, 0.1));
    const f = faceOf(after).failure;
    check(faceOf(after).failed === true && f?.time === 12, 'it goes, and says when', JSON.stringify(faceOf(after)));
    check(f?.towardNeighbour === (way > 0), 'and which way it was pushed');
    const conn = after.flowConnections.find(c => c.id.startsWith('slab-'))!;
    check(isSlabFlow(conn, after), 'its flow path is known for a hole in a floor');

    const at = (age: number) => { after.time = 12 + age; return brokenSlabs(building, after)[0]; };
    const s = at(0);
    check(s?.way === way && s.flowId === conn.id, 'the views are told the same');
    check(s.pieces.length >= 8, 'there are pieces', `${s.pieces.length}`);
    check(s.tongues.every(t => t.edges.every(e => Math.sign(e[2].z - e[0].z) === way)), 'the torn rim is bent that way all round');
    check(s.tongues.every(t => t.bars.every(b => Math.sign(b[b.length - 1].z - b[0].z) === way)), 'and its bars point that way');
    const middle = (s.bottom + s.top) / 2;
    const soon = piecesNow(at(0.15));
    check(soon.every(p => Math.sign(p.z - middle) === way), 'just after, every piece is on that side of where it was');
    check(dustNow(at(0.5)).every(p => Math.sign(p.z - middle) === way), 'and so is the dust');
    const end = at(120), rest = piecesNow(end);
    check(JSON.stringify(rest) === JSON.stringify(piecesNow(at(500))), 'they come to rest');
    check(rest.every(p => p.z > end.floorBelow && Math.abs(p.x) <= s.half.x && Math.abs(p.y) <= s.half.y), 'inside the building, on a floor');
    check(way > 0 || rest.every(p => p.z < s.bottom), 'pieces driven down all end up on the floor below');
    check(dustNow(end).length === 0, 'and the dust clears');
    for (const age of [0, 0.3, 1, 3]) check(piecesNow(at(age)).every(p => p.z < s.ceilingAbove && p.z > s.floorBelow), `none is through a floor or ceiling at ${age} s`);
    const area = Math.abs(s.hole.reduce((n, p, i) => { const q = s.hole[(i + 1) % s.hole.length]; return n + p.x * q.y - q.x * p.y; }, 0)) / 2;
    const whole = shape === 'cylinder' ? Math.PI * s.half.x ** 2 : 4 * s.half.x * s.half.y;
    check(area / whole > 0.45 && area / whole < 0.75, 'the hole takes most of the floor', `${(area / whole).toFixed(2)}`);

    const plantState = { components: new Map([[building.id, building]]), connections: [] } as unknown as PlantState;
    const ids = (broken: ReturnType<typeof brokenSlabs>) => buildScene3D(plantState, broken).parts.map(p => p.id);
    const intact = ids(brokenSlabs(building, earlier)), torn = ids([s]);
    check(intact.includes('bui-1:slab1') && !intact.some(i => i.includes('torn')), 'the 3D model has the whole slab before');
    check(!torn.includes('bui-1:slab1') && torn.includes('bui-1:slab1-rim') && torn.includes('bui-1:slab1-torn0'), 'and the torn one after');
    // Every shader is written for the number of rooms: one more, and the 3D view stops for seconds to make them all again
    const rooms = (broken: ReturnType<typeof brokenSlabs>) => roomsOf(buildScene3D(plantState, broken).parts);
    const was = rooms([]), now = rooms([s]);
    check(was.span.length === 2 && now.span.length === 2, 'the sun finds two rooms, before and after', `${was.span.length}, ${now.span.length}`);
    check(Math.abs(now.span[0].y - was.span[0].y - 0.5) < 1e-9, 'the lower going up through the lost floor');

    console.log('  REWOUND');
    check(faceOf(earlier).failed !== true && faceOf(pushed) !== faceOf(after), 'the failure did not reach back into the earlier state');
    check(brokenSlabs(building, earlier).length === 0 && brokenSlabKey(brokenSlabs(building, earlier)) !== brokenSlabKey([s]),
      'which draws the slab whole again');
    earlier.flowNodes.get(way > 0 ? 'bui-1-r2' : 'bui-1-r1')!.fluid.pressure += breaking(state, way > 0 ? -1 : 1, 1.5);
    const again = quietly(() => op.applyConstraints(earlier, 0.1));
    check(faceOf(again).failure?.towardNeighbour === (way < 0), 'and it can fail again, the other way');
  }
}

console.log('\nTOO WEAK TO CARRY ITSELF');
{
  // Its own weight takes it down against the gas: the views must follow the
  // way it went, not the side with the higher pressure
  const { state, building } = rig('rectangle');
  const face = faceOf(state);
  face.threshold = 0.2 * face.ownWeight;
  state.flowNodes.get('bui-1-r1')!.fluid.pressure += 0.5 * face.ownWeight;
  const after = quietly(() => op.applyConstraints(state, 0.1));
  check(faceOf(after).failure?.towardNeighbour === false && brokenSlabs(building, after)[0]?.way === -1,
    'it falls, though the room below has the higher pressure');
}

console.log('\nA POOL\'S COVER');
{
  const p = JSON.parse(readFileSync('src/game-mode/levels/spent-fuel-pool.json', 'utf8'));
  delete p.scenario;
  const pool = p.components.find((c: [string, any]) => c[0] === 'pool')[1];
  const after = quietly(() => {
    const { state } = buildSimFromPlantJson(JSON.parse(JSON.stringify(p)));
    for (const n of state.thermalNodes.values()) if (n.id.startsWith('pool-cover')) n.temperature = 1250;
    return op.applyConstraints(state, 0.1);
  });
  const plantState = { components: new Map([[pool.id, pool]]), connections: [] } as unknown as PlantState;
  const parts = (broken: ReturnType<typeof brokenSlabs>) => buildScene3D(plantState, broken).parts;
  after.time += 60;
  const [s] = brokenSlabs(pool, after), whole = parts([]), torn = parts([s]);
  check(s?.way === -1 && Math.abs(s.coverK! - 1250) < 1e-6, 'it fell, as hot as it was', JSON.stringify(s?.coverK));
  const rack = whole.find(q => q.id.startsWith('pool:rack'));
  check(!!rack && piecesNow(s).every(q => q.z > s.floorBelow && q.z < s.bottom), 'the pieces lie on the racks');
  const ids = torn.map(q => q.id);
  check(whole.some(q => q.id === 'pool:cover') && !ids.includes('pool:cover') && !ids.includes('pool:soffit'), 'the 3D model has no cover any more');
  check(ids.includes('pool:slab0-rim') && ids.includes('pool:slab0-torn0'), 'but its torn rim');
  check(isSlabFlow(after.flowConnections.find(c => c.id === s.flowId)!, after), 'and the arrow stands in the hole');
}

console.log('\nTWO FLOORS AT ONCE');
{
  // The middle room pushes one up and the other down: what falls back through
  // the upper hole goes on through the lower one
  const p = plant('rectangle'), b = p.components[0][1] as BuildingComponent;
  b.floors = [10, 25];
  b.floorThickness = [0.5, 0.5];
  const after = quietly(() => {
    const { state } = buildSimFromPlantJson(JSON.parse(JSON.stringify(p)));
    state.flowNodes.get('bui-1-r2')!.fluid.pressure += 2 * state.burstStates!.get('bui-1-r2')!.neighbourFaces![0].threshold;
    return op.applyConstraints(state, 0.1);
  });
  after.time += 60;
  const [lower, upper] = brokenSlabs(b, after);
  check(lower?.way === -1 && upper?.way === 1, 'they go opposite ways');
  const rest = piecesNow(upper).map(q => q.z);
  check(rest.some(z => z < lower.bottom) && !rest.some(z => z >= lower.bottom && z < upper.bottom),
    'and no piece comes to rest on the floor that is gone', rest.map(z => z.toFixed(1)).join());
}

console.log('\nUNDER THE SOLVER, THE HOLE REALLY OPENS');
for (const way of [1, -1] as const) {
  // A step is tried on clones of the state before it is accepted. When those
  // shared the slab's record, the trial marked it failed, the accepted step
  // skipped it for that, and the slab was "failed" with no hole.
  const sim = quietly(() => {
    const s = buildSimFromPlantJson(JSON.parse(JSON.stringify(plant('rectangle'))));
    const f = s.state.flowNodes.get(way > 0 ? 'bui-1-r1' : 'bui-1-r2')!.fluid;
    const k = 1 + breaking(s.state, way, 1.3) / f.pressure;
    for (const g of Object.keys(f.ncg!) as Array<keyof NonNullable<typeof f.ncg>>) f.ncg![g] = f.ncg![g]! * k;
    f.internalEnergy *= k;
    return s;
  });
  const before = cloneSimulationState(sim.state);
  const end = quietly(() => {
    let s = sim.state;
    for (let i = 0; i < 20; i++) s = sim.solver.advance(s, 0.05).state;
    return s;
  });
  const [lo, hi] = ['bui-1-r1', 'bui-1-r2'].map(n => end.flowNodes.get(n)!.fluid.pressure);
  check(faceOf(end).failure?.towardNeighbour === (way > 0), `pushed ${way > 0 ? 'up' : 'down'}, it fails that way`);
  check(end.flowConnections.some(c => c.id.startsWith('slab-')), 'the hole is there');
  check(Math.abs(lo - hi) < 0.1 * faceOf(end).threshold, 'and the two rooms level out through it', `${lo.toFixed(0)} vs ${hi.toFixed(0)} Pa`);
  check(faceOf(before).failed !== true, 'while the state from before still has its slab');
}

console.log('\nA FILM OF WATER ON THE FLOOR DOES NOT CHANGE COLOUR AS THE LAST STEAM LEAVES IT');
{
  // The room over it is nearly all gas, so the node's own mean colour is pale
  const film = { ...rig('rectangle').state.flowNodes.get('bui-1-r1')!.fluid, phase: 'two-phase' as const, quality: 0.3 } as unknown as Fluid;
  const [some, none] = [2e-4, 5e-5].map(share => frothColor(film, share));
  check((['r', 'g', 'b'] as const).every(k => Math.abs(some[k] - none[k]) < 0.02), 'its froth is the colour of water either side of that',
    [some, none].map(c => [c.r, c.g, c.b].map(x => x.toFixed(2)).join('/')).join(' vs '));
}

console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
