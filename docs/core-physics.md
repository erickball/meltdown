# Reactivity of any core

*How `lattice.ts` decides what a core does to neutrons, how good it is, and what it leaves out.*

## The short version

- A core is described by what is in it: fuel, coolant, moderator, channels,
  reflector, control rods. Each is its own choice. Nothing names a reactor type.
- Its reactivity is worked out from measured cross sections (ENDF/B-VIII.0), with no
  constant fitted to a reactor.
- k is within about 1.1% of Monte Carlo, or 1.5% for fast cores. One odd mixture is 2.5% off (below). The sign of every void
  and temperature effect compared so far is right.
- It applies to cores given an enrichment or a fuel material, and to pebble beds. Presets
  that state their own coefficients still use those.

## The steps

| Step | File | What it does |
|---|---|---|
| Cross sections | `neutron-data.json`, `neutron-data.ts` | 50 nuclides, 51 energy groups, by temperature and by how much else shares the space |
| One cell | `lattice-cell.ts` | A pin and its water, a pebble and its gas, a channel in its moderator. Follows neutrons from collision to collision |
| The whole core | `core-leakage.ts`, `cylinderK` in `core-regions.ts` | Stirs the cell into one material and lets it leak, into whatever stands round it: diffusion in a few groups, over its height and radius |
| A core in parts | `core-regions.ts`, `operators/region-neutronics.ts` | Diffusion in 8 groups between the levels and rings of a core that is cut into them |
| The plant's view | `lattice.ts` | Builds the cell from the design, and keeps a table of reactivity that fills in where the plant goes |

Control rods, boron and heavy water are atoms in the cell like anything else. So are
delayed neutrons: their share and the generation time come out with k.

## The fuel

`fuel-makeup.ts` says what the fuel is made of. Each of these is its own choice, in any mixture:

- **Uranium** at any enrichment, from what is left over (0.25%) to weapons grade (93%)
- **Plutonium**, a share of the heavy metal, out of spent fuel (60% Pu-239) or for weapons (94%)
- **U-233** and **thorium**, each a share of the heavy metal
- **Oxide or metal**

The rest of the plant follows from the same mixture: the fuel's density and mass, its delayed
neutrons, and the neutrons it gives off by itself (fissions of its own, and alpha particles on
oxygen), which for plutonium are thousands of times uranium's.

Its heat properties (`solid-properties.ts`) come from what was measured of uranium, plutonium and
thorium by themselves, and are mixed like this:

- **Heat capacity:** by weight.
- **Conductivity:** each resists in proportion to its atoms, plus an extra for unlike atoms side by
  side. The extra is fitted to measured thoria-urania (to 16%), mixed oxide (10%) and U-10Pu (14%).
  Thorium with plutonium was not measured, and is taken to be like thorium with uranium (oxide) or
  plutonium with uranium (metal).
- **Melting:** where the mixture begins to melt, off published fits and phase diagrams. Rods of any
  oxide are taken to come apart 320 K below that, as they do with UO2, because molten cladding
  dissolves it. That is only known for UO2.

| Melts at, K | Oxide (rods come apart) | Metal |
|---|---|---|
| Uranium | 2800 | 1405 |
| with 20% plutonium | 2695 | 1192 |
| Plutonium | 2333 | 913 |
| Half thorium, half uranium | 3040 | 1363 |
| Thorium | 3320 | 2023 |

Once oxide fuel has run down into a pool, the pool holds and conducts heat as UO2 with cladding,
whatever it was, but freezes where the fuel melted.

Still uranium's, whatever the fuel is: decay heat, and which fission products there are. U-234, Pu-238 and Am-241 are left out.

## How good it is

`scripts/check-lattice-cell.ts` compares it with OpenMC on the same cells and the same
nuclear data, and is one of the fast tests. Each Monte Carlo k is good to about 70 pcm,
so a change between two cases is good to about 100.

| | This model, pcm | Monte Carlo, pcm |
|---|---|---|
| PWR cell, k | -0.6% | |
| PWR, coolant almost gone | -42,500 | -43,000 |
| PWR, fuel 600 K hotter | -1,140 | -980 |
| CANDU cell, k | +0.3% | |
| CANDU, channels voided | +1,440 | +1,560 |
| CANDU cooled by light water, voided | +8,000 | +8,900 |
| RBMK cell, k | +0.1% | |
| RBMK fresh, water 0.75 to 0.04 g/cm3 | +490 | +780 |
| RBMK burnt, water 0.50 to 0.04 g/cm3 | +780 | +1,010 |
| PWR cell on 93% uranium oxide, k | -0.2% | |
| PWR cell on 93% uranium oxide, coolant almost gone | +7,310 | +7,120 |
| PWR cell on reactor-grade MOX, coolant almost gone | -14,800 | -16,400 |
| 93% uranium in graphite, a rocket's core, k | -0.4% | |

Known to be off, and why:

- **Voiding channels adds too little:** by 7% in a CANDU, 23% in a burnt RBMK, 38% in a fresh
  one. Three things make up most of it, each measured against Monte Carlo group by group. Pins
  in a cluster are taken to stand at random, which puts 13-17% too much fast flux in the fuel.
  U-238 takes about 3% too much at its 6.7 eV resonance once the channels are empty. And
  plutonium takes too little of the slow neutrons, more so dry than wet.
  Following neutrons between the pins' real places, and solving the flux within each resonance,
  put the first two right, but left the void effect further off (the errors had been
  cancelling) and took ten times as long. So neither is in.
- **Heavy atoms hardly help a neutron past a wide resonance,** and the model allows for it. Off
  zirconium at 6.7 eV only a tenth of collisions do. The shares (`clearing` in
  `neutron-data.json`) are worked out from U-238's own resonances and are used for every
  nuclide's.
- **Fast cores come out up to 1.5% high.** The groups are wide where sodium and iron have
  resonances, and the flux within each is taken as smooth.
- **Low-enriched oxide pins in sodium, with no moderator, come out 2.5% high.** Most of the
  neutrons are then at the middle energies, where the last point is at its worst. Such a
  core is far from critical (k 0.75), and sodium is not yet a coolant in the simulator.
- **A bare fast core comes out low,** by 2.5% for one of 300 MW (against
  Monte Carlo on the same 51 groups), as diffusion is at its worst at an
  edge with nothing beyond it. With 10 cm of lead round it or more, within 0.5%.
- **MOX with plutonium out of spent fuel comes out 1.2% low, and heating it takes away a quarter
  too much.** Pu-240 takes 13% too much at its 1 eV resonance, and Pu-239 2% too little of the slow
  neutrons. Weapons plutonium has little Pu-240 and is 0.7% low; all-plutonium oxide is right to 0.2%.
- **A bare ball of metal comes out 3-5% low.** It is a few centimetres across, a couple of steps for
  a neutron, and the leakage is worked out as if neutrons spread like heat. That wants a core many
  steps across, as anything with a moderator is.

## What it leaves out

- **Burnup.** Fuel stays as built. Plutonium can be put in from the start, which is what makes an
  RBMK's void effect strongly positive.
- **Where things are, in a core of one cell.** It has one temperature and one coolant density,
  and half a core voiding is the whole core half voided. Cut it up for more (below).
- **One side from the other.** Even a core in parts is alike all the way round.
- **Xenon,** and every other fission product.
- **Gas coolant.** Helium, CO2 and air are taken to do nothing.
- **Bowing** of fuel assemblies. The rest of a fast core's expansion is in
  (`operators/core-expansion.ts`): longer fuel, a wider core, thinner coolant round it and over
  it, and rods lowered by drives that lengthen as they warm.
- **The reflector's own temperature,** unless the design states what it does.

Two parts are choices, not results: how much of the core a bank of control rods fills
(`BANK` in `lattice.ts`), and that in a core of one cell rod worth is spread evenly over
the rods' travel.

## A core in parts

Give the core Levels and Rings in its dialog (`axialNodes` and `radialRings` in the plant
file), for a core in a reactor vessel, and each level and ring has its own fuel temperature, coolant and rods. Where
the power is made, and how reactive the core is, come out together and change as it runs.
This is for cores whose reactivity comes from the lattice. One that states its coefficients
or its `powerShape` keeps the shape it was built with.

Against Monte Carlo on seven lopsided cores the power of any eighth of the height is right
to 3% of the core's, and k to 350 pcm (1100 for a stirred-up core the size of an RBMK, most
of it there without the regions).

A plant starts with its power where its neutrons put it and each part as warm as that makes
it, the two settled together when it is built. That takes some seconds more.

A controller's sensor on the core's own node (`cb-1`) reads the *bottom level* of a core in
parts. For the outlet of a core the coolant rises through, point it at the top one
(`cb-1-z4`, of four). The controller's dialog lists them, and cutting up a core says which
controllers read it.

**Rods have an end.** Their worth follows an S-curve, and a bank part way in pushes the power
away from it. This matters: a PWR's 9000 pcm of rods holding down 2500 pcm of excess are
three quarters of the way in, not a quarter, with almost all the power in the bottom half.
Real PWRs hold excess with boron and poison, and run with the rods nearly out.

`rodBanks` on the core (Rod Banks in its dialog) says how the rods are divided. Banks may stand among each other. Without
it they are one bank, spread evenly.

| Of a bank | Means | If absent |
|---|---|---|
| `name` | | |
| `share` | of all the rods | the same as the others |
| `rings` | share of its rods in each ring, from the middle | evenly, by area |
| `fromBelow` | comes up from underneath | from the top |
| `travel` | where the core's one rod position starts it moving out, and where it is all out | `[0, 1]` |
| `stuckAt` | stays here (0 in, 1 out) whatever the rest do | moves |

`[{"travel": [0, 0.6]}, {"travel": [0.4, 1]}]` is two banks all through the core that come out
one after the other, overlapping. `controlRodCount` still says how much rod there is
altogether.

Near prompt critical and above it, the shape is the one the core would settle into as it is
at that moment, and only its size is followed in time.

## Using it for a new kind of core

`LatticeParams` already takes channels of pins with tubes round them, in graphite or in
water with its own density, temperature and share of heavy water. The dialog does not
offer these yet. For the CANDU plan (`docs/candu-plan.md` on its own branch) this replaces
phase 1: the separate moderator, the delayed fraction, the generation time, and the void
term, which needs no `b`.

A new coolant needs its atoms in `liquidAtoms`. A new nuclide needs a line in
`scripts/build-neutron-data.py`, which needs NJOY and the ENDF files. The references
need OpenMC (`scripts/lattice-benchmarks/`).
