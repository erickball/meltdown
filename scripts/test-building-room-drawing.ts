/**
 * A divided building draws as its rooms, each at its own level.
 *
 * The thing being guarded is that a flooded room under a dry one draws as two
 * rooms. One fill across the envelope shows neither, and that is what the
 * view did before: it read `building.fluid`, which for a divided building is
 * only its BOTTOM room.
 *
 * renderBuildingInterior is tested directly rather than through the whole
 * component pass, because what it decides - which band of screen belongs to
 * which room, and which fluid fills it - is the part worth pinning, and
 * putting a real projection in front of it would only test the projection.
 * Every call it makes is recorded with its arguments, so the test can say
 * which band got which fluid and at what height, which is the part a
 * screenshot cannot assert.
 */
(globalThis as { window?: unknown }).window = { devicePixelRatio: 1 };

import { renderBuildingInterior, renderBuildingSlabs } from '../src/render/components';
import type { BuildingComponent, Fluid } from '../src/types';

let failures = 0;
const check = (ok: boolean, what: string, detail = ''): void => {
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${what}${ok || !detail ? '' : ` - ${detail}`}`);
  if (!ok) failures++;
};

/** Records every drawing call with its arguments and the live fill style. */
function recorder() {
  const calls: Array<{ op: string; args: number[]; style: string }> = [];
  const ctx = new Proxy({ fillStyle: '#000', globalAlpha: 1 } as Record<string, unknown>, {
    get(target, prop: string) {
      if (prop in target) return target[prop];
      if (prop === 'createLinearGradient' || prop === 'createRadialGradient') {
        return (...a: number[]) => {
          calls.push({ op: prop, args: a, style: String(target.fillStyle) });
          return { addColorStop: () => {} };
        };
      }
      if (prop === 'measureText') return () => ({ width: 10 });
      return (...a: unknown[]) => {
        calls.push({
          op: prop,
          args: a.filter((v): v is number => typeof v === 'number'),
          style: String(target.fillStyle),
        });
      };
    },
    set(target, prop: string, value) { target[prop] = value; return true; },
  }) as unknown as CanvasRenderingContext2D;
  return { ctx, calls };
}

// 10 px per metre, y falling as elevation rises, so a band's elevations read
// straight back off its rect.
const PX_PER_M = 10, Y0 = 700;
const yOf = (elev: number) => Y0 - elev * PX_PER_M;
const elevOf = (y: number) => (Y0 - y) / PX_PER_M;
const WALL_RGB = { r: 176, g: 171, b: 162 };
const WALL = `rgb(${WALL_RGB.r}, ${WALL_RGB.g}, ${WALL_RGB.b})`;
// A slab is the only thing drawn as a flat opaque rect in a shade of the wall
// colour - every room fill is either a gradient or carries an alpha.
const isSlab = (c: { op: string; style: string }) =>
  c.op === 'fillRect' && /^rgb\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*\)$/.test(c.style);

const fluid = (o: Partial<Fluid> = {}): Fluid => ({
  temperature: 300, pressure: 101325, phase: 'vapor', quality: 1, flowRate: 0,
  liquidLevelFraction: 0, ...o,
});
const FLOODED = fluid({ phase: 'liquid', quality: 0, liquidLevelFraction: 1 });

// `null` floors means an undivided building - NOT `undefined`, which a default
// parameter swallows, so that `stack(undefined, null)` quietly came back
// divided and an assertion about undivided buildings passed on the wrong one.
function stack(roomFluids?: Fluid[], floors: number[] | null = [10, 30]): BuildingComponent {
  return {
    id: 'bui-1', type: 'building', label: 'Stack',
    position: { x: 0, y: 0 }, rotation: 0, elevation: 0,
    shape: 'rectangle', width: 20, length: 20, height: 40,
    wallThickness: 1, steelFraction: 0.05, pressureRating: 2, fillLevel: 0,
    ...(floors ? { floors, floorThickness: [1, 2] } : {}),
    fluid: fluid(), roomFluids, ports: [],
  } as unknown as BuildingComponent;
}

const draw = (b: BuildingComponent) => {
  const r = recorder();
  renderBuildingInterior(r.ctx, b, true, 100, 200, yOf);
  return r.calls;
};
/** The slabs, which are drawn by the structure pass and not the fluid pass. */
const drawSlabs = (b: BuildingComponent) => {
  const r = recorder();
  renderBuildingSlabs(r.ctx, b, 100, 200, yOf, WALL_RGB);
  return r.calls;
};
const trace = (calls: ReturnType<typeof draw>) =>
  calls.map(c => `${c.op}(${c.args.map(n => n.toFixed(1)).join(',')})@${c.style}`).join('|');

console.log('\nA SLAB IS STRUCTURE, NOT SOMETHING THE SIMULATION PUTS THERE');
{
  // The rooms were already drawn separately and the slabs between them were
  // not, because the slabs were drawn from inside the fluid pass - which falls
  // back to one envelope-wide fill whenever the rooms have no fluids yet. In
  // construction mode they never do, so the division was invisible until the
  // plant was running. A slab is part of the building, like the walls.
  const running = drawSlabs(stack([FLOODED, fluid(), fluid()]));
  const constructionMode = drawSlabs(stack(undefined));
  check(constructionMode.filter(isSlab).length === 2,
    'both slabs are drawn with no room fluids at all, as in construction mode',
    `got ${constructionMode.filter(isSlab).length}`);
  check(trace(constructionMode) === trace(running),
    'and identically to when the plant is running - nothing about a slab ' +
    'depends on what is in the rooms');
}

console.log('\nAN UNDIVIDED BUILDING IS UNCHANGED');
{
  const plain = draw(stack(undefined, null));
  check(plain.length > 0, 'it still draws its one volume');
  check(drawSlabs(stack(undefined, null)).length === 0,
    'and draws no slab, because it has no floors');
  // A divided building whose room fluids have not been written back yet must
  // fall back to the one fill rather than drawing nothing at all
  const notYetSynced = draw(stack(undefined));
  check(notYetSynced.length > 0,
    'a divided building with no room fluids yet falls back to one fill');
  const mismatched = draw(stack([fluid()]));   // 1 fluid, 3 rooms
  check(mismatched.length > 0 && !mismatched.some(isSlab),
    'and so does one whose room count and fluid count disagree - better one ' +
    'plain fill than rooms drawn against the wrong states');
}

console.log('\nA SLAB READS AS CONCRETE, NOT AS A HOLE');
{
  // Two failure modes, one on each side. Drawn in the wall's own colour it is
  // invisible, because the back wall behind it already carries that colour.
  // Shaded far down it is visible but wrong: it reads as a dark void, when the
  // thing it depicts is the same concrete as the walls. It sits between those:
  // the wall's colour, a touch down, with the wall's own highlight on its
  // edges doing the separating.
  const calls = drawSlabs(stack([FLOODED, fluid(), fluid()]));
  const opaque = calls.filter(isSlab);
  check(opaque.length === 2, 'the slabs are drawn opaque', `got ${opaque.length}`);
  const slabStyle = opaque[0]?.style;
  check(!!slabStyle && slabStyle !== WALL,
    'and NOT in the wall colour, which the wall behind them already carries',
    `slab ${slabStyle} vs wall ${WALL}`);
  const lum = (s: string) => {
    const m = s.match(/(\d+)\D+(\d+)\D+(\d+)/);
    return m ? (+m[1] + +m[2] + +m[3]) / 3 : NaN;
  };
  check(lum(slabStyle!) > lum(WALL) * 0.7,
    'and not shaded down into looking like a void - it is concrete',
    `slab ${lum(slabStyle!).toFixed(0)} vs wall ${lum(WALL).toFixed(0)}`);
  check(calls.filter(c => c.op === 'strokeRect').length === 2,
    'each slab is outlined, which is what makes it read against the wall');
}

console.log('\nSLABS AT THEIR REAL THICKNESSES');
{
  // Rooms 0-10, 11-30, 32-40; slabs 10-11 and 30-32
  const calls = drawSlabs(stack([FLOODED, fluid(), fluid()]));
  const slabs = calls
    .filter(isSlab)
    .map(c => ({ bottom: elevOf(c.args[1] + c.args[3]), top: elevOf(c.args[1]) }))
    .sort((a, b) => a.bottom - b.bottom);
  check(slabs.length === 2, 'both slabs are drawn, and only those two',
    `got ${slabs.length}`);
  check(slabs[0] && Math.abs(slabs[0].bottom - 10) < 1e-6 && Math.abs(slabs[0].top - 11) < 1e-6,
    'the lower slab spans 10 - 11 m',
    slabs[0] ? `${slabs[0].bottom} - ${slabs[0].top}` : 'none');
  check(slabs[1] && Math.abs(slabs[1].bottom - 30) < 1e-6 && Math.abs(slabs[1].top - 32) < 1e-6,
    'and the upper one 30 - 32 m, its own thickness and not the first\'s',
    slabs[1] ? `${slabs[1].bottom} - ${slabs[1].top}` : 'none');
}

console.log('\nEACH ROOM FILLS ITS OWN BAND');
{
  const calls = draw(stack([FLOODED, fluid(), fluid()]));
  // Every non-slab drawing call sits inside one of the three room bands
  const bands = [[0, 10], [11, 30], [32, 40]];
  const ys = calls.filter(c => !isSlab(c) && c.args.length >= 2)
    .map(c => elevOf(c.args[1]))
    .filter(e => Number.isFinite(e));
  const stray = ys.filter(e => !bands.some(([lo, hi]) => e >= lo - 0.01 && e <= hi + 0.01));
  check(ys.length > 0, 'the rooms are filled');
  check(stray.length === 0, 'and nothing is drawn in a slab or outside the building',
    stray.length ? `at ${stray.slice(0, 3).map(e => e.toFixed(2)).join(', ')} m` : '');
}

console.log('\nA FLOODED ROOM UNDER A DRY ONE');
{
  const bottomWet = trace(draw(stack([FLOODED, fluid(), fluid()])));
  const allDry = trace(draw(stack([fluid(), fluid(), fluid()])));
  const topWet = trace(draw(stack([fluid(), fluid(), FLOODED])));
  check(bottomWet !== allDry,
    'flooding only the bottom room changes what is drawn',
    'identical - the rooms are not being filled separately');
  check(topWet !== bottomWet,
    'and flooding the TOP room draws differently from flooding the bottom - ' +
    'which one envelope-wide level could never tell apart');
  check(topWet !== allDry, 'as does flooding the top room at all');
}

console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
