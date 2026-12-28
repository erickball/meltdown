/**
 * The tag on a spent-fuel rack that is coming out of the water: how hot the
 * hottest of its cladding is, on a line from the height it is at. The same in
 * every view; pool-readout.ts says when there is one (exposedFuelPeak).
 */
import { readoutScale } from './readout-scale';
import { ZIRCALOY_HALF, heatColor } from './scene3d/gauges';

export function formatFuelPeak(K: number): string {
  return `FUEL MAX ${(K - 273.15).toFixed(0)} °C`;
}

/** Pointing at (x, y), the hottest place, from `clear` px to the right of it, where it hides neither the fuel nor flames over it; `rawScale` as readoutScale takes it. Coloured as the gauges are: red where Zircaloy has lost half its strength. */
export function drawFuelPeak(ctx: CanvasRenderingContext2D, K: number, x: number, y: number, clear: number, rawScale: number): void {
  const font = 16 * readoutScale(rawScale), text = formatFuelPeak(K), color = heatColor(K, ZIRCALOY_HALF);
  if (!(font > 0)) return;
  ctx.save();
  ctx.font = `bold ${font}px monospace`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const w = ctx.measureText(text).width + font, h = font * 1.6, left = x + clear;
  // The line to the hottest place, dark-edged to show on anything
  for (const [style, width] of [['rgba(10, 14, 20, 0.85)', font * 0.32], [color, font * 0.14]] as const) {
    ctx.strokeStyle = style;
    ctx.lineWidth = width;
    ctx.beginPath();
    ctx.moveTo(left, y);
    ctx.lineTo(x, y);
    ctx.stroke();
  }
  ctx.lineWidth = font * 0.1;
  ctx.strokeStyle = 'rgba(10, 14, 20, 0.85)';
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(x, y, font * 0.26, 0, 2 * Math.PI);
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = 'rgba(12, 16, 20, 0.88)';
  ctx.fillRect(left, y - h / 2, w, h);
  ctx.strokeStyle = color;
  ctx.strokeRect(left, y - h / 2, w, h);
  ctx.fillStyle = color;
  ctx.fillText(text, left + w / 2, y);
  ctx.restore();
}
