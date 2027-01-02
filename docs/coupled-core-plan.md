# Step 2: a core whose parts differ

*Plan. Nothing here is in the simulator yet. `core-physics.md` is what is.*

## What is missing

A core can already be cut into levels and rings for heat and flow (`core-grid.ts`), but
neutrons do not know it. The power shape is fixed when the plant is built, and
reactivity is worked out from averages. So half a core voiding is the whole core half
voided, and rods take the same wherever they are.

## The idea

1. Each cell of the core gets its own cross sections, from `lattice-cell.ts` at that
   cell's fuel temperature, coolant density and so on, and with rods in it or not. They
   are averaged to a few energy groups and kept in a table, as reactivity is now.
2. Diffusion between the cells and the reflector gives the power shape and the
   reactivity together.
3. Each cell keeps its own delayed-neutron precursors. Below prompt critical the solver
   already sets power from the precursors at once (the prompt jump). With cells that
   becomes one linear solve, which gives each its power.
4. Rods have a tip, at a height. The S-shaped worth curve, and a top-to-bottom power tilt,
   come out of it. "Worth is spread evenly over the travel" goes.

A core of one cell stays as it is now. So do designs that state their own coefficients.

## What the prototype found

Homogeneous cores, diffusion in few groups against OpenMC
(`scripts/lattice-benchmarks/regions-prototype/`):

| Core | k, pcm off | Power by level, worst, % of core power | By ring, worst |
|---|---|---|---|
| PWR, top half voided (Monte Carlo good to 85 pcm) | -60 | 0.8 | 2.0 |
| PWR, absorber in the middle, out to half the radius | +255 | 0.6 | 1.7 |
| Pebble bed 9 m high, top 3/8 rodded | +170 | 1.0 | 0.8 |

(8 groups, 8 rings by 24 levels, plus 4 steps of reflector each way.)

- Four groups do for PWRs; graphite-reflected and fast cores want eight.
- The reflector must be averaged over its own spectrum, not the core's, or the ring
  beside it comes out a tenth low.
- The mesh must be finer than the plant's cells, and finest beside a reflector or a rod.
- An RBMK-sized core is not checked yet: the Monte Carlo had not settled.
- One solve takes 15 to 130 ms from a standing start. That is too slow for every stage of
  every step, and has to come down by starting from the last answer.

## Simplifications to agree

- **Above about prompt critical** the shape is the one that belongs to the core's state at
  that moment, and only its size is integrated. A real core's shape lags a little.
- **Rods stand evenly across the core,** all at one height, as now. Single banks later.
- **Round the core everything is alike.** No left-to-right tilt, so no one-sided scram or
  loop.

## Order

1. The solver, with these benchmarks as tests.
2. Cross-section tables by cell; the same core cut up or whole must have the same k.
3. Precursors by cell, power by cell to the fuel.
4. Rods with a tip, then RBMK-style rods with a graphite follower.
5. Xenon by cell. Without it, a large core has neither its slow power swings nor the
   state an RBMK was in at Chernobyl.
