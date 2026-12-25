/**
 * Pipes and ducts as the 3D view draws them: a steel wall round its fluid,
 * opened by a slot along its whole length on the side toward the camera.
 *
 * What the slot shows is the inner wall, painted in the live fluid colour;
 * the outside is the pipe's own steel. The slot is as wide as the cutaway
 * angle and follows the camera, so it cannot be cut into the mesh. Instead
 * every vertex carries the point of the pipe's own centreline it stands
 * round and the way the centreline runs there, and the shader
 * (installPathShader) leaves out what lies in the wedge about that line,
 * exactly as a turbine casing is opened about its shaft. The two faces the
 * slot cuts through the wall are strips the vertex shader swings into place
 * (LIP). Nothing is done per pipe per frame.
 *
 * Weld bands, nozzles and end caps are closed all round (CLOSED): they
 * bridge the slot, and are what makes it read as a cut pipe and not a trough.
 *
 * Geometry is in three's axes, world placed (the mesh has no transform).
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { spoolLengths } from '../valve-spool';
import { SPECK_GLSL, SpeckUniforms } from './specks';
import type { DuctPart, DuctSection, TubePart, Vec3 } from './types';

/** What a vertex belongs to (the KIND attribute). */
const OUTER = 0;     // outside of the wall: steel, with the slot left out
const CLOSED = 1;    // bands, nozzles, caps: steel, never cut
const INNER = 2;     // inside of the wall: the fluid's colour
const LIP = 3;       // LIP + 0 / LIP + 1: the slot's two cut faces
const KIND = 'aPathKind', POINT = 'aPathPoint', DIR = 'aPathDir', GROUND = 'aPathGround';

/** Sides of a round pipe. */
const SIDES = 20;
/** Bend radius of an elbow in pipe radii: a long-radius elbow, 1.5 diameters. */
const ELBOW_BEND_RADII = 3;
/** Steps in a right-angle elbow. */
const ELBOW_STEPS = 8;
/** Past this turn (radians) a corner too tight for an elbow is a ball, not a mitre. */
const MITRE_MAX_TURN = 150 * Math.PI / 180;
/** Weld bands: how far they stand out and how wide they are, in pipe radii, and the longest bare pipe between two (m, and in radii). */
const BAND_HEIGHT = 0.07, BAND_WIDTH = 0.3, BAND_SPACING_M = 6, BAND_SPACING_RADII = 24;
/** A nozzle: thickened to this many pipe radii at the wall, back to the pipe's own over its length; it starts inside the (curved) wall. */
const NOZZLE_RADII = 1.32, NOZZLE_LAND = 0.35, NOZZLE_LENGTH = 1.1, NOZZLE_SUNK = 0.6;

function toThree(v: Vec3, what: string): THREE.Vector3 {
  if (!Number.isFinite(v.x) || !Number.isFinite(v.y) || !Number.isFinite(v.z)) {
    throw new Error(`View3D: ${what} is not a finite point (${JSON.stringify(v)})`);
  }
  return new THREE.Vector3(v.x, v.z, -v.y);
}

/** Triangles with the path attributes, gathered up piece by piece. */
class Mesher {
  private pos: number[] = [];
  private nrm: number[] = [];
  private pts: number[] = [];
  private dirs: number[] = [];
  private kinds: number[] = [];
  private idx: number[] = [];

  vertex(p: THREE.Vector3, n: THREE.Vector3, c: THREE.Vector3, d: THREE.Vector3, kind: number): number {
    this.pos.push(p.x, p.y, p.z);
    this.nrm.push(n.x, n.y, n.z);
    this.pts.push(c.x, c.y, c.z);
    this.dirs.push(d.x, d.y, d.z);
    this.kinds.push(kind);
    return this.kinds.length - 1;
  }

  tri(a: number, b: number, c: number): void { this.idx.push(a, b, c); }

  /** Join two rows of vertices of equal length; `flip` turns the faces over. */
  strip(a: number[], b: number[], flip: boolean): void {
    for (let i = 0; i + 1 < a.length; i++) {
      if (flip) { this.tri(a[i], b[i], a[i + 1]); this.tri(b[i], b[i + 1], a[i + 1]); }
      else { this.tri(a[i], a[i + 1], b[i]); this.tri(b[i], a[i + 1], b[i + 1]); }
    }
  }

  build(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nrm, 3));
    g.setAttribute(POINT, new THREE.Float32BufferAttribute(this.pts, 3));
    g.setAttribute(DIR, new THREE.Float32BufferAttribute(this.dirs, 3));
    g.setAttribute(KIND, new THREE.Float32BufferAttribute(this.kinds, 1));
    g.setIndex(this.idx);
    return g;
  }
}

/** A cross-section of a pipe: centre, direction, two axes across it, and for a mitred corner the plane it is cut on. `r`: outer radius, where it is not the pipe's own. */
interface Ring { r?: number; c: THREE.Vector3; d: THREE.Vector3; n: THREE.Vector3; b: THREE.Vector3; mitre?: THREE.Vector3 }

/** The strips of a surface about one ring: vertices once round (first = last) at radius r. */
function round(m: Mesher, ring: Ring, r: number, kind: number, normal: (q: THREE.Vector3) => THREE.Vector3): number[] {
  const out: number[] = [];
  for (let i = 0; i <= SIDES; i++) {
    const phi = (i / SIDES) * 2 * Math.PI;
    const q = ring.n.clone().multiplyScalar(Math.cos(phi)).addScaledVector(ring.b, Math.sin(phi));
    const p = ring.c.clone().addScaledVector(q, r);
    if (ring.mitre) p.addScaledVector(ring.d, -r * q.dot(ring.mitre) / ring.d.dot(ring.mitre));
    out.push(m.vertex(p, normal(q), ring.c, ring.d, kind));
  }
  return out;
}

/** A surface of revolution about a straight stretch: (s along, r) points joined in order; walked so its outside is on the left of travel. */
function turned(m: Mesher, at: Ring, profile: Array<[number, number]>, kind: number): void {
  for (let k = 0; k + 1 < profile.length; k++) {
    const [s0, r0] = profile[k], [s1, r1] = profile[k + 1];
    const len = Math.hypot(s1 - s0, r1 - r0);
    const nr = (s1 - s0) / len, ns = -(r1 - r0) / len;
    const normal = (q: THREE.Vector3) => q.clone().multiplyScalar(nr).addScaledVector(at.d, ns);
    const ring = (s: number): Ring => ({ ...at, c: at.c.clone().addScaledVector(at.d, s) });
    m.strip(round(m, ring(s0), r0, kind, normal), round(m, ring(s1), r1, kind, normal), false);
  }
}

/** `groundAt`: the height (model z) of what lies under a point of the centreline: ground, or a floor. */
export function tubeGeometry(p: TubePart, groundAt: (p: Vec3) => number): THREE.BufferGeometry | null {
  const r = p.radius, ri = p.radius - p.wall;
  if (!(r > 0) || !(p.wall > 0) || !(ri > 0)) throw new Error(`View3D: tube ${p.id} has bad radius ${r}, wall ${p.wall}`);
  // Drop repeated points: a zero-length leg has no direction
  const pts: THREE.Vector3[] = [];
  for (const v of p.path) {
    const t = toThree(v, `tube ${p.id} path point`);
    if (pts.length === 0 || t.distanceTo(pts[pts.length - 1]) > r * 1e-6) pts.push(t);
  }
  if (pts.length < 2) return null;
  const n = pts.length;
  const dirs: THREE.Vector3[] = [], lens: number[] = [];
  for (let k = 0; k < n - 1; k++) {
    const d = pts[k + 1].clone().sub(pts[k]);
    lens.push(d.length());
    dirs.push(d.normalize());
  }

  const m = new Mesher();
  const balls: THREE.BufferGeometry[] = [];
  // Runs of rings, broken only where a corner doubles back on itself
  let run: Ring[] = [];
  const runs: Ring[][] = [run];
  const bands: Ring[] = [];
  const d0 = dirs[0];
  let nx = new THREE.Vector3().crossVectors(d0, Math.abs(d0.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0)).normalize();
  let bx = new THREE.Vector3().crossVectors(d0, nx);
  const ringAt = (c: THREE.Vector3, d: THREE.Vector3, mitre?: THREE.Vector3): Ring => ({ c, d, n: nx.clone(), b: bx.clone(), mitre });
  // The narrow length at a throttling valve, and how much of its leg an elbow has to leave it
  const spool = p.spool;
  if (spool && !(spool.radius > 0 && spool.radius < r)) throw new Error(`View3D: tube ${p.id} narrows to ${spool.radius} from ${r}`);
  const spoolLeg = !spool ? -1 : spool.end === 'from' ? 0 : n - 2;
  const spoolRun = spool ? spoolLengths(2 * spool.radius, 2 * r, lens[spoolLeg]) : null;
  /** The rings of the spool, going away from the valve. */
  const spoolRings = (from: THREE.Vector3, away: THREE.Vector3, d: THREE.Vector3): Ring[] => [
    { ...ringAt(from.clone(), d), r: spool!.radius },
    { ...ringAt(from.clone().addScaledVector(away, spoolRun!.narrow), d), r: spool!.radius },
    ringAt(from.clone().addScaledVector(away, spoolRun!.full), d),
  ];
  if (spoolLeg === 0 && spool!.end === 'from') {
    const rings = spoolRings(pts[0], d0, d0);
    run.push(...rings);
    bands.push(rings[2]);
  } else run.push(ringAt(pts[0], d0));
  let legFrom = 0;   // where the current leg's straight part starts, from its first point
  const straight = (k: number, to: number) => {
    // Weld bands where a long straight is made of several lengths of pipe
    const L = to - legFrom;
    const parts = Math.ceil(L / Math.max(BAND_SPACING_M, BAND_SPACING_RADII * r));
    for (let i = 1; i < parts; i++) {
      bands.push(ringAt(pts[k].clone().addScaledVector(dirs[k], legFrom + (i / parts) * L), dirs[k]));
    }
  };
  for (let k = 1; k < n - 1; k++) {
    const a = dirs[k - 1], b = dirs[k];
    const cross = new THREE.Vector3().crossVectors(a, b);
    const theta = Math.atan2(cross.length(), a.dot(b));
    if (theta < 1e-4) { straight(k - 1, lens[k - 1]); legFrom = 0; continue; }   // straight through
    const turnAxis = cross.clone().normalize();
    const turn = (angle: number) => { nx.applyAxisAngle(turnAxis, angle); bx.applyAxisAngle(turnAxis, angle); };
    // An elbow is trimmed back from the corner along both legs; each leg gives at most half its
    // length to each of its two ends (an end leg has only one elbow to feed). Under a bend radius of one pipe radius it would fold
    // through itself: the pipe is mitred there instead
    const tanHalf = Math.tan(theta / 2);
    const spare = (leg: number) => leg === spoolLeg ? 0.95 * (lens[leg] - spoolRun!.full)
      : (leg === 0 || leg === n - 2 ? 0.95 : 0.5) * lens[leg];
    const R = Math.min(ELBOW_BEND_RADII * r, Math.min(spare(k - 1), spare(k)) / tanHalf);
    if (R > r * 1.02) {
      const trim = R * tanHalf;
      const start = pts[k].clone().addScaledVector(a, -trim);
      const inward = new THREE.Vector3().crossVectors(turnAxis, a);
      const centre = start.clone().addScaledVector(inward, R);
      straight(k - 1, lens[k - 1] - trim);
      bands.push(ringAt(start, a.clone()));
      const steps = Math.max(2, Math.ceil(theta / (Math.PI / 2) * ELBOW_STEPS));
      const arm = start.clone().sub(centre);
      for (let i = 0; i <= steps; i++) {
        if (i > 0) turn(theta / steps);
        const at = (i / steps) * theta;
        run.push(ringAt(centre.clone().add(arm.clone().applyAxisAngle(turnAxis, at)), a.clone().applyAxisAngle(turnAxis, at)));
      }
      bands.push(ringAt(run[run.length - 1].c, b.clone()));
      legFrom = trim;
    } else if (theta < MITRE_MAX_TURN) {
      const mitre = a.clone().add(b).normalize();
      straight(k - 1, lens[k - 1]);
      run.push(ringAt(pts[k], a, mitre));
      turn(theta);
      run.push(ringAt(pts[k], b, mitre));
      legFrom = 0;
    } else {
      straight(k - 1, lens[k - 1]);
      run.push(ringAt(pts[k], a));
      const s = new THREE.SphereGeometry(r, SIDES, SIDES / 2);
      s.translate(pts[k].x, pts[k].y, pts[k].z);
      balls.push(asClosed(s));
      turn(theta);
      run = [ringAt(pts[k], b)];
      runs.push(run);
      legFrom = 0;
    }
  }
  straight(n - 2, lens[n - 2]);
  if (spool?.end === 'to') {
    const rings = spoolRings(pts[n - 1], dirs[n - 2].clone().negate(), dirs[n - 2]).reverse();
    run.push(...rings);
    bands.push(rings[0]);
  } else run.push(ringAt(pts[n - 1], dirs[n - 2]));

  for (const rings of runs.map(q => atFloorEdges(q, r, groundAt))) {
    let outer: number[] | null = null, inner: number[] | null = null;
    let lips: [number[], number[]] | null = null, before: Ring | null = null;
    for (const g of rings) {
      const ro = g.r ?? r, rin = ro * ri / r;
      // A reducer's sides face back along the pipe: its own vertices at both ends, so the pipe either side stays smooth
      const r0 = before ? before.r ?? r : ro;
      if (before && r0 !== ro) {
        const L = before.c.distanceTo(g.c), slope = (r0 - ro) / L;
        const facing = (q: THREE.Vector3) => q.clone().addScaledVector(g.d, slope).normalize();
        outer = round(m, before, r0, OUTER, facing);
        inner = round(m, before, r0 * ri / r, INNER, q => facing(q).negate());
        m.strip(outer, round(m, g, ro, OUTER, facing), false);
        m.strip(inner, round(m, g, rin, INNER, q => facing(q).negate()), true);
        outer = inner = null;
      }
      const o = round(m, g, ro, OUTER, q => q);
      const i = round(m, g, rin, INNER, q => q.clone().negate());
      // The slot's faces: a point at each radius of the wall, swung to its place by the shader
      const lip = [0, 1].map(side => [rin, ro].map(rr =>
        m.vertex(g.c.clone().addScaledVector(g.n, rr), g.b, g.c, g.d, LIP + side))) as [number[], number[]];
      if (outer && inner) {
        m.strip(outer, o, false);
        m.strip(inner, i, true);
      }
      if (lips) {
        m.strip(lips[0], lip[0], false);
        m.strip(lips[1], lip[1], true);
      }
      outer = o; inner = i; lips = lip; before = g;
    }
  }
  const w = BAND_WIDTH * r / 2, R = (1 + BAND_HEIGHT) * r;
  for (const b of bands) turned(m, b, [[-w, ri], [-w, R], [w, R], [w, ri]], CLOSED);
  const first = runs[0][0], last = run[run.length - 1];
  const back = { ...last, d: last.d.clone().negate(), b: last.b.clone().negate() };   // looking in from the far end
  for (const [end, ring, L] of [[p.ends?.from, first, lens[0]], [p.ends?.to, back, lens[n - 2]]] as const) {
    // Closed off, seen from outside as steel and from inside as what the pipe holds
    const ro = ring.r ?? r;
    turned(m, ring, [[0, 0], [0, ro]], CLOSED);
    turned(m, ring, [[0, ro * ri / r], [0, 0]].map(([s, q]) => [s + 1e-3 * r, q]) as Array<[number, number]>, INNER);
    if (end !== 'nozzle') continue;
    const taper = Math.min(NOZZLE_LENGTH * r, 0.8 * L), land = NOZZLE_LAND * taper / NOZZLE_LENGTH;
    turned(m, ring, [[-NOZZLE_SUNK * r, NOZZLE_RADII * r], [land, NOZZLE_RADII * r], [taper, r * 1.01], [taper, ri]], CLOSED);
  }
  return withGround(mergeAll([m.build(), ...balls], `tube ${p.id}`), groundAt);
}

/** How finely a straight is searched for a change in what lies under it, and the change that counts (m). */
const FLOOR_SEARCH_M = 0.2, FLOOR_STEP_M = 0.01;

/** The rings with a pair more wherever a straight passes from over one floor to over another, so each side is told its own. `full`: the pipe's own radius. */
function atFloorEdges(rings: Ring[], full: number, groundAt: (p: Vec3) => number): Ring[] {
  const out: Ring[] = [];
  rings.forEach((a, i) => {
    out.push(a);
    const b = rings[i + 1];
    if (!b || a.d.distanceTo(b.d) > 1e-6) return;
    const L = a.c.distanceTo(b.c), n = Math.ceil(L / FLOOR_SEARCH_M);
    const at = (t: number) => a.c.clone().lerp(b.c, t);
    const under = (t: number) => { const c = at(t); return groundAt({ x: c.x, y: -c.z, z: c.y }); };
    let g0 = under(0);
    for (let k = 1; k <= n; k++) {
      const g1 = under(k / n);
      if (Math.abs(g1 - g0) > FLOOR_STEP_M) {
        let lo = (k - 1) / n, hi = k / n;
        for (let j = 0; j < 12; j++) {
          const mid = (lo + hi) / 2;
          if (Math.abs(under(mid) - g0) > FLOOR_STEP_M) hi = mid; else lo = mid;
        }
        for (const t of [lo, hi]) if (t > 0 && t < 1) {
          out.push({ c: at(t), d: a.d, n: a.n, b: a.b, ...(a.r === undefined && b.r === undefined ? {} : { r: (a.r ?? full) * (1 - t) + (b.r ?? full) * t }) });
        }
      }
      g0 = g1;
    }
  });
  return out;
}

/** Each vertex told the height of the ground at its centreline point (see BURIED in installPathShader). */
function withGround(g: THREE.BufferGeometry, groundAt: (p: Vec3) => number): THREE.BufferGeometry {
  const c = g.getAttribute(POINT), out = new Float32Array(c.count);
  for (let i = 0; i < c.count; i++) out[i] = groundAt({ x: c.getX(i), y: -c.getZ(i), z: c.getY(i) });
  g.setAttribute(GROUND, new THREE.Float32BufferAttribute(out, 1));
  return g;
}

/** A plain geometry given the path attributes of a part that is never cut. */
function asClosed(g: THREE.BufferGeometry): THREE.BufferGeometry {
  const n = g.getAttribute('position').count;
  g.deleteAttribute('uv');
  g.setAttribute(POINT, new THREE.Float32BufferAttribute(new Float32Array(3 * n), 3));
  g.setAttribute(DIR, new THREE.Float32BufferAttribute(new Float32Array(3 * n), 3));
  g.setAttribute(KIND, new THREE.Float32BufferAttribute(new Float32Array(n).fill(CLOSED), 1));
  return g;
}

function mergeAll(geoms: THREE.BufferGeometry[], what: string): THREE.BufferGeometry {
  if (geoms.length === 1) return geoms[0];
  const merged = mergeGeometries(geoms, false);
  for (const g of geoms) g.dispose();
  if (!merged) throw new Error(`View3D: could not merge the pieces of ${what}`);
  return merged;
}

// ---------------------------------------------------------------------------
// Ducts

/** Share of the fluid's colour inside a pipe that shows whatever light falls there. */
const INNER_GLOW = 0.55;
/** Steps along each quarter of a duct's outline: a corner is always a vertex, so a square end is sharp. */
const DUCT_QUARTER_STEPS = 10;

/** The duct's section where a plane `s` metres along its axis cuts it: straight lines between the sections given. */
export function ductSectionAt(sections: DuctSection[], s: number): DuctSection {
  let k = 1;
  while (k < sections.length - 1 && sections[k].s < s) k++;
  const a = sections[k - 1], b = sections[k];
  const t = (s - a.s) / (b.s - a.s);
  const mix = (u: number, v: number) => u + (v - u) * t;
  return { s, x: mix(a.x, b.x), y: mix(a.y, b.y), halfWidth: mix(a.halfWidth, b.halfWidth),
    halfHeight: mix(a.halfHeight, b.halfHeight), round: mix(a.round, b.round) };
}

export function ductGeometry(p: DuctPart, groundAt: (p: Vec3) => number): THREE.BufferGeometry {
  const o = toThree(p.origin, `duct ${p.id} origin`);
  const axis = toThree(p.axis, `duct ${p.id} axis`), ex = toThree(p.across, `duct ${p.id} across`);
  if (Math.abs(axis.length() - 1) > 1e-6 || Math.abs(ex.length() - 1) > 1e-6 || Math.abs(axis.dot(ex)) > 1e-6) {
    throw new Error(`View3D: duct ${p.id} axis and across are not perpendicular unit vectors`);
  }
  const ey = new THREE.Vector3().crossVectors(axis, ex);
  const S = p.sections;
  if (S.length < 2) throw new Error(`View3D: duct ${p.id} has ${S.length} section(s)`);
  S.forEach((q, k) => {
    if (!(q.halfWidth > 0) || !(q.halfHeight > 0) || !(q.round >= 0 && q.round <= 1) || (k > 0 && !(q.s > S[k - 1].s))) {
      throw new Error(`View3D: duct ${p.id} has a bad section ${JSON.stringify(q)}`);
    }
  });
  const centre = (q: DuctSection) => o.clone().addScaledVector(axis, q.s).addScaledVector(ex, q.x).addScaledVector(ey, q.y);
  /** Outline point `f` of the way (0..1) along quarter `k`, `out` metres outside the wall, and its derivative with f. */
  const outline = (q: DuctSection, k: number, f: number, out: number) => {
    const a = q.halfWidth + out, b = q.halfHeight + out;
    const corner = (j: number): [number, number] => [[a, -b], [a, b], [-a, b], [-a, -b]][j % 4] as [number, number];
    const [x0, y0] = corner(k), [x1, y1] = corner(k + 1);
    const th = (k - 0.5 + f) * Math.PI / 2;
    const mix = (u: number, v: number) => u * (1 - q.round) + v * q.round;
    const at = centre(q).addScaledVector(ex, mix(x0 + (x1 - x0) * f, a * Math.cos(th))).addScaledVector(ey, mix(y0 + (y1 - y0) * f, b * Math.sin(th)));
    const along = ex.clone().multiplyScalar(mix(x1 - x0, -a * Math.sin(th) * Math.PI / 2))
      .addScaledVector(ey, mix(y1 - y0, b * Math.cos(th) * Math.PI / 2));
    return { at, along };
  };
  const m = new Mesher();
  /** The skin between two sections, `out0`/`out1` metres outside the wall there; `inside` faces in. */
  const skin = (q0: DuctSection, q1: DuctSection, out0: number, out1: number, kind: number, inside: boolean) => {
    const c0 = centre(q0), c1 = centre(q1);
    const dir = c1.clone().sub(c0);
    const d = dir.lengthSq() > 0 ? dir.normalize() : axis;
    for (let k = 0; k < 4; k++) {
      const rows: [number[], number[]] = [[], []];
      for (let i = 0; i <= DUCT_QUARTER_STEPS; i++) {
        const f = i / DUCT_QUARTER_STEPS;
        const u = outline(q0, k, f, out0), v = outline(q1, k, f, out1);
        const span = v.at.clone().sub(u.at);
        for (const [e, w, c] of [[0, u, c0], [1, v, c1]] as const) {
          const normal = new THREE.Vector3().crossVectors(w.along, span).normalize();
          if (inside) normal.negate();
          rows[e].push(m.vertex(w.at, normal, c, d, kind));
        }
      }
      m.strip(rows[0], rows[1], inside);
    }
  };
  for (let k = 0; k + 1 < S.length; k++) {
    // Plate, too thin to see its edge: one surface, whose two sides differ
    skin(S[k], S[k + 1], 0, 0, OUTER, false);
    skin(S[k], S[k + 1], 0, 0, INNER, true);
  }
  for (const rib of p.ribs) {
    const a = ductSectionAt(S, rib.s - rib.thickness / 2), b = ductSectionAt(S, rib.s + rib.thickness / 2);
    skin(a, a, 0, rib.height, OUTER, false);
    skin(a, b, rib.height, rib.height, OUTER, false);
    skin(b, b, rib.height, 0, OUTER, false);
  }
  return withGround(m.build(), groundAt);
}

// ---------------------------------------------------------------------------
// Shader

export interface PathShaderUniforms {
  /** The eye the slots face, and cos of their half-width (over 1: closed): shared by every cut part. */
  uCutEye3: { value: THREE.Vector3 };
  uCutCos: { value: number };
  uShell: { value: THREE.Color };
  /** The steel's roughness and metalness. */
  uShellFinish: { value: THREE.Vector2 };
  /** Outer radius of a round pipe (a duct's largest half-width). */
  uPathRadius: { value: number };
}

/**
 * The slot (see the file comment). The material's own colour is the fluid's.
 *
 * BURIED. A pipe laid at ground level is half in the ground, which hides
 * the bottom of its outside. Its inside is still shown whole: a point of it
 * that the ground stands in front of, seen in through the slot of a pipe
 * that shows above the ground at all, is given the depth of the ground's
 * own surface there. Everything between the two is underground, so nothing
 * else changes places with it.
 */
export function installPathShader(mat: THREE.MeshStandardMaterial, uniforms: PathShaderUniforms & SpeckUniforms, cutFaceShade: number): void {
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
attribute vec3 ${POINT};
attribute vec3 ${DIR};
attribute float ${KIND};
attribute float ${GROUND};
varying float vPathGround;
varying vec3 vPathWorld;
uniform vec3 uCutEye3;
uniform float uCutCos;
varying vec3 vPathOff;
varying vec3 vPathDir;
varying vec3 vPathEye;
varying float vPathKind;`)
      .replace('#include <beginnormal_vertex>', `#include <beginnormal_vertex>
  // A cut face: turned from the way to the eye by half the slot's width, to its own side
  vec3 lipOut = vec3(0.0);
  if (${KIND} > 2.5 && uCutCos <= 1.0) {
    float lipSide = ${KIND} > 3.5 ? -1.0 : 1.0;
    vec3 lipE = uCutEye3 - ${POINT};
    lipE = normalize(lipE - ${DIR} * dot(lipE, ${DIR}));
    lipOut = uCutCos * lipE + lipSide * sqrt(1.0 - uCutCos * uCutCos) * cross(${DIR}, lipE);
    objectNormal = -lipSide * cross(${DIR}, lipOut);
  }`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
  if (${KIND} > 2.5) transformed = ${POINT} + length(position - ${POINT}) * lipOut;`)
      .replace('#include <project_vertex>', `#include <project_vertex>
  vPathGround = ${GROUND};
  vPathWorld = transformed;
  vPathOff = transformed - ${POINT};
  vPathDir = ${DIR};
  vPathEye = uCutEye3 - ${POINT};
  vPathKind = ${KIND};`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
uniform float uCutCos;
uniform float uPathRadius;
varying float vPathGround;
varying vec3 vPathWorld;
${SPECK_GLSL}
uniform vec3 uShell;
uniform vec2 uShellFinish;
varying vec3 vPathOff;
varying vec3 vPathDir;
varying vec3 vPathEye;
varying float vPathKind;`)
      .replace('void main() {', `void main() {
  if (vPathKind < 0.5) {
    vec3 cutU = normalize(vPathDir);
    vec3 cutD = vPathOff - cutU * dot(vPathOff, cutU);
    vec3 cutE = vPathEye - cutU * dot(vPathEye, cutU);
    if (dot(cutD, cutE) > uCutCos * length(cutD) * length(cutE)) discard;
  }`)
      .replace('#include <color_fragment>', `#include <color_fragment>
  diffuseColor.rgb = specked(diffuseColor.rgb, vPathWorld);
  if (vPathKind < 1.5) diffuseColor.rgb = uShell;
  else if (vPathKind > 2.5) diffuseColor.rgb = uShell * ${cutFaceShade.toFixed(3)};`)
      .replace('#include <logdepthbuf_fragment>', `#include <logdepthbuf_fragment>
  if (vPathKind > 1.5 && vPathWorld.y < vPathGround && cameraPosition.y > vPathGround) {
    vec3 U = normalize(vPathDir), A = vPathWorld - vPathOff;
    if (A.y + uPathRadius > vPathGround) {
      // Where the line of sight enters the pipe, and whether that is in the slot
      vec3 D = vPathWorld - cameraPosition, O = cameraPosition - A;
      vec3 d = D - U * dot(D, U), o = O - U * dot(O, U);
      float a = dot(d, d), b = dot(o, d), c = dot(o, o) - uPathRadius * uPathRadius;
      vec3 e = o + d * ((-b - sqrt(max(b * b - a * c, 0.0))) / a);
      vec3 cutE = vPathEye - U * dot(vPathEye, U);
      // (a lip is the slot's own edge, where rounding would decide)
      if (vPathKind > 2.5 || dot(e, cutE) > uCutCos * length(e) * length(cutE)) {
        float t = (cameraPosition.y - vPathGround) / (cameraPosition.y - vPathWorld.y);
        gl_FragDepth = log2(1.0 + (vFragDepth - 1.0) * t * 0.998) * logDepthBufFC * 0.5;
      }
    }
  }`)
      .replace('#include <metalnessmap_fragment>', `#include <metalnessmap_fragment>
  if (vPathKind < 1.5) { roughnessFactor = uShellFinish.x; metalnessFactor = uShellFinish.y; }`)
      // The pipe's own closed shape throws the shadows, so its inside lies in its own shade
      // whatever the slot faces: part of the fluid's colour is shown unlit, or it could not be read
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
  if (vPathKind > 1.5 && vPathKind < 2.5) { totalEmissiveRadiance += ${INNER_GLOW.toFixed(3)} * diffuseColor.rgb; diffuseColor.rgb *= 1.0 - ${INNER_GLOW.toFixed(3)}; }`);
  };
  mat.customProgramCacheKey = () => 'scene3d-path';
}
