/**
 * PebbleSpillRateOperator - pebbles draining out of a pebble bed through a
 * break, and the heap they make where they land.
 *
 * WHERE PEBBLES CAN GET OUT. A pebble bed sits on a bottom reflector with a
 * discharge (defuel) chute running from the bottom of the bed down through
 * every boundary below it. Two kinds of break let pebbles out:
 *   - a hole in the bed's OWN boundary (the core barrel) at any height: the
 *     pebbles above the hole run out through it, and the bed's surface
 *     falls toward the hole;
 *   - a hole in an ENCLOSING vessel at or below the bottom of the bed: that
 *     severs the chute, and the bed drains through the vessel's opening.
 * A core whose defuel chute is a pipe of its own (pebble-chute.ts) has it
 * instead of the one supposed here: a hole anywhere in that pipe drains the
 * bed, no faster than the pipe's bore passes pebbles, into the room the pipe
 * stands in - and a hole in the vessel lets out gas only.
 * A break higher up an enclosing vessel lets gas out but no pebbles - the
 * barrel is still in the way. The pebbles land in whatever region the
 * break opens into (the break connection's target), on a heap of their own.
 *
 * HOW FAST. Granular discharge through an orifice does not depend on the
 * head of material above it (the bed arches and carries its own weight on
 * the walls), and follows the Beverloo law:
 *
 *   W = C rho_bulk sqrt(g) (D_o - k d)^(5/2)       C = 0.58, k = 1.5
 *
 * (Beverloo, Leniger & van de Velde 1961; Nedderman, "Statics and
 * Kinematics of Granular Materials", 1992, ch. 10 - C 0.55-0.65 and k
 * 1.3-1.6 for spheres). It goes to zero continuously as the orifice closes
 * down to ~1.5 pebble diameters, so a ~60 mm nozzle break passes gas but
 * not 60 mm pebbles, which is the jamming every pebble-bed designer relies
 * on. The flow stops when the pebbles above the hole run out: it is scaled
 * by movable/(movable + rho_bulk D_o^3), the last term being the mass of
 * the flowing zone just above the orifice - with less than that left, the
 * hopper is no longer full enough for Beverloo to hold.
 *
 * BOOKKEEPING. Pebbles leave as whole pebbles: kernel and matrix mass go in
 * the bed's own proportion, each at its node's temperature, and the
 * matrix's graphite burn-off rides along with it. Fission-product inventory
 * stays booked on the core's kernel node (FissionProductReleaseOperator and
 * HeatGeneration share it out over the bed and the heaps by kernel mass,
 * via meltLocations) - so spilled kernels keep their decay heat and outgas
 * into the room they are in. Neutronics reads the fuel that has left as
 * relocated fuel (shutdown worth), and the bed's heat paths shrink with the
 * pebbles still in it (scaleWithMassOf).
 *
 * THE HEAP. A cone of loose pebbles at their angle of repose, divided into
 * nested self-similar shells (see THE HEAP'S SHELLS), each with its own
 * matrix and kernel node. Heat leaves by three routes:
 *   - shell to shell, through the packed-bed effective conductivity (the
 *     same Zehner-Schlunder + radiation correlation the core's bed uses,
 *     with the room's gas in the voids);
 *   - from the outermost shell only, the room fluid's own natural-convection
 *     (or condensation / liquid) coefficient plus gray-body radiation to the
 *     room, which a lumped room can only represent by its fluid temperature;
 *   - and from EVERY shell, the buoyant draught the pile drives through
 *     itself (see BUOYANT GAS FLOW THROUGH THE PILE).
 *
 * The draught is what decides how a big pile behaves, and it is not close:
 * for a 40 t pile with 400 kW of decay heat in a 27 C building it carries
 * 382 kW of the 400, against 18 kW leaving the surface by convection and
 * radiation and essentially nothing crossing between shells by conduction. A
 * permeable bed of 60 mm spheres ventilates itself far better than it
 * conducts. What is left is a real gradient: the middle settles ~72 K above
 * the surface, which is the number a lumped heap could not produce.
 *
 * How hot the SURROUNDINGS are decides this completely, which is worth
 * knowing before reading any of these numbers. The same pile inside a
 * reactor vessel sitting at 260 C has only a few K of gradient, because it
 * barely has to work to reject its heat. The interesting case is the cold
 * building. The same flow carries oxygen IN, which is what feeds the fire
 * (GraphiteOxidationRateOperator, against the room's oxygen) - and the
 * oxidant reaches only part of the pile, which is what
 * heapOxidantReachFraction works out.
 *
 * WHAT THE VIEW DRAWS. `pebbleSpillFlows` and `pebbleHeapStates` are the whole
 * interface the drawing uses (render/pebble-spill-fx.ts): the discharge is
 * computed once, here, so the stream of pebbles on screen is the stream the
 * operator is taking out of the bed, and the cone drawn on the floor is the
 * cone the heap's cooling is computed from.
 *
 * NOT MODELLED (on the todo list):
 *  - heat CONDUCTED into the floor the heap stands on. The floor blocks the
 *    draught - that is why the gas has to enter through the sloping surface -
 *    but it takes no heat, so the concrete under a pile cannot degrade, which
 *    is the first thing that would.
 *
 *    THE NODE TO USE ALREADY EXISTS and no second concrete model is needed.
 *    The factory builds `${buildingId}-basemat` for any building a core's
 *    vessel stands in, with real concrete properties (cp 880, k 1.5, mass =
 *    footprint x basemat thickness x 2 x concrete density, the doubling being
 *    a notional layer of silicate ground below the structural slab). It is
 *    created by the FACTORY, not when MCCI starts, so it is there whether or
 *    not anything ever melts.
 *
 *    McciRateOperator already uses it both ways a heap would want: its MASS
 *    records erosion (basematErodedDepth reads initialMass - mass, and
 *    burst-operator reads that for melt-through), and its TEMPERATURE is
 *    already driven by exactly this kind of path - `if (debris.temperature >
 *    basemat.temperature)` conducts Q into it through nodeHeatCapacity. The
 *    ablation term is separate and keyed to a FIXED decomposition temperature
 *    with the heat going into H_decomp rather than into warming the slab, so
 *    sensible heating and decomposition coexist on one node already. A heap
 *    conducting into it would be a third user of the same node, not a rival
 *    model of concrete.
 *
 *    So the work is: a conduction path from the heap's floor footprint (pi R^2,
 *    which heapGeometry already gives) into that node, following MCCI's
 *    pattern. Graphite at ~1000 K will never reach the ablation temperature,
 *    so the existing ablation term simply stays dormant - but it would be
 *    there if a pile ever did get that hot.
 *
 *    DEFERRED DELIBERATELY: how this should be wired may change once floors
 *    ABOVE GRADE exist. `${buildingId}-basemat` is the ground slab, with
 *    silicate earth under it; a heap spilled onto an upper floor stands on a
 *    structural deck with a room underneath, which conducts both ways and has
 *    no earth behind it. Whatever does this should take the floor it is
 *    standing on as a parameter rather than assuming the basemat.
 *  - the bed's coolant volume growing as it drains, and room volume taken up
 *    by the heap. These are one mechanism - solid displacing fluid - and NOT
 *    the easy fix they look: `node.volume` is read directly as the fluid
 *    volume in ~100 places, including the pressure solver and the OTSG, so it
 *    needs a nodeFluidVolume() migration of its own.
 *  - participating media. Steam, CO and CO2 all absorb in the infrared and a
 *    fire makes all three, so a smoke-filled room should intercept some of
 *    the heap's radiation; none of it does. (Soot specifically is NOT the
 *    gap: graphite oxidation goes straight to CO/CO2 with no pyrolysis, so it
 *    makes no soot. Entrained graphite fines would radiate, but fines
 *    production is not modelled either.)
 *  - view factors within the room: the heap radiates to one area-weighted
 *    enclosure rather than to each surface it can see. A deliberate choice,
 *    not an oversight - the enclosure is taken as all wall.
 *  - the oxidant's penetration depth uses the gas-film sink alone, not the
 *    film in series with the reaction kinetics. MEASURED against the series
 *    form, with the pile stagnant and the kinetics as graphite-oxidation
 *    builds them:
 *
 *      600 K  1.16 cm vs 18.2 m   (1565x too shallow)
 *      800 K  1.16 cm vs 9.15 cm  (7.9x)
 *     1000 K  1.16 cm vs 1.51 cm  (1.30x)
 *     1200 K  1.16 cm vs 1.21 cm  (1.04x)
 *     1700 K  1.16 cm vs 1.17 cm  (1.00x)
 *
 *    The tell is that the film-only depth is 1.16 cm at EVERY temperature:
 *    h_m goes as D_m and the sink is a_v h_m, so the temperature cancels. A
 *    penetration depth with no temperature dependence cannot be right for a
 *    reaction whose rate spans ten orders of magnitude over this range.
 *
 *    It also contradicts this model's own principle. The header of
 *    graphite-oxidation makes a point that the halving of apparent activation
 *    energy in zone II is DERIVED and never written down - but the same
 *    reaction-versus-diffusion transition exists at the PILE scale, and
 *    film-only pins the pile permanently in the diffusion-limited zone. Total
 *    burn goes as lambda k_kin: film-only gives k_kin, the series form gives
 *    sqrt(k_kin), so the pile-scale apparent activation energy comes out
 *    DOUBLE below ~1000 K.
 *
 *    Above ~1200 K - the fire regime, where the burn is mass-transfer limited
 *    and the absolute rates matter - film-only is right to within 4%, which
 *    is why this has not shown up as a wrong answer anywhere. What it gets
 *    wrong is a COOL pile: modelled as burning only at its skin when oxygen
 *    actually permeates all of it, which matters for where burn-off
 *    accumulates over long times and for the approach to self-heating.
 *
 *    The fix needs the kinetics - which live in graphite-oxidation, with the
 *    pore structure and the Thiele modulus - reachable from here. That is the
 *    reason it has not been done, not the physics.
 *
 * Done since this list was last written, in case the history is confusing:
 * the oxygen DOES now deplete shell by shell (heapOxidantReachFraction), and
 * spilled TRISO particles DO now age on their own damage integral at their own
 * temperature (FissionProductReleaseOperator). What is still shared there is
 * the fission-product INVENTORY, not the damage.
 */

import {
  SimulationState, ConvectionConnection, ThermalNode, FlowNode, simulationConfig,
} from '../types';
import { FP_SPECIES } from '../fission-products';
import { RateOperator, StateRates, createZeroRates, ThermalNodeRates } from '../rk45-solver';
import { nodeHeatCapacity, vaporWallHeatTransfer, liquidWallHeatTransfer, pieceFraction } from './rate-operators';
import { nodeLiquidLevel } from './control-system';
import {
  A3_3, graphiteSpecificHeat, PEBBLE_BED_VOID_FRACTION,
  fuelPebbleBedConductivity,
} from '../graphite';
import {
  mixtureThermalConductivity, mixtureViscosity, mixtureCp, totalMoles,
  averageMolecularWeight, diffusivityInMixture,
} from '../gas-properties';
import { nodeLiquidDensity, nodeVaporDensity } from './connection-hydraulics';
import { burnFrontDecayLength } from './graphite-oxidation';

/** Re-exported so existing importers keep working; the single definition
 *  lives in graphite.ts beside the correlations that use it. */
export { PEBBLE_BED_VOID_FRACTION };

const BEVERLOO_C = 0.58;
const BEVERLOO_K = 1.5;
const G = 9.81;
/** Angle of repose of a heap of graphite spheres (smooth spheres pile at
 *  ~22-25 degrees). Sets how tall and how wide a heap of a given mass is. */
export const PEBBLE_REPOSE_ANGLE = 25 * Math.PI / 180;
const SIGMA_SB = 5.670374419e-8;

/**
 * Beverloo discharge (kg/s) of a granular bed through a round orifice.
 * Exported for direct testing.
 */
export function beverlooMassFlow(
  bulkDensity: number, orificeDiameter: number, particleDiameter: number,
): number {
  const free = orificeDiameter - BEVERLOO_K * particleDiameter;
  if (!(free > 0)) return 0;
  return BEVERLOO_C * bulkDensity * Math.sqrt(G) * Math.pow(free, 2.5);
}

/**
 * A cone of loose pebbles at the angle of repose. Exported for testing and
 * display.
 */
export function heapGeometry(mass: number, bulkDensity: number): {
  volume: number; radius: number; height: number; area: number;
} {
  const volume = mass / bulkDensity;
  const tanA = Math.tan(PEBBLE_REPOSE_ANGLE);
  const radius = Math.cbrt(3 * volume / (Math.PI * tanA));
  const height = radius * tanA;
  const area = Math.PI * radius * radius / Math.cos(PEBBLE_REPOSE_ANGLE);
  return { volume, radius, height, area };
}

// ============================================================================
// The heap's shells
// ============================================================================
//
// A lumped heap can only have one temperature, and the one thing everybody
// asks about a pile of decay-heated pebbles is how much hotter the middle is
// than the outside. So the cone is divided into NESTED SELF-SIMILAR CONES:
// shell i is the material between the cone scaled to s_i and the one scaled
// to s_(i+1), where s = r/R. Each shell stands on the floor in an annulus and
// is wrapped by the next one out.
//
// The divisions are chosen at EQUAL VOLUME, s_i = (i/N)^(1/3), for two
// reasons. Every shell then holds the same mass, so no node has a heat
// capacity far smaller than its neighbours' (which is what makes a nodalized
// solid stiff). And equal volume puts the thin shells on the OUTSIDE, where
// the temperature gradient of a self-heating pile is steepest - the
// resolution lands where it is needed without anyone choosing a grading rule.
//
// Arriving pebbles are shared out by volume fraction, i.e. equally. A real
// pile grows by avalanching down its outside, but a self-similar cone has no
// way to represent "the outer shell got thicker" other than by rescaling the
// whole cone, which is exactly what sharing the mass equally does. The
// alternative - all arrivals into the outermost shell - would make the
// geometry depend on the filling history, and there is nothing in the model
// to justify one over the other.

/**
 * How many shells a heap is divided into. Lives in simulationConfig so the
 * convergence study in check-heap-shells can vary it - a number like this is
 * only justified by showing the answer has stopped moving.
 */
export function heapShellCount(): number {
  return simulationConfig.heapShellCount;
}

/** The scale factor s = r/R at the OUTER face of shell `i` of `n`. */
export function heapShellScale(i: number, n: number): number {
  return Math.cbrt((i + 1) / n);
}

// ---------------------------------------------------------------------------
// Averaging an exponential over a shell
// ---------------------------------------------------------------------------
//
// The oxidant's reach falls off as exp(-z/lambda) with depth, and lambda runs
// from about a centimetre in a dead pile to metres in a draughting one. A
// shell is tens of centimetres thick, so SAMPLING that exponential at the
// shell's centroid is hopeless at the stagnant end: the outermost shell's
// centroid sits ~0.2 m down, exp(-0.2/0.012) is about 1e-7, and the model
// would say a dead pile does not burn at all when in fact a thin skin of it
// does. No practical shell count fixes that - at 50 shells it is still 20%
// low, and at 5 it is seven orders of magnitude low.
//
// So each shell's reach is the exact MEAN of the exponential over its volume.
// With depth z = (1-s)R and dV = 3 s^2 V ds, the mean over s in [a, b] is
//
//   3 [ I(1-a) - I(1-b) ] / (b^3 - a^3),   I(t) = integral from 0 to t of
//                                                 (1-tau)^2 e^(-beta tau) dtau
//
// with beta = R/lambda. Expanding (1-tau)^2 and integrating termwise,
//
//   I(t) = t phi1(beta t) - 2 t^2 phi2(beta t) + t^3 phi3(beta t)
//
// with the standard phi functions below. This is exact for every lambda, so
// the total reacting AREA no longer depends on the shell count at all - which
// is the only honest answer to "how many shells do you need" for that part of
// the model.
//
// Both limits come out right: beta -> 0 gives a mean of 1, the whole pile
// reacting; beta -> infinity gives a total reacting area of a_v V 3 lambda/R,
// which is exactly a_v A_surface lambda sin(repose) - a skin one penetration
// depth thick.

/**
 * Where the closed forms below lose more to cancellation than their series
 * lose to truncation. Both are good to ~1e-10 there, so this is a
 * floating-point crossover and not a physical threshold - the same kind of
 * guard as the frozen-mode cutoff in the caloric model.
 */
const SERIES_CUTOFF = 1e-2;

/** (1 - e^-x)/x, -> 1 as x -> 0. */
function phi1(x: number): number {
  return x > SERIES_CUTOFF
    ? -Math.expm1(-x) / x
    : 1 - x / 2 + x * x / 6 - x * x * x / 24;
}
/** (1 - (1+x) e^-x)/x^2, -> 1/2 as x -> 0. */
function phi2(x: number): number {
  return x > SERIES_CUTOFF
    ? (1 - (1 + x) * Math.exp(-x)) / (x * x)
    : 1 / 2 - x / 3 + x * x / 8 - x * x * x / 30;
}
/** (2 - (2 + 2x + x^2) e^-x)/x^3, -> 1/3 as x -> 0. */
function phi3(x: number): number {
  return x > SERIES_CUTOFF
    ? (2 - (2 + 2 * x + x * x) * Math.exp(-x)) / (x * x * x)
    : 1 / 3 - x / 4 + x * x / 10 - x * x * x / 36;
}

/** Integral from 0 to t of (1-tau)^2 exp(-beta tau) dtau. */
function depthIntegral(t: number, beta: number, outerScale = 1): number {
  const x = beta * t;
  const b = outerScale;
  return b * b * t * phi1(x) - 2 * b * t * t * phi2(x) + t * t * t * phi3(x);
}

/**
 * The exact volume-mean of exp(-depth/lambda) over shell `i` of `n` in a cone
 * of radius `radius`, where depth is measured from `fromScale` (1 = the heap's
 * own surface, or the shell's own outer face to average only within it).
 *
 * Summed over the shells by volume with fromScale = 1 this is independent of
 * `n`, which is the property that makes the reacting area a physical quantity
 * rather than a discretisation artefact.
 */
export function heapShellExponentialMean(
  i: number, n: number, radius: number, lambda: number, fromScale = 1,
): number {
  if (!(lambda > 0) || !(radius > 0)) return 0;
  const sIn = i === 0 ? 0 : heapShellScale(i - 1, n);
  const sOut = heapShellScale(i, n);
  const beta = radius / lambda;
  const num = depthIntegral(fromScale - sIn, beta, fromScale) -
    depthIntegral(fromScale - sOut, beta, fromScale);
  const den = (sOut ** 3 - sIn ** 3) / 3;
  return den > 0 ? num / den : 0;
}

export interface HeapShellGeometry {
  /** Volume of this shell alone, m3. */
  volume: number;
  /** Fraction of the whole heap's mass this shell holds. */
  massFraction: number;
  /** Area of this shell's OUTER face, m2 - the cone's lateral surface at the
   *  shell's outer scale. For the outermost shell this is the heap's own
   *  surface to the room. */
  outerArea: number;
  /** Distance from this shell's outer face in to the next one's, m - the
   *  conduction length between shell centroids. */
  centroidGap: number;
  /** Depth of this shell's outer face below the heap's surface, m. Zero for
   *  the outermost shell; this is what the oxidant has to penetrate. */
  depth: number;
}

/**
 * The shells of a heap of `mass`, outermost LAST (index n-1 is the surface).
 */
export function heapShellGeometry(
  mass: number, bulkDensity: number, n: number,
): { outer: ReturnType<typeof heapGeometry>; shells: HeapShellGeometry[] } {
  const outer = heapGeometry(mass, bulkDensity);
  const shells: HeapShellGeometry[] = [];
  // Volume centroid radius of a shell between scales a and b, as a scale:
  // the volume-weighted mean of s over s^3, which is (3/4)(b^4-a^4)/(b^3-a^3).
  const centroidScale = (a: number, b: number) =>
    0.75 * (Math.pow(b, 4) - Math.pow(a, 4)) / (Math.pow(b, 3) - Math.pow(a, 3));
  for (let i = 0; i < n; i++) {
    const sIn = i === 0 ? 0 : heapShellScale(i - 1, n);
    const sOut = heapShellScale(i, n);
    const sNext = i + 1 < n ? heapShellScale(i + 1, n) : 1;
    shells.push({
      volume: (Math.pow(sOut, 3) - Math.pow(sIn, 3)) * outer.volume,
      massFraction: Math.pow(sOut, 3) - Math.pow(sIn, 3),
      outerArea: sOut * sOut * outer.area,
      centroidGap: i + 1 < n
        ? (centroidScale(sOut, sNext) - centroidScale(sIn, sOut)) * outer.radius
        : 0,
      depth: (1 - sOut) * outer.radius,
    });
  }
  return { outer, shells };
}

// ============================================================================
// Buoyant gas flow THROUGH the pile
// ============================================================================
//
// A heap is not a solid lump: it is a permeable bed of 60 mm spheres, and a
// hot permeable bed standing in cool gas drives its own circulation. Gas
// enters low, is heated, rises, and leaves the top, carrying heat out far
// faster than conduction through the pebbles could - and carrying oxygen IN,
// which is what feeds the fire.
//
// Whether that matters is the Rayleigh-Darcy number,
//
//   Ra_D = g beta dT K H / (nu alpha_m)
//
// against the Horton-Rogers-Lapwood critical value of about 40. For a 2 m
// pile of 60 mm pebbles in air a few hundred K above ambient it comes out in
// the hundreds to thousands, so the pile convects, strongly. Modelling it as
// pure conduction (which is what this operator used to do) understates the
// cooling badly, at the same time as the oxidation model overstated the
// burning area - two errors in opposite directions, both of them large.
//
// The flow itself is a balance, not a correlation: the buoyancy head over the
// pile's height against the Ergun resistance of the path through it. Ergun is
// quadratic in velocity, so this is a quadratic solved exactly rather than a
// regime choice between Darcy and inertial limits:
//
//   rho g beta dT H  =  (150 mu (1-eps)^2 / (eps^3 d^2)) u H
//                     + (1.75 rho (1-eps) / (eps^3 d)) u^2 H
//
// The height cancels, which is worth noticing: the driving head and the
// resistance both scale with the path length, so the superficial velocity
// depends on the temperature difference and the pebble size but not on how
// tall the pile is. Both limits come out of the same expression - viscous
// (Darcy) when the linear term dominates, inertial when the quadratic does.

/** Permeability of a packed bed of spheres (m2), Kozeny-Carman - the Darcy
 *  limit of Ergun, exported so the Rayleigh-Darcy number can be reported. */
export function bedPermeability(particleDiameter: number, voidFraction: number): number {
  const e = voidFraction;
  return e * e * e * particleDiameter * particleDiameter /
    (150 * (1 - e) * (1 - e));
}

/**
 * Superficial velocity (m/s) of the buoyant gas rising through a heap whose
 * solid sits `deltaT` above the gas around it.
 *
 * Exact positive root of the Ergun balance above. Returns 0 for a cold or
 * inverted pile, continuously - there is no threshold here, the driving head
 * simply goes to zero with deltaT.
 */
export function heapDarcyVelocity(
  deltaT: number, meanT: number, density: number, viscosity: number,
  particleDiameter: number, voidFraction: number,
): number {
  if (!(deltaT > 0) || !(meanT > 0) || !(density > 0) || !(viscosity > 0)) return 0;
  const e = voidFraction;
  // Ideal-gas thermal expansivity: beta = 1/T.
  const head = density * G * (deltaT / meanT);                 // Pa/m
  const a = 1.75 * density * (1 - e) / (e * e * e * particleDiameter);
  const b = 150 * viscosity * (1 - e) * (1 - e) /
    (e * e * e * particleDiameter * particleDiameter);
  if (!(a > 0)) return head / b;
  // a u^2 + b u - head = 0
  return (-b + Math.sqrt(b * b + 4 * a * head)) / (2 * a);
}

type PebbleBed = NonNullable<ThermalNode['pebbleBed']>;

/** The bed's cells as nodes: a kernel node and a matrix node each. */
export function bedCells(
  state: SimulationState, bed: PebbleBed,
): Array<{ matrix: ThermalNode; fuel: ThermalNode }> {
  return bed.cells.map(c => {
    const matrix = state.thermalNodes.get(c.matrixNodeId);
    const fuel = state.thermalNodes.get(c.fuelNodeId);
    if (!matrix || !fuel || !(matrix.initialMass && matrix.initialMass > 0)) {
      throw new Error(`[PebbleSpill] bed of '${bed.coreId}': cell nodes '${c.matrixNodeId}'/` +
        `'${c.fuelNodeId}' are missing or have no as-built mass - factory wiring is broken`);
    }
    return { matrix, fuel };
  });
}

/** Share of the bed's as-built pebbles still in it (see pieceFraction). */
export function bedPieceFraction(state: SimulationState, bed: PebbleBed): number {
  let here = 0, full = 0;
  for (const { matrix } of bedCells(state, bed)) {
    here += matrix.initialMass! * pieceFraction(matrix);
    full += matrix.initialMass!;
  }
  return here / full;
}

/** As bedPieceFraction, for the bed of core `coreId`; undefined without one. */
export function coreBedFill(state: SimulationState, coreId: string): number | undefined {
  for (const [, n] of state.thermalNodes) {
    if (n.pebbleBed?.coreId === coreId) return bedPieceFraction(state, n.pebbleBed);
  }
  return undefined;
}

/**
 * One bed draining through one break: where the pebbles leave, where they land
 * and how fast. This is the only place the discharge is worked out, so the
 * drawing of a spill (render/pebble-spill-fx.ts) streams exactly the pebbles
 * the operator below is taking out of the bed, with no second opinion about
 * the rate.
 */
export interface PebbleSpillFlow {
  /** The matrix node carrying the draining bed's description (pebbleBed). */
  bedMatrixNodeId: string;
  /** The core component the bed belongs to. */
  coreId: string;
  /** Mean temperature of the pebbles leaving, K. */
  temperature: number;
  /** Flow node whose burst opened the hole the pebbles leave through. */
  breakNodeId: string;
  /** Region the pebbles fall into - the break connection's target. */
  regionNodeId: string;
  /** Pebble mass flow out of the hole, kg/s (matrix + kernels). */
  massFlow: number;
  /** Diameter of the opening, m. */
  orificeDiameter: number;
  /** Elevation of the opening, m, in the same datum as the bed. */
  holeElevation: number;
  /** Pebble diameter, m. */
  pebbleDiameter: number;
  /** Bulk density of the bed, kg/m3 - what a heap of these pebbles packs at. */
  bulkDensity: number;
}

/**
 * How much of the weight of the pebbles standing from `from` up, `above` m of
 * them, is left once the liquid among them has borne its part: 1 in gas, and
 * nothing or less where they float.
 *
 * Graphite is lighter than FLiBe or lead, so a bed in either packs upwards
 * against its roof, and as the vessel drains it comes down with the level.
 * Nothing falls through a hole under it until so little liquid is left that
 * the bed stands on the floor. (Water bears half the weight and floats none.)
 * With Beverloo's law going as the root of gravity, the flow goes as the root
 * of this. Pebbles that the liquid sweeps out with it on its way through the
 * hole are not modelled.
 */
function sinkingShare(state: SimulationState, bed: PebbleBed, from: number, above: number): number {
  const core = state.flowNodes.get(bed.boundaryNodeIds[0]);
  if (!core) throw new Error(`[PebbleSpill] bed of '${bed.coreId}': its coolant node '${bed.boundaryNodeIds[0]}' is missing`);
  if (core.fluid.phase === 'vapor') return 1;
  const level = core.fluid.phase === 'liquid' ? Infinity : core.elevation + nodeLiquidLevel(core);
  const under = Math.min(above, Math.max(0, level - from));
  const pebble = bed.bulkDensity / (1 - PEBBLE_BED_VOID_FRACTION);
  return 1 - nodeLiquidDensity(core) / pebble * under / above;
}

/**
 * Every pebble discharge in the plant right now (see PebbleSpillFlow). Pure:
 * it reads the state and computes, so a view can call it per frame.
 */
export function pebbleSpillFlows(state: SimulationState): PebbleSpillFlow[] {
  const flows: PebbleSpillFlow[] = [];

  for (const [, bedNode] of state.thermalNodes) {
    const bed = bedNode.pebbleBed;
    if (!bed) continue;
    const cells = bedCells(state, bed);
    const pebbleMass = cells.reduce((s, c) => s + c.matrix.mass + c.fuel.mass, 0);
    if (!(pebbleMass > 0)) continue;
    const bedTop = bed.bedBottomElevation + bed.bedHeight * bedPieceFraction(state, bed);
    const temperature = cells.reduce(
      (s, c) => s + (c.matrix.mass + c.fuel.mass) * c.matrix.temperature, 0) / pebbleMass;

    for (const bs of state.burstStates?.values() ?? []) {
      if (!bs.isBurst) continue;
      const k = bed.boundaryNodeIds.indexOf(bs.nodeId);
      if (k < 0) continue;
      const conn = state.flowConnections.find(c => c.id === `break-${bs.nodeId}`);
      if (!conn || !(conn.flowArea > 0)) continue;
      // The LOWER edge of the opening: breakElevation is the middle of a tear
      const holeElevation = (bs.breakElevation ?? state.flowNodes.get(bs.nodeId)?.elevation ?? 0)
        - (bs.breakOpeningHeight ?? 0) / 2;
      // An enclosing vessel lets pebbles out only by severing the chute
      if (k > 0 && holeElevation > bed.bedBottomElevation) continue;
      const above = bedTop - Math.max(holeElevation, bed.bedBottomElevation);
      if (!(above > 0)) continue;
      const sinking = sinkingShare(state, bed, bedTop - above, above);
      if (!(sinking > 0)) continue;
      const movable = pebbleMass * above / (bedTop - bed.bedBottomElevation) * sinking;

      let orifice = Math.sqrt(4 * conn.flowArea / Math.PI);
      if (bed.chuteNodeIds.includes(bs.nodeId)) {
        const chute = state.flowNodes.get(bs.nodeId);
        if (!chute) throw new Error(`[PebbleSpill] bed '${bedNode.id}': chute node '${bs.nodeId}' is missing`);
        // A pipe torn open wider than its bore still feeds the hole through the bore
        orifice = Math.min(orifice, chute.hydraulicDiameter);
      }
      const W0 = beverlooMassFlow(bed.bulkDensity, orifice, bed.pebbleDiameter) * Math.sqrt(sinking);
      if (!(W0 > 0)) continue;
      const flowingZone = bed.bulkDensity * orifice * orifice * orifice;

      flows.push({
        bedMatrixNodeId: bedNode.id,
        coreId: bed.coreId,
        temperature,
        breakNodeId: bs.nodeId,
        regionNodeId: conn.toNodeId,
        massFlow: W0 * movable / (movable + flowingZone),
        orificeDiameter: orifice,
        holeElevation,
        pebbleDiameter: bed.pebbleDiameter,
        bulkDensity: bed.bulkDensity,
      });
    }
  }

  return flows;
}

/**
 * Per-heap diagnostics, so the split between the routes out of a pile can be
 * MEASURED rather than argued about. Which route dominates turns out to
 * depend entirely on how cold the surroundings are, which is not obvious from
 * the formulae.
 */
export interface PebbleHeapDiagnostics {
  regionNodeId: string;
  /** K, innermost first. */
  shellTemperature: number[];
  /** W each shell sheds to its neighbours by packed-bed conduction (negative
   *  where it is receiving). */
  conductionOut: number[];
  /** W each shell sheds into the draught. */
  draughtOut: number[];
  /** W the outermost shell convects into the region's fluid. */
  surfaceConvectionOut: number;
  /** W the outermost shell radiates to the enclosure (see radiationSink). */
  surfaceRadiationOut: number;
  /** K, the enclosure temperature the radiation actually sees. */
  radiationSinkTemperature: number;
  /** Superficial velocity of the draught, m/s. */
  draughtVelocity: number;
  /** Rayleigh-Darcy number: above ~40 the pile convects. */
  rayleighDarcy: number;
  /** Penetration depth of the oxidant, m. */
  oxidantDecayLength: number;
}

const lastHeapDiagnostics = new Map<string, PebbleHeapDiagnostics>();

/** Last computed per-heap diagnostics, keyed by the innermost shell's node. */
export function getPebbleHeapDiagnostics():
  ReadonlyMap<string, PebbleHeapDiagnostics> {
  return lastHeapDiagnostics;
}

/** Forget them (see display-reports.ts). */
export function clearPebbleHeapDiagnostics(): void {
  lastHeapDiagnostics.clear();
}

/**
 * What a heap's surface radiates TO.
 *
 * Not the region's gas. Helium, nitrogen, oxygen and argon are monatomic or
 * symmetric diatomics with no infrared bands at all, so a pile glowing at
 * 1400 K is radiating straight past them to whatever solid encloses the room.
 * Aiming the radiation at the fluid temperature instead makes the sink warm up
 * as fast as the gas does, which throttles the heap's main route out at
 * exactly the temperatures where radiation carries most of the heat.
 *
 * The enclosure is taken to be whatever solid the region already exchanges
 * heat with - its own wall plus whatever else stands in it - area-weighted,
 * which is the lumped grey-enclosure result when no view factors are known.
 * Radiating to an area-weighted mean rather than resolving view factors is a
 * real simplification, but it is a far smaller one than radiating to the gas:
 * the walls are a few hundred MJ/K against the gas's few.
 *
 * Steam, CO and CO2 DO absorb, and a room full of them is genuinely
 * participating - that is not modelled, and it would reduce the direct
 * surface-to-wall exchange. Named here rather than hidden.
 */
export function radiationSink(
  region: FlowNode, state: SimulationState,
): { temperature: number; nodes: Array<{ node: ThermalNode; share: number }> } {
  let area = 0;
  const found: Array<{ node: ThermalNode; share: number }> = [];
  for (const c of state.convectionConnections) {
    if (c.flowNodeId !== region.id) continue;
    const node = state.thermalNodes.get(c.thermalNodeId);
    // A heap shell is not part of its own enclosure, and neither is another
    // heap in the same room - they are what is being cooled, not the sink.
    if (!node || node.pebbleHeap) continue;
    const a = c.surfaceArea ?? 0;
    if (!(a > 0)) continue;
    area += a;
    found.push({ node, share: a });
  }
  if (!(area > 0)) {
    // Nothing solid bounds this region. The gas is then the only sink there
    // is, which is the old behaviour and the honest answer for, say, a heap
    // in open atmosphere.
    return { temperature: region.fluid.temperature, nodes: [] };
  }
  let T4 = 0;
  for (const f of found) {
    f.share /= area;
    // Area-weighted in T^4, not in T: the sink temperature is being used
    // inside a fourth-power law, so weighting the temperatures themselves
    // would misstate a room with one hot panel and a lot of cold wall.
    T4 += f.share * Math.pow(f.node.temperature, 4);
  }
  return { temperature: Math.pow(T4, 0.25), nodes: found };
}

/** What the draught through one heap comes to. */
interface HeapDraught {
  /** Superficial velocity of the rising gas, m/s. */
  velocity: number;
  /** Interstitial velocity, m/s - what the oxidant is advected at. */
  interstitial: number;
  /** W/K from each shell into the region's fluid, carried by the gas. */
  shellConductance: number[];
  /** Rayleigh-Darcy number, for reporting: above ~40 the pile convects. */
  rayleighDarcy: number;
}

/**
 * The buoyant draught through one heap and the heat it carries out of each
 * shell (see BUOYANT GAS FLOW THROUGH THE PILE).
 *
 * The gas does not necessarily leave at the pebbles' temperature, so each
 * shell's conductance is the flow's heat capacity times the effectiveness of
 * a single-stream exchanger, 1 - exp(-NTU). For 60 mm pebbles NTU comes out
 * in the high single digits and the effectiveness is within a fraction of a
 * percent of 1 - the bed really does equilibrate its own gas - but computing
 * it keeps that a RESULT rather than an assumption, and it goes continuously
 * to zero if the pile ever gets thin or the draught strong.
 */
function heapDraught(h: {
  bed: NonNullable<ThermalNode['pebbleBed']>;
  region: FlowNode;
  matrix: ThermalNode[];
  kernels: ThermalNode[];
  geo: ReturnType<typeof heapShellGeometry>;
}): HeapDraught | null {
  const { bed, region, matrix, kernels, geo } = h;
  const ncg = region.fluid.ncg!;
  const n = matrix.length;
  const Tf = region.fluid.temperature;

  // Mass-weighted mean solid temperature drives the buoyancy
  let heat = 0, cap = 0;
  for (let i = 0; i < n; i++) {
    const c = nodeHeatCapacity(matrix[i]) + nodeHeatCapacity(kernels[i]);
    heat += c * matrix[i].temperature;
    cap += c;
  }
  if (!(cap > 0)) return null;
  const Tmean = heat / cap;
  const dT = Tmean - Tf;
  if (!(dT > 0)) return null;      // a cold pile has no draught, continuously

  const Tfilm = 0.5 * (Tmean + Tf);
  const rho = nodeVaporDensity(region);
  // Establish that there IS a gas phase before asking what it flows like.
  // This guard used to sit AFTER the three property calls, so a cavity
  // holding no non-condensables computed a fictitious air viscosity and
  // conductivity, warned loudly about both, and only then discarded them. The
  // answer was never wrong - the function returns null either way - but the
  // ordering claimed the properties were trustworthy when they were not, and
  // the warning cried wolf over a case that was already handled.
  const nMol = totalMoles(ncg);
  if (!(rho > 0) || !(nMol > 0)) return null;
  // DELIBERATELY the non-condensables only, unlike the two oxidation models.
  // Every transport property this function goes on to use is NCG-based - the
  // conductivity below, and the cp and molecular weight under it - so blending
  // steam into the viscosity alone would swap one internal inconsistency for
  // another. Doing it properly means a film-temperature steam blend for the
  // conductivity and the heat capacity as well, which changes what a spilled
  // heap does in a steam-filled cavity; that is a physics change deserving its
  // own review rather than a rider on a viscosity fix. For the air-ingress
  // case this model was built for, the cavity gas IS the non-condensables and
  // these are already right.
  const mu = mixtureViscosity(ncg, Tfilm);
  const kGas = mixtureThermalConductivity(ncg, Tfilm);
  if (!(mu > 0) || !(kGas > 0)) return null;
  const cpMass = mixtureCp(ncg, Tfilm) / averageMolecularWeight(ncg);  // J/kg-K

  const eps = PEBBLE_BED_VOID_FRACTION;
  const u = heapDarcyVelocity(dT, Tfilm, rho, mu, bed.pebbleDiameter, eps);
  if (!(u > 0)) return null;

  // Rayleigh-Darcy, for reporting only: the pile's own medium diffusivity
  const kEffBed = fuelPebbleBedConductivity(kGas, Tmean, bed.pebbleDiameter);
  const alpha = kEffBed / (rho * cpMass);
  const K = bedPermeability(bed.pebbleDiameter, eps);
  const rayleighDarcy = alpha > 0 && mu > 0
    ? G * (dT / Tfilm) * K * geo.outer.height / ((mu / rho) * alpha)
    : 0;

  // WHERE THE GAS GOES. The pile stands on a floor, and a floor is not
  // permeable, so the draught cannot be fed from below. Gas enters through the
  // sloping surface, works its way inward and up, and vents at the apex - in
  // at the flanks, out the top, which is the chimney a conical pile makes of
  // itself. In the shell abstraction that is ONE STREAM IN SERIES: it meets
  // the outermost shell first and the innermost last.
  //
  // That matters, and it is why this is a cascade rather than n independent
  // exchanges. Gas arriving at the middle of the pile has already been heated
  // by everything outside it, so it cools the middle far less than fresh room
  // gas would. Treating each shell as separately ventilated by room-temperature
  // gas both over-cools the interior AND invents flow - summed over the shells
  // it is several times the draught the Ergun balance actually supports.
  const Pr = cpMass * mu / kGas;
  const aV = 6 * (1 - eps) / bed.pebbleDiameter;        // pebble area per m3
  const Re = rho * u * bed.pebbleDiameter / mu;
  const Nu = 2 + 0.6 * Math.sqrt(Math.max(0, Re)) * Math.cbrt(Math.max(1e-6, Pr));
  const hPeb = Nu * kGas / bed.pebbleDiameter;

  // One stream, entering over the pile's own surface.
  const mdot = rho * u * geo.outer.area;                 // kg/s
  const cFlow = mdot * cpMass;                           // W/K
  if (!(cFlow > 0)) return null;

  // Walk it inward, shell by shell. Each shell hands over cFlow * eps_i *
  // (T_shell - T_gas) and the gas leaves that much hotter; the sum is exactly
  // cFlow * (T_out - T_in), so the stream carries off what the shells gave it
  // and no more. Expressed as a conductance per shell against the ROOM
  // temperature, so the caller can use it the same way as any other path -
  // the cascade is in the coefficient, not in a separate bookkeeping.
  const shellConductance = new Array<number>(n).fill(0);
  let gasT = Tf;
  for (let i = n - 1; i >= 0; i--) {
    const ntu = hPeb * aV * geo.shells[i].volume / cFlow;
    const eff = 1 - Math.exp(-ntu);
    const dT = matrix[i].temperature - gasT;
    const Q = cFlow * eff * dT;
    gasT += Q / cFlow;
    // Q / (T_shell - T_room) is the equivalent conductance. The denominator
    // can vanish (a shell sitting exactly at room temperature), and the
    // numerator vanishes with it, so take the limit rather than the ratio.
    const drive = matrix[i].temperature - Tf;
    shellConductance[i] = Math.abs(drive) > 1e-9 ? Q / drive : cFlow * eff;
  }

  return { velocity: u, interstitial: u / eps, shellConductance, rayleighDarcy };
}

/**
 * Collect one heap's shells, or null if `node` is not a heap shell. Shared by
 * the operator and by heapOxidantReachFraction, so the geometry and the
 * draught are worked out the same way in both.
 */
export function heapOf(node: ThermalNode, state: SimulationState): {
  bed: NonNullable<ThermalNode['pebbleBed']>;
  region: FlowNode;
  matrix: ThermalNode[];
  kernels: ThermalNode[];
  geo: ReturnType<typeof heapShellGeometry>;
  index: number;
} | null {
  const cfg = node.pebbleHeap;
  if (!cfg) return null;
  const bed = state.thermalNodes.get(cfg.sourceMatrixNodeId)?.pebbleBed;
  const region = state.flowNodes.get(cfg.regionNodeId);
  if (!bed || !region?.fluid.ncg) return null;
  const heap = bed.heaps.find(h => h.regionNodeId === cfg.regionNodeId);
  if (!heap) return null;
  const matrix: ThermalNode[] = [];
  const kernels: ThermalNode[] = [];
  for (const s of heap.shells) {
    const m = state.thermalNodes.get(s.matrixNodeId);
    const k = state.thermalNodes.get(s.fuelNodeId);
    if (!m || !k) return null;
    matrix.push(m); kernels.push(k);
  }
  const total = matrix.reduce((a, m, i) => a + m.mass + kernels[i].mass, 0);
  if (!(total > 0)) return null;
  return {
    bed, region, matrix, kernels, index: cfg.shellIndex,
    geo: heapShellGeometry(total, bed.bulkDensity, matrix.length),
  };
}

/**
 * The fraction of a heap shell's pebble area that the oxidant can actually
 * reach. 1 for anything that is not a heap shell, so the oxidation operator
 * can multiply by it unconditionally.
 *
 * This is the correction the lumped heap most needed. A heap holding a whole
 * Xe-100 core has ~2500 m2 of pebble surface but a cone envelope of ~66 m2,
 * and the old model handed the oxidation operator the former - every pebble
 * in a 40 m3 pile treated as if it were standing in open air.
 *
 * The right answer is neither. Oxidant entering a reacting bed is consumed
 * over the decay length of advection, dispersion and a first-order sink,
 *
 *   lambda = (u + sqrt(u^2 + 4 D k)) / (2 k)
 *
 * which is the same expression the in-core bed's burn front uses - so a shell
 * whose centroid lies z below the surface sees exp(-z/lambda) of the attack.
 * Both limits are right and nothing switches between them: a dead pile has
 * lambda of about a centimetre and burns only at its skin, while a strongly
 * draughting one has lambda of metres and burns throughout, which is exactly
 * why graphite rubble fires are so hard to put out.
 *
 * THE DELIVERY LIMIT FALLS OUT OF THIS, which is why there is no separate cap
 * on it. In the advective limit lambda tends to u/k, and the reacting area
 * a_v V 3 lambda / R then consumes exactly sin(repose) of the flux the
 * draught delivers - the burn cannot outrun its own oxygen supply because the
 * same velocity sets both. Swept over room temperatures 300-1200 K and pile
 * temperatures 900-2100 K, including the corner where a hot room leaves the
 * buoyancy weakest, the worst consumed/delivered is 0.39 against that 0.42
 * bound. check-graphite-fire asserts it, because an emergent conservation law
 * is worth pinning. Capping it again on top would double-count.
 *
 * THE STREAM DEPLETES AS IT GOES IN, shell by shell, the mirror of the way the
 * draught's heat accumulates on the way out. The oxygen reaching shell i has
 * already been worked over by every shell outside it, so
 *
 *   reach_i = product over j outside i of exp(-dz_j / lambda_j)
 *             times the volume-mean of exp(-z'/lambda_i) within shell i itself
 *
 * where dz_j is shell j's radial thickness and each lambda_j is evaluated at
 * THAT shell's own temperature. Two things follow. The attenuation is now
 * temperature-aware along the path - a cool outer shell barely touches the
 * oxygen and lets it through to a hot interior, which a single surface
 * lambda could not express. And the total telescopes: summing what each shell
 * takes out of the stream gives Q C (1 - product over all shells), which
 * cannot exceed the delivery Q C whatever the kinetics do.
 *
 * At uniform temperature this collapses exactly to the old single-lambda
 * exp(-depth/lambda), since the thicknesses sum to the depth - so it is a
 * strict generalisation rather than a different model.
 *
 * STILL SIMPLIFIED: lambda uses the gas-film sink, not the film in series with
 * the reaction kinetics. Below about 1200 K the kinetics are slower than the
 * film, so the real sink is weaker and the oxygen penetrates FURTHER than this
 * says. Fixing it means the kinetics - which live in the oxidation operator -
 * would have to be reachable from here.
 */
export function heapOxidantReachFraction(
  node: ThermalNode, state: SimulationState,
): number {
  const h = heapOf(node, state);
  if (!h) return 1;
  const n = h.matrix.length;
  const i = h.index;
  const lambdaOwn = decayLengthFor(h, i);
  if (!(lambdaOwn > 0)) return i === n - 1 ? 1 : 0;

  // What the shells outside this one have already taken out of the stream.
  let attenuation = 1;
  for (let j = i + 1; j < n; j++) {
    const lambdaJ = decayLengthFor(h, j);
    const sIn = j === 0 ? 0 : heapShellScale(j - 1, n);
    const dz = (heapShellScale(j, n) - sIn) * h.geo.outer.radius;
    if (!(lambdaJ > 0)) return 0;          // shell j consumes everything
    attenuation *= Math.exp(-dz / lambdaJ);
  }

  // Within this shell, the exact volume-mean of the exponential measured from
  // its OWN outer face - not its value at the centroid. Sampling at the
  // centroid understates a thin-skinned burn by orders of magnitude and makes
  // the answer depend on the shell count.
  const within = heapShellExponentialMean(
    i, n, h.geo.outer.radius, lambdaOwn, heapShellScale(i, n));
  return attenuation * within;
}

/** The oxidant's penetration depth in the SHELL `node` is, m, or 0 if `node`
 *  is not a heap shell. Each shell has its own, since each is at its own
 *  temperature. Exported for diagnostics and testing. */
export function heapOxidantDecayLength(
  node: ThermalNode, state: SimulationState,
): number {
  const h = heapOf(node, state);
  return h ? decayLengthFor(h, h.index) : 0;
}

/**
 * Penetration depth of the oxidant into a heap, m:
 *
 *   lambda = (u + sqrt(u^2 + 4 D k)) / (2 k)
 *
 * the same expression the in-core bed's burn front uses, with u the draught's
 * interstitial velocity, k = a_v h_m the per-bed-volume sink and D the pore
 * diffusion plus axial dispersion. A dead pile comes out at about a
 * centimetre and burns only at its skin; a strongly draughting one comes out
 * at metres and burns throughout. Nothing switches between those.
 */
function decayLengthFor(
  h: NonNullable<ReturnType<typeof heapOf>>, shell: number,
): number {
  const { bed, region, matrix } = h;
  const eps = PEBBLE_BED_VOID_FRACTION;
  const ncg = region.fluid.ncg!;
  // The gas inside shell `shell` is at that shell's own temperature: the NTU
  // of a 60 mm packed bed runs into the high single digits, so the draught
  // equilibrates with the pebbles it is passing (see heapDraught). That is
  // what makes the attenuation temperature-aware along the path.
  const Tgas = matrix[shell].temperature;

  const rho = nodeVaporDensity(region);
  // Guard before asking, as in heapDraught: with no non-condensables there is
  // no oxygen to drive a burn front, so the penetration depth is zero and
  // neither property is needed. (This front is measured on O2 - see below -
  // which is an NCG species, so NCG-only really is the right question here;
  // there is no steam-blend decision to make.)
  if (!(rho > 0) || !(totalMoles(ncg) > 0)) return 0;
  const mu = mixtureViscosity(ncg, Tgas);
  const D_m = diffusivityInMixture('O2', ncg, 0, Tgas, region.fluid.pressure);
  if (!(mu > 0) || !(D_m > 0)) return 0;

  const u = heapDraught(h)?.interstitial ?? 0;

  // The sink the oxidant meets per m3 of bed: pebble area per volume times the
  // same film coefficient the reaction itself runs on. Oxygen is what matters
  // for a fire, so the front is measured on it.
  const aV = 6 * (1 - eps) / bed.pebbleDiameter;
  const Sc = mu / (rho * D_m);
  const Re = rho * (u * eps) * bed.pebbleDiameter / mu;
  const Sh = 2 + 0.6 * Math.sqrt(Math.max(0, Re)) * Math.cbrt(Math.max(1e-6, Sc));
  const kSink = aV * Sh * D_m / bed.pebbleDiameter;        // 1/s
  // Pore diffusion with tortuosity sqrt(2), plus axial dispersion
  const D_ax = eps * D_m / Math.SQRT2 + bed.pebbleDiameter * u / 2;
  if (!(kSink > 0) || !(D_ax > 0)) return 0;
  return burnFrontDecayLength(u, D_ax, kSink);
}

export class PebbleSpillRateOperator implements RateOperator {
  name = 'PebbleSpill';

  computeRates(state: SimulationState): StateRates {
    const rates = createZeroRates();
    lastHeapDiagnostics.clear();
    const addT = (id: string, f: (r: ThermalNodeRates) => void) => {
      const r = rates.thermalNodes.get(id) || { dTemperature: 0 };
      f(r);
      rates.thermalNodes.set(id, r);
    };

    // ------------------------------------------------------------------
    // Drain: every pebble bed, every open break that can let pebbles out
    // ------------------------------------------------------------------
    for (const flow of pebbleSpillFlows(state)) {
      const bedNode = state.thermalNodes.get(flow.bedMatrixNodeId)!;
      const bed = bedNode.pebbleBed!;

      const heap = bed.heaps.find(h => h.regionNodeId === flow.regionNodeId);
      if (!heap) {
        throw new Error(`[PebbleSpill] bed '${bedNode.id}' drains through ` +
          `'break-${flow.breakNodeId}' into '${flow.regionNodeId}', which has no pebble heap - ` +
          `the factory builds one for each region outside the bed's boundaries ` +
          `(${bed.heaps.map(h => h.regionNodeId).join(', ')})`);
      }
      // Every cell of the bed loses the same share of its pebbles, so the
      // discharge is the bed's own average mixture and the bed's shape - which
      // cell is where - survives the drain. Draining the bottom cells first
      // would need the pebbles above to move down through the cells, carrying
      // their heat, burn-off and inventory; the average is what a single-node
      // bed always discharged, and this is that model resolved by cell.
      const cells = bedCells(state, bed);
      const pebbleMass = cells.reduce((s, c) => s + c.matrix.mass + c.fuel.mass, 0);
      for (const { matrix, fuel } of cells) {
        const cellMass = matrix.mass + fuel.mass;
        if (!(cellMass > 0)) continue;
        const W = flow.massFlow * cellMass / pebbleMass;
        const wMatrix = W * matrix.mass / cellMass;
        const wFuel = W - wMatrix;
        addT(matrix.id, r => { r.dMass = (r.dMass ?? 0) - wMatrix; });
        addT(fuel.id, r => { r.dMass = (r.dMass ?? 0) - wFuel; });

        // Arrivals are shared out over the shells by volume, which keeps the
        // cone self-similar as it grows (see THE HEAP'S SHELLS).
        const n = heap.shells.length;
        for (let i = 0; i < n; i++) {
          const heapMatrix = state.thermalNodes.get(heap.shells[i].matrixNodeId);
          const heapFuel = state.thermalNodes.get(heap.shells[i].fuelNodeId);
          if (!heapMatrix || !heapFuel) {
            throw new Error(`[PebbleSpill] shell ${i} nodes for heap in ` +
              `'${heap.regionNodeId}' are missing`);
          }
          const share = Math.pow(heapShellScale(i, n), 3) -
            (i === 0 ? 0 : Math.pow(heapShellScale(i - 1, n), 3));
          const wM = wMatrix * share;
          const wF = wFuel * share;

          // Arriving pebbles mix their heat into the shell (graphite cp at the
          // mean of the two temperatures - it varies ~3x over the range)
          const cpMatrix = graphiteSpecificHeat(
            0.5 * (matrix.temperature + heapMatrix.temperature));
          addT(heapMatrix.id, r => {
            r.dMass = (r.dMass ?? 0) + wM;
            r.dTemperature += wM * cpMatrix * (matrix.temperature - heapMatrix.temperature) /
              nodeHeatCapacity(heapMatrix);
            // Burn-off is per pebble: arrivals carry the bed's. Mixed by
            // pebble COUNT - a burned pebble is lighter, not fewer.
            const bBed = matrix.graphiteOxidation?.burnoff ?? 0;
            const bHeap = heapMatrix.graphiteOxidation?.burnoff ?? 0;
            r.dGraphiteBurnoff = (r.dGraphiteBurnoff ?? 0) +
              wM * (1 - bHeap) / (heapMatrix.mass * (1 - bBed)) * (bBed - bHeap);
          });
          addT(heapFuel.id, r => {
            r.dMass = (r.dMass ?? 0) + wF;
            r.dTemperature += wF * fuel.specificHeat * (fuel.temperature - heapFuel.temperature) /
              nodeHeatCapacity(heapFuel);
            // TRISO particles arrive carrying the life they have already spent
            // in the core. Mixed by kernel MASS - damage is per particle, so a
            // shell's damage is the mass-mean of what is in it - exactly as the
            // matrix mixes arriving burn-off above. Without this, every pebble
            // that lands would have its clock reset to zero.
            const dCore = fuel.fissionProducts?.trisoDamage;
            const dHeap = heapFuel.fissionProducts?.trisoDamage;
            if (dCore !== undefined && dHeap !== undefined && heapFuel.mass > 0) {
              r.dTrisoDamage = (r.dTrisoDamage ?? 0) +
                wF * (dCore - dHeap) / heapFuel.mass;
            }
          });
          // The fission products GO WITH THE KERNELS. Damage above is intensive
          // and mixes; inventory is extensive and advects, so what leaves the
          // core arrives in the shell. Without this the shell would release from
          // a pool still booked on the core, which is how failing the particles
          // in a hot heap used to free inventory that the cold core could then
          // release at its own temperature.
          const fpCore = fuel.fissionProducts;
          const fpHeap = heapFuel.fissionProducts;
          if (fpCore && fpHeap && fuel.mass > 0) {
            const leaving = wF / fuel.mass;   // 1/s, the kernel fraction departing
            for (const sp of FP_SPECIES) {
              const d = leaving * (fpCore.inventory[sp] ?? 0);
              if (!(d > 0)) continue;
              addT(fuel.id, r => { (r.dFp ??= {})[sp] = ((r.dFp)[sp] ?? 0) - d; });
              addT(heapFuel.id, r => { (r.dFp ??= {})[sp] = ((r.dFp)[sp] ?? 0) + d; });
            }
          }
        }
      }
    }

    // ------------------------------------------------------------------
    // Heaps: shell to shell, shell to room, and the draught through the pile
    // ------------------------------------------------------------------
    for (const [, bedNode] of state.thermalNodes) {
      const bed = bedNode.pebbleBed;
      if (!bed) continue;

      for (const heap of bed.heaps) {
        const region = state.flowNodes.get(heap.regionNodeId);
        if (!region) {
          throw new Error(`[PebbleSpill] heap region '${heap.regionNodeId}' is missing`);
        }
        const ncg = region.fluid.ncg;
        // Null OR empty, for the reason given on the packed-bed guard in
        // rate-operators.ts: an all-zeros GasComposition is truthy, so `!ncg`
        // alone let an evacuated room through to a fictitious air conductivity
        // for the bed voids.
        if (!ncg || !(totalMoles(ncg) > 0)) {
          throw new Error(`[PebbleSpill] heap in '${region.id}' sits in a node carrying no ` +
            `gas inventory (${ncg ? totalMoles(ncg) : 'null'} mol) - the heap's void ` +
            `conductivity is undefined (a pebble heap is only wired for gas-filled ` +
            `rooms and vessels)`);
        }
        const n = heap.shells.length;
        const matrix: ThermalNode[] = [];
        const kernels: ThermalNode[] = [];
        for (let i = 0; i < n; i++) {
          const m = state.thermalNodes.get(heap.shells[i].matrixNodeId);
          const k = state.thermalNodes.get(heap.shells[i].fuelNodeId);
          if (!m || !k) {
            throw new Error(`[PebbleSpill] heap in '${region.id}': shell ${i} nodes are missing`);
          }
          matrix.push(m); kernels.push(k);
        }
        const totalMass = matrix.reduce((a, m, i) => a + m.mass + kernels[i].mass, 0);
        if (!(totalMass > 0)) continue;
        const geo = heapShellGeometry(totalMass, bed.bulkDensity, n);
        const Tf = region.fluid.temperature;
        const surfaceT = matrix[n - 1].temperature;

        const deposit = (node: ThermalNode, Q: number) => {
          addT(node.id, r => { r.dTemperature -= Q / nodeHeatCapacity(node); });
        };
        let toRegion = 0;   // W the heap hands the room, by every route
        const diag: PebbleHeapDiagnostics = {
          regionNodeId: heap.regionNodeId,
          shellTemperature: matrix.map(m => m.temperature),
          conductionOut: new Array<number>(n).fill(0),
          draughtOut: new Array<number>(n).fill(0),
          surfaceConvectionOut: 0,
          surfaceRadiationOut: 0,
          radiationSinkTemperature: 0,
          draughtVelocity: 0,
          rayleighDarcy: 0,
          oxidantDecayLength: 0,
        };

        // -- Shell to shell, through the packed bed -----------------------
        for (let i = 0; i < n - 1; i++) {
          const Ti = matrix[i].temperature, To = matrix[i + 1].temperature;
          const Tm = 0.5 * (Ti + To);
          // Same function the in-core bed's conduction goes through: these
          // are the same pebbles packed the same way.
          const kEff = fuelPebbleBedConductivity(
            mixtureThermalConductivity(ncg, Tm), Tm, bed.pebbleDiameter);
          const gap = geo.shells[i].centroidGap;
          if (!(gap > 0)) continue;
          const Q = kEff * geo.shells[i].outerArea * (Ti - To) / gap;
          deposit(matrix[i], Q);
          deposit(matrix[i + 1], -Q);
          diag.conductionOut[i] += Q;
          diag.conductionOut[i + 1] -= Q;
        }

        // -- The outermost shell to the room -----------------------------
        // Standing in water where the room holds any, in gas above it.
        const outerArea = geo.shells[n - 1].outerArea;
        const wet = region.fluid.phase === 'vapor'
          ? 0
          : Math.min(1, nodeLiquidLevel(region) / geo.outer.height);
        const D = 2 * geo.outer.radius;

        // CONVECTION goes to the fluid, because that is what is touching it.
        let hA = 0;
        if (wet < 1) {
          hA += (1 - wet) * outerArea *
            vaporWallHeatTransfer(region, state, D, surfaceT).total;
        }
        if (wet > 0) {
          const surface: ConvectionConnection = {
            id: `heap-${matrix[n - 1].id}`, thermalNodeId: matrix[n - 1].id,
            flowNodeId: region.id, surfaceArea: outerArea,
          };
          hA += wet * outerArea *
            liquidWallHeatTransfer(region, state, surface, D).total;
        }
        if (hA > 0) {
          const Q = hA * (surfaceT - Tf);
          deposit(matrix[n - 1], Q);
          toRegion += Q;
          diag.surfaceConvectionOut = Q;
        }

        // RADIATION goes past the gas to whatever solid encloses the room (see
        // radiationSink). Only the dry part of the surface radiates - a pile
        // standing in water is exchanging with the water, not with the walls.
        if (wet < 1) {
          const sink = radiationSink(region, state);
          const Tsink = sink.temperature;
          const Q = A3_3.emissivity * SIGMA_SB * (1 - wet) * outerArea *
            (Math.pow(surfaceT, 4) - Math.pow(Tsink, 4));
          deposit(matrix[n - 1], Q);
          diag.surfaceRadiationOut = Q;
          diag.radiationSinkTemperature = Tsink;
          if (sink.nodes.length === 0) {
            // Nothing solid to radiate to, so it lands in the fluid after all.
            toRegion += Q;
          } else {
            // Shared out over the enclosure by area, each node taking its own
            // slice. Energy is conserved by construction: what the shell loses
            // is exactly what the enclosure gains.
            for (const f of sink.nodes) {
              addT(f.node.id, r => {
                r.dTemperature += f.share * Q / nodeHeatCapacity(f.node);
              });
            }
          }
        }

        // -- The draught through the pile ---------------------------------
        // Gas drawn in low, heated as it passes the pebbles, out the top.
        // Every shell is on the path, so every shell - including the
        // innermost - has a route to the room that does not go through its
        // neighbours' conduction. This is what stops a big pile behaving
        // like a solid lump, and it is also the oxygen supply the burning
        // below is limited by.
        const flow = heapDraught({ bed, region, matrix, kernels, geo });
        if (flow) {
          diag.draughtVelocity = flow.velocity;
          diag.rayleighDarcy = flow.rayleighDarcy;
          for (let i = 0; i < n; i++) {
            const Q = flow.shellConductance[i] * (matrix[i].temperature - Tf);
            if (!Number.isFinite(Q)) continue;
            deposit(matrix[i], Q);
            toRegion += Q;
            diag.draughtOut[i] = Q;
          }
        }

        if (toRegion !== 0) {
          const fr = rates.flowNodes.get(region.id) || { dMass: 0, dEnergy: 0 };
          fr.dEnergy += toRegion;
          rates.flowNodes.set(region.id, fr);
        }

        // The area the oxidant can actually reach is NOT written here: the
        // oxidation operator asks heapOxidantReachFraction for it, which
        // keeps both operators pure functions of the state.
        diag.oxidantDecayLength = heapOxidantDecayLength(matrix[n - 1], state);
        lastHeapDiagnostics.set(matrix[0].id, diag);
      }
    }

    return rates;
  }
}

/**
 * Spilled pebbles out of a bed (kg, kernels + matrix) and where they are,
 * for displays and scenario reports.
 */
export function pebbleSpillSummary(state: SimulationState, bedMatrixId: string): {
  spilledFraction: number;
  heaps: Array<{
    regionNodeId: string; mass: number; temperature: number; burnoff: number;
    /** Hottest shell, which is the middle of the pile - the number a lumped
     *  heap could not report at all. */
    peakTemperature: number;
    /** Surface temperature, i.e. the outermost shell's. */
    surfaceTemperature: number;
  }>;
} {
  const bedNode = state.thermalNodes.get(bedMatrixId);
  const bed = bedNode?.pebbleBed;
  if (!bedNode || !bed || !bedNode.initialMass) return { spilledFraction: 0, heaps: [] };
  return {
    spilledFraction: 1 - bedPieceFraction(state, bed),
    heaps: bed.heaps.map(h => {
      const shells = h.shells.map(s => ({
        m: state.thermalNodes.get(s.matrixNodeId)!,
        f: state.thermalNodes.get(s.fuelNodeId)!,
      }));
      let mass = 0, heat = 0, cap = 0, burn = 0, peak = -Infinity;
      for (const { m, f } of shells) {
        mass += m.mass + f.mass;
        const c = nodeHeatCapacity(m);
        heat += c * m.temperature; cap += c;
        burn += (m.graphiteOxidation?.burnoff ?? 0) * m.mass;
        peak = Math.max(peak, m.temperature);
      }
      return {
        regionNodeId: h.regionNodeId,
        mass,
        // Mass-weighted mean, so this stays comparable to what the lumped
        // heap used to report
        temperature: cap > 0 ? heat / cap : shells[0].m.temperature,
        burnoff: mass > 0 ? burn / shells.reduce((a, s) => a + s.m.mass, 0) : 0,
        peakTemperature: peak,
        surfaceTemperature: shells[shells.length - 1].m.temperature,
      };
    }),
  };
}

/** A heap of spilled pebbles, with the cone it makes, for drawing. */
export interface PebbleHeapState {
  /** Region the heap sits in - the flow node whose component it is drawn on. */
  regionNodeId: string;
  matrixNodeId: string;
  /** The bed these pebbles came out of - where the pile is, for drawing. */
  sourceMatrixNodeId: string;
  /** The core component that bed belongs to. */
  coreId: string;
  /** kg, matrix + kernels, over every shell. */
  mass: number;
  /** Mass-weighted mean over the shells. */
  temperature: number;
  /** The outermost shell's - what the room sees. */
  surfaceTemperature: number;
  /** The hottest shell's, which is the middle of the pile. */
  peakTemperature: number;
  /** Graphite consumed, 0-1. */
  burnoff: number;
  /** Pebble diameter, m - the pebbles the heap is made of. */
  pebbleDiameter: number;
  /** Cone at the angle of repose, m. */
  radius: number;
  height: number;
  /**
   * The hole the pebbles fell through, so a view can pile the heap up where
   * they land rather than in the middle of the room. Undefined until something
   * breaks. This does NOT depend on the discharge, so the pile does not move
   * when the bed finishes draining or the hole jams - a burst stays burst.
   */
  fedByBreakNodeId?: string;
}

/**
 * Every heap of spilled pebbles in the plant, with its cone, for drawing. A
 * heap that holds only the factory's seed mass is a few centimetres across and
 * draws as nothing, so there is no "is it spilling yet" test anywhere.
 */
export function pebbleHeapStates(state: SimulationState): PebbleHeapState[] {
  const heaps: PebbleHeapState[] = [];
  // ONE cone per heap, not one per shell: the shells are nested inside the
  // same pile and there is only one of them to draw. The shells show up in
  // the numbers instead - surfaceTemperature is what you would feel and
  // peakTemperature is the middle.
  for (const [, bedNode] of state.thermalNodes) {
    const source = bedNode.pebbleBed;
    if (!source) continue;
    for (const heap of source.heaps) {
      let mass = 0, heat = 0, cap = 0, burnMass = 0, matrixMass = 0;
      let peak = -Infinity;
      const outermost = heap.shells[heap.shells.length - 1];
      for (const s of heap.shells) {
        const m = state.thermalNodes.get(s.matrixNodeId);
        const k = state.thermalNodes.get(s.fuelNodeId);
        if (!m || !k) {
          throw new Error(`[PebbleSpill] heap in '${heap.regionNodeId}': ` +
            `shell nodes '${s.matrixNodeId}'/'${s.fuelNodeId}' are missing`);
        }
        mass += m.mass + k.mass;
        const c = nodeHeatCapacity(m);
        heat += c * m.temperature; cap += c;
        burnMass += (m.graphiteOxidation?.burnoff ?? 0) * m.mass;
        matrixMass += m.mass;
        peak = Math.max(peak, m.temperature);
      }
      const surfaceNode = state.thermalNodes.get(outermost.matrixNodeId)!;
      const geo = heapGeometry(mass, source.bulkDensity);
      // Which hole drains the source bed into this heap's region: the first of
      // the bed's own boundaries that has burst and opens into it.
      let fedByBreakNodeId: string | undefined;
      for (const boundaryId of source.boundaryNodeIds) {
        if (!state.burstStates?.get(boundaryId)?.isBurst) continue;
        const conn = state.flowConnections.find(c => c.id === `break-${boundaryId}`);
        if (conn?.toNodeId === heap.regionNodeId) { fedByBreakNodeId = boundaryId; break; }
      }
      heaps.push({
        regionNodeId: heap.regionNodeId,
        matrixNodeId: outermost.matrixNodeId,
        sourceMatrixNodeId: bedNode.id,
        coreId: source.coreId,
        mass,
        temperature: cap > 0 ? heat / cap : surfaceNode.temperature,
        surfaceTemperature: surfaceNode.temperature,
        peakTemperature: peak,
        burnoff: matrixMass > 0 ? burnMass / matrixMass : 0,
        pebbleDiameter: source.pebbleDiameter,
        radius: geo.radius,
        height: geo.height,
        fedByBreakNodeId,
      });
    }
  }
  return heaps;
}
