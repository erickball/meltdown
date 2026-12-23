/**
 * Pipe runs come from the plan's lattice, so where two of its lines do not
 * quite meet a run has a short jog: a leg between two corners with no room
 * for an elbow at either end. A pipefitter takes such an offset up over some
 * length, at a slant; so does the 3D drawing. Pure - no DOM, no three.js.
 */
import type { Vec3 } from './types';

/** A leg between corners shorter than this many pipe radii has no room for its elbows. */
const SHORT_LEG_RADII = 3;
/** The slant takes at least this many radii from the leg on each side of the jog. */
const REACH_RADII = 2;

const minus = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
const len = (a: Vec3): number => Math.hypot(a.x, a.y, a.z);
const step = (p: Vec3, d: Vec3, t: number): Vec3 => ({ x: p.x + d.x * t, y: p.y + d.y * t, z: p.z + d.z * t });

/** The run with each jog (one or more short legs between two longer ones) replaced by one slanting leg. Its ends stay put. */
export function easeJogs(path: Vec3[], radius: number): Vec3[] {
  const p = path.filter((q, i) => i === 0 || len(minus(q, path[i - 1])) > 1e-6 * radius);
  const legs = p.slice(1).map((q, i) => len(minus(q, p[i])));
  const short = legs.map((L, i) => i > 0 && i < legs.length - 1 && L < SHORT_LEG_RADII * radius);
  const out: Vec3[] = [];
  let i = 0;
  while (i < p.length) {
    if (i >= legs.length || !short[i]) { out.push(p[i++]); continue; }
    let j = i;
    while (short[j]) j++;   // legs i..j-1 are the jog; the last leg is never short
    const a = minus(p[i], p[i - 1]), b = minus(p[j + 1], p[j]), La = legs[i - 1], Lb = legs[j];
    const cos = (a.x * b.x + a.y * b.y + a.z * b.z) / (La * Lb);
    if (cos < -0.5) { while (i < j) out.push(p[i++]); continue; }   // doubles back: there is no way across
    // Each leg gives what is asked, or half of itself (an end leg, which has no other jog to feed, more)
    const reach = Math.max(REACH_RADII * radius, cos > 0.5 ? len(minus(p[j], p[i])) / 2 : 0);
    const da = Math.min(reach, (i - 1 === 0 ? 0.8 : 0.5) * La), db = Math.min(reach, (j === legs.length - 1 ? 0.8 : 0.5) * Lb);
    out.push(step(p[i], a, -da / La), step(p[j], b, db / Lb));
    i = j + 1;
  }
  return out;
}
