# The spent-fuel pool

A square, open, **sunken** basin of water with racks of spent fuel standing
in it. Built for level 1 of the game ladder (see `docs/terrain-design.md` for
the ground it stands in), but it is an ordinary component: anything that
wants a big open pot of water with a heat source in it can use one.

## What it is made of

Nothing about the pool is new physics. It is three existing pieces wired
together by `createFlowNodeFromComponent` / the pool block in
`createSimulationFromPlant` (`src/simulation/factory.ts`):

- **One FlowNode**, like a tank: `height` = the pool depth, `volume` = the
  water capacity (`side² × depth` less what the fuel rods displace),
  `flowArea` = the plan area. Liquid, vapour and air, boiling and drying out
  through the same (u, v) state everything else uses.
- **Eight sections of rack, one above the other** (`RACK_SECTIONS` in
  `rack-sections.ts`), each with two ThermalNodes as a reactor core has:
  `<id>-pellets-k` (UO2, carrying an eighth of `fuelPower`) and `<id>-clad-k`
  (Zircaloy, with its own oxide layer and fission products), k = 1 at the
  bottom. The pair is joined by the same series rod resistance a core uses
  (pellet interior r/4k + gas gap + half the clad wall). Read them through
  `rackSections()`; the panel, the hazard and the save file use the hottest.
- **One ConvectionConnection per section** to the pool water, with that
  section's bottom elevation and height. The rods stand in the FROTH
  (`nodeVoidProfile`): bubbles swell a boiling pool to nearly twice the height
  of its water. At each height `effectiveSurfaceAreas` gives the water the share
  of the rods it fills of the room there, and steam the rest. That is enough to
  hold rods near boiling at boiling, all the way up the froth; rods too hot to
  wet give thin froth little. Until 2026-12-27 everything under the froth's top
  counted as standing in clear water. When the froth reached a hot section,
  film boiling over all of it (~300 MW) blew the froth up to the next one, and
  an unfed level 1 quenched its whole rack in 50 s at 3 bar.
- **Heat the exposed rods give the steam raises no bubbles.** The pool is one
  temperature, so that heat boils water too, but off the surface. It is left out
  of `PhaseTraffic.boiling` (`rodHeat`), which sets how far the froth swells
  and how much steam comes up through the rack.
- **The sections that are out of it are cooled by what comes up through them**
  (`operators/rising-gas.ts`, `ConvectionConnection.risingGas`). While water or
  froth is in the rack that is the steam the covered sections boil off, which
  gets hotter section by section, so the top goes first. Once the surface is
  below the foot of the rack it is a draught of the pool's own gas, driven by
  the column's buoyancy and limited by the gap under the rack.

- **The concrete round the space over the fuel** (`pool-structure.ts`): the
  walls from the top of the fuel to the rim, and the cover if there is one, each
  in layers that are thin at the face. The top section of the rack radiates to
  them (`operators/pool-enclosure.ts`): water or rack below, walls, and cover are
  three grey surfaces, and the space between them grows as the level falls. At
  2600 K, level 1's rack gives off 10 MW this way, 9 to the walls and 1.5 to the
  cover. With no cover the heat that goes up is lost to the sky, or to the
  building the pool stands in. Steam condenses on the walls while they are colder
  than it. That is heat lost by the gas, not by bubbles, so it does not count
  against the boiling. The ground behind the walls takes no heat; the cover gives
  its own to the air over it.

- **The cover can fall in** (`poolCoverFace`, `dropPoolCover`). It is a floor
  slab to the burst check (`BurstState.neighbourFaces`), lying on the rim and
  carrying its own weight on the steel near its underside. The steel is taken
  at 1% of the volume, a tenth of the thickness in, and weakens with its own
  temperature, not the pool's. Level 1's cover carries 14 times its weight cold.
  It goes when its steel is near 870 C, or after half an hour at about 820 C by
  creep. The pool is then open over its whole area, and gas and air trade through
  the hole by Epstein's law for a hole in a ceiling. The pieces lie on the rack
  with the heat they had, hiding 63% of it (1 - 1/e, as pieces scattered at random
  would). The rack heats them, and they and the walls radiate to the sky.

Rack geometry comes from the assembly count and the rod design
(`poolRackGeometry`), so the wetted surface, the metal mass and the passage
the water rises through all follow from what the user built.

## Sunken, and open to the atmosphere

Neither is a special case. A cover does not close the pool: the steam's way out
is the vent, whatever the cover is.

- `elevation` means "base above the LOCAL GROUND" everywhere in this model
  (`absoluteBase` in factory.ts). A pool of depth *D* placed at grade is
  therefore `elevation = -D`, and its rim lands at 0. The dialog default
  keeps the two in step.
- "Open to the atmosphere" is a **vent connection**, from the pool's rim
  port to the reserved component id `atmosphere` — the model's one boundary
  node. Steam leaves through it as the pool boils and air comes back in as
  the level falls, so the pool holds ~1 atm on its own instead of being
  declared to.

**The environment as a connection endpoint** (`ENVIRONMENT_NODE_ID` in
factory.ts) is new and generic: any connection may name `atmosphere` as its
`fromComponentId` / `toComponentId`. The environment end has no geometry, so
it sits at the *same physical point* as the port it faces unless the
connection states an elevation for it, which is then read as a height above
the local ground beside the other component. A vent therefore carries no
head no density difference put there, and a crack low in a pool wall drains
at its own depth rather than having to climb to grade first. Liquid crossing
into the boundary lands in the terrain basin under its source node and soaks
in (`operators/surface-water.ts`), which is what lets a liner crack empty a
pool that sits below ground level.

### The atmosphere is now air

Making a vent work forced a fix to the boundary node itself. It used to be
1e12 kg of pure water vapour at 1 atm, which is harmless as long as nothing
ever flows inward — a break only discharges — but two things went wrong the
moment a line was open both ways:

- a vent faced ~1 atm of steam on the outside against a few kPa under a
  column of air on the inside, and the species gradient drove tonnes of
  water *into* the plant;
- every uncontained component's outer wall faces this node, and pure steam
  at 1 atm has a 100 °C dew point, so bare metal anywhere below boiling was
  condensing "outdoor" steam onto itself.

`createAtmosphereNode` now builds standard sea-level air: 20 °C, 1 atm,
50% relative humidity, N₂/O₂/Ar at their atmospheric fractions. It is still
an infinite fixed boundary; only its composition changed.

## The earthquake crack

A leak from low in the pool wall to the environment, gated by an ordinary
valve so a scenario `{ kind: 'valve', ... }` action can open it. The
connection carries a **tall `fromOpeningHeight`**, so the draw averages the
pool's phase profile over the opening: as the level sweeps down through the
crack, the drawn stream crossfades from liquid to vapour and the leak dies
away instead of stepping. Together with the falling head above the crack
that gives a leak that starts at hundreds of kg/s and ends at single digits,
with no threshold anywhere.

The crack's valve component is placed at the crack's own depth
(`elevation` negative), which is what keeps the leak path level.

## Properties

| Dialog | Stored | Notes |
|---|---|---|
| Elevation (Floor) | `elevation` | above local ground; `-depth` puts the rim at grade |
| Side Length / Depth | `side`, `depth` | square in plan |
| Wall Thickness | `wallThickness` | the pool is not a pressure vessel; above the fuel the concrete takes up heat |
| Cover Thickness | `coverThickness` | a concrete slab at the rim; 0 = open to the sky. Level 1 has 0.3 m |
| Decay Heat | `fuelPower` (W) | **constant** — no decay curve |
| Stored Assemblies, Rods per Assembly, Rod Diameter, Cladding Thickness | as named | rod design → surface, metal mass, flow passage |
| Active Fuel Height, Rack Bottom | `rackHeight`, `rackBottomElevation` | the band uncovery acts over |
| Initial Water Level | `fillLevel` | liquid VOLUME fraction, same as a tank |
| Initial Water Temperature | `fluid.temperature` | the steam pressure follows it (an open pool has no separate pressure) |
| Gas Above the Water | `initialNcg` | air |

Ports: a vent on the rim (N), a drain at the bottom (S), and make-up nozzles
on both sides. Connection elevations are heights above the pool FLOOR, as
for any node.

## Late in an unfed level 1: fire, then melt

Measured 2026-12-28 on level 1 with nobody at it.

- **~15,800 s, the top section's cladding burns**, goes from 1500 K to melting
  (~2880 K) within a few minutes, and drips. The walls and the cover it shines on
  pass 1100 C and glow. The froth stays where the heat in the water holds it, and
  the pool peaks at 1.07 bar.
- **The next two sections down follow** by 16,500 s, falling through what water
  is left. The froth that lifts thins on its way up the rack instead of
  quenching all of it.
- **~17,300 s, the pool is dry**, with 12 t on the floor. From there the rest of
  the rack heats slowly while the top cools by radiating.

(Until later the same day there was a surge to 1.8 bar at ~15,340 s. It came
from the froth model, below.)

Steam lifts the water above the place where it is made, not the water under it.
`PhaseTraffic.made` lists the steam made at known heights: by each rack section
under water, and by melt and debris at the floor. Only the rest of `boiling` is
spread evenly through the still water. The froth's void at a height comes from
the steam passing it, and a section out of the water is cooled by the steam
made below it. Before this, all steam was spread from the floor up: froth
reaching a hot section made steam that lifted the whole column to the next one,
and the rack quenched itself from stored heat.

Melt carries all its heat when it leaves the rods, sensible and fusion. It
falls as ~5 mm drops at ~1 m/s in film boiling, which gives the water about a
quarter of the heat in the first metre. The rest goes to the debris bed, and
from there to the water over it (`fallingMelt` in `corium.ts`, `mcci.ts`).

What raises no bubbles, and is left out of `PhaseTraffic.boiling`:

- heat from rods standing out of the water (`rodHeat(...).dry`);
- heat that reactions leave in the gas over the water, and the steam they make
  or use up (`dGasHeat`, `dGasSteam` in `FlowNodeRates`, set by the hydrogen,
  cladding, graphite and pool-fire operators);
- water cooling because gas dilutes the steam over it (`dilutionHeat` in
  `phase-traffic.ts`): vapour leaves the surface against its own share of the
  pressure, a bubble has to push back all of it.

What is left matches the heat put into the water / h_fg through the whole fire.
Heat between the gas and the concrete over the water is left out in the same way
(`heatFromAbove`).

## Drawing

- **2D (grid)**: a ground-layer component like a building — a square hole
  with a concrete coping, the racks as a grid of assembly cells, water
  colour deepening with how much stands there, a level bar on the rim with
  the top-of-fuel marked on it, and a numeric readout of the level and the
  margin over the fuel. The racks redden as the cladding heats.
- **2.5D**: a front-view concrete box with the water level and the racks
  drawn where the model puts them, under its cover.
- **3D**: the walls and the cover open with the cutaway. What faces the fuel is
  a coat on the concrete (`BoxPart.skin`) coloured by its temperature.
- **A cover that has fallen in** is drawn by the code for buildings' floor slabs
  (`slab-break.ts`): the torn rim with its bars, the dust, and the pieces on the
  rack, as hot as they are.
- In every view the walls over the fuel and the underside of the cover glow when
  they are hot enough to.

## Approximations (deliberate, and where they bite)

- **Only the top of the rack radiates into the room.** Inside it, heat goes from
  section to section along the rods (`rod-axial-heat.ts`): conduction in pellets
  and cladding, a few tens of kW, and radiation down the passages between them,
  several MW from a section that is burning. The passages are taken at the
  bundle's mean width. What the rack's sides give the walls beside it is left out.
- **The space over the fuel is a plain box.** Steam does not absorb what crosses
  it, the vent is no opening in it, and all four walls are at one temperature
  from the fuel to the rim.
- **Hot concrete stays where it is.** At 1500 K it takes up its heat of
  decomposition and melting. It gives off no gas and drips no slag on the fuel.
- **A fallen cover breaks nothing.** The pieces do no damage to the racks, do not
  slow the draught through them, and stay at the height of the top of the rack
  when the fuel under them has melted away. The whole slab goes at once.
- **Gas goes one way.** Room gas does not mix down into the top of a rack that
  steam is rising through, the draught's return path beside the rack has no
  resistance of its own, and the steam and oxygen each section reacts with is
  the pool's, not what the sections under it have left over.
- **The rack is even across.** Every assembly is the same age and there is no
  hot corner.
- **Rod displacement is smeared over the depth.** The node is one prism, so
  the rods' volume is taken out of its cross-section rather than declared as
  a band. Inventory is exact; the level reads a few centimetres low across
  the rack band. (`internalObstructions` would make the level exact but
  would put `node.volume` at odds with the water it actually holds.)
- **The walls below the top of the fuel take no heat.** They stand in the water
  until late, and are buried behind.
- ~~**No fission-product inventory.**~~ ADDED 2026-09-08. The pool states its
  DECAY HEAT, not a reactor power, so the inventory is derived from the heat
  plus one stated assumption - `fuelAgeDays` (default 30, a freshly offloaded
  core). Way-Wigner run backwards gives the rated power this fuel came off,
  and the core model's 700 / 250 mol per GWt gives the moles: 8 MW at 30 days
  is the tail of a 4.55 GWt core, so 3184 mol of noble gas and 1137 mol of
  CsI-class volatiles. Release then runs through the same CORSOR machinery a
  core uses.
- **The pool's decay heat does not follow its released fission products.**
  `fuelPower` is a declared constant (that is the component's design), so a
  pool that has released half its volatiles still makes its full stated heat.
  A core's does follow them.
- **The cladding burns in AIR as well as steam** (2026-09-08): both reactions
  run in parallel on their own oxidant's concentration, with kinetics and
  transport in series. See `docs/zircaloy-air-oxidation.md` - including the
  natural-draft gap that stops a drained pool from actually drawing air in.
