# Step 2: a core whose parts differ

*Built, but for what is left under Order. `core-physics.md` says what is there and how to use it; this is how it was decided.*

## What was missing

A core could already be cut into levels and rings for heat and flow (`core-grid.ts`), but
neutrons did not know it. The power shape was fixed when the plant was built, and
reactivity was worked out from averages. So half a core voiding was the whole core half
voided, and rods took the same wherever they were.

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
(`scripts/lattice-benchmarks/regions/`). What was built gives the same to within 200 pcm,
on a coarser mesh, and `scripts/test-core-regions.ts` holds it to that:

| Core | k, pcm off | Power by level, worst, % of core power | By ring, worst |
|---|---|---|---|
| PWR, top half voided (Monte Carlo good to 85 pcm) | -60 | 0.8 | 2.0 |
| PWR, absorber in the middle, out to half the radius | +255 | 0.6 | 1.7 |
| Pebble bed 9 m high, top 3/8 rodded | +170 | 1.0 | 0.8 |
| The same bed, all alike | +90 | 0.5 | 0.7 |
| The same bed, steam in the bottom 3/8 | +150 | 0.7 | 0.7 |
| RBMK-sized, 11.8 m across, all alike | +950 | 0.7 | 0.5 |
| RBMK-sized, bottom half voided | +970 | 0.5 | 1.2 |

(8 groups, 8 rings by 24 levels, 16 by 48 for the RBMK-sized, plus 4 steps of reflector each way.)

The RBMK-sized k is off by the same in both, and about 770 (+/- 200) of it is there with no
leakage at all: it is the cross sections of that stirred-up mixture, not the regions.
The mixture is no real RBMK (k is 0.83, with the fuel not in lumps), only the same size.

- Four groups do for PWRs; graphite-reflected and fast cores want eight.
- The reflector must be averaged over its own spectrum, not the core's, or the ring
  beside it comes out a tenth low.
- The mesh must be finer than the plant's cells, and finest beside a reflector or a rod.
- One solve took 15 to 130 ms, and half a second for an RBMK on a fine mesh, too slow for
  every stage of every step. What was built takes about 5: each group is factored by
  itself, and one Krylov space gives both k and the power. It starts from the precursors,
  not from its last answer, so a plant loaded from a save goes on exactly as it was.

## Simplifications, as agreed

- **Within 0.001 of prompt critical, and above,** the shape is the one that belongs to the
  core's state at that moment, and only its size is integrated. A real core's shape lags
  a little.
- **Rods are in banks,** as many as the plant says, each at its own height and spread over
  the rings as it says. Banks may stand among each other.
- **Round the core everything is alike.** No left-to-right tilt, so no one-sided scram or
  loop.

## Order

Done: the solver, with these benchmarks as tests; cross-section tables by cell; precursors
and power by cell; rods with a tip, in banks.

Left:

1. Rods with a graphite follower, or a graphite tip, as an RBMK's.
2. Xenon by cell. Without it, a large core has neither its slow power swings nor the
   state an RBMK was in at Chernobyl.
3. A control for each rod bank. They all follow the one rod position, each over its own
   part of it. (Levels, rings and banks are in the core's dialog.)
