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
  the ice; at 0 °C what conduction cannot carry in melts it.
- **Meltwater on the baskets** (`filmRunoff`): a film at 0 °C that runs down from level to
  level as fast as its thickness lets it (Nusselt), and joins the gas's node only
  where it falls off the lowest. In a blowdown some 5 t of it is on its way at a
  time. Condensate is not in it: that stays with the gas until it drains.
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

The number of levels hardly matters (measured before meltwater had a film of its own). In the preset's break, 1, 2, 3 and 4 levels
come within 0.01 bar of each other at 74 s; 1, 2 and 4 do again at 134 s starting
from 8% of the ice; and 8 were no better than 4 early on, at three times the run
time. A bed that condenses too little fills with steam, which raises its
coefficient until it keeps up. What levels do change is the gas leaving at the
top (60 °C with 2, 51 °C with 4) and how finely the melting shows. Not tried: a
slow boil-off, or a level melted bare.

The ice is rough (`ICE_ROUGHNESS`, a guess) to the drag and to forced
convection alike (`roughWallFactor`). That tells at the bottom of the bed, where
the steam comes in fast; higher up natural convection does the work.

## Hydrogen

`scripts/probe-ice-hydrogen.ts`: the preset's containment, bed and fans alone, fed 20 kg/s of steam from the
start and 500 kg of hydrogen between 5 and 25 minutes, all into the lower room.
Design pressure is 1.84 bar absolute, and this building bursts at 3.2.

| Fans | Lit | H2 when fed: lower / bed / upper | Highest in the rooms | In the bed |
|---|---|---|---|---|
| off | never | 23 / 34 / 3 % | 1.64 bar | |
| on | never | 14 / 17 / 13 % | 1.43 bar | |
| off | everywhere, from 5 min | bed at 2-16 %, out of oxygen by the end | 1.46 bar | 1.46 bar |
| on | everywhere, from 5 min | 3-4 % in the bed and below, 2 % above | 1.39 bar | 1.39 bar |
| off | the bed, at 25 min | 22 / 32 / 3 % | 2.44 bar | 6.3 bar |
| off | everywhere, at 25 min | 22 / 32 / 3 % | 2.63 bar | 6.3 bar |
| on | everywhere, at 25 min | 14 / 16 / 13 % | 2.87 bar, and the deck fails | 2.8 bar |

- The bed takes the steam out and leaves the hydrogen. The lower room is nearly
  inert with steam while the gas among the ice, from the same break, is well
  inside the detonable range.
- Fans spread it, which is only safe if it is lit early. Lit late, the whole
  building burns at once.
- The flame crosses the bed in hundredths of a second
  (`operators/flame-acceleration.ts`): the baskets stir and fold it, and it goes
  nearly as fast as the burnt gas can leave behind it. Lean gas is left alone: at
  4% it goes at 1-3 m/s, in the bed as in the open. Before, every flame went at the
  laminar speed, the bed took five seconds to burn and the rooms peaked at 1.69 bar.
- The flash melts over a tonne of ice, and that water stays on the baskets, out of the
  flame. When it went straight into the gas's node, which has one temperature for
  water and gas, it boiled at once, took seven times the heat that melted it, and
  the rooms peaked at 1.83 bar. By hand, all the bed's oxygen burning at once comes to
  about 3.3; with the ice taking no heat the model gave 2.94. The film is held at 0 °C, so
  it boils none of itself off in the flame, which a real one would a little.
- The film also costs the bed some of the cold it had in a blowdown: in the test's
  small building the peak went from 2.13 to 2.25 bar.
- **Detonation is announced, not simulated** (`operators/detonation.ts`): a flash, a shake and
  a message when a flame would be choked by the sound in its own burnt gas with room for
  three detonation cells, which is when it happened in the FLAME channel.
  Lit at 25 min the bed goes over, at both levels without fans and at the lower one
  with them, and the rooms do not. Lit from 5 min nothing does.
- A room burns as one mixture, burnt and unburnt together, so the flame slows as
  the average gets leaner and leaves some oxygen that a real one would have used.
- The flame gets from one room to the next only with hot gas flowing. Lit in the
  bed alone, the upper room's 4% does not burn; lit everywhere the rooms reach 0.2 bar more.
- There are no igniters to build. Those above were small surfaces held at
  1200 K, put in by the script.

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
