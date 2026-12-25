/**
 * The writing in the 3D view: a plaque on each inside wall of every room,
 * naming the building (and the room, where it has several), and the screens
 * and nameplate of each controller's desk. Pure - no DOM, no three.js.
 */
import type { ControllerComponent, PlantState } from '../../types';
import { controllerTitleLines } from '../components';
import { getComponentSize } from '../component-size';
import { terrainHeightAt } from '../../simulation/terrain';
import { CYL_SEGMENTS, type Part3D, type Sign3D, type Vec3 } from './types';

/** How far up the wall a plaque hangs. */
const UP_THE_WALL = 2 / 3;
/** A plaque's width (m), and the most of its wall and of the room's height it takes. */
const PLAQUE_WIDTH = 1.8, WALL_SHARE = 1 / 3, HEIGHT_SHARE = 1 / 5;
/** Height over width, with one line and with two. */
const ONE_LINE = 0.26, TWO_LINES = 0.4;
/** A plaque's thickness (m). */
const PLAQUE_THICK = 0.03;
/** Clear space wanted round a plaque and in front of it (m). */
const ROUND = 0.15, IN_FRONT = 0.4;

interface Box { min: Vec3; max: Vec3 }

/** What a plaque could be stuck on or hidden behind: the boxes round everything but the buildings. */
function obstacles(plant: PlantState, parts: Part3D[], boundsOf: (parts: Part3D[]) => Box): Box[] {
  const out: Box[] = [];
  for (const p of parts) {
    if (p.building || p.shape === 'surface' || plant.components.get(p.componentId ?? '')?.type === 'building') continue;
    // A pipe run leg by leg: the box round the whole of one can fill a room
    if (p.shape === 'tube') for (let i = 1; i < p.path.length; i++) out.push(boundsOf([{ ...p, path: [p.path[i - 1], p.path[i]] }]));
    else out.push(boundsOf([p]));
  }
  return out;
}

export function buildingPlaques(plant: PlantState, parts: Part3D[], boundsOf: (parts: Part3D[]) => Box): Sign3D[] {
  const rooms = new Map<string, Part3D[]>();
  for (const p of parts) {
    if (!p.building || p.solid || !p.componentId) continue;
    const list = rooms.get(p.componentId);
    if (list) list.push(p); else rooms.set(p.componentId, [p]);
  }
  const signs: Sign3D[] = [];
  if (rooms.size === 0) return signs;
  const inTheWay = obstacles(plant, parts, boundsOf);
  for (const [id, walls] of rooms) {
    const c = plant.components.get(id)!;
    const ground = plant.terrain ? terrainHeightAt(plant.terrain, c.position) : 0;
    walls.forEach((w, i) => {
      const box = boundsOf([w]), tall = box.max.z - box.min.z;
      const lines = [c.label || id];
      if (walls.length > 1) lines.push(`Room ${i + 1} of ${walls.length} · floor at ${(box.min.z - ground).toFixed(1)} m`);
      const z = box.min.z + UP_THE_WALL * tall;
      const ratio = lines.length > 1 ? TWO_LINES : ONE_LINE;
      const mid = { x: (box.min.x + box.max.x) / 2, y: (box.min.y + box.max.y) / 2 };
      const wall = (w.shape === 'box' || w.shape === 'cylinder') && w.wall || 0;
      const round = w.shape === 'cylinder';
      ([['E', 1, 0], ['N', 0, 1], ['W', -1, 0], ['S', 0, -1]] as const).forEach(([side, ox, oy]) => {
        const reach = (ox ? box.max.x - box.min.x : box.max.y - box.min.y) / 2 - wall;
        const half = round ? reach : (ox ? box.max.y - box.min.y : box.max.x - box.min.x) / 2 - wall;
        const width = Math.min(PLAQUE_WIDTH, 2 * half * WALL_SHARE, tall * HEIGHT_SHARE / ratio), height = width * ratio;
        if (!(width > 0)) return;
        const at = (shift: number): Pick<Sign3D, 'center' | 'facing' | 'depth'> => {
          // On a round wall the board's edges touch it and its middle stands off.
          // (Drawn with flat sides, the wall comes in as near as the middle of one)
          const a = round ? shift / reach : 0, u = { x: ox * Math.cos(a) - oy * Math.sin(a), y: oy * Math.cos(a) + ox * Math.sin(a) };
          const out = (round ? Math.sqrt((reach * Math.cos(Math.PI / CYL_SEGMENTS)) ** 2 - width * width / 4) : reach) - PLAQUE_THICK, along = round ? 0 : shift;
          return { center: { x: mid.x + u.x * out - oy * along, y: mid.y + u.y * out + ox * along, z }, facing: { x: -u.x, y: -u.y }, depth: reach - out };
        };
        const clear = ({ center: q, facing: f }: ReturnType<typeof at>): boolean => {
          const ex = Math.abs(f.y) * (width / 2 + ROUND), ey = Math.abs(f.x) * (width / 2 + ROUND), ez = height / 2 + ROUND;
          const x = [q.x, q.x + f.x * IN_FRONT], y = [q.y, q.y + f.y * IN_FRONT];
          return !inTheWay.some(b => b.max.x > Math.min(...x) - ex && b.min.x < Math.max(...x) + ex
            && b.max.y > Math.min(...y) - ey && b.min.y < Math.max(...y) + ey && b.max.z > z - ez && b.min.z < z + ez);
        };
        // In the middle of the wall, or the nearest place to it that nothing runs through
        const shifts = [0];
        const most = round ? reach * Math.PI / 5 : half - width / 2 - ROUND;
        for (let s = width; s < most; s += width / 2) shifts.push(s, -s);
        const place = at(shifts.find(s => clear(at(s))) ?? 0);
        signs.push({ id: `${w.id}:plaque${side}`, part: w.id, kind: 'plaque', ...place, width, height, lines });
      });
    });
  }
  return signs;
}

/**
 * The three screens on a controller's desk and the nameplate on its front,
 * set on what equipment.ts draws for it (the desk faces south). `base` is the
 * height it stands at.
 */
export function controllerSigns(c: ControllerComponent, base: number): Sign3D[] {
  const { width: w, height: h } = getComponentSize(c), depth = Math.min(w, h);
  const at = (x: number, y: number, z: number): Vec3 => ({ x: c.position.x + (x - 0.5) * w, y: c.position.y + (y - 0.5) * depth, z: base + z * h });
  const facing = { x: 0, y: -1 }, thick = 0.006, part = `${c.id}:cabinet`;
  const screens = ([0, 1, 2] as const).map((k): Sign3D => {
    const p = at([0.2, 0.5, 0.8][k], 0.28, 0.455);
    return { id: `${c.id}:screen${k}`, part, kind: 'screen', facing, depth: thick, center: { ...p, y: p.y - thick },
      width: 0.238 * w, height: 0.158 * h, shows: { controllerId: c.id, screen: k } };
  });
  const plate = at(0.5, 0.06, 0.19);
  return [...screens, { id: `${c.id}:nameplate`, part, kind: 'plaque', facing, depth: thick, center: { ...plate, y: plate.y - thick },
    width: 0.4 * w, height: 0.11 * h, lines: [controllerTitleLines(c).join(' ')] }];
}
