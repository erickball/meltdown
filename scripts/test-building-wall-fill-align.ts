/**
 * A building's interior fill stays locked to the wall it fills, at any camera
 * angle.
 *
 * The 2.5D view drew the back wall on the ENVELOPE's back face and the
 * interior on the CAVITY's back face - two planes a wall thickness apart. In
 * an isometric projection depth moves screen Y, so the fill sat above or below
 * the wall by an amount that changed as the camera turned, and the two
 * appeared to drift apart.
 *
 * The guard is angle invariance, not a pixel: the gap between the top of the
 * back wall (the roof plus its slab) and the top of the interior (the roof) is
 * the roof thickness, and must stay the roof thickness however depth maps to
 * screen Y. The projection below is synthetic so that mapping can be dialled
 * directly - `depthToY` is the whole camera as far as this bug is concerned.
 */
(globalThis as { window?: unknown }).window = { devicePixelRatio: 1 };

import { renderComponent } from '../src/render/components';
import type { BuildingComponent, Fluid, ViewState } from '../src/types';

let failures = 0;
const check = (ok: boolean, what: string, detail = ''): void => {
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${what}${ok || !detail ? '' : ` - ${detail}`}`);
  if (!ok) failures++;
};

function recorder() {
  const calls: Array<{ op: string; args: number[]; style: string; raw: unknown[] }> = [];
  const ctx = new Proxy({ fillStyle: '#000', strokeStyle: '#000', globalAlpha: 1, lineWidth: 1 } as Record<string, unknown>, {
    get(target, prop: string) {
      if (prop in target) return target[prop];
      if (prop === 'createLinearGradient' || prop === 'createRadialGradient') {
        return () => ({ addColorStop: () => {} });
      }
      if (prop === 'measureText') return () => ({ width: 10 });
      return (...a: unknown[]) => {
        calls.push({
          op: prop,
          args: a.filter((v): v is number => typeof v === 'number'),
          style: String(target.fillStyle),
          raw: a,
        });
      };
    },
    set(target, prop: string, value) { target[prop] = value; return true; },
  }) as unknown as CanvasRenderingContext2D;
  return { ctx, calls };
}

const PX_PER_M = 10;
const WALL_T = 1.2;
const ROOF = 40;

/** Flat-ish isometric: depth shifts screen X always, and screen Y by `depthToY`. */
const projector = (depthToY: number) => (p: { x: number; y: number }, elev: number) => ({
  pos: { x: p.x * PX_PER_M - p.y * 3, y: 700 - elev * PX_PER_M - p.y * depthToY },
  scale: 1,
});

const fluid = (o: Partial<Fluid> = {}): Fluid => ({
  temperature: 300, pressure: 101325, phase: 'vapor', quality: 1, flowRate: 0,
  liquidLevelFraction: 0, ...o,
});

const building = (): BuildingComponent => ({
  id: 'bui-1', type: 'building', label: 'Stack',
  position: { x: 0, y: 0 }, rotation: 0, elevation: 0,
  shape: 'rectangle', width: 20, length: 20, height: ROOF,
  wallThickness: WALL_T, steelFraction: 0.05, steelForm: 'rebar',
  pressureRating: 2, fillLevel: 0,
  floors: [10, 30], floorThickness: [1, 2],
  fluid: fluid(), roomFluids: [fluid(), fluid(), fluid()], ports: [],
} as unknown as BuildingComponent);

const view = { zoom: PX_PER_M, panX: 0, panY: 0, isometric: true } as unknown as ViewState;

/**
 * The envelope is the widest rect of all - it spans the building, concrete
 * included - and is now only outlined, not filled. Everything drawn on the
 * cavity's own width (room fills, slabs) is narrower and filled. So the two
 * are told apart by geometry rather than by colour, which varies with what is
 * in the room.
 */
function topsAt(depthToY: number) {
  const r = recorder();
  renderComponent(r.ctx, building(), view, false, true, undefined, true, undefined,
    projector(depthToY) as never);
  const rects = r.calls.filter(c => c.args.length >= 4);
  const widest = Math.max(...rects.map(c => c.args[2]));
  const wall = rects.filter(c => c.args[2] === widest);
  const inner = rects.filter(c => c.op === 'fillRect' && c.args[2] < widest);
  return {
    wallTop: Math.min(...wall.map(c => c.args[1])),
    interiorTop: Math.min(...inner.map(c => c.args[1])),
    innerLefts: new Set(inner.map(c => c.args[0])),
  };
}

console.log('\nTHE FILL DOES NOT DRIFT FROM THE WALL AS THE CAMERA TURNS');
{
  // The gap is the roof's own thickness, whatever that works out to - the
  // authored wallThickness is not it, because a building's drawn wall is
  // sized, so the test asks only that the gap be a real, positive offset and
  // then that it never move. Angle invariance is the whole of the bug.
  const gaps = [0, 2, 5, 9].map(d => {
    const { wallTop, interiorTop } = topsAt(d);
    return { d, gap: interiorTop - wallTop };
  });
  for (const { d, gap } of gaps) {
    check(Number.isFinite(gap) && gap > 0,
      `at depth-to-Y ${d}, the wall tops out above the interior it encloses`,
      `gap ${Number.isFinite(gap) ? gap.toFixed(3) : 'nothing drawn'} px`);
  }
  const spread = Math.max(...gaps.map(g => g.gap)) - Math.min(...gaps.map(g => g.gap));
  check(spread < 1e-6, 'and by the same amount at all four angles',
    `it varies by ${spread.toFixed(2)} px across ${gaps.map(g => g.gap.toFixed(1)).join(', ')}`);
}

console.log('\nTHE WALL IS A FRAME, NOT A BACKDROP');
{
  // This has been wrong in both directions. Filling the whole envelope put a
  // layer of wall colour behind every room, so a slab in the wall's own colour
  // vanished into it. Removing the fill altogether took the side walls and the
  // roof with it and left a bare outline. It is one even-odd path: the
  // envelope, with the cavity punched out.
  const r = recorder();
  renderComponent(r.ctx, building(), view, false, true, undefined, true, undefined,
    projector(5) as never);
  const wallFaceFill = r.calls.findIndex(c =>
    c.op === 'fill' && c.raw[0] === 'evenodd' && /^rgba\(.*0\.65\)$/.test(c.style));
  check(wallFaceFill >= 0, 'the walls are filled as an even-odd path',
    'no even-odd fill in the wall colour - a bare outline draws no walls at all');
  const pathRects = r.calls.slice(0, wallFaceFill).filter(c => c.op === 'rect');
  check(pathRects.length === 2, 'built from two rects - the envelope and the cavity',
    `got ${pathRects.length}`);
  if (pathRects.length === 2) {
    const [envelope, cavity] = pathRects;
    check(cavity.args[2] < envelope.args[2] && cavity.args[3] < envelope.args[3],
      'the cavity being strictly inside the envelope, so what is painted is the concrete round it',
      `cavity ${cavity.args[2]}x${cavity.args[3]} vs envelope ${envelope.args[2]}x${envelope.args[3]}`);
  }
  // And nothing else in the wall colour covers the rooms
  const covering = r.calls.filter(c =>
    c.op === 'fillRect' && /^rgba\(.*0\.65\)$/.test(c.style) && c.args[3] > 100);
  check(covering.length === 0,
    'and no full-height rect in the wall colour sits behind the rooms',
    `${covering.length} found`);
}

console.log('\nTHE ROOMS AND THEIR SLABS SHARE ONE PLANE TOO');
{
  // Room fills and slabs are drawn by two different passes now, so they have
  // to be given the same projection, or a slab would hang off its own floor.
  for (const d of [0, 5]) {
    check(topsAt(d).innerLefts.size === 1,
      `at depth-to-Y ${d}, every room and slab starts at the same left edge`,
      `${topsAt(d).innerLefts.size} different left edges`);
  }
}

console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
