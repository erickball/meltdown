# Reactivity of any core

*How `lattice.ts` decides what a core does to neutrons, how good it is, and what it leaves out.*

## The short version

- A core is described by what is in it: fuel, coolant, moderator, channels,
  reflector, control rods. Each is its own choice. Nothing names a reactor type.
- Its reactivity is worked out from measured cross sections (ENDF/B-VIII.0), with no
  constant fitted to a reactor.
- k is within about 1% of Monte Carlo, or 1.7% for fast cores. One odd mixture is 3.3% off (below). The sign of every void
  and temperature effect compared so far is right.
- It applies to cores given an enrichment or a fuel material, and to pebble beds. Presets
  that state their own coefficients still use those.

## The steps

| Step | File | What it does |
|---|---|---|
| Cross sections | `neutron-data.json`, `neutron-data.ts` | 50 nuclides, 44 energy groups, by temperature and by how much else shares the space |
| One cell | `lattice-cell.ts` | A pin and its water, a pebble and its gas, a channel in its moderator. Follows neutrons from collision to collision |
| The whole core | `core-leakage.ts` | Stirs the cell into one material and lets it leak, with a graphite reflector if there is one |
| The plant's view | `lattice.ts` | Builds the cell from the design, and keeps a table of reactivity that fills in where the plant goes |

Control rods, boron and heavy water are atoms in the cell like anything else. So are
delayed neutrons: their share and the generation time come out with k.

## How good it is

`scripts/check-lattice-cell.ts` compares it with OpenMC on the same cells and the same
nuclear data, and is one of the fast tests. Each Monte Carlo k is good to about 70 pcm,
so a change between two cases is good to about 100.

| | This model, pcm | Monte Carlo, pcm |
|---|---|---|
| PWR cell, k | -0.8% | |
| PWR, coolant almost gone | -42,400 | -43,000 |
| PWR, fuel 600 K hotter | -1,160 | -980 |
| CANDU cell, k | +0.3% | |
| CANDU, channels voided | +1,420 | +1,700 |
| CANDU cooled by light water, voided | +8,000 | +8,900 |
| RBMK cell, k | -0.1% | |
| RBMK fresh, water 0.75 to 0.04 g/cm3 | +390 | +720 |
| RBMK burnt, water 0.50 to 0.04 g/cm3 | +600 | +1,010 |

Known to be off, and why:

- **U-238 captures 3-4% too much in PWR pins, and in an RBMK's once the channels are empty.**
  So voiding channels adds too little: by 15% in a CANDU and 40% in an RBMK. It is in how a
  lump of fuel is taken to shade itself and its neighbours, and is not yet tracked down. It is
  not the cross sections, which agree within 2% with slowing neutrons through uranium and
  hydrogen directly. Nor is it that oxygen may fail to knock a neutron clear of a wide resonance: that
  was worked out too, and matters only at 6.7 eV, by about 1% of the capture there.
- **Fast cores come out up to 1.7% high.** The groups are wide where sodium and iron have
  resonances, and the flux within each is taken as smooth.
- **Low-enriched oxide pins in sodium, with no moderator, come out 3.3% high.** Most of the
  neutrons are then at the middle energies, where the last point is at its worst. Such a
  core is far from critical (k 0.73), and sodium is not yet a coolant in the simulator.
- **Graphite-reflected cores come out 1% low.** A cylinder is treated as the sphere that leaks
  as much.

## What it leaves out

- **Burnup.** Fuel stays as built. Plutonium can be put in from the start, which is what makes an
  RBMK's void effect strongly positive.
- **Where things are.** The core has one temperature and one coolant density. Half a core
  voiding is the whole core half voided.
- **Xenon,** and every other fission product.
- **Gas coolant.** Helium, CO2 and air are taken to do nothing.
- **Expansion** of the core as it heats, which matters in fast reactors.
- **The reflector's own temperature,** unless the design states what it does.

Two parts are choices, not results: how much of the core a bank of control rods fills
(`BANK` in `lattice.ts`), and that rod worth is spread evenly over the rods' travel.

## Using it for a new kind of core

`LatticeParams` already takes channels of pins with tubes round them, in graphite or in
water with its own density, temperature and share of heavy water. The dialog does not
offer these yet. For the CANDU plan (`docs/candu-plan.md` on its own branch) this replaces
phase 1: the separate moderator, the delayed fraction, the generation time, and the void
term, which needs no `b`.

A new coolant needs its atoms in `liquidAtoms`. A new nuclide needs a line in
`scripts/build-neutron-data.py`, which needs NJOY and the ENDF files. The references
need OpenMC (`scripts/lattice-benchmarks/`).
