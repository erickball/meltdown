# The OTSG dry-out pressure-tangent failure

**Status:** open. Reproducible from a saved snapshot in seconds.
**Found:** 2026-11-19, in a 66 h Xe-100 DLOFC run.
**Blocks:** any primary-side transient longer than ~66 h, which includes the
30-day release/dose window the Xe-100 work exists to produce.

---

## 1. What happens

A long DLOFC run dies here:

```
[RK45] Simulation unstable: error 1.00e+10 at minimum dt (0.001ms).
Last stage failure: the implicit momentum solve failed:
[PressureSolver] Invalid two-phase tangent for 'hx-1-tube-b2':
  dP/dU   = 0.4665767836825129 Pa/J
  steam dP/dm = -22.946689074088923 Pa/kg      <-- NEGATIVE, this is the refusal
  gas   dP/dm =  33.78069005448304 Pa/kg
  C    = 20920.19659751992 J/K
  cv2  = 54676.359541243735 J/kg-K
  N    = -569825.9424280563 J/kg
  h    =  569774.8768216826 J/kg
  dPsat/dT = 9400.637352251855 Pa/K
  v_fg = 0.5585620874586601 m3/kg
  m    = 0.31016659135404967 kg
  n    = 199.1968816696804 mol
  T    = 409.6000408443363 K
  x    = 0.9999975793395586
  phase = two-phase
- heating a saturated node, or adding its own fluid to it, must raise its pressure
```

The guard is correct and should stay. `steam dP/dm` is the pressure rise from
adding a kilogram of the node's own fluid at constant volume. It cannot be
negative. The solver refusing to continue is the right behaviour; the question
is why the number came out negative.

Before it fails outright it degrades for hours. Solver step rejections over
the run climb from 397 to **137,423**, and **88,578 of those arrive in the
last 29,000 s of plant time** — so the same ill-conditioning silently halves
throughput long before it throws.

## 2. Reproduction

```
runs/dlofc-long/snaps/before-error.json
```

`probe-record.ts` saves the last state before a throw. Load it with any probe
that reads snapshots:

```
npx tsx scripts/probe-record.ts src/presets/xe100-dlofc.json runs/scratch \
    --from runs/dlofc-long/snaps/before-error.json --for 60 --every 1
```

That fails in seconds rather than 7.5 hours of wall clock. If the snapshot has
been cleaned up, regenerate the chain (each step resumes from the last):

```
npx tsx scripts/probe-record.ts src/presets/xe100-dlofc.json runs/a --slow --for 72000  --snap-every 3600
npx tsx scripts/probe-record.ts src/presets/xe100-dlofc.json runs/b --slow --until 360000 \
    --from runs/a/snaps/t68400.json --snap-every 14400
```

## 3. The arithmetic, and where it goes wrong

`src/simulation/operators/pressure-solver.ts`, the two-phase tangent (search
`Invalid two-phase tangent`):

```ts
const v_fg = v_g - v_f, u_fg = u_g - u_f;
const cv2  = du - u_fg * dv / v_fg;
const N    = v_f * u_fg / v_fg - u_f;
const C    = m * cv2 + CvGas;
const h    = this.bulkEnthalpy(node);
const steamPerKg = (dPsat * (N + h)) / C;
```

`N + h` is the physically meaningful group: `N` is a saturation-property
combination and `h` is the specific enthalpy of what is being added. Adding
the node's own fluid must raise the pressure, so `N + h` must be positive.

At the failure:

```
N = -569825.94
h = +569774.88
--------------------
N + h = -51.07 J/kg
```

Two quantities of order 5.7e5 cancelling to 51. **About four significant
figures are destroyed**, and the surviving sign is the wrong one. Even if the
sign were right, the magnitude would be meaningless.

Sanity-checking the terms at T = 409.6 K (p_sat ~ 3.2 bar), the values are
self-consistent for *water*:

- `v_f ~ 0.00107`, `v_g ~ 0.560`, so `v_fg ~ 0.5586` — matches.
- `u_f ~ 5.735e5`, `u_g ~ 2.548e6`, so `u_fg ~ 1.975e6`.
- `N = v_f*u_fg/v_fg - u_f ~ 3792 - 573500 = -5.697e5` — matches. `N` is
  dominated by `-u_f`.

So `N ~ -u_f`, and `N + h` is really `h - u_f`. For that to be positive and
well conditioned, `h` must be the enthalpy of the **water** in the node. At
`x ~ 1` that is `h_g ~ u_g + P*v_g ~ 2.73e6 J/kg`, which would give
`N + h ~ +2.16e6` — large, positive, perfectly conditioned.

Instead `h` came out at 5.70e5, i.e. *approximately `u_f`*, which is what
makes the cancellation happen.

### Why `h` is small

```ts
private bulkEnthalpy(node: FlowNode): number {
  const m_tot = node.fluid.mass + (node.fluid.ncg ? ncgTotalMass(node.fluid.ncg) : 0);
  return (node.fluid.internalEnergy + node.fluid.pressure * node.volume) / m_tot;
}
```

`m_tot` includes the non-condensable mass. At the failure the node holds
**0.31 kg of water and 199.4 mol of non-condensable gas** — of order 5–6 kg
if that is air, i.e. the denominator is ~20x the water mass and
NCG-dominated. So `bulkEnthalpy` returns a *mixture* enthalpy per kg of
everything present, roughly 20x smaller than the steam's own enthalpy.

That value is then added to `N`, which is built purely from **water
saturation properties**. The two are not the same per-kilogram basis. The
formula wants "the enthalpy of a kilogram of the fluid being added"; it is
being handed "the enthalpy of the node's contents averaged over water plus
gas". When NCG mass is negligible these coincide. Here it is dominant, and
they do not.

## 4. How the node got there

From the recorded run (`probe-record-query.ts runs/dlofc-long cols 'hx-1-tube-b2\.'`):

| | start (t = 68400 s) | end (t = 238777 s) | range |
|---|---|---|---|
| `m` (kg) | 2278.28 | **0.310698** | min 0.31, max 3966 |
| `P` (Pa) | 5.80e6 | 1.606e5 | min 1.366e5 |
| `T` (K) | 546.53 | 409.63 | — |
| `x` | 0.0218 | 1.00000 | max **1.00002** |
| `mol` (NCG) | **0.00000** | **199.394** | — |

Three things worth separating:

1. **The bundle really does dry out.** 2278 kg to 0.31 kg over 47 h while its
   pressure falls 58 bar to 1.6 bar. That is a 99.99 % inventory loss. Whether
   it *should* is question (a) below.
2. **Non-condensable gas accumulates in a secondary that starts with none.**
   0 to 199 mol. The secondary side is closed in this scenario — there is no
   tube rupture — so this needs explaining on its own, and it may be the whole
   bug rather than a consequence of it.
3. **Quality exceeds 1** (`max 1.00002`) while the node is still labelled
   `two-phase`. CLAUDE.md is explicit that phase must be decided purely by
   whether the `(u, v)` pair lies inside the saturation dome, with no
   thresholds. A quality above 1 means the point has left the dome but the
   two-phase branch is still being taken.

## 5. Open questions, in the order worth asking

**(a) Where do the 199 mol of non-condensable come from?** The secondary is
closed here. Candidates: the condenser (which holds air at ~0.07 bar) back-
feeding through the feed train once SG pressure falls; an initial-condition
seed somewhere in the loop; or a transport-operator path that moves NCG
against the pressure gradient. Note the tube pressure never goes below
1.37 bar, so simple in-leakage by pressure difference does **not** explain it.
If NCG should not be there at all, fixing that removes the trigger — but not
the latent fragility in (c).

**(b) Should the bundle drain to 0.31 kg?** With the governor shut, no
feedwater and the MSIVs open, the secondary is one condensing volume and
inventory redistributes toward the low points. Elsewhere in the same run
`hx-1-tube.m` *rises* (2282 to 2320 kg) while bundle 2 empties. Two nominally
identical bundles diverging that far apart deserves a look; they track each
other exactly earlier in the run.

**(c) Should the tangent be written so it cannot cancel?** Independent of
(a) and (b), `steamPerKg = dPsat * (N + h) / C` with `N ~ -u_f` is a
subtraction of nearly equal large numbers whenever `h ~ u_f`. That is a
latent numerical fragility, not specific to this scenario.

## 6. Candidate solutions

Roughly in order of how well each addresses cause rather than symptom. These
are **candidates**, not a decision — (1) and (2) are near-certainly right and
independent of each other; the rest depend on the answers above.

### 1. Give the tangent the right per-kilogram basis

The formula wants the enthalpy of the **fluid being added**, which for a
saturated node is the water's own enthalpy, not a water+gas mixture average.
Pass `(U_water + P*V_water) / m_water` — or, more directly, the saturated
enthalpy at the node's quality, `h_f + x*(h_g - h_f)`.

This is a correctness fix, not a robustness patch: the current expression
mixes two different per-kilogram bases, and that is wrong even when it does
not blow up. It also *fixes the conditioning as a side effect*, because
`N + h` becomes `h_water - u_f ~ x*u_fg + P*v`, which is large and positive
for any `x` bounded away from 0.

Careful: `bulkEnthalpy` has other callers (the energy-compliance closure near
line 880, and `hB[]` near 1413) where a mixture-average basis may be the
intended quantity. Do not change it in place without checking each; add a
separate water-basis helper.

### 2. Rewrite `N + h` in cancellation-free form

Substitute `N = v_f*u_fg/v_fg - u_f` and expand symbolically so the `u_f`
terms cancel *algebraically* rather than numerically. With the water-basis
`h = u_f + x*u_fg + P*v`:

```
N + h = v_f*u_fg/v_fg + x*u_fg + P*v
```

Every term is positive. No large cancellation, no precision loss, and the
positivity the guard checks becomes structural rather than something to hope
for. This is worth doing even after (1), because it makes the sign
guaranteed by construction instead of empirically.

### 3. Fix the phase classification at the dome edge

`x = 1.00002` with `phase = 'two-phase'` is the dome test and the quality
disagreeing. Per CLAUDE.md the `(u, v)` dome test is the only valid
classifier, so find why the labelled phase and the computed quality
disagree — the two should be derived from the same test. Do **not** clamp `x`
to 1; that is explicitly ruled out, and it would hide whichever of the two is
wrong.

### 4. Settle the non-condensable question

If (a) shows NCG should not reach the tube side, fix that path. That removes
the trigger for this particular failure, and is worth doing on its own merits
because non-condensables in an OTSG change its heat transfer substantially —
but on its own it leaves (1), (2) and (3) latent.

### 5. Deliberately NOT recommended

- **Clamping `steamPerKg` to a positive floor.** Hides the defect, and the
  project's anti-robustness principle rules it out explicitly.
- **A minimum-mass floor on the node.** Same objection, and it would make the
  dry-out unphysical rather than wrong-but-visible.
- **Special-casing `x > 1 - eps`.** A threshold at the dome boundary, which is
  exactly what CLAUDE.md's water-properties section forbids.

## 7. How to know it is fixed

1. The snapshot in §2 runs on past `t = 238777 s` without the throw.
2. The step-rejection rate stays flat instead of ramping — compare against
   397 rejections in the first hour of `runs/dlofc-long/progress.log`.
3. A DLOFC reaches 700 h, which is the reference dataset's full span and the
   point of the exercise.
4. `npm test` passes; `scripts/test-slow-mode.ts` and the OTSG tests in
   `src/simulation/test-suite.ts` are the ones most likely to notice a change
   to the tangent.

## 8. Context an agent new to this needs

- `docs/otsg-moving-boundary-design.md` — the OTSG tube-side model.
- `docs/semi-implicit-flow-solver-plan.md` — what the pressure tangent is for.
  The tangent linearises each node's `P(U, m)` so the implicit momentum solve
  can price flows; it is evaluated per node per stage and cached on
  `(m, U, T, x, n, P, V)`.
- `CLAUDE.md`, the **WATER PROPERTIES NOTES** section — the rules about phase
  determination and about never adding fallback assumptions. They constrain
  the solution space here more than anything else in this document.
- `scripts/probe-record.ts` / `probe-record-query.ts` — record once, then
  question the recording. Do not re-run with added print statements; the
  recording already carries every node, every flow, every valve, every event
  and resumable snapshots.
