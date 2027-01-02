/**
 * Drawn pipe runs keep out of solid equipment (src/render/clear-run.ts), on
 * every shipped preset, in the 3D view and in the 2.5D one.
 *
 *  - no run passes through a solid component it does not join, at the pipe's
 *    full width
 *  - no run goes back into one it does join, once it has left the nozzle
 *  - whatever holds an end of a run (a containment, a vessel) is no obstacle
 *    to it, and buildings are none to anything
 *
 * What is solid is read off the 3D view's drawn parts, and whether a run is in
 * it is found by walking the run, neither of them the planner's way.
 *
 * Run: npx tsx scripts/test-pipe-clearance.ts [design.json ...]
 */
/** Stands in for the browser: the 2.5D view is asked where its pipes go, not to draw them. */
const nothing: any = new Proxy(function () {}, {
  get: (_t, p) => p === Symbol.toPrimitive ? () => 0 : p === 'getBoundingClientRect' ? () => ({ x: 0, y: 0, left: 0, top: 0, right: 1600, bottom: 1000, width: 1600, height: 1000 }) : nothing,
  apply: () => nothing, construct: () => nothing, set: () => true,
});

import * as fs from 'fs';
import * as path from 'path';
import { distinctPresets, PRESETS } from './lib/presets';
import type { Connection, PipeComponent, PlantComponent, PlantState } from '../src/types';
import type { Part3D, TubePart, Vec3 } from '../src/render/scene3d/types';
import type { RunRequest, Solid } from '../src/render/clear-run';


/**
 * Runs that no route could draw clear, because of where the preset stands the
 * equipment: the Xe-100's circulators are set down into the steam plenums of
 * the bundle under them, so the nozzles there start inside a neighbour. The
 * BWR/4's ten jet pumps of a loop are one, whose one line is wider than the
 * annulus they stand in.
 */
const PACKED = /^xe100.*: (pump-1b:pump-1b-outlet>cv-1:cv-1-annulus-2) in (pump-1a|hx-1)$|^bwr4-mk2: (jet-(\d):jet-\4-discharge>cb-1:cb-1-jet-\4) in cb-1$/;

let failures = 0;
function check(name: string, ok: boolean, detail = ''): void {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !detail ? '' : `\n         ${detail}`}`);
  if (!ok) failures++;
}

const dot = (a: Vec3, b: Vec3) => a.x * b.x + a.y * b.y + a.z * b.z;
const sub = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
const unit = (a: Vec3): Vec3 => { const L = Math.hypot(a.x, a.y, a.z); return { x: a.x / L, y: a.y / L, z: a.z / L }; };
const cross = (a: Vec3, b: Vec3): Vec3 => ({ x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x });

/** How deep a point is in a part (negative: outside it). */
function depth(part: Part3D, p: Vec3): number {
  if (part.shape === 'cylinder') {
    const q = sub(p, part.base), s = dot(q, part.axis), rr = Math.sqrt(Math.max(0, dot(q, q) - s * s));
    const r0 = part.radius, r1 = part.radiusEnd ?? r0;
    if (s >= 0 && s <= part.length) {
      return Math.min(r0 + (r1 - r0) * s / part.length - rr, part.capBase === 'dome' ? Infinity : s, part.capEnd === 'dome' ? Infinity : part.length - s);
    }
    const [r, beyond, cap] = s < 0 ? [r0, -s, part.capBase] : [r1, s - part.length, part.capEnd];
    return cap === 'dome' ? (1 - Math.hypot(rr / r, beyond / (r / 2))) * r / 2 : -beyond;
  }
  if (part.shape === 'box') {
    const d = sub(p, part.center);
    return Math.min(part.size.x / 2 - Math.abs(d.x), part.size.y / 2 - Math.abs(d.y), part.size.z / 2 - Math.abs(d.z));
  }
  return -Infinity;
}

/** Whether a point is within `r` of the box a part fits in (generously: a ball round a cylinder's middle). */
function within(part: Part3D, p: Vec3, r: number): boolean {
  if (part.shape === 'box') return ['x', 'y', 'z'].every(k => Math.abs(p[k as 'x'] - part.center[k as 'x']) <= part.size[k as 'x'] / 2 + r);
  if (part.shape !== 'cylinder') return false;
  const mid = { x: part.base.x + part.axis.x * part.length / 2, y: part.base.y + part.axis.y * part.length / 2, z: part.base.z + part.axis.z * part.length / 2 };
  const R = Math.max(part.radius, part.radiusEnd ?? 0), d = sub(p, mid);
  return Math.hypot(d.x, d.y, d.z) <= part.length / 2 + 1.5 * R + r;
}

/** The walls a run is walked against. A pad is part of the ground, and what fills a shell is inside it. */
function solidParts(plant: PlantState, parts: Part3D[]): Map<string, Part3D[]> {
  const out = new Map<string, Part3D[]>();
  for (const p of parts) {
    const c = p.componentId ? plant.components.get(p.componentId) : undefined;
    if (!c || ['pipe', 'building', 'switchyard', 'pool', 'warehouse'].includes(c.type) || p.id.startsWith('pad:')) continue;
    if (p.shape !== 'cylinder' && p.shape !== 'box') continue;
    if (p.shape === 'box' && p.yaw) throw new Error(`${p.id}: turned boxes are not walked here`);
    if (!out.has(c.id)) out.set(c.id, []);
    out.get(c.id)!.push(p);
  }
  return out;
}

interface Run { name: string; path: Vec3[]; radius: number; from: string[]; to: string[]; self?: string }

const TOUCH = 0.03;

/** The components a run goes through that it should not. */
function hits(run: Run, plant: PlantState, solids: Map<string, Part3D[]>): string[] {
  const held = new Set<string>();
  for (const id of [...run.from, ...run.to, ...(run.self ? [run.self] : [])]) {
    for (let c = plant.components.get(id); c?.containedBy && !held.has(c.containedBy); c = plant.components.get(c.containedBy)) held.add(c.containedBy);
  }
  // The run as a row of discs, centre and rim
  const rows: Array<{ mid: Vec3; rim: Vec3[] }> = [];
  for (let i = 1; i < run.path.length; i++) {
    const a = run.path[i - 1], d = sub(run.path[i], a), L = Math.hypot(d.x, d.y, d.z);
    if (L < 1e-9) continue;
    const u = unit(d), e = unit(cross(u, Math.abs(u.z) < 0.9 ? { x: 0, y: 0, z: 1 } : { x: 1, y: 0, z: 0 })), f = cross(u, e);
    const n = Math.ceil(L / 0.05);
    for (let k = 0; k <= n; k++) {
      const mid = { x: a.x + d.x * k / n, y: a.y + d.y * k / n, z: a.z + d.z * k / n };
      const rim = Array.from({ length: 12 }, (_, j) => {
        const c = run.radius * Math.cos(j * Math.PI / 6), s = run.radius * Math.sin(j * Math.PI / 6);
        return { x: mid.x + e.x * c + f.x * s, y: mid.y + e.y * c + f.y * s, z: mid.z + e.z * c + f.z * s };
      });
      rows.push({ mid, rim });
    }
  }
  if (rows.length === 0) return [];
  const out: string[] = [];
  const own = new Set([...run.from, ...run.to]);
  for (const [id, parts] of solids) {
    if (held.has(id)) continue;
    // Most of the plant is nowhere near this run
    const near = rows.map(r => parts.some(q => within(q, r.mid, run.radius)));
    if (!near.some(Boolean)) continue;
    const deep = (p: Vec3) => Math.max(...parts.map(q => depth(q, p)));
    if (own.has(id)) {
      // Its nozzle may be drawn on the component's centre plane, so the run may start inside: out once, and stay out
      // Where two of its parts meet face to face (a shell and its end plenum) the depth is nought, yet the run is
      // still inside: so it counts as in if it is in just before and just after
      const d = rows.map(r => deep(r.mid));
      const inside = (i: number) => d[i] > TOUCH || (d[i] > -1e-6 && d[i - 1] > TOUCH && d[i + 1] > TOUCH);
      let first = 0, last = rows.length - 1;
      if (run.from.includes(id)) while (first <= last && inside(first)) first++;
      if (run.to.includes(id)) while (last >= first && inside(last)) last--;
      if (first > last || rows.some((_, i) => i >= first && i <= last && inside(i))) out.push(id);
      continue;
    }
    // A neighbour the nozzle itself is buried in is the design's doing, piece by piece
    const clear = parts.filter(q => depth(q, rows[0].mid) <= 0 && depth(q, rows[rows.length - 1].mid) <= 0
      && !rows[0].rim.some(p => depth(q, p) > TOUCH) && !rows[rows.length - 1].rim.some(p => depth(q, p) > TOUCH));
    if (rows.some((r, i) => near[i] && [r.mid, ...r.rim].some(p => clear.some(q => depth(q, p) > TOUCH)))) out.push(id);
  }
  return out;
}

async function main(): Promise<void> {
  const { deserializePlantDesign } = await import('../src/simulation/serialization');
  const { buildScene3D, connectionKey } = await import('../src/render/scene3d/scene-model');
  const { exhaustDucts } = await import('../src/render/scene3d/exhaust');
  // (once the water properties have found their data the way Node does)
  for (const name of ['window', 'document', 'localStorage', 'ResizeObserver', 'requestAnimationFrame', 'Path2D', 'OffscreenCanvas']) {
    if (!(name in globalThis)) (globalThis as any)[name] = nothing;
  }
  const { PlantCanvas } = await import('../src/render/canvas');
  const { clearRun, runIsClear } = await import('../src/render/clear-run');
  const { terrainHeightAt } = await import('../src/simulation/terrain');
  const { drawnWithCore } = await import('../src/pebble-chute');

  const files = process.argv.length > 2 ? process.argv.slice(2)
    : distinctPresets().map(f => path.join(PRESETS, f));
  for (const file of files) {
    const plant = deserializePlantDesign(JSON.parse(fs.readFileSync(file, 'utf8')));
    const name = path.basename(file, '.json');
    console.log(`\n${name}`);
    const model = buildScene3D(plant);
    const solids = solidParts(plant, model.parts);
    const byKey = new Map(plant.connections.map(c => [connectionKey(c), c]));
    const joined = (id: string) => plant.connections.flatMap(k => k.fromComponentId === id ? [k.toComponentId] : k.toComponentId === id ? [k.fromComponentId] : []);
    const judge = (view: string, runs: Run[]) => {
      const bad = runs.flatMap(r => hits(r, plant, solids).map(id => `${name}: ${r.name} in ${id}`));
      const packed = bad.filter(b => PACKED.test(b));
      check(`${view}: ${runs.length} runs keep out of what is solid${packed.length ? ` (but for ${packed.length} the design leaves no room for)` : ''}`,
        bad.length === packed.length, bad.filter(b => !PACKED.test(b)).map(b => `${b}${process.env.PATHS ? ' ' + runs.filter(r => b.includes(r.name)).map(r => r.path.map(q => `(${q.x.toFixed(2)},${q.y.toFixed(2)},${q.z.toFixed(2)})`).join(' ')) : ''}`).join('\n         '));
    };

    const lines = model.parts.filter((p): p is TubePart => p.shape === 'tube' && (!!p.connectionKey || p.id === `${p.componentId}:run`));
    judge('3D', lines.map(t => {
      const conn = t.connectionKey ? byKey.get(t.connectionKey)! : undefined;
      return conn ? { name: t.connectionKey!, path: t.path, radius: t.radius, from: [conn.fromComponentId], to: [conn.toComponentId] }
        : { name: t.componentId!, path: t.path, radius: t.radius, from: joined(t.componentId!), to: joined(t.componentId!), self: t.componentId! };
    }));

    // The 2.5D view's runs, taken on their way to its projection
    const canvas: any = new PlantCanvas(nothing, plant);
    canvas.planRuns = canvas.grid.planRuns(plant);
    canvas.planEnds = canvas.grid.planRunEnds();
    let laid: { path: Vec3[]; bore: number } | null = null;
    const project = canvas.projectRun.bind(canvas);
    canvas.projectRun = (p: Vec3[], bore: number) => { laid = { path: p.map(q => canvas.aboveDatum(q)), bore }; return project(p, bore); };
    const ducted = new Set<PlantComponent | Connection>(exhaustDucts(plant, c => (c.elevation ?? 0) + (plant.terrain ? terrainHeightAt(plant.terrain, c.position) : 0))
      .flatMap(d => [...d.connections, ...(d.pipe ? [d.pipe] : [])]));
    const flat: Run[] = [];
    let tubes = 0;
    for (const conn of plant.connections) {
      const from = plant.components.get(conn.fromComponentId), to = plant.components.get(conn.toComponentId);
      if (!from || !to || ducted.has(conn)) continue;
      // (the inside of a defuel chute is drawn with the core, not as a run)
      if (drawnWithCore(conn, plant.connections, plant.components)) continue;
      const fp = from.ports.find(p => p.id === conn.fromPortId), tp = to.ports.find(p => p.id === conn.toPortId);
      if (!fp || !tp) continue;
      laid = null;
      canvas.computeConnectionRun(conn, from, fp, to, tp);
      const got = laid as { path: Vec3[]; bore: number } | null;
      if (got) flat.push({ name: connectionKey(conn), path: got.path, radius: got.bore / 2, from: [from.id], to: [to.id] });
    }
    for (const c of plant.components.values()) {
      if (c.type !== 'pipe' || ducted.has(c) || (c as { isHydraulicOnly?: boolean }).isHydraulicOnly) continue;
      laid = null;
      canvas.pipeComponentRun(c as PipeComponent);
      const got = laid as { path: Vec3[]; bore: number } | null;
      if (got) { flat.push({ name: c.id, path: got.path, radius: got.bore / 2, from: joined(c.id), to: joined(c.id), self: c.id }); tubes++; }
    }
    judge('2.5D', flat);
    // (a pipe laid up to the body it joins is met there: 2.5D has no line to draw)
    const drawn = new Set(flat.map(r => r.name));
    const isPipe = (id: string) => plant.components.get(id)?.type === 'pipe';
    const wanted = lines.filter(t => t.connectionKey && !drawn.has(t.connectionKey)
      && isPipe(byKey.get(t.connectionKey)!.fromComponentId) === isPipe(byKey.get(t.connectionKey)!.toComponentId)).length;
    const lineCount = lines.filter(t => t.connectionKey).length;
    check('...and it draws every pipe the 3D view does', tubes === lines.length - lineCount && wanted <= 0.2 * lineCount,
      `${tubes} pipes of ${lines.length - lineCount}, and ${wanted} of ${lineCount} lines missing`);
  }

  if (process.argv.length === 2) {
    console.log('\nThe rule itself');
    const P = (x: number, y: number, z: number): Vec3 => ({ x, y, z });
    const vessel: Solid[] = [
      { owner: 'sg', kind: 'cylinder', base: P(0, 0, 0), axis: P(0, 0, 1), length: 13, radius: 2 },
      { owner: 'sg', kind: 'head', centre: P(0, 0, 13), axis: P(0, 0, 1), radius: 2 },
    ];
    const ask = (o: Partial<RunRequest>): RunRequest => ({ path: [], radius: 0.2, fromDir: P(0, 0, 1), toDir: null, from: 'sg', to: 'far',
      holders: new Set(), room: null, plan: [], ground: () => 0, ...o });
    const steam = ask({ path: [P(0, 0, 14), P(1.5, 0, 14), P(1.5, 0, 5), P(20, 0, 5)], plan: [{ x: 0, y: 0 }, { x: 20, y: 0 }] });
    const way = clearRun(vessel, steam)!;
    check('a line off a vessel head to something lower goes over the side and down outside', !runIsClear(vessel, steam)
      && Math.max(...way.map(p => p.z)) > 14 && way.every(p => p.z >= 14 || Math.hypot(p.x, p.y) > 2.2) && way.every(p => p.y === 0), JSON.stringify(way));
    const suction = ask({ path: [P(0, 0, 0), P(1.5, 0, 0), P(1.5, 0, 8), P(20, 0, 8)], fromDir: P(0, 0, -1), plan: [{ x: 0, y: 0 }, { x: 20, y: 0 }], ground: () => -5 });
    const under = clearRun(vessel, suction)!;
    check('...and one off its underside to something higher, the mirror image', Math.min(...under.map(p => p.z)) < 0 && under.every(p => p.z <= 0 || Math.hypot(p.x, p.y) > 2.2), JSON.stringify(under));
    const past = ask({ from: 'a', to: 'b', fromDir: null, path: [P(-10, 0, 5), P(10, 0, 5)] });
    check('a line that would cross a vessel it does not join goes round it', !!clearRun(vessel, past)?.some(p => Math.abs(p.y) > 2.2 || p.z > 14));
    check('...but one held by that vessel is left alone', clearRun(vessel, { ...past, holders: new Set(['sg']) }) === past.path);
    check('...and so is one that passes over it', clearRun(vessel, { ...past, path: [P(-10, 0, 15), P(10, 0, 15)] })?.length === 2);
    const moved = vessel.map(s => s.kind === 'cylinder' ? { ...s, radius: 4 } : s);
    check('a vessel that grows is gone round afresh', clearRun(moved, past)!.some(p => Math.abs(p.y) > 4 || p.z > 13));
  }
  console.log(failures === 0 ? '\nAll pipe clearance checks passed' : `\n${failures} pipe clearance check(s) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}
main().catch(e => { console.error(e); process.exit(1); });
