# Heat exchangers in sections (counterflow)

`tubeModel: 'sectioned'`. Code: `src/simulation/operators/sectioned-exchanger.ts`.
Tests: `scripts/test-sectioned-exchanger.ts`.

## What the lumped exchanger does

`Q = h A (T_metal - T_node)` on each side, one metal temperature, one node a
side. A node is well mixed, so its temperature is that of what leaves it: the
duty runs on outlet against outlet. The cold stream can never leave hotter than
the hot one leaves, however much surface there is. It has worked this way since
the first commit. LMTD was only ever in the condenser.

With a boiling or condensing side that is a modest error, as that side is at
one temperature anyway. With gas on one side and salt on the other it is the
difference between one exchanger and four in series.

## What this does

The tube metal is in ten zones along the tubes. Each side's stream is marched
over them from the temperature it arrives at, in the direction its nozzles say
it runs. Within a zone the metal's temperature is a straight line through its
neighbours'; ten such zones give the analytic effectiveness to 0.0005 up to
NTU 20 (without the line, 0.05). Counterflow, parallel flow and the change from
one to the other on reversal all follow from the directions.

There is still one flow node a side. It holds the **mean** of its stream, and a
line draws what the stream is at that line's nozzle (`FlowNode.streamProfile`),
as the once-through boiler's shell does.

With no flow, each zone of metal trades heat with the node by the lumped law
and natural convection, and the sum is exactly the lumped one. The two laws are
one formula, so nothing steps as a flow stops or turns round.

## What was considered instead

- **LMTD or effectiveness-NTU on the node temperatures.** Nothing passes at zero
  flow, LMTD is undefined when a stream reverses or the ends are equal, and the
  metal has no heat capacity. A lumped law would have to be blended in.
- **The node at the outlet temperature.** The duty jumps when a flow reverses.
- **Several flow nodes a side.** Each is well mixed, so the answer converges
  slowly in their number, and each is a pressure and flow unknown with a short
  transit time.

## Which way the streams run

From the nozzles. Straight and helical tubes: the two tube ports are the two
ends. The shell's nozzles are placed by their heights (upright) or as drawn.
Shell nozzles all at one place are refused when the plant is built, since the
direction could not be told.

A U-tube's two legs stand side by side, so it is one shell pass and two tube
passes. Its effectiveness stops at 0.586 for equal streams.

## Approximations

- **Boiling and condensing.** A two-phase side is at its saturation temperature.
  The stream's own ramp fades out as the circulation that phase change drives,
  `sqrt(2 g H drho / rho / K)` with `K = 1.5 + 0.02 L/D`, exceeds the flow
  carried. This is an estimate, not a correlation. It only affects sides with
  both phases of one substance present.
- **Each stream's specific heat is constant along the tubes**, at the node's
  temperature. Steam condensing out of a gas stream is in the film's heat but
  not in how the stream's temperature falls.
- **The node's mean is an arithmetic one over surface**, so a gas's mass in the
  exchanger is that at its mean temperature.
- **The shell is unbaffled**: the stream runs along the tubes, and bundles side
  by side each pass an equal share of it. What it costs in pressure is its
  friction along the tubes (a helical bank's is its row loss).
- **The step-mean duty holds each film fixed.** The slopes given to the stiff
  solve leave out how a film changes with its fluid's temperature (up to 15% of
  a slope in salt). That is the accuracy of a long step, not of a steady state.

## The solver

Each bundle's ten metal zones and both its fluids are taken together in the
stiff wall exchange, with every duty's slope in every temperature
(`generalMeanDuties`). It is not symmetric, so it goes by the matrix
exponential rather than by eigenvectors. Nodes with a profile are left out of
the implicit energy advection, which assumes a node's outflow is at its own
temperature.
