/**
 * What the 3D view writes over its picture, on the 2D canvas in front of it:
 * the core's power, the temperature of stored fuel out of its water, and, as the player asks for them, flow arrows and names.
 * The arrows are the 2.5D view's own (components.ts); this only finds where in
 * 3D each belongs. Drawn on the glass, they show through whatever stands in
 * front. (Gauges do not: they are things in the scene, gauges.ts.)
 *
 * No three.js here: the camera comes in as `project`.
 */
import type { Connection, PlantComponent, PlantState, Point, PoolComponent } from '../../types';
import { radiantRingOf } from '../../types';
import { getReactorPowerState, type SimulationState } from '../../simulation';
import {
  drawCorePowerLabel, drawFlowArrow, findPlantConnectionForFlowId,
} from '../components';
import { getComponentSize } from '../component-size';
import { portSide, sideVector } from '../grid-geometry';
import { drawFuelPeak } from '../fuel-temperature';
import { exposedFuelPeak, poolReadout } from '../pool-readout';
import { getComponentElevation } from '../isometric';
import { readoutScale } from '../readout-scale';
import { terrainHeightAt } from '../../simulation/terrain';
import type { BreakMark3D } from './break-marks';
import { partsBounds } from './scene-model';
import type { Part3D, Scene3DModel, Vec3 } from './types';

export interface Readouts3D {
  flowArrows: boolean;
  gauges: boolean;
  labels: boolean;
}

/** Where a point is on the glass (px), and how many px a metre is there; null when it is not in front of the eye. */
export type Project = (p: Vec3) => { x: number; y: number; perMetre: number } | null;

/** Screen px per metre at the 2.5D view's nominal distance, which the readouts' sizes are reckoned from. */
const NOMINAL_PX_PER_M = 50;
const LABEL_PX = 12;
/** A part smaller than this on the glass (px) goes without its name. */
const LABEL_LEAST_PX = 10;

/** A place on a flow path and the way (unit) it goes there. */
export interface FlowMark { at: Vec3; dir: Vec3 }
interface Extent { min: Vec3; max: Vec3 }

const lerp = (a: Vec3, b: Vec3, t: number): Vec3 => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: a.z + (b.z - a.z) * t });
const mid = (e: Extent): Vec3 => lerp(e.min, e.max, 0.5);
function unit(a: Vec3, b: Vec3): Vec3 | null {
  const L = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
  return L > 1e-6 ? { x: (b.x - a.x) / L, y: (b.y - a.y) / L, z: (b.z - a.z) / L } : null;
}

/** Halfway along a line, and the way it runs there. */
function halfway(path: Vec3[]): FlowMark | null {
  const legs = path.slice(1).map((q, i) => ({ a: path[i], b: q, L: Math.hypot(q.x - path[i].x, q.y - path[i].y, q.z - path[i].z) }));
  let left = legs.reduce((s, l) => s + l.L, 0) / 2;
  for (const { a, b, L } of legs) {
    if (L > 0 && left <= L) return { at: lerp(a, b, left / L), dir: unit(a, b)! };
    left -= L;
  }
  return null;
}

/** What of a model the readouts hang on, worked out once for it. */
/** How far from a condenser's side its gauges stand, and how high over its foot, which may be a little under the ground (m). */
const BESIDE = 0.6, EYE_LEVEL = 1.8;

export class ReadoutPlaces {
  readonly extents = new Map<string, Extent>();
  private readonly runs = new Map<string, FlowMark>();
  private readonly pipes = new Map<string, Vec3[]>();
  private readonly fuels = new Map<string, Extent>();
  private readonly bores = new Map<string, number>();
  private readonly marks = new Map<string, FlowMark | null>();

  constructor(private readonly plant: PlantState, model: Scene3DModel) {
    const own = new Map<string, Part3D[]>(), fuels = new Map<string, Part3D[]>();
    for (const p of model.parts) {
      // (a pool's racks glow with the fuel in them, but are not it)
      if (p.color?.kind === 'fuel' && p.material === 'fuel') fuels.set(p.color.componentId, [...fuels.get(p.color.componentId) ?? [], p]);
      if (p.shape === 'tube') {
        if (p.componentId && p.id === `${p.componentId}:run`) this.bores.set(p.componentId, p.radius);
        const m = p.color?.kind === 'connection' ? halfway(p.path) : null;
        if (m && p.color?.kind === 'connection') this.runs.set(p.color.connectionId, m);
        if (p.componentId && p.id === `${p.componentId}:run`) this.pipes.set(p.componentId, p.path);
      }
      // The pad and pit a component stands on, and the flanges of its lines, are not the component
      if (!p.componentId || /^(pad|pit|flange|scaffold):/.test(p.id)) continue;
      const list = own.get(p.componentId);
      if (list) list.push(p); else own.set(p.componentId, [p]);
    }
    for (const [id, parts] of own) this.extents.set(id, partsBounds(parts));
    for (const [id, parts] of fuels) this.fuels.set(id, partsBounds(parts));
  }

  /** The middle of a core's or a pool's fuel, `at` of the way up it, where it is drawn as such. */
  fuel(id: string, at = 0.5): Vec3 | null {
    const e = this.fuels.get(id);
    return e ? { ...mid(e), z: e.min.z + at * (e.max.z - e.min.z) } : null;
  }

  /** The space a core's or a pool's fuel takes up. */
  fuelExtent(id: string): Extent | null {
    return this.fuels.get(id) ?? null;
  }

  /** The top of a component, where its gauges and name go: a pipe's, over the middle of its run. */
  top(id: string): Vec3 | null {
    const e = this.extents.get(id), pipe = this.pipes.get(id);
    if (!e) return null;
    return (pipe && halfway(pipe)?.at) ?? { ...mid(e), z: e.max.z };
  }

  /**
   * Where a component's gauges stand, `on` which component, and how tall the
   * component is (a pipe: how wide). On top of it, but for:
   *  - what is inside a vessel: on top of the vessel
   *  - a condenser, and the exhaust duct onto it: on the floor beside it, for
   *    the duct covers its top and the turbine's deck is close over it
   *  - a ring of panels: on its rim, clear of what it is round
   */
  gaugeFoot(id: string): { foot: Vec3; tall: number; on: string; lift?: number } | null {
    const e = this.extents.get(id), t = this.top(id), c = this.plant.components.get(id), r = this.bores.get(id);
    if (!e || !t || !c) return null;
    if (r !== undefined) return { foot: { ...t, z: t.z + r }, tall: 2 * r, on: id };
    const tall = e.max.z - e.min.z;
    const condenser = c.type === 'condenser' ? id : c.type === 'pipe' ? this.condenserUnder(id) : null, below = condenser && this.extents.get(condenser);
    if (condenser && below) return { foot: { x: mid(below).x, y: below.min.y - BESIDE, z: below.min.z }, tall, on: condenser, lift: EYE_LEVEL };
    if (radiantRingOf(c as never)) return { foot: { ...t, x: e.min.x }, tall, on: id };
    const vessel = this.vesselRound(id, t), over = vessel && this.top(vessel);
    return vessel && over ? { foot: over, tall, on: vessel } : { foot: t, tall, on: id };
  }

  /** The condenser a pipe drawn as an exhaust duct (it has no run) leads to. */
  private condenserUnder(pipeId: string): string | null {
    for (const k of this.plant.connections) {
      const other = k.fromComponentId === pipeId ? k.toComponentId : k.toComponentId === pipeId ? k.fromComponentId : null;
      if (other && this.plant.components.get(other)?.type === 'condenser') return other;
    }
    return null;
  }

  /** The vessel a point of a component is shut in, the tallest if several. */
  private vesselRound(id: string, p: Vec3): string | null {
    let best: string | null = null, top = p.z + 0.01;
    for (const [other, e] of this.extents) {
      const c = this.plant.components.get(other);
      if (other === id || !c || (c.type !== 'tank' && c.type !== 'reactorVessel') || radiantRingOf(c as never)) continue;
      const m = mid(e), r = Math.min(e.max.x - e.min.x, e.max.y - e.min.y) / 2;
      if (e.max.z > top && e.min.z < p.z && Math.hypot(p.x - m.x, p.y - m.y) < r) { best = other; top = e.max.z; }
    }
    return best;
  }

  /** Where the arrow of a flow connection goes; null when neither end of it is drawn. */
  flow(id: string, openPort?: { componentId: string; portId: string }): FlowMark | null {
    const run = this.runs.get(id);
    if (run) return run;
    let m = this.marks.get(id);
    if (m === undefined) {
      const c = findPlantConnectionForFlowId(id, this.plant);
      m = c ? this.between(c) : openPort ? this.nozzle(openPort.componentId, openPort.portId, undefined, null) : null;
      this.marks.set(id, m);
    }
    return m;
  }

  /**
   * Whether a flow goes through a hole in the wall between two buildings.
   * Nothing is drawn there, and the arrow shows through whatever stands in
   * front, so it has to say that it is not the flow in the nearest pipe.
   */
  throughWall(id: string): boolean {
    const c = this.runs.has(id) ? undefined : findPlantConnectionForFlowId(id, this.plant);
    return !!c && [c.fromComponentId, c.toComponentId].every(k => this.plant.components.get(k)?.type === 'building');
  }

  /** A connection drawn with no pipe of its own: an opening, a joint, a vent, a turbine's exhaust. */
  private between(c: Connection): FlowMark | null {
    const from = this.plant.components.get(c.fromComponentId), to = this.plant.components.get(c.toComponentId);
    const back = (m: FlowMark | null): FlowMark | null => m && { at: m.at, dir: { x: -m.dir.x, y: -m.dir.y, z: -m.dir.z } };
    const leaving = () => this.nozzle(c.fromComponentId, c.fromPortId, c.fromElevation, to ?? null);
    const entering = () => back(this.nozzle(c.toComponentId, c.toPortId, c.toElevation, from ?? null));
    // At the end of the pipe, or on the wall of the inner one of two
    if (!to || from?.type === 'pipe' || from?.containedBy === to.id) return leaving() ?? entering();
    if (!from || to.type === 'pipe' || to.containedBy === from.id) return entering() ?? leaving();
    const a = leaving(), b = entering();
    if (!a || !b) return a ?? b;
    // Two that overlap, as buildings whose thick walls share a stretch of
    // ground, have their faces the wrong way round: from face to face is then
    // back against the way the flow leaves the one and enters the other
    const across = unit(a.at, b.at), out = across && across.x * (a.dir.x + b.dir.x) + across.y * (a.dir.y + b.dir.y) + across.z * (a.dir.z + b.dir.z);
    return { at: lerp(a.at, b.at, 0.5), dir: across && out! >= 0 ? across : a.dir };
  }

  /** A port on the side of its component it faces, pointing out. */
  private nozzle(id: string, portId: string, elevation: number | undefined, partner: PlantComponent | null): FlowMark | null {
    const c = this.plant.components.get(id), e = this.extents.get(id), port = c?.ports.find(p => p.id === portId);
    if (!c || !e || !port) return null;
    const pipe = this.pipes.get(id), far = partner && this.extents.get(partner.id);
    if (pipe && pipe.length > 1) {
      const n = pipe.length, there = far ? mid(far) : null;
      const gap = (p: Vec3) => there ? Math.hypot(p.x - there.x, p.y - there.y, p.z - there.z) : 0;
      const first = there ? gap(pipe[0]) < gap(pipe[n - 1]) : port === c.ports[0];
      const [end, before] = first ? [pipe[0], pipe[1]] : [pipe[n - 1], pipe[n - 2]];
      const dir = unit(before, end);
      return dir && { at: end, dir };
    }
    const s = sideVector(portSide(port, getComponentSize(c))), m = mid(e);
    const ground = this.plant.terrain ? terrainHeightAt(this.plant.terrain, c.position) : 0;
    return {
      at: { x: m.x + s.x * (e.max.x - e.min.x) / 2, y: m.y + s.y * (e.max.y - e.min.y) / 2,
        z: elevation === undefined ? m.z : ground + getComponentElevation(c) + elevation },
      dir: { x: s.x, y: s.y, z: 0 },
    };
  }
}

export function drawReadouts3D(ctx: CanvasRenderingContext2D, plant: PlantState, sim: SimulationState | null, places: ReadoutPlaces,
                               breaks: BreakMark3D[], show: Readouts3D, project: Project): void {
  if (show.labels) drawNames(ctx, plant, places, project);
  if (!sim) return;
  if (show.flowArrows) drawArrows(ctx, sim, places, breaks, project);
  for (const c of plant.components.values()) {
    const peak = c.type === 'pool' ? exposedFuelPeak(poolReadout(c as PoolComponent, sim, true)) : null;
    const spot = peak && places.fuel(c.id, peak.at), p = spot && project(spot);
    const e = places.fuelExtent(c.id);
    if (p && e) drawFuelPeak(ctx, peak!.K, p.x, p.y, 0.7 * (e.max.x - e.min.x) * p.perMetre, p.perMetre / NOMINAL_PX_PER_M);
  }
  const rp = getReactorPowerState(), core = rp.coreId ? places.extents.get(rp.coreId) : undefined;
  if (!core) return;
  // Over the middle of the fuel, as in the other views
  const at = project(places.fuel(rp.coreId!) ?? mid(core));
  if (at) drawCorePowerLabel(ctx, rp.thermalPower, at.x, at.y, at.perMetre / NOMINAL_PX_PER_M);
}

function drawArrows(ctx: CanvasRenderingContext2D, sim: SimulationState, places: ReadoutPlaces, breaks: BreakMark3D[], project: Project): void {
  for (const conn of sim.flowConnections) {
    if (Math.abs(conn.massFlowRate) < 1) continue;   // as the other views
    let m: FlowMark | null;
    if (conn.isBreakConnection) {
      const b = breaks.find(k => k.id === (conn.burstSourceNodeId ?? conn.fromNodeId));
      m = b ? { at: { ...b.foot, z: (b.foot.z + b.top) / 2 }, dir: { ...b.out, z: 0 } } : null;
    } else m = places.flow(conn.id, conn.openPort);
    if (!m) continue;
    // Turned as a short piece of the line there looks from here
    const p = project(m.at), q = project({ x: m.at.x + 0.1 * m.dir.x, y: m.at.y + 0.1 * m.dir.y, z: m.at.z + 0.1 * m.dir.z });
    if (!p || !q) continue;
    const d: Point = { x: q.x - p.x, y: q.y - p.y };
    const scale = readoutScale(p.perMetre / NOMINAL_PX_PER_M);
    const arrow = drawFlowArrow(ctx, sim, conn, { x: p.x - d.x, y: p.y - d.y }, { x: p.x + d.x, y: p.y + d.y }, scale);
    if (arrow && !conn.isBreakConnection && places.throughWall(conn.id)) drawArrowName(ctx, 'wall opening', arrow, scale);
  }
}

/** What a flow arrow is for, under it (and under the ring a fast flow has), in the lettering of its flow rate. */
function drawArrowName(ctx: CanvasRenderingContext2D, text: string, arrow: { x: number; y: number; size: number }, scale: number): void {
  const y = arrow.y + arrow.size * 1.15 + 4 + 11 * scale;
  ctx.save();
  ctx.font = `${10 * scale}px monospace`;
  ctx.textAlign = 'center';
  ctx.lineWidth = 2 * scale;
  ctx.strokeStyle = '#fff';
  ctx.fillStyle = '#000';
  ctx.strokeText(text, arrow.x, y);
  ctx.fillText(text, arrow.x, y);
  ctx.restore();
}

/** Names, the largest things' first; one that would lie across another already there waits until the view is closer. */
function drawNames(ctx: CanvasRenderingContext2D, plant: PlantState, places: ReadoutPlaces, project: Project): void {
  const names: Array<{ text: string; x: number; y: number; size: number; pipe: boolean }> = [];
  for (const [id, e] of places.extents) {
    const c = plant.components.get(id), t = places.top(id), p = t && project(t);
    if (!c || !p) continue;
    const size = p.perMetre * Math.hypot(e.max.x - e.min.x, e.max.y - e.min.y, e.max.z - e.min.z);
    if (size >= LABEL_LEAST_PX) names.push({ text: c.label || c.id, x: p.x, y: p.y + LABEL_PX, size, pipe: c.type === 'pipe' });
  }
  names.sort((a, b) => Number(a.pipe) - Number(b.pipe) || b.size - a.size);
  const taken: Array<{ x0: number; x1: number; y0: number; y1: number }> = [];
  ctx.save();
  ctx.font = `600 ${LABEL_PX}px sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.lineWidth = 3;
  ctx.strokeStyle = 'rgba(10, 16, 24, 0.85)';
  ctx.fillStyle = '#fff';
  for (const n of names) {
    const w = ctx.measureText(n.text).width / 2 + 3, h = LABEL_PX / 2 + 2;
    const box = { x0: n.x - w, x1: n.x + w, y0: n.y - h, y1: n.y + h };
    if (taken.some(t => t.x1 > box.x0 && t.x0 < box.x1 && t.y1 > box.y0 && t.y0 < box.y1)) continue;
    taken.push(box);
    ctx.strokeText(n.text, n.x, n.y);
    ctx.fillText(n.text, n.x, n.y);
  }
  ctx.restore();
}
