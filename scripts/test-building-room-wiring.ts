/**
 * A building divided by floors, as the factory builds it.
 *
 * building-rooms.ts proves the geometry; this proves the WIRING - that the
 * rooms become real flow nodes, that lines and contained components find the
 * room they belong to by elevation, that each room's walls and slabs are
 * their own thermal chains, and that each room bursts on its own faces.
 *
 * The rig is a four-room stack on round numbers with a tank standing in the
 * third room, which is the arrangement every one of those passes has to agree
 * about.
 */
import { buildSimFromPlantJson } from './lib/sim-harness';
import { buildingRatingForWall } from '../src/simulation/wall-sizing';
import { BurstCheckOperator } from '../src/simulation/operators/burst-operator';
import { serializeSimulationState, deserializeSimulationState } from '../src/simulation/serialization';

let failures = 0;
const check = (ok: boolean, what: string, detail = ''): void => {
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${what}${ok || !detail ? '' : ` - ${detail}`}`);
  if (!ok) failures++;
};
const near = (a: number, b: number, tol = 1e-6) => Math.abs(a - b) <= tol;

const WALL = 1.0;
const SPEC = {
  shape: 'rectangle' as const, width: 10, length: 10, height: 40,
  steelFraction: 0.05, steelForm: 'rebar' as const, nqa1: true, label: 'b',
};
const RATING = +buildingRatingForWall(SPEC, WALL).toFixed(2);

function plant(floors?: number[], floorThickness?: number[]) {
  return {
    components: [
      ['bui-1', {
        id: 'bui-1', type: 'building', label: 'Stack',
        position: { x: 40, y: 100 }, rotation: 0, elevation: 0,
        shape: 'rectangle', width: 10, length: 10, height: 40,
        wallThickness: WALL, steelFraction: 0.05, steelForm: 'rebar',
        pressureRating: RATING, fillLevel: 0, nqa1: true,
        ...(floors ? { floors, floorThickness } : {}),
        initialNcg: { N2: 0.78, O2: 0.21, Ar: 0.009 },
        fluid: { temperature: 300, pressure: 101325, phase: 'vapor', quality: 1, flowRate: 0 },
        ports: [
          { id: 'bui-1-low', position: { x: 5, y: 0 }, direction: 'both' },
          { id: 'bui-1-high', position: { x: -5, y: 0 }, direction: 'both' },
        ],
      }] as [string, any],
      // A tank standing in what will be the third room (bottom at 15 m)
      ['tan-1', {
        id: 'tan-1', type: 'tank', label: 'Tank',
        position: { x: 40, y: 100 }, rotation: 0, elevation: 15,
        width: 2, height: 3, wallThickness: 0.02, fillLevel: 0.5,
        pressureRating: 50, nqa1: false, containedBy: 'bui-1',
        fluid: { temperature: 400, pressure: 2e5, phase: 'two-phase', quality: 0.1, flowRate: 0 },
        ports: [{ id: 'tan-1-top', position: { x: 0, y: -1.5 }, direction: 'both' }],
      }] as [string, any],
    ],
    // A line into the building low down, and one high up: each must find its
    // own room rather than both landing on whichever node is called 'bui-1'
    connections: [
      {
        fromComponentId: 'tan-1', fromPortId: 'tan-1-top',
        toComponentId: 'bui-1', toPortId: 'bui-1-low',
        fromElevation: 3, toElevation: 3, flowArea: 0.01, length: 1,
      },
      {
        fromComponentId: 'bui-1', fromPortId: 'bui-1-high',
        toComponentId: 'atmosphere', toPortId: 'atmosphere',
        fromElevation: 38, toElevation: 38, flowArea: 0.01, length: 1,
      },
    ],
  };
}

const build = (p: ReturnType<typeof plant>) => {
  const log = console.log;
  console.log = () => {};
  try { return buildSimFromPlantJson(JSON.parse(JSON.stringify(p))); }
  finally { console.log = log; }
};

console.log('\nWITHOUT FLOORS, NOTHING MOVES');
{
  const s = build(plant()).state;
  check(s.flowNodes.has('bui-1'), "the building's node keeps its bare id");
  check(!s.flowNodes.has('bui-1-r1'), 'and there are no room nodes');
  check(near(s.flowNodes.get('bui-1')!.volume, 4000),
    'it holds the whole envelope', `${s.flowNodes.get('bui-1')!.volume}`);
  check(s.thermalNodes.has('bui-1-wall'), 'its wall keeps its bare id too');
  check(s.burstStates!.has('bui-1'), 'and it has one burst state');
  check(s.flowNodes.get('tan-1')!.containerId === 'bui-1',
    'a contained tank opens into it');
}

console.log('\nWITH FLOORS, ONE NODE PER ROOM');
{
  // Floors at 5, 10 and 30 m with 1, 2 and 0.5 m slabs: rooms 0-5, 6-10,
  // 12-30, 30.5-40
  const s = build(plant([5, 10, 30], [1, 2, 0.5])).state;
  for (const n of ['bui-1-r1', 'bui-1-r2', 'bui-1-r3', 'bui-1-r4']) {
    check(s.flowNodes.has(n), `${n} exists`);
  }
  check(!s.flowNodes.has('bui-1'), 'and the undivided node does NOT, so a stale lookup fails loudly');

  const r3 = s.flowNodes.get('bui-1-r3')!;
  check(near(r3.elevation, 12) && near(r3.height!, 18),
    'room 3 spans 12 - 30 m', `${r3.elevation} + ${r3.height}`);
  check(near(r3.volume, 1800), 'and holds its own 1800 m3', `${r3.volume}`);
  const r4 = s.flowNodes.get('bui-1-r4')!;
  const total = ['r1', 'r2', 'r3', 'r4']
    .reduce((sum, r) => sum + s.flowNodes.get(`bui-1-${r}`)!.volume, 0);
  check(near(total, 4000 - (1 + 2 + 0.5) * 100),
    'and the rooms together hold the envelope less its solid slabs', `${total}`);

  console.log('\n  LINES AND CONTENTS FIND THEIR ROOM');
  const low = s.flowConnections.find(c => c.fromNodeId === 'tan-1' || c.toNodeId === 'tan-1')!;
  check(low.toNodeId === 'bui-1-r1',
    'a line at 3 m lands in the bottom room', `got ${low.toNodeId}`);
  const high = s.flowConnections.find(c => c.toNodeId === 'atmosphere')!;
  check(high.fromNodeId === 'bui-1-r4',
    'a line at 38 m lands in the top room', `got ${high.fromNodeId}`);
  check(near(high.fromElevation!, 38 - r4.elevation),
    "and opens at that height over the ROOM's floor, not at its ceiling", `${high.fromElevation} m`);
  check(s.flowNodes.get('tan-1')!.containerId === 'bui-1-r3',
    'and a tank based at 15 m is contained by room 3, not by room 1',
    `got ${s.flowNodes.get('tan-1')!.containerId}`);
  // The tank's wall must be cooled by the room it stands in, not the outdoors
  const outer = s.convectionConnections.find(c => c.id === 'convection-tan-1-wall-outer')!;
  check(outer.flowNodeId === 'bui-1-r3',
    "its wall's outer face convects to that room", `got ${outer.flowNodeId}`);

  console.log('\n  WALLS AND SLABS');
  for (const r of ['r1', 'r2', 'r3', 'r4']) {
    check(s.thermalNodes.has(`bui-1-${r}-wall`), `room ${r} has its own wall chain`);
  }
  // Three floors = three slabs, each its own chain, declared once by the room
  // below it
  for (const i of [1, 2, 3]) {
    check(s.thermalNodes.has(`bui-1-slab${i}`), `slab ${i} is its own thermal node`);
  }
  check(!s.thermalNodes.has('bui-1-slab4'), 'and there is no slab above the top room');
  // A slab has gas on BOTH faces - the whole reason it cannot be a one-sided
  // wall - so it must convect to the room below AND the room above
  const slabIn = s.convectionConnections.find(c => c.id === 'convection-bui-1-slab3')!;
  const slabOut = s.convectionConnections.find(c => c.id === 'convection-bui-1-slab3-outer')!;
  check(slabIn?.flowNodeId === 'bui-1-r3' && slabOut?.flowNodeId === 'bui-1-r4',
    'slab 3 conducts between room 3 below and room 4 above',
    `${slabIn?.flowNodeId} / ${slabOut?.flowNodeId}`);

  console.log('\n  EACH ROOM BURSTS ON ITS OWN FACES');
  for (const r of ['r1', 'r2', 'r3', 'r4']) {
    check(s.burstStates!.has(`bui-1-${r}`), `room ${r} has a burst state`);
  }
  const b1 = s.burstStates!.get('bui-1-r1')!;
  const b3 = s.burstStates!.get('bui-1-r3')!;
  check(!b1.burstFace?.startsWith('roof'),
    'a room with a slab over it does not fail on a roof it does not own',
    `got ${b1.burstFace}`);
  // Which face governs this rig is an accident of its numbers, so prove the
  // MECHANISM instead: a deliberately thin roof must govern the top room,
  // which owns it, and must not touch a middle room, whose ceiling is a slab.
  {
    const thin = plant([5, 10, 30], [1, 2, 0.5]);
    (thin.components[0][1] as any).faceThickness = { roof: 0.15 };
    const t = build(thin).state;
    check(t.burstStates!.get('bui-1-r4')!.burstFace ?.startsWith('roof') === true,
      "a thin roof governs the top room, which owns it",
      `got ${t.burstStates!.get('bui-1-r4')!.burstFace}`);
    check(t.burstStates!.get('bui-1-r2')!.burstFace ?.startsWith('roof') !== true,
      'and does not touch a middle room, whose ceiling is a slab',
      `got ${t.burstStates!.get('bui-1-r2')!.burstFace}`);
    check(t.burstStates!.get('bui-1-r4')!.burstPressure <
      s.burstStates!.get('bui-1-r4')!.burstPressure,
      'and thinning it genuinely weakened that room');
    check(near(t.burstStates!.get('bui-1-r2')!.burstPressure,
      s.burstStates!.get('bui-1-r2')!.burstPressure, 1),
      'while leaving the middle room exactly as it was');
  }
  // A taller room is weaker: its walls span further
  check(b3.burstPressure < b1.burstPressure,
    'an 18 m room is weaker than a 5 m one, because its walls span further',
    `${(b3.burstPressure / 1e5).toFixed(2)} vs ${(b1.burstPressure / 1e5).toFixed(2)} bar`);
}

console.log('\nA SHARED SLAB FAILS ON THE DIFFERENCE ACROSS IT');
{
  const s = build(plant([20], [0.3])).state;
  const below = s.burstStates!.get('bui-1-r1')!;
  const above = s.burstStates!.get('bui-1-r2')!;
  check(below.neighbourFaces?.length === 1,
    'the room below declares the slab, so the pair do not each fail half of it',
    `got ${below.neighbourFaces?.length ?? 0}`);
  check(above.neighbourFaces === undefined,
    'and the room above does not declare it again');
  const slab = below.neighbourFaces![0];
  check(slab.neighbourNodeId === 'bui-1-r2', 'it names the room on the far side');
  check(near(slab.area, 100), 'and opens the whole plan when it goes', `${slab.area}`);
  check(slab.threshold > 0 && slab.threshold < below.burstPressure,
    'a 0.3 m slab gives way below what the 1 m walls hold',
    `slab ${(slab.threshold / 1e5).toFixed(3)} vs walls ${(below.burstPressure / 1e5).toFixed(2)} bar`);

  const op = new BurstCheckOperator();
  // Both rooms high, together: the slab carries nothing and must hold. This
  // is the case that judging it against the outdoors would get wrong.
  {
    const t = build(plant([20], [0.3])).state;
    const p = 101325 + 2 * t.burstStates!.get('bui-1-r1')!.neighbourFaces![0].threshold;
    t.flowNodes.get('bui-1-r1')!.fluid.pressure = p;
    t.flowNodes.get('bui-1-r2')!.fluid.pressure = p;
    const out = op.applyConstraints(t, 0.1);
    check(out.burstStates!.get('bui-1-r1')!.neighbourFaces![0].failed !== true,
      'two rooms raised together leave the slab between them intact',
      'it failed on a load it was not carrying');
    check(!out.flowConnections.some(c => c.id.startsWith('slab-')),
      'and no opening is made');
  }
  // A real differential: it goes, and it opens between the two rooms
  {
    const t = build(plant([20], [0.3])).state;
    const th = t.burstStates!.get('bui-1-r1')!.neighbourFaces![0].threshold;
    t.flowNodes.get('bui-1-r1')!.fluid.pressure = 101325 + 1.5 * th +
      t.burstStates!.get('bui-1-r1')!.neighbourFaces![0].ownWeight;
    const out = op.applyConstraints(t, 0.1);
    const face = out.burstStates!.get('bui-1-r1')!.neighbourFaces![0];
    check(face.failed === true, 'a differential past its threshold does fail it');
    const conn = out.flowConnections.find(c => c.id.startsWith('slab-'));
    check(!!conn, 'and opens a path');
    check(conn?.fromNodeId === 'bui-1-r1' && conn?.toNodeId === 'bui-1-r2',
      'between the two rooms - NOT to the outdoors',
      `${conn?.fromNodeId} -> ${conn?.toNodeId}`);
    check(near(conn?.flowArea ?? 0, 100), 'the size of the slab');
    const ev = (out.pendingEvents ?? []).find(e => e.message.includes('SLAB FAILURE'));
    check(!!ev, 'and says so');
    check(!!ev && ev.message.includes('NOT modelled'),
      'including that the debris it drops is not modelled');
  }
}

console.log('\nTHE SLAB WEIGHS SOMETHING, AND WEIGHT ONLY PUSHES DOWN');
{
  const slabOf = (s: ReturnType<typeof build>['state']) =>
    s.burstStates!.get('bui-1-r1')!.neighbourFaces![0];
  const op = new BurstCheckOperator();
  /** Whether the slab goes with `dp` (Pa) more below it than above, its
   *  walls at `T` K, and what was said about it. */
  const goes = (dp: number, T = 300) => {
    const t = build(plant([20], [0.3])).state;
    t.burstStates!.get('bui-1-r1')!.wallTemperature = T;
    t.flowNodes.get('bui-1-r1')!.fluid.pressure = 3e5 + dp;
    t.flowNodes.get('bui-1-r2')!.fluid.pressure = 3e5;
    for (const [id, n] of t.thermalNodes) if (id.startsWith('bui-1')) n.temperature = T;
    const out = op.applyConstraints(t, 1e-6);
    return {
      failed: slabOf(out).failed === true,
      event: (out.pendingEvents ?? []).find(e => e.message.includes('SLAB FAILURE')),
      derating: out.burstStates!.get('bui-1-r1')!.hotStrengthFactor!,
    };
  };
  const slab = slabOf(build(plant([20], [0.3])).state);
  // 5% steel at 7850, the rest concrete at 2300 kg/m3
  check(near(slab.ownWeight, (0.05 * 7850 + 0.95 * 2300) * 9.81 * 0.3, 1),
    'it weighs what 0.3 m of steel and concrete weighs', `${slab.ownWeight}`);

  const k = goes(0).derating;
  const up = k * slab.threshold + slab.ownWeight;
  const down = k * slab.threshold - slab.ownWeight;
  check(!goes(0).failed, 'with no pressure across it, it holds itself up');
  check(!goes(0.99 * up).failed && goes(1.01 * up).failed,
    'from below, the gas has to lift the slab before it can break it');
  check(!goes(-0.99 * down).failed && goes(-1.01 * down).failed,
    'from above, the weight helps, so it goes sooner');
  check(goes(1.01 * up).event?.message.includes('gave way upward') === true &&
    goes(-1.01 * down).event?.message.includes('gave way downward') === true,
    'and the event says which way it went');

  // Heat takes the steel's strength and none of the weight
  const hot = goes(0, 1300);
  check(hot.derating * slab.threshold < slab.ownWeight && hot.failed,
    'a slab hot enough falls under its own weight', `derating ${hot.derating}`);
  check(hot.event?.message.includes('gave way downward') === true, 'downward');

  // Built too thin for its span: said at build, and it falls
  {
    const wide = plant([20], [0.15]);
    const plan = { width: 40, length: 40 };
    Object.assign(wide.components[0][1],
      { ...plan, pressureRating: +buildingRatingForWall({ ...SPEC, ...plan }, WALL).toFixed(2) });
    const warned: string[] = [];
    const warn = console.warn;
    console.warn = (...a: unknown[]) => { warned.push(a.join(' ')); };
    let t;
    try { t = build(wide).state; } finally { console.warn = warn; }
    check(warned.some(w => w.includes('CANNOT HOLD ITSELF UP')),
      'a slab too thin for its span is called out when the plant is built');
    check(slabOf(op.applyConstraints(t, 0.1)).failed === true, 'and falls at once');
  }

  // A save from before slabs had weight
  {
    const saved = JSON.parse(JSON.stringify(serializeSimulationState(build(plant([20], [0.3])).state)));
    for (const [, b] of saved.burstStates) for (const f of b.neighbourFaces ?? []) delete f.ownWeight;
    const losses: string[] = [];
    const back = deserializeSimulationState(saved, m => losses.push(m));
    check(slabOf(back).ownWeight === 0 && losses.some(m => m.includes('weight of floor slabs')),
      'an old save still opens, and says its slabs have no weight', losses.join(' | '));
  }
}

console.log('\nA ROUND BUILDING HAS FLAT FLOORS, NOT DOMED ONES');
{
  const ROUND = { shape: 'cylinder' as const, diameter: 40, height: 40, steelFraction: 0.05,
    steelForm: 'rebar' as const, nqa1: true, label: 'round' };
  const round = (thickness: number) => {
    const p = plant([20], [thickness]);
    const b = p.components[0][1];
    delete b.width; delete b.length;
    Object.assign(b, { shape: 'cylinder', diameter: 40,
      pressureRating: +buildingRatingForWall(ROUND, WALL).toFixed(2) });
    const s = build(p).state;
    return { s, slab: s.burstStates!.get('bui-1-r1')!.neighbourFaces![0],
      strength: s.burstStates!.get('bui-1-r1')!.strengthFactor! };
  };
  // Bending, from the edge moment q R^2 / 8 of a disc built into its wall,
  // against k S t^2 with half of the 5% steel each way at 620 MPa
  const thin = round(0.3);
  const k = 0.0125 * (1 - 0.0125);
  const bending = 8 * k * 620e6 * thin.strength * 0.3 ** 2 / 20 ** 2;
  check(near(thin.slab.threshold / bending, 1, 1e-6),
    'a thin one gives way in bending, as a disc held at its edge',
    `${thin.slab.threshold} vs ${bending}`);
  // Shear, the whole load over the whole edge: q R / 2 against 0.17 sqrt(f'c) 0.9 t
  const thick = round(1.5);
  const shear = 2 * 0.17 * Math.sqrt(27.6) * 1e6 * 0.9 * 1.5 / 20;
  check(near(thick.slab.threshold / shear, 1, 1e-6),
    'a thick one shears off round its edge', `${thick.slab.threshold} vs ${shear}`);
  check(near(thin.slab.area, Math.PI * 400, 1e-6), 'and it opens the whole round plan');

  const { s } = thin;
  s.flowNodes.get('bui-1-r2')!.fluid.pressure =
    s.flowNodes.get('bui-1-r1')!.fluid.pressure + 1.01 * thin.slab.threshold;
  const out = new BurstCheckOperator().applyConstraints(s, 1e-6);
  check(out.burstStates!.get('bui-1-r1')!.neighbourFaces![0].failed === true &&
    !out.burstStates!.get('bui-1-r2')!.isBurst,
    'pressure above drops the floor while the walls hold');
}

console.log('\nROOMS ARE SEALED UNLESS SOMETHING CONNECTS THEM');
{
  // A floor with no penetration is a floor. Rooms must NOT be silently
  // joined - a stairwell or a drain is an explicit connection, like any
  // other opening in the plant.
  const s = build(plant([20], [1])).state;
  const between = s.flowConnections.filter(c =>
    (c.fromNodeId === 'bui-1-r1' && c.toNodeId === 'bui-1-r2') ||
    (c.fromNodeId === 'bui-1-r2' && c.toNodeId === 'bui-1-r1'));
  check(between.length === 0, 'no connection is invented between two rooms');
}

console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
