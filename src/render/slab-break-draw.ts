/**
 * A floor slab that has given way (slab-break.ts), on a 2D canvas: from the
 * side for the 2.5D view, which cuts its buildings open, and from above for
 * the grid.
 */
import { hotColor, parseColor } from './incandescence';
import { dustNow, piecesNow, type BrokenSlab, type P3, type PieceNow } from './slab-break';

type Rgb = { r: number; g: number; b: number };
type Pt = { x: number; y: number };

const BAR = '#6b3f2a';
const shade = (c: Rgb, k: number, a = 1) => `rgba(${Math.round(Math.min(255, c.r * k))}, ${Math.round(Math.min(255, c.g * k))}, ${Math.round(Math.min(255, c.b * k))}, ${a})`;

function polygon(ctx: CanvasRenderingContext2D, pts: readonly Pt[]): void {
  ctx.beginPath();
  pts.forEach((p, i) => i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y));
  ctx.closePath();
}

function hash(n: number): number {
  const x = Math.sin(n * 91.7 + 47.3) * 21374.1234;
  return x - Math.floor(x);
}

function dust(ctx: CanvasRenderingContext2D, s: BrokenSlab, at: (p: P3) => Pt, pxPerM: number): void {
  for (const p of dustNow(s)) {
    const c = at(p), r = p.r * pxPerM;
    if (!(r > 0)) continue;
    const g = ctx.createRadialGradient(c.x, c.y, 0, c.x, c.y, r);
    g.addColorStop(0, `rgba(206, 199, 186, ${p.alpha})`);
    g.addColorStop(1, 'rgba(206, 199, 186, 0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(c.x, c.y, r, 0, Math.PI * 2);
    ctx.fill();
  }
}

/**
 * From the side, cut through the middle: `xOf` and `yOf` are the screen
 * places of metres across from the building's centre and of an elevation. The
 * far half of the torn rim stands behind the cut, darker.
 */
export function drawTornSlab(ctx: CanvasRenderingContext2D, s: BrokenSlab, xOf: (m: number) => number, yOf: (elev: number) => number, wall: Rgb): void {
  const thick = s.top - s.bottom, pxPerM = Math.abs(xOf(1) - xOf(0));
  const at = (p: P3): Pt => ({ x: xOf(p.x), y: yOf(p.z) });
  const up = (p: P3): P3 => ({ ...p, z: p.z + thick });
  const bars = (lines: P3[][]) => {
    ctx.strokeStyle = BAR;
    ctx.lineWidth = Math.max(1, 0.07 * pxPerM);
    for (const line of lines) {
      ctx.beginPath();
      line.map(at).forEach((p, i) => i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y));
      ctx.stroke();
    }
  };
  ctx.lineJoin = 'round';

  // The far tongues, face on
  const far = s.tongues.filter(({ edges: [a, b] }) => (a[0].y + b[0].y) / 2 > 0.3 * s.half.y);
  for (const { edges: [a, b], bars: lines } of far) {
    bars(lines);
    ctx.strokeStyle = shade(wall, 0.45);
    ctx.lineWidth = 1;
    for (const i of [0, 1]) {
      polygon(ctx, [a[i], b[i], b[i + 1], a[i + 1]].map(p => at(s.way < 0 ? p : up(p))));
      ctx.fillStyle = shade(wall, 0.62 + 0.1 * i);
      ctx.fill();
      ctx.stroke();
    }
    // Its torn end
    polygon(ctx, [a[2], b[2], up(b[2]), up(a[2])].map(at));
    ctx.fillStyle = shade(wall, 0.8);
    ctx.fill();
    ctx.stroke();
  }

  for (const p of piecesNow(s).sort((q, r) => r.y - q.y)) piece(ctx, p, s, xOf, yOf, wall);

  // The cut itself: the tongue at each side wall
  for (const side of [-1, 1]) {
    const t = s.tongues.reduce((best, k) => {
      const off = (q: typeof k) => Math.hypot(q.edges[0][0].x - side * s.half.x, (q.edges[0][0].y + q.edges[1][0].y) / 2);
      return off(k) < off(best) ? k : best;
    });
    const line = t.edges[0].map((p, i): P3 => i === 0 ? { ...p, x: side * s.half.x } : p);
    bars(t.bars);
    // The break runs ragged through its thickness
    const tip = line[2], ragged = [0.25, 0.5, 0.75].map(u => ({
      x: tip.x - side * (hash(s.seed + 60 + side * 7 + u * 9) - 0.35) * 0.6 * thick, y: tip.y, z: tip.z + u * thick }));
    polygon(ctx, [...line, ...ragged, ...line.map(up).reverse()].map(at));
    ctx.fillStyle = shade(wall, 1);
    ctx.strokeStyle = shade(wall, 1.17);
    ctx.lineWidth = 1;
    ctx.fill();
    ctx.stroke();
  }
  dust(ctx, s, at, pxPerM);
}

/** A piece of a pool's cover, as hot as it is; `k` shades it when it is cold. */
export function pieceColor(K: number, k: number): string {
  const c = parseColor('#b4afa5');
  return hotColor(`rgb(${Math.round(c.r * k)}, ${Math.round(c.g * k)}, ${Math.round(c.b * k)})`, K);
}

/** A lump of concrete seen from the side, corners knocked off. */
function piece(ctx: CanvasRenderingContext2D, p: PieceNow, s: BrokenSlab, xOf: (m: number) => number, yOf: (e: number) => number, wall: Rgb): void {
  const hx = p.size.x / 2, hz = p.size.z / 2, c = Math.cos(p.angle), n = Math.sin(p.angle);
  const seed = s.seed + p.size.x * 57;
  const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]].flatMap(([a, b], i) => {
    const cut = 0.1 + 0.35 * hash(seed + i);
    const beside = [a * (1 - cut * 0.5), b], below = [a, b * (1 - cut)];
    return a * b > 0 ? [below, beside] : [beside, below];
  });
  // Ends in the order that goes round: each corner's pair is turned to suit
  corners.sort((q, r) => Math.atan2(q[1], q[0]) - Math.atan2(r[1], r[0]));
  polygon(ctx, corners.map(([a, b]) => ({ x: xOf(p.x + a * hx * c - b * hz * n), y: yOf(p.z + a * hx * n + b * hz * c) })));
  const k = 0.72 + 0.22 * hash(seed + 9);
  ctx.fillStyle = s.coverK !== undefined ? pieceColor(s.coverK, k) : shade(wall, k);
  ctx.strokeStyle = shade(wall, 0.4);
  ctx.lineWidth = 1;
  ctx.fill();
  ctx.stroke();
}

/**
 * From above. A plan has no height to show which way the slab went, so the
 * rim says it: bent up, its tongues catch the light and throw a shadow out
 * over the floor; bent down, they run away into the dark of the hole.
 * labelTornSlabs says it outright.
 */
export function drawTornSlabPlan(ctx: CanvasRenderingContext2D, s: BrokenSlab, at: (p: Pt) => Pt, pxPerM: number): void {
  const wall: Rgb = { r: 176, g: 171, b: 160 };
  const o = at({ x: 0, y: 0 });
  // The dark below, filling out to the middle of the tongues
  polygon(ctx, s.tongues.flatMap(({ edges }) => edges.map(e => at(e[1]))));
  const reach = Math.max(s.half.x, s.half.y) * pxPerM;
  const g = ctx.createRadialGradient(o.x, o.y, 0, o.x, o.y, reach);
  g.addColorStop(0, '#2b2a28');
  g.addColorStop(1, '#0f0e0d');
  ctx.fillStyle = g;
  ctx.fill();

  const now = piecesNow(s).sort((p, q) => p.z - q.z);
  const draw = (p: PieceNow, k: number) => {
    // A piece in the air is nearer the eye
    const near = 1 + Math.max(0, p.z - s.top) / 40, c = Math.cos(p.about / 3), n = Math.sin(p.about / 3);
    const hx = p.size.x / 2 * near * (0.75 + 0.25 * Math.abs(Math.cos(p.angle))), hy = p.size.y / 2 * near;
    polygon(ctx, [[-1, -0.7], [-0.6, -1], [0.8, -1], [1, -0.4], [0.9, 1], [-0.7, 0.9]].map(([a, b]) => at({ x: p.x + a * hx * c - b * hy * n, y: p.y + a * hx * n + b * hy * c })));
    ctx.fillStyle = shade(wall, p.z < s.bottom ? 0.42 + 0.12 * hash(s.seed + k) : 0.85);
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.6)';
    ctx.lineWidth = 1;
    ctx.fill();
    ctx.stroke();
  };
  now.filter(p => p.z < s.bottom).forEach(draw);

  for (const { edges: [a, b], bars } of s.tongues) {
    if (s.way > 0) {
      const off = 0.35 * pxPerM;
      polygon(ctx, [a[1], b[1], b[2], a[2]].map(p => { const q = at(p); return { x: q.x + off, y: q.y + off }; }));
      ctx.fillStyle = 'rgba(0, 0, 0, 0.35)';
      ctx.fill();
    }
    for (const i of [0, 1]) {
      polygon(ctx, [a[i], b[i], b[i + 1], a[i + 1]].map(at));
      ctx.fillStyle = shade(wall, s.way > 0 ? 1.05 + 0.25 * i : s.way < 0 ? 0.85 - 0.35 * i : 0.95);
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.45)';
      ctx.lineWidth = 1;
      ctx.fill();
      ctx.stroke();
    }
    ctx.strokeStyle = s.way < 0 ? '#3f281c' : BAR;
    ctx.lineWidth = Math.max(1, 0.08 * pxPerM);
    for (const line of bars) {
      ctx.beginPath();
      line.map(at).forEach((p, i) => i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y));
      ctx.stroke();
    }
  }
  now.filter(p => p.z >= s.bottom).forEach(draw);
  dust(ctx, s, at, pxPerM);
}

/**
 * Which floors of a building went and which way, in words, a line to each
 * along its south wall: a plan has no up to draw it with. Over the plant, or
 * the piping hides it.
 */
export function labelTornSlabs(ctx: CanvasRenderingContext2D, slabs: readonly BrokenSlab[], at: (p: Pt) => Pt, pxPerM: number): void {
  const font = Math.max(10, Math.min(16, pxPerM * 0.9));
  ctx.save();
  ctx.font = `bold ${font}px sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  // The highest first, as they are seen from above
  slabs.filter(s => s.way !== 0).sort((p, q) => q.bottom - p.bottom).forEach((s, i) => {
    const text = s.coverK !== undefined ? `Cover ${s.way > 0 ? 'blown off' : 'fell in'}` : `Floor at ${s.bottom.toFixed(0)} m blown ${s.way > 0 ? 'UP' : 'DOWN'}`;
    if (ctx.measureText(text).width > 2.4 * s.half.x * pxPerM) return;
    const foot = at({ x: 0, y: -s.half.y });
    // A pool's outline runs just outside its wall, dashed while it is broken: its words go under that
    const y = foot.y + (s.coverK !== undefined ? 14 : 4) + i * font * 1.2;
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.8)';
    ctx.strokeText(text, foot.x, y);
    ctx.fillStyle = '#ffd9a0';
    ctx.fillText(text, foot.x, y);
  });
  ctx.restore();
}
