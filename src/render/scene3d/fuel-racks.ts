/**
 * A spent fuel pool's racks for the 3D scene model: the stored assemblies
 * one by one, and the frame that holds them. Pure - no DOM, no three.js.
 *
 * How many assemblies, how many rods in each, the rods' diameter and length
 * and the height they stand at are the pool's own. The rest is a drawing of
 * a PWR assembly: rod spacing, spacer grids, end fittings. Two liberties:
 *  - the rack is an open frame. Real cells are boxes with solid walls, which
 *    would hide every rod in them;
 *  - the assemblies are spread over the share of the floor the other views
 *    draw racks on, not at a rack maker's cell size, which the pool has none of.
 */
import type { PoolComponent } from '../../types';
import { RACK_SECTIONS } from '../../simulation/rack-sections';
import type { Solid3D, SolidsPart, Vec3 } from './types';

/** Share of the pool's inside width the racks cover (as the 2.5D and grid views draw them). */
export const RACKS_WIDE = 0.8;
/** Rod spacing over rod diameter: 12.6 mm for a 9.5 mm rod in a 17x17 assembly. */
const ROD_PITCH = 1.326;
/** Of a 17x17 assembly's 289 places 264 hold rods; the others are guide tubes. */
const RODS_PER_PLACE = 264 / 289;
/** An assembly fills at most this share of its cell, however many the pool is said to hold. */
const CELL_FILLED = 0.88;
/** Shares of the assembly's height taken by its bottom and top fittings, and by one spacer grid. */
const FOOT = 0.03, HEAD = 0.05, SPACER = 0.012;
const SPACERS = 8;

export function fuelRacks(p: PoolComponent, floor: Vec3, inner: number): SolidsPart[] {
  const n = p.assemblyCount, H = p.rackHeight, d = p.rodDiameter / 1000;
  if (!(n >= 0) || !(H > 0) || !(d > 0) || !(p.rodsPerAssembly > 0)) {
    throw new Error(`[scene3d] ${p.id}: racks of ${n} assemblies, ${p.rodsPerAssembly} rods of ${d} m, ${H} m high`);
  }
  if (n === 0) return [];
  const side = Math.ceil(Math.sqrt(n));
  const cell = RACKS_WIDE * inner / side;
  const across = Math.max(1, Math.round(Math.sqrt(p.rodsPerAssembly / RODS_PER_PLACE)));
  const width = Math.min(across * ROD_PITCH * d, CELL_FILLED * cell);
  const x0 = floor.x - RACKS_WIDE * inner / 2, y0 = floor.y - RACKS_WIDE * inner / 2;
  const z0 = floor.z + p.rackBottomElevation, z1 = z0 + H;

  const block = (x: number, y: number, dx: number, dy: number, lo: number, hi: number): Solid3D =>
    ({ kind: 'box', center: { x, y, z: (lo + hi) / 2 }, size: { x: dx, y: dy, z: hi - lo } });

  // The rods are cut where the simulation cuts them, so each length glows on its own
  const rods: Solid3D[][] = Array.from({ length: RACK_SECTIONS }, () => []);
  const cut = (i: number): number => i === 0 ? rodsFrom : i === RACK_SECTIONS ? rodsTo : z0 + i / RACK_SECTIONS * H;
  // ...and so is the steel round them, which is as hot as the rods beside it
  const steel = (): Solid3D[][] => Array.from({ length: RACK_SECTIONS }, () => []);
  const sectionAt = (z: number): number => Math.max(0, Math.min(RACK_SECTIONS - 1, Math.floor((z - z0) / H * RACK_SECTIONS)));
  const fittings = steel(), holes: Solid3D[] = [];
  const rodsFrom = z0 + FOOT * H, rodsTo = z1 - HEAD * H;
  const rim = 0.09 * width;
  for (let k = 0; k < n; k++) {
    const x = x0 + (k % side + 0.5) * cell, y = y0 + (Math.floor(k / side) + 0.5) * cell;
    rods.forEach((part, i) => part.push(block(x, y, width, width, cut(i), cut(i + 1))));
    fittings[0].push(block(x, y, 0.94 * width, 0.94 * width, z0, rodsFrom));
    for (let s = 0; s < SPACERS; s++) {
      const z = rodsFrom + (s + 0.5) / SPACERS * (rodsTo - rodsFrom);
      fittings[sectionAt(z)].push(block(x, y, 1.05 * width, 1.05 * width, z - SPACER * H / 2, z + SPACER * H / 2));
    }
    // The top fitting: a plate with a square rim standing on it, which is what a crane takes hold of
    const top = fittings[RACK_SECTIONS - 1], plate = rodsTo + 0.35 * HEAD * H;
    top.push(block(x, y, width, width, rodsTo, plate));
    for (const s of [-1, 1]) {
      top.push(block(x + s * (width - rim) / 2, y, rim, width, plate, z1));
      top.push(block(x, y + s * (width - rim) / 2, width - 2 * rim, rim, plate, z1));
    }
    // Flow holes in the plate
    for (const i of [-1, 1]) for (const j of [-1, 1]) {
      holes.push(block(x + 0.19 * i * width, y + 0.19 * j * width, 0.24 * width, 0.24 * width, plate - 0.01, plate + 0.004));
    }
  }

  // The frame: a post at every cell corner, straps along every cell line at three heights
  const rack = steel(), span = side * cell, gap = cell - width;
  const post = Math.min(0.04, 0.4 * gap), strap = 0.6 * post, high = 0.03 * H;
  for (let i = 0; i <= side; i++) {
    const at = i * cell;
    for (let j = 0; j <= side; j++) {
      rack.forEach((part, k) => part.push(block(x0 + at, y0 + j * cell, post, post,
        k === 0 ? floor.z : z0 + k / RACK_SECTIONS * H, k === RACK_SECTIONS - 1 ? z1 - 0.02 * H : z0 + (k + 1) / RACK_SECTIONS * H)));
    }
    for (const z of [z0, z0 + 0.48 * H, z1 - 0.055 * H]) {
      const part = rack[sectionAt(z + high / 2)];
      part.push(block(x0 + at, y0 + span / 2, strap, span, z, z + high));
      // (a hair lower one way than the other: faces in one plane flicker through each other)
      part.push(block(x0 + span / 2, y0 + at, span, strap, z - 0.004, z + high - 0.004));
    }
  }

  const live = (name: string, i: number) => ({
    id: `${p.id}:${name}:${i + 1}`, componentId: p.id, shape: 'solids' as const,
    color: { kind: 'fuel' as const, componentId: p.id, at: (i + 0.5) / RACK_SECTIONS },
  });
  const fuel = rods.map((solids, i): SolidsPart => ({
    ...live('fuel', i), material: 'fuel', solids,
    fill: {
      base: { x: x0, y: y0, z: z0 },
      fill: { kind: 'assemblies', pitch: width / across, diameter: width / across / ROD_PITCH, groupPitch: cell, across },
    },
  }));
  return [
    ...rack.map((solids, i): SolidsPart => ({ ...live('racks', i), material: 'steel', solids })),
    ...fuel,
    ...fittings.map((solids, i): SolidsPart => ({ ...live('fittings', i), material: 'steel', solids })),
    { id: `${p.id}:flowholes`, componentId: p.id, shape: 'solids', material: 'dark', solids: holes },
  ];
}
