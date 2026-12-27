/**
 * Bubbles climbing through boiling water, for the two flat views (the 3D
 * view's are scene3d/water.ts's).
 */
import type { PhaseLayers, Point } from '../types';

const hash = (n: number) => { const x = Math.sin(n * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); };
/** Bubbles a face shows for its area when it is half vapour: one to this many bubble's squares. */
const SPACING = 3;

/**
 * Draw them on a face of water: `at` places a point across it (0 to 1) and up
 * the vessel (0 to 1) on the screen, `width` and `height` are the face's px.
 * There are as many as the water holds vapour, layer by layer.
 */
export function drawBubbles(ctx: CanvasRenderingContext2D, at: (across: number, up: number) => Point,
                            width: number, height: number, layers: PhaseLayers, now: number, seed: number): void {
  const r0 = Math.max(1, Math.min(width, height) * 0.022);
  ctx.save();
  ctx.fillStyle = 'rgba(235, 246, 250, 0.35)';
  ctx.strokeStyle = 'rgba(245, 251, 253, 0.85)';
  ctx.lineWidth = Math.max(0.7, r0 * 0.3);
  ctx.beginPath();
  for (const [lo, hi, share] of [[0, layers.liquid, layers.liquidVoid ?? 0], [layers.liquid, layers.froth, layers.frothVoid ?? 0]]) {
    const n = Math.ceil(width * (hi - lo) * height * 2 * share / (Math.PI * r0 * r0 * SPACING));
    for (let k = 0; k < n; k++) {
      const s = seed * 1000 + k, r = r0 * (0.5 + 0.9 * hash(s));
      const up = (hash(s + 0.21) + now / 1000 * (0.05 + 0.05 * hash(s + 0.37)) / Math.max(hi - lo, 0.05)) % 1;
      const p = at(0.02 + 0.96 * hash(s + 0.53), lo + up * (hi - lo));
      ctx.moveTo(p.x + r, p.y);
      ctx.arc(p.x, p.y, r, 0, 2 * Math.PI);
    }
  }
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}
