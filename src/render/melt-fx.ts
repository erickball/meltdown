/**
 * Stored fuel that has melted: running off the racks, falling into the pool
 * and lying on its floor.
 *
 * Nothing here decides anything. How much runs off, how hot it is, how fast it
 * falls through the water, how it cools on the way and how far the debris
 * spreads are the simulation's (operators/corium.ts, mcci.ts).
 *
 * One liberty: the melt really falls as drops of some 5 mm, tens of thousands
 * a second. Each drop drawn stands for DROP_KG of it and is as big as that
 * much melt is, so the number falling still shows the rate.
 *
 * It falls in the viewer's time, not the plant's, which may be running sixty
 * times as fast.
 */
import type { PoolComponent, Point } from '../types';
import type { SimulationState } from '../simulation';
import { rackSections, sectionsLeft } from '../simulation/rack-sections';
import { candlingRate, fallingMelt, meltDrop } from '../simulation/operators/corium';
import { DEBRIS_DENSITY, debrisContactArea } from '../simulation/operators/mcci';
import { nodeLiquidLevel } from '../simulation/operators/control-system';
import { incandescentColor, incandescentIntensity } from './incandescence';
import { poolReadout } from './pool-readout';

/** Melt that one drawn drop stands for (kg). */
const DROP_KG = 0.1;
/** ...and how big that is (m). */
export const DROP_M = Math.cbrt(6 * DROP_KG / (Math.PI * 8000));
/** Seconds from one drop to the next in the same place; none falls for longer. */
const CYCLE_S = 8;
/** Most drops drawn from one section. */
const MOST = 320;
const G = 9.81;
/** Depths (shares of the water) at which the drops' temperature is worked out. */
const DEPTHS = 4;

/** Heights in m above the pool's floor, temperatures in K. */
export interface PoolMelt {
  /** What runs off each melting section of the rack. */
  streams: Array<{ section: number; lo: number; hi: number; rate: number; K: number[] }>;
  /** The water's surface (the top of the froth), and how fast drops go down below it (m/s). */
  surface: number;
  sink: number;
  /** The debris on the floor, a low mound. */
  heap: { radius: number; height: number; K: number } | null;
}

export interface MeltDropDrawn {
  /** Where across the racks (0-1 each way). */
  a: number;
  b: number;
  z: number;
  K: number;
  /** Seconds since it went into the water; negative before that. */
  wet: number;
  own: number;
}

const DARK = { r: 46, g: 40, b: 38 };
export const meltColor = (K: number) => incandescentColor(DARK, K);
/** The light round it: a thousandth of the same glow, so not burnt out to white. */
export const meltHalo = (K: number) => incandescentColor({ r: 0, g: 0, b: 0 }, K, 0.001);

const hash = (n: number): number => { const x = Math.sin(n * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); };

/** What has melted in this pool; null when nothing has. */
export function poolMelt(pool: PoolComponent, sim: SimulationState): PoolMelt | null {
  const rack = rackSections(sim, pool.id), node = sim.flowNodes.get(pool.id);
  if (!rack || !node) return null;
  const debris = sim.thermalNodes.get(`${pool.id}-corium-ex`);
  const read = poolReadout(pool, sim, true), n = rack.clad.length;
  const still = node.fluid.phase === 'vapor' ? 0 : nodeLiquidLevel(node);
  const surface = still > 0 ? read.surface : 0;
  const streams: PoolMelt['streams'] = [];
  rack.clad.forEach((clad, k) => {
    const from = [rack.pellets[k], clad].map(s => ({ s, rate: candlingRate(s) })).filter(x => x.rate > 0);
    const rate = from.reduce((q, x) => q + x.rate, 0);
    if (!(rate > 0)) return;
    const most = from.reduce((x, y) => y.rate > x.rate ? y : x).s;
    streams.push({
      section: k, rate,
      lo: read.rackBottom + (read.rackTop - read.rackBottom) * k / n, hi: read.rackBottom + (read.rackTop - read.rackBottom) * (k + 1) / n,
      K: Array.from({ length: DEPTHS + 1 }, (_, i) => fallingMelt(most, node, still * i / DEPTHS).temperature),
    });
  });
  let heap: PoolMelt['heap'] = null;
  if (debris && debris.mass > 1.5) {   // (less is the seed the model starts it from)
    const area = debrisContactArea(debris);
    heap = { radius: Math.sqrt(area / Math.PI), height: 2 * debris.mass / (DEBRIS_DENSITY * area), K: debris.temperature };
  }
  if (streams.length === 0 && !heap && sectionsLeft(rack).every(x => x > 0.999)) return null;
  // Through froth, which is part steam, they go down as much faster as it is deeper than its water
  return { streams, surface, sink: still > 0 ? meltDrop(rack.pellets[0], node).speed * surface / still : 1, heap };
}

/** The drops in the air and the water at a moment on the viewer's clock. */
export function meltDrops(melt: PoolMelt, seconds: number): MeltDropDrawn[] {
  const out: MeltDropDrawn[] = [];
  for (const s of melt.streams) {
    const n = Math.min(MOST, s.rate / DROP_KG * CYCLE_S);
    for (let k = 0; k < Math.ceil(n); k++) {
      const seed = 1000 * s.section + 7.13 * k;
      if (k + 1 > n && hash(seed + 9.1) > n - k) continue;   // part of a drop: there or not
      const turn = seconds / CYCLE_S + hash(seed), age = CYCLE_S * (turn - Math.floor(turn));
      const from = s.lo + (s.hi - s.lo) * hash(seed + 1.3);
      const air = Math.sqrt(2 * Math.max(0, from - melt.surface) / G), wet = age - air;
      const top = Math.min(from, melt.surface);
      const z = wet < 0 ? from - G * age * age / 2 : top - melt.sink * wet;
      if (z <= 0 || (melt.surface <= 0 && wet >= 0)) continue;
      const deep = wet > 0 ? (1 - z / melt.surface) * DEPTHS : 0, i = Math.min(DEPTHS - 1, Math.floor(deep));
      // A new place each time round
      const at = seed + 17.7 * (Math.floor(turn) % 997);
      out.push({ a: hash(at + 2.9), b: hash(at + 5.3), z, K: s.K[i] + (s.K[i + 1] - s.K[i]) * (deep - i), wet, own: hash(at + 8.1) });
    }
  }
  return out;
}

const css = (K: number, alpha: number, of = meltColor): string => { const c = of(K); return `rgba(${c.r}, ${c.g}, ${c.b}, ${alpha.toFixed(3)})`; };

/**
 * Draw it in a flat view. `at` is the view's own section through the pool:
 * across its inside width (0-1), and metres above the floor.
 */
export function drawPoolMelt(
  ctx: CanvasRenderingContext2D, melt: PoolMelt, at: (a: number, z: number) => Point, seconds: number,
): void {
  const floor = at(0.5, 0), perM = floor.y - at(0.5, 1).y, across = Math.abs(at(1, 0).x - at(0, 0).x);
  if (!(perM > 0) || !(across > 0)) return;
  ctx.save();
  if (melt.heap) {
    // As wide as it is in plan if the pool is square: the same share of the width
    const { K } = melt.heap, half = Math.min(across / 2, melt.heap.radius * perM), h = Math.max(1.5, melt.heap.height * perM);
    const glow = incandescentIntensity(K);
    if (glow > 0.02) {
      const g = ctx.createRadialGradient(floor.x, floor.y, 0, floor.x, floor.y, half * 1.15);
      g.addColorStop(0, css(K, 0.7 * glow, meltHalo)); g.addColorStop(1, css(K, 0, meltHalo));
      ctx.fillStyle = g;
      ctx.beginPath(); ctx.ellipse(floor.x, floor.y, half * 1.15, h + 0.55 * perM, 0, Math.PI, 0); ctx.fill();
    }
    const fill = ctx.createLinearGradient(0, floor.y - h, 0, floor.y);
    fill.addColorStop(0, css(0.86 * K, 1)); fill.addColorStop(0.6, css(K, 1)); fill.addColorStop(1, css(0.9 * K, 1));
    ctx.fillStyle = fill;
    ctx.beginPath();
    ctx.moveTo(floor.x - half, floor.y);
    for (let i = 1; i < 24; i++) {
      const x = i / 12 - 1;
      ctx.lineTo(floor.x + x * half, floor.y - h * (1 - x * x) * (0.8 + 0.4 * hash(i)));
    }
    ctx.lineTo(floor.x + half, floor.y);
    ctx.closePath();
    ctx.fill();
  }
  const r = Math.max(1.6, DROP_M / 2 * perM);
  for (const d of meltDrops(melt, seconds)) {
    const p = at(0.1 + 0.8 * d.a, d.z), wet = d.wet >= 0;
    if (wet) {
      // Steam coming off it, left behind above
      for (let k = 1; k <= 5; k++) {
        const z = d.z + k * 0.09;
        if (z > melt.surface) break;
        const q = at(0.1 + 0.8 * d.a, z);
        ctx.fillStyle = `rgba(235, 245, 250, ${(0.34 * (1 - k / 6)).toFixed(3)})`;
        ctx.beginPath(); ctx.arc(q.x + (hash(k + 31 * d.own) - 0.5) * 3 * r, q.y, r * (0.5 + 0.16 * k), 0, 2 * Math.PI); ctx.fill();
      }
      if (d.wet < 0.3) {
        const s = at(0.1 + 0.8 * d.a, melt.surface), t = d.wet / 0.3;
        ctx.strokeStyle = `rgba(245, 250, 255, ${(0.8 * (1 - t)).toFixed(3)})`;
        ctx.lineWidth = Math.max(1, 0.5 * r);
        ctx.beginPath(); ctx.arc(s.x, s.y, r * (1 + 4 * t), Math.PI, 0); ctx.stroke();
      }
    }
    // Longer the faster it falls
    const long = wet ? 1.2 : 1.2 + 0.25 * Math.sqrt(Math.max(0, melt.streams[0].hi - d.z) * 2 * G);
    const halo = ctx.createRadialGradient(p.x, p.y, 0.7 * r, p.x, p.y, 3.6 * r), glow = incandescentIntensity(d.K);
    halo.addColorStop(0, css(d.K, 0.95 * glow, meltHalo)); halo.addColorStop(0.45, css(d.K, 0.5 * glow, meltHalo)); halo.addColorStop(1, css(d.K, 0, meltHalo));
    ctx.fillStyle = halo;
    ctx.beginPath(); ctx.arc(p.x, p.y, 3.6 * r, 0, 2 * Math.PI); ctx.fill();
    ctx.fillStyle = css(d.K, 1);
    ctx.beginPath(); ctx.ellipse(p.x, p.y, r, r * long, 0, 0, 2 * Math.PI); ctx.fill();
  }
  ctx.restore();
}
