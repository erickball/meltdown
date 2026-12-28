/**
 * Melting fuel as the views draw it (render/melt-fx.ts, scene3d/melts.ts): it
 * is there when the simulation melts something and not before, as much of it
 * falls as the simulation says, and it stays inside the pool.
 *
 *   npx tsx scripts/test-melt-fx.ts
 */
import * as fs from 'fs';
import * as path from 'path';
import { test, assert, report, buildSimFromPlantJson } from './lib/sim-harness';
import { rackSections } from '../src/simulation/rack-sections';
import { candlingRate } from '../src/simulation/operators/corium';
import { meltDrops, poolMelt } from '../src/render/melt-fx';
import { dropAt, type Melt3D } from '../src/render/scene3d/melts';
import type { PoolComponent } from '../src/types';

const fixture = JSON.parse(fs.readFileSync(path.resolve('scripts', 'test-plants', 'pool-level1.json'), 'utf-8'));
const DROP_KG = 0.1, CYCLE_S = 8;

/** Level 1's pool with `fill` of its water and its top section at `topK`. */
function pool(fill: number, topK: number) {
  const c = { ...new Map<string, any>(fixture.components).get('pool'), fillLevel: fill };
  const { state } = buildSimFromPlantJson({
    components: [['pool', c]],
    connections: fixture.connections.filter((k: any) => k.fromComponentId === 'pool' && k.toComponentId === 'atmosphere'),
  } as any);
  const rack = rackSections(state, 'pool')!, top = rack.clad.length - 1;
  rack.clad[top].temperature = rack.pellets[top].temperature = topK;
  return { state, rack, top, c: c as PoolComponent };
}

test('Nothing melting, nothing drawn', () => {
  const { state, c } = pool(0.15, 1500);
  assert(poolMelt(c, state) === null, 'melt drawn in a pool with no melted fuel');
});

for (const [name, fill] of [['into water', 0.15], ['onto a dry floor', 0.0005]] as const) {
  test(`Melt falls ${name} at the rate it runs off the rods`, () => {
    const { state, rack, top, c } = pool(fill, 2850);
    const m = poolMelt(c, state)!;
    assert(m !== null && m.streams.length === 1 && m.streams[0].section === top, `expected a stream from the top section only, got ${JSON.stringify(m?.streams)}`);
    const rate = candlingRate(rack.clad[top]) + candlingRate(rack.pellets[top]);
    assert(Math.abs(m.streams[0].rate - rate) < 1e-9 * rate, `drawn at ${m.streams[0].rate} kg/s, runs off at ${rate}`);
    assert(m.streams[0].K.every((K, i, a) => i === 0 || K <= a[i - 1]), `melt warms on its way down: ${m.streams[0].K}`);

    // Everything that starts in one cycle, counted as it goes past a height just under the rods
    let past = 0;
    const under = m.streams[0].lo - 0.3, step = 0.01, was = new Map<number, number>();
    const at: Melt3D = { id: 'pool', x: 60, y: 72.5, floor: 3, half: 2, lane: 0.25, melt: m };
    for (let t = 0; t < CYCLE_S; t += step) {
      for (const d of meltDrops(m, 100 + t)) {
        assert(d.z > 0 && d.z <= m.streams[0].hi, `a drop at ${d.z} m, outside the pool or above the rods it came from`);
        assert(d.K <= m.streams[0].K[0] + 1e-9 && d.K >= m.streams[0].K[m.streams[0].K.length - 1] - 1e-9, `a drop at ${d.K} K`);
        const p = dropAt(at, d);
        assert(Math.abs(p.x - at.x) < at.half + 0.1 && Math.abs(p.y - at.y) < at.half + 0.1, `a drop at ${p.x}, ${p.y} is away from the racks`);
        const before = was.get(d.own);
        if (before !== undefined && before > under && d.z <= under) past++;
        was.set(d.own, d.z);
      }
    }
    const want = Math.min(320, rate * CYCLE_S / DROP_KG);
    assert(want > 10 && Math.abs(past - want) <= 0.1 * want + 1, `${past} drops went by in ${CYCLE_S} s, ${rate.toFixed(2)} kg/s is ${want.toFixed(0)}`);
  });
}

test('Debris on the floor is drawn at the spread the slab feels', () => {
  const { state, c } = pool(0.15, 1500);
  const bed = state.thermalNodes.get('pool-corium-ex')!;
  bed.mass = 3000; bed.temperature = 1900;
  const heap = poolMelt(c, state)!.heap!;
  assert(heap !== null && heap.K === 1900, 'no heap for 3 t of debris');
  // A paraboloid of that radius and height holds the debris
  const volume = Math.PI * heap.radius ** 2 * heap.height / 2;
  assert(volume > 3000 / 9000 && volume < 3000 / 3000, `3 t drawn as ${volume} m3`);
});

report('melt drawing');
