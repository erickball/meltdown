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
relief valve setpoints and capacity. The NRC's PDFs could not be read when this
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

- **Steam lines shut, scram, no feed**: the pressure climbs and the four
  1130 psig valves lift about half a minute later, then cycle on decay heat.
- **Recirculation suction break** (one end of a 0.66 m pipe), steam lines shut,
  core spray and LPCI started by hand at 25 s: the drywell peaks at 3.4 bar
  (34 psig), core spray goes in from about 25 bar and LPCI from about 13, and the
  core is filling again by 120 s. The cladding never heats up. Shut down by 0.087
  once the core is full of water.

## How to drive it

Rods, dome pressure (governor, then bypass), feedwater, the heater's level and a
scram on power, fuel temperature and core flow are automatic. Nothing else is:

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
- **No logic on level or drywell pressure**: no automatic ECCS, ADS or isolation, no
  scram on either.
- **No pool cooling and no drywell coolers.** The drywell warms and its pressure
  creeps up at power: 30 K and 0.07 bar in the first few minutes.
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
last, which holds for any core of several levels:

- `inletTemperature` on a core of several levels: its lower levels start with water
  still warming up, not boiling.
- The jet pump (`src/simulation/operators/jet-pump.ts`, `scripts/test-jet-pump.ts`).
- The lines between a core's levels start with the flow given to the lines into it.
  From nothing, water piled up half way and the power went to 160 % in 0.2 s.
