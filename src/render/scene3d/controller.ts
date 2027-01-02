/**
 * Glue between PlantCanvas and the three.js 3D view.
 *
 * PlantCanvas owns the 2D canvas and the frame loop; in 3D mode it hands
 * each frame here instead of drawing the plant. This module:
 *  - loads the renderer (view3d.ts, the only file that imports three.js)
 *    the first time it is needed, so three.js stays out of the main bundle;
 *  - keeps the scene model in step with the plant (rebuilt only when
 *    `sceneSignature` changes) and pushes live colours every frame;
 *  - turns a click without a drag on the 3D canvas into a pick, and the
 *    canvas's selection into the 3D highlight.
 *
 * The 3D canvas sits in its own container UNDER the 2D canvas, which stays
 * on top (transparent, pointer-events off) to draw the colour legend.
 */
import type { PlantState, Connection, Point } from '../../types';
import type { SimulationState } from '../../simulation';
import type { View3D, Pick3D } from './view3d';
import { basinSurfaces } from '../terrain-3d';
import { cellAt, terrainHeightAt } from '../../simulation/terrain';
import { brokenSlabs, brokenSlabKey, type PlacedSlab } from '../slab-break';
import { buildScene3D, sceneSignature, connectionKey } from './scene-model';
import { partColors } from './scene-colors';
import { breakMarks3D } from './break-marks';
import { pebbleSpill3D } from './pebble-marks';
import { spillMarks } from '../spill-marks';
import { pebbleLevels } from './pebble-levels';
import { groundRunoff } from '../runoff';
import { shaftSpeeds } from './shaft-speed';
import { fires3D } from './fires';
import { melts3D } from './melts';
import { getCladdingOxidationPower } from '../../simulation/operators/rate-operators';
import { gauges3D } from './gauges';
import { controllerScreens } from './controller-display';
import { ReadoutPlaces, drawReadouts3D, type OnArrow, type Readouts3D } from './readouts';
import type { Scene3DModel } from './types';

/** A press that moves less than this (px) before release is a click, not an orbit/pan. */
const CLICK_SLOP_PX = 5;
/** With no step of the simulation for this long (ms) its clock counts as stopped. */
const CLOCK_STOPPED_MS = 500;

export type Pick3DResult =
  | { kind: 'component'; componentId: string }
  | { kind: 'connection'; connection: Connection }
  | { kind: 'none' };

export class Scene3DController {
  private readonly host: HTMLElement;
  private container: HTMLDivElement | null = null;
  private view: View3D | null = null;
  private loading: Promise<View3D> | null = null;
  private model: Scene3DModel | null = null;
  private signature: string | null = null;
  /** Frame the camera on the plant the next time a frame is drawn (a plant was loaded). */
  private frameOnNext = true;
  private highlightKey = '';
  private press: { id: number; x: number; y: number } | null = null;
  private plant: PlantState | null = null;
  private insets = { left: 0, top: 0, right: 0, bottom: 0 };
  /** Cutaway width the player chose, if any (null: the renderer's default). */
  private cutawayDeg: number | null = null;
  private contactShading = true;
  private readouts: Readouts3D = { flowArrows: false, gauges: false, labels: false };
  private places: ReadoutPlaces | null = null;

  /** Wall time of the last 3D frame (model sync + colours + render), ms. */
  public lastFrameMs = 0;
  /** A click (no drag) in the 3D view, resolved to what it hit. */
  public onPick?: (hit: Pick3DResult) => void;
  /** Plan position of what is under the pointer (null: sky), when the pointer has moved. */
  public onHover?: (planPos: Point | null) => void;
  /** Where the pointer has moved to since the last frame (client px), not yet looked up. */
  private hover: { x: number; y: number } | null = null;
  /** Where a mouse rests over the view (px from its top-left corner); null when it is elsewhere or a button is down. */
  public pointer: Point | null = null;

  /** `host` is the element the 2D canvas lives in; the 3D canvas goes in a layer under it. */
  constructor(host: HTMLElement) {
    this.host = host;
  }

  /** True once the renderer is loaded and running. */
  get ready(): boolean {
    return this.view !== null;
  }

  /**
   * Load three.js and start the renderer, if not already done. Rejects (with
   * the reason) when the module will not load or WebGL is unavailable; the
   * caller tells the player and stays in its current view.
   */
  async load(before: Element | null): Promise<void> {
    if (this.view) return;
    if (!this.loading) {
      this.loading = (async () => {
        const mod = await import('./view3d');
        const container = document.createElement('div');
        container.id = 'view3d-container';
        Object.assign(container.style, {
          position: 'absolute', left: '0', top: '0', width: '100%', height: '100%', display: 'none',
        });
        this.host.insertBefore(container, before);
        try {
          const view = new mod.View3D(container);
          view.setInsets(this.insets);
          if (this.cutawayDeg !== null) view.setCutawayAngle(this.cutawayDeg);
          view.setContactShading(this.contactShading);
          this.container = container;
          this.attachPointer(container);
          return view;
        } catch (e) {
          container.remove();
          throw e;
        }
      })();
    }
    try {
      this.view = await this.loading;
    } catch (e) {
      this.loading = null;   // allow another try later
      throw e;
    }
  }

  setVisible(visible: boolean): void {
    if (!this.view || !this.container) return;
    this.container.style.display = visible ? 'block' : 'none';
    this.view.setVisible(visible);
    if (visible) this.view.resize();
  }

  resize(): void {
    this.view?.resize();
  }

  /** Frame the whole plant on the next frame (a different plant was loaded, or Reset View). */
  requestFrameAll(): void {
    this.frameOnNext = true;
  }

  /** Screen edges covered by floating panels (px): the 3D picture centres itself in the rest. */
  setInsets(insets: { left: number; top: number; right: number; bottom: number }): void {
    this.insets = insets;
    this.view?.setInsets(insets);
  }

  zoomBy(factor: number): void {
    this.view?.zoomBy(factor);
  }

  /** Width of the wedge cut out of shells, degrees (kept until the renderer loads). */
  setCutawayAngle(degrees: number): void {
    this.cutawayDeg = degrees;
    this.view?.setCutawayAngle(degrees);
  }

  /** Contact shading on or off (kept until the renderer loads). */
  setContactShading(on: boolean): void {
    this.contactShading = on;
    this.view?.setContactShading(on);
  }

  /** Which readouts are drawn over the picture. */
  setReadouts(show: Partial<Readouts3D>): void {
    this.readouts = { ...this.readouts, ...show };
  }

  private lastSimTime = NaN;
  private clockMoved = -Infinity;

  /** The renderer, for debugging and probes. */
  get debugView(): View3D | null {
    return this.view;
  }

  /** Draw a frame; `glass` is the 2D canvas in front, for what is written over the picture; `jolt` is how far ground motion has moved the picture (px). */
  renderFrame(glass: CanvasRenderingContext2D, plant: PlantState, sim: SimulationState | null,
              selection: { componentId: string | null; connection: Connection | null },
              jolt: { x: number; y: number } | null = null, onArrow?: OnArrow): void {
    const view = this.view;
    if (!view) return;
    const t0 = performance.now();
    this.plant = plant;
    const broken = [...plant.components.values()].flatMap(c => brokenSlabs(c, sim));
    const sig = `${sceneSignature(plant)}#${brokenSlabKey(broken)}`;
    if (sig !== this.signature || !this.model) {
      const model = buildScene3D(plant, broken);
      view.setModel(model);
      this.model = model;
      this.places = new ReadoutPlaces(plant, model);
      this.signature = sig;
      this.highlightKey = '';   // re-apply the selection to the new parts
    }
    if (this.frameOnNext) {
      view.frameAll();
      this.frameOnNext = false;
    }
    const conn = selection.connection && plant.connections.includes(selection.connection) ? selection.connection : null;
    const key = selection.componentId ? `c:${selection.componentId}` : conn ? `k:${connectionKey(conn)}` : '';
    if (key !== this.highlightKey) {
      view.setHighlight(selection.componentId ? { componentId: selection.componentId }
        : conn ? { connectionKey: connectionKey(conn) } : null);
      this.highlightKey = key;
    }
    view.setShapes(pebbleLevels(this.model, plant));
    view.setJolt(jolt?.x ?? 0, jolt?.y ?? 0);
    view.setColors(partColors(this.model, plant, sim));
    const land = this.model.ground.drainage;
    const standing = land && basinSurfaces(land, sim?.surfaceWater);
    if (standing) view.setPuddles(standing);
    const breaks = breakMarks3D(plant, sim, this.model, p => standing?.get(land!.basinOf[cellAt(land!.spec, p)]));
    view.setBreaks(breaks);
    const slabs: PlacedSlab[] = broken.map(slab => {
      const at = plant.components.get(slab.buildingId)!.position;
      return { slab, x: at.x, y: at.y, ground: plant.terrain ? terrainHeightAt(plant.terrain, at) : 0 };
    });
    view.setSlabDebris(slabs);
    view.setPebbleSpill(pebbleSpill3D(sim, breaks));
    view.setSpills(spillMarks(sim), breaks);
    view.setRunoff(groundRunoff(plant, sim));
    view.setFires(sim && this.places ? fires3D(plant, getCladdingOxidationPower(), this.places, new Set(broken.map(s => s.buildingId))) : []);
    view.setMelts(sim ? melts3D(plant, sim, this.model) : []);
    // Rotors turn and specks change while the simulation's clock does (a slow run may go several frames between steps)
    if (sim && sim.time !== this.lastSimTime) { this.lastSimTime = sim.time; this.clockMoved = t0; }
    view.animate(sim && t0 - this.clockMoved < CLOCK_STOPPED_MS ? shaftSpeeds(plant, sim) : null);
    view.setScreens(id => {
      const c = plant.components.get(id);
      return c?.type === 'controller' ? controllerScreens(c, plant, sim) : null;
    });
    view.setGauges(this.readouts.gauges && sim && this.places ? gauges3D(plant, sim, this.places) : []);
    view.render();
    if (this.places) drawReadouts3D(glass, plant, sim, this.places, breaks, slabs, this.readouts, p => view.project(p), onArrow);
    // Looked up once a frame, however many moves the mouse reports in between
    if (this.hover && this.container) {
      const r = this.container.getBoundingClientRect();
      this.onHover?.(view.planPointAt({ x: this.hover.x - r.left, y: this.hover.y - r.top }));
      this.hover = null;
    }
    this.lastFrameMs = performance.now() - t0;
  }

  private attachPointer(el: HTMLElement): void {
    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || !e.isPrimary) { this.press = null; return; }
      this.press = { id: e.pointerId, x: e.clientX, y: e.clientY };
    });
    el.addEventListener('pointermove', (e) => {
      // Not while a button is down: that is turning or panning the camera
      const resting = e.isPrimary && e.buttons === 0;
      if (resting) this.hover = { x: e.clientX, y: e.clientY };
      const r = el.getBoundingClientRect();
      this.pointer = resting ? { x: e.clientX - r.left, y: e.clientY - r.top } : null;
    });
    el.addEventListener('pointerleave', () => { this.pointer = null; });
    el.addEventListener('pointerup', (e) => {
      const p = this.press;
      this.press = null;
      if (!p || p.id !== e.pointerId || e.button !== 0) return;
      if (Math.hypot(e.clientX - p.x, e.clientY - p.y) > CLICK_SLOP_PX) return;
      this.pickAt(e.clientX, e.clientY);
    });
    el.addEventListener('pointercancel', () => { this.press = null; });
  }

  /** Resolve a click at client coordinates and report it through onPick. */
  pickAt(clientX: number, clientY: number): Pick3DResult {
    const el = this.container;
    if (!el) return { kind: 'none' };
    const r = el.getBoundingClientRect();
    const out = this.hitAt({ x: clientX - r.left, y: clientY - r.top });
    this.onPick?.(out);
    return out;
  }

  /** What is under a point (px from the view's top-left corner); reports nothing. */
  hitAt(point: { x: number; y: number }): Pick3DResult {
    const view = this.view;
    if (!view) return { kind: 'none' };
    const hit: Pick3D | null = view.pick(point);
    let out: Pick3DResult = { kind: 'none' };
    if (hit?.componentId) {
      // The fuel in a barrel drawn with its vessel: the vessel is what is selected and edited
      const c = this.plant?.components.get(hit.componentId) as { isHydraulicOnly?: boolean; containedBy?: string } | undefined;
      out = { kind: 'component', componentId: c?.isHydraulicOnly && c.containedBy ? c.containedBy : hit.componentId };
    } else if (hit?.connectionKey) {
      const conn = this.plant?.connections.find(c => connectionKey(c) === hit.connectionKey);
      if (!conn) {
        // The model was built from this plant's connections, so a miss means the two have drifted apart
        console.error(`[3D view] picked connection ${hit.connectionKey}, which the plant no longer has`);
      } else {
        out = { kind: 'connection', connection: conn };
      }
    }
    return out;
  }
}
