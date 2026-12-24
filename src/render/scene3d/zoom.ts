/**
 * The 3D camera's zoom step, apart from three.js and the page so it can be
 * checked headlessly. Points are three.js axes (y up).
 */
export interface Point3 { x: number; y: number; z: number }

export interface ZoomLimits {
  /** Zooming in stops when the eye is this near the point zoomed about. */
  nearest: number;
  /** The orbit target is never nearer the eye than this. */
  minDistance: number;
  /** Zooming out stops when the eye is this far from `center`. */
  maxDistance: number;
  center: Point3;
  /** The eye stays this far above the ground. */
  clearance: number;
  /** Height of the ground at a plan position. */
  ground: (x: number, z: number) => number;
}

/** Halvings used to find where the line of sight meets the ground, or a step the distance limit. */
const BISECTIONS = 40;

const dist = (a: Point3, b: Point3) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const along = (p: Point3, dir: Point3, r: number): Point3 => ({ x: p.x + dir.x * r, y: p.y + dir.y * r, z: p.z + dir.z * r });

/** The value nearest `bad` that passes, given that `ok` does. */
function nearest(ok: number, bad: number, test: (v: number) => boolean): number {
  if (test(bad)) return bad;
  for (let i = 0; i < BISECTIONS; i++) {
    const mid = (ok + bad) / 2;
    if (test(mid)) ok = mid; else bad = mid;
  }
  return ok;
}

/**
 * Scale the eye's distance from `about` by s (under 1 is zooming in). The
 * view does not turn, so the point stays where it is on the screen.
 *
 * What is on the screen depends on the eye and the way it looks; how far
 * along the line of sight the orbit target sits changes nothing drawn. So
 * the target never limits a step. It is put where it is useful:
 *  - zooming in, no nearer than the depth of the point zoomed about. A
 *    target left close to the eye while the eye travels a long way would
 *    make every later step that is measured from it tiny
 *  - never below the ground: it slides up the line of sight instead
 *
 * The ground limits only the eye, and by lifting it, never by refusing the
 * step. Zooming out from under something tall moves the eye down as well as
 * back; it is held up enough that the target gets no nearer.
 */
export function zoomStep(eye: Point3, target: Point3, about: Point3, s: number, lim: ZoomLimits): { eye: Point3; target: Point3 } {
  const r = dist(eye, target), d = dist(eye, about);
  if (!(r > 0) || !(d > 0)) return { eye, target };
  const dir: Point3 = { x: (target.x - eye.x) / r, y: (target.y - eye.y) / r, z: (target.z - eye.z) / r };
  const moved = (k: number): Point3 => ({
    x: about.x + (eye.x - about.x) * k, y: about.y + (eye.y - about.y) * k, z: about.z + (eye.z - about.z) * k,
  });
  if (s < 1) s = Math.max(s, Math.min(1, lim.nearest / d));
  else {
    const far = Math.max(lim.maxDistance, dist(eye, lim.center));
    s = nearest(1, s, k => dist(moved(k), lim.center) <= far);
  }
  if (s === 1) return { eye, target };

  const e = moved(s);
  const over = (p: Point3) => p.y - lim.ground(p.x, p.z);
  let lift = Math.max(0, lim.clearance - over(e));
  if (s > 1) lift = Math.max(lift, -over(along(e, dir, r)));
  e.y += lift;

  const depth = (about.x - e.x) * dir.x + (about.y - e.y) * dir.y + (about.z - e.z) * dir.z;
  const want = Math.min(lim.maxDistance, Math.max(lim.minDistance, s < 1 ? Math.max(r * s, depth) : r * s));
  const reach = nearest(0, want, k => over(along(e, dir, k)) >= 0);
  return { eye: e, target: along(e, dir, Math.max(lim.minDistance, reach)) };
}
