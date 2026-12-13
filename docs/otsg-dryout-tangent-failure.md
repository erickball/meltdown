# The OTSG dry-out pressure-tangent failure

> **REVISION 2026-11-19, after attempting the fixes below.** Sections 5–6 as
> first written got the diagnosis partly wrong. Read §9 FIRST; it supersedes
> candidate solutions 1 and 2, and it changes what the bug is. The rest is
> kept because the measurements and the reproduction are still correct.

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

---

## 9. What actually turned out to be wrong (2026-11-19)

Three things were learned by trying the fixes. Two contradict §6.

### 9.1 Candidate 1 was wrong: `h` MUST be the bulk enthalpy

§6.1 proposed passing a water-basis enthalpy. That would have broken the
solve. The derivation comment above `twoPhaseTangent` is explicit:

> its energy book bills every arriving kilogram at the node's own bulk
> enthalpy h. Expanding δP = (dP/dm)·Δm + β·ΔU with that book gives
> 1/(c·dt) = (dP/dm)_U + h·β: the response to SAME-FLUID injection

So `h` is not "the enthalpy of the fluid being added" as a free physical
choice — it is the price the closure's energy book uses, and the pressure
response must be the derivative of *that* book or the two disagree. The same
`bulkEnthalpy` feeds the energy-compliance closure and the `hB[]` weights.
Changing it in the tangent alone makes the solve inconsistent with itself.

**Do not do candidate 1.**

### 9.2 Candidate 2 is right but was not the cause

`N + h` is now computed cancellation-free:

```
N + h = v_f*u_fg/v_fg - u_f*(m_gas/m_tot) + (m*x*u_fg + U_gas + P*V)/m_tot
```

A genuine improvement, and in. But it did **not** change the outcome, and the
reason matters: four decimal digits lost out of sixteen still leaves twelve,
so `N + h = -77.06 J/kg` was already accurate to ~1e-10 relative. **The
negative value is physical, not numerical.** §3 was right about the mechanism
and wrong about the consequence.

### 9.3 The guard was too narrow, and relaxing it exposed the real bug

`steamPerKg` and `cushionPerKg` are a split of ONE quantity by which phase
carries the pressure, and the compliance loop already adds them as
stiffnesses:

```ts
c[i] = (rho * V) / (K * dt);                         // steam share
c[i] = 1 / (1 / c[i] + cushion.perKgWater * dt);     // + gas share
// so 1/(c*dt) = steamPerKg + cushionPerKg
```

Only the SUM has to be positive. The guards now check that — the tangent on
the sum, and the compliance loop on the combined `c[i]` after the cushion goes
in, with `K` itself allowed to be negative. The dome-edge blend zone still
demands a positive `K`, because there the liquid carries the response and a
geometric mean needs both ends positive.

That is the right requirement, and the state still fails it:

```
steam dP/dm      = -34.61 Pa/kg
gas   dP/dm      = +33.35 Pa/kg
same-fluid dP/dm =  -1.258 Pa/kg     <-- genuinely negative
gas mass fraction =  0.9440
```

### 9.4 So what is the bug

**The "arrivals billed at bulk enthalpy" convention stops being meaningful
when a node's mass is almost all non-condensable.**

Work the state physically. The node holds 0.31 kg of saturated steam
(`x ~ 1`) and 199 mol of gas — 94 % of its mass — in 4.59 m³ at 409.6 K and
1.6 bar. Its bulk enthalpy is 5.70e5 J/kg; saturated steam there is
2.73e6 J/kg. So "a kilogram of the node's own fluid at its own enthalpy" is a
kilogram of water carrying about a fifth of the energy saturated steam has —
effectively cold liquid. Inject that: it cannot vaporise for want of energy,
it occupies negligible volume, and it absorbs heat from 5.8 kg of gas.
Cooling the gas drops its partial pressure by more than the displacement
raises it.

**A pressure drop is the correct answer to that injection.** The premise that
same-fluid injection must raise pressure is what fails, and it fails because
"same fluid at bulk enthalpy" is a fiction for a node that is 94 % gas: the
convention silently turns an addition of water into an addition of *cold*
water.

### 9.5 Revised candidate solutions

**(A) Find out why 199 mol of non-condensable is in a closed secondary.**
Now the critical path, and it was question (a) all along. If the gas should
not be there, the node never reaches a state where the convention breaks and
nothing in the solver needs to change. Nothing else should be attempted
first, because every other fix is shaped by whether this state is legitimate.

**(B) Bill arrivals per species rather than at a blended bulk enthalpy.**
The principled fix if NCG-dominated nodes are legitimate: water priced at the
water's enthalpy, gas at the gas's, with the pressure response the matching
derivative. A structural change to the closure's energy book and its `φ`
weighting, and it has to land in the pressure solver and the advection
operator together or they will disagree. Large; scope it rather than attempt
it incrementally.

**(C) Leave the guard as it now stands and treat the throw as correct.** The
solver is refusing a state its closure cannot price, loudly, with the numbers
needed to see why. Per the anti-robustness principle that is a defensible
resting place — but it caps long DLOFC runs at ~66 h, so it is only
acceptable while (A) is open.

### 9.6 What is already committed

- `N + h` cancellation-free (9.2).
- Guards on the physically required quantity rather than a component: the
  same-fluid sum in `twoPhaseTangent`, the combined compliance in the solve
  loop, `beta > 0` which was previously only checked for finiteness, and a
  specific error for a non-positive `K` inside the dome-edge blend.
- Error messages reporting the sum, the gas mass fraction and both forms of
  `N + h`, so the next person sees the mechanism in the message.

`npm test` passes with all of it. None of it fixes the run; all of it makes
the failure legible and the guards correct.

**UPDATE:** (B) from §9.5 was then implemented (commit `555b8b2`) and the
snapshot runs past the failure. See §11.

---

## 10. Where the non-condensable came from — a spurious feedwater LOCA

Answered 2026-11-19 by querying the recordings. **The NCG is four steps
downstream of the real bug, and the condenser hypothesis in §5(a) was wrong:
`condenser-1.mol` is exactly 0.00000 for the entire run.** So is every other
secondary node for the first 20 h.

The chain, all from `runs/dlofc-long`:

**1. The isolated feedwater line goes water-solid.** With the governor shut
and no feed flow, the cooling steam line condenses and the condensate
collects in the low points. `val-fwiv-1` (0.205 m³) fills from ~178 kg to
**202.3 kg**, i.e. 987 kg/m³.

**2. Liquid is incompressible, so the EOS returns 1151 bar.** The model's own
sanity check fires — `[FluidState] Invalid pressure in val-fwiv-1:
115156328 Pa, mass=202.3 kg, vol=0.205 m³, ρ=986.9 kg/m³` — and deliberately
does not clamp it.

**3. Both feedwater isolation valves rupture**, at t = 233184.654 s (64.8 h):

```
sim component-burst: LOCA: Feedwater Isolation Valve 1 ruptured at 0.7m
    elevation at 1150.0 bar differential (burst threshold: 695.6 bar)
sim component-burst: LOCA: Feedwater Isolation Valve 2 ruptured at 0.7m
    elevation at 1150.0 bar differential (burst threshold: 586.8 bar)
```

Their declared `pressureRating` is 250 bar.

**4. 151 and 104 kg/s blow into the SG building.** `bui-sg` goes vapour →
two-phase and picks up 360 kg.

**5. Both SG tube bundles empty in one output interval**, 3009.80 kg →
5.31 kg, and the OTSG ledger diverges from the node totals: *"the partition
needs more than 220 bar to pack while the totals read two-phase at 17.0 bar:
7.9 kg carrying 6012 kJ/kg in 4.59 m3 with an economizer claim of 0 kg."*

**6. Building air flows back into the open, depressurised secondary.** That
is the 199 mol. `bui-sg` holds 313,000–434,000 mol of air, the secondary is
now connected to it through two ruptured valves, and the tube side has fallen
to ~1.6 bar. Nothing exotic: an open path and a pressure gradient.

**7. The near-empty, gas-dominated, saturated tube node** is then exactly the
state that broke the pressure tangent in §1.

### 10.1 Which part of that is the bug

Two separable questions, and they want different owners.

**(a) Should an isolated feedwater line overpressure like this? Possibly
yes.** A water-solid line with no relief path, being heated, really does go
to enormous pressure — it is why real plants fit thermal relief valves on
isolable liquid sections. Our model has none on this line. So the burst may
be a true finding about the plant *as modelled*, and the fix is a design
question: does the Xe-100 feed line have thermal relief, and where?

**(b) A liquid-solid node should not accept a 12 % over-fill in a step.**
This one looks like a genuine numerical defect. Water at 1151 bar is only a
few percent denser than at 1 bar, so going 178 → 202 kg in a fixed 0.205 m³
means the compliance let mass keep arriving long past the point where the
node should have become effectively rigid. The pressure then sailed past the
model's own 500 bar plausibility threshold before anything stopped it.

Note the solver already has machinery for precisely this shape of problem,
and it does not reach this node. The gas-cushion secant exists because *"a
flooded 0.48 m3 pump casing with half a litre of air left under its top
nozzle was admitted, in one step, enough water to collapse the pocket and
compress the liquid behind it - trial pressures of 60-700 bar, 13 % of its
steps rejected."* That is the same failure with a gas pocket; `val-fwiv-1`
has no gas at all, so it takes the pure-liquid path instead.

**Even if (a) is physical, (b) makes the burst's magnitude arbitrary** — the
pressure at which it ruptures is set by how far the solver let the node
over-fill, not by the plant. So (b) should be understood before (a) is
treated as a design finding.

### 10.3 The over-fill: a check valve makes the trap, dome-edge chatter fills it

**The check valve is doing its job.** `val-fwcv-1` is `valveType: 'check'`
and sits immediately upstream of `pipe-fw-1`, which feeds `val-fwiv-1/2`,
which feed the SG tube bottoms. So everything downstream of it is a genuine
liquid-filled dead leg: condensate draining out of the cooling tubes collects
there and the check valve denies it the only way out. That is correct
behaviour, and real plants fit thermal relief on such a leg for exactly this
reason. What the check valve does NOT do is admit the over-fill.

**And there is no physical driver either.** Over the window that ends in the
rupture, with the EOS secant on:

| | t = 227341 | t = 234987 |
|---|---|---|
| `val-fwiv-1.T` | 426.70 K | **423.80 K** (falling) |
| `pipe-fw-1.T` | 343.86 K | **339.11 K** (falling) |
| `val-fwiv-1.m` | 187.300 kg | 187.873 kg (**+0.3 %**) |

The leg is **cooling**, not heating, and its mass is essentially flat. So
neither thermal expansion nor continued filling explains the pressure. Yet
`val-fwiv-1.P` spikes to 9.3 bar, back to 4.9, up to 5.9, and finally to
841 bar.

**The mechanism is chatter across the saturated-liquid line.** At the moment
of rupture the repeat counters read:

```
56x phase val-fwiv# two-phase -> liquid
54x phase val-fwiv# liquid -> two-phase
32x flow flow-pipe-fw#-val-fwiv# reverses
 2x slow jump # s limited by jump ceiling
```

The node is sitting exactly ON the dome edge and crossing it 110 times. Its
bulk modulus differs by **six to eight orders of magnitude** across that line
— `K_liquid ~ 2.2 GPa` against a low-quality two-phase `K ~ 100 Pa`. So each
excursion to two-phase prices the node soft and it accepts mass; each return
to liquid prices it rigid and the mass it just took reads as an enormous
pressure. A 0.3 % mass error against 2.2 GPa is ~700 bar, which is the whole
observed spike.

`getEffectiveBulkModulus` has a blend zone for precisely this
(`BLEND_DISTANCE = 10` mL/kg, chosen to be *"wide enough that a node can't
cross it in one timestep's worth of mass flow"*). It is evidently not wide
enough here, or the chatter is driven by the flow reversals rather than by
accumulated mass.

So this is the hammer-like transient it looks like, and the fix is the
numerical smoothing the blend was meant to provide, not a change to the check
valve or to the burst logic. Two things worth measuring before choosing:
whether the chatter is mass-driven (blend too narrow) or flow-reversal-driven
(the 32 reversals on the inlet connection), and whether slow-mode jumps make
it worse — the two surviving spikes sit next to jump records.

### 10.2 What this says about the earlier work

- The tangent failure (§1–§9) is a **symptom three steps down**. Fixing it
  was still worth doing — the guards were genuinely checking the wrong
  quantity, and the basis mismatch in §9.4 was real — but it was never going
  to make a DLOFC reach 700 h on its own.
- `scripts/probe-record.ts` is what made this findable. The chain was
  recovered entirely from recordings already on disk: no re-runs, no added
  print statements, and the decisive evidence was an `events.log` line
  800 s wide in a 66 h run.

---

## 11. The same guard bug, one function away: `gasCushion` (2026-12-13)

**Status: fixed.** Found in an Xe-100 SGTR, reported from the browser.

§9.3 established the rule: `steamPerKg` and `cushionPerKg` are a split of ONE
quantity by which phase carries the pressure, and only their SUM has to be
positive. That was applied to `twoPhaseTangent`. It was **not** applied to
`gasCushion`, 150 lines further down, which kept demanding its own share be
non-negative:

```ts
const perKgWater = blend * tangent.cushionPerKg;
if (!(perKgWater >= 0) || ...) throw
```

So a run died there instead:

```
[PressureSolver] Invalid gas cushion for 'val-msiv-2':
  dP/dm_w = -1.8196011026766844e-11 Pa/kg    <-- the refusal
  dP/dn   =  20358.847055216924 Pa/mol
  V_gas = 0.2549432145227337 m3,  V_liq = 5.678547726628569e-5 m3
  n = 8.224099613865353e-13 mol,  T = 624.2558040129718 K
```

### 11.1 The sign is structural, not round-off

A picomole of gas invites the reading "this is noise around zero". It is not.
Reconstructing the tangent at that state gives the node 29.70 kg of water at
`x = 0.998911`, and:

| | value |
|---|---|
| `dv_f/dT` | `+1.2743e-5` m³/kg-K (liquid expands) |
| `dv_g/dT` | `-1.8856e-4` m³/kg-K (vapour contracts) |
| `dv/dT` at `x = 0.9989` | `-1.8834e-4` m³/kg-K |
| `a_T = dV_free/dT` | **`+1.4343e-3` m³/K** |
| `steamPerKg` | `+4.959629e+5` Pa/kg |
| `cushionPerKg` | `-1.819597e-11` Pa/kg |
| **sum** | **`+4.959629e+5` Pa/kg** |

`cushionPerKg` scales **linearly with `n`** — `-2.2e-12` Pa/kg at 1e-13 mol,
`-2.5e+3` Pa/kg at 100 mol — so it is a real term with a real sign, just
evaluated at a tiny inventory.

The mechanism: over a nearly-dry node, heating **grows** the free volume
(`a_T > 0`), because at high quality the vapour's specific volume contracts
with temperature an order of magnitude faster than the liquid's expands. A
growing gas space means the gas partial pressure **falls** with temperature
(`gasPerK < 0`), so the cushion's share of same-fluid injection is negative.
That is the ordinary condition of any nearly-dry node, not an edge case.

The refused term was **16 orders of magnitude below the answer it was part
of**, on a node whose pressure response is as healthy as it gets.

### 11.2 The fix

Require only finiteness in `gasCushion`; the positivity requirement already
lives downstream on the combined compliance (the `answers mass with a
pressure DROP` throw), which is exactly `steamPerKg + cushionPerKg`:

```ts
c[i] = 1 / (1 / c[i] + cushion.perKgWater * dt);   // so 1/(c*dt) = the sum
if (!isFinite(c[i]) || c[i] <= 0) throw            // <-- the real requirement
```

Regression test: `scripts/test-gas-cushion-tangent.ts`, which reproduces the
state above through the real solver (matching the reported numbers to six
figures), sweeps the gas inventory over the range the share scales across, and
keeps a wet node — where `a_T < 0` and the share is positive — as a control.

### 11.3 The lesson worth generalising

Both halves of this bug were "a guard on a component of a quantity rather than
on the quantity". When a split is introduced for bookkeeping, the positivity
argument belongs to the total; writing it on a part looks like defensive
programming and is actually a wrong physical claim. Worth grepping for the
pattern whenever a tangent is split by phase.

### 11.4 Note on where these fixes live

The §9.6 guard work was committed to `xenergy` only — this document reached
`master` saying it was "already committed" while master's `twoPhaseTangent`
still carried the old `steamPerKg > 0` guard. The §11 fix is on `master`.

**Resolved 2026-12-13: §9.6 is now ported to `master`.** Why it was stranded,
since the mechanism is worth not repeating: `efc7e72` bundled the generic
solver fix with provenance-note edits to all five `xe100*.json` presets and
`gen-xe100.ts` (pinning drawing 9192 from `UNPINNED` to `R3` — no numbers
changed, but it cites controlled document revisions, so it belongs on
`xenergy`). That made the commit uncherry-pickable as a unit. A later session
replayed the three doc-only commits of that day onto `master` by hand
(`0fef539`, `15ed9aa`, `8db8b3c`) and the one commit that touched code could
not come with them. Every other stranded-looking solver commit of the period
— `555b8b2`, `e669ea3`, `7823d7b` — does have a `master` twin (`c3f9b24`,
`66642ed`, `21e6282`); `efc7e72` was the only mixed one, and the only one
that failed to land. **Split mixed commits at commit time; by merge time the
option is gone.**

Two notes on the port itself:

- `efc7e72`'s mixture-basis `N + h` (the §9.2 form, with `mGas/mTot`) was
  **not** taken, because `c3f9b24` later replaced it on both branches with the
  water-basis form `v_f*u_fg/v_fg + x*u_fg + P*V/m`. Only the guards were
  ported. With the water basis in place every term of `N + h` is positive, so
  `steamPerKg` is now structurally positive and the old narrow guard was no
  longer a live hazard on `master` — the port's value is that it guards the
  correct quantity, adds `beta > 0` (previously checked only for finiteness),
  relaxes `K > 0` outside the blend zone, and adds the dome-edge `K` error.
- It also brings the **combined-compliance check** (`answers mass with a
  pressure DROP`), which `master` did not have. That matters, because §11's
  fix removed `gasCushion`'s own positivity requirement on the grounds that
  this downstream check covers it — true on `xenergy`, and only true on
  `master` as of this port. See §11.5.

### 11.5 A gap the §11 fix briefly opened on `master`

Recorded because it is the same error as §11.4's, made again while fixing it.

§11.2 removed `gasCushion`'s `perKgWater >= 0` requirement, reasoning that the
positivity check lives downstream on the combined compliance. That reasoning
was verified against the code in front of it — which was `xenergy`'s. The
`answers mass with a pressure DROP` throw was part of the stranded `efc7e72`
and **was not on `master`**. So between the §11 fix and this port, `master`
required `K > 0` (its own older guard) but had no check on the combined `c[i]`
after the cushion was added: a sufficiently negative cushion share could drive
the compliance non-positive and break the solve's SPD assumption silently
rather than loudly.

Narrow in practice — it needs a cushion share large enough to overcome the
steam share, which §11.1 shows is rare — but it is the anti-robustness
principle failing in the direction that principle exists to prevent. The port
closes it.

The transferable part: "a downstream check already covers this" is a claim
about a specific branch's code, not about the physics. On a repo with a
one-way merge door it has to be checked on the branch the change is landing
on, not the one the bug was found on.
