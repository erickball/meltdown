/**
 * Checks the sparse SPD solver in src/simulation/sparse-spd.ts.
 *
 * The solver's whole claim is that it returns the SAME answer as the dense
 * elimination it replaces, so most of this compares the two directly on
 * matrices shaped like the ones the flow network assembles. The rest measures
 * fill (the thing the ordering exists to avoid) and the scaling, because a
 * sparse solver that is not actually near-linear has missed its own point.
 */
import {
  analyzeSpdPattern, factorizeSpdFromDense, solveSpdFactor,
  spdPatternFromDense, solveSpdDense,
  factorizeLuFromDense, solveLuFactor,
} from '../src/simulation/sparse-spd';

let failures = 0;
function check(what: string, got: number, lo: number, hi: number, unit = '') {
  const ok = got >= lo && got <= hi;
  if (!ok) failures++;
  console.log(
    `${ok ? 'ok  ' : 'FAIL'}  ${what.padEnd(52)} ${got.toPrecision(4)}${unit}` +
    (ok ? '' : `   expected ${lo}..${hi}${unit}`)
  );
}
function checkTrue(what: string, ok: boolean) {
  if (!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${what}`);
}

/** Deterministic PRNG so a failure is reproducible. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** The dense solver this replaces, copied verbatim for comparison. */
function denseSolve(M: Float64Array, b: Float64Array, n: number): Float64Array {
  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let pivotMag = Math.abs(M[col * n + col]);
    for (let row = col + 1; row < n; row++) {
      const mag = Math.abs(M[row * n + col]);
      if (mag > pivotMag) { pivotMag = mag; pivotRow = row; }
    }
    if (pivotMag === 0 || !isFinite(pivotMag)) throw new Error(`singular at ${col}`);
    if (pivotRow !== col) {
      for (let k = col; k < n; k++) {
        const tmp = M[col * n + k];
        M[col * n + k] = M[pivotRow * n + k];
        M[pivotRow * n + k] = tmp;
      }
      const tmpB = b[col]; b[col] = b[pivotRow]; b[pivotRow] = tmpB;
    }
    const pivot = M[col * n + col];
    for (let row = col + 1; row < n; row++) {
      const factor = M[row * n + col] / pivot;
      if (factor === 0) continue;
      M[row * n + col] = 0;
      for (let k = col + 1; k < n; k++) M[row * n + k] -= factor * M[col * n + k];
      b[row] -= factor * b[col];
    }
  }
  const x = new Float64Array(n);
  for (let row = n - 1; row >= 0; row--) {
    let sum = b[row];
    for (let k = row + 1; k < n; k++) sum -= M[row * n + k] * x[k];
    x[row] = sum / M[row * n + row];
  }
  return x;
}

/**
 * Assemble the same kind of matrix the pressure solver does: a graph Laplacian
 * over a connection list, plus a positive compliance diagonal.
 */
function assemble(n: number, edges: Array<[number, number]>, seed: number) {
  const rand = rng(seed);
  const M = new Float64Array(n * n);
  for (let i = 0; i < n; i++) M[i * n + i] = 0.1 + 10 * rand();  // compliance
  for (const [i, j] of edges) {
    const D = 0.01 + 100 * rand();                               // conductance
    M[i * n + i] += D; M[j * n + j] += D;
    M[i * n + j] -= D; M[j * n + i] -= D;
  }
  const b = new Float64Array(n);
  for (let i = 0; i < n; i++) b[i] = (rand() - 0.5) * 1000;
  return { M, b };
}

/** A tree plus a few loops - the topology a plant network actually has. */
function plantLikeEdges(n: number, loops: number, seed: number): Array<[number, number]> {
  const rand = rng(seed);
  const edges: Array<[number, number]> = [];
  for (let i = 1; i < n; i++) edges.push([i, Math.floor(rand() * i)]);   // spanning tree
  for (let l = 0; l < loops; l++) {
    const a = Math.floor(rand() * n);
    const bb = Math.floor(rand() * n);
    if (a !== bb) edges.push([a, bb]);
  }
  return edges;
}

/** Largest relative difference between two solution vectors. */
function maxRelDiff(x: Float64Array, y: Float64Array): number {
  let worst = 0;
  let scale = 0;
  for (let i = 0; i < x.length; i++) scale = Math.max(scale, Math.abs(y[i]));
  if (scale === 0) return 0;
  for (let i = 0; i < x.length; i++) worst = Math.max(worst, Math.abs(x[i] - y[i]) / scale);
  return worst;
}

/** Residual ||Ax - b||inf / ||b||inf, computed on an untouched copy of A. */
function residual(M: Float64Array, b: Float64Array, x: Float64Array, n: number): number {
  let worst = 0, scale = 0;
  for (let i = 0; i < n; i++) scale = Math.max(scale, Math.abs(b[i]));
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let j = 0; j < n; j++) sum += M[i * n + j] * x[j];
    worst = Math.max(worst, Math.abs(sum - b[i]));
  }
  return scale > 0 ? worst / scale : worst;
}

console.log('\n--- Same answer as the dense elimination -----------------------');
// The central claim. Plant-like networks across a range of sizes.
{
  let worstDiff = 0;
  let worstResidual = 0;
  for (const n of [1, 2, 3, 5, 12, 40, 97, 160]) {
    const edges = plantLikeEdges(n, Math.floor(n / 10), 1234 + n);
    const { M, b } = assemble(n, edges, 777 + n);
    const sparse = solveSpdDense(M, b, n);
    worstResidual = Math.max(worstResidual, residual(M, b, sparse, n));
    const dense = denseSolve(M.slice(), b.slice(), n);
    worstDiff = Math.max(worstDiff, maxRelDiff(sparse, dense));
  }
  check('worst relative difference vs dense', worstDiff, 0, 1e-9);
  check('worst residual |Ax-b|/|b|', worstResidual, 0, 1e-10);
}

// A chain, a star and a ring: the degenerate shapes an ordering can trip over
{
  let worstDiff = 0;
  const shapes: Array<[string, Array<[number, number]>]> = [
    ['chain', Array.from({ length: 49 }, (_, i) => [i, i + 1] as [number, number])],
    ['star', Array.from({ length: 49 }, (_, i) => [0, i + 1] as [number, number])],
    ['ring', Array.from({ length: 50 }, (_, i) => [i, (i + 1) % 50] as [number, number])],
  ];
  for (const [name, edges] of shapes) {
    const { M, b } = assemble(50, edges, 42);
    const sparse = solveSpdDense(M, b, 50);
    const dense = denseSolve(M.slice(), b.slice(), 50);
    const diff = maxRelDiff(sparse, dense);
    worstDiff = Math.max(worstDiff, diff);
    check(`${name}: relative difference vs dense`, diff, 0, 1e-9);
  }
  checkTrue('all degenerate shapes agree', worstDiff < 1e-9);
}

// A fully dense matrix - the worst case for the whole idea, and it must still
// be right even though it will fill in completely
{
  const n = 30;
  const edges: Array<[number, number]> = [];
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) edges.push([i, j]);
  const { M, b } = assemble(n, edges, 99);
  const sparse = solveSpdDense(M, b, n);
  const dense = denseSolve(M.slice(), b.slice(), n);
  check('dense matrix: relative difference', maxRelDiff(sparse, dense), 0, 1e-9);
}

// A DISCONNECTED network - two plants that share no pipe. The compliance
// diagonal keeps each block nonsingular, so this must solve rather than
// tripping the positive-definite check.
{
  const n = 60;
  const edges = [
    ...plantLikeEdges(30, 2, 5).map(([a, b]) => [a, b] as [number, number]),
    ...plantLikeEdges(30, 2, 6).map(([a, b]) => [a + 30, b + 30] as [number, number]),
  ];
  const { M, b } = assemble(n, edges, 11);
  const sparse = solveSpdDense(M, b, n);
  const dense = denseSolve(M.slice(), b.slice(), n);
  check('disconnected network: relative difference', maxRelDiff(sparse, dense), 0, 1e-9);
}

// Isolated nodes with no connections at all - a diagonal matrix
{
  const { M, b } = assemble(8, [], 3);
  const sparse = solveSpdDense(M, b, 8);
  const dense = denseSolve(M.slice(), b.slice(), 8);
  check('no edges at all: relative difference', maxRelDiff(sparse, dense), 0, 1e-12);
}

console.log('\n--- The ordering earns its keep --------------------------------');
// A tree must fill NOTHING. This is the structural claim: minimum degree
// eliminates leaves first, and a leaf has one live neighbour, so it couples
// nothing to anything.
{
  const n = 200;
  const tree = plantLikeEdges(n, 0, 2024);
  const { from, to } = { from: tree.map(e => e[0]), to: tree.map(e => e[1]) };
  const sym = analyzeSpdPattern(n, from, to);
  check('fill on a pure tree', sym.fill, 0, 0, ' entries');
  check('nonzeros in L vs edges in A', sym.nonzeros / tree.length, 1, 1, 'x');
}
// A plant-like network (tree plus loops) must stay nearly empty
{
  const n = 400;
  const edges = plantLikeEdges(n, 20, 777);
  const sym = analyzeSpdPattern(n, edges.map(e => e[0]), edges.map(e => e[1]));
  check('fill on 400 nodes with 20 loops', sym.fill, 0, 200, ' entries');
  // Dense elimination would hold n(n-1)/2 = 79,800 below-diagonal entries
  check('L density vs dense lower triangle',
    sym.nonzeros / (n * (n - 1) / 2) * 100, 0, 2, ' %');
}
// Ordering must be a genuine permutation
{
  const n = 120;
  const edges = plantLikeEdges(n, 8, 31337);
  const sym = analyzeSpdPattern(n, edges.map(e => e[0]), edges.map(e => e[1]));
  const seen = new Uint8Array(n);
  for (let k = 0; k < n; k++) seen[sym.perm[k]] = 1;
  let all = true;
  for (let v = 0; v < n; v++) if (!seen[v]) all = false;
  checkTrue('perm is a permutation', all);
  let inverseOk = true;
  for (let k = 0; k < n; k++) if (sym.iperm[sym.perm[k]] !== k) inverseOk = false;
  checkTrue('iperm inverts perm', inverseOk);
}

console.log('\n--- Scaling ----------------------------------------------------');
// The point of the exercise. Dense elimination is O(n^3); this should be
// near-linear on a plant-shaped network. Compare factor work, not wall clock,
// by counting the nonzeros the numeric phase actually touches.
{
  const work = (n: number) => {
    const edges = plantLikeEdges(n, Math.floor(n / 20), 4242);
    const sym = analyzeSpdPattern(n, edges.map(e => e[0]), edges.map(e => e[1]));
    return sym.nonzeros;
  };
  const w100 = work(100), w800 = work(800);
  // 8x the nodes should be about 8x the work, not 512x
  check('nonzeros growth 100 -> 800 nodes', w800 / w100, 4, 16, 'x');
  const denseRatio = Math.pow(800 / 100, 3);
  check('...against dense elimination growth', denseRatio, 512, 512, 'x');
}
// And measure it, since a near-linear factor with a quadratic constant factor
// somewhere would not show up above
{
  const timeSolve = (n: number, sparse: boolean) => {
    const edges = plantLikeEdges(n, Math.floor(n / 20), 8888);
    const { M, b } = assemble(n, edges, 5150);
    const sym = sparse
      ? analyzeSpdPattern(n, edges.map(e => e[0]), edges.map(e => e[1]))
      : null;
    const reps = sparse ? 200 : 20;
    const t0 = performance.now();
    for (let r = 0; r < reps; r++) {
      if (sym) {
        solveSpdFactor(factorizeSpdFromDense(sym, M), b);
      } else {
        denseSolve(M.slice(), b.slice(), n);
      }
    }
    return (performance.now() - t0) / reps;
  };
  // REPORTED, NOT ASSERTED past a very loose bound. The run suite executes
  // around twenty tests in parallel, and these solves are sub-millisecond, so
  // wall-clock here is at the mercy of load, timer resolution and GC - an
  // earlier tight window on the growth ratio flaked in exactly that way. The
  // scaling CLAIM is carried by the nonzeros check above, which is exact
  // arithmetic on the factor's pattern and cannot flake. What is left here is
  // a smoke test against a catastrophic constant factor.
  const sparse400 = timeSolve(400, true);
  const dense400 = timeSolve(400, false);
  const sparse100 = timeSolve(100, true);
  console.log(`      (400 nodes: sparse ${sparse400.toFixed(3)} ms, dense ${dense400.toFixed(1)} ms;` +
    ` 100 nodes: sparse ${sparse100.toFixed(3)} ms)`);
  check('sparse faster than dense at 400 nodes', dense400 / sparse400, 2, 1e6, 'x');
  check('sparse time growth 100 -> 400 nodes (loose)', sparse400 / sparse100, 0.2, 40, 'x');
}

console.log('\n--- Reuse: one analysis, many factorizations -------------------');
// The economy of the thing - the pattern depends only on topology, so changing
// every value must not require re-analysis.
{
  const n = 80;
  const edges = plantLikeEdges(n, 5, 606);
  const sym = analyzeSpdPattern(n, edges.map(e => e[0]), edges.map(e => e[1]));
  let worst = 0;
  for (let trial = 0; trial < 25; trial++) {
    const { M, b } = assemble(n, edges, 1000 + trial);
    const sparse = solveSpdFactor(factorizeSpdFromDense(sym, M), b);
    const dense = denseSolve(M.slice(), b.slice(), n);
    worst = Math.max(worst, maxRelDiff(sparse, dense));
  }
  check('25 different value sets, one analysis', worst, 0, 1e-9);
}
// Multiple right-hand sides against one factorization
{
  const n = 50;
  const edges = plantLikeEdges(n, 3, 707);
  const { M } = assemble(n, edges, 808);
  const sym = analyzeSpdPattern(n, edges.map(e => e[0]), edges.map(e => e[1]));
  const factor = factorizeSpdFromDense(sym, M);
  let worst = 0;
  for (let trial = 0; trial < 10; trial++) {
    const rand = rng(900 + trial);
    const b = new Float64Array(n);
    for (let i = 0; i < n; i++) b[i] = (rand() - 0.5) * 500;
    const sparse = solveSpdFactor(factor, b);
    const dense = denseSolve(M.slice(), b.slice(), n);
    worst = Math.max(worst, maxRelDiff(sparse, dense));
  }
  check('10 right-hand sides, one factorization', worst, 0, 1e-9);
}

console.log('\n--- Unsymmetric values, symmetric pattern (the implicit system) --');
/**
 * Assemble the way solveImplicit does: each connection adds w_i*D to row i's
 * diagonal and -w_i*D to its off-diagonal, with a DIFFERENT weight per row.
 * The values are then unsymmetric while the pattern is not, and every row is
 * dominant with the compliance to spare.
 */
function assembleWeighted(
  n: number, edges: Array<[number, number]>, seed: number, weightLo = 0.2, weightHi = 2.0
) {
  const rand = rng(seed);
  const M = new Float64Array(n * n);
  for (let i = 0; i < n; i++) M[i * n + i] = 0.1 + 10 * rand();
  for (const [i, j] of edges) {
    const D = 0.01 + 100 * rand();
    const wi = weightLo + (weightHi - weightLo) * rand();
    const wj = weightLo + (weightHi - weightLo) * rand();
    M[i * n + i] += wi * D; M[i * n + j] -= wi * D;
    M[j * n + j] += wj * D; M[j * n + i] -= wj * D;
  }
  const b = new Float64Array(n);
  for (let i = 0; i < n; i++) b[i] = (rand() - 0.5) * 1000;
  return { M, b };
}

{
  let worstDiff = 0, worstResidual = 0, asymmetry = 0;
  for (const n of [1, 2, 5, 17, 60, 140]) {
    const edges = plantLikeEdges(n, Math.floor(n / 8), 909 + n);
    const { M, b } = assembleWeighted(n, edges, 313 + n);
    // Confirm the fixture really is unsymmetric, or the test proves nothing
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const a = M[i * n + j], c = M[j * n + i];
        if (a !== 0 || c !== 0) {
          asymmetry = Math.max(asymmetry, Math.abs(a - c) / Math.max(Math.abs(a), Math.abs(c)));
        }
      }
    }
    const sym = analyzeSpdPattern(n, edges.map(e => e[0]), edges.map(e => e[1]));
    const sparse = solveLuFactor(factorizeLuFromDense(sym, M), b);
    worstResidual = Math.max(worstResidual, residual(M, b, sparse, n));
    const dense = denseSolve(M.slice(), b.slice(), n);
    worstDiff = Math.max(worstDiff, maxRelDiff(sparse, dense));
  }
  check('fixtures are genuinely unsymmetric', asymmetry, 0.1, 10, 'x');
  check('worst difference vs dense PIVOTED solve', worstDiff, 0, 1e-9);
  check('worst residual |Ax-b|/|b|', worstResidual, 0, 1e-10);
}

// Extreme weight spread - one row pricing a kilogram 100x another
{
  const n = 80;
  const edges = plantLikeEdges(n, 6, 2468);
  const { M, b } = assembleWeighted(n, edges, 1357, 0.02, 2.0);
  const sym = analyzeSpdPattern(n, edges.map(e => e[0]), edges.map(e => e[1]));
  const sparse = solveLuFactor(factorizeLuFromDense(sym, M), b);
  const dense = denseSolve(M.slice(), b.slice(), n);
  check('100x weight spread: difference vs dense', maxRelDiff(sparse, dense), 0, 1e-9);
}

// The same analysis must serve both solvers - that is the point
{
  const n = 50;
  const edges = plantLikeEdges(n, 4, 8080);
  const sym = analyzeSpdPattern(n, edges.map(e => e[0]), edges.map(e => e[1]));
  const spd = assemble(n, edges, 1);
  const lu = assembleWeighted(n, edges, 2);
  const a = solveSpdFactor(factorizeSpdFromDense(sym, spd.M), spd.b);
  const c = solveLuFactor(factorizeLuFromDense(sym, lu.M), lu.b);
  check('one analysis, SPD values', maxRelDiff(a, denseSolve(spd.M.slice(), spd.b.slice(), n)), 0, 1e-9);
  check('one analysis, LU values', maxRelDiff(c, denseSolve(lu.M.slice(), lu.b.slice(), n)), 0, 1e-9);
}

// The dominance guard: a row whose off-diagonals outweigh its diagonal must
// be refused, not factorized into a quietly wrong answer.
{
  const n = 4;
  const M = new Float64Array(n * n);
  for (let i = 0; i < n; i++) M[i * n + i] = 1;
  M[0 * n + 1] = -5; M[1 * n + 0] = -0.1;   // row 0 badly non-dominant
  const sym = analyzeSpdPattern(n, [0], [1]);
  try {
    factorizeLuFromDense(sym, M);
    console.log('FAIL  a non-dominant matrix was factorized without pivoting');
    failures++;
  } catch { console.log('ok    non-dominant row refused'); }
  // ...but it must still be factorizable when the caller takes responsibility
  const relaxed = factorizeLuFromDense(sym, M, 'test', false);
  const x = solveLuFactor(relaxed, new Float64Array([1, 1, 1, 1]));
  const dense = denseSolve(M.slice(), new Float64Array([1, 1, 1, 1]), n);
  check('...and still correct when the guard is waived',
    maxRelDiff(x, dense), 0, 1e-9);
  // Waiving the guard also skips MEASURING the margin, deliberately: the
  // measurement is two scattered-read passes per row through the dense
  // matrix, which costs about as much as the factorization. A caller that
  // wants the number pays for the check.
  check('margin not measured when the guard is waived',
    Number.isFinite(relaxed.worstMargin) ? 0 : 1, 1, 1);
  const guarded = (() => {
    const ok = new Float64Array(n * n);
    for (let i = 0; i < n; i++) ok[i * n + i] = 10;
    ok[0 * n + 1] = -1; ok[1 * n + 0] = -2;
    return factorizeLuFromDense(analyzeSpdPattern(n, [0], [1]), ok, 'test', true);
  })();
  check('margin IS measured when the guard is on', guarded.worstMargin, 0, 1);
}

console.log('\n--- Inputs it must refuse --------------------------------------');
{
  // Asymmetric: LDL^T would silently return nonsense
  const n = 4;
  const M = new Float64Array(n * n);
  for (let i = 0; i < n; i++) M[i * n + i] = 5;
  M[0 * n + 1] = -1; M[1 * n + 0] = -2;
  try {
    spdPatternFromDense(M, n);
    console.log('FAIL  an asymmetric matrix was accepted');
    failures++;
  } catch { console.log('ok    asymmetric matrix refused'); }

  // Indefinite: a negative diagonal with no compliance to save it
  const bad = new Float64Array(9);
  bad[0] = -1; bad[4] = 1; bad[8] = 1;
  try {
    solveSpdDense(bad, new Float64Array([1, 1, 1]), 3);
    console.log('FAIL  a non-positive-definite matrix was accepted');
    failures++;
  } catch { console.log('ok    non-positive-definite matrix refused'); }

  // A NaN in the matrix must not come back as a NaN answer
  const nan = new Float64Array(9);
  nan[0] = NaN; nan[4] = 1; nan[8] = 1;
  try {
    solveSpdDense(nan, new Float64Array([1, 1, 1]), 3);
    console.log('FAIL  a NaN matrix was accepted');
    failures++;
  } catch { console.log('ok    non-finite matrix refused'); }

  // Edge index out of range
  try {
    analyzeSpdPattern(3, [0, 5], [1, 1]);
    console.log('FAIL  an out-of-range edge was accepted');
    failures++;
  } catch { console.log('ok    out-of-range edge refused'); }

  // Mismatched edge lists
  try {
    analyzeSpdPattern(3, [0, 1], [1]);
    console.log('FAIL  mismatched edge lists were accepted');
    failures++;
  } catch { console.log('ok    mismatched edge lists refused'); }

  // Duplicate and self edges are legitimate and must be tolerated
  const sym = analyzeSpdPattern(4, [0, 0, 1, 2], [1, 1, 1, 2]);
  checkTrue('duplicate and self edges tolerated', sym.n === 4);
}

console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}\n`);
process.exit(failures === 0 ? 0 : 1);
