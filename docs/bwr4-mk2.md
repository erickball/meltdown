# The BWR/4 Mark II preset

A full-size BWR/4 (3293 MWt, 764 bundles) in a Mark II containment, loosely
Limerick. `src/presets/bwr4-mk2.json` is written by `scripts/gen-bwr4-mk2.ts`:
change the generator, not the JSON. `scripts/test-bwr4-mk2.ts` runs it.

## Where the numbers come from

Checked against public sources: 3293 MWt, 764 bundles of 62 rods, 185 control
rods, 14.16 Mlb/h of steam, a cone over a cylinder, 55 psig design pressure,
four vacuum relief assemblies.

**Everything else is from memory of FSAR-type data and has not been checked**:
vessel elevations and bores, containment volumes, pool depth, the 87 downcomers
and their submergence, recirculation and jet pump flows, ECCS flows and heads,
relief valve setpoints and capacity, and every setpoint and delay of the trip logic
below. The NRC's PDFs could not be read when this
was written. Check a number before leaning on it.

## What it does

| | Preset | Design |
|---|---|---|
| Power after 65 s | 3342 MW, still falling | 3293 MW |
| Dome pressure | 70.2 bar | 70.3 bar |
| Core flow | 12 570 kg/s | 12 600 kg/s |
| Jet pumps: suction flow to drive flow | 1.9 | 1.94 |
| Largest power on the way (at 3.3 s) | 115 % | trip at 118 % |

Recirculation pumps tripped at power, a minute later, with the rods left to hold power:

| | Core flow | Jet pumps |
|---|---|---|
| One pump | 6 600 kg/s, 53 % | the idle loop's run backwards, some 1 100 kg/s |
| Both | 3 900 kg/s, 31 % | natural circulation through all 20 |

Left to the trip logic:

- **Steam lines shut**: scram at once, Level 2 about 9 s later, HPCI and RCIC on and the
  recirculation pumps off. Level 8 stops them within a minute.
- **Recirculation suction break** (one end of a 0.66 m pipe): the drywell pressure
  scrams it and starts HPCI, core spray and LPCI within half a second, and Level 1 shuts
  the steam lines some 10 s later. The drywell peaks at 3.35 bar (34 psig), core spray goes in
  from about 27 bar and LPCI from about 10, and the core is filling again by 120 s, when ADS
  opens with little left to do. The cladding never heats up.

With the logic inhibited, the steam lines shut, scrammed and without feed, the pressure
climbs and the four 1130 psig valves lift about a minute later, then cycle on decay heat.

## How to drive it

Rods, dome pressure (governor, then bypass), feedwater, the heater's level and a
scram on power, fuel temperature and core flow are automatic. So is this, each in a
trip logic cabinet in the control building:

| Cabinet | Trips on | Does |
|---|---|---|
| `ctl-trip-1` | Level 3, drywell 1.68 psig, dome 1055 psig, steam line valves under 90 % open | scram |
| `ctl-start-1` | Level 2 or drywell 1.68 psig, while the dome is over 100 psig | HPCI to automatic |
| `ctl-start-2` | Level 2 | RCIC to automatic, recirculation pumps off |
| `ctl-start-3` | Level 1 or drywell 1.68 psig | core spray and LPCI pumps on |
| `ctl-high-1` | Level 8 | HPCI, RCIC and feed off |
| `ctl-isolate-1` | Level 1 or steam line under 756 psig, for 3 s | steam line valves shut, feed off |
| `ctl-ads-1` | Level 1 and drywell 1.68 psig with a low-pressure pump running, for 105 s | `val-srv-2` open |
| `ctl-ads-2` | Level 1 with a low-pressure pump running, for 525 s | `val-srv-2` open |
| `ctl-isolate-2`, `-3` | dome under 100 psig; under 60 psig | HPCI off; RCIC off |

Levels 8, 3, 2 and 1 are +54, +12.5, -38 and -129 in from instrument zero, here 14.77,
13.72, 12.43 and 10.12 m from the bottom of the vessel. To fail a system, INHIBIT its cabinet; ACTUATE
does by hand what the cabinet would. A cabinet acts once when a condition comes in, so
what it started can be stopped by hand. By hand:

| To do this | Use |
|---|---|
| Break a recirculation suction line | `val-break-1` |
| Isolate the steam lines | `val-msiv-1` |
| Depressurize (ADS) | `val-srv-2` |
| HPCI, RCIC | `ctl-hpci-1`, `ctl-rcic-1` to automatic |
| Core spray, LPCI | `cs-pump-1/2`, `lpci-pump-1/2` |
| Vent the wetwell | `val-vent-1` |

## What is not as built

- **Jet pumps** are one bank of ten to a loop. A bank is one body of water, so its
  ten pumps always do the same. The losses in the risers and under the fuel were
  chosen to give the design flows; the pumps' own sizes and losses were not.
- **The vessel outside the shroud is one boiling node.** Water going down the
  annulus cannot be colder than the steam over it, so the feedwater goes to the
  jet pumps and the recirculation suction instead of a ring, in the shares the
  water does. Shut off the feed and those pumps are soon short of suction head.
- **The annulus is a plain prism**, without the shroud's room taken out: some
  15 % too much water, and a level that moves about half as far as it should.
- **No dryers.** The separators pass about a tenth of the steam's weight in water, as
  real ones do, and it goes on to the turbine. Feed flow is that much too high.
- **The trip logic is one channel to a function**, not one-out-of-two-twice, and it
  needs no reset. There is no isolation on high steam flow (the first second of a run
  would trip it), the 3 s on the steam line valves stands for their stroke, and core spray
  and LPCI have no low-pressure permissive: their check valves hold until they can inject.
- **No pool cooling and no drywell coolers.** The hot equipment in the drywell is
  insulated, and still warms it by 7 K and 0.02 bar in the first 7 minutes at power. Left
  for long enough (over half an hour, going by that) it would reach the high drywell trip.
- **The containment** is two cylinders with the real free volumes. The wetwell is a
  tank, because only a tank keeps its water and its gas at temperatures of their own.
- **Lumped**: four steam lines and their valves as one; relief valves in groups of 4,
  5 and 5; two pumps to each ECCS pump; 87 downcomers as one line.
- **Turbine side**: one bleed and one open feedwater heater.
- The feedwater heater's hot water flashes into the vessel when that falls below some
  20 bar, and there is more of it than in a real feed train.

It runs at about the speed of real time.

## What it needed from the simulation

All optional, and nothing changes for a plant that does not use them, but for the
levels of a core, the line that ends under water and the aerosol, which hold everywhere:

- `inletTemperature` on a core of several levels: its lower levels start with water
  still warming up, not boiling.
- The jet pump (`src/simulation/operators/jet-pump.ts`, `scripts/test-jet-pump.ts`).
- Aerosol settles in closed form once a step (`src/simulation/operators/aerosol.ts`). As a
  rate, it made 931 kg of caesium iodide in a core level the ECCS had just filled.
- Trip logic (`src/simulation/trip-logic.ts`, `scripts/test-trip-logic.ts`), a cabinet
  anyone can build: Controllers, Trip Logic.
- Thermal insulation on vessels, pipes, valves and pumps (`insulationThickness`).
- The lines between a core's levels start with the flow given to the lines into it.
  From nothing, water piled up half way and the power went to 160 % in 0.2 s.
- Water standing part-way up a line between a pool and a gas space stays in the line.
  The pressure solver used to pass it on, and the pool crept up 13 m of vent into the drywell.
