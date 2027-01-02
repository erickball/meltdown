/**
 * Shared per-connection hydraulics model.
 *
 * ONE model, TWO callers: FlowMomentumRateOperator (explicit dṁ/dt for RK45)
 * and PressureSolver (semi-implicit / fully implicit momentum update). Both
 * must see exactly the same driving pressures, densities, resistances, and
 * choking limits, or the implicit solve would relax flows toward a different
 * equilibrium than the explicit physics defines.
 *
 * The momentum equation both callers discretize:
 *
 *   dṁ/dt = (A / (ρ_flow · L)) · (ΔP_driving + ΔP_friction(ṁ))
 *
 *   ΔP_driving  = ΔP_pressure (hydrostatic-corrected) + ΔP_gravity + ΔP_pump
 *   ΔP_friction = -( K_form · ½ · ρ_flow · v·|v|  +  ΔP_wall(ṁ) )
 *
 * The resistance is in TWO pieces, because they are two different physical
 * things and only one of them is a constant:
 *
 *   K_form     The Reynolds-independent form losses the component declares -
 *              entrances, exits, bends, a valve body, a turbine's nozzle
 *              rows, a tube bank crossed in crossflow. Throttling scales
 *              this term (K/frac²) because a part-shut valve IS a form loss.
 *   ΔP_wall    Wall friction over every wetted passage the flow crosses,
 *              f(Re, eps/D)·(L/D)·½ρv² with f from Churchill's correlation -
 *              see pipe-friction.ts for why, and for how the resulting law
 *              (which is linear in ṁ at low Re and quadratic at high) is
 *              published to the implicit solvers as a two-term tangent.
 *              Throttling does NOT scale it: shutting a valve does not
 *              lengthen the pipe.
 *
 * This module is deliberately free of imports from rate-operators.ts /
 * pressure-solver.ts so both can import it without cycles.
 */

import { coolantOf, requireWater, WATER } from '../coolant';
import { SimulationState, FlowNode, FlowConnection, PumpState } from '../types';
import {
  totalMoles,
  totalMass as ncgTotalMass,
  mixtureCp,
  mixtureEnergy,
  gasMass as ncgGasMass,
  gasMoles,
  mixtureViscosity,
  R_GAS,
} from '../gas-properties';
import {
  passageFriction, ROUGHNESS_COMMERCIAL_STEEL,
  type FrictionPassage, type FrictionTangent,
} from '../pipe-friction';
import { criticalFlow, type CriticalFlow } from '../critical-flow';
import { stateAtPh } from '../turbine-expansion';
import { P_CRITICAL, tempOfSubcooledU } from '../otsg';
import {
  saturatedLiquidEnthalpy,
} from '../water-properties';
import { compressorHead } from './compressor';
import { pumpDischargeFlow, pumpDrives, pumpLaw, pumpRatingDensity } from './pump-curve';
import { type JetStream, jetPumpDrop, jetPumpFlows, jetPumpLines, jetPumpOf, streamArea } from './jet-pump';
import { nodeGasVolume, twoPhaseLiquidDensity } from '../mixture-properties';
import { columnGravity, levelOf, nodeVoidProfile, sharpProfile, SmearedProfile, WAVES } from './phase-profile';

// ============================================================================
// Liquid Level Calculation with Internal Obstructions
// ============================================================================

/**
 * Height the liquid stands to in a node, over the plan area it really has at
 * each height (planAreas: less whatever stands inside it).
 */
export function calculateLiquidLevelWithObstructions(node: FlowNode, liquidVolume: number): number {
  const nodeHeight = node.height ?? Math.cbrt(node.volume);
  return nodeHeight > 0 ? levelOf(node, liquidVolume) : 0;
}

// ============================================================================
// Check valve lookup
// ============================================================================

/**
 * Find the check valve guarding a flow connection.
 *
 * Check valves created from plant components are keyed by COMPONENT id with
 * the guarded connection recorded in connectedFlowPath, so a plain
 * checkValves.get(conn.id) never matches them (a long-standing silent bug -
 * user-built check valves did nothing). Match connectedFlowPath, with a
 * map-key fallback for any connection-keyed entries.
 */
export function findCheckValveForConnection(
  state: SimulationState,
  connId: string
): { crackingPressure: number } | undefined {
  if (!state.components.checkValves) return undefined;
  for (const [, cv] of state.components.checkValves) {
    if (cv.connectedFlowPath === connId) return cv;
  }
  return state.components.checkValves.get(connId);
}

// ============================================================================
// Node-local property helpers (shared between explicit and implicit callers)
// ============================================================================

/**
 * Density of the gas standing in a node's gas space, from the node's OWN
 * inventory - never re-derived from its pressure (a node that has boiled
 * down to grams still reports its last pressure).
 *
 * Both species live in the vapour space, and both are priced there, so this
 * density and the node's reported pressure are the same statement:
 *  - water vapour occupies V - V_liquid (for a two-phase node
 *    m*x / (V - V_liq) IS the saturated vapour density at its temperature,
 *    by construction);
 *  - the NCG has the same room (nodeGasVolume: the vapour space, or the
 *    pocket it has squeezed open in a liquid-full node), which is also where
 *    its partial pressure is priced (mixture-properties.ts), so a pool's
 *    1 atm air headspace reads as air.
 * When there is no liquid the two volumes are the same and this is just the
 * node's bulk density, which is the case every gas loop and every drained
 * building lives in.
 */
export function nodeGasSpaceDensity(node: FlowNode, liquidVolume: number): number {
  const vaporFraction = node.fluid.phase === 'vapor'
    ? 1
    : Math.max(0, Math.min(1, node.fluid.quality ?? 0));
  const vaporSpace = node.volume - liquidVolume;
  const steamDensity = vaporSpace > 0 ? (node.fluid.mass * vaporFraction) / vaporSpace : 0;
  // The gas is in the vapour space too (a liquid-full node's gas is in the
  // pocket it has squeezed open, dense with it)
  const gasVolume = nodeGasVolume(node);
  const ncgDensity = node.fluid.ncg && gasVolume > 0
    ? ncgTotalMass(node.fluid.ncg) / gasVolume
    : 0;
  return steamDensity + ncgDensity;
}

/**
 * The local elevation inside `node` that its pressure is priced to for a port
 * stated at `stated` - THE point a connection's line starts or ends at.
 *
 * pressureAtConnection prices head to this point, and the factory's
 * conn.elevation runs between the two ends' points, so both books must read
 * it from here: if they disagree, the difference is a column counted once on
 * the line and never inside the node, and around a closed loop it is a
 * standing head no density put there (scripts/check-gas-columns.ts, UNIFORM).
 * A header nozzle beyond the tube bundle's ends (plenumLength; the bundle
 * node does not include its plenums) left 1.6 m of phantom water on the
 * Xe-100 feed loop and 2 m on the HTGR's that way.
 *
 * - a node with no vertical extent is a point: its reference, 0;
 * - an unstated port sits at mid-height;
 * - the BOUNDARY (outside air) has no walls, so its column runs to the port;
 * - otherwise a port outside the node's extent draws from the nearest end of
 *   it (as drawCompositionAt does), and the run beyond is the line's.
 */
export function nodePortElevation(node: FlowNode, stated: number | undefined): number {
  const h = node.height ?? Math.cbrt(node.volume);
  if (h <= 0) return 0;
  if (stated === undefined) return h / 2;
  if (node.isBoundary) return stated;
  return Math.max(0, Math.min(h, stated));
}

/**
 * Pressure at a connection point inside a node.
 *
 * ONE formula for every node, and the datum it is measured from is the
 * node's LIQUID SURFACE: the level of a two-phase node, the top of a
 * liquid-full one, the base of an all-gas one. `node.fluid.pressure` is the
 * pressure AT that surface. Below it the liquid standing above the port is
 * added; above it the gas standing below the port is subtracted:
 *
 *   P(z) = P_node + rho_liquid * g * (L - z)     z <  L
 *        = P_node - rho_gas    * g * (z - L)     z >= L
 *
 * The two branches meet at the surface, so the answer is continuous as a
 * node fills or drains. A node that holds no liquid therefore carries its
 * pressure at its own BASE - which is the elevation its ports are measured
 * from and the elevation the connection-to-connection `elevation` changes
 * are measured between, so the columns inside the nodes and the columns
 * along the lines between them form one continuous ladder: around any closed
 * loop of uniform density the hydrostatic terms sum to zero, and what is
 * left when the densities differ is a real buoyancy head.
 *
 * The GAS column is what makes natural draft. A hot node's gas is lighter
 * than the outside air, so an opening low down sees a lower pressure than
 * ambient at that height and an opening high up a higher one, and the node
 * breathes: air in at the bottom, hot gas out at the top. The same term is
 * the driving head of a gas-cooled reactor's natural circulation, where a
 * hot leg and a cold leg standing over the same height carry different
 * weights of helium. It cancels EXACTLY against the outside air's own column
 * (see the atmosphere endpoint in factory.ts) when the gas inside matches
 * the gas outside, so a cold vented building has no standing draft.
 *
 * The liquid surface comes from the node's REAL vertical extent
 * (`node.height`, the component's drawn height; zero for well-mixed pipes,
 * pumps and valves, which then have no internal head at all) and from the
 * liquid volume the node actually holds, through the same obstruction-aware
 * level the draw model uses - so "where is the water" is answered once.
 * It used to be guessed from the volume as a cylinder whose height equals
 * its diameter, which turned a wide 10 m deep reservoir into a 126 m column
 * and gave squat tanks tens of metres of head they never had.
 *
 * A port drawn outside the node's extent (a valve pot with a port 3 m up)
 * still draws from somewhere inside it, as in drawCompositionAt. The one
 * exception is the BOUNDARY node - the outside air - which has no walls to
 * be outside of: its column runs to whatever elevation the opening is at,
 * above or below the terrain datum its own base sits on.
 *
 * An opening with a HEIGHT (a tear, a slot, a tall offtake) is answered with
 * the MEAN of P(z) over [elev - h/2, elev + h/2], the same span the draw
 * composition averages over. P(z) is piecewise linear, so the mean is exact:
 * each piece integrated on its own. An opening wholly under the surface or
 * wholly above it therefore gets exactly its centre's pressure, as a point
 * does - the change is only where the surface cuts across the opening, and
 * there it is what lets a tall crack keep draining until the water reaches
 * its BOTTOM rather than stopping at its centre (flow through each strip
 * goes as its own head, and the wetted strips still have some). The profile
 * is continued past the node's ends rather than clipped, so an opening that
 * overhangs the node's floor or roof does not shift its mean height and
 * inject a head the connection's own elevation change does not balance.
 */
export function pressureAtConnection(
  node: FlowNode,
  connectionElevation?: number,
  openingHeight?: number,
): number {
  const g = columnGravity(node);
  const baseP = node.fluid.pressure;
  const nodeHeight = node.height ?? Math.cbrt(node.volume);
  if (nodeHeight <= 0) return baseP;

  const elev = nodePortElevation(node, connectionElevation);

  // Where the liquid surface is, what stands under it, and what room is left
  // above it - one answer per phase, all from the node's own inventory.
  let liquidLevel: number;
  let rho_liquid: number;
  let liquidVolume: number;
  if (node.fluid.phase === 'two-phase') {
    rho_liquid = nodeLiquidDensity(node);
    // The surface where the draw model puts it: the node's own vapour space
    // (nodeGasVolume), not the mass over a density fit (see drawCompositionAt)
    liquidVolume = node.layers?.both ? node.layers.both.lower.volume
      : node.volume - Math.max(0, Math.min(node.volume, nodeGasVolume(node)));
    liquidLevel = calculateLiquidLevelWithObstructions(node, liquidVolume);
  } else if (node.fluid.phase === 'liquid') {
    // Liquid-full: the surface is the top of the node
    rho_liquid = node.fluid.mass / node.volume;
    liquidVolume = node.volume;
    liquidLevel = nodeHeight;
  } else {
    rho_liquid = 0;
    liquidVolume = 0;
    liquidLevel = 0;
  }

  const a = openingHeight ?? 0;
  if (a > 0) {
    // Mean over the opening: the liquid piece below the surface and the gas
    // piece above it, each integrated exactly (P is linear within each)
    const lo = elev - a / 2, hi = elev + a / 2;
    let integral = 0;
    const liquidTop = Math.min(hi, liquidLevel);
    if (liquidTop > lo) {
      integral += rho_liquid * g * ((liquidLevel - lo) ** 2 - (liquidLevel - liquidTop) ** 2) / 2;
    }
    const gasBottom = Math.max(lo, liquidLevel);
    if (hi > gasBottom) {
      integral -= nodeGasSpaceDensity(node, liquidVolume) * g *
        ((hi - liquidLevel) ** 2 - (gasBottom - liquidLevel) ** 2) / 2;
    }
    return baseP + integral / a;
  }

  if (elev < liquidLevel) return baseP + rho_liquid * g * (liquidLevel - elev);

  const gasColumn = elev - liquidLevel;
  if (gasColumn === 0) return baseP;
  return baseP - nodeGasSpaceDensity(node, liquidVolume) * g * gasColumn;
}

/**
 * Pressure at one end of a connection: pressureAtConnection over that end's
 * opening, which is the stated height or, with none stated, the line's bore -
 * the same nozzle drawAtEnd draws through, so a line half under water both
 * carries and feels half of it.
 *
 * A bore only stands upright in a side wall. Within a radius of the floor or
 * roof the nozzle turns to face up or down (as pullThroughVoid has it) and
 * its height shrinks to nothing, so it always fits inside the node: a drain
 * in the floor of an empty tank must not feel water standing below the floor.
 */
export function pressureAtEnd(node: FlowNode, conn: FlowConnection, fromEnd: boolean): number {
  const stated = fromEnd ? conn.fromElevation : conn.toElevation;
  const opening = fromEnd ? conn.fromOpeningHeight : conn.toOpeningHeight;
  const wind = node.isBoundary ? conn.windPressure ?? 0 : 0;
  if (opening !== undefined && opening > 0) return pressureAtConnection(node, stated, opening) + wind;
  const elev = nodePortElevation(node, stated);
  const h = node.height ?? Math.cbrt(node.volume);
  const half = node.isBoundary ? conn.hydraulicDiameter / 2
    : Math.max(0, Math.min(conn.hydraulicDiameter / 2, elev, h - elev));
  return pressureAtConnection(node, stated, 2 * half) + wind;
}

/**
 * How much of its rated head a pump develops given what is in its suction.
 *
 * The head itself already scales with the density of what the pump holds
 * (pumpRho, the node's bulk density including any gas): a helium circulator
 * develops rho_gas g H from its gas, and a water pump that has gas-locked
 * develops rho_gas g H too - a few tenths of a percent of its liquid head
 * for the same impeller. This factor is only the part the density does not
 * carry, the impeller's own loss of capability against a liquid that is
 * flashing or a mixture that is neither liquid nor gas, and it is ONE
 * continuous function of the suction state across the whole (u, v) plane:
 *
 *  1. Subcooled liquid: as the suction pressure approaches the vapor
 *     pressure, the pressure drop at the impeller eye flashes the liquid
 *     locally - cavitation - and head is lost. NPSH available =
 *     (P_suction - P_vapor) / (rho g); below the pump's NPSH required the
 *     factor falls from 1 toward the base factor at NPSH_a = 0, the
 *     saturated-liquid edge of the dome.
 *  2. Two-phase: vapor in the pump displaces the liquid the impeller works
 *     on. From the base factor at alpha = 0 the head falls through a
 *     mid-void minimum (a centrifugal pump keeps a quarter of its base
 *     factor at 50% void, a positive-displacement pump 60% - the values the
 *     earlier (1-alpha)^2 and (1-0.8 alpha) laws gave there) and recovers
 *     to 1 at alpha = 1: by then the pump is full of gas, pumpRho is the gas
 *     density, the head is a gas circulator's and there is nothing left to
 *     cavitate. The quadratic through those three points meets the liquid
 *     law at one dome edge and the gas law at the other. Both the density
 *     and this factor apply, as in the RELAP/Semiscale two-phase pump
 *     model: dP = rho_mix g H with H itself degraded mid-void.
 *  3. Single-phase gas (steam or NCG): 1. No liquid to flash, no interface
 *     to lose; all of the (small) head is in pumpRho. Returning 0 here, as
 *     this once did ("a pump full of gas develops no liquid head"), zeroed
 *     every gas circulator in the model: the Xe-100 primary loop stopped at
 *     step 1 and the plant fell over 70 s later.
 *
 * This is still what makes a drained intake matter: a water pump whose
 * suction line has run dry sits on a pot of vapor and delivers rho_vapor g H
 * instead of pushing vapor uphill with the full liquid head.
 */
export function pumpHeadFactor(
  pump: { npshRequired?: number; pumpType?: PumpState['pumpType'] },
  suctionNode: FlowNode,
  pumpRho: number
): number {
  const coolant = coolantOf(suctionNode);
  const g = 9.81;
  const pumpType = pump.pumpType ?? 'centrifugal';
  // Head kept at incipient cavitation (NPSH_a = 0, saturated liquid)
  const baseFactor = pumpType === 'centrifugal' ? 0.85 : 0.95;
  const phase = suctionNode.fluid.phase;

  if (phase === 'vapor') return 1.0;

  // The liquid law, from the liquid's own subcooling: 1 with NPSH in hand,
  // falling to the base factor as the suction reaches its vapour pressure.
  // Evaluated for a two-phase pot too, because "two-phase" says only that
  // the pot holds some gas space - a cold casing with a bubble of air at
  // its top is not cavitating, and its impeller, drawing from the bottom,
  // sees subcooled liquid. What the two-phase branch below adds is the
  // loss to VOID displacing the liquid the impeller works on.
  const npshAvailable = (suctionNode.fluid.pressure - coolant.saturationPressure(suctionNode.fluid.temperature)) / (pumpRho * g);
  const npshRequired = pump.npshRequired ?? 5;
  const liquidFactor = npshAvailable >= npshRequired
    ? 1.0
    : baseFactor + (1.0 - baseFactor) * Math.max(0, npshAvailable / npshRequired);

  if (phase === 'two-phase') {
    // Void fraction from what the pot actually holds - its vapour space as
    // the mixture solve left it (nodeGasVolume, the same book the draw model
    // keeps), not a density-fit estimate of the liquid's volume
    const alpha = suctionNode.volume > 0
      ? Math.max(0, Math.min(1, nodeGasVolume(suctionNode) / suctionNode.volume))
      : 1;
    // Quadratic through (0, liquidFactor), (1/2, midVoidFactor), (1, 1):
    // continuous with the liquid law at alpha = 0 whatever the subcooling
    // (it used to start every two-phase pot at the saturated value, a 15%
    // step at the dome edge for a pot that was merely holding a little air)
    const midVoidFactor = liquidFactor * (pumpType === 'centrifugal' ? 0.25 : 0.6);
    const chord = liquidFactor * (1 - alpha) + alpha;
    const sag = 4 * ((liquidFactor + 1) / 2 - midVoidFactor);
    return chord - sag * alpha * (1 - alpha);
  }

  return liquidFactor;
}

/**
 * Density of a node's LIQUID zone, kg/m³ - what stands under the surface, and
 * what a liquid draw is made of.
 *
 *  - A liquid node: the liquid it actually holds, over the room it actually
 *    has (the whole node, less any pocket its gas has squeezed open).
 *  - Anything else: saturated liquid at the node's temperature, from the steam
 *    tables, compressed by whatever gas shares the vapour space
 *    (twoPhaseLiquidDensity) - the SAME liquid the mixture solve squeezed to
 *    size the vapour space (nodeGasVolume), so the level, the head of the
 *    liquid under it and the density of a draw from it are one statement.
 *    (Plain saturated density priced a blanketed pool's water at P_sat while
 *    a liquid node at the same pressure and temperature carried its
 *    compression: a phantom loop head between them.)
 *
 * (This was a three-piece linear fit in temperature, 1000 - 0.08*T_C and so
 * on. It was 4% light at 200 C and 3% light at 285 C - on a liquid node as
 * well, where the true density was sitting in the node the whole time - so
 * every hot line's momentum density and every hot tank's liquid head were off
 * by that much from the equation of state the rest of the model used.)
 *
 * A moving-boundary OTSG tube's zones are the partition's sections, not the
 * bulk state: its liquid zone is the economizer section, at the mean specific
 * volume the partition solved for it - the same section mean the liquid draw's
 * enthalpy (hLiquidOut) is priced at.
 */
export function nodeLiquidDensity(node: FlowNode): number {
  const ev = node.otsg?.lastEval;
  if (ev) return otsgZoneDensity(node, ev.vLiquidOut, 'vLiquidOut');
  if (node.layers?.both) return nodeBulkDensity(node.layers.both.lower);
  if (node.fluid.phase === 'liquid') {
    return node.fluid.mass / (node.volume - nodeGasVolume(node));
  }
  return twoPhaseLiquidDensity(node);
}

/** 1/v for an OTSG section, refusing a specific volume the partition never
 *  wrote (a state restored from before these fields existed, or a broken
 *  evaluation) rather than pricing a line at NaN or at a made-up density. */
function otsgZoneDensity(node: FlowNode, v: number, what: string): number {
  if (!(v > 0) || !Number.isFinite(v)) {
    throw new Error(`[OTSG] ${node.id}: partition evaluation carries no usable ${what} ` +
      `(${v} m3/kg) - a draw from this tube has no density to be priced at.`);
  }
  return 1 / v;
}

/**
 * Total node density including non-condensible gas mass. fluid.mass is
 * WATER only (NCG is tracked in moles alongside), so any density used for
 * momentum, inertia, or pump head on a gas-bearing node must add the NCG
 * mass back or a helium-filled node reads as near-vacuum.
 */
export function nodeBulkDensity(node: FlowNode): number {
  const gasMass = node.fluid.ncg ? ncgTotalMass(node.fluid.ncg) : 0;
  return (node.fluid.mass + gasMass) / node.volume;
}

/**
 * Density of a node's VAPOUR zone, kg/m³ - steam plus the gas sharing the
 * space with it; what a vapour draw is made of.
 *
 *  - A vapour node: the node's own bulk density (water + gas over V). No
 *    model at all.
 *  - Anything else: saturated vapour at the node's temperature, from the steam
 *    tables, plus the gas over the vapour space it actually has
 *    (nodeGasVolume - where the mixture solve prices its partial pressure).
 *
 * (This was ideal-gas steam at its partial pressure, P*M/(R*T), floored at
 * 0.1 kg/m³. The ideal gas is 40% light on saturated steam at 165 bar, and
 * the floor is 2.5x the true density of the steam in a condenser at 0.055
 * bar - which is the density the exhaust line's momentum was being priced
 * with.)
 *
 * An OTSG tube's vapour zone is its superheat outlet: the specific volume the
 * partition built alongside hSteamOut, from the same states with the same
 * weights, so the vapour draw's density and enthalpy describe one fluid.
 */
export function nodeVaporDensity(node: FlowNode): number {
  const coolant = coolantOf(node);
  const ev = node.otsg?.lastEval;
  const ncg = node.fluid.ncg;
  if (node.layers?.both) return nodeBulkDensity(node.layers.both.upper);
  if (!ev && node.fluid.phase === 'vapor') return nodeBulkDensity(node);
  let rho = ev
    ? otsgZoneDensity(node, ev.vSteamOut, 'vSteamOut')
    : coolant.saturatedVaporDensity(node.fluid.temperature);
  if (ncg && totalMoles(ncg) > 0) {
    const gasVolume = nodeGasVolume(node);
    if (gasVolume > 0) rho += ncgTotalMass(ncg) / gasVolume;
  }
  return rho;
}

/**
 * What a connection draws from a node, as a composition rather than a bare
 * label. The node's vertical phase profile has three zones (clarified pool /
 * froth / clear vapor for tanks; economizer / boiling / superheat for OTSG
 * partitions); the offtake samples them over its opening
 * [elev - h/2, elev + h/2] (its bore where no openingHeight is stated) and as
 * far beyond it as its flow pulls the surface (pullThroughVoid). All strips of the opening share one velocity, so zone AREA fractions weight
 * densities directly and MASS-flow weights are rho-weighted area fractions -
 * a level sweeping past a finite opening crossfades the drawn density and
 * enthalpy instead of stepping.
 *
 * One shared answer for the momentum operators, the pressure solver's
 * choking pass and the rate operator's draw pricing (they used to carry
 * diverging copies).
 */
export interface DrawComposition {
  /** Pure label when the whole opening sits in one zone, else 'mixture'. */
  phase: 'liquid' | 'vapor' | 'mixture';
  /** Opening-area fractions per zone, sum to 1. */
  fLiquid: number; fMixture: number; fVapor: number;
  /** Mass-flow weights per zone (rho-weighted area fractions), sum to 1. */
  wLiquid: number; wMixture: number; wVapor: number;
  /** Opening-mean density of what is flowing (momentum/choking density). */
  rho: number;
  /**
   * The water's specific enthalpy (J/kg) in each zone's share of this draw
   * [liquid, mixture, vapor], when the donor knows it AT THE OPENING rather
   * than per zone: a once-through boiler tube, whose state varies along
   * each section (otsgProfileDraw). Unset for every other donor, whose
   * zones are uniform and priced by zoneWaterEnthalpy.
   */
  hZone?: [number, number, number];
  /**
   * K - how much hotter (or colder) than the donor's own temperature the
   * vapour and gas in this draw are, when the donor's gas varies along it: a
   * once-through bundle's shell, which holds the mean of its gas profile and
   * hands each nozzle the profile's value there (shellDrawTemperature).
   * Unset for every other donor.
   */
  dTGas?: number;
  /** K - the same for everything in the draw, liquid too: the donor is a side
   *  of a sectioned exchanger, and this its stream at the nozzle
   *  (FlowNode.streamProfile). */
  dTStream?: number;
}

/**
 * The temperature of the gas leaving `node` through an opening at
 * `elevation`: the node's own, except for a once-through bundle's shell,
 * which publishes its gas profile (FlowNode.shellGasProfile). The nozzle's
 * place along the bundle is its elevation between the shell's lowest and
 * highest connection; a shell whose connections are all at one height gives
 * no axis, and gas leaves it at the feed end, where a once-through boiler is
 * built to let it out.
 */
export function shellDrawTemperature(node: FlowNode, elevation: number | undefined): number {
  const prof = node.shellGasProfile;
  if (!prof) return node.fluid.temperature;
  const n = prof.TDraw.length;
  if (!(prof.hi > prof.lo)) return prof.TDraw[0];
  const e = elevation ?? (node.height ?? Math.cbrt(node.volume)) / 2;
  const k = Math.min(n - 1, Math.max(0, Math.floor((e - prof.lo) / (prof.hi - prof.lo) * n)));
  return prof.TDraw[k];
}

/** The temperature a stream is at where a line meets its bundle, in a sectioned exchanger. */
export function streamTemperatureAt(node: FlowNode, position: number | undefined): number {
  const T = node.streamProfile!, x = (position ?? 0.5) * (T.length - 1), i = Math.min(T.length - 2, Math.floor(x));
  return T[i] + (x - i) * (T[i + 1] - T[i]);
}

/**
 * In a vessel of two regions (FlowNode.layers) a draw's liquid is what stands
 * below the level and its vapour what stands above it, each as it is, with
 * whatever bubbles or drops it holds: the region a zone stands for, as a node.
 */
function regionFor(node: FlowNode, zone: 'liquid' | 'vapor' | 'mixture'): FlowNode | undefined {
  const both = node.layers?.both;
  return both && zone !== 'mixture' ? zone === 'liquid' ? both.lower : both.upper : undefined;
}

/**
 * The WATER share of the mass one zone of `node` delivers. Liquid-zone flow
 * leaves the gas behind in the vapour space (share 1). A vapour draw from a
 * two-phase node carries the vapour space's steam and gas in proportion; a
 * mixture draw, or any draw from a single-phase node, the whole inventory's.
 * A helium-filled node (~no water) delivers ~pure gas and a steam node ~pure
 * water, with no special cases.
 */
export function zoneWaterShare(node: FlowNode, zone: 'liquid' | 'vapor' | 'mixture'): number {
  const region = regionFor(node, zone);
  if (region) return zoneWaterShare(region, 'mixture');
  if (zone === 'liquid') return 1;
  const ncg = node.fluid.ncg;
  // GAS mass, not the composition's total: the fission product aerosol rides
  // in the same composition but is not gas, and what this function answers is
  // how much of a draw is water rather than gas (gas-properties.ts, gasMass).
  if (!(gasMoles(ncg) > 0)) return 1;
  const gasMass = ncgGasMass(ncg);
  const steamMass = zone === 'vapor' && node.fluid.phase === 'two-phase'
    ? node.fluid.mass * (node.fluid.quality ?? 0)
    : node.fluid.mass;
  const total = gasMass + steamMass;
  return total > 0 ? steamMass / total : 1;
}

/**
 * Enthalpy the node's non-condensible gas holds, J: n·Cp·T - its internal
 * energy n·Cv·T plus its own flow work n·R·T (Dalton: the gas is at its
 * partial pressure over the vapour space, and P_gas·V_gas = n·R·T).
 */
export function nodeGasEnthalpy(node: FlowNode): number {
  const ncg = node.fluid.ncg;
  if (!ncg) return 0;
  const n = totalMoles(ncg);
  // U(T) + n R T. Cp depends on temperature, so n*Cp(T)*T is NOT the
  // enthalpy integral - the caloric model's own U is.
  const T = node.fluid.temperature;
  return n > 0 ? mixtureEnergy(ncg, T) + n * R_GAS * T : 0;
}

/**
 * Specific internal energy of the node's WATER, J/kg: the node's total
 * internal energy less the n·Cv·T its non-condensible gas holds, over the
 * water mass. `fluid.internalEnergy / fluid.mass` is NOT this - the energy is
 * the node total and the mass is water only - and anything that takes a
 * (u, v) point to the steam tables needs the water's own u.
 *
 * Valid on a SOLVED node only: the temperature must be the mixture solve's
 * answer for this energy (the same condition as zoneWaterEnthalpy). The
 * subtraction loses precision as the water becomes a trace under a large gas
 * inventory, so this is for nodes whose water matters (liquid, two-phase); a
 * gas space should be priced from its temperature instead.
 */
export function nodeWaterSpecificEnergy(node: FlowNode): number {
  const f = node.fluid;
  if (!(f.mass > 0)) {
    throw new Error(`[nodeWaterSpecificEnergy] '${node.id}' holds no water (mass=${f.mass} kg)`);
  }
  const ncg = f.ncg;
  const n = ncg ? totalMoles(ncg) : 0;
  const gasEnergy = n > 0 ? mixtureEnergy(ncg!, f.temperature) : 0;
  return (f.internalEnergy - gasEnergy) / f.mass;
}

/**
 * Specific internal energy of the STEAM a reaction is about to consume
 * (J/kg) - the oxidation operators' price for steam they take out of a node.
 *
 * Two-phase: the vapour over a pool is saturated, so u_g at the node's
 * temperature is exact, and the node's own mean would be far too low (it is
 * mostly liquid). Otherwise every bit of the node's water IS the vapour, so
 * the node's own energy split is the vapour's u - and taking the node's own
 * number is what makes removing steam leave the rest of the node where it
 * was. Replaces the flat 2.0e6 J/kg both oxidation operators used to carry,
 * which ran up to ~40% low at the temperatures they actually matter at.
 */
export function steamSpecificEnergy(node: FlowNode): number {
  const coolant = coolantOf(node);
  if (node.layers?.both) return steamSpecificEnergy(node.layers.both.upper);
  const f = node.fluid;
  // Two-phase: the vapour over a pool is saturated, and u_g is exact.
  if (f.phase === 'two-phase') return coolant.saturatedVaporEnergy(f.temperature);
  // Any water at all: it IS the vapour, so the node's own split is its u, and
  // using the node's own number is what makes the exchange leave the rest of
  // the node where it was.
  if (f.mass > 0) return nodeWaterSpecificEnergy(node);
  // A DRY node. This is not a fallback - it is the only defined answer, and
  // it comes up for real: combustion makes steam in a gas space that holds
  // none yet, so there is no water state to read and the question is simply
  // "what does a mole of steam at T hold?". Ideal-gas water from the same
  // harmonic-oscillator model every other gas uses, anchored on the steam
  // tables' own saturated-vapour value at the triple point so it lands on
  // their scale rather than a parallel one.
  return coolant.thinVaporEnergy(f.temperature);
}

/** Specific internal energy of steam too thin to have a pressure of its own,
 *  J/kg at temperature T. */
export function thinSteamEnergy(T: number): number {
  return WATER.thinVaporEnergy(T);
}

/**
 * Specific enthalpy (J/kg of WATER) of the water one zone of `node` delivers.
 * THE pricing of a water draw: the transport operator books it, the pressure
 * solver's energy-coupled closure weighs it, and a turbine expands from it,
 * so they cannot disagree about what a kilogram leaving a node carries.
 *
 * Everything here is the node's own solved state - no caloric fits.
 *
 * Whole-inventory draws (any draw from a single-phase node, a mixture draw
 * from a two-phase one). The node's total enthalpy U + P·V splits EXACTLY
 * into the gas's n·Cp·T and the water's remainder:
 *
 *   U          = U_water + n·Cv·T                     (one temperature)
 *   P·V        = P·V_liquid + P_steam·V_gas + n·R·T   (Dalton in the vapour space)
 *   H_water    = U_water + P·V_liquid + P_steam·V_gas = (U + P·V) − n·Cp·T
 *
 * i.e. the liquid carries the flow work of the TOTAL pressure that pushes it
 * out, the steam the flow work of its own partial pressure, and the gas the
 * rest. T and P are the mixture solve's answer for this (m, U, V, n), so the
 * identity holds to the solve's own tolerance for every water fraction - a
 * steam line, a flooded vessel and grams of humidity in a helium loop alike.
 * (This replaced a linear caloric fit for the water/gas energy split and an
 * ideal-gas pressure blended in by specific volume; both priced a draw at a
 * state the node was not in.)
 *
 * Separated draws from a two-phase node hand over that saturated phase at the
 * node's temperature, from the steam tables. Summed over the inventory these
 * give the same H_water as above.
 */
export function zoneWaterEnthalpy(
  node: FlowNode, zone: 'liquid' | 'vapor' | 'mixture', comp?: DrawComposition,
): number {
  const coolant = coolantOf(node);
  // A draw that carries its own prices (a boiler tube's, read off the
  // partition's axial profile at the opening) is priced at them: the state
  // at the nozzle, not a section-wide figure.
  if (comp?.hZone) return comp.hZone[zone === 'liquid' ? 0 : zone === 'mixture' ? 1 : 2];
  if (node.otsg?.lastEval) {
    throw new Error(`[OTSG] ${node.id}: a ${zone} draw from a boiler tube was priced without ` +
      `its draw composition - the tube's state varies along its length, so the price needs ` +
      `the opening it leaves by.`);
  }
  const region = regionFor(node, zone);
  if (region) return zoneWaterEnthalpy(region, 'mixture');
  const f = node.fluid;
  // Steam leaving a bundle's shell leaves at the gas profile's temperature
  // at its nozzle, with the gas it rides in (DrawComposition.dTGas).
  // cp at the MIDPOINT of the offset, not at either end: the offset is an
  // enthalpy difference over dTGas, so the mean cp across that span is the
  // exact secant of the caloric curve to second order. The node's own
  // temperature is in hand here, which is what makes the flat 37 J/mol-K this
  // used to carry replaceable at all (see steamInGasCp).
  const offset = comp?.dTGas !== undefined && zone !== 'liquid'
    ? coolant.vaporCp(f.temperature + 0.5 * comp.dTGas) * comp.dTGas
    : comp?.dTStream ? streamOffset(node, zone, comp.dTStream) : 0;
  if (f.phase !== 'two-phase' || zone === 'mixture') {
    // No water: nothing to price (the caller's water share is zero too)
    if (!(f.mass > 0)) return 0;
    return (f.internalEnergy + f.pressure * node.volume - nodeGasEnthalpy(node)) / f.mass + offset;
  }
  const T = f.temperature;
  if (zone === 'liquid') {
    return coolant.saturatedLiquidEnergy(T) + f.pressure / coolant.saturatedLiquidDensity(T) + offset;
  }
  return coolant.saturatedVaporEnergy(T) + coolant.saturationPressure(T) / coolant.saturatedVaporDensity(T) + offset;
}

/** J/kg the water of a draw holds for being `dT` off its node's temperature, on
 *  the heat capacity half way: the exact difference to second order. */
function streamOffset(node: FlowNode, zone: 'liquid' | 'vapor' | 'mixture', dT: number): number {
  const coolant = coolantOf(node), T = node.fluid.temperature + 0.5 * dT, x = zoneSteamFraction(node, zone);
  return dT * ((x < 1 ? (1 - x) * coolant.liquidHeatPerDegree(T) : 0) + (x > 0 ? x * coolant.vaporCp(T) : 0));
}

/**
 * Steam's share of the water a `zone` draw carries (0 = all liquid, 1 = all
 * steam), on exactly the convention zoneWaterEnthalpy prices it at: a
 * separated draw hands over that saturated phase, and a mixture draw hands
 * over the node's bulk water at the node's own quality. Splitting the release
 * book any other way would disagree with the enthalpy the same draw was
 * billed at.
 */
export function zoneSteamFraction(
  node: FlowNode, zone: 'liquid' | 'vapor' | 'mixture',
): number {
  const region = regionFor(node, zone);
  if (region) return zoneSteamFraction(region, 'mixture');
  if (zone === 'liquid') return 0;
  if (zone === 'vapor') return 1;
  const f = node.fluid;
  if (f.phase === 'two-phase') return f.quality ?? 0;
  return f.phase === 'vapor' ? 1 : 0;
}

/**
 * The temperature the gas in a draw leaves at: the donor's own, or a bundle
 * shell's profile value at the nozzle (DrawComposition.dTGas). The transport
 * bills the gas n·Cp at this, and the pressure solver's closure weighs it at
 * the same (zoneDrawEnthalpy).
 */
export function drawGasTemperature(node: FlowNode, comp?: DrawComposition): number {
  return node.fluid.temperature + (comp?.dTGas ?? comp?.dTStream ?? 0);
}

/**
 * Specific enthalpy per kg of EVERYTHING one zone delivers (water plus the
 * gas that rides with it): the water at zoneWaterEnthalpy, the gas at its
 * n·Cp·T per kg, weighted by zoneWaterShare.
 */
export function zoneDrawEnthalpy(
  node: FlowNode, zone: 'liquid' | 'vapor' | 'mixture', comp?: DrawComposition,
): number {
  const region = regionFor(node, zone);
  if (region) return zoneDrawEnthalpy(region, 'mixture');
  const w = zoneWaterShare(node, zone);
  if (w >= 1) return zoneWaterEnthalpy(node, zone, comp);
  const ncg = node.fluid.ncg!;
  const T_gas = drawGasTemperature(node, comp);
  const hGas = (mixtureEnergy(ncg, T_gas) + totalMoles(ncg) * R_GAS * T_gas) /
    ncgTotalMass(ncg);
  return (w > 0 ? w * zoneWaterEnthalpy(node, zone, comp) : 0) + (1 - w) * hGas;
}

/** Mass fraction of a draw that is non-condensible gas (the rest is water). */
export function drawGasMassFraction(node: FlowNode, comp: DrawComposition): number {
  const water = comp.wLiquid * zoneWaterShare(node, 'liquid')
    + (comp.wMixture > 0 ? comp.wMixture * zoneWaterShare(node, 'mixture') : 0)
    + (comp.wVapor > 0 ? comp.wVapor * zoneWaterShare(node, 'vapor') : 0);
  return Math.max(0, 1 - water);
}

export function drawCompositionAt(
  node: FlowNode,
  connectionElevation?: number,
  massFlowRate: number = 0,
  phaseTolerance?: number,
  openingHeight?: number,
  out?: DrawComposition,
  needRho: boolean = true,
  flowArea: number = 0,
  bore: number = 0,
): DrawComposition {
  const comp = drawZonesAt(
    node, connectionElevation, massFlowRate, phaseTolerance, openingHeight, out, needRho,
    flowArea, bore);
  // A bundle's shell hands each nozzle the gas at ITS place on the profile.
  if (node.shellGasProfile) {
    const off = shellDrawTemperature(node, connectionElevation) - node.fluid.temperature;
    if (coolantOf(node) === WATER) comp.dTGas = off; else comp.dTStream = off;
  }
  return comp;
}

/**
 * What a connection draws from the node at one of its ends: drawCompositionAt
 * with that end's elevation, tolerance and opening, and the nozzle's bore -
 * without which there is no pull-through (a point has no reach). Every
 * operator that asks what a line is carrying asks it here, so the momentum
 * solve, the pressure closure and the transport cannot answer for different
 * nozzles.
 */
export function drawAtEnd(
  node: FlowNode, conn: FlowConnection, fromEnd: boolean, massFlowRate: number,
  out?: DrawComposition, needRho: boolean = true,
): DrawComposition {
  const comp = fromEnd
    ? drawCompositionAt(node, conn.fromElevation, massFlowRate, conn.fromPhaseTolerance,
      conn.fromOpeningHeight, out, needRho, conn.flowArea, conn.hydraulicDiameter)
    : drawCompositionAt(node, conn.toElevation, massFlowRate, conn.toPhaseTolerance,
      conn.toOpeningHeight, out, needRho, conn.flowArea, conn.hydraulicDiameter);
  if (node.streamProfile) {
    comp.dTStream = streamTemperatureAt(node, fromEnd ? conn.fromBundlePosition : conn.toBundlePosition) - node.fluid.temperature;
  }
  return comp;
}

// ============================================================================
// Pull-through: how far from its nozzle a draw reaches
// ============================================================================
//
// Water leaving by a nozzle pulls the surface above it down, and once the
// surface is within a certain depth the gas comes through with it; gas leaving
// by a nozzle above the surface lifts water the same way. The off-take model
// is the UK one used in RELAP5/MOD3 (Bryce, NUREG/IA-0096, 1993, after Ardron
// & Bryce and Smoglie & Reimann). Onset depth, eqs (1)-(2):
//
//   h_b = K W_k^0.4 / (g rho_k drho)^0.2
//
// with k the CONTINUOUS phase (water for a drain, gas for a vent) and W_k its
// own share of the flow. Gas mass fraction drawn, eqs (3)-(5), with R the
// surface's height over the nozzle in units of h_b and
// x0 = 1.15/(1 + sqrt(rho_f/rho_g)):
//
//   down:  x = x0^(2.5R)    [1 - R(1+R)/2 x0^(1-R)]^0.5     R: 0 .. 1
//   side:  x = x0^(1 + C R) [1 - R(1+R)/2 x0^(1-R)]^0.5     R: -1 .. 1
//   up:    x = R^(3.25 (1-R)^2)                             R: 0 .. 1
//
// A bottom nozzle's draw is all gas when the last of the water is gone, and
// the water a shallow puddle gives up falls continuously to nothing with its
// depth. That is what limits a draw from a nearly empty zone.
//
// The surface position is written as a function of what is drawn, not the
// other way round: at each R the correlation gives x, x gives W_k, and W_k
// gives h_b, so the coupling between the draw and its own onset depth is
// consistent by construction. (Bryce, section 4: evaluated at last step's
// phase flows instead, it "is an invitation to instability".)
//
// K for a drain is the vortex-free 1.17 (Smoglie, KfK 3861, fig. 27), not
// Bryce's 1.5, which lies between that and the 2.0 of a drain left to swirl:
// a plant's drains have vortex breakers.
//
// Three limits the correlations do not cover, being for a small, fast branch
// on a large pipe (Froude number squared 200 to 5000, against ~0.1 for a
// condenser's outlet):
//  - eq (1) is the pull of a POINT: speed Q/(2 pi h^2) at the surface, onset
//    where its head reaches a fixed fraction of h. A real mouth of radius a is
//    never approached faster than the pipe runs. With the speed over a disc,
//    Q/(2 pi (h^2 + a^2/2)) on its axis and Q/(2 pi (a + s)^2) at s beyond its
//    lip, the same onset condition is
//      h (h^2 + a^2/2)^2 = h_b^5      over or under the nozzle
//      s (a + s)^4       = h_b^5      above or below a side one
//    which is h_b again for a small mouth, and for a wide slow one a dip of
//    the order of its velocity head;
//  - the surface cannot be outside the node, so h_b is limited to the room
//    between the opening and the floor or ceiling (section 3.7);
//  - the surface dips because the fluid speeds up into the nozzle, by
//    rho/2 (u_n^2 - u_s^2). h_b^5 goes as that head, hence the factor
//    (1 - (A/A_s)^2)^0.2: a nozzle as wide as its vessel pulls nothing down.
const PULL_DOWN = 1.17, PULL_UP = 1.67, PULL_SIDE_GAS = 0.75, PULL_SIDE_LIQUID = 0.69;
const PULL_SIDE_C_GAS = 1.09;   // surface above the nozzle; 1.00 below it

/** The heights R the drawn mix is evaluated at; it is linear between them. */
const PULL_R = [1, 0.99, 0.97, 0.94, 0.9, 0.85, 0.79, 0.72, 0.64, 0.56, 0.48, 0.4, 0.32, 0.25,
  0.18, 0.12, 0.06, 0.02, 0,
  -0.04, -0.1, -0.17, -0.24, -0.32, -0.41, -0.5, -0.6, -0.7, -0.8, -0.9, -0.96, -1];
const PULL_UP_X = PULL_R.map(r => r < 0 ? Math.pow(-r, 3.25 * (1 + r) * (1 + r)) : 0);

/**
 * How far a mouth of radius `a` pulls the surface: the root of the onset
 * condition above, given the point-sink depth to the fifth power. Both left
 * sides are convex and increasing, so Newton from above falls straight to it.
 */
function mouthReach(h5: number, a: number, side: boolean): number {
  if (!(h5 > 0)) return 0;
  if (h5 === Infinity) return Infinity;
  const b = a * a / 2;
  let h = Math.min(Math.pow(h5, 0.2), h5 / (side ? a * a * a * a : b * b));
  for (let i = 0; i < 60; i++) {
    const q = side ? (a + h) * (a + h) : h * h + b;
    const f = h * q * q - h5;
    const df = side ? q * (a + h) * (a + 5 * h) : q * (5 * h * h + b);
    const dh = f / df;
    h -= dh;
    if (Math.abs(dh) <= 1e-9 * h) return h;
  }
  throw new Error(`[Draw] no reach found for a mouth of radius ${a} m (h_b^5 = ${h5} m^5).`);
}

/**
 * Gas share by volume of what a nozzle draws from a node whose void profile
 * is `profile` (phase-profile.ts).
 *
 * For a sharp surface at height z the pull-through model gives the void drawn,
 * v(z), falling from 1 to 0 as z rises past the nozzle. A froth or a sloshing
 * band is a spread of surface positions whose distribution is the profile
 * itself (there is gas at z exactly when the surface is below z), so the draw
 * is v averaged over that spread; by parts, the profile averaged with the
 * weight -dv/dz. With no flow the weight collapses onto the opening and this
 * is the profile averaged over the opening's height.
 */
export function pullThroughVoid(
  elev: number, H: number, plan: number, openingHeight: number,
  flowArea: number, bore: number, massFlow: number,
  rhoL: number, rhoV: number, profile: SmearedProfile,
): number {
  const { b1, b2 } = profile;
  // Which way the nozzle faces is where it is: a bore whose centre is closer
  // to the floor than its own radius cannot be in the side wall. Between the
  // two the nozzle is on the turn of the shell, and is part of each. A
  // stated opening height is a tall hole in the side.
  const r = bore / 2;
  let wBottom = 0, wTop = 0;
  if (!(openingHeight > 0) && r > 0) {
    wBottom = 1 - Math.min(1, elev / r);
    wTop = 1 - Math.min(1, (H - elev) / r);
    const both = wBottom + wTop;
    if (both > 1) { wBottom /= both; wTop /= both; }
  }
  const wSide = 1 - wBottom - wTop;
  const half = openingHeight > 0 ? openingHeight / 2 : r;
  const lo = Math.max(0, elev - half), hi = Math.min(H, elev + half);

  // h_b^5 per K^5 and per share squared of the flow, with each phase as the
  // continuous one. Several equal openings (a lumped bundle: more area than
  // its bore accounts for) share the flow between them.
  const drho = rhoL - rhoV;
  const beta = flowArea / plan;
  let perL = 0, perV = 0;
  if (bore > 0 && massFlow > 0 && beta < 1) {
    const each = massFlow / (flowArea / (Math.PI * bore * bore / 4));
    const head = (1 - beta * beta) * each * each / 9.81;
    // No density difference, no stratification to respect: the draw reaches
    // everything (the room limit below then sets it).
    perL = drho > 0 ? head / (rhoL * drho) : Infinity;
    perV = drho > 0 ? head / (rhoV * drho) : Infinity;
  }
  const down = (share: number): number =>
    Math.min(mouthReach(PULL_DOWN ** 5 * perL * share * share, r, false), H);
  const up = (share: number): number =>
    Math.min(mouthReach(PULL_UP ** 5 * perV * share * share, r, false), H);
  const above = (share: number): number =>
    Math.min(mouthReach(PULL_SIDE_GAS ** 5 * perL * share * share, r, true), H - hi);
  const below = (share: number): number =>
    Math.min(mouthReach(PULL_SIDE_LIQUID ** 5 * perV * share * share, r, true), lo);

  // Surface heights beyond which the draw is pure. Nearly every draw in a
  // plant is out here. For a nozzle facing one way that is settled by putting
  // the gap to the surface into the onset condition, without solving it.
  if (wSide === 1) {
    const over = b1 - hi, under = lo - b2;
    if (over >= 0 && over * Math.pow(r + over, 4) >= PULL_SIDE_GAS ** 5 * perL) return 0;
    if (under >= 0 && under * Math.pow(r + under, 4) >= PULL_SIDE_LIQUID ** 5 * perV) return 1;
  } else if (wBottom === 1) {
    if (b1 >= 0 && b1 * Math.pow(b1 * b1 + r * r / 2, 2) >= PULL_DOWN ** 5 * perL) return 0;
  } else if (wTop === 1) {
    const under = H - b2;
    if (under >= 0 && under * Math.pow(under * under + r * r / 2, 2) >= PULL_UP ** 5 * perV) return 1;
  }
  const zPureLiquid = (wSide > 0 ? wSide * (hi + above(1)) : 0)
    + (wBottom > 0 ? wBottom * down(1) : 0) + wTop * H;
  if (zPureLiquid <= b1) return 0;
  const zPureVapor = (wSide > 0 ? wSide * (lo - below(1)) : 0)
    + (wTop > 0 ? wTop * (H - up(1)) : 0);
  if (zPureVapor >= b2) return 1;
  // A reach of nothing (a pipe or valve has no height to draw from): the
  // profile at that point
  if (zPureLiquid <= zPureVapor) return profile.at(zPureLiquid);

  const lnX0 = Math.log(1.15 / (1 + Math.sqrt(rhoL / rhoV)));
  let vPrev = 0, zPrev = zPureLiquid;
  let sum = 0;
  for (let i = 1; i < PULL_R.length; i++) {
    const R = PULL_R[i];
    const last = i === PULL_R.length - 1;
    const bracket = Math.sqrt(1 - 0.5 * R * (1 + R) * Math.exp((1 - R) * lnX0));
    let x = 0, z = 0;
    if (wSide > 0) {
      const xs = last ? 1 : Math.exp((1 + (R > 0 ? PULL_SIDE_C_GAS : 1) * R) * lnX0) * bracket;
      const vs = xs * rhoL / (xs * rhoL + (1 - xs) * rhoV);
      x += wSide * xs;
      z += wSide * (hi - vs * (hi - lo) + (R > 0
        ? R * above(1 - xs) : R * below(xs)));
    }
    if (wBottom > 0) {
      if (R > 0) {
        const xb = Math.exp(2.5 * R * lnX0) * bracket;
        x += wBottom * xb;
        z += wBottom * R * down(1 - xb);
      } else {
        x += wBottom;
      }
    }
    if (wTop > 0) {
      const xt = PULL_UP_X[i];
      x += wTop * xt;
      z += wTop * (H + (R < 0 ? R * up(xt) : 0));
    }
    const v = last ? 1 : x * rhoL / (x * rhoL + (1 - x) * rhoV);
    if (v !== vPrev) sum += (v - vPrev) * profile.mean(z, zPrev);
    if (z <= b1) break;            // water from here down
    vPrev = v; zPrev = z;
  }
  return sum;
}

const drawProfile = new SmearedProfile();

/**
 * What stands across an opening of a two-phase node, bottom to top: what is
 * under the waves, the band they sweep, and what is over them, each with its
 * own mean void. `f` is its share of the opening. (Everything under the level
 * may hold bubbles and everything over it drops: phase-profile.ts.)
 */
export function openingVoids(
  node: FlowNode, elevation: number | undefined, phaseTolerance: number | undefined, openingHeight: number,
): Array<{ f: number; gas: number }> {
  const profile = drawProfile.set(nodeVoidProfile(node), phaseTolerance ?? WAVES);
  const H = node.height ?? Math.cbrt(node.volume);
  const elev = elevation === undefined ? H / 2 : Math.max(0, Math.min(H, elevation));
  const lo = Math.max(0, elev - openingHeight / 2), hi = Math.min(H, elev + openingHeight / 2);
  if (!(hi > lo)) return [{ f: 1, gas: profile.at(elev) }];
  const out: Array<{ f: number; gas: number }> = [];
  let z = lo;
  for (const cut of [profile.level - profile.waves, profile.level + profile.waves, hi]) {
    const top = Math.min(hi, cut), f = (top - z) / (hi - lo);
    // (Thinner than this and its height is rounding)
    if (!(f > 1e-9)) continue;
    out.push({ f, gas: profile.mean(z, top) });
    z = top;
  }
  return out;
}

function drawZonesAt(
  node: FlowNode,
  connectionElevation: number | undefined,
  massFlowRate: number,
  phaseTolerance: number | undefined,
  openingHeight: number | undefined,
  out: DrawComposition | undefined,
  needRho: boolean,
  flowArea: number,
  bore: number,
): DrawComposition {
  // Hot-path notes: callers that consume the result within their own loop
  // iteration pass a reusable `out` scratch (the rate operator prices every
  // connection on every RK stage); callers that retain the result across
  // other work (the momentum path stores it on ConnectionHydraulics for the
  // pressure solver) omit it and get a fresh object. Enthalpy pricers only
  // consume the label and mass weights and pass needRho = false, so a pure
  // draw (the overwhelming majority) costs no density evaluation at all,
  // exactly like the old label-only model. The helpers live at module level
  // - closures here would allocate twice per call on the hottest loop.

  // Single phase nodes always flow their phase
  if (node.fluid.phase !== 'two-phase' && !node.otsg?.lastEval) {
    return fillPure(node, node.fluid.phase === 'vapor' ? 'vapor' : 'liquid', out, needRho);
  }

  const nodeHeight = node.height ?? Math.cbrt(node.volume);
  // Connection elevations come from the component's drawing frame and can
  // sit outside the node's own vertical extent (a zero-height valve pot
  // with a port drawn 3 m up); the draw still physically comes from
  // somewhere inside the node.
  const elev = connectionElevation === undefined
    ? nodeHeight / 2
    : Math.max(0, Math.min(nodeHeight, connectionElevation));

  // A moving-boundary boiler tube is axially stratified BY CONSTRUCTION -
  // economizer / boiling / superheat is the entire sectioned model - and
  // its state varies along each section, so it answers from its partition's
  // own axial profile at the opening.
  if (node.otsg?.lastEval) return otsgProfileDraw(node, elev, nodeHeight, openingHeight ?? 0, out);

  // Where the node's steam and water stand (phase-profile.ts), as a nozzle
  // meets it: waves and slosh blur the profile by ~10 cm, or by the
  // connection's own phaseTolerance. It is the same for every line on the
  // node, and it is what the views draw.
  // (Of two regions, how much of the draw is from above the level)
  const both = node.layers?.both;
  const profile = drawProfile.set(
    both ? sharpProfile(nodeHeight, levelOf(node, both.lower.volume)) : nodeVoidProfile(node), phaseTolerance ?? WAVES);

  // The opening's area, shared between water and gas as the profile has them
  // across it (at a point, if no opening is declared).
  const a = openingHeight ?? 0;
  const lo = Math.max(0, elev - a / 2);
  const hi = Math.min(nodeHeight, elev + a / 2);
  const fVapor = hi - lo > 0
    ? profile.mean(lo, hi) : profile.at(elev);
  const fLiquid = 1 - fVapor;

  // What the nozzle draws is the profile over as much of the node's height as
  // its flow reaches (pullThroughVoid). The fractions above stay what they
  // say - the opening's own area in each zone - while the mass weights and
  // the density are those of the stream.
  const rhoL = nodeLiquidDensity(node);
  const rhoV = nodeVaporDensity(node);
  const plan = nodeHeight > 0 ? node.volume / nodeHeight : Infinity;
  const v = pullThroughVoid(
    // (Nothing is pulled through to a separator's skimmer: it is as wide as
    // the barrel, and what holds the film to the wall is not gravity)
    elev, nodeHeight, plan, a, flowArea, node.swirl ? 0 : bore, Math.abs(massFlowRate),
    rhoL, rhoV, profile);
  if (!(v >= -1e-9 && v <= 1 + 1e-9)) {
    throw new Error(`[Draw] ${node.id}: a nozzle at ${elev} m of ${nodeHeight} m drawing ` +
      `${massFlowRate} kg/s came out ${v} gas by volume (liquid ${rhoL}, vapour ${rhoV} kg/m3, ` +
      `water to ${profile.b1}, steam from ${profile.b2} m, bore ${bore} m, area ${flowArea} m2).`);
  }
  if (v <= 0) return fillPure(node, 'liquid', out, needRho);
  if (v >= 1) return fillPure(node, 'vapor', out, needRho);
  const rho = v * rhoV + (1 - v) * rhoL;
  const wVapor = v * rhoV / rho;
  return fillComp(out, 'mixture', fLiquid, 0, fVapor, 1 - wVapor, 0, wVapor, rho);
}

function fillComp(
  out: DrawComposition | undefined,
  phase: DrawComposition['phase'],
  fLiquid: number, fMixture: number, fVapor: number,
  wLiquid: number, wMixture: number, wVapor: number,
  rho: number,
): DrawComposition {
  if (!out) return { phase, fLiquid, fMixture, fVapor, wLiquid, wMixture, wVapor, rho };
  out.phase = phase;
  out.fLiquid = fLiquid; out.fMixture = fMixture; out.fVapor = fVapor;
  out.wLiquid = wLiquid; out.wMixture = wMixture; out.wVapor = wVapor;
  out.rho = rho;
  out.hZone = undefined;
  out.dTGas = undefined;
  out.dTStream = undefined;
  return out;
}

function fillPure(
  node: FlowNode, phase: 'liquid' | 'vapor',
  out: DrawComposition | undefined, needRho: boolean,
): DrawComposition {
  const rho = !needRho ? 0
    : phase === 'liquid' ? nodeLiquidDensity(node) : nodeVaporDensity(node);
  return phase === 'liquid'
    ? fillComp(out, 'liquid', 1, 0, 0, 1, 0, 0, rho)
    : fillComp(out, 'vapor', 0, 0, 1, 0, 0, 1, rho);
}

/**
 * A draw from a once-through boiler tube, read off the partition's axial
 * profile (otsgAxialProfile) at the opening.
 *
 * The three zones are the tube's sections - economizer, boiling, superheat -
 * and each zone's share of the draw is priced at the state the profile holds
 * where the opening meets that section, not at a figure for the section as a
 * whole. So a nozzle part-way up the superheater draws steam that is
 * part-way superheated, a nozzle in the boiling section draws the quality
 * the water has reached by there, and both change continuously as a section
 * boundary sweeps past (the profile is continuous across the boundaries).
 *
 * All strips of the opening share one velocity, so each strip's mass flow
 * goes as its density: the zone weights and prices are the integrals of rho
 * and rho*h over the part of the opening in that section (Simpson's rule on
 * each smooth piece of the profile, so the result is continuous in the
 * limits). A point opening is the same thing with nothing to integrate.
 *
 * No pull-through here: that needs a free surface over a nozzle, and a tube
 * has sections in series instead. What a section can supply is the
 * partition's business (the economizer ledger debits what leaves it, the
 * other two are re-solved from the node's totals).
 */
function otsgProfileDraw(
  node: FlowNode, elev: number, height: number, openingHeight: number,
  out: DrawComposition | undefined,
): DrawComposition {
  const ev = node.otsg!.lastEval!;
  const prof = ev.profile;
  if (!prof) {
    throw new Error(`[OTSG] ${node.id}: partition evaluation carries no axial profile ` +
      `(a state restored from before it existed, or a broken evaluation) - a draw from ` +
      `this tube has no state to be priced at.`);
  }
  const steam = prof.steam;
  if (!steam || steam.s.length < 2) {
    throw new Error(`[OTSG] ${node.id}: the axial profile carries no superheat curve ` +
      `(a state saved before the curve existed, or a broken evaluation) - a draw from ` +
      `this tube has no state to be priced at.`);
  }
  const fr = ev.lengthFracs;
  const edge = [0, fr[0] * height, (fr[0] + fr[1]) * height, height];
  // State at height z, read as part of section k (s = fraction along it).
  const stateAt = (k: number, z: number): [number, number] => {
    const len = edge[k + 1] - edge[k];
    const s = len > 0 ? Math.max(0, Math.min(1, (z - edge[k]) / len)) : 0;
    let h: number, v: number;
    if (k === 2) {
      // Superheat: the march's curve, linear between its points.
      let j = 0;
      while (j < steam.s.length - 2 && s >= steam.s[j + 1]) j++;
      const t = (s - steam.s[j]) / (steam.s[j + 1] - steam.s[j]);
      h = steam.h[j] + t * (steam.h[j + 1] - steam.h[j]);
      v = steam.v[j] + t * (steam.v[j + 1] - steam.v[j]);
    } else {
      h = prof.h[k][0] + s * (prof.h[k][1] - prof.h[k][0]);
      // Economizer: log-linear specific volume (see otsgAxialProfile).
      v = k === 0
        ? prof.v[0][0] * Math.pow(prof.v[0][1] / prof.v[0][0], s)
        : prof.v[k][0] + s * (prof.v[k][1] - prof.v[k][0]);
    }
    if (!(v > 0) || !Number.isFinite(v) || !Number.isFinite(h)) {
      throw new Error(`[OTSG] ${node.id}: axial profile gives no usable state at ` +
        `${z.toFixed(3)} m (section ${k + 1}): h=${h} J/kg, v=${v} m3/kg.`);
    }
    return [h, v];
  };
  const lo = Math.max(0, elev - openingHeight / 2);
  const hi = Math.min(height, elev + openingHeight / 2);
  const f = [0, 0, 0];      // opening-area fraction per section
  const mass = [0, 0, 0];   // integral of rho dz per section
  const hZone: [number, number, number] = [0, 0, 0];
  if (hi - lo > 0) {
    for (let k = 0; k < 3; k++) {
      const a = Math.max(lo, edge[k]), b = Math.min(hi, edge[k + 1]);
      if (!(b > a)) continue;
      // Simpson's rule on each smooth piece: the whole overlap in the
      // economizer and the boiling section, and in the superheater each
      // stretch between two points of the march's curve (its kinks are at
      // those points, and a rule laid across one is not continuous in the
      // limits).
      const cuts = [a];
      if (k === 2) {
        const len = edge[3] - edge[2];
        for (const sj of steam.s) {
          const z = edge[2] + sj * len;
          if (z > a && z < b) cuts.push(z);
        }
      }
      cuts.push(b);
      let m = 0, mh = 0;
      for (let i = 0; i + 1 < cuts.length; i++) {
        const p = cuts[i], q = cuts[i + 1];
        const [hA, vA] = stateAt(k, p);
        const [hM, vM] = stateAt(k, 0.5 * (p + q));
        const [hB, vB] = stateAt(k, q);
        m += (q - p) / 6 * (1 / vA + 4 / vM + 1 / vB);
        mh += (q - p) / 6 * (hA / vA + 4 * hM / vM + hB / vB);
      }
      f[k] = (b - a) / (hi - lo);
      mass[k] = m;
      hZone[k] = mh / m;
    }
  } else {
    // Point opening: the section holding it (the first with any length that
    // reaches it; the last with any length for a nozzle at the very top).
    let k = -1;
    for (let j = 0; j < 3; j++) {
      if (edge[j + 1] > edge[j]) { k = j; if (elev <= edge[j + 1]) break; }
    }
    if (k < 0) {
      throw new Error(`[OTSG] ${node.id}: partition has no section of any length ` +
        `(length fractions ${fr.join(', ')}) - nothing for a nozzle to draw.`);
    }
    const [h, v] = stateAt(k, elev);
    f[k] = 1;
    mass[k] = 1 / v;
    hZone[k] = h;
  }
  const total = mass[0] + mass[1] + mass[2];
  const wL = mass[0] / total, wV = mass[2] / total;
  const rho = hi - lo > 0 ? total / (hi - lo) : total;
  const comp = fillComp(out, wL === 1 ? 'liquid' : wV === 1 ? 'vapor' : 'mixture',
    f[0], f[1], f[2], wL, Math.max(0, 1 - wL - wV), wV, rho);
  comp.hZone = hZone;
  return comp;
}

/**
 * The critical flux of the stream a line draws from `node`, starting from
 * pressure P0 at the opening (critical-flow.ts). It is the stream that chokes,
 * not the node: a hole under water passes water whatever steam stands over
 * it, and at the head that water has over it, not at the surface pressure.
 */
export function streamCriticalFlow(
  node: FlowNode, comp: Pick<DrawComposition, 'wLiquid' | 'wMixture' | 'wVapor' | 'rho' | 'hZone'>, P0: number,
): CriticalFlow {
  const coolant = coolantOf(node);
  if (node.layers?.both && comp.wMixture < 1) {
    // (A draw on both goes on as one mixture, at the water's temperature)
    const { lower, upper } = node.layers.both, all = { wLiquid: 0, wMixture: 1, wVapor: 0 };
    if (comp.wVapor === 0) return streamCriticalFlow(lower, { ...all, rho: comp.rho }, P0);
    if (comp.wLiquid === 0) return streamCriticalFlow(upper, { ...all, rho: comp.rho }, P0);
  }
  const f = node.fluid, ncg = f.ncg;
  const tube = node.otsg?.lastEval;
  if (comp.hZone && tube && tube.P < P_CRITICAL) {
    // A boiler tube's state varies along it: the state at this opening
    const h = comp.wLiquid * comp.hZone[0] + comp.wMixture * comp.hZone[1] + comp.wVapor * comp.hZone[2];
    requireWater(node, 'a boiler tube');
    const only = { coolant, P0, P: tube.P, gas: 0, gasMolesPerKg: 0, gasCp: 0 };
    if (h <= saturatedLiquidEnthalpy(tube.P)) {
      const T = tempOfSubcooledU(h - tube.P / comp.rho, tube.P);
      return criticalFlow({ ...only, T, rho: comp.rho, water: 1, gamma: coolant.vaporGamma(T) });
    }
    const at = stateAtPh(tube.P, h);
    return criticalFlow({
      ...only, T: at.T, rho: 1 / at.v, water: at.phase === 'vapor' ? 0 : 1 - at.quality, gamma: coolant.vaporGamma(at.T),
    });
  }
  let water = comp.wLiquid, gas = 0;
  if (comp.wMixture > 0) {
    const w = zoneWaterShare(node, 'mixture');
    water += comp.wMixture * w * (1 - zoneSteamFraction(node, 'mixture'));
    gas += comp.wMixture * (1 - w);
  }
  if (comp.wVapor > 0) gas += comp.wVapor * (1 - zoneWaterShare(node, 'vapor'));
  // Filled solid: what gas there is has no room of its own to expand from
  if (f.phase === 'liquid') { water = 1; gas = 0; }
  const T = f.temperature;
  const gasMolesPerKg = gas > 0 ? totalMoles(ncg!) / ncgTotalMass(ncg!) : 0;
  return criticalFlow({
    coolant, P0, P: f.pressure, T, rho: comp.rho, water, gas, gasMolesPerKg,
    gasCp: gas > 0 ? mixtureCp(ncg!, T) : 0,
    gamma: gas > 0 ? coolant.mixedGamma(ncg!, Math.max(0, 1 - water - gas) / gas * ncgTotalMass(ncg!) / coolant.molarMass, T) : coolant.vaporGamma(T),
  });
}

// ============================================================================
// Full connection hydraulics
// ============================================================================

/** Default decay time constant for flow through a closed valve/check valve (s) */
export const CLOSED_FLOW_DECAY_TAU = 0.1;

/** Share of a pipe or valve that liquid (or what it freezes to) fills; 1 for
 *  anything with a height, where it lies in a pool and is drawn as one. */
export function filledShare(node: FlowNode): number {
  const f = node.fluid;
  if (node.height || f.phase === 'liquid') return f.phase === 'vapor' ? 0 : 1;
  if (f.phase === 'vapor') return 0;
  return Math.min(1, f.mass * (1 - f.quality) / coolantOf(node).saturatedLiquidDensity(f.temperature) / node.volume);
}

export interface ConnectionHydraulics {
  A: number;                 // flow area (m²)
  /** A reduced by valve/governor position - the area choking sees (m²) */
  throatArea: number;
  L: number;                 // pipe length (m)
  flowPhase: 'liquid' | 'vapor' | 'mixture';
  /** Full draw composition behind flowPhase - enthalpy pricers blend on
   *  its mass weights so a finite opening crossfades instead of stepping. */
  drawComp: DrawComposition;
  rho_flow: number;          // density of the phase actually flowing (kg/m³)
  v: number;                 // velocity at current flow (m/s)
  dP_pressure: number;       // hydrostatic-corrected node pressure difference (Pa)
  dP_gravity: number;        // gravity head along the connection (Pa)
  dP_pump: number;           // pump head at current flow (Pa)
  /** What the throat of a jet pump does to this line at the flows its lines
   *  have now, and what it would with none in this one (operators/jet-pump.ts).
   *  Zero for any other line. */
  dP_jet: number;
  jetHead: number;
  dP_driving: number;        // dP_pressure + dP_gravity + dP_pump + dP_jet (Pa)
  dP_friction: number;       // friction at current flow, signed to oppose it (Pa)
  /** A hanging interface: the line is stratified and nothing is driven
   *  either way (see computeConnectionHydraulics). dP_gravity then equals
   *  -(dP_pressure + dP_pump) and dP_driving is zero. */
  stagnant: boolean;
  /** ...with water at one end and gas at the other, so that the line has a
   *  surface in it: what would drive it forward (from -> to) and back with each
   *  end's own fluid in it, Pa. Nothing flows while forward is below zero and
   *  reverse above. */
  hanging: { forward: number; reverse: number } | null;
  /** The Reynolds-INDEPENDENT form-loss K after throttling (K_form/frac²),
   *  on the forward branch. Diagnostic only - the solvers read the quadratic
   *  and linear coefficients below, which already contain it. */
  K_form: number;
  /** Wall friction at the current flow, and its exact local tangent
   *  (pipe-friction.ts). Diagnostic/reporting; the coefficients below fold
   *  it together with the form loss. */
  wallFriction: FrictionTangent;
  /** Dynamic viscosity of the drawn stream (Pa s) - what sets the Reynolds
   *  number the wall friction was evaluated at. Diagnostic. */
  mu_flow: number;
  /** d(resisting pressure)/d(ṁ) ≥ 0: friction slope + falling pump-curve slope,
   *  in Pa per (kg/s). Used to linearize implicit/damped flow updates. EXACT
   *  for the Reynolds-dependent law (it carries the df/dRe term) with the
   *  drawn stream as it is; where a faster draw takes a different mix out of
   *  the node, what that does to the friction is not in here. */
  resistanceSlope: number;
  /** The two-term friction tangent dP_friction = -(C_lin·ṁ + C_quad·ṁ|ṁ|),
   *  in Pa/(kg/s) and Pa/(kg/s)². C_quad carries the form loss
   *  K_form/(2·ρ_flow·A²) plus the quadratic part of the wall friction;
   *  C_lin is the wall friction's linear part, which is what makes the law
   *  Hagen-Poiseuille rather than vanishing as ṁ → 0. See FrictionTangent
   *  for the fit and for why C_lin may be slightly negative in the
   *  transition region.
   *
   *  Resolved for BOTH candidate flow directions so a fully implicit momentum
   *  step can pick the branch of the end-of-step flow sign (what a
   *  pump costs reverse flow is direction-structural, not a function of
   *  the current flow sign). */
  frictionQuadForward: number;
  frictionQuadReverse: number;
  frictionLinForward: number;
  frictionLinReverse: number;
  /** Pump-curve decomposition
   *  dP_pump(Q) = pumpShutoff − pumpLin·Q − pumpQuad·max(0,Q)²
   *  for the pump driving this connection (all 0 when none). Q is the
   *  flow through the impeller: this line's own ṁ when the pump has one
   *  discharge line, the sum over them when it has several. */
  pumpShutoff: number;       // Pa at current speed
  pumpLin: number;           // Pa/(kg/s); a positive-displacement pump's slip
  pumpQuad: number;          // Pa/(kg/s)²
  valveClosed: boolean;      // in-line valve at <1% open
  governorClosed: boolean;   // turbine governor valve at <1% open
  checkValve?: { crackingPressure: number };
  crackingPressure: number;  // 0 when no check valve present
  upstreamNode: FlowNode;
  downstreamNode: FlowNode;
}

export interface ConnectionRestriction {
  valveOpenFraction: number;  // in-line valve position (1 = no valve)
  governorPosition: number;   // turbine governor position (1 = none/wide open)
  openFraction: number;       // valveOpenFraction · governorPosition, floored
  throatArea: number;         // smallest area open to the flow (m²)
  seatRatio?: number;         // open seat area / pipe area, for a valve with a seat of its own
  valveClosed: boolean;
  governorClosed: boolean;
}

/**
 * The valves on a line, as one. There can be several: in-line valves in series
 * (a block valve and the relief valve behind it) fold onto the same connection
 * (collapse-valves.ts). Their losses add, and a valve's loss goes as 1/opening²,
 * so the line is as open as sqrt(1 / (1 + sum(1/opening² - 1))): what the one
 * valve is when there is one, and shut when any of them is.
 */
export function lineValves(state: SimulationState, connId: string): { opening: number; seatArea?: number } {
  let loss = 1;
  let seatArea: number | undefined;
  let only: number | undefined, count = 0;
  for (const [, valve] of state.components.valves) {
    if (valve.connectedFlowPath !== connId) continue;
    count++;
    only = valve.position;
    loss += 1 / (valve.position * valve.position) - 1;   // infinite when shut
    if (valve.seatArea !== undefined) seatArea = Math.min(seatArea ?? Infinity, valve.seatArea);
  }
  return { opening: count === 0 ? 1 : count === 1 ? only! : 1 / Math.sqrt(loss), seatArea };
}

/**
 * Resolve how far a connection is throttled, and the throat area that follows.
 *
 * The throat area is NOT a second model bolted onto the friction one - it is
 * the area the form-loss model already implies. With K_form = K_base/frac² the
 * steady momentum balance gives
 *     ṁ = A·√(2ρΔP/K_form) = (A·frac)·√(2ρΔP/K_base),
 * i.e. a connection throttled to `frac` passes exactly what a full-bore one of
 * area A·frac would. Choking has to be evaluated on that same area: judging the
 * sonic bound on the full bore while friction acts on A·frac describes a throat
 * the rest of the momentum equation does not believe in, and the sonic limit
 * then sits a factor 1/frac too high - so a nearly shut valve, the one place
 * choking is physically certain, could never reach it.
 *
 * That is for a valve as wide as its line. One with a seat of its own
 * (ValveState.seatArea) has its throat there, whatever pipe it stands in, and
 * its loss is that throat's, added to the line's (throttledFormK).
 *
 * The 0.01 floor is the pre-existing one from the K-factor path, kept here so
 * both uses stay exactly consistent at the shut limit.
 */
export function connectionRestriction(
  state: SimulationState,
  conn: FlowConnection,
  toNode: FlowNode
): ConnectionRestriction {
  const { opening: valveOpenFraction, seatArea } = lineValves(state, conn.id);

  const governorValve = governorPositionFor(state, conn, toNode);
  const governorPosition = governorValve !== undefined && governorValve < 1.0
    ? governorValve
    : 1.0;

  const openFraction = Math.max(0.01, valveOpenFraction) * Math.max(0.01, governorPosition);
  const A = conn.flowArea || 0.1;

  return {
    valveOpenFraction,
    governorPosition,
    openFraction,
    // A seat wider than its pipe leaves the pipe the narrowest place
    throatArea: seatArea === undefined ? A * openFraction : Math.min(A, seatArea * openFraction),
    ...(seatArea === undefined ? {} : { seatRatio: seatArea * openFraction / A }),
    valveClosed: valveOpenFraction < 0.01,
    governorClosed: governorValve !== undefined && governorValve < 0.01,
  };
}

/**
 * Form loss of a passage of `ratio` times the pipe's area let into the pipe,
 * referred to the velocity in the PIPE: the flow contracts into the narrower
 * of the two (0.5·(1-r)) and is let out of it suddenly (Borda-Carnot,
 * (1-r)²), both on the velocity in the narrow part. Nothing at ratio 1, from
 * either side; tends to the 1.5 velocity heads of a sharp hole as it closes.
 */
export function seatFormLoss(ratio: number): number {
  if (!(ratio > 0)) throw new Error(`[ConnectionHydraulics] a valve seat ${ratio} times its pipe's area is not an opening`);
  const step = (r: number) => (1 - r) * (1 - r) + 0.5 * (1 - r);
  return ratio <= 1 ? step(ratio) / (ratio * ratio) : step(1 / ratio);
}

/**
 * A line's form loss with its valve and governor where they stand, referred
 * to the line's own area. A valve with a seat adds the seat's loss to the
 * line's fittings; one without scales the line's, K/frac².
 */
export function throttledFormK(K_line: number, r: ConnectionRestriction): number {
  return r.seatRatio !== undefined ? K_line + seatFormLoss(r.seatRatio) : K_line / (r.openFraction * r.openFraction);
}

/**
 * Geometric discharge coefficient of a nozzle or throat that is not a break
 * (vena contracta): the factor computeChokeLimit applies to the sonic flux,
 * and therefore the one the factory sizes a turbine's stage nozzles with.
 */
export const NOZZLE_DISCHARGE_COEFF = 0.85;

/**
 * The steam turbine a node belongs to: its own id for a machine's exhaust
 * node (factory-stamped `steamTurbine`), its parent's for a stage
 * (extraction) node, undefined for anything else.
 */
export function turbineMachineId(node: FlowNode): string | undefined {
  return node.steamTurbine ? node.id : node.parentTurbineId;
}

/**
 * The governor position throttling a connection, or undefined when none
 * does. The governor is the machine's INLET valve: it throttles every line
 * that enters the machine from outside - the header into the first stage,
 * or into the exhaust node of a stage-less machine - and never the nozzle
 * rows between stages, which are fixed geometry. The position itself lives
 * on the machine's exhaust node (the component's own node), where the
 * controllers and scenario actions set it. A node that is not part of a
 * turbine - a turbine-driven pump's steam node - carries its own.
 */
export function governorPositionFor(
  state: SimulationState,
  conn: FlowConnection,
  toNode: FlowNode
): number | undefined {
  const machine = turbineMachineId(toNode);
  if (!machine) return toNode.governorValve;
  const fromNode = state.flowNodes.get(conn.fromNodeId);
  if (fromNode && turbineMachineId(fromNode) === machine) return undefined;
  return turbineAdmission(state.flowNodes.get(machine));
}

/**
 * What a steam turbine actually admits: nothing when it is tripped (the stop
 * valves are shut); under a speed governor, the control valves where the
 * governor has stroked them (the governor valve setting plus its speed
 * correction - see simulation/electrical.ts); otherwise the governor valve.
 * Neither flag exists on a plant without the electrical model, where this is
 * the governor valve exactly as before.
 */
function turbineAdmission(machine: FlowNode | undefined): number | undefined {
  if (!machine) return undefined;
  if (machine.bypassValveId) return undefined;   // unloaded by its bypass instead (electrical.ts)
  if (machine.turbineTripped) return 0;
  return machine.governorAdmission ?? machine.governorValve;
}

export interface ChokeLimit {
  /** The most the throat passes, kg/s, discharge coefficient included. */
  m_dot_choked: number;
  /** Pressure at the throat when it does, over the pressure upstream of it. */
  critRatio: number;
  /** Pressure at the far end of the line over the pressure upstream. */
  actualRatio: number;
  /** d ln(m_dot_choked) / d ln(P_up): how the bound follows the upstream
   *  pressure as the node expands or is compressed. */
  pressureExponent: number;
}

/**
 * The most a line can pass, whatever draws on it: the critical flux of its
 * stream (streamCriticalFlow) through its throat.
 *
 * It holds for water too, which chokes when it flashes, and it holds whatever
 * the pressure beyond: above the critical pressure ratio the flow is less
 * than this by itself.
 *
 * The throat is at the END of the line, where a pipe of one bore chokes, so
 * the stream comes to it with the line's gravity and pump heads on top of what
 * it left with. Water running down a pump's suction line gains pressure on the
 * way; judged at the top, 1.6 m of fall short, a condensate pump's line choked
 * with a tenth of a bar to spare.
 *
 * `h.throatArea` is the restricted area from connectionRestriction, not the
 * bare bore - a throttled valve chokes at its own throat.
 */
export function computeChokeLimit(conn: FlowConnection, h: ConnectionHydraulics): ChokeLimit {
  const { upstreamNode: up, drawComp: comp } = h;
  const forward = up.id === conn.fromNodeId;
  const P0 = pressureAtEnd(up, conn, forward) + (forward ? h.dP_gravity + h.dP_pump : -h.dP_gravity);
  const critical = streamCriticalFlow(up, comp, P0);
  // Geometric discharge coefficient (vena contracta)
  const dischargeCoeff = conn.breakDischargeCoeff ?? (conn.isBreakConnection ? 0.62 : NOZZLE_DISCHARGE_COEFF);
  return {
    m_dot_choked: dischargeCoeff * critical.G * h.throatArea,
    critRatio: critical.P / P0,
    actualRatio: pressureAtEnd(h.downstreamNode, conn, !forward) / P0,
    // G = rho_t sqrt(2 (h0 - h_t)). Compress the node along its isentrope and
    // the throat stays as it was, at the peak of G, while h0 rises by v dP.
    // ((g+1)/2g for an ideal gas: 0.8 for helium.)
    pressureExponent: up.fluid.pressure * critical.v0 / (2 * critical.drop),
  };
}

/**
 * Dynamic viscosity of the stream a connection is actually drawing (Pa s) -
 * the one property wall friction needs that the hydraulics did not already
 * have, since it is what turns a mass flow into a Reynolds number.
 *
 * Priced PER ZONE on the same three-zone draw the momentum equation already
 * resolves (drawCompositionAt), mass-flow weighted exactly as the enthalpy
 * pricers weight it, so there are no new phase tests and no special cases:
 *
 *   liquid   liquidViscosity(T) - the VFT fit to the IAPWS saturated-liquid
 *            line (water-properties.ts), which is a function of temperature
 *            alone. Water is ten times less viscous at 150 C than at 20 C,
 *            which is the dependence that matters.
 *   vapour   IAPWS R12-08 at the node's own vapour density (the same
 *            nodeVaporDensity the sound speed and the choking limit use).
 *   mixture  McAdams' two-phase rule 1/mu = x/mu_vap + (1-x)/mu_liq, the
 *            standard homogeneous-model viscosity, on the node's quality.
 *
 * and each zone's WATER share (zoneWaterShare) is blended against the
 * non-condensable mixture's viscosity (gas-properties mixtureViscosity) on
 * the mass it actually delivers. A helium loop therefore gets pure gas
 * viscosity, a steam line pure steam, and a gas-blanketed pool the mixture,
 * with nothing that tests for a plant type.
 *
 * WHY NOT IAPWS AT THE DRAW'S OWN MEAN DENSITY, which would need no mixing
 * rule at all (R12-08 is a function of (T, rho) over the whole plane, so the
 * drawn density would select the phase by itself). Because DrawComposition.rho
 * is a MOMENTUM density - an opening-area mean whose job is to scale inertia
 * and choking - and it is not constrained to be a thermodynamically
 * reachable state. A pump pot draining its last water publishes 48,800 kg/m3
 * for its liquid zone; R12-08 at 150x the critical density underflows its
 * exponential to exactly zero, which is a viscosity of nothing. Using the
 * mean would be pricing a transport property off a number that was never
 * meant to be one.
 *
 * ACCURACY NEEDED. Re enters f only logarithmically once the flow is
 * turbulent (f ~ Re^-0.2), so 20% in viscosity is 4% in the friction factor
 * there. It enters LINEARLY in the laminar limit, where it is the whole
 * story - and that is the regime the correlations above are most solid in.
 */
export function drawViscosity(node: FlowNode, draw: DrawComposition): number {
  const coolant = coolantOf(node);
  const T = node.fluid.temperature;
  const ncg = node.fluid.ncg;
  const muGas = gasMoles(ncg) > 0 ? mixtureViscosity(ncg!, T) : 0;

  let muLiquid = coolant.liquidViscosity(T);
  if (coolant.solidFraction(T) > 0) {
    // Frozen, it blocks the line as far as it fills it: gas goes past a crust
    const runs = coolant.liquidViscosity(coolant.freezes), x = Math.min(1, Math.max(0, (filledShare(node) - 0.1) / 0.4));
    muLiquid = runs * Math.pow(muLiquid / runs, x * x * (3 - 2 * x));
  }
  const rhoVapor = nodeVaporDensity(node);
  const muVapor = rhoVapor > 0 ? coolant.vaporViscosity(T, rhoVapor) : muLiquid;
  // McAdams on the node's own quality; x = 0 or 1 recovers the pure phases.
  const x = Math.min(1, Math.max(0, node.fluid.quality ?? 0));
  const muMixture = 1 / (x / muVapor + (1 - x) / muLiquid);

  // Mass-flow weighted over the zones, each zone's water share against gas.
  let mu = 0;
  let weight = 0;
  for (const [w, zone, muWater] of [
    [draw.wLiquid, 'liquid' as const, muLiquid],
    [draw.wMixture, 'mixture' as const, muMixture],
    [draw.wVapor, 'vapor' as const, muVapor],
  ] as [number, 'liquid' | 'mixture' | 'vapor', number][]) {
    if (!(w > 0)) continue;
    const waterShare = zoneWaterShare(node, zone);
    const muZone = waterShare * muWater + (1 - waterShare) * muGas;
    mu += w * muZone;
    weight += w;
  }
  // The weights are area fractions scaled by density and should sum to 1;
  // renormalizing makes this exact even where a zone was skipped for having
  // none, rather than silently reading a fraction of the true viscosity.
  if (weight > 0) mu /= weight;

  if (!(mu > 0) || !Number.isFinite(mu)) {
    throw new Error(
      `[ConnectionHydraulics] node '${node.id}' priced its draw's viscosity at ${mu} Pa s ` +
      `(mu_liq=${muLiquid}, mu_vap=${muVapor}, mu_gas=${muGas}, T=${T} K, x=${x}, ` +
      `vapour rho=${rhoVapor} kg/m3, phase=${draw.phase}, weights ` +
      `L/M/V=${draw.wLiquid}/${draw.wMixture}/${draw.wVapor}). Wall friction needs a ` +
      `Reynolds number, so there is no way to continue from here.`);
  }
  return mu;
}

/**
 * The wetted passages a connection's flow crosses: its own bore, plus
 * anything the factory attached to it (a heat exchanger's tubes).
 *
 * The bore's length and area fall back to the same defaults the momentum
 * equation uses for inertia, so friction and inertia always describe the same
 * pipe. A missing hydraulic diameter is DERIVED rather than defaulted:
 * sqrt(4A/pi) is exactly 4A/P for a round bore of that area, which is what an
 * unspecified pipe is.
 */
export function connectionFrictionPassages(conn: FlowConnection): FrictionPassage[] {
  const A = conn.flowArea || 0.1;
  const L = conn.length && conn.length > 0 ? conn.length : 10;
  const D = conn.hydraulicDiameter > 0
    ? conn.hydraulicDiameter
    : Math.sqrt(4 * A / Math.PI);
  const bore: FrictionPassage = {
    length: L,
    hydraulicDiameter: D,
    flowArea: A,
    roughness: conn.roughness ?? ROUGHNESS_COMMERCIAL_STEEL,
    weight: 1,
  };
  return conn.frictionPassages && conn.frictionPassages.length > 0
    ? [bore, ...conn.frictionPassages]
    : [bore];
}

/**
 * m - the length the momentum equation accelerates fluid over (L/A), which is
 * the bore's own length unless the connection carries fluid that is not in
 * its bore and says so with `inertiaLength` (see the field, and
 * collapse-valves.ts). Falls back to the same 10 m default the friction bore
 * uses, so inertia and friction describe the same pipe where nothing
 * overrides it.
 *
 * The ONE place this is read, so the inertia term and the friction term
 * cannot drift apart about how long the connection is.
 */
export function connectionInertiaLength(conn: FlowConnection): number {
  const L = conn.inertiaLength ?? conn.length;
  return L && L > 0 ? L : 10;
}

/**
 * The FORM-loss coefficient a connection declares, before throttling: the
 * Reynolds-independent K the component is responsible for, and nothing else.
 *
 * The ONE place this is read, so that the three copies of
 * `conn.resistanceCoeff || 10` that used to exist here, in the pressure
 * solver's conductance and in the steady-state display cannot drift apart
 * again - and so that the magic 10 is gone. A connection that declares no
 * form loss now HAS no form loss, and its resistance comes from the wall
 * friction its geometry implies, which is derived rather than typed. (The
 * old default silently contradicted the one place in the model that said
 * "these connections carry no flow resistance" - the nodalized core's
 * level-to-level links, which were quietly charged K = 10 each.)
 */
export function connectionFormK(conn: FlowConnection): number {
  const K = conn.resistanceCoeff;
  if (K === undefined || K === null) return 0;
  if (!(K >= 0) || !Number.isFinite(K)) {
    throw new Error(
      `[ConnectionHydraulics] connection '${conn.id}' declares a form-loss ` +
      `coefficient of ${K}. A K factor is a non-negative dimensionless number; ` +
      `omit it (or use 0) for a run with no fittings - wall friction is derived ` +
      `from the geometry either way.`);
  }
  return K;
}

/** Whether a line between these two can hold water under gas: not where both ends are the same one phase. */
function canStratify(a: DrawComposition, b: DrawComposition): boolean {
  return a.phase !== b.phase || a.phase === 'mixture';
}

/**
 * WHAT STANDS IN EACH LINE, after an accepted step: the line's contents are
 * swept out by what enters, V d(rho)/dt = (W/rho_in)(rho_in - rho), solved
 * exactly over the step.
 *
 * The column's weight used to be that of whatever was upstream of the current
 * flow, so a line between warm water and cold changed weight the instant its
 * flow turned round. In a slow loop the two weights drive opposite ways: the
 * flow was held at zero, crossing it every step by an amount proportional to
 * the step. A blacked-out PWR's loop stood still at 0.25 s steps, ran at
 * 9 kg/s at 5 s and 19 kg/s at 25 s, and its core went subcritical or critical
 * accordingly. Once a flow has filled its line the weight is the upstream one,
 * as it was.
 *
 * It holds for mixtures and for different phases at the two ends as well. What
 * a nozzle draws follows its flow (pullThroughVoid): one at the floor of a duct
 * with a puddle in it draws air while the air moves and nothing but water when
 * it stops. Weighed as that, a fan's 8 m of air became 8 m of water (84 kPa)
 * for a step each time the flow died, and was kicked open again.
 *
 * Where the interface hangs in the line, what stands there is what balances it.
 */
export function updateLineColumns(state: SimulationState, dt: number): void {
  for (const conn of state.flowConnections) {
    const W = conn.massFlowRate, forward = W >= 0;
    const from = state.flowNodes.get(conn.fromNodeId), to = state.flowNodes.get(conn.toNodeId);
    if (!from || !to || !conn.elevation) continue;
    const inlet = drawAtEnd(forward ? from : to, conn, forward, W);
    const far = drawAtEnd(forward ? to : from, conn, !forward, -W);
    if (canStratify(inlet, far)) {
      const h = computeConnectionHydraulics(state, conn, from, to);
      if (h.stagnant) {
        conn.columnDensity = -h.dP_gravity / (9.81 * conn.elevation);
        continue;
      }
    }
    const swept = Math.abs(W) * dt / (inlet.rho * (conn.flowArea || 0.1) * connectionInertiaLength(conn));
    const held = conn.columnDensity ?? inlet.rho;
    conn.columnDensity = inlet.rho + (held - inlet.rho) * Math.exp(-swept);
  }
}

/** What a line into a jet pump is carrying, kg/m3. */
export function jetLineDensity(state: SimulationState, conn: FlowConnection): number {
  const forward = conn.massFlowRate >= 0;
  return drawAtEnd(state.flowNodes.get(forward ? conn.fromNodeId : conn.toNodeId)!, conn, forward, conn.massFlowRate).rho;
}

/**
 * Evaluate the shared momentum-equation ingredients for a connection at its
 * current flow rate. Pure evaluation - never mutates state.
 */
export function computeConnectionHydraulics(
  state: SimulationState,
  conn: FlowConnection,
  fromNode: FlowNode,
  toNode: FlowNode
): ConnectionHydraulics {
  const L = connectionInertiaLength(conn);
  const A = conn.flowArea || 0.1;
  const currentFlow = conn.massFlowRate;

  // For momentum/inertia, use upstream density - that's the fluid actually
  // moving. Bulk density includes NCG mass (a helium loop is all NCG).
  const upstreamNode = currentFlow >= 0 ? fromNode : toNode;
  const downstreamNode = currentFlow >= 0 ? toNode : fromNode;

  // What is flowing, from the shared draw composition (density crossfades
  // over a finite opening instead of stepping at the zone boundaries).
  const drawComp = drawAtEnd(upstreamNode, conn, currentFlow >= 0, currentFlow);
  const flowPhase = drawComp.phase;
  const rho_flow = drawComp.rho;

  // Current velocity - use flow density since that's what's actually moving
  const v = currentFlow / (rho_flow * A);

  // === Driving pressures ===

  // Pressure difference at connection points, with hydrostatic adjustment
  // (averaged over each end's opening)
  const P_from = pressureAtEnd(fromNode, conn, true);
  const P_to = pressureAtEnd(toNode, conn, false);
  const dP_pressure = P_from - P_to;

  // Gravity head (positive = downward flow is favored) - uses the density of
  // the fluid actually filling the pipe between the nodes.
  const g = 9.81;
  const dz = conn.elevation || 0; // positive = upward
  const column = conn.columnDensity;
  let dP_gravity = -(column ?? rho_flow) * g * dz;

  // Pump head - need to determine correct density for pump suction
  let dP_pump = 0;
  let pumpShutoff = 0;
  let pumpLin = 0;
  let pumpQuad = 0;
  let pumpReverseQuad = 0;
  let pumpFlow = 0;
  for (const [, pump] of state.components.pumps) {
    if (pumpDrives(pump, conn.id)) {
      // The curve is read at the flow through the impeller, which is what
      // leaves by ALL of its discharge lines together.
      pumpFlow = pump.branchFlowPaths
        ? pumpDischargeFlow(pump, state.flowConnections) : currentFlow;
      // The head an impeller develops scales with the density of the fluid IN
      // the pump - which is the from-node of its outlet connection (pump
      // components are their own flow nodes). For forward flow this is also
      // the flow-direction upstream node; for momentary reverse flow it must
      // STILL be the pump's own fluid: a liquid-filled pump keeps pushing with
      // full head against backflow, while a vapor-bound pump develops almost
      // nothing (gas-locked) regardless of what leaks backward through it.
      const pumpNode = fromNode;
      // The density the head is paid in is that of the fluid the impeller
      // works on. Euler's turbomachine equation fixes the specific work, g*H
      // per kg; the pressure rise is that times the density of what passes
      // through. It is the draw at the pump's own discharge nozzle, so a gas
      // circulator's is its gas, a primed pump's its liquid, and a casing
      // still half full of air mostly that air: a centrifugal impeller is not
      // a vacuum pump. (This was the casing's BULK density, so a dry pump
      // started in the sea put a half-water head on the air it was pushing
      // out, pulled its own casing down to 0.03 bar, let the sea in at 466
      // kg/s and burst on the slam.)
      //
      // How far that draw reaches is set by the flow the impeller turns over,
      // not by what gets away down the line: against a shut check valve it
      // churns its casing all the same. Asked at the line's flow, a pump that
      // had stopped with a film of gas 0.05 mm deep under its nozzle drew
      // pure gas at zero flow, so it made no head, so nothing opened the
      // check valve, and it never started again - though 3 g/s would have
      // brought the water through. The impeller's own turnover is its duty
      // flow at its speed (affinity law), or the line's where that is more.
      const turnover = Math.max(pump.effectiveSpeed * pump.ratedFlow, Math.abs(pumpFlow));
      const pumpDraw = drawAtEnd(pumpNode, conn, true, turnover);
      const pumpRho = pumpDraw.rho;

      if (pump.pumpType === 'compressor') {
        const head = compressorHead(pump, pumpNode, pumpRho, pumpFlow);
        dP_pump = head.dP;
        pumpShutoff = head.shutoff;
        pumpQuad = head.quad;
        pumpReverseQuad = head.reverseQuad;
        continue;
      }

      // Head from the pump curve: falls off with flow, zero at runout - and
      // the whole curve scales down with what the suction can supply
      // (cavitation, vapor in the pump: see pumpHeadFactor)
      const headFactor = pumpHeadFactor(pump, pumpNode, pumpRho);
      const rhoLiquid = pumpRatingDensity(coolantOf(pumpNode), pumpNode.fluid.temperature, pumpRho);

      // Decomposition for implicit momentum: a constant shutoff term, a linear
      // one and a quadratic that composes with pipe friction (pump-curve.ts).
      // What a pump costs reverse flow is a loss, and is booked with the
      // line's friction below.
      const law = pumpLaw(pump, pumpFlow, pumpRho, rhoLiquid, headFactor);
      pumpShutoff = law.shutoff;
      pumpLin = law.lin;
      pumpQuad = law.quad;
      pumpReverseQuad = law.reverseQuad;
      dP_pump = pumpShutoff - pumpLin * pumpFlow - pumpQuad * Math.max(0, pumpFlow) ** 2;
    }
  }

  // The throat of a jet pump, where this line is one of those that meet there
  let dP_jet = 0, jetHead = 0, jetSlope = 0, nozzle = Infinity;
  const jetNode = jetPumpOf(state, conn);
  if (jetNode) {
    const jet = jetNode.jetPump!, stream: JetStream = conn.jetStream!;
    const lines = jetPumpLines(state, jetNode).map(l => ({
      stream: l.stream, flow: l.sign * l.conn.massFlowRate, own: l.conn === conn,
      rho: l.conn === conn ? rho_flow : jetLineDensity(state, l.conn),
    }));
    const body = nodeBulkDensity(jetNode), sign = conn.toNodeId === jetNode.id ? 1 : -1;
    const now = jetPumpDrop(jet, jetPumpFlows(body, lines));
    const without = jetPumpDrop(jet, jetPumpFlows(body, lines.map(l => l.own ? { ...l, flow: 0 } : l)));
    dP_jet = -sign * now[stream];
    jetHead = -sign * without[stream];
    jetSlope = now.slope[stream][stream];
    nozzle = streamArea(jet, stream);
  }

  // === The hanging interface ===
  //
  // Here the line's contents are priced from whichever end is upstream of the
  // CURRENT flow, which is undefined at zero flow when the two ends hold
  // different phases with a large gravity head between them: a line rising
  // from a liquid node to a gas node above it. Priced as the liquid (forward)
  // the column cannot be lifted, so the driving term says "reverse"; priced
  // as the gas (reverse) the gas is not pushed down into the liquid, so it
  // says "forward". Flipping between the two moved a little of each phase
  // every step - it bled a dry pump standing 15 m above the sea down to a
  // vacuum, and seeped a pool's air down a discharge line into a pump below.
  //
  // What a real line does is stratify: the liquid stands part-way up it,
  // the gas above, and the interface sits exactly where the column's weight
  // balances the pressure difference. Nothing moves. That is the case where
  // the pressure difference lies BETWEEN the two pure-phase heads - neither
  // phase is driven in its own direction - and then the line's gravity head
  // IS the pressure difference (that is what a hanging interface means), so
  // the driving term is zero. Outside that band the flow is real and the line
  // weighs what it holds (updateLineColumns); the transition at either edge is
  // continuous, since a line that leaves the band holds what balanced it.
  //
  // (Only between different phases. The same fluid warm at one end and cold at
  // the other does not stand in layers with a weightless edge: see
  // updateLineColumns for what fills that line.)
  let stagnant = false, hanging: ConnectionHydraulics['hanging'] = null;
  const otherDraw = dz !== 0 ? drawAtEnd(downstreamNode, conn, currentFlow < 0, -currentFlow) : undefined;
  if (otherDraw && canStratify(drawComp, otherDraw)) {
    const gravityOther = -otherDraw.rho * g * dz;
    // Driving terms with each end's own fluid in the line
    const drivingHere = dP_pressure - rho_flow * g * dz + dP_pump + jetHead;
    const drivingOther = dP_pressure + gravityOther + dP_pump + jetHead;
    // Forward-pricing says "not forward" and reverse-pricing says "not
    // reverse" (or the mirror image when the flow is currently reverse)
    const forwardPriced = currentFlow >= 0 ? drivingHere : drivingOther;
    const reversePriced = currentFlow >= 0 ? drivingOther : drivingHere;
    if (forwardPriced < 0 && reversePriced > 0) {
      stagnant = true;
      if (drawComp.phase !== 'mixture' && otherDraw.phase !== 'mixture' && !jetHead) {
        hanging = { forward: forwardPriced, reverse: reversePriced };
      }
      dP_gravity = -(dP_pressure + dP_pump + jetHead);
    }
  }

  const dP_driving = dP_pressure + dP_gravity + dP_pump + dP_jet;

  // === Resistances ===

  const restriction = connectionRestriction(state, conn, toNode);
  const { valveClosed, governorClosed } = restriction;
  const throatArea = Math.min(restriction.throatArea, nozzle);

  // Form losses: Reynolds-independent K the component declares. Throttling
  // increases them, as K/frac² or by the valve's own seat (see connectionRestriction - the same fraction
  // defines the throat area). Wall friction below is deliberately NOT scaled:
  // shutting a valve adds a form loss, it does not lengthen the pipe.
  const K_form_base = connectionFormK(conn);
  const K_form = throttledFormK(K_form_base, restriction);

  // Wall friction over every wetted passage, at the Reynolds number the
  // current flow implies (pipe-friction.ts). This is the piece that used to
  // be a constant folded into K.
  let mu_flow = drawViscosity(upstreamNode, drawComp);
  // Hot liquid does not run into a pipe of solid: one end set is enough. (Gas
  // over the solid at that end leaves a way in, as its draw says)
  if (coolantOf(downstreamNode).solidFraction(downstreamNode.fluid.temperature) > 0) {
    mu_flow = Math.max(mu_flow, drawViscosity(downstreamNode, drawAtEnd(downstreamNode, conn, currentFlow < 0, 0)));
  }
  const wallFriction = passageFriction(
    connectionFrictionPassages(conn), currentFlow, rho_flow, mu_flow);

  // Friction pressure drop (always opposes flow direction): the form loss's
  // exact quadratic plus the wall friction's exact Churchill value.
  const quadDenom = 2 * rho_flow * A * A;
  let formQuad = K_form / quadDenom;
  // A gas turbine's blading: Stodola's law, solved for the pressure it drops
  if (conn.coneConstant) {
    const P1 = currentFlow >= 0 ? P_from : P_to;
    formQuad += P1 / (conn.coneConstant ** 2 * rho_flow * (P_from + P_to));
  }
  const reversePump = currentFlow < 0 ? pumpReverseQuad : 0;
  const dP_friction = -(
    (formQuad + reversePump) * currentFlow * Math.abs(currentFlow) + Math.sign(currentFlow) * wallFriction.dP);

  // Slope of resisting pressure w.r.t. mass flow: the EXACT slope of the law
  // above (the wall term's slope carries df/dRe), plus the pump's falling head
  // curve, off the same coefficient as its head. Both in Pa per (kg/s).
  const resistanceSlope = 2 * (formQuad + reversePump) * Math.abs(currentFlow) + wallFriction.slope
    + pumpLin + 2 * pumpQuad * Math.max(0, pumpFlow) + jetSlope;

  const checkValve = findCheckValveForConnection(state, conn.id);

  // The two-term tangent per candidate direction.
  const frictionQuadForward = formQuad + wallFriction.cQuad;
  const frictionQuadReverse = frictionQuadForward + pumpReverseQuad;
  const frictionLinForward = wallFriction.cLin;
  const frictionLinReverse = frictionLinForward;

  return {
    A, throatArea, L, flowPhase, drawComp, rho_flow, v,
    dP_pressure, dP_gravity, dP_pump, dP_jet, jetHead, dP_driving, dP_friction,
    K_form, wallFriction, mu_flow, resistanceSlope,
    frictionQuadForward, frictionQuadReverse,
    frictionLinForward, frictionLinReverse,
    pumpShutoff, pumpLin, pumpQuad,
    valveClosed, governorClosed,
    stagnant, hanging,
    checkValve,
    crackingPressure: checkValve?.crackingPressure ?? 0,
    upstreamNode, downstreamNode,
  };
}
