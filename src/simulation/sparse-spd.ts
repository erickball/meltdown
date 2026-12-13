/**
 * Sparse direct solver for the symmetric positive-definite systems the flow
 * network produces (LDL^T, no pivoting).
 *
 * THIS IS NOT AN APPROXIMATION AND IT IS NOT ITERATIVE. It computes the same
 * factorization the dense elimination does and returns the same answer to
 * roundoff. All it declines to do is multiply the zeros.
 *
 * ## Why it is worth doing
 *
 * The pressure matrix is a graph Laplacian plus a positive diagonal: entry
 * (i,j) is nonzero only where nodes i and j share a flow connection. A pipe
 * joins two nodes, a compartment touches two to four neighbours, and a plant
 * network overall is a tree plus a handful of loops - so there are a few
 * nonzeros per row, not n. At 400 nodes that is ~1600 entries in a
 * 160,000-entry array, and dense elimination spends 99% of its time on the
 * structural zeros. Cost goes from O(n^3) to O(nnz(L)), which for this
 * topology is near-linear.
 *
 * That matters because compartments are flow nodes. Modelling a reactor
 * building room by room multiplies the node count, and the cubic term is what
 * would make a quiet plant with thirty rooms expensive on every step whether
 * or not anything was happening in them.
 *
 * ## The three parts, and which is the real one
 *
 * 1. SPARSE STORAGE - keep only the nonzeros. Memory O(n^2) -> O(n).
 *
 * 2. ORDERING - the part that actually matters. Eliminating a node couples all
 *    of its neighbours to each other, creating nonzeros that were not there:
 *    FILL-IN. How much depends entirely on the order. Eliminate a hub first
 *    and everything downstream of it densifies; eliminate it last and almost
 *    nothing fills. For a pure tree, leaves-first produces EXACTLY ZERO fill
 *    and the factorization is O(n) - and a plant network is nearly a tree.
 *    Minimum degree, below, repeatedly eliminates the least-connected node,
 *    which is leaves-first on a tree without being told about trees.
 *
 * 3. SYMBOLIC FACTORIZATION - with the order fixed, the PATTERN of the factor
 *    is fixed, so the numeric phase is a known sequence of multiply-adds over
 *    known positions.
 *
 * Both 2 and 3 depend only on the topology, never on the values. They are
 * computed once per network change - a component built, a break opened - and
 * reused for every step in between, which is millions of solves to one
 * analysis. That is the whole economy of the thing.
 *
 * ## Why no pivoting
 *
 * Partial pivoting exists to stop a small pivot amplifying roundoff, and it is
 * also what makes a sparse factorization hard: the ordering has to be chosen
 * for sparsity, and a pivot chosen at runtime for stability fights it. For an
 * SPD matrix the question does not arise - every leading minor is positive and
 * the factorization is unconditionally stable without any row exchange. So the
 * ordering is free to be chosen purely for fill.
 *
 * This solver therefore REQUIRES symmetry, and checks for it rather than
 * assuming: an asymmetric matrix handed to an LDL^T routine does not fail, it
 * quietly returns the wrong answer. The enthalpy system in pressure-solver.ts
 * is mildly non-symmetric by construction and must keep using the dense
 * pivoting path.
 *
 * ## What it does not yet do
 *
 * The callers still assemble a DENSE matrix, and this reads the values out of
 * it, so the O(n^2) of assembling and scanning remains - only the cubic term
 * is gone. Removing the quadratic term as well means accumulating straight
 * into the sparse structure at assembly time, which is a change to the hot
 * path and wants doing separately.
 */

/** Analysis of a matrix's shape: ordering plus the factor's pattern. */
export interface SpdSymbolic {
  n: number;
  /** perm[k] = original index of the node eliminated k-th */
  perm: Int32Array;
  /** iperm[original] = its position in the elimination order */
  iperm: Int32Array;
  /** Column pointers of L (length n+1), strictly below the diagonal */
  Lp: Int32Array;
  /** Row indices of L, permuted indexing, ascending within each column */
  Li: Int32Array;
  /** Row pointers for the transpose: the columns k < j where L[j,k] != 0 */
  Rp: Int32Array;
  /** Those column indices k */
  Rk: Int32Array;
  /** Where in Li/Lx the entry (j,k) lives, parallel to Rk */
  Rx: Int32Array;
  /** Nonzeros in L below the diagonal, i.e. original edges plus fill */
  nonzeros: number;
  /** How many of those were created by elimination rather than present in A */
  fill: number;
}

/**
 * Order and symbolically factorize a symmetric pattern.
 *
 * `edgeFrom`/`edgeTo` list the off-diagonal nonzeros, each pair once (the
 * pattern is symmetric, so (i,j) implies (j,i)). Diagonal entries are assumed
 * present for every row, which is true of any matrix with a compliance term.
 * Duplicate and self edges are tolerated - a network may well connect the same
 * two nodes twice.
 */
export function analyzeSpdPattern(
  n: number,
  edgeFrom: ArrayLike<number>,
  edgeTo: ArrayLike<number>
): SpdSymbolic {
  if (n < 0 || !Number.isInteger(n)) {
    throw new Error(`[SparseSPD] Bad matrix size ${n}`);
  }
  if (edgeFrom.length !== edgeTo.length) {
    throw new Error(
      `[SparseSPD] Edge lists disagree: ${edgeFrom.length} from, ${edgeTo.length} to`
    );
  }

  // Adjacency of the elimination graph, grown with fill as we go
  const adj: Array<Set<number>> = Array.from({ length: n }, () => new Set<number>());
  let originalEdges = 0;
  for (let e = 0; e < edgeFrom.length; e++) {
    const i = edgeFrom[e];
    const j = edgeTo[e];
    if (i === j) continue;
    if (i < 0 || j < 0 || i >= n || j >= n) {
      throw new Error(`[SparseSPD] Edge (${i},${j}) outside 0..${n - 1}`);
    }
    if (!adj[i].has(j)) originalEdges++;
    adj[i].add(j);
    adj[j].add(i);
  }

  const perm = new Int32Array(n);
  const iperm = new Int32Array(n);
  const eliminated = new Uint8Array(n);
  const Lp = new Int32Array(n + 1);
  // Upper bound is unknown ahead of time (fill is what we are computing), so
  // collect per column and flatten at the end.
  const columns: number[][] = new Array(n);

  // --- Minimum degree ---------------------------------------------------
  // Each step takes the least-connected remaining node. On a tree that is a
  // leaf, whose elimination connects nothing (it has one live neighbour), so
  // the whole factorization fills nothing - without any special case for
  // trees. A linear scan for the minimum is O(n^2) overall, which is far
  // below the factorization it is enabling and keeps this readable; a
  // quotient-graph AMD would be the next step if analysis ever shows up in a
  // profile, but it runs once per rebuild, not per step.
  for (let step = 0; step < n; step++) {
    let best = -1;
    let bestDegree = Infinity;
    for (let v = 0; v < n; v++) {
      if (eliminated[v]) continue;
      let degree = 0;
      for (const u of adj[v]) if (!eliminated[u]) degree++;
      if (degree < bestDegree) { bestDegree = degree; best = v; }
    }
    if (best < 0) throw new Error('[SparseSPD] Ran out of nodes while ordering');

    perm[step] = best;
    iperm[best] = step;
    eliminated[best] = 1;

    // Live neighbours become a clique - this is the fill
    const live: number[] = [];
    for (const u of adj[best]) if (!eliminated[u]) live.push(u);
    for (let a = 0; a < live.length; a++) {
      for (let b = a + 1; b < live.length; b++) {
        adj[live[a]].add(live[b]);
        adj[live[b]].add(live[a]);
      }
    }
    // Column `step` of L holds exactly those live neighbours, which all have a
    // later elimination position by construction.
    columns[step] = live;
  }

  // --- Flatten to CSC ---------------------------------------------------
  let nnz = 0;
  for (let j = 0; j < n; j++) nnz += columns[j].length;
  const Li = new Int32Array(nnz);
  let at = 0;
  for (let j = 0; j < n; j++) {
    Lp[j] = at;
    // Ascending row order lets the numeric phase walk a column in one pass
    const rows = columns[j].map(u => iperm[u]).sort((p, q) => p - q);
    for (const r of rows) {
      if (r <= j) {
        throw new Error(
          `[SparseSPD] Column ${j} claims row ${r} at or above the diagonal - ` +
          `the elimination order is inconsistent with the fill graph`
        );
      }
      Li[at++] = r;
    }
  }
  Lp[n] = at;

  // --- Transpose: for each row, which columns touch it ------------------
  const counts = new Int32Array(n);
  for (let k = 0; k < nnz; k++) counts[Li[k]]++;
  const Rp = new Int32Array(n + 1);
  for (let j = 0; j < n; j++) Rp[j + 1] = Rp[j] + counts[j];
  const cursor = Rp.slice(0, n);
  const Rk = new Int32Array(nnz);
  const Rx = new Int32Array(nnz);
  for (let j = 0; j < n; j++) {
    for (let p = Lp[j]; p < Lp[j + 1]; p++) {
      const row = Li[p];
      const dest = cursor[row]++;
      Rk[dest] = j;
      Rx[dest] = p;
    }
  }

  return {
    n, perm, iperm, Lp, Li, Rp, Rk, Rx,
    nonzeros: nnz,
    fill: nnz - originalEdges,
  };
}

/** A numeric factorization, reusable across right-hand sides. */
export interface SpdFactor {
  symbolic: SpdSymbolic;
  /** Below-diagonal values of L, parallel to Li */
  Lx: Float64Array;
  /** The diagonal of D */
  D: Float64Array;
}

/**
 * Numerically factorize, reading values from a dense row-major matrix.
 *
 * `M` is NOT modified - unlike the dense elimination it replaces, which
 * consumes its input and forces callers that need the matrix afterwards to
 * keep a copy.
 *
 * Throws on a non-positive or non-finite pivot. For a matrix that is supposed
 * to be positive definite that is not a numerical nuisance to be stepped
 * around; it means the assembled state is not what it claims to be, and the
 * column it happened in says where to look.
 */
export function factorizeSpdFromDense(
  symbolic: SpdSymbolic,
  M: Float64Array,
  label = 'SparseSPD'
): SpdFactor {
  const { n, perm, Lp, Li, Rp, Rk, Rx } = symbolic;
  const Lx = new Float64Array(symbolic.nonzeros);
  const D = new Float64Array(n);
  // Dense scratch column. Every row the updates can touch is guaranteed to be
  // in column j's own pattern - that is exactly the property the fill graph
  // was built to have - so clearing j's pattern afterwards clears everything.
  const w = new Float64Array(n);

  for (let j = 0; j < n; j++) {
    const pj = perm[j];

    // Gather column j of A (lower triangle, permuted)
    w[j] = M[pj * n + pj];
    for (let p = Lp[j]; p < Lp[j + 1]; p++) {
      w[Li[p]] = M[perm[Li[p]] * n + pj];
    }

    // Subtract the contribution of every earlier column that reaches row j
    for (let r = Rp[j]; r < Rp[j + 1]; r++) {
      const k = Rk[r];          // an earlier column
      const pos = Rx[r];        // where L[j,k] sits in Lx
      const ljk = Lx[pos];
      if (ljk === 0) continue;
      const coef = ljk * D[k];
      w[j] -= coef * ljk;
      // Entries of column k below row j start just past (j,k), because the
      // rows of a column are stored ascending - so no comparison is needed.
      for (let p = pos + 1; p < Lp[k + 1]; p++) {
        w[Li[p]] -= coef * Lx[p];
      }
    }

    const d = w[j];
    if (!(d > 0) || !Number.isFinite(d)) {
      throw new Error(
        `[${label}] Pivot ${d} at column ${j} (node index ${pj}) - the matrix is ` +
        `not positive definite. A symmetric Laplacian-plus-compliance system ` +
        `cannot do this unless the assembled state is inconsistent.`
      );
    }
    D[j] = d;
    for (let p = Lp[j]; p < Lp[j + 1]; p++) {
      const row = Li[p];
      Lx[p] = w[row] / d;
      w[row] = 0;
    }
    w[j] = 0;
  }

  return { symbolic, Lx, D };
}

/**
 * Solve with an existing factorization. `b` is not modified.
 *
 * Three sweeps - forward through L, through the diagonal, backward through
 * L^T - each touching only the stored nonzeros.
 */
export function solveSpdFactor(factor: SpdFactor, b: Float64Array): Float64Array {
  const { symbolic, Lx, D } = factor;
  const { n, perm, Lp, Li } = symbolic;
  const y = new Float64Array(n);

  // Permute into elimination order
  for (let j = 0; j < n; j++) y[j] = b[perm[j]];

  // L y = Pb, column-oriented so each nonzero is read once
  for (let j = 0; j < n; j++) {
    const yj = y[j];
    if (yj === 0) continue;
    for (let p = Lp[j]; p < Lp[j + 1]; p++) y[Li[p]] -= Lx[p] * yj;
  }

  // D z = y
  for (let j = 0; j < n; j++) y[j] /= D[j];

  // L^T x = z, backwards
  for (let j = n - 1; j >= 0; j--) {
    let sum = y[j];
    for (let p = Lp[j]; p < Lp[j + 1]; p++) sum -= Lx[p] * y[Li[p]];
    y[j] = sum;
  }

  // Back to original indexing
  const x = new Float64Array(n);
  for (let j = 0; j < n; j++) x[perm[j]] = y[j];
  return x;
}

/**
 * Extract the off-diagonal sparsity pattern of a dense matrix, and verify it
 * is symmetric in both pattern and value.
 *
 * The tolerance is relative to the larger of the pair, because an assembled
 * Laplacian is symmetric by construction and any asymmetry is either a real
 * modelling asymmetry (which belongs on the dense path) or a bug. It is not
 * meant to absorb rounding in an assembly that genuinely adds the same number
 * to both sides.
 */
export function spdPatternFromDense(
  M: Float64Array,
  n: number,
  tolerance = 1e-12,
  label = 'SparseSPD'
): { from: Int32Array; to: Int32Array } {
  const from: number[] = [];
  const to: number[] = [];
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const a = M[i * n + j];
      const bEntry = M[j * n + i];
      if (a === 0 && bEntry === 0) continue;
      const scale = Math.max(Math.abs(a), Math.abs(bEntry));
      if (Math.abs(a - bEntry) > tolerance * scale) {
        throw new Error(
          `[${label}] Matrix is not symmetric: (${i},${j})=${a} but (${j},${i})=${bEntry}. ` +
          `An LDL^T factorization of an asymmetric matrix returns a wrong answer ` +
          `silently, so this must use the dense pivoting path instead.`
        );
      }
      from.push(i);
      to.push(j);
    }
  }
  return { from: Int32Array.from(from), to: Int32Array.from(to) };
}

// ===========================================================================
// Unsymmetric values over a symmetric pattern (the implicit pressure system)
// ===========================================================================

/**
 * The implicit momentum solve assembles a matrix that is NOT symmetric in its
 * values but IS symmetric in its pattern.
 *
 * Each connection adds w_from*D to row `from`'s diagonal and -w_from*D to its
 * off-diagonal, and independently w_to*D / -w_to*D to row `to`. The two rows
 * carry different weights - they price a kilogram arriving at different nodes
 * - so M[i][j] != M[j][i]. But an entry exists at (i,j) exactly when the two
 * nodes share a connection, which is the same condition as (j,i). So the
 * ORDERING AND SYMBOLIC FACTORIZATION ARE UNCHANGED: analyzeSpdPattern serves
 * both systems, and only the numeric phase differs.
 *
 * WHY NO PIVOTING IS STILL ALLOWED. Pivoting exists to stop a small pivot
 * amplifying roundoff, and it is what makes sparse factorization awkward -
 * a pivot chosen at runtime fights an ordering chosen for fill. Here it is
 * unnecessary for a different reason than in the SPD case: each connection
 * contributes w*D to a row's diagonal and -w*D to that same row's
 * off-diagonal, so the two cancel exactly and what is left over on the
 * diagonal is the compliance c_i > 0. The matrix is therefore STRICTLY
 * ROW-DIAGONALLY-DOMINANT, and Gaussian elimination without pivoting is
 * unconditionally stable on such a matrix - the growth factor is bounded by
 * 2, and the bound does not degrade as the margin thins, because the Schur
 * complement of a diagonally dominant matrix is itself diagonally dominant.
 *
 * THAT PREMISE IS GUARDED, NOT ASSUMED. It holds only while every row weight
 * is positive, and the weights carry (h_donor - h_node)*beta*c*dt, which goes
 * negative when a subcooled stream arrives at a hotter node. Measured across
 * the flow-physics and plant-scenario suites the margin never went negative,
 * but it came within 8e-4 of it, so `factorizeLuFromDense` checks dominance
 * on the way past and refuses rather than returning a quietly wrong answer.
 * A matrix that fails it needs the dense pivoting path.
 */
export interface LuFactor {
  symbolic: SpdSymbolic;
  /** Strictly-below-diagonal values of L (unit diagonal), parallel to Li */
  Lx: Float64Array;
  /** Strictly-above-diagonal values of U: Ux[p] is U[j, Li[p]] for column j */
  Ux: Float64Array;
  /** The diagonal of U */
  D: Float64Array;
  /** Smallest row dominance margin seen, for diagnostics */
  worstMargin: number;
  /** Scratch for the numeric phase - part of the reusable workspace */
  wRow: Float64Array;
  wCol: Float64Array;
  /** Scratch for the forward/diagonal/backward sweeps */
  y: Float64Array;
}

/**
 * Allocate the buffers a factorization needs, once per PATTERN.
 *
 * Every array here is sized by the symbolic analysis, so a caller that solves
 * the same network repeatedly allocates once and then never again. That is not
 * a micro-optimisation: the implicit solve runs several times per step over
 * millions of steps, and allocating five arrays each time cost more in GC than
 * the entire factorization saved - the plant suite ran 2.5x SLOWER than the
 * dense elimination it replaced until these were hoisted.
 */
export function createLuWorkspace(symbolic: SpdSymbolic): LuFactor {
  return {
    symbolic,
    Lx: new Float64Array(symbolic.nonzeros),
    Ux: new Float64Array(symbolic.nonzeros),
    D: new Float64Array(symbolic.n),
    worstMargin: Infinity,
    wRow: new Float64Array(symbolic.n),
    wCol: new Float64Array(symbolic.n),
    y: new Float64Array(symbolic.n),
  };
}

/**
 * Numerically factorize an unsymmetric matrix with a symmetric pattern, from a
 * dense row-major source. `M` is not modified.
 *
 * Doolittle, left-looking, with no pivoting - see the interface's note for why
 * that is sound here and what is checked to keep it sound.
 */
export function factorizeLuFromDense(
  symbolic: SpdSymbolic,
  M: Float64Array,
  label = 'SparseLU',
  requireDominance = true
): LuFactor {
  return factorizeLuInto(createLuWorkspace(symbolic), M, label, requireDominance);
}

/**
 * As `factorizeLuFromDense`, but into a workspace from `createLuWorkspace` so
 * that nothing is allocated. This is the form the hot path uses.
 */
export function factorizeLuInto(
  factor: LuFactor,
  M: Float64Array,
  label = 'SparseLU',
  requireDominance = true
): LuFactor {
  const { symbolic, Lx, Ux, D, wRow, wCol } = factor;
  const { n, perm, Lp, Li, Rp, Rk, Rx } = symbolic;
  let worstMargin = Infinity;

  for (let j = 0; j < n; j++) {
    const pj = perm[j];

    // Gather row j and column j of A over the pattern
    let d = M[pj * n + pj];
    if (requireDominance) {
      // OFF BY DEFAULT IN THE HOT PATH, and the reason is worth recording.
      // Measuring dominance from the assembled matrix means two extra passes
      // per row with scattered reads - M[pj*n + perm[...]] jumps all over a
      // dense array - which measured about as expensive as the factorization
      // it was guarding. The caller that needs the guarantee should instead
      // assert the property where it is CREATED: every row weight positive,
      // which is O(connections) over values already in hand and names the
      // offending connection rather than a matrix row. See the pressure
      // solver's assembly. This path stays for tests and for callers who have
      // no such vantage point.
      let off = 0;
      for (let p = Lp[j]; p < Lp[j + 1]; p++) off += Math.abs(M[pj * n + perm[Li[p]]]);
      for (let r = Rp[j]; r < Rp[j + 1]; r++) off += Math.abs(M[pj * n + perm[Rk[r]]]);
      const diag = Math.abs(d);
      const margin = diag > 0 ? (diag - off) / diag : -1;
      if (margin < worstMargin) worstMargin = margin;
      if (!(margin > 0)) {
        throw new Error(
          `[${label}] Row ${pj} is not strictly diagonally dominant ` +
          `(|diag|=${diag.toExponential(3)}, sum|off|=${off.toExponential(3)}). ` +
          `Factorizing without pivoting is only sound for a dominant matrix, so ` +
          `this system must use the dense pivoting path. A pressure row loses ` +
          `dominance when a connection's arrival weight goes negative - a strongly ` +
          `subcooled stream arriving at a hotter node.`
        );
      }
    }
    for (let p = Lp[j]; p < Lp[j + 1]; p++) {
      const i = Li[p];
      wRow[i] = M[pj * n + perm[i]];        // A[j,i], becomes U[j,i]
      wCol[i] = M[perm[i] * n + pj];        // A[i,j], becomes L[i,j]
    }

    // Subtract the outer products of every earlier column that reaches row j.
    // Position `pos` in column m holds BOTH L[j,m] and U[m,j], and positions
    // past it in the same column hold L[i,m] and U[m,i] for i > j - so one
    // pass updates the row, the column and the pivot together.
    for (let r = Rp[j]; r < Rp[j + 1]; r++) {
      const m = Rk[r];
      const pos = Rx[r];
      const ljm = Lx[pos];
      const umj = Ux[pos];
      d -= ljm * umj;
      if (ljm === 0 && umj === 0) continue;
      for (let p = pos + 1; p < Lp[m + 1]; p++) {
        const i = Li[p];
        wRow[i] -= ljm * Ux[p];   // U[j,i] -= L[j,m] U[m,i]
        wCol[i] -= Lx[p] * umj;   // L[i,j] -= L[i,m] U[m,j]
      }
    }

    if (!Number.isFinite(d) || d === 0) {
      throw new Error(
        `[${label}] Pivot ${d} at column ${j} (node index ${pj}). A strictly ` +
        `diagonally dominant matrix cannot produce this, so the assembled state ` +
        `is inconsistent.`
      );
    }
    D[j] = d;
    for (let p = Lp[j]; p < Lp[j + 1]; p++) {
      const i = Li[p];
      Ux[p] = wRow[i];
      Lx[p] = wCol[i] / d;
      wRow[i] = 0;
      wCol[i] = 0;
    }
  }

  factor.worstMargin = worstMargin;
  return factor;
}

/**
 * Solve with an LU factorization. `b` is not modified.
 *
 * Returns a FRESH array, exactly as the dense elimination it replaces does.
 * An earlier version returned the factor's own scratch to save the
 * allocation, which forced every caller to copy it defensively - and the copy
 * measured 2.05 us against 2.32 us for all the arithmetic put together, which
 * is to say the saving cost more than it saved. The permutation sweep below
 * has to write somewhere anyway; writing into a new array costs one
 * allocation and no copy.
 */
export function solveLuFactor(factor: LuFactor, b: Float64Array): Float64Array {
  const { symbolic, Lx, Ux, D, y } = factor;
  const { n, perm, Lp, Li } = symbolic;

  for (let j = 0; j < n; j++) y[j] = b[perm[j]];

  // L y = Pb, unit lower triangular
  for (let j = 0; j < n; j++) {
    const yj = y[j];
    if (yj === 0) continue;
    for (let p = Lp[j]; p < Lp[j + 1]; p++) y[Li[p]] -= Lx[p] * yj;
  }

  // U x = y, backwards
  for (let j = n - 1; j >= 0; j--) {
    let sum = y[j];
    for (let p = Lp[j]; p < Lp[j + 1]; p++) sum -= Ux[p] * y[Li[p]];
    y[j] = sum / D[j];
  }

  const x = new Float64Array(n);
  for (let j = 0; j < n; j++) x[perm[j]] = y[j];
  return x;
}

/**
 * One-shot convenience: analyse, factorize and solve a dense SPD matrix.
 *
 * Correct but wasteful - it throws the analysis away, and the analysis is the
 * part meant to be reused across steps. For the real hot path, cache the
 * SpdSymbolic against the network topology and call factorize/solve directly.
 * This exists for tests and for callers whose shape changes every time.
 */
export function solveSpdDense(
  M: Float64Array,
  b: Float64Array,
  n: number,
  label = 'SparseSPD'
): Float64Array {
  const { from, to } = spdPatternFromDense(M, n, 1e-12, label);
  const symbolic = analyzeSpdPattern(n, from, to);
  const factor = factorizeSpdFromDense(symbolic, M, label);
  return solveSpdFactor(factor, b);
}
