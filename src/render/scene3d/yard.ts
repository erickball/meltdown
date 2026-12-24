/**
 * The supply yard for the 3D scene model: a steel shed, cut away like any
 * other shell, and in it what the stock list says is left - so many sticks
 * of pipe, and each pump and valve as the machine it is. Pure - no DOM, no
 * three.js.
 *
 * As in the other views one stick of pipe is PIPE_METRES_PER_STICK metres of
 * stock, and a yard with more than there is room to draw fills up and stops:
 * the numbers on the panel are the exact ones. The piles go down as the
 * player builds, so buildScene3D has to run again when they do (stockKey).
 */
import type { StockLine, ValveComponent, WarehouseComponent } from '../../types';
import { PIPE_METRES_PER_STICK, stockedLines } from '../../game/stock';
import { getPipeSpecById, getPresetById, pumpBoreForFlow } from '../../construction/component-presets';
import * as equipment from './equipment';
import type { Part3D, Solid3D, Vec3 } from './types';

const NORTH: Vec3 = { x: 0, y: 1, z: 0 };
const EAST: Vec3 = { x: 1, y: 0, z: 0 };
const WEST: Vec3 = { x: -1, y: 0, z: 0 };

const WALL_M = 0.12, FLOOR_M = 0.15;
/** Bore of a stick when the yard names no line size (m). */
const PLAIN_PIPE_BORE = 0.3;
/** Clear way left between the pipe and the equipment, and round the walls (m). */
const AISLE = 0.5;

/** What of the stock the drawing shows: when this changes the yard is drawn anew. */
export function stockKey(wh: WarehouseComponent): string {
  return [sticksOf(wh), wh.stock.pipeSpec ?? '', ...stockedLines(wh.stock).map(l => `${l.type}:${l.design ?? ''}:${l.count}`)].join('/');
}

function sticksOf(wh: WarehouseComponent): number {
  return Math.ceil(Math.max(0, wh.stock.pipeMeters) / PIPE_METRES_PER_STICK);
}

/** `o` is the middle of the shed on the ground; `H` its height. */
export function supplyYard(wh: WarehouseComponent, o: Vec3, w: number, depth: number, H: number): Part3D[] {
  const id = wh.id;
  const parts: Part3D[] = [];
  const own = { componentId: id };
  const wallTop = o.z + H - WALL_M;
  parts.push(
    { ...own, id: `${id}:floor`, material: 'concrete', shape: 'box', center: { ...o, z: o.z + FLOOR_M / 2 }, size: { x: w + 0.6, y: depth + 0.6, z: FLOOR_M } },
    { ...own, id: `${id}:shed`, material: 'sheeting', shape: 'box', wall: WALL_M, openBase: true, cutaway: true, building: true,
      joint: { below: WALL_M, above: WALL_M },
      center: { ...o, z: (o.z + FLOOR_M + wallTop) / 2 }, size: { x: w, y: depth, z: wallTop - o.z - FLOOR_M } },
    { ...own, id: `${id}:roof`, material: 'sheeting', shape: 'box', solid: true, cutaway: true, building: true, joint: { below: WALL_M },
      center: { ...o, z: wallTop + WALL_M / 2 }, size: { x: w, y: depth, z: WALL_M } },
  );
  const z = o.z + FLOOR_M;
  // Inside the walls, less a way round
  const x0 = o.x - w / 2 + WALL_M + AISLE / 2, x1 = o.x + w / 2 - WALL_M - AISLE / 2;
  const y0 = o.y - depth / 2 + WALL_M + AISLE / 2, y1 = o.y + depth / 2 - WALL_M - AISLE / 2;
  if (!(x1 - x0 > 1) || !(y1 - y0 > 1)) return parts;   // a shed too small to put anything in
  const roomH = H - FLOOR_M - WALL_M - 0.4;
  const pipeTo = x0 + 0.5 * (x1 - x0);
  parts.push(...pipeRack(wh, x0, pipeTo, y0, y1, z, roomH), ...equipmentRows(wh, pipeTo + AISLE, x1, y0, y1, z));
  return parts;
}

/** Sticks of pipe lying north-south between stakes, on timbers. */
function pipeRack(wh: WarehouseComponent, x0: number, x1: number, y0: number, y1: number, z: number, room: number): Part3D[] {
  const spec = wh.stock.pipeSpec ? getPipeSpecById(wh.stock.pipeSpec) : null;
  if (wh.stock.pipeSpec && !spec) throw new Error(`[scene3d] ${wh.id}: no pipe spec '${wh.stock.pipeSpec}'`);
  const bore = spec?.diameter ?? PLAIN_PIPE_BORE, r = 0.54 * bore, pitch = 2.04 * r;
  const timber = 0.12, stake = 0.1;
  const most = Math.floor((x1 - x0 - 2 * stake) / pitch);
  const layersMost = Math.floor((room - timber) / pitch);
  const n = Math.min(sticksOf(wh), Math.max(0, most * layersMost));
  // As wide as it needs to be to stand about half as high as wide, and never higher than the room
  const cols = Math.min(most, Math.max(6, Math.ceil(Math.sqrt(2 * sticksOf(wh))), Math.ceil(n / Math.max(1, layersMost))));
  if (!(cols >= 1)) return [];
  const width = cols * pitch, xs = (x0 + x1) / 2 - width / 2, L = y1 - y0;
  const pipe: Solid3D[] = [], bores: Solid3D[] = [], wood: Solid3D[] = [], steel: Solid3D[] = [];
  for (let i = 0; i < n; i++) {
    const layer = Math.floor(i / cols);
    // Every stick lies a little out of line with the next, as they do
    const slide = 0.12 * (((i * 7) % 5) / 4 - 0.5);
    const base = { x: xs + (i % cols + 0.5) * pitch, y: y0 + 0.1 + slide, z: z + timber + r + layer * pitch };
    pipe.push({ kind: 'cylinder', base, axis: NORTH, length: L - 0.2, radius: r, sides: 20 });
    for (const end of [-0.006, L - 0.2 - 0.014]) bores.push({ kind: 'cylinder', base: { ...base, y: base.y + end }, axis: NORTH, length: 0.02, radius: bore / 2, sides: 20 });
  }
  const stakes = Math.max(0.9, timber + Math.ceil(n / cols) * pitch + 0.15);
  for (const f of [0.12, 0.5, 0.88]) {
    const y = y0 + f * L;
    wood.push({ kind: 'box', center: { x: xs + width / 2, y, z: z + timber / 2 }, size: { x: width + 2 * stake, y: 0.15, z: timber } });
    for (const x of [xs - stake / 2, xs + width + stake / 2]) {
      steel.push({ kind: 'box', center: { x, y, z: z + stakes / 2 }, size: { x: 0.8 * stake, y: 0.1, z: stakes } });
    }
  }
  const own = { componentId: wh.id, shape: 'solids' as const };
  const parts: Part3D[] = [
    { ...own, id: `${wh.id}:timbers`, material: 'structure', solids: wood },
    { ...own, id: `${wh.id}:stakes`, material: 'machinery', solids: steel },
  ];
  if (n > 0) {
    parts.push({ ...own, id: `${wh.id}:pipe`, material: 'steel', solids: pipe }, { ...own, id: `${wh.id}:bores`, material: 'dark', solids: bores });
  }
  return parts;
}

interface Item { across: number; parts: (id: string, foot: Vec3) => Part3D[] }

/** One of a stock line, as it would look built - or, for what is too big or has no design to size it, a crate. */
function itemOf(line: StockLine): Item {
  const preset = line.design ? getPresetById(line.design) : null;
  if (line.design && !preset) throw new Error(`[scene3d] stock line '${line.type}' names an unknown design '${line.design}'`);
  const props = (preset?.properties ?? {}) as Record<string, unknown>;
  if (line.type === 'pump' && typeof props.ratedFlow === 'number') {
    const s = 1.3 * pumpBoreForFlow(props.ratedFlow);   // as addComponent scales one that is built
    if (s < 1.2) return { across: 1.5 * s, parts: (id, foot) => equipment.pump(id, { ...foot, z: foot.z + 1.1 * s }, s, undefined, true).map(p => p.part) };
  }
  if (line.type === 'valve' && typeof props.diameter === 'number' && props.diameter < 0.8) {
    const d = props.diameter, r = 0.55 * d;
    const valveType = preset!.type === 'check-valve' ? 'check' : preset!.type === 'relief-valve' ? 'relief'
      : preset!.type === 'porv' ? 'porv' : (props.type as ValveComponent['valveType'] | undefined) ?? 'gate';
    return { across: 2.4 * d, parts: (id, foot) => equipment.valve({ id, type: 'valve', valveType, diameter: d } as ValveComponent,
      { ...foot, z: foot.z + 0.72 * d }, d, [{ dir: EAST, radius: r }, { dir: WEST, radius: r }], undefined).map(p => p.part) };
  }
  return { across: 1.1, parts: (id, foot) => crate(id, foot, 1) };
}

/** A timber case `a` metres each way. */
function crate(id: string, foot: Vec3, a: number): Part3D[] {
  const solids: Solid3D[] = [{ kind: 'box', center: { ...foot, z: foot.z + a / 2 }, size: { x: 0.94 * a, y: 0.94 * a, z: 0.96 * a } }];
  for (const s of [-1, 1]) for (const z of [0.06, 0.5, 0.94]) {
    solids.push({ kind: 'box', center: { x: foot.x, y: foot.y + s * 0.48 * a, z: foot.z + z * a }, size: { x: a, y: 0.04 * a, z: 0.1 * a } },
      { kind: 'box', center: { x: foot.x + s * 0.48 * a, y: foot.y, z: foot.z + z * a }, size: { x: 0.04 * a, y: 0.92 * a, z: 0.1 * a } });
  }
  return [{ id: `${id}:crate`, componentId: id, material: 'structure', shape: 'solids', solids }];
}

/** The machines on pallets, line by line from the back (north) wall forward. */
function equipmentRows(wh: WarehouseComponent, x0: number, x1: number, y0: number, y1: number, z: number): Part3D[] {
  const out: Part3D[] = [], pallets: Solid3D[] = [], deck = 0.14, gap = 0.35;
  let x = x0, y = y1, rowDepth = 0, k = 0;
  for (const line of stockedLines(wh.stock)) {
    const item = itemOf(line), a = Math.max(0.9, item.across + 0.2);
    // Each line starts a row of its own, so the kinds stand apart
    if (x > x0) { x = x0; y -= rowDepth + gap; rowDepth = 0; }
    for (let i = 0; i < line.count; i++) {
      if (x + a > x1) { x = x0; y -= rowDepth + gap; rowDepth = 0; }
      if (x + a > x1 || y - a < y0) break;   // no more room: the panel has the count
      const at = { x: x + a / 2, y: y - a / 2 };
      for (const s of [-0.4, 0, 0.4]) pallets.push({ kind: 'box', center: { x: at.x + s * a, y: at.y, z: z + 0.05 }, size: { x: 0.1, y: a, z: 0.1 } });
      pallets.push({ kind: 'box', center: { ...at, z: z + 0.12 }, size: { x: a, y: a, z: 0.04 } });
      // The parts belong to the yard: clicking one selects it
      for (const p of item.parts(`${wh.id}:stock${k++}`, { ...at, z: z + deck })) out.push({ ...p, componentId: wh.id });
      x += a + gap;
      rowDepth = Math.max(rowDepth, a);
    }
  }
  if (pallets.length > 0) out.push({ id: `${wh.id}:pallets`, componentId: wh.id, material: 'structure', shape: 'solids', solids: pallets });
  return out;
}
