/**
 * Checks the core nodalization grid: that a plain core is untouched, that a
 * nodalized one divides its volume and power without losing any, and that a
 * malformed grid fails loudly rather than quietly mis-sizing the core.
 *
 * Usage: npx tsx scripts/test-core-grid.ts
 */
import { test, assert, report } from './lib/sim-harness';
import {
  coreGrid, coreCells, defaultLevelBounds, equalVolumeRingBounds,
  ringMidRadiusFraction, levelMidFraction,
} from '../src/simulation/core-grid';

test('A core that declares no grid keeps the legacy single node', () => {
  const g = coreGrid({ id: 'cb-1' });
  assert(g.single, 'a 1x1 core is the single-cell case');
  assert(g.nLevels === 1 && g.nRings === 1, 'one level, one ring');
  assert(g.gasNodeIds.length === 1 && g.gasNodeIds[0] === 'cb-1',
    `the gas node keeps the component id, got ${g.gasNodeIds[0]}`);
  const cell = g.cells[0][0];
  // These ids appear in presets, controllers, scenario actions and tests, so
  // a nodalized core must be a new capability rather than a rename.
  assert(cell.fuelNodeId === 'cb-1-fuel', `got ${cell.fuelNodeId}`);
  assert(cell.matrixNodeId === 'cb-1-clad', `got ${cell.matrixNodeId}`);
  assert(cell.volumeFraction === 1 && cell.powerFraction === 1,
    'and holds the whole core');
});

test('A nodalized core names cells by level and ring, bottom and centre first', () => {
  const g = coreGrid({ id: 'cb-1', axialNodes: 5, radialRings: 3 });
  assert(!g.single, '5x3 is not the single-cell case');
  assert(g.gasNodeIds[0] === 'cb-1', 'the bottom level keeps the component id');
  assert(g.gasNodeIds[4] === 'cb-1-z5', `the top level is cb-1-z5, got ${g.gasNodeIds[4]}`);
  assert(g.cells[0][0].fuelNodeId === 'cb-1-fuel-z1r1', g.cells[0][0].fuelNodeId);
  assert(g.cells[4][2].matrixNodeId === 'cb-1-clad-z5r3', g.cells[4][2].matrixNodeId);
  assert(coreCells(g).length === 15, '15 cells');
});

test('Volume and power are divided without loss', () => {
  for (const [nAx, nRad] of [[1, 1], [3, 2], [5, 3], [8, 4]] as const) {
    const g = coreGrid({ id: 'c', axialNodes: nAx, radialRings: nRad });
    const cells = coreCells(g);
    const vol = cells.reduce((s, c) => s + c.volumeFraction, 0);
    const pow = cells.reduce((s, c) => s + c.powerFraction, 0);
    assert(Math.abs(vol - 1) < 1e-12,
      `${nAx}x${nRad} volume fractions sum to ${vol}, not 1`);
    assert(Math.abs(pow - 1) < 1e-12,
      `${nAx}x${nRad} power fractions sum to ${pow}, not 1`);
  }
});

test('Rings are equal volume, levels are graded toward the top', () => {
  const g = coreGrid({ id: 'c', axialNodes: 5, radialRings: 3 });
  // Equal-volume rings: the coarsening study found these beat rings that
  // isolate a thin hot inner channel.
  for (let r = 0; r < 3; r++) {
    const share = g.cells[0][r].volumeFraction / g.cells[0].reduce(
      (s, c) => s + c.volumeFraction, 0);
    assert(Math.abs(share - 1 / 3) < 1e-9,
      `ring ${r + 1} holds ${(share * 100).toFixed(1)}% of its level, not a third`);
  }
  // Graded levels: each level above is thinner than the one below, because
  // that is where the hot cells are.
  const widths = g.levelBounds.slice(1).map((b, i) => b - g.levelBounds[i]);
  for (let i = 1; i < widths.length; i++) {
    assert(widths[i] < widths[i - 1],
      `level ${i + 1} (${widths[i].toFixed(3)}) must be thinner than level ${i} ` +
      `(${widths[i - 1].toFixed(3)})`);
  }
  assert(Math.abs(widths[0] - 0.421) < 1e-9,
    'the 5-level grading is the one measured against the reference field');
  console.log(`    level widths ${widths.map(w => w.toFixed(3)).join(' ')}`);
});

test('Geometry helpers put the lumped temperature in the right place', () => {
  const g = coreGrid({ id: 'c', axialNodes: 5, radialRings: 3 });
  // A ring's mid-radius splits its own volume, so it sits further out than
  // the arithmetic mean of its edges.
  for (let r = 0; r < 3; r++) {
    const mid = ringMidRadiusFraction(g, r);
    const lo = g.ringBounds[r], hi = g.ringBounds[r + 1];
    assert(mid > lo && mid < hi, `ring ${r + 1} mid-radius ${mid} outside [${lo},${hi}]`);
    assert(mid >= 0.5 * (lo + hi),
      `ring ${r + 1} mid-radius must be at or outside the edge mean (equal volume either side)`);
  }
  for (let a = 0; a < 5; a++) {
    const mid = levelMidFraction(g, a);
    assert(mid > g.levelBounds[a] && mid < g.levelBounds[a + 1],
      `level ${a + 1} mid-height outside its own bounds`);
  }
  assert(equalVolumeRingBounds(4).length === 5, 'n+1 ring boundaries');
  assert(defaultLevelBounds(1).join(',') === '0,1', 'one level spans the core');
});

test('A declared power shape is honoured, and a wrong one is refused', () => {
  const shape = [
    [0.10, 0.08, 0.07],
    [0.11, 0.09, 0.09],
    [0.09, 0.08, 0.07],
    [0.05, 0.04, 0.04],
    [0.03, 0.03, 0.03],
  ];
  const sum = shape.reduce((s, row) => s + row.reduce((t, v) => t + v, 0), 0);
  assert(Math.abs(sum - 1) < 1e-9, `the fixture sums to ${sum}`);
  const g = coreGrid({ id: 'c', axialNodes: 5, radialRings: 3, powerShape: shape });
  assert(g.cells[1][0].powerFraction === 0.11, 'the shape reaches the cells');
  // Power must NOT follow volume when a shape is given: a once-through
  // pebble bed is top-peaked, fresh pebbles entering at the top, while
  // volume is not.
  assert(g.cells[1][0].powerFraction > g.cells[1][0].volumeFraction,
    'a top-peaked shape puts more power in the upper-middle than its volume share');

  const bad = (s: any, why: string) => {
    let threw = '';
    try {
      coreGrid({ id: 'c', axialNodes: 5, radialRings: 3, powerShape: s });
    } catch (e) { threw = (e as Error).message; }
    assert(threw.length > 0, `${why} must throw`);
    return threw;
  };
  // A shape that does not sum to 1 would silently lose or invent power.
  assert(bad(shape.map(r => r.map(v => v * 0.9)), 'a shape summing to 0.9')
    .includes('sums to'), 'and say so');
  assert(bad([[1]], 'a shape of the wrong size').includes('indexed'),
    'and name the indexing');
  // Negative power with the sum still 1, so it is the sign that is caught
  // and not the total - a cell cannot absorb fission power.
  assert(bad(shape.map((r, i) => (i ? r : [-0.10, 0.28, 0.07])), 'a negative share')
    .includes('non-negative'), 'and refuse negative power');
});

test('A malformed grid fails loudly', () => {
  const bad = (spec: any, what: string) => {
    let threw = '';
    try { coreGrid({ id: 'c', ...spec }); } catch (e) { threw = (e as Error).message; }
    assert(threw.length > 0, `${what} must throw, got nothing`);
    return threw;
  };
  assert(bad({ axialNodes: 0 }, 'zero levels').includes('positive integers'), 'count checked');
  assert(bad({ axialNodes: 2.5 }, 'a fractional count').includes('positive integers'), 'integer checked');
  // Bounds are where a quiet error would mis-size the core's thermal mass.
  assert(bad({ axialNodes: 3, axialBounds: [0.5] }, 'too few bounds')
    .includes('divide the core'), 'bound count checked');
  assert(bad({ axialNodes: 3, axialBounds: [0.6, 0.3] }, 'non-increasing bounds')
    .includes('increase'), 'ordering checked');
});

report('Core Nodalization Grid');
