/**
 * A turbine's exhaust into its condenser, as a duct built up from plate.
 *
 * Steam leaves the last stage at a few kPa and tens of cubic metres to the
 * kilogram, so the way to the condenser is not a pipe but an opening nearly
 * as big as the exhaust hood, and as short as it can be made: straight down
 * the neck of a condenser standing under the turbine, or straight out along
 * the shaft into one standing in line with it. Those are the two layouts
 * drawn here, whether the design joins the two with a pipe component or
 * directly. The duct is as wide as the openings it joins; the pipe's own
 * diameter stays what the physics uses. Any other layout (a condenser off
 * to one side, the generator in the way) keeps its pipe run.
 */
import type { Connection, PipeComponent, PlantComponent, PlantState, TurbineGeneratorComponent } from '../../types';
import { generatorSide } from '../../types';
import { terrainHeightAt } from '../../simulation/terrain';
import { getComponentSize } from '../component-size';
import { getComponentElevation } from '../isometric';
import { WATER_BOX } from './equipment';
import type { DuctPart, DuctSection, Solid3D, Vec3 } from './types';

export interface ExhaustDuct {
  turbine: TurbineGeneratorComponent;
  condenser: PlantComponent;
  /** The pipe component between them, when there is one: drawn as the duct, and so are its two connections. */
  pipe?: PipeComponent;
  /** The connections the duct stands for (one, or the two at the pipe's ends). */
  connections: Connection[];
  shape: Pick<DuctPart, 'origin' | 'axis' | 'across' | 'sections' | 'ribs'>;
  /** A turbine over its condenser stands on this concrete deck, on columns either side of it. `ground`: where they start. */
  deck?: (ground: number) => Solid3D[];
}

/** The opening in the condenser, as shares of the face it is in. */
const OPENING_WIDTH = 0.8, OPENING_HEIGHT = 0.6;
/** The least steel left round it, as a share of the face. */
const OPENING_RIM = 0.05;
/** How far below shaft height a downward hood opens, and half how wide, in exhaust diameters: the opening's corners lie on the casing. */
const HOOD_DROP = 0.3, HOOD_HALF_WIDTH = 0.4;
/** Share of the shaft's length, from the inlet end, where the hood's underside opens. */
const HOOD_FROM = 0.6;

/**
 * The exhaust ducts of a plant. `baseOf` gives a component's base height.
 */
export function exhaustDucts(plant: PlantState, baseOf: (c: PlantComponent) => number): ExhaustDuct[] {
  const out: ExhaustDuct[] = [];
  for (const conn of plant.connections) {
    const ends = [[conn.fromComponentId, conn.fromPortId, conn.toComponentId], [conn.toComponentId, conn.toPortId, conn.fromComponentId]];
    for (const [id, portId, otherId] of ends) {
      const turbine = plant.components.get(id), next = plant.components.get(otherId);
      if (!turbine || !next || turbine.type !== 'turbine-generator' || portId !== 'outlet') continue;
      let condenser = next, pipe: PipeComponent | undefined;
      const connections = [conn];
      if (next.type === 'pipe') {
        const onward = plant.connections.filter(k => k !== conn && (k.fromComponentId === next.id || k.toComponentId === next.id));
        if (onward.length !== 1) continue;   // a header with branches is a pipe
        const far = plant.components.get(onward[0].fromComponentId === next.id ? onward[0].toComponentId : onward[0].fromComponentId);
        if (!far) continue;
        pipe = next as PipeComponent;
        condenser = far;
        connections.push(onward[0]);
      }
      if (condenser.type !== 'condenser') continue;
      const last = connections[connections.length - 1];
      const elevation = last.toComponentId === condenser.id ? last.toElevation : last.fromElevation;
      const shape = ductShape(turbine as TurbineGeneratorComponent, baseOf(turbine), condenser, baseOf(condenser), elevation);
      if (shape) {
        const t = turbine as TurbineGeneratorComponent;
        out.push({ turbine: t, condenser, pipe, connections, shape,
          ...(shape.axis.z < 0 ? { deck: (ground: number) => turbineDeck(t, baseOf(t), condenser, shape, ground) } : {}) });
      }
    }
  }
  return out;
}

/**
 * The exhaust necks that run straight down from a turbine into the condenser
 * under it - turbine, and the pipe and connections between the two. On plan
 * they are hidden between the machines they join: the grid view draws
 * nothing for them, and the turbine over its condenser.
 */
export function exhaustNecks(plant: PlantState): { turbines: Map<string, PlantComponent>; runs: Set<PlantComponent | Connection> } {
  const base = (c: PlantComponent) => getComponentElevation(c) + (plant.terrain ? terrainHeightAt(plant.terrain, c.position) : 0);
  const necks = exhaustDucts(plant, base).filter(d => d.deck);
  return {
    turbines: new Map(necks.map(d => [d.turbine.id, d.condenser])),
    runs: new Set(necks.flatMap(d => [...d.connections, ...(d.pipe ? [d.pipe] : [])])),
  };
}

function ductShape(t: TurbineGeneratorComponent, tz: number, c: PlantComponent, cz: number, inletElevation: number | undefined): ExhaustDuct['shape'] | null {
  const { width: L, height: h } = getComponentSize(t);
  const { width: cw, height: ch } = getComponentSize(c);
  const cd = Math.min(cw, ch);   // the condenser box's plan depth (scene-model.ts)
  const sgn = t.orientation !== 'right-left' ? 1 : -1;
  const shaftZ = tz + h / 2;
  const ribbed = (from: number, to: number, bellowsAt: number): DuctPart['ribs'] => {
    // A bellows (three close folds) by the turbine, then stiffeners at even spacing
    const fold = 0.05 * h;
    const ribs = [-1, 0, 1].map(i => ({ s: bellowsAt + i * 1.7 * fold, height: 0.035 * h, thickness: fold }));
    const s0 = bellowsAt + 4 * fold, n = Math.max(1, Math.round((to - s0) / (0.28 * h)));
    for (let i = 1; i < n; i++) ribs.push({ s: s0 + (i / n) * (to - s0), height: 0.045 * h, thickness: 0.018 * h });
    return ribs.filter(r => r.s - r.thickness / 2 > from && r.s + r.thickness / 2 < to);
  };

  // Under the hood: straight down
  const x0 = t.position.x - sgn * L / 2;
  const hood = [x0 + sgn * HOOD_FROM * L, x0 + sgn * 0.98 * L].sort((a, b) => a - b);
  const top = cz + ch;
  if (top <= tz) {
    const xLo = Math.max(hood[0], c.position.x - cw / 2 + OPENING_RIM * cw), xHi = Math.min(hood[1], c.position.x + cw / 2 - OPENING_RIM * cw);
    const w = HOOD_HALF_WIDTH * h;
    const yLo = Math.max(t.position.y - w, c.position.y - cd / 2 + OPENING_RIM * cd), yHi = Math.min(t.position.y + w, c.position.y + cd / 2 - OPENING_RIM * cd);
    // Most of the hood's opening must stand over the condenser
    if (xHi - xLo > 0.5 * (hood[1] - hood[0]) && yHi - yLo > w) {
      const z0 = shaftZ - HOOD_DROP * h, H = z0 - top, below = z0 - tz;
      const a: DuctSection = { s: 0, x: 0, y: 0, halfWidth: (hood[1] - hood[0]) / 2, halfHeight: w, round: 0 };
      const origin: Vec3 = { x: (hood[0] + hood[1]) / 2, y: t.position.y, z: z0 };
      // Looking down with width along east, the height runs along down x east = south
      const b: DuctSection = { s: H, x: (xLo + xHi) / 2 - origin.x, y: -((yLo + yHi) / 2 - origin.y), halfWidth: (xHi - xLo) / 2, halfHeight: (yHi - yLo) / 2, round: 0 };
      return { origin, axis: { x: 0, y: 0, z: -1 }, across: { x: 1, y: 0, z: 0 }, sections: [a, b], ribs: ribbed(below, H, below + 0.15 * h) };
    }
  }

  // In line with the shaft, on past the exhaust end - which the generator must not be on
  if (generatorSide(t) === sgn) return null;
  const xEnd = x0 + sgn * L, xFace = c.position.x - sgn * cw / 2;
  const gap = (xFace - xEnd) * sgn;
  if (!(gap > 0) || Math.abs(t.position.y - c.position.y) > cd / 2) return null;
  const halfW = OPENING_WIDTH * cd / 2, halfH = OPENING_HEIGHT * ch / 2;
  // The opening stands at the connection's height, or as near it as the face has room for it
  const rim = OPENING_RIM * ch;
  const want = cz + (inletElevation ?? ch / 2);
  const zc = Math.max(cz + rim + halfH, Math.min(top - rim - halfH, want));
  const r = h / 2;
  const across: Vec3 = { x: 0, y: sgn, z: 0 };   // so that height (axis x across) runs up
  const end = { x: sgn * (c.position.y - t.position.y), y: zc - shaftZ, halfWidth: halfW, halfHeight: halfH, round: 0 };
  const collar = Math.min(0.25 * h, gap / 4), stub = Math.min(0.08 * h, gap / 8);
  return {
    origin: { x: xEnd, y: t.position.y, z: shaftZ }, axis: { x: sgn, y: 0, z: 0 }, across,
    sections: [
      { s: 0, x: 0, y: 0, halfWidth: r, halfHeight: r, round: 1 },
      { s: collar, x: 0, y: 0, halfWidth: r, halfHeight: r, round: 1 },
      { ...end, s: gap - stub },
      { ...end, s: gap },
    ],
    ribs: ribbed(0, gap, collar / 2),
  };
}

/** Thickness of the deck, and side of its columns, in exhaust diameters; the longest bay between columns (m). */
const DECK_THICKNESS = 0.2, COLUMN = 0.22, DECK_BAY_M = 9;

/**
 * The table a turbine stands on over its condenser: a concrete deck under
 * the whole machine with an opening for the exhaust neck, on two rows of
 * columns, one each side of the condenser.
 */
function turbineDeck(t: TurbineGeneratorComponent, tz: number, c: PlantComponent, duct: ExhaustDuct['shape'], ground: number): Solid3D[] {
  const { width: L, height: h } = getComponentSize(t);
  const { width: cw, height: ch } = getComponentSize(c);
  const cy = c.position.y, cd = Math.min(cw, ch);
  const thick = DECK_THICKNESS * h, col = COLUMN * h, edge = 0.1 * h;
  const gen = generatorSide(t);
  const x0 = t.position.x - L / 2 - (gen < 0 ? 2 * h / 3 : 0) - edge, x1 = t.position.x + L / 2 + (gen > 0 ? 2 * h / 3 : 0) + edge;
  // Columns clear of the condenser's water boxes; the deck reaches over them and under the whole machine
  const boxes = WATER_BOX * cd;
  const yLo = Math.min(cy - cd / 2 - boxes - edge - col, t.position.y - h / 2 - edge), yHi = Math.max(cy + cd / 2 + boxes + edge + col, t.position.y + h / 2 + edge);
  const box = (xa: number, xb: number, ya: number, yb: number, za: number, zb: number): Solid3D =>
    ({ kind: 'box', center: { x: (xa + xb) / 2, y: (ya + yb) / 2, z: (za + zb) / 2 }, size: { x: xb - xa, y: yb - ya, z: zb - za } });
  // Round the opening: a strip down each side and a piece between them at each end
  const gap = 0.08 * h, s = duct.sections[0];
  const ox0 = duct.origin.x - s.halfWidth - gap, ox1 = duct.origin.x + s.halfWidth + gap;
  const oy0 = duct.origin.y - s.halfHeight - gap, oy1 = duct.origin.y + s.halfHeight + gap;
  const zt = tz, zb = tz - thick;
  // (each piece runs a little way into the next and sits just inside its faces: two faces meeting edge to edge show as dashes)
  const lap = 0.2 * thick, shy = 0.02;
  const out = [box(x0, x1, yLo, oy0, zb, zt), box(x0, x1, oy1, yHi, zb, zt)];
  for (const [xa, xb] of [[x0 + shy, ox0], [ox1, x1 - shy]]) if (xb > xa) out.push(box(xa, xb, oy0 - lap, oy1 + lap, zb + shy, zt - shy));
  const bays = Math.max(1, Math.ceil((x1 - x0 - col) / DECK_BAY_M));
  for (let i = 0; i <= bays; i++) {
    const x = x0 + (i / bays) * (x1 - x0 - col);
    for (const y of [yLo, yHi - col]) out.push(box(x + shy, x + col - shy, y + shy, y + col - shy, ground, zb + lap));
  }
  return out;
}
