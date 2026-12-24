/**
 * The 3D camera's zoom step (src/render/scene3d/zoom.ts): a notch of the
 * wheel must always take the eye its full share of the way toward or away
 * from the point zoomed about, whatever the orbit target and the ground do.
 *
 * Run: npx tsx scripts/test-zoom-3d.ts
 */
import { zoomStep, type Point3, type ZoomLimits } from '../src/render/scene3d/zoom';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
  if (!ok) failures++;
};
const limits = (ground: (x: number, z: number) => number): ZoomLimits => ({
  nearest: 0.25, minDistance: 0.05, maxDistance: 1000, center: { x: 0, y: 0, z: 0 }, clearance: 0.05, ground,
});
const dist = (a: Point3, b: Point3) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const near = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * (1 + Math.abs(b));
const look = (e: Point3, t: Point3) => { const r = dist(e, t); return { x: (t.x - e.x) / r, y: (t.y - e.y) / r, z: (t.z - e.z) / r }; };
const IN = 0.9, OUT = 1 / 0.9;
const flat = limits(() => 0);

console.log('About a point in the open');
{
  const eye = { x: 30, y: 25, z: 30 }, target = { x: 0, y: 8, z: 0 }, about = { x: 4, y: 9, z: 3 };
  for (const s of [IN, OUT]) {
    const q = zoomStep(eye, target, about, s, flat);
    check(`the eye's distance scales by ${s.toFixed(3)}`, near(dist(q.eye, about), s * dist(eye, about)));
    check('the view does not turn', dist(look(q.eye, q.target), look(eye, target)) < 1e-9);
  }
  let q = { eye, target };
  for (let i = 0; i < 20; i++) q = zoomStep(q.eye, q.target, about, IN, flat);
  for (let i = 0; i < 20; i++) q = zoomStep(q.eye, q.target, about, OUT, flat);
  check('20 in and 20 out comes back', dist(q.eye, eye) < 1e-6);
}

console.log('The target on the ground, zooming toward a point on the ground (or a hair under it)');
for (const y of [0, -1e-12, -0.3]) {
  let eye: Point3 = { x: 40, y: 30, z: 0 }, target: Point3 = { x: 0, y: 0, z: 0 };
  const about = { x: -20, y, z: 10 };
  const d0 = dist(eye, about);
  for (let i = 0; i < 20; i++) ({ eye, target } = zoomStep(eye, target, about, IN, flat));
  check(`20 notches in get there (point at ${y})`, dist(eye, about) < d0 * 0.13, `${dist(eye, about).toFixed(1)} m left of ${d0.toFixed(1)}`);
}

console.log('A target far nearer than what is zoomed toward');
{
  const eye = { x: 0, y: 20, z: 0 }, target = { x: 0.05, y: 20, z: 0 }, about = { x: 60, y: 20, z: 5 };
  const q = zoomStep(eye, target, about, IN, flat);
  check('the step is a share of the way to the point', near(dist(q.eye, eye), 0.1 * dist(eye, about)));
  check('the target moves out to its depth', near(dist(q.eye, q.target), 54));
}

console.log('Out from under something tall');
{
  let eye: Point3 = { x: 10, y: 6, z: 10 }, target: Point3 = { x: 0, y: 4, z: 0 };
  const about = { x: 1, y: 30, z: 1 }, dir = look(eye, target);
  let away = true, above = true, nearer = false, turned = 0;
  for (let i = 0; i < 25; i++) {
    const q = zoomStep(eye, target, about, OUT, flat);
    const h = (p: Point3) => Math.hypot(p.x - about.x, p.z - about.z);
    away &&= near(h(q.eye), OUT * h(eye));
    above &&= q.eye.y >= 0.05 - 1e-9 && q.target.y >= -1e-9;
    nearer ||= dist(q.eye, q.target) < dist(eye, target) - 1e-6;
    turned = Math.max(turned, dist(look(q.eye, q.target), dir));
    ({ eye, target } = q);
  }
  check('every notch backs away in full', away);
  check('nothing goes below the ground', above);
  check('the target never comes nearer', !nearer);
  check('the view does not turn', turned < 1e-6);
}

console.log('Backing into a hill');
{
  const hill = limits(x => Math.max(0, x - 10));
  const eye = { x: 10.1, y: 0.3, z: 0 }, target = { x: 0, y: 0, z: 0 };
  const q = zoomStep(eye, target, target, OUT, hill);
  check('the eye goes back in full, lifted over it', near(q.eye.x, 10.1 * OUT) && q.eye.y >= hill.ground(q.eye.x, 0) + 0.05 - 1e-9);
}

console.log('Limits');
{
  const target = { x: 0, y: 10, z: 0 };
  let q = zoomStep({ x: 900, y: 10, z: 0 }, target, target, 2, flat);
  check('zooming out stops at the maximum', Math.abs(dist(q.eye, flat.center) - 1000) < 1e-6);
  q = zoomStep(q.eye, q.target, target, IN, flat);
  check('and zooming in from there works', dist(q.eye, target) < 950);
  q = zoomStep({ x: 1, y: 10, z: 0 }, target, target, 0.001, flat);
  check('zooming in stops at the minimum', near(dist(q.eye, target), 0.25));
}

console.log(failures === 0 ? '\nAll zoom checks passed' : `\n${failures} zoom check(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);
