/**
 * Pumps, valves and electrical equipment for the 3D scene model: what each
 * one is made of, as plain parts (see types.ts). Pure - no DOM, no three.js.
 *
 * Only the overall size comes from the plant (a pump's or valve's bore, a
 * cabinet's width and height). Everything inside that size is proportion: a
 * drawing of the kind of machine it is, not data. Nothing here is live - the
 * scene is built from the design, so a running pump and a stopped one look
 * the same.
 *
 * `body` parts are the ones pipes land on. They stay few and plain
 * (cylinders), and carry the live fluid colour; the detail hung round them
 * shows bare metal.
 */
import type {
  ValveComponent, TurbineDrivenPumpComponent, SwitchyardComponent, PlantComponent, RecombinerComponent,
} from '../../types';
import { CATALYST_BOTTOM, CATALYST_HEIGHT, RECOMBINER_DEPTH, recombinerBank } from '../../recombiner-geometry';
import type { ColorSource3D, CylinderPart, Material3D, Part3D, Solid3D, Vec3 } from './types';

export interface Piece { part: Part3D; body: boolean }

const UP: Vec3 = { x: 0, y: 0, z: 1 };
const DOWN: Vec3 = { x: 0, y: 0, z: -1 };
const EAST: Vec3 = { x: 1, y: 0, z: 0 };

const along = (p: Vec3, d: Vec3, t: number): Vec3 => ({ x: p.x + d.x * t, y: p.y + d.y * t, z: p.z + d.z * t });
/** Two unit vectors square to `a` and to each other; the second one is up when `a` lies flat. */
function across(a: Vec3): [Vec3, Vec3] {
  if (Math.abs(a.x) < 1e-9 && Math.abs(a.y) < 1e-9) return [EAST, { x: 0, y: 1, z: 0 }];
  const n = Math.hypot(a.x, a.y);
  const u = { x: -a.y / n, y: a.x / n, z: 0 };
  return [u, { x: a.y * u.z - a.z * u.y, y: a.z * u.x - a.x * u.z, z: a.x * u.y - a.y * u.x }];
}

/** How far a condenser's water boxes stand out past each side of its shell, as a share of the shell's depth. */
export const WATER_BOX = 0.13;
/** Where the tubes are, as shares of the shell's height: over the hotwell, under the steam's way in. */
const TUBES_FROM = 0.27, TUBES_TO = 0.78;
/** About how many of its tubes are drawn: tens of thousands at true size are a grey blur. */
const CONDENSER_TUBES_DRAWN = 600;

/**
 * What goes with a surface condenser's shell (the shell itself, `size` from
 * the corner `o`, is the caller's): two bundles of cooling-water tubes lying
 * across it, a water box closing each end of them with its cooling-water
 * pipes down into the ground, and the piers it stands on.
 */
export function condenser(c: { id: string; tubeCount?: number }, o: Vec3, size: Vec3, ground: number): Piece[] {
  const kit = new Kit(c.id);
  const zs = o.z + TUBES_FROM * size.z, ze = o.z + TUBES_TO * size.z;
  const bundle = 0.4 * size.x;
  const n = Math.min(CONDENSER_TUBES_DRAWN, c.tubeCount ?? CONDENSER_TUBES_DRAWN);
  const pitch = Math.sqrt(2 * bundle * (ze - zs) / n);
  const tubes: Solid3D[] = [];
  const rows = Math.max(1, Math.floor((ze - zs) / pitch)), cols = Math.max(1, Math.floor(bundle / pitch));
  for (const mid of [0.27, 0.73]) {
    for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
      const x = o.x + mid * size.x + (i - (cols - 1) / 2 + (j % 2 ? 0.25 : -0.25)) * pitch;
      tubes.push({ kind: 'cylinder', base: { x, y: o.y + 0.03 * size.y, z: zs + (j + 0.5) * pitch }, axis: { x: 0, y: 1, z: 0 },
        length: 0.94 * size.y, radius: 0.33 * pitch, sides: 8 });
    }
  }
  kit.solids('tubes', 'steel', tubes);
  const centre = { x: o.x + size.x / 2, y: o.y + size.y / 2 };
  const deep = WATER_BOX * size.y, pipe = 0.07 * size.x;
  const cooling: Solid3D[] = [];
  for (const side of [-1, 1]) {
    // (off the shell by a hair: two faces in one plane flicker through each other)
    const y = centre.y + side * ((size.y + deep) / 2 + 0.02);
    // Cut with the shell: from this side it is what stands in front
    kit.pieces.push({ body: false, part: {
      id: `${c.id}:waterbox${side < 0 ? 'S' : 'N'}`, componentId: c.id, material: 'machinery', shape: 'box', wall: 0.06, cutaway: true, cutawayCentre: centre,
      center: { x: centre.x, y, z: (zs + ze) / 2 }, size: { x: 0.92 * size.x, y: deep, z: ze - zs + 0.06 * size.z },
    } as Part3D });
    for (const at of [0.27, 0.73]) {
      const top = zs, foot = ground - 0.5;
      if (top > foot) cooling.push({ kind: 'cylinder', base: { x: o.x + at * size.x, y, z: foot }, axis: UP, length: top - foot, radius: Math.min(pipe, 0.48 * deep) });
    }
  }
  kit.solids('cooling', 'machinery', cooling);
  if (o.z > ground + 0.05) {
    // (short of the shell's floor by a hair, for the same reason as the water boxes)
    const top = o.z - 0.02;
    const w = 0.12 * size.x, d = 0.16 * size.y, piers: Solid3D[] = [];
    for (const px of [0.1, 0.5, 0.9]) for (const py of [0.12, 0.88]) {
      piers.push({ kind: 'box', center: { x: o.x + px * size.x, y: o.y + py * size.y, z: (top + ground) / 2 }, size: { x: w, y: d, z: top - ground } });
    }
    kit.solids('piers', 'concrete', piers);
  }
  return kit.pieces;
}

/** The parts of one component, gathered as they are described. */
class Kit {
  readonly pieces: Piece[] = [];
  constructor(readonly id: string) {}

  /** A plain cylinder of its own: a body the pipes land on, or something in a live colour. */
  cylinder(name: string, material: Material3D, base: Vec3, axis: Vec3, length: number, radius: number,
           o: { radiusEnd?: number; dome?: 'both'; color?: ColorSource3D; body?: boolean } = {}): void {
    const part: CylinderPart = { id: `${this.id}:${name}`, componentId: this.id, material, shape: 'cylinder', base, axis, length, radius };
    if (o.radiusEnd !== undefined) part.radiusEnd = o.radiusEnd;
    if (o.dome) { part.capBase = 'dome'; part.capEnd = 'dome'; }
    if (o.color) part.color = o.color;
    this.pieces.push({ part, body: !!o.body });
  }

  solids(name: string, material: Material3D, solids: Solid3D[], color?: ColorSource3D): void {
    this.pieces.push({
      part: { id: `${this.id}:${name}`, componentId: this.id, material, shape: 'solids', solids, ...(color ? { color } : {}) },
      body: false,
    });
  }
}

/** Solids about a vertical line, in units of `s` metres, heights from the point `o`. */
function upright(o: Vec3, s: number) {
  const at = (x: number, y: number, z: number): Vec3 => ({ x: o.x + x * s, y: o.y + y * s, z: o.z + z * s });
  return {
    at,
    disc: (z0: number, z1: number, r: number, rEnd = r, x = 0, y = 0): Solid3D =>
      ({ kind: 'cylinder', base: at(x, y, z0), axis: UP, length: (z1 - z0) * s, radius: r * s, radiusEnd: rEnd * s }),
    /** A box by its middle in plan, its plan size and its two heights. */
    box: (x: number, y: number, z0: number, z1: number, dx: number, dy: number): Solid3D =>
      ({ kind: 'box', center: at(x, y, (z0 + z1) / 2), size: { x: dx * s, y: dy * s, z: (z1 - z0) * s } }),
    /** `n` bolts on a circle. */
    bolts: (n: number, circle: number, z0: number, z1: number, r: number): Solid3D[] =>
      Array.from({ length: n }, (_, i) => {
        const a = (i + 0.5) / n * 2 * Math.PI;
        return { kind: 'cylinder', base: at(circle * Math.cos(a), circle * Math.sin(a), z0), axis: UP, length: (z1 - z0) * s, radius: r * s, sides: 6 };
      }),
  };
}

/**
 * The bolted flange pair where a pipe of outer radius `r` meets a machine:
 * `p` is the nozzle, `dir` the way the pipe leaves.
 */
export function pipeFlange(id: string, componentId: string, p: Vec3, dir: Vec3, r: number): Piece {
  const t = 0.22 * r, R = 1.42 * r, gap = 0.05 * r;
  const [u, v] = across(dir);
  const n = 8;
  const solids: Solid3D[] = [
    // From a little behind the nozzle, so its face does not lie on the pipe's own end
    { kind: 'cylinder', base: along(p, dir, -0.06 * r), axis: dir, length: t + 0.06 * r, radius: R },
    { kind: 'cylinder', base: along(p, dir, t + gap), axis: dir, length: t, radius: R },
    ...Array.from({ length: n }, (_, i): Solid3D => {
      const a = (i + 0.5) / n * 2 * Math.PI, c = 1.22 * r * Math.cos(a), s = 1.22 * r * Math.sin(a);
      return {
        kind: 'cylinder', axis: dir, length: 2 * t + gap + 0.16 * r, radius: 0.09 * r, sides: 6,
        base: along(along(along(p, dir, -0.08 * r), u, c), v, s),
      };
    }),
  ];
  return { part: { id, componentId, material: 'steel', shape: 'solids', solids }, body: false };
}

// ---------------------------------------------------------------------------
// Pumps
// ---------------------------------------------------------------------------

/**
 * A vertical pump: suction from below, a spiral casing, and a finned motor
 * on a stool over it. `mid` is the middle of the drawing's height and `s`
 * its scale (1.3 bores); the casing, suction and inlet are where the other
 * views draw them (components.ts renderPump), which is where the ports are.
 * `stands`: it has something under it for its legs to stand on.
 */
export function pump(id: string, mid: Vec3, s: number, color: ColorSource3D | undefined, stands: boolean): Piece[] {
  const k = new Kit(id);
  const u = upright(mid, s);
  k.cylinder('casing', 'steel', u.at(0, 0, -0.6), UP, 0.5 * s, 0.375 * s, { color, body: true });
  k.cylinder('suction', 'steel', u.at(0, 0, -0.95), UP, 0.35 * s, 0.14 * s, { radiusEnd: 0.375 * s, color, body: true });
  k.cylinder('inlet', 'steel', u.at(0, 0, -1.25), UP, 0.3 * s, 0.14 * s, { color, body: true });

  // The volute: a pipe wound once round the casing, widening as it goes, and
  // the end it stops at
  const turn = 0.32, tube = 0.1, tubeEnd = 0.185, vz = -0.33;
  k.solids('volute', 'steel', [
    { kind: 'ring', center: u.at(0, 0, vz), axis: UP, radius: turn * s, tube: tube * s, tubeEnd: tubeEnd * s },
    { kind: 'cylinder', base: u.at(turn, -0.02, vz), axis: { x: 0, y: 1, z: 0 }, length: 0.02 * s, radius: tubeEnd * s },
  ], color);

  // Casing cover with its studs, and the flange on the suction
  k.solids('cover', 'machinery', [
    u.disc(-0.12, -0.04, 0.44), u.disc(-0.04, 0.02, 0.32, 0.2),
    u.disc(-0.975, -0.935, 0.215), u.disc(-0.925, -0.885, 0.215),
  ]);
  const shaft = [u.disc(0, 0.16, 0.055), u.disc(0.05, 0.12, 0.1)];
  k.solids('studs', 'steel', [...u.bolts(16, 0.4, -0.15, 0.005, 0.018), ...u.bolts(8, 0.18, -0.99, -0.87, 0.014), ...shaft]);

  // Motor stool (open, the coupling showing between its legs), motor frame, end bells and fan cowl
  const stool = [0, 1, 2, 3].map(i => {
    const a = (i + 0.5) * Math.PI / 2;
    return u.box(0.2 * Math.cos(a), 0.2 * Math.sin(a), -0.03, 0.16, 0.06, 0.06);
  });
  k.solids('motor', 'electrical', [
    ...stool, u.disc(0.15, 0.19, 0.3), u.disc(0.19, 0.86, 0.225),
    { kind: 'blades', base: u.at(0, 0, 0.52), axis: UP, innerRadius: 0.22 * s, outerRadius: 0.28 * s, chord: 0.56 * s, thickness: 0.014 * s, stagger: 0, count: 40 },
    u.disc(0.82, 0.88, 0.285), u.disc(0.9, 1.0, 0.27, 0.2), u.disc(0.88, 0.9, 0.2),
    u.box(0, -0.32, 0.36, 0.6, 0.2, 0.14),
  ]);
  if (stands) {
    k.solids('legs', 'machinery', [0, 1, 2, 3].flatMap(i => {
      const a = (i + 0.5) * Math.PI / 2, x = 0.47 * Math.cos(a), y = 0.47 * Math.sin(a);
      return [u.box(x, y, -1.1, -0.1, 0.07, 0.07), u.box(x, y, -1.1, -1.06, 0.17, 0.17)];
    }));
  }
  return k.pieces;
}

/** An electromagnetic pump: a duct up through a stack of coils and the iron that carries their field, and out at the side where a pump's nozzle is. */
export function electromagneticPump(id: string, mid: Vec3, s: number, color: ColorSource3D | undefined, stands: boolean, out: number): Piece[] {
  const k = new Kit(id);
  const u = upright(mid, s);
  k.cylinder('duct', 'steel', u.at(0, 0, -1.25), UP, 2.3 * s, 0.14 * s, { color, body: true });
  k.cylinder('elbow', 'steel', u.at(0, 0, -0.33), { x: out, y: 0, z: 0 }, 0.62 * s, 0.11 * s, { color, body: true });
  // (the coils stop short of the outlet, one stack under it and one over)
  const coils = [-0.86, -0.7, -0.54, -0.06, 0.1, 0.26, 0.42, 0.58, 0.74];
  k.solids('coils', 'electrical', coils.map(z => u.disc(z - 0.055, z + 0.055, 0.33)));
  k.solids('iron', 'machinery', [0, 1, 2, 3, 4, 5].flatMap(i => {
    const a = (i + 0.5) * Math.PI / 3, x = 0.37 * Math.cos(a), y = 0.37 * Math.sin(a);
    return [u.box(x, y, -0.95, -0.46, 0.1, 0.1), u.box(x, y, -0.14, 0.83, 0.1, 0.1)];
  }));
  k.solids('ends', 'machinery', [u.disc(-0.97, -0.93, 0.43), u.disc(-0.47, -0.43, 0.43), u.disc(-0.16, -0.12, 0.43), u.disc(0.81, 0.86, 0.43), u.disc(1.02, 1.07, 0.2)]);
  k.solids('box', 'electrical', [u.box(0, -0.42, 0.1, 0.5, 0.26, 0.14)]);
  if (stands) {
    k.solids('legs', 'machinery', [0, 1, 2, 3].map(i => {
      const a = (i + 0.5) * Math.PI / 2;
      return u.box(0.42 * Math.cos(a), 0.42 * Math.sin(a), -1.1, -0.93, 0.08, 0.08);
    }));
  }
  return k.pieces;
}

/** A turbine-driven pump on its skid: the steam end over the inlet 60% of the length, the pump on the other end of the shaft. */
export function turbineDrivenPump(t: TurbineDrivenPumpComponent, w: number, h: number, z0: number,
                                  steam: ColorSource3D, water: ColorSource3D): Piece[] {
  const k = new Kit(t.id);
  const dx = t.orientation !== 'right-left' ? 1 : -1;
  const dir: Vec3 = { x: dx, y: 0, z: 0 };
  const zs = z0 + h / 2, x0 = t.position.x - dx * w / 2;
  /** s metres along the shaft from the steam end, y across and z up from the shaft. */
  const at = (s: number, y = 0, z = 0): Vec3 => ({ x: x0 + dx * s, y: t.position.y + y, z: zs + z });
  const drum = (s0: number, s1: number, r: number, rEnd = r): Solid3D => ({ kind: 'cylinder', base: at(s0), axis: dir, length: s1 - s0, radius: r, radiusEnd: rEnd });
  const block = (s0: number, s1: number, y: number, dy: number, lo: number, hi: number): Solid3D =>
    ({ kind: 'box', center: at((s0 + s1) / 2, y, (lo + hi) / 2), size: { x: s1 - s0, y: dy, z: hi - lo } });

  k.cylinder('turbine', 'machinery', at(0), dir, 0.6 * w, 0.2 * h, { radiusEnd: 0.46 * h, color: steam, body: true });
  k.cylinder('pump', 'steel', at(0.7 * w), dir, 0.3 * w, 0.34 * h, { color: water, body: true });
  k.solids('trim', 'machinery', [
    drum(0.12 * w, 0.14 * w, 0.31 * h), drum(0.4 * w, 0.43 * w, 0.45 * h), drum(0.57 * w, 0.605 * w, 0.5 * h),
    drum(0.695 * w, 0.72 * w, 0.4 * h), drum(0.82 * w, 0.85 * w, 0.4 * h), drum(0.95 * w, 0.98 * w, 0.4 * h),
    // Skid and feet, down to the floor
    block(-0.02 * w, 1.02 * w, 0, 0.8 * h, -0.5 * h, -0.42 * h),
    ...[0.06, 0.48, 0.74, 0.92].map(f => block(f * w, (f + 0.05) * w, 0, 0.5 * h, -0.42 * h, -0.15 * h)),
  ]);
  k.solids('shaft', 'steel', [drum(0.6 * w, 0.7 * w, 0.07 * h), drum(0.63 * w, 0.67 * w, 0.14 * h)]);
  // Governor valve on the steam end: chest, spindle and servo
  const v = upright(at(0.2 * w), h);
  k.solids('governor', 'electrical', [v.disc(0.2, 0.42, 0.11), v.disc(0.42, 0.45, 0.15), v.disc(0.45, 0.58, 0.03), v.disc(0.58, 0.76, 0.1), v.box(0.16, 0, 0.58, 0.7, 0.14, 0.12)]);
  return k.pieces;
}

// ---------------------------------------------------------------------------
// Valves
// ---------------------------------------------------------------------------

/** A line on a valve: which way it leaves, and the pipe's outer radius. */
export interface ValveLine { dir: Vec3; radius: number }

/**
 * An inline valve: a rounded body with a neck out to each line, and the top
 * works that tell the types apart. `mid` is the middle of the valve's
 * nominal height (two bores), which is the line's centre; the top works
 * stand well above that height, as they do on a real valve - the other
 * views, which stack drawings by it, draw a stub of an actuator instead.
 * (Blowout panels are not valves of this kind: scene-model.ts draws them.)
 */
export function valve(v: ValveComponent, mid: Vec3, d: number, lines: ValveLine[], color: ColorSource3D | undefined): Piece[] {
  const k = new Kit(v.id);
  const u = upright(mid, d);
  const flow = lines[0].dir;
  const [side] = across(flow);
  /** A drum lying along `axis`, its middle `z` bores over the line's centre and `off` along the axis. */
  const lying = (axis: Vec3, z: number, off0: number, off1: number, r: number): Solid3D =>
    ({ kind: 'cylinder', base: along(u.at(0, 0, z), axis, off0 * d), axis, length: (off1 - off0) * d, radius: r * d });

  // Body: rounded, except a butterfly valve's, which is a short ring across the line
  if (v.valveType === 'butterfly') {
    k.cylinder('body', 'steel', along(mid, flow, -0.2 * d), flow, 0.4 * d, 0.8 * d, { color, body: true });
  } else {
    k.cylinder('body', 'steel', u.at(0, 0, -0.24), UP, 0.48 * d, 0.66 * d, { dome: 'both', color, body: true });
  }
  lines.forEach((l, i) => {
    // Out to the size of the pipe it meets, whichever way that is
    k.cylinder(`neck-${i + 1}`, 'steel', mid, l.dir, 0.95 * d, 0.55 * d, { radiusEnd: l.radius * 1.12, color, body: true });
  });

  const metal: Solid3D[] = [], works: Solid3D[] = [], bolts: Solid3D[] = [];
  const bonnet = (r: number, z: number) => {
    metal.push(u.disc(0.35, z, 0.7 * r), u.disc(z, z + 0.09, r), u.disc(z + 0.11, z + 0.2, r));
    bolts.push(...u.bolts(8, 0.84 * r, z - 0.04, z + 0.25, 0.045));
  };
  /** Two legs carrying an actuator over the bonnet, with the stem between them. */
  const yoke = (z0: number, z1: number) => {
    for (const s of [-1, 1]) {
      const c = along(u.at(0, 0, 0), side, s * 0.24 * d);
      metal.push({ kind: 'cylinder', base: { ...c, z: c.z + z0 * d }, axis: UP, length: (z1 - z0) * d, radius: 0.07 * d, sides: 10 });
    }
    metal.push(u.disc(z1, z1 + 0.07, 0.34));
    bolts.push(u.disc(z0 - 0.05, z1, 0.055));
  };
  const handwheel = (centre: Vec3, axis: Vec3, r: number) => {
    const [a, b] = across(axis);
    metal.push({ kind: 'ring', center: centre, axis, radius: r * d, tube: 0.045 * d });
    metal.push({ kind: 'cylinder', base: along(centre, axis, -0.07 * d), axis, length: 0.14 * d, radius: 0.09 * d, sides: 12 });
    for (const q of [a, b]) metal.push({ kind: 'cylinder', base: along(centre, q, -r * d), axis: q, length: 2 * r * d, radius: 0.03 * d, sides: 8 });
  };

  switch (v.valveType) {
    case 'gate': {
      // Motor-operated: gearbox on the yoke, motor lying across the line, handwheel opposite
      bonnet(0.52, 0.72);
      yoke(0.92, 1.45);
      works.push(u.disc(1.52, 1.98, 0.3), u.disc(1.98, 2.04, 0.22), lying(side, 1.74, 0.2, 0.95, 0.2), lying(side, 1.74, 0.95, 1.0, 0.23));
      bolts.push(u.disc(2.04, 2.4, 0.08));
      metal.push(lying(side, 1.74, -0.5, -0.2, 0.07));
      handwheel(along(u.at(0, 0, 1.74), side, -0.5 * d), side, 0.32);
      break;
    }
    case 'globe':
      // A control valve: air pushing on a diaphragm
      bonnet(0.48, 0.7);
      yoke(0.9, 1.4);
      works.push(u.disc(1.47, 1.66, 0.25, 0.66), u.disc(1.66, 1.74, 0.72), u.disc(1.74, 1.92, 0.66, 0.2), u.disc(1.92, 2.02, 0.08));
      break;
    case 'ball':
      // Quarter turn: a piston lying along the line, on a short stem
      metal.push(u.disc(0.4, 0.8, 0.2), u.disc(0.8, 0.88, 0.32));
      works.push(u.box(0, 0, 0.88, 1.22, 0.42, 0.42), lying(flow, 1.05, -0.8, 0.8, 0.17), lying(flow, 1.05, -0.86, -0.8, 0.2), lying(flow, 1.05, 0.8, 0.86, 0.2));
      break;
    case 'butterfly':
      metal.push(u.disc(0.7, 1.15, 0.14), u.disc(1.15, 1.22, 0.28), lying(side, 1.4, -0.75, -0.2, 0.05));
      works.push(u.disc(1.22, 1.58, 0.28));
      handwheel(along(u.at(0, 0, 1.4), side, -0.75 * d), side, 0.4);
      break;
    case 'check':
      // Nothing drives it: a bolted cover, and the ends of the pin its flap hangs on
      bonnet(0.56, 0.62);
      metal.push(lying(side, 0.3, -0.76, 0.76, 0.12));
      bolts.push(lying(side, 0.3, -0.82, 0.82, 0.07));
      break;
    case 'relief':
    case 'porv': {
      // A spring under a tall bonnet holds it shut; the lever on the cap lifts it by hand
      bonnet(0.5, 0.68);
      metal.push(u.disc(0.88, 1.75, 0.34, 0.27), u.disc(1.75, 1.82, 0.32));
      if (v.valveType === 'relief') {
        metal.push(u.disc(1.82, 2.08, 0.16), lying(side, 1.97, 0, 0.55, 0.05));
      } else {
        // Pilot operated: a solenoid on the side opens it on a signal
        works.push(u.disc(1.82, 2.3, 0.24), u.disc(2.3, 2.36, 0.28), lying(side, 1.3, 0.3, 0.95, 0.17));
      }
      break;
    }
    case 'blowout':
      throw new Error(`[scene3d] ${v.id}: a blowout panel has no valve body`);
  }
  k.solids('trim', 'machinery', metal);
  if (bolts.length > 0) k.solids('bolts', 'steel', bolts);
  if (works.length > 0) k.solids('actuator', 'electrical', works);
  return k.pieces;
}

// ---------------------------------------------------------------------------
// Electrical equipment
// ---------------------------------------------------------------------------

/** Boxes placed from one corner of a component's own box: x along its width, y from front to back, z up. */
function boxed(o: Vec3) {
  return (x0: number, x1: number, y0: number, y1: number, z0: number, z1: number): Solid3D => ({
    kind: 'box', center: { x: o.x + (x0 + x1) / 2, y: o.y + (y0 + y1) / 2, z: o.z + (z0 + z1) / 2 },
    size: { x: x1 - x0, y: y1 - y0, z: z1 - z0 },
  });
}

/** What a run of cabinets is made of, sorted by material. */
interface Cabinets { shell: Solid3D[]; metal: Solid3D[]; dark: Solid3D[] }

/**
 * A run of steel cabinets with doors on the front (and the back, where that
 * can be got at), `n` across: a plinth, two doors in each, a window and
 * vents in them, and handles.
 */
function cabinetRun(o: Vec3, w: number, depth: number, h: number, n: number, backDoors: boolean, out: Cabinets): void {
  const b = boxed(o);
  const base = 0.05 * h, bay = w / n, proud = 0.015 * h, gap = 0.04 * bay;
  out.dark.push(b(0.01 * w, 0.99 * w, 0.03 * depth, 0.97 * depth, 0, base));
  out.shell.push(b(0, w, 0, depth, base, h));
  for (const back of backDoors ? [false, true] : [false]) {
    // Depth measured out of the face the doors are on
    const f = (x0: number, x1: number, d0: number, d1: number, z0: number, z1: number) =>
      back ? b(x0, x1, depth + d0, depth + d1, z0, z1) : b(x0, x1, -d1, -d0, z0, z1);
    for (let i = 0; i < n; i++) {
      const x0 = i * bay + gap, x1 = (i + 1) * bay - gap, dw = x1 - x0;
      const split = 0.58 * h;
      out.shell.push(f(x0, x1, 0, proud, base + gap, split - gap / 2), f(x0, x1, 0, proud, split + gap / 2, h - gap));
      out.dark.push(f(x0 + 0.2 * dw, x1 - 0.2 * dw, proud, 1.3 * proud, 0.76 * h, 0.9 * h));
      for (let j = 0; j < 4; j++) {
        const z = base + 0.08 * h + j * 0.03 * h;
        out.dark.push(f(x0 + 0.2 * dw, x1 - 0.2 * dw, proud, 1.2 * proud, z, z + 0.012 * h));
      }
      for (const z of [0.36 * h, 0.64 * h]) out.metal.push(f(x1 - 0.14 * dw, x1 - 0.08 * dw, proud, 3 * proud, z, z + 0.09 * h));
    }
  }
}

function finishCabinets(k: Kit, c: Cabinets): void {
  k.solids('cabinet', 'electrical', c.shell);
  k.solids('handles', 'steel', c.metal);
  k.solids('windows', 'dark', c.dark);
}

/** A porcelain insulator from `p` along `axis`: a core with sheds, and a metal cap at each end. */
function insulator(p: Vec3, axis: Vec3, length: number, r: number, porcelain: Solid3D[], metal: Solid3D[]): void {
  const cap = 0.08 * length, n = Math.max(3, Math.round(length / (1.1 * r)));
  porcelain.push({ kind: 'cylinder', base: along(p, axis, cap), axis, length: length - 2 * cap, radius: 0.55 * r, sides: 14 });
  for (let i = 0; i < n; i++) {
    const t = cap + (i + 0.5) / n * (length - 2 * cap), dt = 0.35 * (length - 2 * cap) / n;
    porcelain.push({ kind: 'cylinder', base: along(p, axis, t - dt / 2), axis, length: dt, radius: r, radiusEnd: 0.6 * r, sides: 18 });
  }
  for (const t of [0, length - cap]) metal.push({ kind: 'cylinder', base: along(p, axis, t), axis, length: cap, radius: 0.5 * r, sides: 14 });
}

/** An oil-filled power transformer in a box w x depth x h standing at the corner `o`. */
function transformer(o: Vec3, w: number, depth: number, h: number, body: Solid3D[], metal: Solid3D[], porcelain: Solid3D[], dark: Solid3D[]): void {
  const b = boxed(o);
  const at = (x: number, y: number, z: number): Vec3 => ({ x: o.x + x, y: o.y + y, z: o.z + z });
  const top = 0.6 * h, x0 = 0.14 * w, x1 = 0.86 * w, y0 = 0.28 * depth, y1 = 0.72 * depth;
  body.push(b(x0, x1, y0, y1, 0.07 * h, top), b(x0 - 0.02 * w, x1 + 0.02 * w, y0 - 0.02 * depth, y1 + 0.02 * depth, top, top + 0.03 * h));
  metal.push(b(0.1 * w, 0.9 * w, 0.32 * depth, 0.4 * depth, 0, 0.07 * h), b(0.1 * w, 0.9 * w, 0.6 * depth, 0.68 * depth, 0, 0.07 * h));
  // Radiators: two banks of fins down each long side, hung on header pipes
  for (const bank of [0.18, 0.54]) {
    for (let i = 0; i < 9; i++) {
      const x = (bank + 0.28 * (i + 0.5) / 9) * w;
      body.push(b(x - 0.006 * w, x + 0.006 * w, 0.03 * depth, 0.22 * depth, 0.14 * h, 0.54 * h), b(x - 0.006 * w, x + 0.006 * w, 0.78 * depth, 0.97 * depth, 0.14 * h, 0.54 * h));
    }
    for (const y of [0.125, 0.875]) for (const z of [0.18, 0.5]) {
      metal.push({ kind: 'cylinder', base: at(bank * w, y * depth, z * h), axis: EAST, length: 0.28 * w, radius: 0.018 * h, sides: 12 });
      metal.push(b((bank + 0.12) * w, (bank + 0.16) * w, Math.min(y, 0.28 + (y > 0.5 ? 0.44 : 0)) * depth, Math.max(y, 0.28) * depth, (z - 0.015) * h, (z + 0.015) * h));
    }
  }
  // Oil conservator on its posts, over one end
  metal.push({ kind: 'cylinder', base: at(0.74 * w, 0.22 * depth, 0.82 * h), axis: { x: 0, y: 1, z: 0 }, length: 0.56 * depth, radius: 0.09 * h });
  for (const y of [0.32, 0.68]) metal.push(b(0.72 * w, 0.76 * w, (y - 0.02) * depth, (y + 0.02) * depth, top, 0.76 * h));
  // High-voltage bushings along the back, low-voltage ones along the front
  for (const x of [0.22, 0.4, 0.58]) {
    insulator(at(x * w, 0.6 * depth, top + 0.03 * h), UP, 0.35 * h, 0.045 * h, porcelain, metal);
    insulator(at(x * w, 0.38 * depth, top + 0.03 * h), UP, 0.17 * h, 0.032 * h, porcelain, metal);
  }
  // Control box on the end
  body.push(b(0.88 * w, 0.97 * w, 0.38 * depth, 0.62 * depth, 0.16 * h, 0.44 * h));
  dark.push(b(0.97 * w, 0.975 * w, 0.42 * depth, 0.58 * depth, 0.32 * h, 0.4 * h));
}

/**
 * A bank of recombiners about `o`, the middle of its foot: each a box open at
 * the bottom, with the catalyst's plates on edge in a slot across it, and a
 * grille on the front where the hot gas comes out, on legs from the floor.
 */
export function recombiners(c: RecombinerComponent, o: Vec3, floor: number, plates: ColorSource3D): Piece[] {
  const k = new Kit(c.id), bank = recombinerBank(c), w = bank.unitWidth, d = RECOMBINER_DEPTH, h = c.height;
  const wall = 0.01, top = CATALYST_BOTTOM + CATALYST_HEIGHT, n = Math.max(3, Math.round(w / 0.06));
  const box: Solid3D[] = [], catalyst: Solid3D[] = [], dark: Solid3D[] = [], legs: Solid3D[] = [];
  for (const at of bank.at) {
    const b = boxed({ x: o.x + at.x - w / 2, y: o.y + at.y - d / 2, z: o.z });
    box.push(b(0, wall, 0, d, 0, h), b(w - wall, w, 0, d, 0, h),
      b(wall, w - wall, 0, wall, top, h), b(wall, w - wall, d - wall, d, top, h), b(wall, w - wall, wall, d - wall, h - wall, h));
    if (o.z > floor) for (const x of [0, w - 0.04]) for (const y of [0, d - 0.04]) legs.push(b(x, x + 0.04, y, y + 0.04, floor - o.z, 0));
    for (let i = 0; i < n; i++) {
      const x = wall + (i + 0.5) / n * (w - 2 * wall);
      catalyst.push(b(x - 0.005, x + 0.005, 0.02, d - 0.02, CATALYST_BOTTOM, top));
    }
    for (let j = 0; j < 4; j++) dark.push(b(0.1 * w, 0.9 * w, -0.005, 0, h * (0.91 - 0.045 * j), h * (0.932 - 0.045 * j)));
  }
  k.solids('housings', 'steel', box);
  k.solids('catalyst', 'steel', catalyst, plates);
  k.solids('grilles', 'dark', dark);
  if (legs.length) k.solids('legs', 'structure', legs);
  return k.pieces;
}

/**
 * A piece of indoor electrical equipment filling a box w x depth x h, `o`
 * its south-west bottom corner. The front faces south.
 */
export function electrical(c: PlantComponent, o: Vec3, w: number, depth: number, h: number): Piece[] {
  const k = new Kit(c.id);
  const b = boxed(o);
  const at = (x: number, y: number, z: number): Vec3 => ({ x: o.x + x, y: o.y + y, z: o.z + z });
  const cab: Cabinets = { shell: [], metal: [], dark: [] };
  switch (c.type) {
    case 'bus': {
      // A switchgear lineup with its bus duct along the top
      cabinetRun(at(0, 0.06 * depth, 0), w, 0.88 * depth, 0.88 * h, Math.max(2, Math.round(w / 0.75)), true, cab);
      cab.shell.push(b(0, w, 0.36 * depth, 0.64 * depth, 0.88 * h, h));
      for (let i = 1; i < 6; i++) cab.metal.push(b(i / 6 * w - 0.02, i / 6 * w + 0.02, 0.34 * depth, 0.66 * depth, 0.88 * h, h));
      finishCabinets(k, cab);
      return k.pieces;
    }
    case 'breaker':
      cabinetRun(at(0, 0.04 * depth, 0), w, 0.92 * depth, h, 1, false, cab);
      finishCabinets(k, cab);
      return k.pieces;

    case 'controller': {
      // A row of instrument cabinets with a desk and its screens in front
      const y0 = 0.62 * depth;
      cabinetRun(at(0, y0, 0), w, 0.38 * depth, h, 3, false, cab);
      cab.shell.push(b(0.04 * w, 0.96 * w, 0.06 * depth, 0.36 * depth, 0, 0.3 * h));
      cab.metal.push(b(0, w, 0.02 * depth, 0.4 * depth, 0.3 * h, 0.325 * h));
      for (const x of [0.2, 0.5, 0.8]) {
        cab.metal.push(b((x - 0.015) * w, (x + 0.015) * w, 0.31 * depth, 0.33 * depth, 0.325 * h, 0.4 * h));
        cab.dark.push(b((x - 0.125) * w, (x + 0.125) * w, 0.28 * depth, 0.305 * depth, 0.37 * h, 0.54 * h),
          b((x - 0.09) * w, (x + 0.09) * w, 0.07 * depth, 0.15 * depth, 0.325 * h, 0.335 * h));
      }
      finishCabinets(k, cab);
      return k.pieces;
    }

    case 'transformer': {
      const body: Solid3D[] = [], metal: Solid3D[] = [], porcelain: Solid3D[] = [], dark: Solid3D[] = [];
      transformer(o, w, depth, h, body, metal, porcelain, dark);
      k.solids('tank', 'electrical', body);
      k.solids('fittings', 'steel', metal);
      k.solids('bushings', 'porcelain', porcelain);
      k.solids('gauges', 'dark', dark);
      return k.pieces;
    }

    case 'battery': {
      // Two tiers of cells on a rack, joined by straps, and the charger beside them
      const cells: Solid3D[] = [], frame: Solid3D[] = [];
      const rack = 0.74 * w, n = Math.max(4, Math.round(rack / 0.2)), pitch = rack / n;
      const rows = [[0.12, 0.44], [0.56, 0.88]];
      for (const z0 of [0.1 * h, 0.56 * h]) {
        frame.push(b(0, rack, 0.08 * depth, 0.92 * depth, z0 - 0.04 * h, z0));
        for (const [y0, y1] of rows) {
          for (let i = 0; i < n; i++) {
            cells.push(b((i + 0.08) * pitch, (i + 0.92) * pitch, y0 * depth, y1 * depth, z0, z0 + 0.28 * h));
            for (const y of [y0 + 0.08, y1 - 0.08]) frame.push({ kind: 'cylinder', base: at((i + 0.5) * pitch, y * depth, z0 + 0.28 * h), axis: UP, length: 0.03 * h, radius: 0.09 * pitch, sides: 10 });
            // Each strap joins one cell to the next, on alternate sides
            if (i + 1 < n) {
              const y = (i % 2 === 0 ? y0 + 0.08 : y1 - 0.08) * depth;
              frame.push(b((i + 0.42) * pitch, (i + 1.58) * pitch, y - 0.015 * depth, y + 0.015 * depth, z0 + 0.3 * h, z0 + 0.315 * h));
            }
          }
        }
      }
      for (const x of [0, 0.5, 1]) for (const y of [0.08, 0.5, 0.92]) {
        const px = Math.min(rack - 0.04, x * rack);
        frame.push(b(px, px + 0.04, y * depth - 0.02, y * depth + 0.02, 0, 0.9 * h));
      }
      k.solids('cells', 'dark', cells);
      k.solids('rack', 'steel', frame);
      cabinetRun(at(0.78 * w, 0.1 * depth, 0), 0.22 * w, 0.8 * depth, h, 1, false, cab);
      k.solids('charger', 'electrical', cab.shell);
      k.solids('charger-handles', 'steel', cab.metal);
      k.solids('charger-windows', 'dark', cab.dark);
      return k.pieces;
    }

    case 'diesel-generator': {
      // Radiator, engine and generator in line on one skid, exhaust going up
      const iron: Solid3D[] = [], bright: Solid3D[] = [], dark: Solid3D[] = [], gen: Solid3D[] = [];
      const mid = 0.5 * depth, zs = 0.38 * h;
      const lying = (x0: number, x1: number, r: number, y = 0, z = zs): Solid3D =>
        ({ kind: 'cylinder', base: at(x0 * w, mid + y, z), axis: EAST, length: (x1 - x0) * w, radius: r * h });
      iron.push(b(0, w, 0.16 * depth, 0.84 * depth, 0, 0.1 * h));
      // Radiator: a frame round a dark core, the fan behind it
      iron.push(b(0, 0.09 * w, 0.14 * depth, 0.86 * depth, 0.1 * h, 0.17 * h), b(0, 0.09 * w, 0.14 * depth, 0.86 * depth, 0.8 * h, 0.87 * h),
        b(0, 0.09 * w, 0.14 * depth, 0.2 * depth, 0.17 * h, 0.8 * h), b(0, 0.09 * w, 0.8 * depth, 0.86 * depth, 0.17 * h, 0.8 * h));
      dark.push(b(0.015 * w, 0.075 * w, 0.2 * depth, 0.8 * depth, 0.17 * h, 0.8 * h));
      bright.push(lying(0.09, 0.17, 0.05, 0, 0.45 * h));
      bright.push({ kind: 'blades', base: at(0.115 * w, mid, 0.45 * h), axis: EAST, innerRadius: 0.05 * h, outerRadius: 0.27 * h, chord: 0.006 * w, thickness: 0.13 * h, stagger: 0.5, count: 7 });
      // Engine: block, two banks of heads, manifolds, turbocharger and air filter
      const e0 = 0.17, e1 = 0.55, cylinders = 6;
      iron.push(b(e0 * w, e1 * w, mid - 0.15 * depth, mid + 0.15 * depth, 0.1 * h, 0.48 * h), b((e0 + 0.01) * w, (e1 - 0.01) * w, mid - 0.22 * depth, mid + 0.22 * depth, 0.3 * h, 0.44 * h));
      for (let i = 0; i < cylinders; i++) {
        const x0 = e0 + (i + 0.1) / cylinders * (e1 - e0), x1 = e0 + (i + 0.9) / cylinders * (e1 - e0);
        for (const s of [-1, 1]) {
          iron.push(b(x0 * w, x1 * w, mid + (s < 0 ? -0.23 : 0.09) * depth, mid + (s < 0 ? -0.09 : 0.23) * depth, 0.48 * h, 0.58 * h));
          bright.push({ kind: 'cylinder', base: at((x0 + x1) / 2 * w, mid + s * 0.16 * depth, 0.54 * h), axis: UP, length: 0.1 * h, radius: 0.022 * h, sides: 12 });
        }
      }
      for (const s of [-1, 1]) bright.push(lying(e0 + 0.01, e1, 0.035, s * 0.16 * depth, 0.65 * h));
      bright.push(lying(e1 - 0.03, e1 + 0.04, 0.09, 0, 0.62 * h), { kind: 'cylinder', base: at((e1 + 0.005) * w, mid, 0.66 * h), axis: UP, length: 0.34 * h, radius: 0.05 * h });
      dark.push({ kind: 'cylinder', base: at(0.3 * w, mid, 0.58 * h), axis: UP, length: 0.13 * h, radius: 0.09 * h });
      // Generator, with its terminal box, and the control panel
      gen.push(lying(0.6, 0.88, 0.23), lying(0.57, 0.6, 0.2), lying(0.88, 0.91, 0.17));
      for (let i = 0; i < 4; i++) gen.push(lying(0.63 + i * 0.065, 0.64 + i * 0.065, 0.25));
      gen.push(b(0.63 * w, 0.85 * w, mid - 0.14 * depth, mid + 0.14 * depth, 0.1 * h, 0.2 * h), b(0.67 * w, 0.82 * w, mid - 0.13 * depth, mid + 0.13 * depth, 0.58 * h, 0.72 * h));
      gen.push(b(0.94 * w, w, mid - 0.2 * depth, mid + 0.2 * depth, 0.1 * h, 0.68 * h));
      dark.push(b(w, 1.002 * w, mid - 0.14 * depth, mid + 0.14 * depth, 0.48 * h, 0.62 * h));
      bright.push(lying(e1, 0.57, 0.07));
      k.solids('engine', 'machinery', iron);
      k.solids('fittings', 'steel', bright);
      k.solids('generator', 'electrical', gen);
      k.solids('radiator', 'dark', dark);
      return k.pieces;
    }
    default:
      throw new Error(`[scene3d] ${c.id}: no electrical equipment is drawn for a ${c.type}`);
  }
}

/**
 * The outdoor yard on its slab (top at `z`), w along x by `depth` along y,
 * centred on the switchyard: the main transformer in front, a three-phase
 * bus across the yard, and behind it one bay per offsite line - breaker,
 * and the frame the line comes in to.
 */
export function switchyard(y: SwitchyardComponent, w: number, depth: number, z: number): Piece[] {
  const k = new Kit(y.id);
  const o: Vec3 = { x: y.position.x - w / 2, y: y.position.y - depth / 2, z };
  const at = (x: number, yy: number, h: number): Vec3 => ({ x: o.x + x, y: o.y + yy, z: o.z + h });
  const b = boxed(o);
  const body: Solid3D[] = [], metal: Solid3D[] = [], porcelain: Solid3D[] = [], dark: Solid3D[] = [], steelwork: Solid3D[] = [];
  const tube = (p: Vec3, q: Vec3, r: number): Solid3D => {
    const L = Math.hypot(q.x - p.x, q.y - p.y, q.z - p.z);
    return { kind: 'cylinder', base: p, axis: { x: (q.x - p.x) / L, y: (q.y - p.y) / L, z: (q.z - p.z) / L }, length: L, radius: r, sides: 10 };
  };
  // Heights of the yard's gear follow its plan size, so a small yard is not all pylon
  const H = 0.55 * Math.min(w, depth);
  const busZ = 0.62 * H, r = 0.012 * H;

  const tw = 0.42 * w, td = 0.3 * depth, th = 0.5 * H, tx = 0.29 * w, ty = 0.08 * depth;
  transformer(at(tx, ty, 0), tw, td, th, body, metal, porcelain, dark);
  steelwork.push(b(tx - 0.02 * w, tx + tw + 0.02 * w, ty - 0.03 * depth, ty - 0.015 * depth, 0, 0.1 * H), b(tx - 0.02 * w, tx + tw + 0.02 * w, ty + td + 0.015 * depth, ty + td + 0.03 * depth, 0, 0.1 * H));

  // The bus: one tube per phase, on post insulators, tapped down to the transformer's high side
  const busY = [0.46, 0.51, 0.56].map(f => f * depth);
  busY.forEach((by, phase) => {
    metal.push(tube(at(0.05 * w, by, busZ), at(0.95 * w, by, busZ), 1.4 * r));
    for (const f of [0.08, 0.5, 0.92]) {
      steelwork.push(tube(at(f * w, by, 0), at(f * w, by, 0.4 * H), 2 * r));
      insulator(at(f * w, by, 0.4 * H), UP, busZ - 0.4 * H, 0.03 * H, porcelain, metal);
    }
    const bx = tx + [0.22, 0.4, 0.58][phase] * tw;
    metal.push(tube(at(bx, ty + 0.6 * td, 0.98 * th), at(bx, by, busZ), r));
  });

  const lines = y.offsiteLines;
  if (!(Number.isInteger(lines) && lines >= 1)) throw new Error(`[scene3d] switchyard ${y.id} has ${lines} offsite lines`);
  const pitch = 0.9 * w / lines, frameW = 0.82 * Math.min(pitch, 1.1 * H), frameY = 0.92 * depth, breakerY = 0.74 * depth;
  for (let i = 0; i < lines; i++) {
    const cx = 0.05 * w + (i + 0.5) * pitch;
    for (const s of [-1, 1]) steelwork.push({ kind: 'cylinder', base: at(cx + s * frameW / 2, frameY, 0), axis: UP, length: H, radius: 0.035 * H, radiusEnd: 0.02 * H, sides: 8 });
    steelwork.push(b(cx - 0.56 * frameW, cx + 0.56 * frameW, frameY - 0.022 * H, frameY + 0.022 * H, 0.93 * H, 0.975 * H));
    busY.forEach((by, phase) => {
      const x = cx + (phase - 1) * 0.3 * frameW;
      // String under the beam, conductor from it down to the breaker and over to its phase of the bus
      insulator(at(x, frameY, 0.93 * H), DOWN, 0.16 * H, 0.025 * H, porcelain, metal);
      steelwork.push(b(x - 0.03 * H, x + 0.03 * H, breakerY - 0.03 * H, breakerY + 0.03 * H, 0, 0.24 * H));
      insulator(at(x, breakerY, 0.24 * H), UP, 0.3 * H, 0.035 * H, porcelain, metal);
      metal.push(tube(at(x, frameY, 0.77 * H), at(x, breakerY, 0.54 * H), r), tube(at(x, breakerY, 0.54 * H), at(x, by, busZ), r));
    });
    body.push(b(cx - 0.36 * frameW, cx + 0.36 * frameW, breakerY - 0.05 * H, breakerY + 0.05 * H, 0.16 * H, 0.22 * H), b(cx + 0.38 * frameW, cx + 0.48 * frameW, breakerY - 0.06 * H, breakerY + 0.06 * H, 0, 0.22 * H));
  }

  // Fence round the yard
  const fence = Math.min(2.2, 0.3 * H);
  const nx = Math.max(2, Math.round(w / 2.5)), ny = Math.max(2, Math.round(depth / 2.5));
  const e = 0.05;
  for (let i = 0; i <= nx; i++) for (const yy of [e, depth - e]) steelwork.push(tube(at(e + i / nx * (w - 2 * e), yy, 0), at(e + i / nx * (w - 2 * e), yy, fence), 0.035));
  for (let i = 1; i < ny; i++) for (const x of [e, w - e]) steelwork.push(tube(at(x, i / ny * depth, 0), at(x, i / ny * depth, fence), 0.035));
  for (const f of [0.12, 0.42, 0.7, 0.98]) {
    for (const yy of [e, depth - e]) steelwork.push(tube(at(e, yy, f * fence), at(w - e, yy, f * fence), 0.018));
    for (const x of [e, w - e]) steelwork.push(tube(at(x, e, f * fence), at(x, depth - e, f * fence), 0.018));
  }
  k.solids('gear', 'electrical', body);
  k.solids('steelwork', 'machinery', steelwork);
  k.solids('conductors', 'steel', metal);
  k.solids('insulators', 'porcelain', porcelain);
  k.solids('gauges', 'dark', dark);
  return k.pieces;
}
