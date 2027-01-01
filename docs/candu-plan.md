# Plan: a CANDU, with lumped fuel channels

*Drafted 2027-01-01 against `42cd2b3`. Status: nothing is built. Decisions are at
the end.*

## The short version

- **Goal:** a CANDU-6-like plant that runs at power, and has its two signature
  accidents: a large LOCA with a power pulse, and a LOCA without emergency
  cooling where the moderator takes the decay heat.
- **Build one new part, `fuelChannels`,** that stands in an ordinary tank, as
  exchanger tubes already do. Whatever the tank holds is the moderator.
- **Heavy water should be water with a label, not a new coolant.** A separate
  coolant would stop the run at the first break or ECCS injection, because unlike
  liquids are refused where they meet.
- **Positive void needs one new term in the lattice.** A prototype gives +1100
  pcm for full voiding, in the published range. Without it the sign is wrong.
- **"Lumped" should mean one node per coolant loop, and two loops.** With a single
  loop a LOCA voids the whole core, and the power pulse is about four times too high.

## What the plant is

| | CANDU-6 | Source |
|---|---|---|
| Channels | 380, half in each of two loops | [1] |
| Fuel | natural UO2, 37 pins per bundle, 12 bundles per channel | memory |
| Thermal power | 2061 MW | memory |
| Coolant | D2O, 8600 kg/s, outlet header 9.9 MPa(g), 310 C | [1] |
| Inlet | 266 C | memory |
| Steam | 4 U-tube generators, 4.7 MPa(g) | [1] |
| Moderator | D2O at low pressure, ~70 C; 130-300 t over all sizes of HWR | [2]; temperature from memory |
| Pressure tube | Zr-2.5Nb, 103 mm bore, 4.2 mm wall | material [3]; sizes from memory |
| Calandria tube | Zircaloy-2, 129 mm bore, 1.4 mm wall; CO2 in the gap | materials [3]; sizes from memory |
| Lattice pitch, calandria | 286 mm; 7.6 m across, 6 m long | memory |
| Void reactivity, whole core | +15 to 20 mk fresh, +10 to 12 mk at equilibrium | [4] |
| Prompt generation time | ~1 ms | [5] |

1 mk = 100 pcm. Sources were read as search extracts, not in full. Check the
"memory" rows against AECL's *CANDU 6 Technical Summary* before building the preset.

## What exists and what does not

| Piece | State |
|---|---|
| Tubes in a tank, with a wall node and convection on both sides | **Exists** for `heatExchanger`, including several bundles with their own ports (`bundleCount`) |
| Radiation across a gap | **Exists:** `ThermalConnection.radiationCoeff` |
| Rod bundle to coolant, oxidation, hydrogen | **Exists** (`coreRodGeometry`, `cladNode.oxidation`) |
| Reactivity read from several coolant and fuel nodes | **Exists:** `coolantNodeIds`, `fuelNodeIds`, used by pebble beds |
| Holding down excess reactivity | **Exists:** `burnablePoisonPcm`, `initializeCritical` |
| Pumps, headers, generators, pressurizer, relief valves, ECCS | **Exists** as ordinary parts |
| A moderator that is a liquid in another node | **New.** `solidModeratorVolume` is graphite, with a fixed volume |
| Positive void | **New** |
| Pressure tube sagging or ballooning onto the calandria tube | **New** |
| Poison in the moderator | **New.** Boron is one number, scaled by *coolant* density |
| Delayed fraction as an input | **New.** 0.0065 is written into `factory.ts` |
| A zirconium alloy as a pressure boundary | **New.** `solid-properties.ts` has its thermal properties; `materials.ts` has no strength or creep |

**One trap.** Rod cores get a `rodBundle` record, a lower head and a corium pool,
and several operators act on those: rods fall, melt drips to a head below. All of it
assumes upright rods in a vessel. Fuel channels must not get these records, or a
CANDU will melt down like a PWR without complaint. See "What stops the run".

## Design

### The part

`fuelChannels` is contained by a tank. For each channel group it builds:

```
fuel -> cladding -> coolant (flow node) -> pressure tube -> gas gap -> calandria tube -> tank's liquid
```

- **Inputs:** channel count, length, pitch, pins per channel, pin sizes, both
  tubes' bores and walls, group count, enrichment, rated power.
- **Nodes per group:** one flow node and four thermal nodes. The gap is a thermal
  connection, and CO2 in it is a constant property, not a flow node.
- **Ports:** one in and one out per group, both at mid-height. The core is level,
  so it adds no chimney. Natural circulation comes from the generators above it.
- **Level:** channels are spread over the height of the array, so as the
  moderator falls the top ones are uncovered first. `tubeBottomElevation` and
  `tubeHeight` do this already. The same applies to coolant in the channels: the
  top ones dry first. That stands in for uneven draining of the headers; it
  is not layering within a channel, which is left out.
- **Tank:** tanks stand upright. At first, use an upright tank of the calandria's
  height and volume (7.6 m tall, 6.8 m across). Drawing it on its side is separate.

Nothing here says CANDU. The same part in a tank of light water is a strange but
legitimate reactor. An RBMK would need graphite around the channels, which this
does not give.

Normal losses to the moderator are small: about 2 MW through the gap (0.6
conduction, 1.1 radiation, estimated from the sizes above). Most of its heat is
neutrons and gammas stopping in it directly, about 4-5% of power (memory). That
needs a share of power booked to a **flow** node; `gammaShare` serves only thermal
nodes. The share should stay with decay heat too, at a smaller fraction.

### Heavy water

Use the water tables as they are, and give each circuit a `heavyWaterFraction`
that only the reactivity model reads.

| Option | Verdict |
|---|---|
| D2O as its own `Coolant` | No. `requireSameCoolant` throws when it meets light water, so a break into containment, a generator tube rupture, or light-water ECCS each end the run. Those are the accidents we want |
| **Water with a label** | **Recommended.** Per unit volume D2O carries heat much as water does |
| A label carried with the flow | Later. Needed to show light water from ECCS lowering reactivity |

What is wrong under this choice: mass flows and inventories read about 10% low,
boiling points are off by a degree or so, and leaked heavy water is just water.

With a fixed label, ECCS water counts as heavy water once in the core. In the
prototype light water is strongly *negative* there, so we miss some shutdown
margin and never invent any. The dialog should say so.

### Reactivity

Three changes to `lattice.ts`, each leaving existing cores exactly as they are.

1. **Separate moderator.** It gets its own volume, density and heavy-water fraction,
   with slowing-down, absorption and migration relative to water, as graphite has.
   Its density is mass over the tank's moderator volume, so losing level is losing
   moderator.
2. **The void term.** With `x` the slowing-down power of coolant among the pins
   per unit of fuel, and `w` the separate moderator's share of all slowing down:

   ```
   p = exp( -C * doppler * (1 + b * w * x) / modUnits )
   ```

   Neutrons slowed by coolant inside the bundle reach resonance energies next to
   U-238. Empty the channel and they slow in the moderator instead, away from
   it. In a PWR there is no separate moderator, `w` is 0, and nothing changes.
   Pebbles have no pins, so they do not get the term.
3. **Poison in the moderator,** scaled by moderator density, as an actuator. This is
   the second shutdown system. The first is ordinary rods.

**Prototype.** Python, same formulas, rough CANDU-6 geometry, fuel at 960 K, D2O
constants relative to hot water of 0.18 (slowing), 0.0035 (absorption) and 0.40
(migration), which are estimates.

| `b` | k | Coolant voided to 2% | Coolant at half density |
|---|---|---|---|
| 0 (the model today) | 1.069 | **-920 pcm** | -460 |
| 0.5 | 1.058 | +90 | +30 |
| **1.0** | **1.046** | **+1100** | **+540** |
| 1.5 | 1.035 | +2130 | +1050 |

So `b` = 1 matches equilibrium fuel, and about 1.3 would match fresh. Cautions:

- `b` is **fitted to the one number it is meant to predict.** It shows that the
  form can hold the right sign, not that the model knows why.
- It carries the whole effect. The real one also has a fast-fission part [4], which a
  second constant could hold, but with one target there is nothing to fit it to.
- With **light water** in the channels it gives +8500 pcm. That design really does
  have large positive void, but I have no figure to check against. Treat as unproven.
- Fuel temperature feedback comes out at -1.2 pcm/K. An equilibrium core's is
  weaker (memory), since plutonium works against it, so our pulses will be
  limited somewhat too well.

**Kinetics.** The delayed fraction becomes an input, defaulting to 0.0065.
Generation time must include the separate moderator. An earlier trial through
`generationTime`, with D2O posing as the solid moderator, gave 0.5 ms against a real
~1 ms, so it needs work, and it matters:

| Void worth | Generation time | Peak power | Energy above normal |
|---|---|---|---|
| 11 mk, whole core | 1 ms | 10 x | 3.7 full-power seconds |
| 11 mk, whole core | 0.5 ms | 20 x | 6.0 |
| 5.5 mk, one loop of two | 1 ms | 2.5 x | 0.7 |
| 5.5 mk, one loop of two | 0.5 ms | 3.0 x | 0.9 |

*(Point kinetics, one delayed group; void over 1 s, then 80 mk of rods over 1.5 s
starting at 1 s; crude Doppler. The timings are assumptions, for comparison only.)*

Hence two channel groups. Whole-core voiding passes prompt critical and
half-core does not, so a one-loop plant would show a different accident. Two groups
cost little if node names carry a group number from the start, and both share the
one neutronics state, each with half the power.

**Burnup.** No refuelling and no xenon. Poison worth is set so the core starts
critical, standing for a core kept at equilibrium. Left out knowingly: a real CANDU
that trips is held down by xenon for a day or so, and ours can restart at once.

### Channels deforming

Normally the gap insulates. When a pressure tube gets hot it balloons, if there is
pressure inside, or sags, if there is not. Either way it lands on the
calandria tube, and heat then flows to the moderator.

- **State:** the share of channels in contact, 0 to 1, per group. It only grows.
- **Effect:** that share of the area swaps gap resistance for contact resistance.
- **Trigger:** pressure tube temperature against a pressure-dependent contact
  temperature, with a spread between channels, as `rod-burst.ts` does for cladding.
  Tests on Indian tubes at 4 MPa had ballooning start near 625 C and contact near
  680 C, sooner at 6 MPa [6]. CANDU creep data should replace those.
- **Limit:** if the calandria tube dries out, it overheats and can fail [3]. That
  comes from the existing boiling curve on its outer face, which includes subcooling.

**How long the moderator lasts.** At 1% decay power (20 MW), 230 t of water from
70 C takes about 25 minutes to reach 100 C with its cooling lost, and about 7 hours
to boil away. That is the operator's time window, and good gameplay.

**Tube rupture.** The `fuelChannels` wall bursts into its container, as exchanger
tubes do, sized as some number of the channels. The tank then needs real relief
paths, or one failed channel will burst it. Use existing relief valves.

### What stops the run

Once pressure tubes or calandria tubes melt or fail from heat, channels collapse
onto the ones below and the core ends as debris in the bottom of the calandria.
That is not modelled. Following the anti-robustness rule, the run should **stop
with a message** saying what failed and when. It must not fall into the upright-rod
models.

## Phases

Sizes are guesses at changed lines, tests included.

| # | Phase | What it leaves | Size | Main risk |
|---|---|---|---|---|
| 1 | **Reactivity.** Separate moderator, void term, generation time, delayed fraction; lattice only | A tested lattice. Existing presets bit-identical | ~400 | Fitting constants to thin data |
| 2 | **The part.** `fuelChannels` in a tank, heat path, power split, two groups, wired to phase 1 | A core that runs from JSON at steady power, both loops | ~1200 | Places that assume a core is a `coreBarrel` or a vessel |
| 3 | **The plant.** Preset: two loops, 4 generators, pressurizer, moderator cooling, moderator poison, trips, ECCS | A CANDU to run; large LOCA with a pulse, trip and refill | ~800 | Trip timing decides the pulse |
| 4 | **Moderator as heat sink.** Contact model, channel rupture into the calandria, the stop | LOCA without ECCS, survivable while the moderator lasts | ~700 | Creep data; flow during blowdown |
| 5 | **Building and drawing.** Dialog, catalogue, cost, channels drawn end-on, tank on its side | Players can build one | ~1000 | Drawing code is large and per type |
| 6 | *Later:* heavy-water fraction carried by flow; xenon; opposite-direction passes; debris in the calandria | | | |

Phase 1 comes first because it is cheap and decides whether the rest is worth doing.

### Tests that decide each phase

1. Whole-core void between +10 and +12 mk; natural uranium critical in D2O and not
   in H2O; a falling moderator level shuts the core down; `scripts/fingerprint-presets.ts`
   unchanged.
2. Energy balance closes: power equals coolant rise plus moderator heat. Outlet near
   310 C at 8600 kg/s. Moderator heat near 5%.
3. One loop breaks: power rises, both shutdown systems can stop it, and the
   *other* loop stays full. With all shutdown disabled, it should be far worse.
4. Without ECCS, pressure tube heating stops on contact. With the moderator
   drained as well, it does not, and the run stops with its message.

## Leave out

Individual channels and uneven flow between them; flux tilts and zone controllers;
layering of steam over water within a channel; refuelling machines; tritium; fuel
bundles shifting; hydride cracking and ageing of tubes.

One of these costs something visible: in a real small break, steam collects along
the top of a level channel and the upper pins overheat first. Ours will not show it.

## Decisions for Erick

1. **Two loops from the start?** Recommended, because of the pulse.
2. **Heavy water as labelled light water?** Recommended, with the 10% mass error.
3. **The void term:** is one fitted constant acceptable, with a comment saying so?
4. **The contact model** is a heuristic (a temperature and a spread, not
   integrated creep). Acceptable for a first version?
5. **Stopping the run** at channel collapse, rather than modelling debris?

## Sources

1. CANDU 6 unit data slides and overview, via nuceng.ca's CANTEACH library: <https://www.nuceng.ca/canteach-rev2/library/19980103.pdf>, <https://ww.nuceng.ca/canteach-rev2/library/20054402.pdf>. The search did not say which page held which figure; confirm.
2. IAEA TRS-407, *Heavy Water Reactors*, section 5: <https://www-pub.iaea.org/MTCD/publications/PDF/TRS407_scr/D407_scr2.pdf>
3. McMaster theses on pressure tube and calandria tube contact: <https://macsphere.mcmaster.ca/handle/11375/20647>, <https://macsphere.mcmaster.ca/handle/11375/8973>
4. Lecture notes on CANDU void reactivity: <https://ww.nuceng.ca/un802-2005/ben/candu_void_reactivity.pdf>, <https://ww.nuceng.ca/un802-2004/session19/reactivity_feedback_examples.pdf>
5. CANDU training text, CANTEACH: <https://ww.nuceng.ca/canteach-rev2/library/20040719.pdf> (probably; confirm)
6. Ballooning of a voided pressure tube of an Indian PHWR: <https://inis.iaea.org/records/bmhm6-ste10>
