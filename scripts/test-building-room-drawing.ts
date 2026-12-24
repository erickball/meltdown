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
// The scratch bitmap specks are written into on their way to the canvas
(globalThis as { document?: unknown }).document = { createElement: () => ({
  width: 0, height: 0,
  getContext: () => ({ createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }), putImageData: () => {} }),
}) };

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
// A slab is drawn in the exterior wall's own colour and alpha - the point of
// the thing, so the test says it in one place and the assertions below read it
const WALL_FACE = `rgba(${WALL_RGB.r}, ${WALL_RGB.g}, ${WALL_RGB.b}, 0.65)`;
const isSlab = (c: { op: string; style: string }) =>
  c.op === 'fillRect' && c.style === WALL_FACE;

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
}

console.log('\nNO FLUID WHERE THE CONCRETE IS, IN ANY MODE');
{
  // A divided building whose rooms have no fluids yet - construction mode, or
  // a count that disagrees - is still filled room by room, from the
  // building's own fluid. It used to take one rect over the whole envelope,
  // which painted fluid straight through the slab bands.
  const bands = [[0, 10], [11, 30], [32, 40]];
  const inSlab = (e: number) => !bands.some(([lo, hi]) => e >= lo - 0.01 && e <= hi + 0.01);
  for (const [what, b] of [
    ['with no room fluids yet', stack(undefined)],
    ['when the room and fluid counts disagree', stack([fluid()])],
  ] as const) {
    const calls = draw(b);
    const tops = calls.filter(c => c.args.length >= 2).map(c => elevOf(c.args[1]))
      .filter(e => Number.isFinite(e));
    check(tops.length > 0, `a divided building ${what} is still filled`);
    check(!tops.some(inSlab),
      `and ${what}, nothing is drawn in a slab band`,
      tops.filter(inSlab).slice(0, 3).map(e => e.toFixed(2)).join(', '));
  }
}

console.log('\nA SLAB IS DRAWN AS AN EXTERIOR WALL IS');
{
  // It is the same concrete, so it gets the same treatment, with nothing done
  // to it: no shade, no extra opacity. Earlier versions needed one or the
  // other only because a translucent back wall was painted across the whole
  // envelope behind it, so a slab in the wall's own colour disappeared into
  // it and had to be darkened to be seen - which made concrete read as a
  // void. The back wall fill is gone, so nothing has to be compensated for.
  const calls = drawSlabs(stack([FLOODED, fluid(), fluid()]));
  const slabs = calls.filter(c => c.op === 'fillRect');
  check(slabs.length === 2, 'both slabs are drawn', `got ${slabs.length}`);
  check(slabs.every(c => c.style === WALL_FACE),
    'in the exterior wall colour at the exterior wall alpha, unmodified',
    `got ${[...new Set(slabs.map(c => c.style))].join(' / ')}, want ${WALL_FACE}`);
  check(calls.filter(c => c.op === 'strokeRect').length === 2,
    'and each is outlined, as the wall faces are');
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

console.log('\nWATER THAT HAS NOT SETTLED STANDS AS FROTH, UP TO THE TWO-PHASE LEVEL');
{
  // One 40 m room, clear water to 10 m and froth on it to 25 m. The drawing
  // has to show those two levels, not the 13 m its liquid would collapse to
  const mixed = fluid({ phase: 'two-phase', quality: 0.002, liquidLevelFraction: 0.325, phaseLayers: { liquid: 0.25, froth: 0.625 } });
  const b = { ...stack(undefined, null), fluid: mixed } as BuildingComponent;
  const fills = draw(b).filter(c => c.op === 'fillRect' && c.args[2] === 200 && c.args[3] > 1)
    .map(c => ({ top: elevOf(c.args[1]), bottom: elevOf(c.args[1] + c.args[3]) }));
  const has = (bottom: number, top: number) => fills.some(f => Math.abs(f.bottom - bottom) < 0.01 && Math.abs(f.top - top) < 0.01);
  const got = `got ${fills.map(f => `${f.bottom.toFixed(1)}-${f.top.toFixed(1)}`).join(', ')}`;
  check(has(0, 10), 'clear water from the floor to 10 m', got);
  check(has(10, 25), 'froth from there to 25 m', got);
  check(has(25, 40), 'and clear steam above', got);
  check(!fills.some(f => Math.abs(f.top - 13) < 0.5), 'with nothing at the collapsed level', got);
}

console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
