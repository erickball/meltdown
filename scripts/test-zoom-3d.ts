/**
 * The 3D camera's zoom step (src/render/scene3d/zoom.ts): zooming out must
 * always get further away, whatever point the cursor is over.
 *
 * Run: npx tsx scripts/test-zoom-3d.ts
 */
import { zoomStep, type Point3, type ZoomLimits } from '../src/render/scene3d/zoom';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
  if (!ok) failures++;
};
const CLEAR = 0.05;
const limits = (ground: (x: number, z: number) => number): ZoomLimits => ({
  minDistance: 0.05, maxDistance: 1000,
  eyeFits: p => p.y >= ground(p.x, p.z) + CLEAR,
  targetFits: p => p.y >= ground(p.x, p.z),
});
const dist = (a: Point3, b: Point3) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const near = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * (1 + Math.abs(b));
const angle = (e: Point3, t: Point3) => Math.asin((e.y - t.y) / dist(e, t));
const OUT = 1 / 0.9;
const flat = limits(() => 0);

console.log('Zooming about a point the ground does not interfere with');
{
  const eye = { x: 30, y: 25, z: 30 }, target = { x: 0, y: 8, z: 0 }, about = { x: 4, y: 9, z: 3 };
  for (const s of [0.9, OUT]) {
    const q = zoomStep(eye, target, about, s, flat);
    check(`the radius scales by ${s.toFixed(3)}`, near(dist(q.eye, q.target), s * dist(eye, target)));
    check('the point is held', q.held && near(dist(q.eye, about), s * dist(eye, about)));
  }
}

console.log('Zooming out over the top of something tall');
{
  let eye: Point3 = { x: 10, y: 14, z: 10 }, target: Point3 = { x: 0, y: 5, z: 0 };
  const about = { x: 1, y: 18, z: 1 };
  const elevation = angle(eye, target);
  let full = true, above = true, turned = 0, slid = false;
  for (let i = 0; i < 30; i++) {
    const q = zoomStep(eye, target, about, OUT, flat);
    full &&= near(dist(q.eye, q.target), OUT * dist(eye, target));
    above &&= flat.eyeFits(q.eye) && flat.targetFits(q.target);
    turned = Math.max(turned, Math.abs(angle(q.eye, q.target) - elevation));
    slid ||= !q.held;
    ({ eye, target } = q);
  }
  check('the ground did come into it', slid);
  check('every notch moves the full step', full, `radius ${dist(eye, target).toFixed(1)} m`);
  check('nothing goes below the ground', above);
  check('the view does not tilt', turned < 1e-9);
}

console.log('Zooming out with the target on the ground');
{
  const eye = { x: 10, y: 5, z: 0 }, target = { x: 0, y: 0, z: 0 };
  const q = zoomStep(eye, target, { x: 2, y: 6, z: 0 }, OUT, flat);
  check('the first notch moves the full step', near(dist(q.eye, q.target), OUT * dist(eye, target)));
  check('the target stays on the ground', flat.targetFits(q.target));
}

console.log('Backing into a hill');
{
  const hill = limits(x => Math.max(0, x - 10));
  const eye = { x: 10.1, y: 0.3, z: 0 }, target = { x: 0, y: 0, z: 0 };
  const q = zoomStep(eye, target, target, OUT, hill);
  check('the step is not cut back', near(dist(q.eye, q.target), OUT * dist(eye, target)));
}

console.log('Limits');
{
  const eye = { x: 900, y: 10, z: 0 }, target = { x: 0, y: 10, z: 0 };
  let q = zoomStep(eye, target, target, 2, flat);
  check('the radius stops at the maximum', near(dist(q.eye, q.target), 1000));
  q = zoomStep({ x: 1, y: 10, z: 0 }, target, target, 0.001, flat);
  check('and at the minimum', near(dist(q.eye, q.target), 0.05));
  q = zoomStep({ x: 5, y: 5, z: 0 }, { x: 0, y: 1, z: 0 }, { x: 0, y: -10, z: 0 }, 0.1, flat);
  check('zooming in stops at the ground', flat.eyeFits(q.eye) && flat.targetFits(q.target) && q.target.y < 1);
}

console.log(failures === 0 ? '\nAll zoom checks passed' : `\n${failures} zoom check(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);
