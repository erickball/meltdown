# Level 1: HOT AND DRY (the spent fuel pool)

The first career level. No reactor, no turbine, no money: a spent fuel pool on
a hillside above the sea, an earthquake that cracks its bare wall, and eight
hours to keep the fuel under water with what is in the yard.

Files:

| What | Where |
| --- | --- |
| Level definition | `src/game-mode/levels.ts` (`id: 'spent-fuel-pool'`, index 0) |
| Plant + terrain + scenario | `src/game-mode/levels/spent-fuel-pool.json` |
| **Generator (source of truth for the JSON)** | `scripts/gen-spent-fuel-pool.ts` |
| Headless checks | `scripts/test-game-levels.ts` (`npm run test:levels`, key `sfp`) |
| Tuning probe | `scripts/probe-sfp-level.ts` |

Do **not** hand-edit `spent-fuel-pool.json`: the terrain is a 91x63 height
field and every structure's elevation depends on standing on a flat bench.
Edit `scripts/gen-spent-fuel-pool.ts` and re-run `npx tsx
scripts/gen-spent-fuel-pool.ts`.

---

## The map (rebuilt 2026-12-24)

The pool used to be sunk to its rim in a cliff-top bench, and drained most of
the way out through a crack nobody could see. It is now built into a bank,
with one face standing bare. The site is 59 x 31 cells of 5 m, carried on
80 m past its edges on every side.

| where | ground | what it is |
| --- | --- | --- |
| x 20..100, y 75..110 | **+13.0 flat** | the upper bench, level with the pool's rim; the supply yard |
| x 35..100, y 20..70 | **+6.7 flat** | the terrace, level with the **top of the fuel**; both tanks |
| between them | 6.3 m bank | the pool is built into it, its south face bare to the terrace |
| (58, 56), 17 x 12 m | 0.5 m hollow | where the leak collects as a puddle, in front of the face |
| x 100..176 | falling to +2 | the hillside |
| x 176..218 | +2.0 to +1.4 | the shore bench |
| x 218..234 | to -2 | the beach face |
| x >= 234 | -2 to -9 | the sea floor, shelving; water body `sea`, surface 0 m |

**The terrace is what makes the level.** The crack runs from near the rim down
to the ground. Its foot is 5 cm above the terrace, which is 9 cm above the top
of the racks, so the leak runs itself out with the fuel just covered. What
happens next is boiling, not draining, and it can be beaten with a trickle.

**A boiling pool froths.** Bubbles swell the water to nearly twice its own
height. That keeps the rods wet after there is too little still water to cover
them, and it also slops water out of the crack from below its foot, so the pool
loses more, faster, just after it starts to boil. The readout gives both: the
surface, and how much water it is made of.

## The plant as it starts

| id | what | numbers |
| --- | --- | --- |
| `pool` | Spent Fuel Pool | 5 x 5 x 10.5 m, 8.4 m of water at 45 C; 250 assemblies three days out of a reactor, **12 MW** (the tail of a 3.3 GWt core); racks 0.50..4.16 m above the floor; a 0.3 m concrete cover |
| `tank-a` | Demineralised Water Tank | 6 m across, 8 m tall, about 206 t; its water starts **1.0 m above the pool's rim** |
| `tank-b` | Fire Water Tank | 10 m across, 6 m tall, 377 t; its water is below the rim |
| `sea` | The Sea | surface at 0 m, 13 m below the rim, effectively endless |
| `yard` | Supply Yard | 480 m of 12-inch service pipe, 2 Wet-Pit Service Water Pumps (120 kg/s at 20 m, delivered dry), 2 isolation valves |

The pool vents through a 3.3 m x 0.3 m gap in its rim. Both tanks breathe.

## Timeline

Eight simulated hours at 60x, so eight real minutes.

| sim t (s) | event |
| --- | --- |
| **1200** | **AFTERSHOCK**, 20 s of wall time in. The south wall splits. |
| 3540 | tsunami warning |
| **4440** | the wave: 0 to +6 m in 180 s, held 120 s, gone by 4980 s |
| 28800 | **win**, if less than 1.0 on the release index has got out |

The wave stops short of the terrace, so the pool and both tanks are safe and
anything at the shore is not. `QUAKE` is 20 x `LevelDef.simSpeed`; the wave and
the warning are offsets from it.

Left alone (`SFP_ONLY=1`): the water boils from about 3400 s, the froth drops
below the top of the racks at 6640 s, the top of the cladding passes 900 C at
14,160 s and the release limit goes at **15,500 s**, with about a metre of water
still boiling in the bottom of the pool.

## The ways to win

Each of these is a plan in `SFP_PLANS` in `scripts/test-game-levels.ts`, built
through the same connection code the game uses and checked to win or lose as
listed.

| plan | result | what happens |
| --- | --- | --- |
| **`sea`**: a pump standing in the sea, started after the wave | **wins** | ~120 kg/s for ever; the pool fills to 8.5 m and cools to 36 C. Built before the wave it is swept away. |
| **`tank-pump`**: a pump on the big tank, valve at 5% | **wins** | ~22 kg/s holds the pool at the crack's foot until the tank is empty at ~18,000 s; the top of the rack comes out at ~24,000 s and is at 830 C when the clock runs out. A tighter valve does better. |
| `tank-pump-open`: the same, valve wide open at once | loses at 18,860 s | the whole tank goes out through the crack |
| **`gravity-low`**: tank A through a valve at 5%, into the pool 5 m above its floor, opened at 3000 s | **wins** | 186 t runs in; the froth ends a hand's breadth below the top of the racks, still near 100 C |
| `gravity-low-open`: the same, wide open at once | loses at 21,280 s | the tank goes out through the crack |
| `gravity-rim`: tank A over the rim, held back to 11,000 s | loses at 21,000 s | only the top metre of the tank will run, about 40 t |

The arithmetic a player can do: 12 MW boils about 5 kg/s, which over the seven
and a half hours after the aftershock is roughly 130 t. Two tanks hold 583 t.
So there is plenty, provided it is not put in above the foot of the crack,
where it runs straight back out.

## Rules

* **`liveBuild: true`**: built while it runs. Pressing CONSTRUCTION is refused
  with the reason.
* **`economy: 'none'`**: no money; the limit on building is the yard.
* **`simSpeed: 60`, `view: 'grid'`**: set on the level.
* **Goal** `survive`, 28,800 s. **Loss**: `maxRelease: 1.0`, or cladding at
  1800 C. Uncovering the fuel does not end the level.
* Random career events are off; everything is in the plant's `scenario` block.

## Tuning knobs

All in `scripts/gen-spent-fuel-pool.ts` unless said otherwise.

| Knob | Now | Effect |
| --- | --- | --- |
| `TERRACE_HEIGHT` | 6.7 m | where the leak stops, against a rack top at +6.66 m |
| `CRACK_AREA` | 0.033 m2 | how fast the pool falls to that level |
| `fuelPower` | 12 MW | the boil-off, so the size of the make-up problem |
| `POOL_SIDE` | 5 m | how much water stands over and among the fuel, so how long it lasts |
| `TANK_A.head` | 1.0 m | the slice of tank A that will run in over the rim by itself |
| `TANK_A.width` | 6 m | how much water that slice is |
| `WAVE_PEAK` | 6.0 m | must stay under the terrace, or the wave takes the tanks |
| pump `ratedHead` (component-presets.ts) | 20 m | must clear the 13 m from sea to rim plus 200 m of pipe |
| `maxRelease` (levels.ts) | 1.0 | how much has to get out before the level is lost |

## Known gaps

* **No `reference.design`**, so "SHOW ME THE ANSWER" is not wired here.
* **The sea tank and the terrain sea are two things.** The wave raises the
  surface but not the suction head of a pump standing in it.
* The control-rod, boron and SCRAM controls show for a plant with no reactor.

---

# History

**2026-12-28: a cover and walls that take heat.** The top of the rack radiates
into the space over it (see [pool-component.md](pool-component.md)). Every plan
ends as before; the losing ones last about ten minutes longer.

The cover falls in at about 23,700 s if nobody acts, two hours after the
release limit has ended the level.

**2026-12-25: the rack in eight sections, 20 MW to 12 MW.** With one
temperature for the whole rack, half-uncovered fuel stayed near 100 C until the
pool was dry. In sections (see [pool-component.md](pool-component.md)) the top
overheats as soon as the froth leaves it. At 20 MW that lost the level at
9500 s, too soon for a first level; 12 MW puts the unfed loss back about where
it was.

Everything below was written about earlier versions of the site: a pool sunk
in a cliff-top bench, 1200 t of tanks, a 12.6 m wave. The reasoning still
holds; the numbers do not.

## Uncovery is not the loss (2026-09-08)

Erick asked for four things after playing it. What changed:

**1. The level readout stopped jittering.** It was the DISPLAY, not the
physics: the pool level moves 0.006 mm per 0.05 s and its mass is constant to
seven figures, but `getLiquidFraction` re-derived the phase split from the mass
quality through the steam tables. At pool conditions the quality is 1.7e-5 and
v_g/v_f is ~15000, so solver-tolerance noise in a quantity that is a hundred-
thousandth of the state came out as a **9.4 cm swing, 7.6 cm frame to frame**.
The node's own liquid level is now synced onto `Fluid.liquidLevelFraction` and
the renderer uses it: **0.35 mm span, 0.01 mm frame to frame**. Two true-zero
fixes came with it - the atmosphere node's dry-air fractions are renormalised
(they summed to 0.9996, so "1 atm" was 40 Pa short of it) and the pool's own IC
air is `101325 - P_sat`, which took the start-up vent ring from +-8.4 kg/s to
+-0.04 kg/s.

**2. The crack is a scripted BURST.** No more crack pipe and crack valve: the
earthquake fires `{ kind: 'burst', id: 'pool', area: 0.0170, elevation: 0.4,
openingHeight: 0.8 }`, which drives the same machinery a pressure rupture does
- one BurstState, one `break-pool` connection, the same discharge to open air
and onto the pad, the same rendering. The leak reproduces the old two-
connection path to within 0.3% (144.2 / 133.5 / 122.8 kg/s at t = 2700 / 3300 /
3900 s, against 143.9 / 133.3 / 122.6). Deleting the crack valve also removed a
liquid-solid 2 m3 node that used to crush dt in the first second of the level.

**3. Running the racks dry no longer ends the level.** The `level` hazard is
gone. The run continues: the pool boils dry, the racks heat, the cladding
burns, and the level is lost on `maxRelease` = 1.0 of the CsI/Xe release index
(about 0.017 mol of caesium-iodine, ~8 TBq - "a genuine release ... this one
makes the news"), with a 1800 C clad-melt backstop. The pool now has a real
radiological inventory: derived from its declared decay heat and a new
`fuelAgeDays` (default 30 days) by running Way-Wigner backwards to the rated
power the fuel came off, then the core model's 700 / 250 mol per GWt. 8 MW at
30 days = a 4.55 GWt core = 3184 mol of noble gas and 1137 mol of CsI-class
volatiles.

**The clock went from six hours to eight.** At six hours a do-nothing run WON -
dry, on fire, forty minutes before the consequence arrived. Eight hours puts
the release inside the level. That in turn exposed the sea tank emptying
(3600 t at 350 kg/s), so it now carries an explicit `volume: 200000` while
keeping its drawn size.

**Unfed timeline** (`SFP_ONLY=1 npx tsx scripts/test-game-levels.ts sfp`):

| t | what |
| --- | --- |
| 2400 s | liner tears, 144 kg/s |
| 5040 s | racks uncovered |
| 18,120 s | pool boils dry |
| 22,320 s | cladding past 900 C, 6.1 MW of oxidation against 8 MW of decay heat |
| 24,020 s | release limit - **level lost**, clad 1174 C, 1.65% of the cladding consumed |
| 28,800 s | clock, if anyone had fed it |

**4. The cladding burns in air as well as steam** - `docs/zircaloy-air-oxidation.md`.
On this level it burns mostly in STEAM, because a one-node pool with no
hydrostatic gas column has no chimney and cannot draw air back in after boiling
purges it. That gap is written up in the oxidation doc; it is the next thing to
fix if air ingress matters.

**The run-dry divergence is fixed**, and none of it was in water-properties:
`fluidHeatCapacity` re-deriving the water state from an ill-conditioned
subtraction, `computeRatesNorm` dividing the mass rate by the water mass alone
instead of the node's whole fluid inventory, and `solveMixtureState` not
recognising the pure-gas limit when the water mass falls below one
representable unit of the node's energy. The unfed level now runs to t =
52,680 s instead of dying at 22,440 s (it ends there in a 4700 C rack, which is
well past anything the model claims to represent).

## 2026-09-08, second pass (branch `sfp-script`)

From a play session. The level itself is unchanged in structure; the pacing,
the wave and three pieces of UI around it are not.

**The aftershock is twenty seconds in.** Forty minutes of watching an intact
pool was forty minutes of nothing; the player now arrives, presses TAKE THE
WATCH, has a moment to look at the plant, and hears the liner go. The
scenario's messages call it an AFTERSHOCK, which is also what the briefing
says to expect. (This shipped as `QUAKE = 20` - twenty SIMULATED seconds,
which at 60x is a third of a second of watching. Corrected to 1200 s on
2026-09-09; see the timeline table above.)

**The wave is bigger and much faster.** +12.6 m (was +5), rising over 180 s,
held 120 s, drained over 240 s (was a 300 s rise and an 80-minute stand). It
now covers everything except the bench, and it is gone in under ten minutes -
so the tanks have to carry the make-up for minutes rather than an hour and a
half, and the shore is workable again almost immediately.

**Re-measured** (`npx tsx scripts/test-game-levels.ts sfp`):

| check | result |
| --- | --- |
| [1] unfed | racks uncovered t=2660 s, boiled dry t=15,780 s, clad past 900 C t=19,960 s (6.1 MW of oxidation), release limit **t=21,680 s**, 1.65% of the cladding gone |
| [2] bench pump | -0.0 kg/s, suction node two-phase at 0.174 bar |
| [3] shore pump | 352.4 kg/s into the pool |
| [4] the answer | sea pump from t=30 s, tank line open 1200..2400 s: min pool level **8.28 m**, peak clad 46 C, no uncovery, shore pump drowned t=1260 s and restarted t=1740 s, tanks gave up 142 t |

## 2026-09-09, the aftershock in wall seconds (branch `fix-freeze`)

`QUAKE` moved from 20 to **1200 s** - the twenty seconds it was always meant
to be, measured on the clock the player sits through rather than the plant's.
Nothing else about the level changed: the offsets carried the rest of the
sequence with them and all four checks pass untouched, with every milestone
1180 s later than the line above.

| check | result |
| --- | --- |
| [0b] timeline | aftershock t=1200 s = 20 s of wall time at 60x, shake + burst, warning +300 s, wave +1200 s |
| [1] unfed | racks uncovered t=3840 s, boiled dry t=18,520 s, clad past 900 C t=22,560 s (3.8 MW of oxidation), release limit **t=23,620 s**, 1.96% of the cladding gone |
| [2] bench pump | -0.0 kg/s, suction node two-phase at 0.173 bar |
| [3] shore pump | 352.4 kg/s into the pool |
| [4] the answer | min pool level **8.36 m**, peak clad 46 C, no uncovery, shore pump drowned t=2440 s and restarted t=2920 s |

The level is still not re-tuned for the wall-clock cost of BUILDING (see the
2026-09-09 note in [[build-queue]]): the 300 m service line is 30 s of the
player's time and the aftershock now lands before it can be finished, which is
probably right but has not been played.

**The canvas used to freeze the moment the level loaded** and that is what
made the aftershock look instantaneous - the picture stopped on an intact
pool while the simulation went on draining it, so the first thing that ever
changed on screen was the toast saying the liner had gone. Root cause was not
in this level: a cold air-blanketed tank hands the renderer 17 mbar of steam
under a bar of air, the colour code read the tank's steam pressure as a TOTAL
and subtracted the air from it, and the resulting negative pressure threw out
of the steam tables mid-frame. `PlantCanvas.render` armed its next animation
frame at the END of the drawing code, so that one throw ended the loop for
the session. Both halves fixed on this branch: `Fluid.steamPressure` (see
`src/types.ts`) makes every producer say which pressure it is carrying, and
both animation loops now arm the next frame in a `finally` without swallowing
the error. Regression: `scripts/test-display-fluid.ts`.

**The earthquake used to fire again every time a dialog was closed.** A live
edit rebuilds the simulation from the plant, and the rebuild called
`initScenarioState` afresh - `fired: 0` - so every event whose time had passed
fired again on the next step. Scenario progress is live state, and
`carryScenarioProgress` in `src/simulation/resume.ts` now carries it across the
transplant (matching the event lists, and saying so loudly if they ever
differ). Regression: the last block of `scripts/test-live-edit.ts`.

**Placing from the yard no longer opens a dialog.** A stock line that names a
design has nothing left to ask: `ComponentDialog.showYardPlacement` builds the
same form, fills it from the design, puts the part on the ground with its
auto-generated name and submits it in the same task, so nothing paints. Generic
lines (no design) still open the full dialog.

**Reactor controls are hidden on a plant that has no reactor.** The rod /
boron / SCRAM panel and the MW-to-grid readout come up only when the plant
holds a reactor vessel, core barrel, fuel assembly or turbine
(`plantHasReactorControls` in main.ts). Derived from the plant, so it is right
in the sandbox too, and a reactor built while the plant runs brings the panel
straight back.

## 2026-09-09, an hour of tanks, and building on the plant's clock

Two changes from a play session, on branch `build-simtime`.

**The tsunami is 54 minutes behind the aftershock** (`WAVE_IN = QUAKE + 54*60`,
the warning at `WAVE_IN - 900`). At twenty minutes the tanks were a formality -
the answer key drew 142 t of 1217 and the shore was workable again almost at
once. An hour of gravity feed against a 100-150 kg/s tear is a real inventory,
and it is also the room the player now needs to *build* in, since a build costs
simulated time rather than the player's.

**Building runs on the plant's clock** ([[build-queue]]): 0.223 simulated
seconds a kilogram, which is the same 0.1 s a metre of service-water line the
rate was always anchored on, measured at this level's own 60x. So the numbers
that matter here are unchanged in the player's seconds and honest in the
plant's: the yard's 300 m of pipe is 30 minutes of plant time (30 s at 60x) and
its pump is 9.4 minutes (9.4 s). A build in progress now pauses when the
simulation pauses and rewinds when the run does.

**The answer key changed shape.** It used to run the sea pump from t=30 s,
which pre-filled the pool and left the tanks topping up a full pool through a
short wave. It now does what the geometry actually forces:

| t | action |
| --- | --- |
| 1260 s | the liner is gone: open the tank make-up valve (gravity, no pump) |
| 5100 s | the sea is back down: start the shore pump |
| 5700 s | the sea pump has the load: shut the tank line |

Re-measured (`npx tsx scripts/test-game-levels.ts sfp`):

| check | result |
| --- | --- |
| [0b] timeline | aftershock t=1200 s = 20 s of wall time at 60x, shake + burst; wave t=4440 s (54 min after), warning t=3540 s (15 min before the water) |
| [1] unfed | racks uncovered t=3840 s, boiled dry t=18,520 s, clad past 900 C t=22,560 s (3.8 MW of oxidation), release limit **t=23,620 s**, 1.96% of the cladding gone - unchanged, the wave never touched it |
| [2] bench pump | -0.0 kg/s, suction node two-phase at 0.173 bar |
| [3] shore pump | 352.4 kg/s into the pool |
| [4] the answer | min pool level **6.68 m** (racks at 4.16 m), peak clad 49 C, no uncovery, shore pump drowned t=4480 s and restarted t=4960 s, **tanks 1216 t -> 743 t: 474 t drawn, 61% left** |

The tank line alone passes ~110 kg/s against a tear that starts at ~144, so the
pool goes on falling for the whole hour - 8.35 m down to 6.68 m at the worst of
it - and then recovers to the rim once the sea pump is on. That is the shape the
level wanted: the gravity feed slows the loss but does not stop it, and the sea
is still the only thing that ends the accident. Check [4] now also asserts the
tanks finish with a margin (>5% of what they started with), so a future change
that quietly drains them fails rather than passing on the pool level alone.

---

## 2026-09-09, the pump has to stand in the sea (worktree `level1-adjustments`)

Erick's asks, from playing it: the yard pump is too big and works from the
shore, which makes no sense; the sea floor should deepen offshore and the pump
should stand on it; the connection dialog's "absolute" elevations were not
absolute; the wave should take what it reaches; the HUD should fold away but
keep the clock and stay off the panels; a pump should start stopped, spew into
a puddle if a line is missing, and be started from its panel; the leak should
stand as a puddle; more decay heat; and a t=0 reset should refill the yard.
The generic mechanics are in [pump-placement.md](pump-placement.md); this is
what they did to the level.

**The yard pump is now a wet-pit machine delivered DRY:** `pump-service-water-lp`
= 120 kg/s at 12 m, NPSHr 1.5 m, motor on a 6 m column, casing full of air,
discharge check valve. Full of air it cannot draw water up to itself, so on the
bench or the shore it sits at 1 atm doing nothing (the old primed pump worked
from the shore because a primed pump 1.7 m above the water is fine - the
physics never disagreed with it; NPSH is not what stops it, priming is).
Standing in the sea the water walks in, the air goes up the discharge, and it
lifts ~84 kg/s to the pool's RIM. Too far out and the sea is over the motor:
drowned before it starts. The discharge check is what lets a stopped pump sit
in the sea without the pool's air seeping down the line into it, and without
the pool siphoning back through it.

**The map:** the beach face now ends at -2 m and a shelf shelves to -3.5 m
over the next 28 m (x = 234..262), then the floor drops to -9 m at the map's
edge. The shelf is kept under 3.7 m of water on purpose: a dry casing filling
through a 12" line with more than ~0.4 bar behind it hits liquid-solid hard
enough to burst (a phantom-gas artifact - see the placement doc); off the
shelf the motor is under water anyway. The sea tank's `elevation` follows the
sloping floor so its base stays at -4 m, and its nozzle is 2 m under the
surface (it used to be AT the surface and drew half air).

**The pool's make-up nozzles moved to the rim.** A nozzle under the water was
a siphon the moment the pump stopped: a 12" line from the pool ten metres
above the sea drained ~440 kg/s back through an idle pump. Real make-up lines
discharge above the water for exactly this reason. Consequence: the sea pump
lifts to 12.7 m whatever the level, so its delivery does not grow as the pool
empties - it is the make-up that never runs out, not the one that keeps up.

**The pad is a shallow dish** (0.3 m at the pool, flat at its edges where the
tanks and the yard stand) and the terrain's infiltration is 3e-5 m/s: the
leak now stands as a puddle around the pool that grows to ~500 m3 over the
first hours and shrinks as the tear slows. On a flat pad at the default 1e-4
no puddle ever stood (the whole 8100 m2 drank 810 kg/s).

**UPDATED 2026-09-12 - the tear, the trough and the yard.** The dish is gone:
the pad is flat with a 0.35 m TROUGH along its west edge (x = 20..40 m), and
the tear is one long crack up the pool's WEST wall, from 0.3 m above the foot
of the racks (0.8 m) to the rim (10.5 m), facing west (scripted burst
`bearing: 270`). The spray goes west and so does the water - the puddle
stands in the trough on the side the pool is leaking from, not in a ring
round it. The pool now stands on the flat 13.0 m bench (its rim was 12.7 m in
the dish). The supply yard moved to (60, 100), north of the pool, so the 2.5D
camera (which looks north) sees the pool past it. **Not re-tuned**: the crack
keeps the old 0.0170 m2, and see the note below on how the leak's head is
priced for a tall opening.

**Decay heat 10 MW** (was 8). Unfed: racks uncovered t=3840 s, dry t=16,640,
clad past 900 C t=19,740, release limit **t=20,640 s** (was 23,620).

**The answer changed shape again.** The sea pump cannot beat the tear on its
own (~84 kg/s against ~105 at the rack top), so the tanks are not a bridge to
it - they are the other half of the make-up for the whole watch, and the play
is to THROTTLE them to the shortfall so that 1200 tonnes lasts eight hours.
Check [4]: tank line open at 1260 s, sea pump on at 5100 s (it stood in the
sea through the wave, stopped - the wave rule names it as a casualty at
t=4520 s, which is why a player builds it AFTERWARDS), tank valve to
`SFP_ANSWER_TANK_THROTTLE` at 5700 s.

Measured (`npx tsx scripts/test-game-levels.ts sfp`):

| check | result |
| --- | --- |
| [1] unfed | uncovered 3840 s, dry 16,640 s, clad past 900 C 19,740 s, release limit 20,640 s |
| [2] bench / shore | 0.0 kg/s, casing still 1.013 bar of air (a stagnant hanging interface, nothing moves) |
| [3] in the sea (x=236, 2 m) | 75.9 kg/s at t=120 s (84 steady), casing primed, motor 4.3 m above the sea |
| [2] too far out (x=282, 7 m) | drowned before it starts; 0.0 kg/s |
| [4] the answer | tank line open 1260 s, sea pump on 5100 s, tank valve to 30% at 5700 s: min pool level **4.32 m** (racks at 4.16), no uncovery, peak clad 50 C, sea pump ~84 kg/s from 5100 s to the end, tanks 1216 t -> 156 t (13% left), puddle peaked ~450 m3. At 50% the tanks ran dry at ~21,700 s and the racks uncovered for the last 50 min; at 35% they ended under the 5% margin. |

**Still open:** the phantom-gas fill (the proper fix is the vapour-space
partial pressure, its own piece of work); the fill slam past ~0.4 bar of
head; the pump's drawn height is ~1 m while its motor stands 6 m up.

---

## 2026-09-10, the air is modelled (worktree `gas-space`)

Erick approved pricing a node's non-condensible gas over its vapour space
instead of the whole node (see "The gas lives in the vapour space" in
[pump-placement.md](pump-placement.md)). Two things it did to this level:

* **The yard pump primes for real.** A dry casing standing in the sea floods
  at ~115 kg/s, its air vents up the discharge through the check valve, it
  is liquid-full in a minute with under a mole of air left, no slam (peak
  1.7 bar at 2 m, 3.3 bar at 4.6 m), and the started pump lifts ~75 kg/s to
  the rim. The sea-floor shelf no longer has to protect a phantom.
* **The storage tanks got roof vents.** An unvented tank draining now pulls
  a vacuum over its own water - as a real sealed tank would - and the
  gravity feed quit after 250 t. Both tanks vent to the atmosphere at their
  roofs (`tank-a-vent`, `tank-b-vent` in the generator).

Measured (`npx tsx scripts/test-game-levels.ts sfp`):

| check | result |
| --- | --- |
| [1] unfed | uncovered 3800 s, dry 16,620 s, clad past 900 C 19,720 s, release limit 20,620 s |
| [2] bench / shore | 0.0 kg/s, casing still 1.013 bar of air |
| [3] in the sea (x=236, 2 m) | 67 kg/s at t=120 s (still ramping), casing >98% liquid, motor 4.3 m up |
| [2] too far out (x=282, 7 m) | drowned; 0.0 kg/s |
| [4] the answer (tank valve 30%) | min pool level **4.50 m** (racks 4.16), no uncovery, peak clad 47 C, sea pump 72-112 kg/s, tanks 1216 t -> 158 t (13% left), puddle peaked ~440 m3 |
