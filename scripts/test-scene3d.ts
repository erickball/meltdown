/**
 * The 3D view's scene model (src/render/scene3d/scene-model.ts) and its live
 * colours (scene-colors.ts), checked headlessly on the shipped presets and
 * the spent-fuel-pool level (terrain, a sunken pool, a sea that is a tank).
 *
 *  - every drawn component yields parts; every number is finite; cylinder
 *    axes are unit vectors; every size is positive; part ids are unique
 *  - every connection the 2.5D view lays as a routed run (a grid plan route,
 *    or a duct's inner pipe carried on inside the vessel it is welded to)
 *    is a tube whose two ends stand on the surfaces of the components it
 *    joins (a probe a few cm either side of the end is inside / outside)
 *  - the bounds hold every part
 *  - sceneSignature is stable, and changes when a component moves
 *  - with a simulation built from the plant, every part with a colour
 *    source gets a colour, in range
 *
 * Run: npx tsx scripts/test-scene3d.ts
 */
import { breakMarks3D } from '../src/render/scene3d/break-marks';
import { drainedPipes, pebbleLevels } from '../src/render/scene3d/pebble-levels';
import { pebbleFlight, pebbleSpill3D } from '../src/render/scene3d/pebble-marks';
import { applyScriptedBurst } from '../src/simulation/operators/burst-operator';
import * as fs from 'fs';
import * as path from 'path';
import { distinctPresets } from './lib/presets';
import { fileURLToPath } from 'url';
import { deserializePlantDesign } from '../src/simulation/serialization';
import { createSimulationFromPlant } from '../src/simulation';
import { GridView } from '../src/render/grid-view';
import { crossVesselJoint } from '../src/render/grid-geometry';
import { ConstructionManager } from '../src/construction/construction-manager';
import { drawnWithCore } from '../src/pebble-chute';
import { emptyGasComposition } from '../src/simulation/gas-properties';
import { cellAt, terrainHeightAt } from '../src/simulation/terrain';
import { groundRunoff } from '../src/render/runoff';
import { buildScene3D, sceneSignature, connectionKey, perpendiculars, sharesWall } from '../src/render/scene3d/scene-model';
import { buildingFloorUnder, foundationsFor } from '../src/render/scene3d/foundations';
import { fluidMixture, partColors } from '../src/render/scene3d/scene-colors';
import type { CylinderPart, DuctPart, DuctSection, Part3D, Vec3, Scene3DModel } from '../src/render/scene3d/types';
import { tubeGeometry } from '../src/render/scene3d/pipework';
import { controllerScreens, loopReadings } from '../src/render/scene3d/controller-display';
import { hotStrengthFactor } from '../src/simulation/materials';
import { gauges3D, halfStrengthK, heatColor } from '../src/render/scene3d/gauges';
import { fireIntensity, flameHeight, tongueGrown } from '../src/render/fire-fx';
import { fires3D } from '../src/render/scene3d/fires';
import { exposedFuelPeak, poolReadout } from '../src/render/pool-readout';
import { rackSections } from '../src/simulation/rack-sections';
import type { PoolComponent } from '../src/types';
import { ReadoutPlaces } from '../src/render/scene3d/readouts';
import { easeJogs } from '../src/render/scene3d/pipe-jogs';
import { shaftSpeeds } from '../src/render/scene3d/shaft-speed';
import { exhaustDucts } from '../src/render/scene3d/exhaust';
import { buildingWallThicknessM, findPlantConnectionForFlowId } from '../src/render/components';
import { nodeLiquidLevelFraction, nodePhaseLayers } from '../src/simulation/operators/control-system';
import type { BuildingComponent, Connection, Fluid, HeatExchangerComponent, PlantComponent, PlantState, WarehouseComponent } from '../src/types';

const HERE = path.dirname(fileURLToPath(import.meta.url));

let failures = 0;
function check(name: string, ok: boolean, detail?: string): void {
  if (ok) {
    console.log(`  ok   ${name}`);
  } else {
    failures++;
    console.log(`  FAIL ${name}${detail ? ` - ${detail}` : ''}`);
  }
}
const fmt = (p: Vec3) => `(${p.x.toFixed(2)},${p.y.toFixed(2)},${p.z.toFixed(2)})`;

// ---------------------------------------------------------------------------
// Geometry the test checks against, written independently of the model's
// ray casting: is a point inside a part (taken as solid)?
// ---------------------------------------------------------------------------

const dot = (a: Vec3, b: Vec3) => a.x * b.x + a.y * b.y + a.z * b.z;
const sub = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });

function inside(part: Part3D, p: Vec3): boolean {
  switch (part.shape) {
    case 'cylinder': {
      const [e1, e2] = perpendiculars(part.axis);
      const q = sub(p, part.base);
      const s = dot(q, part.axis);
      const rr = Math.hypot(dot(q, e1), dot(q, e2));
      const r0 = part.radius, r1 = part.radiusEnd ?? part.radius;
      if (s >= 0 && s <= part.length) return rr <= r0 + (r1 - r0) * s / part.length;
      if (s < 0 && part.capBase === 'dome') return (rr / r0) ** 2 + (s / (r0 / 2)) ** 2 <= 1;
      if (s > part.length && part.capEnd === 'dome') return (rr / r1) ** 2 + ((s - part.length) / (r1 / 2)) ** 2 <= 1;
      return false;
    }
    case 'box': {
      const yaw = part.yaw ?? 0;
      const dx = p.x - part.center.x, dy = p.y - part.center.y;
      const lx = Math.cos(-yaw) * dx - Math.sin(-yaw) * dy;
      const ly = Math.sin(-yaw) * dx + Math.cos(-yaw) * dy;
      return Math.abs(lx) <= part.size.x / 2 && Math.abs(ly) <= part.size.y / 2 && Math.abs(p.z - part.center.z) <= part.size.z / 2;
    }
    case 'tube': {
      // Inside a straight leg's cylinder (not the round end beyond a leg's end)
      for (let i = 1; i < part.path.length; i++) {
        const a = part.path[i - 1], b = part.path[i];
        const ab = sub(b, a);
        const L2 = dot(ab, ab);
        const t = dot(sub(p, a), ab) / L2;
        if (t < 0 || t > 1) continue;
        const c = { x: a.x + ab.x * t, y: a.y + ab.y * t, z: a.z + ab.z * t };
        if (Math.hypot(p.x - c.x, p.y - c.y, p.z - c.z) <= part.radius) return true;
      }
      return false;
    }
    case 'duct':
    case 'surface':
    case 'solids':   // detail: no pipe stands on it
      return false;
  }
}

/** Probe directions: the six axes and the eight diagonals. */
const PROBES: Vec3[] = [];
for (const v of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) PROBES.push({ x: v[0], y: v[1], z: v[2] });
for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) {
  const n = Math.sqrt(3);
  PROBES.push({ x: sx / n, y: sy / n, z: sz / n });
}

/** Within `delta` of the surface of the parts: some probe that far away is inside them and some is outside. */
function onSurface(parts: Part3D[], p: Vec3, delta: number): boolean {
  let anyIn = false, anyOut = false;
  for (const d of PROBES) {
    const q = { x: p.x + d.x * delta, y: p.y + d.y * delta, z: p.z + d.z * delta };
    if (parts.some(part => inside(part, q))) anyIn = true; else anyOut = true;
  }
  return anyIn && anyOut;
}

/** The parts a nozzle of this component may stand on: its own, less pads and surfaces, and a pebble core's chute and reflector, which pass down through the opening in the barrel's bottom (the hot gas leaves through the graphite). */
function standingParts(model: Scene3DModel, id: string): Part3D[] {
  return model.parts.filter(p => p.componentId === id && !p.id.startsWith('pad:') && !/:((fuel-)?chute|reflector)$/.test(p.id) && p.shape !== 'surface');
}

// ---------------------------------------------------------------------------
// Structural checks
// ---------------------------------------------------------------------------

function allNumbersFinite(v: unknown, at: string, bad: string[]): void {
  if (typeof v === 'number') { if (!Number.isFinite(v)) bad.push(`${at}=${v}`); return; }
  if (Array.isArray(v)) { v.forEach((x, i) => allNumbersFinite(x, `${at}[${i}]`, bad)); return; }
  if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) allNumbersFinite(x, `${at}.${k}`, bad);
}

function sizeProblems(part: Part3D): string | null {
  switch (part.shape) {
    case 'cylinder': {
      const n = Math.hypot(part.axis.x, part.axis.y, part.axis.z);
      if (Math.abs(n - 1) > 1e-9) return `axis length ${n}`;
      if (!(part.radius > 0) || !(part.length > 0)) return `radius ${part.radius} length ${part.length}`;
      if (part.radiusEnd !== undefined && !(part.radiusEnd >= 0)) return `radiusEnd ${part.radiusEnd}`;
      if (part.wall !== undefined && !(part.wall > 0)) return `wall ${part.wall}`;
      return null;
    }
    case 'box':
      if (!(part.size.x > 0 && part.size.y > 0 && part.size.z > 0)) return `size ${fmt(part.size)}`;
      if (part.wall !== undefined && !(part.wall > 0)) return `wall ${part.wall}`;
      return null;
    case 'tube':
      if (!(part.radius > 0)) return `radius ${part.radius}`;
      if (part.path.length < 2) return `${part.path.length} path points`;
      if (!(part.wall > 0 && part.wall < part.radius)) return `wall ${part.wall} of radius ${part.radius}`;
      return null;
    case 'duct': {
      if (part.sections.length < 2) return `${part.sections.length} sections`;
      if (Math.abs(dot(part.axis, part.across)) > 1e-9) return 'axis and across not perpendicular';
      const s0 = part.sections[0].s, s1 = part.sections[part.sections.length - 1].s;
      for (const [i, q] of part.sections.entries()) {
        if (!(q.halfWidth > 0 && q.halfHeight > 0 && q.round >= 0 && q.round <= 1) || (i > 0 && !(q.s > part.sections[i - 1].s))) return `section ${JSON.stringify(q)}`;
      }
      const loose = part.ribs.find(r => !(r.height > 0 && r.thickness > 0 && r.s - r.thickness / 2 > s0 && r.s + r.thickness / 2 < s1));
      return loose ? `rib ${JSON.stringify(loose)}` : null;
    }
    case 'surface':
      return part.outline.length >= 3 ? null : `${part.outline.length} outline points`;
    case 'solids':
      if (part.solids.length === 0) return 'no solids';
      for (const [i, s] of part.solids.entries()) {
        const ok = s.kind === 'cylinder' ? s.radius > 0 && (s.radiusEnd ?? 1) > 0 && s.length > 0 && Math.abs(Math.hypot(s.axis.x, s.axis.y, s.axis.z) - 1) < 1e-9
          : s.kind === 'box' ? s.size.x > 0 && s.size.y > 0 && s.size.z > 0
          : s.kind === 'ring' ? s.tube > 0 && s.radius > s.tube && Math.abs(Math.hypot(s.axis.x, s.axis.y, s.axis.z) - 1) < 1e-9
          : s.kind === 'plate' ? s.thickness > 0 && s.outline.length >= 3 && planArea(s.outline) > 0 && s.outline.every(q => q.z === s.outline[0].z)
          : s.kind === 'block' ? [...s.lower, ...s.upper].every(q => Number.isFinite(q.x + q.y + q.z)) && s.lower.every((q, k) => s.upper[k].z > q.z)
          : s.innerRadius > 0 && s.outerRadius > s.innerRadius && s.chord > 0 && s.thickness > 0 && s.count >= 1;
        if (!ok) return `solid ${i} ${JSON.stringify(s)}`;
      }
      return null;
  }
}

/** Signed plan area of an outline: positive when counter-clockwise from above. */
function planArea(o: Vec3[]): number {
  return o.reduce((sum, a, i) => { const b = o[(i + 1) % o.length]; return sum + (a.x * b.y - b.x * a.y) / 2; }, 0);
}

/** Whether a plan path passes through a rectangle. */
function crossesRect(path: Vec3[], x0: number, y0: number, x1: number, y1: number): boolean {
  return path.some((a, i) => {
    const b = path[i + 1];
    if (!b) return false;
    for (let k = 0; k <= 200; k++) {
      const x = a.x + (b.x - a.x) * k / 200, y = a.y + (b.y - a.y) * k / 200;
      if (x > x0 && x < x1 && y > y0 && y < y1) return true;
    }
    return false;
  });
}

/** Points a part reaches (conservative), to test the bounds against. */
function extremePoints(part: Part3D): Vec3[] {
  switch (part.shape) {
    case 'cylinder': {
      const [e1, e2] = perpendiculars(part.axis);
      const out: Vec3[] = [];
      const before = part.capBase === 'dome' ? part.radius / 2 : 0;
      const after = part.capEnd === 'dome' ? (part.radiusEnd ?? part.radius) / 2 : 0;
      for (const [s, r] of [[-before, part.radius], [0, part.radius], [part.length, part.radiusEnd ?? part.radius], [part.length + after, part.radiusEnd ?? part.radius]]) {
        const rr = (s === -before && before > 0) || (s === part.length + after && after > 0) ? 0 : r;
        for (let k = 0; k < 8; k++) {
          const a = (2 * Math.PI * k) / 8;
          out.push({
            x: part.base.x + part.axis.x * s + rr * (Math.cos(a) * e1.x + Math.sin(a) * e2.x),
            y: part.base.y + part.axis.y * s + rr * (Math.cos(a) * e1.y + Math.sin(a) * e2.y),
            z: part.base.z + part.axis.z * s + rr * (Math.cos(a) * e1.z + Math.sin(a) * e2.z),
          });
        }
      }
      return out;
    }
    case 'box': {
      const out: Vec3[] = [];
      const yaw = part.yaw ?? 0;
      for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) {
        const lx = sx * part.size.x / 2, ly = sy * part.size.y / 2;
        out.push({
          x: part.center.x + Math.cos(yaw) * lx - Math.sin(yaw) * ly,
          y: part.center.y + Math.sin(yaw) * lx + Math.cos(yaw) * ly,
          z: part.center.z + sz * part.size.z / 2,
        });
      }
      return out;
    }
    case 'tube':
      return part.path.flatMap(q => PROBES.map(d => ({ x: q.x + d.x * part.radius, y: q.y + d.y * part.radius, z: q.z + d.z * part.radius })));
    case 'duct':
      return part.sections.flatMap(q => ductCorners(part, q));
    case 'surface':
      return part.outline;
    case 'solids':
      return part.solids.flatMap((s): Vec3[] => {
        const own = { id: part.id, material: part.material };
        if (s.kind === 'cylinder') return extremePoints({ ...own, ...s, shape: 'cylinder' });
        if (s.kind === 'box') return extremePoints({ ...own, ...s, shape: 'box' });
        if (s.kind === 'ring') return extremePoints({ ...own, shape: 'cylinder', base: s.center, axis: s.axis, length: s.tube, radius: s.radius + s.tube });
        if (s.kind === 'plate') return s.outline.flatMap(q => [q, { ...q, z: q.z + s.thickness }]);
        if (s.kind === 'block') return [...s.lower, ...s.upper];
        return extremePoints({ ...own, shape: 'cylinder', base: s.base, axis: s.axis, length: 1e-3, radius: s.outerRadius });
      });
  }
}

/** The four corners of the box round a duct's outline at one of its sections. */
function ductCorners(d: DuctPart, q: DuctSection): Vec3[] {
  const a = d.axis, e = d.across;
  const up = { x: a.y * e.z - a.z * e.y, y: a.z * e.x - a.x * e.z, z: a.x * e.y - a.y * e.x };
  return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([i, j]) => {
    const u = q.x + i * q.halfWidth, v = q.y + j * q.halfHeight;
    return { x: d.origin.x + a.x * q.s + e.x * u + up.x * v, y: d.origin.y + a.y * q.s + e.y * u + up.y * v, z: d.origin.z + a.z * q.s + e.z * u + up.z * v };
  });
}

/** Connections the 2.5D view lays as a routed run, with the plant's grid routes (canvas.ts computeConnectionRun). */
function routedConnections(plant: PlantState): Connection[] {
  const grid = new GridView();
  const runs = grid.planRuns(plant);
  const out: Connection[] = [];
  for (const conn of plant.connections) {
    const from = plant.components.get(conn.fromComponentId);
    const to = plant.components.get(conn.toComponentId);
    if (!from || !to) continue;
    if (!from.ports.some(p => p.id === conn.fromPortId) || !to.ports.some(p => p.id === conn.toPortId)) continue;
    const joint = crossVesselJoint(conn, plant);
    if (joint) {
      if (joint.kind === 'inside' && !joint.crossVesselPortId.includes('annulus')) out.push(conn);
      continue;
    }
    const cv = from.type === 'crossVessel' ? from : to.type === 'crossVessel' ? to : undefined;
    const mate = cv ? (cv as { targetComponentId?: string }).targetComponentId : undefined;
    if (mate && (mate === from.id || mate === to.id)) continue;
    const plan = runs.get(conn);
    if (plan && plan.length >= 2) out.push(conn);
  }
  return out;
}

function loadPlant(rel: string): PlantState {
  return deserializePlantDesign(JSON.parse(fs.readFileSync(path.join(HERE, rel), 'utf8')));
}

function checkPlant(name: string, rel: string, withSim: boolean, edit?: (plant: PlantState) => void): void {
  console.log(`\n${name} (${rel})`);
  const plant = loadPlant(rel);
  edit?.(plant);
  const model = buildScene3D(plant);

  const drawn = Array.from(plant.components.values()).filter(c => !(c as { isHydraulicOnly?: boolean }).isHydraulicOnly);
  const partless = drawn.filter(c => !model.parts.some(p => p.componentId === c.id)).map(c => `${c.id} (${c.type})`);
  check(`every drawn component yields parts (${drawn.length} components, ${model.parts.length} parts)`, partless.length === 0, partless.join(', '));

  const bad: string[] = [];
  allNumbersFinite(model, 'model', bad);
  check('every number is finite', bad.length === 0, bad.slice(0, 5).join(', '));

  const sizes = model.parts.map(p => [p.id, sizeProblems(p)] as const).filter(([, s]) => s !== null);
  check('unit axes, positive sizes', sizes.length === 0, sizes.slice(0, 5).map(([id, s]) => `${id}: ${s}`).join('; '));

  const ids = new Set<string>();
  const dup = model.parts.filter(p => (ids.has(p.id) ? true : (ids.add(p.id), false))).map(p => p.id);
  check('part ids are unique', dup.length === 0, dup.slice(0, 5).join(', '));

  const routed = routedConnections(plant);
  const tubes = new Map<string, Part3D>();
  for (const p of model.parts) if (p.shape === 'tube' && p.connectionKey) tubes.set(p.connectionKey, p);
  // An exhaust duct is drawn for these instead (checked in a section of its own)
  const ducted = new Set(exhaustDucts(plant, c => c.elevation ?? 0).flatMap(d => d.connections));
  const noTube: string[] = [];
  const offSurface: string[] = [];
  for (const conn of routed) {
    // (nor is a way through the wall two buildings share a pipe)
    if (drawnWithCore(conn, plant.connections, plant.components)) continue;
    if (ducted.has(conn) || sharesWall(plant.components.get(conn.fromComponentId)!, plant.components.get(conn.toComponentId)!)) continue;
    const key = connectionKey(conn);
    const tube = tubes.get(key);
    if (!tube || tube.shape !== 'tube') {
      // A pipe whose own end already stands on what it joins needs no line between: its end is the joint
      const runs = [conn.fromComponentId, conn.toComponentId].map(id => model.parts.find(p => p.id === `${id}:run`));
      const met = runs.every(q => q) || runs.some(q => q?.shape === 'tube' && (q.ends || model.parts.some(p => p.id.startsWith(`flange:${q.componentId}:`))));
      if (!met) noTube.push(key);
      continue;
    }
    for (const [end, compId] of [[tube.path[0], conn.fromComponentId], [tube.path[tube.path.length - 1], conn.toComponentId]] as const) {
      const comp = plant.components.get(compId) as PlantComponent;
      // A tank that is a terrain water body has nothing solid: its nozzle is the plan anchor
      if (comp.type === 'tank' && (comp as { waterBody?: string }).waterBody) continue;
      if (comp.type === 'pipe') {
        // A pipe's nozzle is its run's end (a connection elevation is measured
        // from the pipe's bottom, so it may sit off the centreline, inside the bore)
        const run = standingParts(model, compId).find(p => p.shape === 'tube');
        const ok = !!run && run.shape === 'tube' && [run.path[0], run.path[run.path.length - 1]].some(q =>
          Math.hypot(q.x - end.x, q.y - end.y, q.z - end.z) <= run.radius + 0.05);
        if (!ok) offSurface.push(`${key} at pipe ${compId} ${fmt(end)}`);
        continue;
      }
      if (!onSurface(standingParts(model, compId), end, 0.05)) offSurface.push(`${key} at ${compId} ${fmt(end)}`);
    }
  }
  check(`each of ${routed.length} routed connections is a tube`, noTube.length === 0, noTube.slice(0, 5).join('; '));
  check('every routed tube ends on the surfaces of the components it joins', offSurface.length === 0,
    `${offSurface.length} ends off: ${offSurface.slice(0, 6).join('; ')}`);

  const eps = 1e-6;
  const outside: string[] = [];
  for (const p of model.parts) {
    for (const q of extremePoints(p)) {
      if (q.x < model.bounds.min.x - eps || q.y < model.bounds.min.y - eps || q.z < model.bounds.min.z - eps ||
          q.x > model.bounds.max.x + eps || q.y > model.bounds.max.y + eps || q.z > model.bounds.max.z + eps) {
        outside.push(`${p.id} ${fmt(q)}`);
        break;
      }
    }
  }
  check('the bounds hold every part', outside.length === 0, outside.slice(0, 5).join('; '));

  // Cutaway: shells are cut, not see-through; what they hold is not cut
  const seeThrough = model.parts.filter(p => p.opacity !== undefined && p.shape !== 'surface').map(p => p.id);
  check('no shell relies on opacity (shells are cut away instead)', seeThrough.length === 0, seeThrough.slice(0, 5).join(', '));
  const levelUncut = model.parts.filter(p => p.showsLevel && !p.cutaway).map(p => p.id);
  check('every shell that shows a level is cut away', levelUncut.length === 0, levelUncut.slice(0, 5).join(', '));
  const containers = new Set(drawn.filter(c => c.containedBy).map(c => c.containedBy!));
  const closedContainers = [...containers].filter(id => {
    const own = model.parts.filter(p => p.componentId === id && !p.id.startsWith('pad:'));
    return own.length > 0 && !own.some(p => p.cutaway);
  });
  check(`every component something stands inside is cut away (${containers.size})`, closedContainers.length === 0, closedContainers.join(', '));
  const CUT_TYPES = new Set(['building', 'vessel', 'reactorVessel', 'tank', 'heatExchanger', 'condenser', 'coreBarrel', 'separator', 'iceCondenser', 'crossVessel', 'turbine-generator', 'warehouse', 'pool']);
  const wrongCut = model.parts.filter(p => p.cutaway && p.componentId && !CUT_TYPES.has(plant.components.get(p.componentId)!.type))
    .map(p => `${p.id} (${plant.components.get(p.componentId!)!.type})`);
  check('only shells are cut (no pipe, pump, valve or electrical part)', wrongCut.length === 0, wrongCut.slice(0, 5).join(', '));
  for (const t of drawn.filter(c => c.type === 'turbine-generator')) {
    const own = model.parts.filter(p => p.componentId === t.id && !p.id.startsWith('pad:'));
    const casing = own.filter(p => p.id.startsWith(`${t.id}:casing`));
    check(`${t.id}: every casing section is coloured, hollow and opened along the shaft`, casing.length > 1 && casing.every(p =>
      p.shape === 'cylinder' && p.color && p.wall && p.cutaway && p.cutawayShaft));
    // The rotor turns inside its casing: no blade tip reaches the inner wall
    const rotor = own.find(p => p.id === `${t.id}:rotor`);
    const rubs = rotor?.shape !== 'solids' ? ['no rotor'] : rotor.solids.flatMap(s => {
      if (s.kind !== 'blades') return [];
      const at = Math.abs(s.base.x - (casing[0] as { base: Vec3 }).base.x);
      const room = casing.flatMap(p => {
        if (p.shape !== 'cylinder') return [];
        const u = at - Math.abs(p.base.x - (casing[0] as { base: Vec3 }).base.x);
        return u >= 0 && u <= p.length ? [p.radius + ((p.radiusEnd ?? p.radius) - p.radius) * u / p.length - p.wall!] : [];
      });
      return room.length > 0 && s.outerRadius < Math.min(...room) ? [] : [`row at ${at.toFixed(2)} m`];
    });
    check(`${t.id}: every blade row clears the casing`, rubs.length === 0, rubs.join(', '));
  }
  const cutWrongly = model.parts.filter(p => p.cutaway && (p.material === 'fuel' || p.shape === 'tube' || p.shape === 'surface')).map(p => p.id);
  check('fuel, pipe runs and water surfaces are never cut', cutWrongly.length === 0, cutWrongly.slice(0, 5).join(', '));
  const badWhole = model.parts.filter(p => (p.cutawayWhole || p.cutawayCentre) && !p.cutaway).map(p => p.id)
    .concat(model.parts.filter(p => p.cutawayWhole && !p.cutawayCentre).map(p => `${p.id} (no centre)`));
  check('cutawayWhole / cutawayCentre only with cutaway, and a whole-hidden piece names its centre', badWhole.length === 0, badWhole.slice(0, 5).join(', '));
  const vesselShells = model.parts.filter(p => p.id.endsWith(':shell') && p.componentId &&
    ['vessel', 'reactorVessel', 'tank', 'heatExchanger', 'condenser', 'building', 'crossVessel'].includes(plant.components.get(p.componentId)!.type));
  check(`every vessel, tank, HX, condenser, building and cross-vessel shell is cut (${vesselShells.length})`,
    vesselShells.every(p => p.cutaway), vesselShells.filter(p => !p.cutaway).map(p => p.id).slice(0, 5).join(', '));
  check('ground: terrain when the plant has one, else a flat plane round the plant',
    plant.terrain ? model.ground.terrain === plant.terrain && !model.ground.flat
      : !!model.ground.flat && model.ground.flat.x0 < model.bounds.min.x && model.ground.flat.x1 > model.bounds.max.x &&
        model.ground.flat.y0 < model.bounds.min.y && model.ground.flat.y1 > model.bounds.max.y);

  // Signature
  const sig = sceneSignature(plant);
  check('sceneSignature is stable', sig === sceneSignature(plant));
  const mover = drawn.find(c => c.type !== 'pipe')!;
  const was = mover.position;
  mover.position = { x: was.x + 3, y: was.y };
  const moved = sceneSignature(plant);
  mover.position = was;
  check(`sceneSignature changes when ${mover.id} moves`, moved !== sig);
  check('...and is back when it returns', sceneSignature(plant) === sig);
  const conn0 = plant.connections[0];
  if (conn0) {
    const savedRoute = conn0.route;
    conn0.route = [{ x: 0, y: 0 }, { x: 5, y: 0 }];
    check('sceneSignature changes when a connection is re-routed', sceneSignature(plant) !== sig);
    conn0.route = savedRoute;
  }
  {
    const t0 = performance.now();
    for (let i = 0; i < 50; i++) sceneSignature(plant);
    const sigMs = (performance.now() - t0) / 50;
    const t1 = performance.now();
    for (let i = 0; i < 5; i++) buildScene3D(plant);
    const buildMs = (performance.now() - t1) / 5;
    check(`signature (${sigMs.toFixed(3)} ms) is cheaper than a rebuild (${buildMs.toFixed(2)} ms, routes cached)`, sigMs < buildMs);
  }

  // Colours
  const sources = model.parts.filter(p => p.color);
  const nullColours = partColors(model, plant, null);
  check(`partColors without a simulation runs (${nullColours.size} of ${sources.length} coloured from display fluids)`, true);
  if (withSim) {
    const sim = createSimulationFromPlant(plant);
    const colours = partColors(model, plant, sim);
    const missing = sources.filter(p => !colours.has(p.id)).map(p => `${p.id} <- ${JSON.stringify(p.color)}`);
    check(`partColors gives every one of ${sources.length} coloured parts a colour`, missing.length === 0, missing.slice(0, 6).join('; '));
    const outOfRange = Array.from(colours.entries()).filter(([, c]) =>
      ![c.r, c.g, c.b, c.glow].every(v => Number.isFinite(v) && v >= 0 && v <= 1)).map(([id, c]) => `${id} ${JSON.stringify(c)}`);
    check('every colour is in 0..1', outOfRange.length === 0, outOfRange.slice(0, 5).join('; '));
    // Building the simulation names every component's node: the model is
    // rebuilt once for that, and the rebuilt model colours just the same
    const rebuilt = buildScene3D(plant);
    const colours2 = partColors(rebuilt, plant, sim);
    check('a model rebuilt after the simulation exists is coloured fully too',
      rebuilt.parts.filter(p => p.color).every(p => colours2.has(p.id)));
  }
}

checkPlant('Xe-100', '../src/presets/xe100.json', true);
checkPlant('PWR', '../src/presets/pwr.json', true);
checkPlant('4-loop PWR', '../src/presets/w4loop.json', true);
// The level ships unpiped: lay the lines a player would (sea -> tank B, tank
// A -> pool), so runs across sloping terrain and to a sea are exercised
checkPlant('Spent-fuel pool level, piped (terrain, sunken pool, sea tank)', '../src/game-mode/levels/spent-fuel-pool.json', true, plant => {
  plant.connections.push(
    { fromComponentId: 'sea', fromPortId: 'sea-out', toComponentId: 'tank-b', toPortId: 'tank-b-out', fromElevation: 0.5, toElevation: 0.5, flowArea: 0.05, length: 170 },
    { fromComponentId: 'tank-a', fromPortId: 'tank-a-out', toComponentId: 'pool', toPortId: 'pool-makeup-e', fromElevation: 0.5, toElevation: 10, flowArea: 0.05, length: 50 },
  );
});
{
  console.log('\nTerrain placement');
  const plant = loadPlant('../src/game-mode/levels/spent-fuel-pool.json');
  const model = buildScene3D(plant);
  const tank = plant.components.get('tank-a')!;
  const shell = model.parts.find(p => p.id === 'tank-a:shell');
  const ground = terrainHeightAt(plant.terrain, tank.position);
  check('a tank stands at its local ground plus its elevation', !!shell && shell.shape === 'cylinder' &&
    Math.abs(shell.base.z - (ground + (tank.elevation ?? 0))) < 1e-9, shell && shell.shape === 'cylinder' ? `base ${shell.base.z} ground ${ground}` : 'no shell');
  const pool = plant.components.get('pool') as PlantComponent & { depth: number };
  const walls = model.parts.find(p => p.id === 'pool:walls');
  const poolGround = terrainHeightAt(plant.terrain, pool.position);
  check('a pool sunk by its depth has its rim at grade', !!walls && walls.shape === 'box' &&
    Math.abs(walls.center.z + walls.size.z / 2 - (poolGround + (pool.elevation ?? 0) + pool.depth)) < 1e-9);
  const sea = model.parts.find(p => p.id === 'water:sea');
  check('the sea is a water surface coloured from the tank that is it', !!sea && sea.shape === 'surface' &&
    sea.componentId === 'sea' && sea.color?.kind === 'flowNode' && sea.waterBody === 'sea');
  const half = ((pool as { side?: number }).side || 12) / 2;
  check('the ground is cut away over the sunken pool', !!model.ground.holes?.some(h =>
    Math.abs(h.x0 - (pool.position.x - half)) < 1e-9 && Math.abs(h.y1 - (pool.position.y + half)) < 1e-9));
  check('the pool\'s walls are cut away and its floor is not, with the earth behind them',
    !!walls?.cutaway && walls.shape === 'box' && walls.basin === true && !!model.ground.holes?.some(h => h.earthTo !== undefined && Math.abs(h.earthTo - (walls.center.z - walls.size.z / 2)) < 1e-9));
  // Live heights: the pool's water at its node's level across its depth, the sea at its body's surface
  const sim = createSimulationFromPlant(plant);
  const colours = partColors(model, plant, sim);
  const water = model.parts.find(p => p.id === 'pool:water');
  const wc = colours.get('pool:water');
  check('the pool\'s water says how much of it is vapour', !!wc?.boil && wc.boil.below >= 0 && wc.boil.above >= 0 && wc.boil.above < 1, JSON.stringify(wc?.boil));
  check('the pool water stands between its floor and rim', !!water && water.shape === 'surface' && !!water.levelRange &&
    wc?.surfaceZ !== undefined && wc.surfaceZ >= water.levelRange.bottom && wc.surfaceZ <= water.levelRange.top,
    `z ${wc?.surfaceZ}`);
  const seaBody = sim.surfaceWater?.bodies.get('sea');
  check('the sea surface follows its body', !!seaBody && colours.get('water:sea')?.surfaceZ === seaBody.surface);

  // The aftershock's crack: on the wall it faces, from the ground up, with the water coming down on the terrace
  {
    const none = breakMarks3D(plant, sim, model, () => undefined);
    const tear = plant.scenario!.events.flatMap(e => e.actions).find(a => a.kind === 'burst') as { area: number; elevation: number; openingHeight: number; bearing: number };
    applyScriptedBurst(sim, 'pool', tear);
    const conn = sim.flowConnections.find(c => c.id === 'break-pool')!;
    conn.massFlowRate = 100;
    const [m] = breakMarks3D(plant, sim, model, () => undefined);
    const foot = terrainHeightAt(plant.terrain, { x: pool.position.x, y: pool.position.y - half - 1.5 });
    check('nothing is broken before the aftershock', none.length === 0);
    check('the crack is on the pool\'s bare face', !!m && Math.abs(m.foot.x - pool.position.x) < 1e-6 && Math.abs(m.foot.y - (pool.position.y - half)) < 1e-6 && m.out.y < -0.999, JSON.stringify(m));
    check('it runs from just over the ground toward the rim, wet up to the water', !!m && m.foot.z > foot && m.foot.z < foot + 1 && m.top > m.wet && m.wet > m.foot.z && m.liquid, JSON.stringify(m));
    check('the water comes down on the ground, at the speed the flow and the opening make', !!m && Math.abs(m.land - foot) < 1e-9 && m.speed > 1 && m.area === tear.area, JSON.stringify(m));
    const raised = breakMarks3D(plant, sim, model, () => foot + 0.2)[0];
    check('or on the water standing there', Math.abs(raised.land - (foot + 0.2)) < 1e-9);

    // It runs off over the ground to where the simulation puts it
    const ground = (p: { x: number; y: number }) => terrainHeightAt(plant.terrain, p);
    const [dry] = groundRunoff(plant, sim), hollow = sim.terrain!.basins[sim.terrain!.basinOf[cellAt(plant.terrain, pool.position)]];
    check('the leak runs from the foot of the cracked wall', !!dry && Math.hypot(dry.path[0].x - m.foot.x, dry.path[0].y - m.foot.y) < 1e-6 && dry.width > 0 && dry.speed > 0, JSON.stringify(dry?.path[0]));
    const end = dry.path[dry.path.length - 1];
    check('down to the bottom of the hollow its water is put in', Math.abs(ground(end) - hollow.sinkHeight) < 1e-6 && ground(end) < ground(dry.path[0]), `${ground(end)} against ${hollow.sinkHeight}`);
    const inPool = dry.path.slice(1).filter(p => Math.abs(p.x - pool.position.x) < half && Math.abs(p.y - pool.position.y) < half);
    check('and not back through the pool', inPool.length === 0);
    sim.surfaceWater!.volumes.set(hollow.id, 60);
    const [wet] = groundRunoff(plant, sim);
    check('with water standing there, only to its edge', !!wet && wet.path.length < dry.path.length && ground(wet.path[wet.meets]) < wet.surface && ground(wet.path[wet.meets - 1]) >= wet.surface);
    conn.massFlowRate = 0;
    check('and nothing runs when nothing leaks', groundRunoff(plant, sim).length === 0);
    sim.surfaceWater!.volumes.delete(hollow.id);
  }

  // The sea lies along the map's east side and runs off its north and south ones; the land is to the west
  check('the sea is open to the north, east and south, and not to the west', sea?.shape === 'surface' &&
    JSON.stringify(Object.keys(sea.openSides ?? {}).sort()) === '["east","north","south"]', JSON.stringify(sea?.shape === 'surface' && sea.openSides));

  // Water left on the ground: every hollow has its drainage to stand in
  check('the ground knows its hollows', model.ground.drainage?.basins.some(b => !b.water) === true);

  // A pipe laid from a tank meets it on the wall it leaves by, with no loop at either end and none of it inside the tank
  for (const [from, to, zFrom, zTo] of [['tank-a-out', 'pool-makeup-e', 3.5, 11], ['tank-a-out', 'tank-b-out', 3.5, 3], ['tank-b-out', 'pool-makeup-e', 0.4, 11]] as const) {
    const design = loadPlant('../src/game-mode/levels/spent-fuel-pool.json');
    const parts = [...design.components], lines = [...design.connections];
    const cm = new ConstructionManager(design);   // (it clears the plant it is handed)
    for (const [id, c] of parts) design.components.set(id, c);
    design.connections = lines;
    const laid = cm.createConnectionWithPipe(from, to, 0.07, 50, zFrom, zTo);
    const drawn = buildScene3D(design);
    const tubes = drawn.parts.filter(p => p.shape === 'tube');
    const loops = tubes.filter(t => t.shape === 'tube' && t.path.length > 3 && Math.hypot(t.path[0].x - t.path[t.path.length - 1].x, t.path[0].y - t.path[t.path.length - 1].y) < 1);
    check(`${from} to ${to}: no loop where the pipe meets its ends`, laid && tubes.length > 0 && loops.length === 0, loops.map(t => t.id).join(', '));
    const tank = drawn.parts.find(p => p.id === `${from.slice(0, 6)}:shell`)!;
    const mids = tubes.flatMap(t => t.shape === 'tube' ? t.path.slice(1).map((q, i) => ({ x: (q.x + t.path[i].x) / 2, y: (q.y + t.path[i].y) / 2, z: (q.z + t.path[i].z) / 2 })) : []);
    check(`${from} to ${to}: no pipe runs through the tank`, mids.every(q => !inside(tank, q)));
    check(`${from} to ${to}: the pipe has a nozzle on the tank`, tubes.some(t => t.shape === 'tube' && t.ends?.from === 'nozzle' && onSurface([tank], t.path[0], 0.05)));
  }

  // A tank set into its pad shows its floor over the pad, and still stands where it stood
  for (const id of ['tank-a', 'tank-b']) {
    const own = model.parts.find(p => p.id === `${id}:shell`), pad = model.parts.find(p => p.id === `pad:${id}`);
    const over = own?.shape === 'cylinder' && pad?.shape === 'box' && own.floorAt !== undefined
      ? own.base.z + own.floorAt - (pad.center.z + pad.size.z / 2) : NaN;
    check(`${id}: its floor shows just over its pad`, over > 0 && over < 0.05, `${over} m`);
  }

  // The pool's water is seen through, and what stands in it knows it
  check('the pool water is see-through', water?.opacity !== undefined && water.opacity < 0.5);
  const inPool = model.parts.filter(p => p.componentId === 'pool' && p !== water);
  const slab = inPool.find(p => p.id === 'pool:cover'), pit = inPool.find(p => p.id === 'pool:walls');
  check(`everything in the pool is under its water (${inPool.length})`, inPool.length >= 4 && inPool.every(p => p === slab || p.under === 'pool:water'));
  check('its cover lies on its walls and opens with the cutaway', slab?.shape === 'box' && pit?.shape === 'box' && !!slab.cutaway && !!slab.solid
    && Math.abs(slab.center.z - slab.size.z / 2 - (pit.center.z + pit.size.z / 2)) < 1e-9 && slab.size.z === 0.3);
  const coats = inPool.filter(p => p.shape === 'box' && p.skin);
  check('the wall over the fuel and the underside of the cover show how hot they are', coats.length === 2
    && coats.every(p => p.color?.kind === 'solidNode' && sim.thermalNodes.has(p.color.nodeId)), coats.map(p => p.id).join(', '));
  const lengths = model.parts.filter(p => p.id.startsWith('pool:fuel:'));
  const fuel = lengths[lengths.length - 1];
  const stored = plant.components.get('pool') as PlantComponent & { assemblyCount: number; rackHeight: number; rackBottomElevation: number };
  check(`one bundle of rods per stored assembly (${stored.assemblyCount})`, fuel?.shape === 'solids' && fuel.solids.length === stored.assemblyCount);
  if (fuel?.shape === 'solids' && fuel.fill && water?.shape === 'surface') {
    const f = fuel.fill.fill, width = (fuel.solids[0] as { size: Vec3 }).size.x;
    check('the bundles do not touch, and their rods fill them exactly', width < f.groupPitch && Math.abs(f.across * f.pitch - width) < 1e-9 && f.diameter < f.pitch);
    const low = water.levelRange!.bottom + stored.rackBottomElevation, high = low + stored.rackHeight;
    const spans = lengths.map(p => p.shape === 'solids' ? p.solids[0] as { center: Vec3; size: Vec3 } : null!).map(b => [b.center.z - b.size.z / 2, b.center.z + b.size.z / 2]);
    check('they stand within the racks\' own height, one length on top of the next',
      spans[0][0] >= low - 1e-9 && spans[spans.length - 1][1] <= high + 1e-9 && spans.every((b, i) => b[1] > b[0] && (i === 0 || Math.abs(b[0] - spans[i - 1][1]) < 1e-9)));
    check('the fuel is coloured from the racks\' temperature, each length from its own section',
      lengths.every(p => colours.has(p.id)) && colours.has('pool:racks:1'));
  }

  // The yard shows what is left in it, and is drawn anew when that changes
  const yard = plant.components.get('yard') as WarehouseComponent;
  const count = (m: Scene3DModel) => {
    const pipe = m.parts.find(p => p.id === 'yard:pipe');
    return { sticks: pipe?.shape === 'solids' ? pipe.solids.length : 0,
      machines: new Set(m.parts.flatMap(p => /^yard:stock\d+/.exec(p.id) ?? [])).size };
  };
  const full = count(model), sig = sceneSignature(plant);
  check('the yard holds a stick per 20 m of pipe, and each pump and valve', full.sticks === 24 && full.machines === 4, JSON.stringify(full));
  const shed = model.parts.find(p => p.id === 'yard:shed');
  check('the shed opens with the cutaway', !!shed?.cutaway);
  check('what is in the yard selects the yard', model.parts.filter(p => p.id.startsWith('yard:')).every(p => p.componentId === 'yard'));
  const loose = model.parts.filter(p => p.id.startsWith('yard:') && p.shape === 'solids' && shed?.shape === 'box').flatMap(p =>
    p.shape !== 'solids' || shed?.shape !== 'box' ? [] : p.solids.filter(s => s.kind === 'box' &&
      (Math.abs(s.center.x - shed.center.x) + s.size.x / 2 > shed.size.x / 2 || Math.abs(s.center.y - shed.center.y) + s.size.y / 2 > shed.size.y / 2)).map(() => p.id));
  check('nothing in the yard sticks out through its walls', loose.length === 0, loose.join(', '));
  yard.stock.pipeMeters -= 5;
  check('a few metres of pipe that leave the stack as it is do not redraw it', sceneSignature(plant) === sig);
  yard.stock.pipeMeters -= 95;
  yard.stock.components.find(l => l.type === 'pump')!.count -= 1;
  const left = count(buildScene3D(plant));
  check('taking pipe and a pump out of the yard redraws it with less', sceneSignature(plant) !== sig && left.sticks === 19 && left.machines === 3, JSON.stringify(left));
  yard.stock.pipeMeters = 0;
  yard.stock.components = [];
  check('an empty yard is an empty shed', JSON.stringify(count(buildScene3D(plant))) === '{"sticks":0,"machines":0}');
  yard.stock.components = [{ type: 'heatExchanger', count: 40 }];
  yard.stock.pipeMeters = 1e5;
  const heaped = count(buildScene3D(plant));
  check('a yard with more than it has room for fills up and stops', heaped.machines > 0 && heaped.machines < 40 && heaped.sticks < 5000, JSON.stringify(heaped));
}
{
  console.log('\nBuildings and levels');
  const plant = loadPlant('../src/presets/w4loop.json');
  const model = buildScene3D(plant);
  const shells = model.parts.filter(p => p.componentId && plant.components.get(p.componentId)?.type === 'building');
  check(`every building part is cut away and opaque (${shells.length})`,
    shells.length > 0 && shells.every(p => p.cutaway === true && p.opacity === undefined));
  const unroofed = [...plant.components.values()].filter(c => c.type === 'building' && !shells.some(p => p.id === `${c.id}:roof` && p.solid));
  const loose = model.parts.filter(p => p.cutaway && !p.building && plant.components.get(p.componentId ?? '')?.type === 'building');
  check('every building wall, floor and roof says it is one (its shadow falls outdoors only)', loose.length === 0, loose.map(p => p.id).join(', '));
  check('every building has a roof slab', unroofed.length === 0, unroofed.map(c => c.id).join(', '));
  const sim = createSimulationFromPlant(plant);
  const colours = partColors(buildScene3D(plant), plant, sim);
  const pzr = colours.get('pzr-1:shell');
  check('the pressurizer shell shows its level', !!pzr?.liquid && pzr.liquid.fraction > 0 && pzr.liquid.fraction < 1,
    JSON.stringify(pzr?.liquid));
  const flagged = model.parts.filter(p => p.showsLevel).map(p => p.id);
  check('vessel shells show levels, pipe runs do not', flagged.includes('pzr-1:shell') &&
    !model.parts.some(p => p.showsLevel && p.shape === 'tube'));
}
for (const shape of ['cylinder', 'rectangle'] as const) {
  console.log(`\nA ${shape} building divided by floors`);
  // Bottom and top (absolute z) of an upright part
  const span = (p: Part3D | undefined): [number, number] => p?.shape === 'cylinder' ? [p.base.z, p.base.z + p.length]
    : p?.shape === 'box' ? [p.center.z - p.size.z / 2, p.center.z + p.size.z / 2] : [NaN, NaN];
  const spans = (p: Part3D | undefined, z0: number, z1: number) => {
    const [a, b] = span(p);
    return Math.abs(a - z0) < 1e-9 && Math.abs(b - z1) < 1e-9;
  };
  const make = (elevation: number, floors: number[], floorThickness: number[]) => {
    const plant = loadPlant('../src/presets/pwr.json');
    const b = plant.components.get('bui-1') as BuildingComponent;
    Object.assign(b, { shape, elevation, floors, floorThickness }, shape === 'rectangle' ? { width: 36, length: 30 } : {});
    b.wallThickness = buildingWallThicknessM(b); // (a flat wall needs more for the same rating)
    return { plant, b };
  };
  const { plant, b } = make(0, [10, 30], [1, 2]);
  const model = buildScene3D(plant);
  const part = (id: string, m = model) => m.parts.find(p => p.id === `bui-1:${id}`);
  const t = buildingWallThicknessM(b);
  check('each room has its own walls over its clear height',
    spans(part('shell-r1'), 0, 10) && spans(part('shell-r2'), 11, 30) && spans(part('shell-r3'), 32, 45));
  check('the slabs fill the gaps between rooms, and the roof stands on the top one',
    spans(part('slab1'), 10, 11) && spans(part('slab2'), 30, 32) && spans(part('roof'), 45, 45 + t));
  check('slabs are cut solids of plain concrete', ['slab1', 'slab2', 'roof'].every(s => {
    const p = part(s);
    return p?.cutaway && p.solid && !p.color && !p.showsLevel && p.material === 'concrete';
  }));
  const room = part('shell-r1'), clear = shape === 'cylinder' ? b.diameter! : b.width!;
  check('the walls stand outside the clear cavity', Math.abs((room?.shape === 'cylinder' ? 2 * room.radius
    : room?.shape === 'box' ? room.size.x : NaN) - 2 * t - clear) < 1e-9);
  check('at grade there is no base under it', !part('base'));

  // Each room's colour and level come from its own node: all start part
  // flooded, then the middle room is dried out and the top one drained to a fifth
  (b as { fillLevel?: number }).fillLevel = 0.4;
  const sim = createSimulationFromPlant(plant);
  const middle = sim.flowNodes.get('bui-1-r2')!, top = sim.flowNodes.get('bui-1-r3')!;
  middle.fluid = { ...middle.fluid, phase: 'vapor', quality: 1 };
  top.fluid = { ...top.fluid, gasVolume: 0.8 * top.volume };
  const colours = partColors(model, plant, sim);
  check('every room is coloured', [1, 2, 3].every(k => colours.has(`bui-1:shell-r${k}`)));
  check('each room shows its own node\'s level', [1, 2, 3].every(k => {
    const l = nodeLiquidLevelFraction(sim.flowNodes.get(`bui-1-r${k}`)!);
    const shown = colours.get(`bui-1:shell-r${k}`)!.liquid?.fraction;
    return l > 0 && l < 1 ? Math.abs(shown! - l) < 1e-9 : shown === undefined;
  }) && colours.get('bui-1:shell-r1')!.liquid!.fraction > colours.get('bui-1:shell-r3')!.liquid!.fraction + 0.05
    && colours.get('bui-1:shell-r2')!.liquid === undefined,
    [1, 2, 3].map(k => `${nodeLiquidLevelFraction(sim.flowNodes.get(`bui-1-r${k}`)!)}/${colours.get(`bui-1:shell-r${k}`)!.liquid?.fraction}`).join(' '));

  // Editing the floors has to redraw them
  const before = sceneSignature(plant);
  b.floors = [12, 30];
  const moved = sceneSignature(plant);
  b.floorThickness = [1, 3];
  check('moving or thickening a floor changes the signature', before !== moved && moved !== sceneSignature(plant));

  const raised = buildScene3D(make(6, [16], [0]).plant);
  check('a raised cavity stands at its elevation, on concrete down to grade',
    spans(part('base', raised), 0, 6) && !part('base', raised)?.cutaway && spans(part('shell-r1', raised), 6, 16));
  check('a floor of no thickness divides the rooms but draws no slab',
    spans(part('shell-r2', raised), 16, 51) && !part('slab1', raised));
  const sunk = buildScene3D(make(-8, [], []).plant);
  check('a sunk cavity has a basemat under it and the ground opened over it', spans(part('base', sunk), -8 - t, -8) &&
    spans(part('shell', sunk), -8, 37) && !!sunk.ground.holes?.some(h => !!h.round === (shape === 'cylinder')));
}
{
  console.log('\nThe Xe-100 slabs carry what stands on them');
  const plant = loadPlant('../src/presets/xe100.json');
  const model = buildScene3D(plant);
  check('the reactor building has two slabs', ['slab1', 'slab2'].every(s => model.parts.some(p => p.id === `bui-rx:${s}`)));
  const f = foundationsFor(plant, [...plant.components.values()]);
  check('the RPV and the RCCS tank stand on their slabs, with no pad on the ground',
    f.get('rv-1')?.base === 12 && buildingFloorUnder([plant.components.get('bui-rx') as BuildingComponent], 35, 70, 38.17) === 38 &&
    !model.parts.some(p => p.id === 'pad:rv-1' || p.id === 'pad:rccs-tank-1'));
}
{
  console.log('\nCutaway: the Xe-100 RCCS standpipe ring and the reactor internals');
  const plant = loadPlant('../src/presets/xe100.json');
  const model = buildScene3D(plant);
  const tubes = model.parts.filter(p => /:tube\d+$/.test(p.id));
  const ringIds = new Set(tubes.map(p => p.componentId!));
  check(`the ring's standpipes are hidden whole about their ring's centre (${tubes.length} in ${ringIds.size} ring(s))`,
    tubes.length > 0 && tubes.every(p => {
      const c = plant.components.get(p.componentId!)!;
      return p.cutaway && p.cutawayWhole && !!p.cutawayCentre &&
        Math.abs(p.cutawayCentre.x - c.position.x) < 1e-9 && Math.abs(p.cutawayCentre.y - c.position.y) < 1e-9;
    }));
  const headers = model.parts.filter(p => /:header\d$/.test(p.id) && ringIds.has(p.componentId!));
  check(`the ring headers are cut (${headers.length})`, headers.length > 0 && headers.every(p => p.cutaway && !p.cutawayWhole));
  const rv = model.parts.find(p => p.componentId && plant.components.get(p.componentId)?.type === 'reactorVessel' && p.id.endsWith(':shell'));
  check('the reactor vessel shell is cut', !!rv?.cutaway);
  const fuel = model.parts.filter(p => p.material === 'fuel');
  check(`no fuel part is cut (${fuel.length})`, fuel.length > 0 && fuel.every(p => !p.cutaway));
}
{
  console.log('\nFill: fuel rods and pebbles at true size, tube bundles enlarged');
  const fillOf = (model: ReturnType<typeof buildScene3D>, test: (id: string) => boolean) => {
    const p = model.parts.find(q => test(q.id) && q.shape === 'cylinder' && q.fill);
    return p && p.shape === 'cylinder' ? { part: p, fill: p.fill! } : undefined;
  };
  const pwr = loadPlant('../src/presets/pwr.json');
  const pwrModel = buildScene3D(pwr);
  const rods = fillOf(pwrModel, id => id.endsWith(':fuel'));
  check('PWR fuel is a square lattice of rods', rods?.fill.kind === 'rods' && rods.fill.lattice === 'square');
  if (rods?.fill.kind === 'rods') {
    const cb = pwr.components.get(rods.part.componentId!) as { actualFuelRodCount?: number; rodDiameter?: number };
    const n = Math.PI * rods.part.radius ** 2 / rods.fill.pitch ** 2;
    check(`the lattice holds the core's rod count (${n.toFixed(0)} of ${cb.actualFuelRodCount})`,
      Math.abs(n - (cb.actualFuelRodCount ?? 38000)) < 1);
    check(`rods are narrower than their pitch (${(rods.fill.diameter * 1e3).toFixed(1)} mm on ${(rods.fill.pitch * 1e3).toFixed(1)} mm)`,
      rods.fill.diameter < rods.fill.pitch && rods.fill.diameter > 0.005);
    const perSide = rods.fill.groupPitch! / rods.fill.pitch;
    check(`assembly outlines fall between rods (${perSide.toFixed(3)} rods a side)`, Math.abs(perSide - Math.round(perSide)) < 1e-9 && perSide >= 1);
  }
  const utube = fillOf(pwrModel, id => id.endsWith(':bundle'));
  check('PWR steam generator has a U-tube bundle inside its shell', utube?.fill.kind === 'rods' && utube.fill.lattice === 'triangular'
    && utube.fill.bendFrom === utube.part.length && utube.part.capEnd === 'dome' && !utube.part.cutaway);
  if (utube?.fill.kind === 'rods') {
    const hx = pwr.components.get(utube.part.componentId!) as { tubeCount: number; height: number; width: number };
    const legs = Math.PI * utube.part.radius ** 2 / (utube.fill.pitch ** 2 * Math.sqrt(3) / 2);
    check(`tubes drawn 5 times as wide, 25 times fewer (${legs.toFixed(0)} legs for ${hx.tubeCount} tubes)`, Math.abs(25 * legs - 2 * hx.tubeCount) < 1);
    check('the bends reach the shell end and no further', Math.abs(utube.part.length + utube.part.radius / 2 - Math.max(hx.height, hx.width)) < 1e-9);
    check('tubes do not touch', utube.fill.diameter < utube.fill.pitch);
  }
  const few = loadPlant('../src/presets/pwr.json');
  (few.components.get(utube!.part.componentId!) as { tubeCount: number }).tubeCount = 10;
  const small = fillOf(buildScene3D(few), id => id.endsWith(':bundle'));
  if (small?.fill.kind === 'rods') {
    const legs = Math.PI * small.part.radius ** 2 / (small.fill.pitch ** 2 * Math.sqrt(3) / 2);
    check(`a bundle of few tubes keeps them all (${legs.toFixed(0)} legs for 10 tubes)`, Math.abs(legs - 20) < 1e-6);
  } else check('a bundle of few tubes is still drawn', false);
  const xe = loadPlant('../src/presets/xe100.json');
  const xeModel = buildScene3D(xe);
  const bed = fillOf(xeModel, id => id.endsWith(':fuel'));
  check('Xe-100 fuel is a pebble bed', bed?.fill.kind === 'pebbles');
  if (bed?.fill.kind === 'pebbles') {
    const packing = Math.PI / 6 * bed.fill.diameter ** 3 / bed.fill.pitch ** 3;
    check(`packed like a pebble bed (${(packing * 100).toFixed(0)}% solid)`, packing > 0.5 && packing < 0.7);
  }
  {
    // Heap, straight part and hopper hold what the simulated cylinder does, end to end down to the vessel's floor
    const cb = [...xe.components.values()].find(c => c.type === 'coreBarrel') as unknown as { id: string; innerDiameter: number; activeFuelHeight: number };
    const bits = ['fuel-chute', 'fuel-hopper', 'fuel', 'fuel-heap'].map(n => xeModel.parts.find(p => p.id === `${cb.id}:${n}`));
    const cyls = bits.flatMap(p => p?.shape === 'cylinder' ? [p] : []);
    check('the bed has a chute, a hopper, a straight part and a heap', cyls.length === 4);
    const vol = cyls.slice(1).reduce((v, p) => {
      const a = p.radius, b = p.radiusEnd ?? p.radius;
      return v + Math.PI * p.length * (a * a + a * b + b * b) / 3;
    }, 0);
    const want = Math.PI * (cb.innerDiameter / 2) ** 2 * cb.activeFuelHeight;
    check(`the drawn bed holds the simulated volume (${vol.toFixed(2)} vs ${want.toFixed(2)} m3)`, Math.abs(vol / want - 1) < 1e-9);
    check('its pieces meet', cyls.slice(1).every((p, i) => Math.abs(cyls[i].base.z + cyls[i].length - p.base.z) < 1e-9
      && Math.abs((cyls[i].radiusEnd ?? cyls[i].radius) - p.radius) < 1e-9));
    check('the heap comes to a point and the hopper narrows downward', cyls[3].radiusEnd === 0 && cyls[1].radius < cyls[1].radiusEnd!);
  }
  {
    // The graphite round the bed: the simulated block, hollow for the bed as drawn
    const cb = [...xe.components.values()].find(c => c.type === 'coreBarrel') as unknown as { id: string; innerDiameter: number; activeFuelHeight: number; reflectorThickness: number };
    const part = (n: string) => xeModel.parts.find(p => p.id === `${cb.id}:${n}`) as Extract<Part3D, { shape: 'cylinder' }>;
    const block = part('reflector'), steel = part('barrel'), side = part('fuel');
    check('Xe-100 has a graphite reflector, cut open', block?.material === 'graphite' && !!block.cutaway);
    check('it is the simulated thickness every way', Math.abs(block.radius - cb.innerDiameter / 2 - cb.reflectorThickness) < 1e-9
      && Math.abs(block.length - cb.activeFuelHeight - 2 * cb.reflectorThickness) < 1e-9);
    check('the barrel goes round it', Math.abs(steel.radius - steel.wall! - block.radius) < 1e-9);
    const roof = block.base.z + block.bore![block.bore!.length - 1].h, heap = part('fuel-heap');
    check('the bed stands in its hollow, with the heap under the roof', block.bore!.some(q => Math.abs(block.base.z + q.h - side.base.z) < 1e-9 && q.r === side.radius)
      && roof > heap.base.z + heap.length && roof < block.base.z + block.length);
  }
  {
    // Draining, the bed goes down as one body, holding what is left of it, and the pipe under it empties last
    const core = [...xe.components.values()].find(c => c.type === 'coreBarrel') as unknown as { id: string; bedFillFraction?: number };
    const levels = (fill: number) => { core.bedFillFraction = fill; return pebbleLevels(xeModel, xe); };
    const volume = (m: ReturnType<typeof levels>) => [...m.values()].reduce((v, p) => {
      const a = p.radius, b = p.radiusEnd ?? p.radius;
      return v + Math.PI * p.length * (a * a + a * b + b * b) / 3;
    }, 0);
    const full = levels(1);
    check('a full bed stands as it is built', full.size === 5 && [...full].every(([id, s]) => {
      const p = xeModel.parts.find(q => q.id === id)!;
      return p.shape === 'cylinder' && Math.abs(p.length - s.length) < 1e-9 && Math.abs(p.base.z - s.base.z) < 1e-9 && Math.abs(p.radius - s.radius) < 1e-9;
    }));
    // Mass and burn-off are integrated apart, so a full bed reads a rounding either side of 1
    check('a rounding over or under full is drawn as full, and more pebbles stand higher', [1 + 4e-16, 1 - 4e-16].every(f =>
      [...levels(f)].every(([id, s]) => Math.abs(s.length - full.get(id)!.length) < 1e-9 && Math.abs(s.base.z - full.get(id)!.base.z) < 1e-9))
      && Math.abs(volume(levels(1.05)) / volume(full) - 1.05) < 0.005);
    const wrong: string[] = [];
    let top = Infinity;
    for (let i = 99; i >= 0; i--) {
      const m = levels(i / 100), share = volume(m) / volume(full);
      const apex = Math.max(...[...m].filter(([, p]) => p.length > 0).map(([id, p]) => p.base.z + Math.max(0, p.length * (xeModel.parts.find(q => q.id === id) as CylinderPart).axis.z)));
      const run = ['fuel-chute', 'fuel-hopper', 'fuel', 'fuel-heap'].map(n => m.get(`${core.id}:${n}`)!).filter(p => p.length > 0);
      if (Math.abs(share - i / 100) > 0.005) wrong.push(`${i}%: holds ${(share * 100).toFixed(1)}%`);
      if (i > 0 && !(apex < top)) wrong.push(`${i}%: surface did not go down`);
      if (run.some((p, k) => k > 0 && (Math.abs(run[k - 1].base.z + run[k - 1].length - p.base.z) > 1e-9 || Math.abs(run[k - 1].radiusEnd! - p.radius) > 1e-9))) wrong.push(`${i}%: pieces apart`);
      top = apex;
    }
    check('draining, it holds what is left and its surface goes down', wrong.length === 0, wrong.slice(0, 5).join('; '));
    levels(0.5);
    const half = drainedPipes(xeModel, xe).size;
    levels(0.005);
    check('the pipe under it is full until the core is empty', half === 0 && drainedPipes(xeModel, xe).get('pipe-chute-1') !== undefined);
    core.bedFillFraction = undefined;
  }
  {
    // The chute broken under the vessel: pebbles fall from the hole to the floor of the room it is in, onto a heap there
    const sim = createSimulationFromPlant(xe);
    const spill = () => pebbleSpill3D(sim, breakMarks3D(xe, sim, xeModel, () => undefined));
    const none = spill();
    check('no pebbles are loose before anything breaks', none.streams.length === 0 && none.heaps.length === 0);
    const pipe = xe.components.get('pipe-chute-1') as unknown as { position: Vec3; diameter: number; elevation: number; endElevation: number };
    applyScriptedBurst(sim, 'pipe-chute-1', { area: 0.0314, elevation: 0 });
    for (const n of sim.thermalNodes.values()) if (n.pebbleBed) for (const h of n.pebbleBed.heaps) for (const s of h.shells) sim.thermalNodes.get(s.matrixNodeId)!.mass = 2000;
    const { streams: [s], heaps } = spill(), h = heaps[0];
    const room = breakMarks3D(xe, sim, xeModel, () => undefined)[0].room!;
    check('they fall from the hole in the chute', !!s && Math.abs(Math.hypot(s.hole.x - pipe.position.x, s.hole.y - pipe.position.y) - pipe.diameter / 2) < 0.1
      && s.hole.z > Math.min(pipe.elevation, pipe.endElevation) && s.hole.z < Math.max(pipe.elevation, pipe.endElevation), JSON.stringify(s));
    check('to the floor of the room, in the time a fall takes', !!s && s.floor === room.bottom && s.hole.z - s.floor > 1
      && Math.abs(pebbleFlight(s) - Math.sqrt(2 * (s.hole.z - s.floor - s.diameter / 2) / 9.81)) < 1e-9 && s.rate * pebbleFlight(s) > 1 && s.rate * pebbleFlight(s) < 2000,
      s && `${(s.rate * pebbleFlight(s)).toFixed(0)} in the air`);
    check('onto one heap, standing on that floor under the hole', heaps.length === 1 && h.base.z === room.bottom && h.height > 0.5
      && Math.hypot(h.base.x - s.hole.x, h.base.y - s.hole.y) < 1e-6, JSON.stringify(h));
  }
  const coil = xeModel.parts.find(p => p.shape === 'cylinder' && p.fill?.kind === 'coil');
  check('Xe-100 steam generator has a helical coil', !!coil);
  if (coil?.shape === 'cylinder' && coil.fill?.kind === 'coil') {
    check(`the coil clears its central column and its turns do not touch (pitch ${(coil.fill.pitch * 1e3).toFixed(0)} mm)`,
      coil.fill.innerRadius > 0 && coil.fill.innerRadius < coil.radius && coil.fill.diameter < coil.fill.pitch && coil.fill.rise > 0);
  }
  const before = sceneSignature(pwr);
  (pwr.components.get(rods!.part.componentId!) as { actualFuelRodCount?: number }).actualFuelRodCount = 20000;
  check('changing the rod count changes the scene signature', sceneSignature(pwr) !== before);
}
for (const f of distinctPresets()) {
  if (['xe100.json', 'pwr.json', 'w4loop.json'].includes(f)) continue;
  checkPlant(f, `../src/presets/${f}`, false);
}

{
  console.log('\nMixed fluids');
  const base = { temperature: 400, pressure: 5e5, flowRate: 0 };
  const share = (m: ReturnType<typeof fluidMixture>) => m!.reduce((t, p) => t + p.fraction, 0);
  check('liquid alone is not a mixture', fluidMixture({ ...base, phase: 'liquid', quality: 0 }, false) === null);
  check('steam alone is not a mixture', fluidMixture({ ...base, phase: 'vapor', quality: 1 }, false) === null);
  const wet = fluidMixture({ ...base, phase: 'two-phase', quality: 0.01 }, false);
  check(`two-phase water is liquid and vapour by volume (${wet?.map(p => p.fraction.toFixed(2)).join(' / ')})`,
    wet?.length === 2 && Math.abs(share(wet) - 1) < 1e-9 && wet[1].fraction > 0.5);
  check('above a level only the vapour space counts', fluidMixture({ ...base, phase: 'two-phase', quality: 0.01 }, true) === null);
  const gas = fluidMixture({ ...base, phase: 'vapor', quality: 1, ncg: { ...emptyGasComposition(), H2: 50, N2: 50 } }, false);
  check(`steam with hydrogen and nitrogen is three (${gas?.map(p => p.fraction.toFixed(2)).join(' / ')})`,
    gas?.length === 3 && Math.abs(share(gas) - 1) < 1e-9);
}

{
  console.log('\nTube lengths in a once-through boiler, and the shell between tubes');
  const plant = loadPlant('../src/presets/xe100.json');
  const model = buildScene3D(plant), sim = createSimulationFromPlant(plant);
  const boiler = [...plant.components.values()].find(c => c.type === 'heatExchanger' && c.hxType === 'helical') as HeatExchangerComponent;
  const of = (kind: 'bundle' | 'inlet' | 'outlet') => model.parts.filter(p => p.componentId === boiler.id && p.color?.kind === 'flowNode' && p.color.tubes
    && (p.color.tubes.end ?? 'bundle') === kind);
  check('its tubes and both headers are told apart', of('bundle').length === 2 && of('inlet').length > 0 && of('outlet').length > 0);
  const at = { pressure: 6e6, flowRate: 1 };
  const fluids: [Fluid, Fluid, Fluid] = [{ ...at, temperature: 450, phase: 'liquid', quality: 0 },
    { ...at, temperature: 548, phase: 'two-phase', quality: 0.3 }, { ...at, temperature: 780, phase: 'vapor', quality: 1 }];
  const withLengths = (lengthFracs: [number, number, number]) => {
    boiler.tubeSections = [{ lengthFracs, fluids }, { lengthFracs, fluids }];   // it has two bundles
    return partColors(model, plant, sim);
  };
  const rgb = (c: { r: number; g: number; b: number } | undefined) => c && [c.r, c.g, c.b].map(v => v.toFixed(4)).join();
  let c = withLengths([0.2, 0.5, 0.3]);
  let bands = c.get(of('bundle')[0].id)!.bands!;
  check(`economizer, boiler and superheater are three bands (up to ${bands.map(b => b.upTo.toFixed(2)).join(', ')})`,
    bands.length === 3 && Math.abs(bands[0].upTo - 0.2) < 1e-9 && Math.abs(bands[1].upTo - 0.7) < 1e-9 && bands[2].upTo === 1);
  check('...and only the boiling one is specked', !bands[0].mix && bands[1].mix?.length === 2 && !bands[2].mix);
  check('...the feed header is the economizer\'s colour and the steam header the superheater\'s',
    of('inlet').every(p => rgb(c.get(p.id)) === rgb(bands[0])) && of('outlet').every(p => rgb(c.get(p.id)) === rgb(bands[2])));
  c = withLengths([0.4, 0.6, 0]);
  bands = c.get(of('bundle')[0].id)!.bands!;
  check('with no superheat there are two, and the steam header holds the mixture', bands.length === 2 && of('outlet').every(p => c.get(p.id)!.mix?.length === 2));
  // Two bundles in one shell: the same tubes, a half each, in their own colours
  const halves = of('bundle') as CylinderPart[];
  check('the two bundles are halves of one cylinder of tubes', halves[0].radius === halves[1].radius
    && JSON.stringify(halves[0].fill) === JSON.stringify(halves[1].fill) && halves[0].slice!.to === 0 && halves[1].slice!.from === 0
    && -halves[0].slice!.from >= halves[0].radius && halves[1].slice!.to >= halves[1].radius);
  check('...each in line with its own headers', of('inlet').concat(of('outlet')).every(p => {
    if (p.shape !== 'cylinder' || p.color?.kind !== 'flowNode') return false;
    const { bundle } = p.color.tubes!, half = halves.find(q => q.color?.kind === 'flowNode' && q.color.tubes!.bundle === bundle)!;
    const { across, from, to } = half.slice!;
    const at = (p.base.x - half.base.x) * across.x + (p.base.y - half.base.y) * across.y + (p.base.z - half.base.z) * across.z;
    return at > from && at < to;
  }));
  boiler.tubeSections = [{ lengthFracs: [0.2, 0.5, 0.3], fluids }, { lengthFracs: [0.4, 0.6, 0], fluids }];
  c = partColors(model, plant, sim);
  check('...and shows its own lengths of fluid', c.get(halves[0].id)!.bands!.length === 3 && c.get(halves[1].id)!.bands!.length === 2);
  let threw = false;
  try { withLengths([0.2, 0.2, 0.2]); } catch { threw = true; }
  check('lengths that leave some of the tube out are refused', threw);

  for (const f of ['xe100.json', 'pwr.json', 'w4loop.json']) {
    const s = buildScene3D(loadPlant(`../src/presets/${f}`));
    const bundles = s.parts.filter(p => p.gapsShow);
    check(`${f}: every bundle of tubes shows its own shell between them (${bundles.length})`, bundles.length > 0 && bundles.every(p => {
      const shell = s.parts.find(q => q.id === p.gapsShow);
      return shell?.componentId === p.componentId && shell?.color?.kind === 'flowNode';
    }));
    // Faces in one plane flicker as the camera moves
    const shell = s.parts.find(p => p.id === 'condenser-1:shell'), piers = s.parts.find(p => p.id === 'condenser-1:piers');
    if (shell?.shape !== 'box' || piers?.shape !== 'solids') { check(`${f}: the condenser stands on piers`, false); continue; }
    const under = shell.center.z - shell.size.z / 2;
    check(`${f}: the condenser's piers stop short of its floor`, piers.solids.every(q => q.kind === 'box' && q.center.z + q.size.z / 2 < under - 0.01));
  }
}

{
  console.log('\nLevels in a reactor vessel and its barrel, and small things on pads');
  const plant = loadPlant('../src/presets/w4loop.json');
  const model = buildScene3D(plant), sim = createSimulationFromPlant(plant);
  const shell = model.parts.find(p => p.id === 'rv-1:shell')!, barrel = model.parts.find(p => p.id === 'cb-1:barrel')!;
  const around = shell.levelAround ?? [];
  check('the vessel\'s own water stands round the barrel, not across it', barrel.shape === 'cylinder' && around.length === 1
    && around[0].radius === barrel.radius && around[0].bottom === barrel.base.z && Math.abs(around[0].top - barrel.base.z - barrel.length) < 1e-9);
  check('...and the barrel shows a level of its own', !!barrel.showsLevel && !barrel.levelAround);
  const rv = sim.flowNodes.get('rv-1')!;
  Object.assign(rv.fluid, { phase: 'two-phase', quality: 0.03, gasVolume: 0.5 * rv.volume });
  // Steam let in `below` of the way up (kg/s), and out at the top
  const layers = (steam: number, below = 0.2) => {
    const H = rv.height!, end = (id: string, z: number, w: number) => ({ id, lo: z, hi: z + 0.02 * H, liquid: 0, steam: w, gas: 0 });
    rv.phaseTraffic = { boiling: 0, ends: [end('in', below * H, steam), end('out', 0.98 * H, -steam)] };
    return nodePhaseLayers(rv);
  };
  const collapsed = nodeLiquidLevelFraction(rv), still = layers(0), partly = layers(20), full = layers(1e4, 0);
  check('with nothing passing, liquid and two-phase level are both the collapsed level', Math.abs(still.froth - collapsed) < 1e-9 && still.liquidVoid === 0);
  check(`steam passing stands as froth from its inlet to above it (${partly.liquid.toFixed(2)} < ${collapsed.toFixed(2)} < ${partly.froth.toFixed(2)})`,
    Math.abs(partly.liquid - 0.2) < 0.03 && partly.froth > collapsed && partly.froth < 1);
  check('a great deal of it froths the whole height', Math.abs(full.froth - 1) < 1e-9);
  layers(20);
  let c = partColors(model, plant, sim).get('rv-1:shell')!;
  check('the vessel shows liquid, specked froth on it, and clear steam above', c.liquid?.fraction === partly.liquid && c.froth?.from === partly.liquid
    && c.froth.to === partly.froth && c.froth.mix?.length === 2 && !c.mix);
  layers(0);
  c = partColors(model, plant, sim).get('rv-1:shell')!;
  check('...and no froth once it has separated', !!c.liquid && !(c.froth && c.froth.to - c.froth.from > 1e-9));

  // A barrel with no drawing of its own (a reactor built in the editor): the vessel draws it, with the core's fluid
  (plant.components.get('cb-1') as { isHydraulicOnly?: boolean }).isHydraulicOnly = true;
  const built = buildScene3D(plant), inner = built.parts.find(p => p.id === 'rv-1:barrel');
  check('a barrel the vessel draws for itself shows the core\'s fluid and level', !!inner?.showsLevel && inner.color?.kind === 'flowNode' && inner.color.nodeId === 'cb-1'
    && built.parts.find(p => p.id === 'rv-1:shell')!.levelAround?.length === 1);

  for (const f of ['w4loop.json', 'pwr.json', 'xe100.json']) {
    const s = buildScene3D(loadPlant(`../src/presets/${f}`));
    const sunk = s.parts.filter(p => p.id.startsWith('pad:') && p.shape === 'box').filter(p => {
      const body = s.parts.find(q => q.id === `${p.componentId}:body`);
      return body?.shape === 'cylinder' && p.shape === 'box' && p.center.z + p.size.z / 2 > body.base.z;
    });
    check(`${f}: no valve or pump body is sunk in its pad`, sunk.length === 0, sunk.map(p => p.id).join(', '));
  }
}

{
  console.log('\nPumps, valves, electrical equipment and the generator end');
  const plant = loadPlant('../src/presets/w4loop.json');
  const keep = [...plant.components.values()];
  const proto = keep.find(c => c.type === 'valve')!;
  const types = ['gate', 'globe', 'ball', 'butterfly', 'check', 'relief', 'porv', 'blowout'];
  const electrical: Array<[string, number, number]> = [
    ['controller', 2.5, 2.5], ['bus', 3, 2.3], ['transformer', 3, 3], ['breaker', 0.8, 2], ['battery', 2.4, 1.8], ['diesel-generator', 6, 3]];
  const yard = { offsiteLines: 3 };
  const show = [
    ...types.map((valveType, i) => ({ ...proto, id: `v-${valveType}`, valveType, position: { x: 4 * i, y: 0 }, containedBy: undefined })),
    ...electrical.map(([type, width, height], i) => ({ id: `e-${type}`, type, label: type, position: { x: 10 * i, y: 20 }, rotation: 0, elevation: 0, width, height, ports: [] })),
    { id: 'yard', type: 'switchyard', label: 'yard', position: { x: 0, y: 60 }, rotation: 0, elevation: 0, width: 15, height: 12, ports: [], ...yard },
  ] as unknown as PlantComponent[];
  const bench = { ...plant, terrain: undefined, connections: [], components: new Map(show.map(c => [c.id, c])) } as PlantState;
  const model = buildScene3D(bench);
  const own = (id: string) => model.parts.filter(p => p.componentId === id && !p.id.startsWith('pad:'));
  const wrong = model.parts.map(p => [p.id, sizeProblems(p)] as const).filter(([, s]) => s !== null);
  check('every valve type and electrical item has sound solids', wrong.length === 0, wrong.slice(0, 4).map(([i, s]) => `${i}: ${s}`).join('; '));
  check('every valve type has a body in its fluid\'s colour', types.every(t => own(`v-${t}`).some(p => p.color && p.shape === 'cylinder')));
  check('valve types are told apart', new Set(types.map(t => JSON.stringify(own(`v-${t}`).map(p => ({ ...p, id: '', componentId: '' }))
    .map(p => p.shape === 'solids' ? p.solids.length : p.shape)))).size >= 7);
  // Indoor equipment stays inside the box the other views draw (a door handle proud of the front by a few cm)
  const spill = electrical.flatMap(([type, w, h], i) => {
    const d = Math.min(w, h), pts = own(`e-${type}`).flatMap(extremePoints), tol = 0.06 * h;
    const bad = pts.filter(q => Math.abs(q.x - 10 * i) > w / 2 + tol || Math.abs(q.y - 20) > d / 2 + tol || q.z < -1e-6 || q.z > h + 1e-6);
    return pts.length > 0 && bad.length === 0 ? [] : [`${type} ${bad.slice(0, 2).map(fmt).join(' ')}`];
  });
  check('electrical equipment fills its own box and no more', spill.length === 0, spill.join('; '));
  const before = sceneSignature(bench);
  (bench.components.get('yard') as unknown as { offsiteLines: number }).offsiteLines = 1;
  check('changing the offsite lines redraws the switchyard', sceneSignature(bench) !== before);

  // A line meets a valve on its centreline, with a flange there
  const w4 = buildScene3D(plant);
  const line = plant.connections.find(c => c.toComponentId === 'val-fwcv-1')!;
  const run = w4.parts.find(p => p.shape === 'tube' && p.connectionKey === connectionKey(line));
  const cv = plant.components.get('val-fwcv-1') as PlantComponent & { diameter: number };
  check('a feed line meets its check valve on the centreline', run?.shape === 'tube' && Math.abs(run.path[run.path.length - 1].z - ((cv.elevation ?? 0) + cv.diameter)) < 1e-9);
  check('...through a flange', w4.parts.some(p => p.id === `flange:${connectionKey(line)}:to` && p.componentId === cv.id));

  // The generator stands on the shaft beyond the end it is coupled to, and steam lines go round it
  const tg = plant.components.get('turbine-1') as unknown as { position: { x: number; y: number }; width: number; height: number; generatorEnd?: string };
  const genX = (m: Scene3DModel) => { const xs = m.parts.filter(p => p.id === 'turbine-1:generator').flatMap(extremePoints).map(q => q.x); return [Math.min(...xs), Math.max(...xs)]; };
  const inletEnd = tg.position.x - tg.width / 2, exhaustEnd = tg.position.x + tg.width / 2;
  check('the 4-loop generator is at the steam inlet end', tg.generatorEnd === 'inlet' && genX(w4)[1] < inletEnd);
  const genR = tg.height / 3;
  const through = w4.parts.filter(p => p.shape === 'tube' && p.connectionKey?.endsWith('>turbine-1:inlet')).filter(p => p.shape === 'tube' &&
    crossesRect(p.path, inletEnd - 2 * genR, tg.position.y - 0.5 * genR, inletEnd, tg.position.y + 0.5 * genR)).map(p => p.id);
  check('no steam line runs through the generator', through.length === 0, through.join(', '));
  const sig = sceneSignature(plant);
  tg.generatorEnd = 'exhaust';
  check('...and moves to the exhaust end when told to', sceneSignature(plant) !== sig && genX(buildScene3D(plant))[0] > exhaustEnd);
}
{
  console.log('\nPipes and turbine exhausts');
  // The mesh of a pipe with an elbow, a corner too tight for one, and nozzles
  for (const [name, path] of [['elbow', [[0, 0, 0], [5, 0, 0], [5, 5, 0]]], ['tight corner', [[0, 0, 0], [5, 0, 0], [5, 0.2, 0], [9, 0.2, 0]]]] as const) {
    const g = tubeGeometry({ id: name, material: 'steel', shape: 'tube', radius: 0.5, wall: 0.05,
      path: path.map(([x, y, z]) => ({ x, y, z })), ends: { from: 'nozzle', to: 'nozzle' } }, () => 0)!;
    const pos = g.getAttribute('position'), nrm = g.getAttribute('normal'), kind = g.getAttribute('aPathKind'), at = g.getAttribute('aPathPoint'), dir = g.getAttribute('aPathDir');
    const v = (a: { getX(i: number): number; getY(i: number): number; getZ(i: number): number }, i: number): Vec3 => ({ x: a.getX(i), y: a.getY(i), z: a.getZ(i) });
    let turned = 0, off = 0;
    const idx = g.getIndex()!;
    for (let i = 0; i < idx.count; i += 3) {
      const [a, b, c] = [0, 1, 2].map(k => idx.getX(i + k));
      if (kind.getX(a) > 2.5) continue;   // the slot's faces are placed by the shader
      const p = v(pos, a), q = sub(v(pos, b), p), r = sub(v(pos, c), p);
      const n = { x: q.y * r.z - q.z * r.y, y: q.z * r.x - q.x * r.z, z: q.x * r.y - q.y * r.x };
      if (Math.hypot(n.x, n.y, n.z) > 1e-9 && dot(n, v(nrm, a)) < 0) turned++;
    }
    for (let i = 0; i < pos.count; i++) {
      if (kind.getX(i) !== 0) continue;
      const d = sub(v(pos, i), v(at, i)), u = v(dir, i), s = dot(d, u);
      if (Math.abs(Math.hypot(d.x - s * u.x, d.y - s * u.y, d.z - s * u.z) - 0.5) > 1e-5) off++;
    }
    check(`${name}: every face looks the way its normals do`, turned === 0, `${turned} turned over`);
    check(`${name}: the pipe is its radius from its centreline all along`, off === 0, `${off} vertices off`);
    check(`${name}: every number in the mesh is finite`, [pos, nrm, at, dir].every(a => Array.from(a.array).every(Number.isFinite)));
  }

  const duct = (m: Scene3DModel) => m.parts.find((p): p is DuctPart => p.shape === 'duct');
  const boxOf = (m: Scene3DModel) => m.parts.find((p): p is Extract<Part3D, { shape: 'box' }> => p.id === 'condenser-1:shell' && p.shape === 'box')!;
  const inFace = (pts: Vec3[], b: ReturnType<typeof boxOf>, keys: Array<'x' | 'y' | 'z'>) =>
    pts.every(q => keys.every(k => Math.abs(q[k] - b.center[k]) <= b.size[k] / 2 + 1e-9));

  const w4 = loadPlant('../src/presets/w4loop.json');
  const m = buildScene3D(w4), d = duct(m)!, b = boxOf(m);
  check('the 4-loop turbine exhausts straight down', d?.axis.z === -1);
  const foot = ductCorners(d, d.sections[d.sections.length - 1]);
  check('...onto the top of its condenser, all of it', inFace(foot, b, ['x', 'y']) && foot.every(q => Math.abs(q.z - (b.center.z + b.size.z / 2)) < 1e-9));
  const deck = m.parts.find(p => p.id === 'turbine-1:deck');
  const hits = deck?.shape === 'solids' ? deck.solids.filter(s => s.kind === 'box' && (['x', 'y', 'z'] as const).every(k => Math.abs(s.center[k] - b.center[k]) < (s.size[k] + b.size[k]) / 2)).length : -1;
  check('...from a deck whose columns stand clear of the condenser', hits === 0, `${hits} pieces in it`);
  const grid = new GridView().planRuns(w4);
  check('...and the grid view draws no run for it', !Array.from(grid.keys()).some(k => !('id' in k) && k.fromComponentId === 'turbine-1' && k.toComponentId === 'condenser-1'));

  // Every preset with a steam turbine stands it on a deck over its condenser, drains that to a pump in a pit, and houses its controllers.
  // (A gas turbine exhausts to a recuperator through a pipe: it has no condenser to stand over and no condensate.)
  for (const f of distinctPresets()) {
    const plant = loadPlant(`../src/presets/${f}`), all = [...plant.components.values()];
    if (!all.some(c => c.type === 'turbine-generator')) continue;
    if (all.some(c => c.type === 'turbine-generator' && (c as { turbineType?: string }).turbineType !== 'gas')) {
      const s = buildScene3D(plant), n = duct(s), box = boxOf(s);
      check(`${f}: the turbine exhausts down through its deck onto the condenser`, n?.axis.z === -1 && s.parts.some(p => p.id === 'turbine-1:deck')
        && inFace(ductCorners(n, n.sections[n.sections.length - 1]), box, ['x', 'y']));
      const pump = plant.components.get('cond-pump-1')!, pit = s.parts.find(p => p.id === 'pit:cond-pump-1');
      const hole = s.ground.holes?.some(h => pump.position.x > h.x0 && pump.position.x < h.x1 && pump.position.y > h.y0 && pump.position.y < h.y1);
      const slab = pit?.shape === 'solids' && pit.solids[0].kind === 'box' ? pit.solids[0].center.z + pit.solids[0].size.z / 2 : NaN;
      check(`${f}: the condensate pump stands on the floor of an open pit`, !!hole && Math.abs(slab - pump.elevation!) < 1e-9, `floor ${slab}, pump ${pump.elevation}`);
    }
    check(`${f}: controllers stand in the control building, clear of one another`, all.filter(c => c.type === 'controller').every((c, i, list) => {
      const b = plant.components.get(c.containedBy ?? '') as BuildingComponent | undefined;
      return b?.type === 'building' && Math.abs(c.position.x - b.position.x) < b.width! / 2 - 1.25 && Math.abs(c.position.y - b.position.y) < b.length! / 2 - 1.25
        && list.every((o, j) => i === j || Math.hypot(o.position.x - c.position.x, o.position.y - c.position.y) > 2.5);
    }));
  }

  // Side by side at grade, as a user might stand them
  const pwr = loadPlant('../src/presets/pwr.json');
  Object.assign(pwr.components.get('turbine-1')!, { position: { x: 75, y: 75 }, elevation: 0 });
  Object.assign(pwr.components.get('condenser-1')!, { position: { x: 90, y: 75 }, elevation: 3 });
  check('a generator in the way: the exhaust stays a pipe', !duct(buildScene3D(pwr)));
  (pwr.components.get('turbine-1') as { generatorEnd?: string }).generatorEnd = 'inlet';
  const pm = buildScene3D(pwr), pd = duct(pm)!, pb = boxOf(pm);
  const mouth = pd ? ductCorners(pd, pd.sections[pd.sections.length - 1]) : [];
  check('out of the way: a duct along the shaft into the condenser\'s near side', !!pd && pd.axis.x === 1 && inFace(mouth, pb, ['y', 'z'])
    && mouth.every(q => Math.abs(q.x - (pb.center.x - pb.size.x / 2)) < 1e-9));
}
{
  console.log('\nJogs in pipe runs, floors under pipes, and turning rotors');
  const V = (x: number, y: number, z: number): Vec3 => ({ x, y, z });
  const legs = (p: Vec3[]) => p.slice(1).map((q, i) => Math.hypot(q.x - p[i].x, q.y - p[i].y, q.z - p[i].z));
  // The Xe-100's line into its feedwater check valve: two short legs running
  const jog = [V(5.77, -0.19, 0), V(0, -0.19, 0), V(0, 0, 0), V(0, 0, 0.2), V(-0.81, 0, 0.2)];
  const eased = easeJogs(jog, 0.126);
  check(`a jog becomes one slant (${jog.length} points to ${eased.length})`, eased.length === 4 && Math.min(...legs(eased)) > 3 * 0.126
    && eased[0] === jog[0] && eased[3] === jog[4]);
  const plain = [V(0, 0, 0), V(5, 0, 0), V(5, 5, 0)];
  check('a run with room for its elbows is left alone', JSON.stringify(easeJogs(plain, 0.1)) === JSON.stringify(plain));
  const back = [V(0, 0, 0), V(5, 0, 0), V(5, 0.1, 0), V(0, 0.1, 0)];
  check('so is one that doubles back', JSON.stringify(easeJogs(back, 0.1)) === JSON.stringify(back));

  // A pipe crossing from the ground onto a pad is told the height of each, with no slope between them
  const g = tubeGeometry({ id: 'over a pad', material: 'steel', shape: 'tube', radius: 0.15, wall: 0.01, path: [V(0, 0, 0.1), V(4, 0, 0.1)] },
    q => q.x > 2.5 ? 0.2 : 0)!;
  const at = g.getAttribute('aPathPoint'), under = g.getAttribute('aPathGround');
  let wrong = 0, xLow = 0, xHigh = 4;
  for (let i = 0; i < at.count; i++) {
    if (Math.abs(under.getX(i) - (at.getX(i) > 2.5 ? 0.2 : 0)) > 1e-6) wrong++;
    if (under.getX(i) < 0.1) xLow = Math.max(xLow, at.getX(i)); else xHigh = Math.min(xHigh, at.getX(i));
  }
  check('the floor under a pipe changes where the pad does', wrong === 0 && xHigh - xLow < 1e-3, `${wrong} wrong, step ${xLow} to ${xHigh}`);
  const pwr = loadPlant('../src/presets/pwr.json'), model = buildScene3D(pwr);
  check('the condensate pit has a floor for the suction pipe to lie on', !!model.ground.floors?.some(f => Math.abs(f.z + 2) < 1e-9 && f.x0 < 88.5 && f.x1 > 88.5));

  const rotor = model.parts.find(p => p.spin);
  check('the turbine has a rotor that turns about its shaft', rotor?.id === 'turbine-1:rotor' && Math.abs(rotor.spin!.axis.x) === 1);
  const sim = createSimulationFromPlant(pwr);
  const line = sim.flowConnections.find(f => f.toNodeId === 'turbine-1')!;
  line.massFlowRate = 0;
  check('no steam: at rest', !shaftSpeeds(pwr, sim).has('turbine-1'));
  line.massFlowRate = 100;
  check('steam in: rated speed', shaftSpeeds(pwr, sim).get('turbine-1') === 1);
  sim.electrical = { elements: { 'turbine-1': { speed: 0.4 } } } as unknown as typeof sim.electrical;
  check('with the electrical model: the rotor\'s own speed', shaftSpeeds(pwr, sim).get('turbine-1') === 0.4);
}
{
  console.log('\nPlaques, controllers\' screens and readouts');
  for (const f of ['xe100', 'pwr', 'w4loop', 'bwr']) {
    const plant = loadPlant(`../src/presets/${f}.json`), model = buildScene3D(plant), signs = model.signs ?? [];
    const walls = model.parts.filter(p => p.building && !p.solid);
    check(`${f}: every room has a plaque on each of its four sides, naming its building`, walls.length > 0 && walls.every(w => {
      const on = signs.filter(q => q.part === w.id && q.kind === 'plaque');
      return on.length === 4 && on.every(q => q.lines![0] === plant.components.get(w.componentId!)!.label);
    }));
    check(`${f}: they hang on the inside, two thirds of the way up, facing in`, walls.every(w => signs.filter(q => q.part === w.id).every(q => {
      if (w.shape !== 'box' && w.shape !== 'cylinder') return false;
      const m = w.shape === 'box' ? { ...w.center, z: w.center.z - w.size.z / 2 } : w.base, tall = w.shape === 'box' ? w.size.z : w.length;
      const out = -((q.center.x - m.x) * q.facing.x + (q.center.y - m.y) * q.facing.y);
      const reach = w.shape === 'cylinder' ? w.radius - w.wall! : (q.facing.x ? w.size.x : w.size.y) / 2 - w.wall!;
      return out < reach && out > reach - 0.15 && Math.abs(q.center.z - m.z - tall * 2 / 3) < 1e-6;
    })));

    const sim = createSimulationFromPlant(plant), before = JSON.stringify([...sim.flowNodes]);
    const desks = [...plant.components.values()].filter(c => c.type === 'controller');
    check(`${f}: each controller's screens carry its reading, setpoint and output`, desks.length > 0 && desks.every(c => {
      const text = controllerScreens(c, plant, sim)!.map(q => q.lines.map(l => l.text).join('\n'));
      return text.every(t => t.length > 0 && !/NaN|undefined|Infinity/.test(t)) && (c.controllerType === 'scram' || (text[1].includes('SETPOINT') && !text[2].includes('--')));
    }));
    check(`${f}: reading them leaves the simulation as it was`, JSON.stringify([...sim.flowNodes]) === before);

    const places = new ReadoutPlaces(plant, model);
    // (a turbine's stages pass steam to one another inside its casing, out of sight)
    const lost = sim.flowConnections.filter(c => {
      if (!c.openPort && !findPlantConnectionForFlowId(c.id, plant)) return false;
      const m = places.flow(c.id, c.openPort);
      return !m || ![...Object.values(m.at), ...Object.values(m.dir)].every(Number.isFinite) || Math.abs(Math.hypot(m.dir.x, m.dir.y, m.dir.z) - 1) > 1e-6;
    });
    check(`${f}: every flow path in sight has a place for its arrow`, lost.length === 0, lost.map(c => c.id).join(', '));
    // The two buildings' thick walls overlap in plan, which had turned this one round
    if (sim.flowConnections.some(c => c.id === 'flow-bui-rx-bui-sg')) {
      const leak = places.flow('flow-bui-rx-bui-sg')!;
      check(`${f}: the opening from the reactor building to the boiler's points at the boiler's`,
        leak.dir.x > 0.99, JSON.stringify(leak));
    }
    check(`${f}: the core's power has a place`, !!places.extents.get(sim.neutronics.coreId!), String(sim.neutronics.coreId));
    const gauges = gauges3D(plant, sim, places);
    const feet = new Map(gauges.map(g => [`${g.foot.x},${g.foot.y},${g.foot.z},${g.place}`, g]));
    check(`${f}: every gauge on a vessel stands over it`, gauges.every(g => {
      const e = places.extents.get(g.on)!;
      return plant.components.get(g.on)!.type !== 'tank' || (g.foot.x > e.min.x - 1e-9 && g.foot.x < e.max.x + 1e-9);
    }));
    check(`${f}: every gauge has a place of its own and a size`, gauges.length > 10 && feet.size === gauges.length
      && gauges.every(g => g.dial > 0.3 && g.dial < 3 && [g.foot.x, g.foot.y, g.foot.z].every(Number.isFinite)), `${feet.size} places, ${gauges.length} gauges`);
    const sig = sceneSignature(plant), b = plant.components.get(walls[0].componentId!)!;
    b.label = 'Renamed';
    check(`${f}: renaming a building redraws it`, sceneSignature(plant) !== sig);
  }
  check('a gauge\'s temperature goes from blue, cold, to red at half strength', heatColor(250, 1700) === 'rgb(90,165,255)'
    && heatColor(1700, 1700) === 'rgb(255,55,40)' && heatColor(2500, 1700) === heatColor(1700, 1700) && heatColor((1700 + 273.15) / 2, 1700) === 'rgb(250,230,70)');
  check('half strength is where the burst model has it', (['low-alloy-steel', 'stainless-304', 'alloy-800h'] as const)
    .every(m => Math.abs(hotStrengthFactor(m, halfStrengthK(m)) - 0.5) < 1e-9));
  const plant = loadPlant('../src/presets/xe100.json'), sim = createSimulationFromPlant(plant), ctl = sim.components.controllers.get('ctl-fw-1')!;
  check('a setpoint made of boiler readings is unknown until the loop has run', loopReadings(sim, ctl).setpoint === null);
  ctl.signals = {}; ctl.lastError = 2;
  const r = loopReadings(sim, ctl);
  check('and after it, is the flow plus the loop\'s error', Math.abs(r.setpoint! - r.measured! - 2) < 1e-9);
}
{
  console.log('\nStored fuel out of its water is tagged with its hottest temperature');
  const plant = loadPlant('../src/game-mode/levels/spent-fuel-pool.json'), sim = createSimulationFromPlant(plant);
  const pool = [...plant.components.values()].find(c => c.type === 'pool') as PoolComponent;
  const clad = rackSections(sim, pool.id)!.clad, places = new ReadoutPlaces(plant, buildScene3D(plant));
  clad.forEach((c, k) => { c.temperature = 380 + 10 * k; });
  clad[5].temperature = 900;
  const r = poolReadout(pool, sim, true), under = { ...r, surface: r.rackTop }, out = { ...r, surface: r.rackTop - 0.01 };
  check('not while the water covers it', exposedFuelPeak(under) === null);
  const peak = exposedFuelPeak(out);
  check('once it does not, by the hottest section and where that is', peak?.K === 900 && peak.at === 5.5 / clad.length, JSON.stringify(peak));
  const at = places.fuel(pool.id, peak!.at)!, lo = places.fuel(pool.id, 0)!, hi = places.fuel(pool.id, 1)!;
  check('the tag points at that height of the fuel as drawn', Math.abs(hi.z - lo.z - 0.92 * pool.rackHeight) < 0.01 && at.z > lo.z && at.z < hi.z,
    `${lo.z.toFixed(2)}..${hi.z.toFixed(2)}, ${at.z.toFixed(2)}`);
  const burning = new Map(clad.map((c, k): [string, number] => [c.id, k * 1e6])), fires = fires3D(plant, burning, places);
  check('cladding that burns is on fire, as hard as all its sections together', fires.length === 1 && fires[0].id === pool.id
    && fires[0].intensity === fireIntensity(28e6) && fires[0].max.z === hi.z);
  const pit = buildScene3D(plant).parts.find(p => p.id === 'pool:walls')!;
  check('its flames stop at the pool\'s cover', pit.shape === 'box' && Math.abs(fires[0].lid! - (pit.center.z + pit.size.z / 2)) < 1e-6, `${fires[0].lid}`);
  pool.coverThickness = 0;
  check('and rise into the open where it has none', fires3D(plant, burning, new ReadoutPlaces(plant, buildScene3D(plant)))[0].lid === null);
  const size = (W: number) => { const i = fireIntensity(W); return flameHeight(i) * tongueGrown(0, 40, i); };
  const sizes = Array.from({ length: 400 }, (_, k) => size(1e5 * 10 ** (k / 160)));
  check('a fire grows from nothing, with no jump', sizes[0] === 0 && sizes[399] > 3
    && sizes.every((s, k) => k === 0 || (s >= sizes[k - 1] && s - sizes[k - 1] < 0.06)), String(Math.max(...sizes.map((s, k) => k ? s - sizes[k - 1] : 0))));
  check('and that barely reacts is not', fires3D(plant, new Map([[clad[7].id, 1e4]]), places).length === 0);
}
{
  console.log('\nAn unknown component type throws');
  const plant = loadPlant('../src/presets/pwr.json');
  const c = Array.from(plant.components.values()).find(k => k.type === 'tank') as PlantComponent;
  (c as { type: string }).type = 'flux-capacitor';
  plant.components = new Map([[c.id, c]]);
  plant.connections = [];
  let threw = false;
  try { buildScene3D(plant); } catch { threw = true; }
  check('buildScene3D throws on a component type it has no shape for', threw);
}

console.log(failures === 0 ? '\nAll scene3d checks passed' : `\n${failures} scene3d check(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);
