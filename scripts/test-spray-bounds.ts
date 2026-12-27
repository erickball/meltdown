/**
 * What comes out of a break or a nozzle stays in the space it comes out into:
 * a building's room, a vessel, the shell round a tube bundle. Every pressure
 * boundary of a few plants is broken in turn, and each drop and puff the 3D
 * view places is looked for outside the walls; then the 2.5D view's drops are
 * drawn in rooms of each kind it has. Each break is also looked for at the
 * elevation it was made at.
 */
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import * as THREE from 'three';
import { deserializePlantDesign } from '../src/simulation/serialization';
import { createSimulationFromPlant } from '../src/simulation';
import { applyScriptedBurst, breakConnectionId } from '../src/simulation/operators/burst-operator';
import { buildScene3D } from '../src/render/scene3d/scene-model';
import { breakMarks3D, roomReach } from '../src/render/scene3d/break-marks';
import { BreakSpray } from '../src/render/scene3d/spray';
import { collectBreaks, drawSpray } from '../src/render/break-fx';
import { getComponentVisualHeight } from '../src/render/components';
import { nodeSpace, outlineExit, pipeRoom, projectedRoom, uprightRoom, type ScreenRoom } from '../src/render/spray-room';

const here = path.dirname(fileURLToPath(import.meta.url));
let failures = 0;
const check = (what: string, ok: boolean, detail = ''): void => {
  if (!ok) failures++;
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${what}${ok || !detail ? '' : ` - ${detail}`}`);
};

for (const preset of ['pwr', 'bwr', 'xe100']) {
  console.log(`\n3D: ${preset}`);
  const plant = deserializePlantDesign(JSON.parse(fs.readFileSync(path.join(here, `../src/presets/${preset}.json`), 'utf8')));
  const model = buildScene3D(plant);
  const nodes = [...createSimulationFromPlant(plant).burstStates!.keys()];
  let indoors = 0, unwalled: string[] = [], stray: string[] = [], tubes = 0, heights = 0;
  const misplaced: string[] = [];
  for (const id of nodes) {
    const sim = createSimulationFromPlant(plant);
    // (A slab between two rooms is a boundary of its own, on no one node's wall)
    const node = sim.flowNodes.get(id);
    if (!node) continue;
    applyScriptedBurst(sim, id, { area: 0.05, elevation: (node.height ?? 0) / 2, bearing: 90 });
    const conn = sim.flowConnections.find(c => c.id === breakConnectionId(sim.burstStates!.get(id)!))!;
    conn.massFlowRate = 800;
    const mark = breakMarks3D(plant, sim, model, () => undefined).find(m => m.id === id);
    if (!mark) continue;
    if (node.height) {
      heights++;
      const want = node.elevation + node.height / 2, comp = plant.components.get(sim.burstStates!.get(id)!.componentId)!;
      const got = (mark.foot.z + mark.top) / 2;
      if (Math.abs(got - want) > 1e-6) misplaced.push(`${id} 3D ${got.toFixed(2)} not ${want.toFixed(2)}`);
      // 100 px a metre, from the component's own base up
      const tall = getComponentVisualHeight(comp) * 100;
      const [flat] = collectBreaks(plant, sim, () => ({ x: 0, y: -tall, w: 1e5, h: tall, pxPerMeter: 100 }), false, () => 0);
      const up = -flat.anchor.y / 100 + (comp.elevation ?? 0);
      if (Math.abs(up - want) > 1e-6) misplaced.push(`${id} 2.5D ${up.toFixed(2)} not ${want.toFixed(2)}`);
    }
    if (!nodeSpace(plant, conn.toNodeId)) { if (mark.room) stray.push(`${id}: walls in the open`); continue; }
    if (!mark.room) { unwalled.push(`${id} -> ${conn.toNodeId}`); continue; }
    indoors++;
    if (id.includes('-tube')) tubes++;
    const room = mark.room, far = { x: mark.foot.x - room.x, y: mark.foot.y - room.y };
    // (One standing in a wall already has nowhere inside to be)
    const startsIn = roomReach(room, room.x, room.y, far.x, far.y, mark.foot.z, 0) >= 1;
    if (!startsIn) { console.log(`       ${id} reaches through the wall of ${conn.toNodeId}`); continue; }
    for (const liquid of [true, false]) {
      const spray = new BreakSpray();
      const M = new THREE.Matrix4(), at = new THREE.Vector3(), q = new THREE.Quaternion(), size = new THREE.Vector3();
      for (let s = 0; s < 12; s++) {
        spray.update({ ...mark, liquid, speed: 60 }, s * 0.137);
        const mesh = spray.group.children[liquid ? 1 : 2] as THREE.InstancedMesh;
        for (let k = 0; k < mesh.count; k++) {
          mesh.getMatrixAt(k, M); M.decompose(at, q, size);
          const dx = at.x - room.x, dy = -at.z - room.y, d = Math.hypot(dx, dy);
          const inside = d < 1e-6 || roomReach(room, room.x, room.y, dx, dy, at.y, 0) >= 1 - 0.05 / d;
          const between = at.y > Math.min(room.bottom, mark.land) - 0.02 && at.y < Math.max(room.top, mark.top) + 0.02;
          if (!inside || !between || !Number.isFinite(at.x + at.y + at.z)) { stray.push(`${id} ${liquid ? 'drop' : 'puff'} (${at.x.toFixed(2)}, ${(-at.z).toFixed(2)}, ${at.y.toFixed(2)})`); k = mesh.count; s = 12; }
        }
      }
      spray.dispose();
    }
  }
  check(`every space with walls is found (${indoors} breaks indoors)`, indoors > 0 && unwalled.length === 0, unwalled.join('; '));
  check(`a break is drawn at the elevation it is at (${heights})`, heights > 0 && misplaced.length === 0, misplaced.join('; '));
  check('nothing sprayed gets outside them', stray.length === 0, `${stray.length}: ${stray.slice(0, 4).join('; ')}`);
  if (preset === 'xe100') check('a tube bursts inside the shell round it', tubes > 0);
}

console.log('\n2.5D');
/** A round drop meeting a wall at a slant is stopped as if head on: this much of it is over the line, and clipped. */
const SLANT_PX = 0.3;
/** Where drops are drawn over a second or so, and how big. */
const drops = (room: ScreenRoom | undefined, x: number, y: number, angle: number, liquid = true) => {
  const out: Array<{ x: number; y: number; r: number }> = [];
  let clips = 0;
  const ctx = new Proxy({}, {
    get: (_t, k) => k === 'arc' ? (px: number, py: number, r: number) => out.push({ x: px, y: py, r }) : k === 'clip' ? () => { clips++; } : () => {},
    set: () => true,
  }) as unknown as CanvasRenderingContext2D;
  for (let t = 0; t < 1500; t += 70) drawSpray(ctx, { x, y, angle, span: 10, pxPerMeter: 20 }, 120, 40, liquid, 7, t, room);
  if (room && clips === 0) throw new Error('the drawing was not held to the room');
  return out;
};
const inLoop = (p: { x: number; y: number }, loop: Array<{ x: number; y: number }>): boolean => {
  const c = { x: loop.reduce((s, q) => s + q.x, 0) / loop.length, y: loop.reduce((s, q) => s + q.y, 0) / loop.length };
  const hit = outlineExit(loop, c.x, c.y, p.x - c.x, p.y - c.y);
  return (p.x === c.x && p.y === c.y) || (hit !== null && hit.t >= 1 - 1e-6);
};
{
  check('in the open it goes as far as it did', Math.max(...drops(undefined, 100, 100, 0).map(p => p.x)) > 400);
  const tank = uprightRoom({ x: 0, y: 0, w: 200, h: 300 }, 5, { top: false, bottom: false }, 0.2);
  for (const liquid of [true, false]) {
    const d = drops(tank, 0, 150, 0, liquid);
    check(`${liquid ? 'water' : 'gas'} into a tank stays between its walls and above its water`,
      d.length > 0 && d.every(p => p.x + p.r <= 195 + SLANT_PX && p.y + p.r <= 295 - 0.2 * 290 + 0.01), JSON.stringify(d.find(p => p.x + p.r > 195 + SLANT_PX)));
  }
  // A plain view from above and in front: depth and height both go up the screen
  const project = (p: { x: number; y: number }, z: number) => ({ x: 400 + 20 * p.x, y: 400 - 8 * p.y - 16 * z });
  const around = [{ x: -10, y: -8 }, { x: 10, y: -8 }, { x: 10, y: 8 }, { x: -10, y: 8 }];
  const from = { x: 4, y: 0 }, at = project(from, 1);
  const hall = projectedRoom(around, 0, 12, 0, from, at.y, project);
  for (const [name, angle] of [['east', 0], ['west', Math.PI], ['away', -Math.PI / 2], ['near', Math.PI / 2]] as const) {
    const d = drops(hall, at.x, at.y, angle), bad = d.find(p => !inLoop(p, hall.outline[0]));
    check(`in a building, thrown ${name}, it stays inside`, d.length > 0 && !bad, JSON.stringify(bad));
  }
  const east = drops(hall, at.x, at.y, 0);
  check('it gets to the wall, and comes down to the floor there', east.some(p => p.x + p.r > 598) && Math.max(...east.map(p => p.y + p.r)) > 395);
  const pipe = pipeRoom([{ x: 0, y: 0, w: 10 }, { x: 100, y: 0, w: 10 }, { x: 100, y: 80, w: 10 }]);
  check('along a pipe it runs on the bottom of it', drops(pipe, 0, 0, 0).every(p => p.y <= 5.01 || p.y <= 0.25 * p.x + 5.01));
}

console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
