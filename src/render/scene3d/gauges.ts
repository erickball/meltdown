/**
 * The gauges of the 3D view: which there are, where each stands and what it
 * says. Pure - no three.js; gauge-posts.ts puts them in the scene.
 *
 * Each component's stand on a post on top of it, one above another where it
 * holds several fluids (a vessel and its core, a heat exchanger's two sides).
 * What is inside a vessel has its post on the vessel, beside the vessel's own.
 */
import type { PlantComponent, PlantState } from '../../types';
import type { FlowNode, SimulationState } from '../../simulation';
import { DIAL_RADIUS, designPressureAbsBar, drawPressureDial, findComponentForFlowNode, formatGaugeValue, gaugeNodesByComponent, resolveDesignPressureBar } from '../components';
import { MATERIALS, resolveMaterial } from '../../simulation/materials';
import type { ReadoutPlaces } from './readouts';
import type { Vec3 } from './types';

export interface Gauge3D {
  id: string;
  /** Foot of the post, at the height of the top of what it stands on (`on`, a component): it goes down from there to the surface itself. */
  foot: Vec3;
  on: string;
  /** Height of the post under the lowest face, more than the usual (m). */
  lift: number;
  /** Which on its post, from the bottom. */
  place: number;
  /** Across the dial (m). */
  dial: number;
  /** Changes when the face has to be drawn again. */
  key: string;
  /** Draw the face, FACE wide and tall. */
  draw: (ctx: CanvasRenderingContext2D) => void;
}

/** A gauge's face, in the dial's own units. */
export const FACE = { width: 50, height: 70 };

/** Dial size (m) goes as the root of its component's height: a valve's is small, a building's is not enormous. */
const DIAL_SCALE = 0.3, DIAL_SMALL = 2;
/** Spacing of posts in a row, in faces. */
const APART = 1.1;

const COLD = 273.15;
/** Where Zircaloy cladding is down to half its room-temperature tensile strength (K): PNNL-17700's correlation. */
export const ZIRCALOY_HALF = 695;
/** Graphite does not weaken as it heats, so a pebble bed goes by the accepted limit of the fuel in it (K). */
const PEBBLE_LIMIT = 1600 + COLD;

const halfStrength = new Map<string | undefined, number>();

/** The temperature (K) at which an alloy is down to half its cold strength, by the curve its walls burst on. */
export function halfStrengthK(material: string | undefined): number {
  let T = halfStrength.get(material);
  if (T === undefined) {
    const curve = MATERIALS[resolveMaterial(material)].hotStrength, k = curve.findIndex(([, f]) => f <= 0.5);
    const [t0, f0] = curve[k - 1], [t1, f1] = curve[k];
    T = COLD + t0 + (t1 - t0) * (f0 - 0.5) / (f0 - f1);
    halfStrength.set(material, T);
  }
  return T;
}

/** Blue at freezing, through green, yellow and orange, to red where the solid has lost half its strength. */
const HEAT: Array<[number, [number, number, number]]> = [
  [0, [90, 165, 255]], [0.25, [80, 225, 110]], [0.5, [250, 230, 70]], [0.75, [255, 150, 40]], [1, [255, 55, 40]],
];

export function heatColor(T: number, weak: number): string {
  const f = (T - COLD) / (weak - COLD);
  const k = HEAT.findIndex(([at]) => f <= at);
  if (k === 0) return `rgb(${HEAT[0][1].join(',')})`;
  if (k < 0) return `rgb(${HEAT[HEAT.length - 1][1].join(',')})`;
  const [a, ca] = HEAT[k - 1], [b, cb] = HEAT[k], t = (f - a) / (b - a);
  return `rgb(${ca.map((v, i) => Math.round(v + (cb[i] - v) * t)).join(',')})`;
}

/** The solid a gauge's fluid is held by, or cools: its temperature, and that at which it is down to half its strength. The fluid's own temperature where it is not modelled. */
export function solidState(c: PlantComponent, node: FlowNode, sim: SimulationState): { T: number; weak: number } {
  const clad = [...sim.thermalNodes.values()].filter(t => t.id.startsWith(`${node.id}-clad`));
  if (clad.length > 0) {
    const hottest = clad.reduce((a, b) => b.temperature > a.temperature ? b : a);
    return { T: hottest.temperature, weak: hottest.conductivityModel === 'graphite' ? PEBBLE_LIMIT : ZIRCALOY_HALF };
  }
  // A heat exchanger's tubes (a once-through one's are in zones: the hottest), a duct's outer shell, or the component's wall
  const tubes = node.id.replace(/-tube(?=$|-b\d+$)/, '-tubes');
  const own = tubes === node.id ? [] : [...sim.thermalNodes.values()].filter(t => t.id === tubes || t.id.startsWith(`${tubes}-z`));
  const solid = own.length > 0 ? own.reduce((a, b) => b.temperature > a.temperature ? b : a)
    : sim.thermalNodes.get(node.id.endsWith('-annulus') ? `${c.id}-shell-wall` : `${c.id}-wall`);
  // (a concrete wall's strength is its reinforcing bar's, which is the default steel's)
  return { T: solid?.temperature ?? node.fluid.temperature, weak: halfStrengthK(c.type === 'building' ? undefined : c.material) };
}

export function gauges3D(plant: PlantState, sim: SimulationState, places: ReadoutPlaces): Gauge3D[] {
  // Side by side, along x, the posts that would stand in one spot
  const spots = new Map<string, Array<{ nodeIds: string[]; dial: number; foot: Vec3; on: string; lift: number }>>();
  for (const [id, nodeIds] of gaugeNodesByComponent(sim, plant)) {
    const at = places.gaugeFoot(id);
    if (!at) continue;
    const post = { nodeIds, dial: DIAL_SCALE * Math.sqrt(Math.hypot(at.tall, DIAL_SMALL)), foot: at.foot, on: at.on, lift: at.lift ?? 0 };
    const key = `${at.foot.x.toFixed(2)},${at.foot.y.toFixed(2)},${at.foot.z.toFixed(2)}`, row = spots.get(key);
    if (row) row.push(post); else spots.set(key, [post]);
  }
  const out: Gauge3D[] = [];
  for (const row of spots.values()) {
    const width = (dial: number) => dial * FACE.width / (2 * DIAL_RADIUS) * APART;
    const total = row.reduce((sum, p) => sum + width(p.dial), 0), e = places.extents.get(row[0].on)!;
    // A row too long for what it stands on is made smaller to fit
    const fit = row.length > 1 ? Math.min(1, (e.max.x - e.min.x) / total) : 1;
    let x = row[0].foot.x - fit * total / 2;
    for (const { nodeIds, foot, on, lift, dial: full } of row) {
      const dial = fit * full;
      const own = { ...foot, x: x + width(dial) / 2 };
      x += width(dial);
      nodeIds.forEach((nodeId, place) => {
        const node = sim.flowNodes.get(nodeId)!, c = findComponentForFlowNode(nodeId, plant)!;
        const solid = solidState(c, node, sim), color = heatColor(solid.T, solid.weak);
        const temperature = `${Math.round(node.fluid.temperature - COLD)}°C`;
        // Which of several: "Shell" of "Steam Generator Shell", or the component's own name
        const name = c.label || c.id;
        const side = nodeIds.length > 1 && node.label.startsWith(name) ? node.label.slice(name.length).trim() : '';
        const caption = nodeIds.length > 1 || row.length > 1 ? side || name : '';
        const bar = node.fluid.pressure / 1e5, rating = designRating(c, node, plant, sim);
        // Over its design pressure the dial's ring flashes: drawn again as it does
        const flash = rating !== undefined && bar > rating ? Math.floor(performance.now() / 250) : 0;
        out.push({
          id: nodeId, foot: own, on, lift, place, dial, key: [formatGaugeValue(bar), rating?.toFixed(1), temperature, color, caption, flash].join('|'),
          draw: ctx => drawFace(ctx, () => drawPressureDial(ctx, sim, plant, c, node, FACE.width / 2, DIAL_RADIUS + 3, 1), temperature, color, caption),
        });
      });
    }
  }
  return out;
}

function designRating(c: PlantComponent, node: FlowNode, plant: PlantState, sim: SimulationState): number | undefined {
  const bar = resolveDesignPressureBar(c, node.id, plant);
  return bar && bar > 0 ? designPressureAbsBar(node, bar, sim) : undefined;
}

function drawFace(ctx: CanvasRenderingContext2D, dial: () => void, temperature: string, color: string, caption: string): void {
  const mid = FACE.width / 2, top = 2 * DIAL_RADIUS + 6;
  ctx.fillStyle = '#14161c';
  ctx.fillRect(2, top, FACE.width - 4, caption ? 23 : 15);
  dial();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = 'bold 12px monospace';
  ctx.fillStyle = color;
  ctx.fillText(temperature, mid, top + 8, FACE.width - 6);
  if (!caption) return;
  ctx.font = '7px sans-serif';
  ctx.fillStyle = '#c4ccd6';
  ctx.fillText(caption, mid, top + 18, FACE.width - 6);
}
