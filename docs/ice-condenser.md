# The ice condenser

A ring of wire baskets full of ice between the lower and upper rooms of a
containment. A break fills the lower room with steam, the steam pushes the
lower doors open and condenses on the ice, and only air comes out on top. The
building can then be small and weak (12 psig design), and the price is that it
has little room for hydrogen to burn in.

Component `iceCondenser`, geometry in `src/ice-condenser-geometry.ts`, physics
in `src/simulation/operators/ice-bed.ts`, preset
`src/presets/ice-condenser.json` written by `scripts/gen-ice-condenser.ts`.

## What it is made of

- **Two levels of gas** (`ICE_LEVELS`), flow nodes one above the other. The
  lower goes by the component's own id and has the plenum in it; the upper is
  `<id>-z2`. Two is enough for the bottom to melt first (see below). The bed's
  space comes out of the rooms of the building it stands in.
- **Ice at each level**, a thermal node `<id>-ice-<k>` whose mass falls as it
  melts. The surface is loaded with the baskets' own and falls in proportion to
  the ice left at that level.
- **A face between them.** Condensation on the gas side (the same film and
  noncondensible-gas treatment as any other wall), conduction into the ice on
  the other. The face is solved for each time. Below 0 °C all the heat warms
  the ice; at 0 °C what conduction cannot carry in melts it. Meltwater joins
  the condensate in the film, and leaves into the gas's node as water at 0 °C.
- **Doors** are check valves on whatever is connected to the `inlet`, `outlet`
  and `drain` ports, with the cracking pressures in the dialog.

It works in any building divided by a floor. Deck leakage, return fans, spray
and drains are ordinary connections and pumps.

## How well it condenses

The coefficient is well under Uchida's for the same steam and air, mostly
because the wall is at 0 °C. At 85 °C and 1.8 bar in still gas the model gives
90% of Uchida's with the wall 10 K below the gas, and 50% with it at 0 °C.
Steam gets to the wall by diffusing through air, and the pull is the difference
in steam between gas and wall. A wall at 40 °C already has most of that; ice
gains little more steam but divides it by twice the degrees. Uchida's fit has
no wall temperature in it.

The number of levels hardly matters. In the preset's break, 1, 2, 3 and 4 levels
come within 0.01 bar of each other at 74 s; 1, 2 and 4 do again at 134 s starting
from 8% of the ice; and 8 were no better than 4 early on, at three times the run
time. A bed that condenses too little fills with steam, which raises its
coefficient until it keeps up. What levels do change is the gas leaving at the
top (60 °C with 2, 51 °C with 4) and how finely the melting shows. Not tried: a
slow boil-off, hydrogen passing through, or a level melted bare.

The ice is rough (`ICE_ROUGHNESS`, a guess) to the drag and to forced
convection alike (`roughWallFactor`). That tells at the bottom of the bed, where
the steam comes in fast; higher up natural convection does the work.

## What is left out

- The chillers, and heat leaking in through the walls.
- Doors part open, and gas going both ways through an open one.
- The space the ice leaves behind as it melts.
- Channels melting through the bed: a level melts evenly all round.
- Walls of its own. It has no burst state.
- The velocity heads lost between levels (1) and the roughness of the bed
  (10 mm) are guesses, not from drawings.

## Where the preset's numbers come from

Seen in NRC documents (search extracts, not the documents themselves): 1,944
baskets, 24 bays of lower doors, technical-specification minimum 2.08 million
lb of ice, 12 psig design.

Remembered, not checked: baskets 12 in by 48 ft, containment about 35 m across,
compartment volumes, door areas, 1 lb/ft² to open the doors, two 40,000 cfm
return fans, two 4,750 gpm spray trains (one pump here).

Different on purpose: the shell is reinforced concrete, as at D.C. Cook, where
Sequoyah's is steel. A building here is one material throughout, and a steel
one would have a solid steel deck. The reactor, steam plant and controls are the
4-loop preset's. Fans and spray wait for the operator; the real ones start by
themselves.
