# Plan: sodium, NaK, lead and molten salt as coolants

*Drafted 2027-01-01 against master at `da485a2`. Status: **phase 0 is
built** (`src/simulation/coolant.ts`, `scripts/test-coolant.ts`); water is still
the only liquid. The rest is a plan. Decisions are at the end.*

## The short version

- **Give each node one liquid.** A circuit is all sodium, or all FLiBe, or all
  water. Circuits meet only through heat exchanger walls. Gas species stay
  shared, as now.
- **The solver is not the obstacle.** With the water module swapped for a
  generic liquid, sodium, lead and FLiBe loops with a gas space ran at the same
  0.5 s steps as water (see "The experiment"). Getting there meant removing
  three density guards and about nine 647 K limits, and some runs still failed
  on water boiling formulas.
- **The obstacle is water assumed in places no interface reaches**, and the
  worst of it is silent. The reactivity model treats any coolant as water scaled
  by density, so it gives a FLiBe pebble bed a k of 0.39 without complaint.
- **Sodium should not come first.** It needs every hard piece at once: fast
  neutronics, boiling, fire and the water reaction. Recommended order: **nitrate
  salt, FLiBe, lead (with lead-bismuth), then sodium and NaK.** Each adds one
  hard thing to what the last one proved.
- **Dissolved-fuel salt is out of scope** until all of that works.

## What the code assumes today

Counts are from `da485a2`, without `test-suite.ts` unless stated.

| What | Count |
|---|---|
| Files under `src` naming the water module or its types | 47 |
| Files importing water, mixture or liquid-table functions | 42 |
| Calls to those functions | 390, to 41 different functions |
| Files with water's molar mass in them | 18 |
| Files comparing `phase` | 48 (203 comparisons; most are right for any liquid) |
| `createFluidState` calls in `factory.ts` | about 45 |

Most calls: `pressure-solver.ts` 78, `factory.ts` 40, `rate-operators.ts` 38,
`otsg.ts` 37, then `construction-manager.ts` and `phase-traffic.ts` 18 each and
`connection-hydraulics.ts` 17. The most used functions are `nodeGasVolume` (63)
and the saturation line: `saturatedLiquidDensity` 47, `saturationPressure` 43,
`saturatedVaporDensity` 38.

Those calls are the easy part: they take a temperature, and need a fluid as
well. What follows would survive an interface and be wrong.

| Where | What it does to another coolant | Loud? |
|---|---|---|
| `lattice.ts` | moderation and absorption are `density / 750` of water's | **silent** |
| `pressure-solver.ts` | clamps T to 646-646.5 K in about seven places, then takes slopes there | **silent** |
| `steel-oxidation.ts`, `rate-operators.ts` (cladding), `graphite-oxidation.ts` | vapour or liquid in the node is taken to be steam, which rusts metal and makes hydrogen | **silent** |
| `rate-operators.ts` boiling | Zuber uses water's surface tension, zero above 647 K, so nothing hotter boils; Thom and Groeneveld-Stewart are fits to water | **silent** |
| `rate-operators.ts` forced convection | Dittus-Boelter for every liquid | **silent** |
| `vaporPropsFor`, `steam-film.ts`, `phase-profile.ts`, `water-surface.ts`, `path-diffusion.ts` | the vapour is steam: molar mass, conductivity, viscosity | **silent** |
| `critical-flow.ts` | its saturation line ends at 646.75 K | **silent** |
| `rk45-solver.ts` (800 mL/kg and 1200 kg/m3), `rate-operators.ts` (1500 kg/m3) | three guards reject anything much denser than water | loud |
| `otsg-operator.ts` | the once-through generator's shell takes gas or steam only, and throws on liquid (it takes salt and metal since 2027-01-02) | loud |
| `mcci.ts`, `ice-bed.ts`, `condenser.ts`, `turbine-expansion.ts`, `surface-water.ts` | really about water, and should stay so | needs a refusal |

`otsg.ts` is large but not a problem. Its tube side really is water, and can go
on calling the water tables directly.

## The experiment

Throwaway, not landed. In a scratch copy, `water-properties-v4.ts` was replaced
by about 70 lines describing one generic liquid: linear density, constant heat
capacity and stiffness, an exponential vapour pressure. The rig was two full
10 m3 tanks (one heated, one cooled), a 20 m3 tank 60% full under 1.5 bar of
argon, and a pump. The pump was tripped part-way, leaving natural circulation.

| Liquid | Start | Mean step, pumped | Mean step, natural circulation | Temperature rise, run / Q/(m cp) |
|---|---|---|---|---|
| Water (real tables) | 420 K | 0.50 s | 0.50 s | 10.8 / 10.7 K |
| Sodium | 700 K | 0.50 s | failed at 647 K | 40.6 / 40.4 K |
| Sodium | 900 K | 0.50 s | 0.50 s | 21.1 / 21.1 K |
| Lead | 700 K | 0.50 s | failed at 647 K | 34.4 / 34.6 K |
| Lead | 900 K | 0.50 s | 0.50 s | 17.2 / 17.4 K |
| FLiBe | 870 K | 0.50 s | 0.48 s, 6 retries | 11.8 / 11.7 K |

0.5 s was the cap, so these are floors; they leave out the first 50 s, which took a
few more steps. What it showed:

- **Stiffness is not a step-size problem.** The pressure-flow solve is implicit,
  and lead (33 GPa against water's 2) did not shorten the step.
- **Near-zero vapour pressure is not a problem either.** A part-full lead node is
  "two-phase" with a quality near 1e-13, and the state solve and level handle it.
  The rule that phase comes only from (u, v) against the dome can stay as it is.
- **Lead and FLiBe do not run at all until the three density guards go.** Sodium
  is lighter than water and passes them, and so would have hidden them.
- **The failures at 647 K** came as the cold tank cooled through water's critical
  temperature. Convection went to NaN where the boiling curve switches on. Part
  of that is the stand-in lacking the grid `steam-film.ts` reads, so the crash
  itself is not a finding. The switch is: hotter than 647 K, nothing boils.
- **Hydrogen appeared in the sodium and the lead**, made by the steel oxidation
  model, with a few parts in 1e5 of the coolant used up.

The reactivity model was then asked about coolants as it stands:

| Lattice | k | Density coefficient, pcm per kg/m3 |
|---|---|---|
| FHR-like pebble bed, FLiBe at 1980 kg/m3 | **0.39** | **-99** |
| The same bed, gas at 5 kg/m3 | 1.14 | |
| Small metal-fuelled fast core, sodium at 850 | 1.29, as if sodium moderated | +34 |
| The same core, lead at 10,500 | 0.72 | -8 |
| The same core, voided | 0.00 | |

The last row matters most. A fast reactor is a core that is critical with no
moderator, and this model says none can be.

**Not tested:** a real plant, freezing, boiling sodium, a burst, a circuit with
no gas space, or browser speed (the stand-in is cheaper than the water tables).

## Architecture

**One liquid per node, and so per circuit.** `FluidState` gains an optional
`coolant`; absent means water, so old saves and presets need no change.
`fluid.mass` keeps its meaning: kg of this node's own liquid and its vapour.

| Option | Verdict |
|---|---|
| One liquid for the whole plant | Too little: no water steam cycle on a sodium reactor. It is what MELCOR had as of NRC's 2020 plan: "either sodium or water and the user cannot have multiple working fluids both in the same problem" [1] |
| **One per circuit** | **Recommended.** CONTAIN-LMR did this: two condensable fluids, "as long as they reside in control volumes not connected by flow paths" [1] |
| Several liquids in one node | No. Two domes sharing a volume, layering and mixture properties, in every operator and Jacobian, for cases better handled as reactions at a boundary |

The builder sets the coolant on a circuit, not a component: change one and its
connected neighbours follow, up to the heat exchanger walls. Joining unlike
liquids is refused when drawn, with the reason.

**Gas is the one thing that crosses.** Opening an argon cover gas to a room full
of humid air needs water vapour inside a sodium node. Steam there becomes an
ordinary gas species, `H2O`, and turns back into steam on entering a water node.
Above 647 K that is exact, since it cannot condense. Below, it is right only
while its pressure is under saturation, and past that the model should throw.
That limit bites cold lead-bismuth and room-temperature NaK.

### The smallest interface

About 25 functions do for everything outside the water-only files:

- **State:** from (mass, energy, volume) to temperature, pressure, phase and
  quality; its range; liquid at a given T and P.
- **Saturation line:** pressure and temperature both ways; density and energy of
  liquid and vapour; latent heat; heat capacities.
- **Compressed liquid:** overpressure, its slope, squeeze, warming, and the
  slopes the pressure solve uses (`liquidSlopes`).
- **Transport:** viscosity, conductivity, expansivity, surface tension, for the
  liquid and its vapour.
- **Constants:** molar mass, freezing point and heat of fusion, critical point,
  density limits for the guards.
- **What it reacts with:** whether its vapour oxidises steel, Zircaloy or
  graphite. Only water's does.

Correlations are chosen by the coolant's Prandtl number and geometry, not its
name. The new liquids need no (u, v) grid: closed forms give a consistent dome.

### Keeping water plants unchanged

- Water keeps `water-properties-v4.ts` untouched, behind the interface.
- The groundwork must be **bit-identical**. `scripts/fingerprint-presets.ts`
  hashes every node and flow of every preset; before and after must match.
- Speed is measured too. The saturation calls are in the hottest loops, and a
  lookup per call could cost several percent. Fetch the fluid once per node.

## The fluids

Properties near 500 C unless stated. Sources follow the table.

| | Freezes | Boils (1 atm) | Density kg/m3 | cp J/kg-K | k W/m-K | Pr | Boiling model? |
|---|---|---|---|---|---|---|---|
| Sodium | 98 C | 883 C | 823 (550 C) | 1257 | 62 | 0.005 | **Yes** |
| NaK-78 | -13 C | 785 C | 866 (21 C) | to source | to source | low | Yes, with sodium's |
| Lead | 327 C | 1748 C | 10,450 | 145 | 17.7 | 0.015 | No |
| Lead-bismuth | 125 C | 1654 C | 10,065 | 141 | 14.4 | 0.013 | No |
| FLiBe | 459 C | 1430 C | 1960 (650 C) | ~2390* | 1.1 | ~16* | Not at first |
| Solar salt (60/40 Na/K nitrate) | ~220-240 C* | decomposes ~600 C | 1836 (400 C) | 1512 | 0.52 | 5 | No: decomposition |
| KCl-MgCl2 | ~426 C* | ~1400 C* | to source | to source | to source | high | No |

*\* From memory; check before use.*

| Fluid | Source to use | Checked here |
|---|---|---|
| Sodium | Fink and Leibowitz, ANL/RE-95/2 [2]: saturation to the critical point, with uncertainties | the report exists; numbers above are CoolProp's `LiqNa` |
| NaK | Foust, *Sodium-NaK Engineering Handbook* (1972) | melting, boiling and density from search results only |
| Lead, LBE | OECD/NEA handbook, 2015 [3] | **yes**, through the `lbh15` Python package [4], which implements it |
| FLiBe | Romatoski and Hu, 2017 [5]; INL/EXT-10-18297 [6] | density 2413 - 0.488 T and k 1.1 +/-10% from search results. They put the uncertainty of recommended values at 2 to 20% |
| Solar salt | Zavoico, SAND2001-2100 [7] | CoolProp's `NaK`, which is this *nitrate*, not the metal. Easy to get wrong |
| Chlorides | INL/EXT-10-18297 [6] | no |

**The source PDFs could not be opened from the cloud session.** Its network
policy blocks OSTI, OECD-NEA, INIS, MIT and IAEA. Python packages are reachable.
`lbh15` is LGPL: use it to check our coefficients, don't copy it in.

FLiBe's stiffness is the weakest number. Reviews describe fluoride salts as
carrying sound near 4000 m/s, which is about 32 GPa.

What matters for each:

- **Sodium.** Boiling and voiding in accidents, since voids can add reactivity.
  Superb conduction, large temperature rises, fire, and hydrogen with water.
- **NaK.** Liquid at room temperature, so no trace heating. Best as a decay-heat
  loop beside a sodium or salt plant rather than a main coolant. It burns more
  readily than sodium. Cheap to add once sodium exists.
- **Lead.** Inert to water and air, and boils far past steel's limits. Heavy
  enough that **steel and fuel float**, which reverses `corium.ts`. Pumps are
  limited to a few m/s by erosion. Freezing at 327 C is the daily worry.
- **Lead-bismuth.** Comes almost free with lead. Much easier to keep liquid, but
  makes polonium-210, which belongs to the consequences model.
- **FLiBe.** The obvious partner for pebble fuel. Large heat capacity, viscous,
  low flow. Pebbles float in it, so the bed packs upwards. Makes tritium.
- **Nitrate.** Storage and intermediate loops; no neutronics at all. Above about
  600 C it breaks down and gives off gas, which should be said loudly.
- **Chloride.** Leave out. It earns its place mainly with fast fuel salt.

### Freezing and trace heating

Needed for everything but NaK, and sooner than it looks. Nitrate freezes at
roughly the temperature of ordinary feedwater, and FLiBe in a tube with 285 C
boiling water outside would freeze. That is one reason an FHR wants a nitrate
loop between its salt and its steam.

- **State (built).** The heat of fusion is spread over a few kelvin below the
  freezing point, as extra heat capacity, so the solid fraction follows from the
  temperature and nothing else in the solver had to learn of a new phase. Nitrate
  takes 17 K, as solar salt really does; the others 2 to 4 K.
- **Two simplifications, approved** (decision 3): the solid has the
  liquid's density, and flow resistance rises smoothly as solid builds up. Lead
  really shrinks by some 3-4%*. A one-temperature node cannot grow a crust on a
  cold wall, so it will plug later and more evenly than a real pipe.
  The resistance is the solid's viscosity, so it acts through the ordinary wall
  friction; a line is blocked at about half solid.
- **Trace heating (built,** `trace-heating.ts`**).** Tanks, pipes, pumps and valves can
  have heating wires of a given power. A thermostat holds the liquid up to 30 K
  above freezing. They are a load on the bus, and heat nothing when it is dead.
  Exchangers and boilers have none yet.

## Heat transfer

| | Now | Needed |
|---|---|---|
| Tubes, liquid metal | Dittus-Boelter | Seban-Shimazaki, Nu = 5 + 0.025 Pe^0.8 (wall at one temperature); Lyon has 7 for uniform flux |
| Rod bundles, liquid metal | the same with a bundle factor | Mikityuk 2009: Nu = 0.047 (1 - exp(-3.8 (P/D - 1))) (Pe^0.77 + 250), for P/D 1.1-1.95 and Pe 30-5000. Read in a secondary source only |
| Tubes, salt | Dittus-Boelter | Gnielinski with a laminar limit and a wall-viscosity correction. Salt is often laminar or transitional |
| Pebble bed, salt | KTA 3102.2, a gas correlation | Wakao is the FHR codes' usual choice, though published for Pr 0.7-1. One pore-scale study has KTA at about twice Wakao |
| Natural convection | Churchill-Chu | Keep: its Prandtl term already covers both ends |
| Boiling sodium | water fits | Later: pool boiling and a critical flux on sodium's own properties |

Dittus-Boelter on sodium is wrong in both directions. At Re 50,000 it gives
Nu 16 against Lyon's 9. At Re 5,000 it gives 2.5 against 7.3, when the real value
levels off and carries decay heat in natural circulation.

**Once-through boilers** take salt or metal on the shell (built 2027-01-02, ahead of
phase 5), with the water inside the tubes as before. The liquid is marched over the
tubes as the gas is. Across a helical bank its film is the same law as the gas's, for
a metal Rickard, Dwyer and Dropkin's (mercury; no plant has used it yet); along
straight tubes it is the one for passages. Salt wets each length of tube up to its
level, and its cover gas has the rest. Water outside the tubes is still refused.

## When different fluids meet

Yes, a first version can keep them strictly apart. But the sandbox *will* burst
a pipe, and a wrong answer is worse than none.

Salt or lead now runs out into air and water, and water into them (phase 4, below).
Two liquids neither of which is water, and water running into salt too cool to boil
it, still record the break and then **stop the run with a message**: what failed,
when, and that what follows is not modelled. No leak rate is invented and no break is
suppressed.

| Meeting | What happens, or is planned |
|---|---|
| Any coolant into a building | Liquid leaves the flow network and becomes a **spill bed** on the floor, with a mass and an energy, from which its temperature and how much has set follow. It heats the room, and boils water standing there (built) |
| Water into salt or lead (tube break) | Critical flow sets the leak, since the water side is at far higher pressure. It flashes to the `H2O` gas species at the coolant's expense and pressurises the cover gas. Relief valves and rupture discs matter (built) |
| Lead or salt into water | The falling-melt model in `corium.ts` covers quenching. Steam explosions stay out, as they are for corium (built) |
| Water into sodium | The same leak, plus reaction: Na + H2O gives NaOH + 1/2 H2, about 184 kJ per mol of sodium with steam*. Limited by the leak, not kinetics. Hydrogen goes to the cover gas, and the combustion model takes it if it meets air |
| Sodium into air: pool | `fuel-pool.ts` and `diffusion-flame.ts` are the pattern. Oxide smoke becomes an aerosol species, as `CsI` is |
| Sodium into air: spray | Drops burning as they fall. MELCOR's comes from NACOM and its pool fire from SOFIRE II, both by way of CONTAIN-LMR, tested against ABCOVE AB1 and AB5 |
| Sodium on concrete | Leave out. Assume a steel liner, and say so if one is absent or melts |

## Neutronics

**Salt-cooled pebbles: a modest change.** Each coolant needs its own slowing
power, absorption and migration per unit mass in place of `density / 750`.
Graphite already has exactly these. Water's stay as they are. The target is a
Hermes-like bed that is critical, with a density coefficient of plausible size
and sign. Lithium-6 left in the salt sets that sign, so it should be an input.

**Fast spectrum: the same model (built 2027-01-02).** This plan first called for a second
one, because the four-factor formula then in use means nothing without thermal fission. Since then
`lattice.ts` works k out from cross sections in 51 groups, and that does for fast neutrons
too: plutonium, the harder spectrum of a thinned coolant and a Doppler effect that fades with
temperature come with it. What was new:

- **Leakage** from a core with a reflector, by diffusion in two dimensions. A fast core loses
  far more neutrons than a thermal one, and most of what it gets back is off the lead round it.
- **Expansion** (`core-expansion.ts`): the fuel lengthening, the core spreading with its
  plate and the tops of its assemblies, and the metal round it and over it thinning. Since phase 6
  the rod drives lengthen too, and lower the rods, less what the vessel's own growth lifts them.
- **Coolant density by position** needs a core cut into levels and rings, as for any core.

**Dissolved-fuel salt: out of scope at first.** Precursors and decay heat would
be carried with the liquid to every pipe and pump. So would the fission products.
The delayed fraction depends on flow, heat is made outside the core, xenon leaves
to the cover gas, and draining the salt *is* the shutdown. Today one precursor
number and a set of decay pools belong to the core alone. That is a project of
its own, and easier once salt loops and freezing exist.

## Components

| Piece | State |
|---|---|
| Cover gas over a liquid | **Exists.** Argon and helium are species, and the experiment used it |
| Low-pressure vessel | **Exists**, as a low rating on `reactorVessel`. Its "boiler" defaults need review |
| Pool-type vessel, with pumps and exchangers inside | **Exists** (2027-01-02): pumps and exchangers stand in a tank of the same liquid. The pool is one temperature all through |
| Guard vessel | **Partly**, as a nested vessel |
| Intermediate loop | **Exists**, as another circuit |
| Once-through generator with liquid on the shell | **Exists** (2027-01-02) |
| Electromagnetic pump | **Exists** (2027-01-02): a pump with no rotor, so no coast-down. That is the safety question with them |
| Passive cooling of the vessel by air | **Mostly exists:** natural draft (`gas-columns-and-draft.md`), wall radiation, and the Xe-100's water-cooled panels |
| Decay-heat loop to an air cooler | **Exists** (2027-01-02), with NaK |
| Trace heating on pipes; drain tank with freeze plug | **New, small;** the plug follows from freezing |
| Expansion room in every circuit | **New check** |

The last one matters. A circuit with no gas space gains about 4 MPa per kelvin
in lead, 1.4 in sodium and perhaps 8 in FLiBe, if nothing gives. The builder
should warn about any sealed liquid circuit without one.

## Fission products held in the coolant (interface only)

The consequences model on `claude/nifty-ptolemy-jlh91d` reads a release log
(`release-log.ts`) of Xe, CsI, gas, steam and liquid leaving each opening. Its
`liquidMass` is described there as carrying no aerosol. These coolants break
that: sodium and salt hold on to much of the cesium and iodine, and a spill takes
them with it. So the plant side should supply, per node, moles dissolved in the
liquid by class, a fraction released to the gas that depends on temperature, and
one more book per opening for activity leaving *in liquid*. Retention data belong
to that model. Tritium, polonium-210 and sodium-24 would be new nuclides for it.

## Solver risk and speed

- **Step size:** low risk on the evidence above. Implicit flow already removes
  the sound waves.
- **Low pressure:** the real risk. Guards that reject large *relative* pressure
  changes act on nodes near 1 bar, and the top of a tall lead column can sit near
  vacuum. Lead gives 1 bar per metre, so levels and elevations matter ten times
  more than in water.
- **A sealed full circuit** is stiff and physical. Expect ugly failures, and
  catch it in the builder.
- **Large heat transfer coefficients** make walls and liquid relax quickly.
  `stiff-convection.ts` exists for that, but hasn't been tried with metals.
- **Boiling sodium** is the hard case: vapour thousands of times lighter than the
  liquid at 1 bar, slugs expelled in tenths of a second, and reactivity following.
  Expect slow running there.

## Phases

Sizes are rough guesses at changed lines, tests included. Each phase ends with
something usable and its own tests.

| # | Phase | What it leaves | Size | Main risk |
|---|---|---|---|---|
| 0 | **Groundwork (done 2027-01-01).** Coolant on the node; water behind the interface; guards and limits taken from the fluid; water-only parts refuse others | Nothing visible. Every preset bit-identical | ~1500, in 40+ files | Conflicts with other branches; lost speed |
| 1 | **Loops without a reactor.** Nitrate, and lead's and FLiBe's tables for tests; new heat transfer; coolant picker; the stop on leaks | A helium reactor with molten-salt storage | ~2000 | Silent water assumptions missed. Run every rig with every fluid, above and below 647 K |
| 2 | **Freezing and trace heating (done 2027-01-01)** | Loops that freeze in a blackout | ~800 | Flow shutting off smoothly as it freezes |
| 3 | **FLiBe and pebbles (built 2027-01-01).** Salt in the vessel and the pebble bed | A salt-cooled pebble reactor with a nitrate loop | ~1200 | Calibrating reactivity on thin data |
| 4 | **Leaks that do not burn (built 2027-01-02).** Spill beds; floating pebbles; water flashing into hot salt or lead | Tube breaks and pipe breaks run on | ~1500 | Steam crossing between the two gas bookkeepings |
| 3b | **Superheated steam from salt (built 2027-01-02).** Liquid on the once-through shell | Both salt plants at 40%, up from 24% | ~150 | Nitrate freezing on the coldest tubes |
| 5 | **Lead and fast neutronics (built 2027-01-02).** Leakage in two dimensions, expansion, steel-clad rods | A lead-cooled fast reactor | ~2500 | A believable fast k from geometry |
| 6 | **Sodium and NaK (built 2027-01-02).** Pool vessel, EM pumps, boiling, void by position | An EBR-II-like plant and its 1986 tests | ~2500 | Boiling and reactivity together |
| 7 | **Sodium chemistry.** Water reaction, pool fire, spray fire | Steam generator leaks and sodium fires | ~1500 | Fast heat release in small gas spaces |
| 8 | *Fuel salt (separate decision)* | | large | |

**Phase 1 so far:** the liquids (`plain-liquid.ts`: nitrate, FLiBe, lead,
lead-bismuth) and their heat transfer (`plain-convection.ts`), tested in pumped
loops under argon (`scripts/test-plain-liquid.ts`). Lead, lead-bismuth and nitrate
match `lbh15` and CoolProp; FLiBe's heat capacity, viscosity, vapour pressure and
stiffness are still from memory. The factory builds tanks, pipes, pumps, valves
and lumped exchangers holding them (`fluid.coolant`), refuses anything else, and the
run stops when two liquids meet. The builder has a liquid picker that
changes a whole circuit, will not join unlike ones, and draws each in its own colour;
nitrate past 600 C is warned of. The example plant is `htgr-salt.json`: helium heats
nitrate to 550 C in four exchangers in series (each is lumped, so one alone
could not get the salt hotter than the helium leaves; one in sections can:
`docs/sectioned-heat-exchanger.md`), and after a trip the hot tank runs the turbine
for about half an hour.

The pressure solve left the gas's share out of the energy it tries a wet node at
(`eosSecantCompliance`). That is corrected for these liquids only: with water it is a
small error, but correcting it there changes `prompt-crit` and `meltdown-demo` slightly.

**Phase 2:** everything above, a message when something starts to freeze, is
blocked or has melted again, and the solid share in the debug panel. An idle test
loop of nitrate cools by about 10 C an hour (metal walls in still air, no lagging) and
its thinner pipe begins to freeze within hours. A lead loop frozen solid stops, and
runs again at its old flow when melted. Frozen liquid is not drawn differently yet,
`htgr-salt.json` has no trace heating, and the heats of fusion of FLiBe and the
metals, and their solid heat capacities, are from memory.

On the way: at the tiny vapour pressure of a salt near freezing, rounding in
`critical-flow.ts` choked full pipes at random, so loops within some 30 K of
freezing surged. Liquid that cannot flash no longer goes through that calculation.

**Phase 3:** a reactor vessel and a core of pebbles can hold FLiBe, from the builder
too. Rods in salt, and pebbles in anything else, are refused. The bed passes heat to
the salt by Wakao's law and conducts through it, without radiation. Reactivity is the
general core physics (`docs/core-physics.md`), with nothing fitted to salt: its
library has no Monte Carlo case of pebbles in FLiBe to check k against (the nearest,
another graphite lattice in FLiBe, comes out about 1% low).

The example plant is `fhr.json`, the size of the Mark 1 FHR design: 236 MWt, FLiBe
in at 600 C and out at 700, one counterflow exchanger to nitrate at 550 C, and the
tanks and turbine of `htgr-salt.json`. In a blackout with no trace heating the salt
goes round by itself and its coldest dips to about 570 C in the first minutes. The
salt in the boiler no longer moves, the water in its tubes cools it, and it freezes from
about an hour and a half in. After that the reactor's heat has only the nitrate in the exchanger and its
pipes, bare metal and the building to go to: the FLiBe evens out between 638 and 670 C
and was still there at 3.75 hours, with the fuel near 670 C. (With the old boiling
shell the cold line froze after 3.6 hours instead. Nitrate in the exchanger stands at
some 655 C through this, well past the 600 C at which it starts to break down; the run
says so, and nothing is modelled of it.)

What it found in code every plant uses, now corrected for all of them:
- Gas diffused along a path whatever stood in it. A speck of xenon in the full core
  changed places with argon a metre of salt away, and the bubble that made rang the
  stiff salt until a pipe burst. It now takes gas at both ends of the path.
- Aerosol in such a speck plated out onto the whole floor of the node in less than a
  step. The limit on how much gas a step can take was not applied to the deposit, so
  fission products were made from nothing; `prompt-crit` had some too.
The first moves the other plants by 1e-6 or less, but for `bwr` (a feed pump's dip in
the first seconds) and `meltdown-demo` (the phase of its sloshing).

Not modelled: tritium, fission products dissolving in the salt (they ride its gas, and would open a bubble
in a full node if much fuel failed), FLiBe's own activation, and a vessel cooler for
decay heat.

**Phase 3b:** both salt plants had a boiler making saturated steam at 50 bar from
33 C feedwater, and threw away most of what 550 C salt is worth. They now have a
once-through boiler making 125 bar steam at about 527 C, and the Xe-100's feed train
(deaerator, two heaters, bleeds), resized. Half an hour from the start:

| | heat | electricity | nitrate | share |
|---|---|---|---|---|
| `htgr-salt.json` | 239 MW | 98 MWe (was 57) | 305 to 550 C | 41% |
| `fhr.json` | 234 MW | 95 MWe (was 57) | 342 to 550 C | 41% |

(The electricity is the generator's, with no pumps or circulator taken off.)

Two faults in the pressure solve came out on the way. Tripping the FLiBe pump tore the
core open: a long step gave it 1% less heat than the solve reckoned with, which in a
liquid this stiff was 2 bar, all it had, and the next step drove 3800 kg/s into the gap.
The step control weighed the error as mass and saw nothing; it now looks at the pressure
too, in nodes full of salt or metal (`strain` in `measureClosureError`). And a trace of
salt in a pipe of gas, picograms, has an energy that is only rounding; it is now taken to
be as warm as the gas.

The feed has to be hot: nitrate freezes at 238 C here, and the feed comes in at 245.
125 bar and not the Xe-100's 165, because the salt comes within some 20 K of the water
where boiling begins, and at 165 bar it would come closer. That gap, and not how much
tube there is, sets how cold the nitrate goes back.

In the FLiBe plant the nitrate goes back hotter on purpose. At the exchanger's cold
end it stands across a tube wall from FLiBe at 600 C, which freezes at 459: a wall half
way between 600 and 300 would be below that. The model knows a stream's temperature
and not a film's, so it would not have shown it. For the same reason it does not show
nitrate freezing on tubes of a boiler fed too cold until the salt as a whole does.

**Phase 4:** what goes through a hole between unlike nodes is turned into the other
side's kind of stuff at the hole (`crossing.ts`).
- *Salt or lead into a room or the open* lies there as a bed (`spill-bed.ts`): a
  centimetre deep until it meets the walls, cooling to the air, to the walls by
  radiation and to any water on it, and setting as it does. Through standing water it
  falls as drops, as melted fuel does.
- *Water into salt or lead* is steam at once, a gas species there (`H2O`), and the heat
  for that comes out of the salt. Water's energy and a gas's are counted from
  different zeros, which for thin steam differ by the same J/kg at every temperature;
  that one constant is all there is to the crossing, and steam going back out into a
  room is the room's own water again, to the joule. Steam over salt attacks graphite
  and hydrogen burns over it, as elsewhere; hot steel does not rust in it yet.
- *Pebbles* press on a hole under them with what they weigh less what the liquid
  bears. Graphite floats in FLiBe and lead, so none come out until the salt has gone.

`scripts/test-leaks.ts` holds the books of small closed rigs to 1 part in 10^9 of mass
and 10^7 of energy. In the plants: a 500 cm2 hole in the FLiBe plant's hot line puts 14 t
on the containment floor in a minute, and the core, which stands below it, stays full. One boiler tube
in `htgr-salt.json` (3 cm2) blows the salt out of its shell into the tanks within a
minute, with the shell at 3-10 bar; ten at once put 150 bar on it, and it bursts.

Found on the way: graphite standing in liquid burned over the whole of its surface,
whatever gas there was to burn it. The first trace of air in a core full to the brim was
used up 50 million times a second, made carbon monoxide from nothing, and the 250 bar
of that burst the core. It now burns over as much as the gas takes of the room. And a boiler shell
running empty sent its salt off at the temperature of its coldest tubes, though most of it
had never passed them; what was left got hotter until it was past every table.

Not modelled: heat into the floor, or what hot salt and lead do to concrete; the room
a bed takes up; running on through a doorway or down a drain; nitrate-soaked
lagging, which burns; pebbles swept out with the salt, or landing in it; steam
condensing where salt is cold; and two salts mixing, so a leak in
the FLiBe plant's exchanger still stops the run. The plan view does not draw the pools.

**Phase 5:** rods clad in steel stand in lead or lead-bismuth, and the preset `lfr.json` is a
300 MWt plant built round them: lead 400 to 480 C at 26 t/s, steam at 165 bar, 40% gross. It has the
size and temperatures of ALFRED but not its layout: one loop with a pump and a boiler, where ALFRED
is a pool with eight of each inside.

- *Its plutonium is 17%*, and ALFRED's is 22 to 28%*. The pins here are solid and at full
  density, with no hole down the middle and no gap, and the plutonium is fresher. All of
  that raises k; that it accounts for the whole difference has not been shown.
- *k, checked:* infinite fast cells against OpenMC (`core-physics.md`). Leakage against a
  Monte Carlo of our own on the same 51 groups: with half a metre of lead round the core 1.161
  against 1.156, with 10 cm 1.042 against 1.045, bare 0.917 against 0.941. Nothing has
  been checked against OpenMC or a real core with its lead round it.
- *Steel* (`steel-pins.ts`) creeps and splits under the gas inside it (taken as 50 bar): in weeks at 1000 K,
  hours at 1100 K, a minute at 1300 K, seconds at 1400 K. Melting steel or fuel in lead stops the run with a
  message.
- *The pump stops and the rods stay where they are:* the core warms, power settles near half, and
  lead goes on round by itself at a fifth of the flow. Cladding peaks at about 615 C.
- *Lead freezes at 327 C*, so the feedwater has to be hot: it comes in at 335, the last of
  that by burning some live steam. And 165 bar rather than ALFRED's 180*, which is too near
  the critical point for the boiler's tubes.

Found on the way: a boiler shell full of salt or lead that warmed more slowly than its tubes
was taken to be as far behind everywhere. At the feed end, that had the tubes 40 K colder
than their own feedwater, and the lead there set. Nothing in the shell is now colder than
the coldest thing it has touched. And a core cut into levels was filled with water whatever was in
the vessel.

Not modelled: lead dissolving steel, and the oxygen that holds it off; the assemblies bowing;
melted fuel or steel in lead.

**Phase 6:** the preset `sfr.json` is the size of EBR-II. In one tank of sodium at 371 C and 1 bar stand a core of 62.5 MWt
(uranium metal, 67% enriched, in steel pins with sodium in the gap), its two pumps, a small electromagnetic one
and the intermediate exchanger. A second sodium loop with an electromagnetic pump heats a boiler at 87 bar.

- *Reactivity by warming:* -4.4 pcm/K with the whole core and tank warmed together, where EBR-II measured about -4.9
  for its inlet. **The share of steel round the core (40%) was chosen to come near that number**, so it is not evidence.
  How it divides, and the transients, were not fitted. Of it, half is the sodium round the core, a
  quarter the width, a fifth the sodium inside, and Doppler next to nothing.
- *The pumps stop, rods held:* power falls from 62 MW to 10 in under two minutes and 2 in five, and the sodium leaving the
  core peaks at 541 C, cladding at 556 C (means: there is no hottest pin). ANL's prediction for the hottest cladding in
  its test 45, which ours resembles most, was 802 C. The metal eats steel from 715 C.
- *No heat is taken from the tank, rods held:* the tank warms by 24 K in under three minutes and 54 K in twenty, and the
  outlet cools, as at EBR-II, where the tank side rose by about 42 K. Ours goes further because more reactivity
  comes back as its power falls. Its secondary loop also still carries off 8 MW by natural circulation.
- *Void by position:* emptying any fifth of this core costs 740 pcm or more. In a plutonium core 1.9 m across and a metre
  high, the middle fifth gives 400 pcm and the ends take it away. That needs the core cut into levels; rings do not have
  sodium of their own.
- *Boiling:* sodium boils out of the core, which takes 1500 pcm with it, runs back in and boils again. EBR-II's core does not come
  near it; the test has to take its expansion away first.
- *NaK:* an exchanger in the pool, an air cooler under a 12 m stack, no pump and no heating. About 400 kW with the
  damper open and 20 with it at 2%. Started at 20 C, it is going round within a minute.

Found on the way: salt and metal were heating steel as if it had no thickness. Beside sodium's film, 25 mm of steel is most of the resistance,
and it now counts for every liquid but water. (Water's plants are tuned without it.) And the boiler's search for
its superheat could creep for ever where hardly any steam was left.

Not modelled: assemblies bowing, which is the one part of this that can add reactivity; the seconds by which the bundle
tops lag; a warm layer over a cool one in the tank; the space that what stands in it takes up; a guard vessel round this tank
(one can be built, as a nested vessel); melted fuel in sodium, which stops the run. Sodium vapour's
heat capacity leaves out its pairs of atoms splitting, and is about a third of what it should be. The limit for film
boiling and several of NaK's properties are estimates. Sodium or NaK meeting air, water or steam stops the run until phase 7.

**Left from phase 0**, when a plant can first be given another liquid: the
factory, the construction side and the drawing still look up water. Steam made by
recombiners, fuel fires and melt on concrete is booked as the room's water, so a room
of anything else stops. (Burning hydrogen is done, in phase 4.)

### Why this order

Sodium first gives the most interesting reactor, and the experiment says its
loops would run. But nothing worth showing would appear until fast neutronics
worked, and its signature accidents need three more models after that. Nitrate
needs no neutronics at all, and FLiBe reuses the pebble, TRISO and graphite work
already here. Lead brings in the fast spectrum with no fire, boiling or
water reaction to confuse a wrong answer. Sodium then adds only what is special
to it.

The case against: if sodium is the only coolant you care about, phases 0, 1, 2,
5, 6 and 7 get there, and phase 3 can be dropped. Sodium still works better
after lead.

### Example reactors

| Phase | Preset | Rough numbers |
|---|---|---|
| 1 | `htgr.json` with a nitrate loop and hot and cold tanks | tanks at ~290 and ~560 C*; generator runs on after a trip |
| 3 | Hermes-like test reactor | 35 MWt, 4 cm pebbles, FLiBe 550 to 650 C [8]; ~150 kg/s. The real one makes no electricity; ours could through nitrate |
| 5 | ALFRED-like lead reactor | 300 MWt, 400 to 480 C*; ~26 t/s |
| 6 | EBR-II-like pool | 62.5 MWt, 371 to 473 C*; ~480 kg/s. Loss of flow, and loss of heat sink, both from full power without a scram |
| 6 | NaK decay-heat loop on the above | starts cold with no trace heating |

EBR-II is the best test of the whole effort: a real plant shut itself down on
expansion alone, and ours should do so for the same reason.

## Leave out

Several liquids in one node; fuel salt; chloride salt; sodium on concrete; steam
explosions; corrosion, erosion and oxygen control in lead; sodium purity and cold
traps; radiation through salt; fuel rods melting into lead or sodium (the run
stops and says so until `corium.ts` allows for it).

## Decisions for Erick

1. **Order:** settled: nitrate, FLiBe, lead, sodium.
2. **Leaks before phase 4:** is stopping the run with a clear message acceptable?
   The alternative is to build leaks first, which delays any reactor.
3. **Freezing:** both simplifications approved 2027-01-01 (solid at the liquid's
   density; resistance rising with solid fraction).
4. **Fast reactivity:** worked out from the geometry the user builds, as for
   thermal cores, or typed in per design? Recommended: worked out, checked against
   EBR-II. Typed in is much less work, but a home-made fast core would mean little.
5. **Fuel salt:** agreed that it is out until phases 0 to 4 are done?

Until told otherwise, work goes ahead on 2, 4 and 5 as recommended.

Also useful: allow `www.osti.gov`, `www.oecd-nea.org` and `inis.iaea.org` in the
cloud environment's network settings, so that coefficients come from the sources.

## Verified, and not

**Verified here:** all counts; the experiment and lattice tables; the lead and
lead-bismuth numbers (computed with `lbh15`); the sodium and nitrate numbers
(CoolProp); the MELCOR quotations (read in the NRC document).

**From search results, source not opened:** FLiBe density, conductivity and sound
speed; NaK; sodium's and FLiBe's melting and boiling points; the heat transfer
correlations; the origin of MELCOR's sodium fire models; Hermes.

**Opened since:** two ANL papers on EBR-II's 1986 tests [9, 10]. The detailed
benchmark specifications were out of reach, so its plant data is from papers about them.

**From memory:** everything starred. Also Doppler varying as 1/T, the description
of void and expansion feedback, and the remarks on polonium, tritium and erosion.

**Unsure:** whether MELCOR has lifted its one-fluid limit since 2020; the phase
sizes; whether a convincing fast k can come from geometry alone; how the pressure
guards behave in a full-size low-pressure plant.

## Sources

1. NRC, *Non-LWR Vision and Strategy, Volume 3*, Rev. 1, 31 January 2020,
   Appendix B: <https://www.nrc.gov/docs/ML2003/ML20030A178.pdf>
2. Fink and Leibowitz, *Thermodynamic and Transport Properties of Sodium Liquid
   and Vapor*, ANL/RE-95/2, 1995: <https://www.osti.gov/biblio/94649>
3. OECD/NEA, *Handbook on Lead-bismuth Eutectic Alloy and Lead Properties*, 2015:
   <https://www.oecd-nea.org/science/pubs/2015/7268-lead-bismuth-2015.pdf>
4. `lbh15` 2.1.0, newcleo: <https://pypi.org/project/lbh15/>
5. Romatoski and Hu, *Fluoride salt coolant properties for nuclear reactor
   applications: A review*, 2017: <https://www.osti.gov/biblio/1703563>
6. Sohal et al., *Engineering Database of Liquid Salt Thermophysical and
   Thermochemical Properties*, INL/EXT-10-18297: <https://www.osti.gov/biblio/980801>
7. Zavoico, *Solar Power Tower Design Basis Document*, SAND2001-2100:
   <https://digital.library.unt.edu/ark:/67531/metadc723553/>
8. NRC, *Hermes construction permit safety evaluation*:
   <https://www.nrc.gov/docs/ML2310/ML23108A119.pdf>
9. Planchon, Golden and Sackett, *Demonstration of Passive Safety Features in
   EBR-II*, CONF-870415-3, 1987
10. Planchon et al., *Results and Implications of the EBR-II Inherent Safety
    Demonstration Tests*, CONF-870424-10, 1987
