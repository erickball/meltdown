/**
 * The 3D camera's zoom step, apart from three.js and the page so it can be
 * checked headlessly. Points are three.js axes (y up).
 */
export interface Point3 { x: number; y: number; z: number }

export interface ZoomLimits {
  minDistance: number;
  maxDistance: number;
  /** Is the eye clear of the ground here? */
  eyeFits: (p: Point3) => boolean;
  /** Is the orbit target at or above the ground here? */
  targetFits: (p: Point3) => boolean;
}

export interface ZoomStep {
  eye: Point3;
  target: Point3;
  /** Did the step keep `about` where it was on the screen? */
  held: boolean;
}

/** Halvings used to find the largest share of a step the ground allows. */
const BISECTIONS = 30;

/**
 * Scale the eye and the orbit target together about the point `about` by s:
 * the orbit radius scales by s, the view's angles do not change, and the
 * point stays where it is on the screen. The radius stays within its limits.
 *
 * Zooming in, a step that would put either below the ground is cut back to
 * the largest that does not.
 *
 * Zooming OUT, the step is never cut back. Scaling about a point higher than
 * the target drives the target down, so a cut there leaves the camera stuck
 * as soon as the target reaches the ground. The centre of the zoom moves
 * from the point toward the target instead, as far as the ground needs:
 * about the target itself, the target does not move. If the eye backs into
 * rising ground even so, the full step is returned and the caller lifts the
 * eye over the ground, as it does when orbiting.
 */
export function zoomStep(eye: Point3, target: Point3, about: Point3, s: number, lim: ZoomLimits): ZoomStep {
  const r = Math.hypot(eye.x - target.x, eye.y - target.y, eye.z - target.z);
  const stay: ZoomStep = { eye, target, held: true };
  if (!(r > 0)) return stay;
  if (r * s < lim.minDistance) s = Math.min(1, lim.minDistance / r);
  if (r * s > lim.maxDistance) s = Math.max(1, lim.maxDistance / r);
  if (s === 1) return stay;

  // Scaled by k about the point a share w of the way from the target to `about`
  const at = (k: number, w: number) => {
    const move = (p: Point3): Point3 => ({
      x: p.x + (p.x - target.x - (about.x - target.x) * w) * (k - 1),
      y: p.y + (p.y - target.y - (about.y - target.y) * w) * (k - 1),
      z: p.z + (p.z - target.z - (about.z - target.z) * w) * (k - 1),
    });
    return { eye: move(eye), target: move(target) };
  };
  const fits = (k: number, w: number) => {
    const q = at(k, w);
    return lim.eyeFits(q.eye) && lim.targetFits(q.target);
  };
  if (fits(s, 1)) return { ...at(s, 1), held: true };

  /** The value nearest `bad` that fits, given that `ok` does. */
  const nearest = (ok: number, bad: number, test: (v: number) => boolean): number => {
    for (let i = 0; i < BISECTIONS; i++) {
      const mid = (ok + bad) / 2;
      if (test(mid)) ok = mid; else bad = mid;
    }
    return ok;
  };
  if (s > 1) {
    const w = fits(s, 0) ? nearest(0, 1, v => fits(s, v)) : 0;
    return { ...at(s, w), held: false };
  }
  const k = fits(1, 1) ? nearest(1, s, v => fits(v, 1)) : s;
  return { ...at(k, 1), held: true };
}
