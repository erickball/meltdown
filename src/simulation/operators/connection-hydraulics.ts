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

import { SimulationState, FlowNode, FlowConnection } from '../types';
import {
  totalMoles,
  totalMass as ncgTotalMass,
  ncgSoundSpeed,
  steamNcgSoundSpeed,
  ncgCriticalFluxFactor,
  steamNcgCriticalFluxFactor,
  mixtureEnergy,
  steamIdealEnergy,
  mixtureViscosity,
  R_GAS,
  steamInGasCp,
} from '../gas-properties';
import {
  passageFriction, ROUGHNESS_COMMERCIAL_STEEL,
  type FrictionPassage, type FrictionTangent,
} from '../pipe-friction';
import { waterViscosity } from '../steam-transport';
import {
  soundSpeed, criticalPressureRatio, WaterState,
  saturatedLiquidDensity, saturatedVaporDensity, surfaceTension, saturationPressure,
  saturatedLiquidEnergy, saturatedVaporEnergy, liquidViscosity,
} from '../water-properties';
import { pumpDischargeFlow, pumpDrives, pumpHeadPressure, pumpHeadSlopeMagnitude } from './pump-curve';
import { nodeGasVolume, twoPhaseLiquidDensity } from '../mixture-properties';

// ============================================================================
// Phase Separation Calculation (shared utility)
// ============================================================================

/**
 * Calculate phase separation factor for a two-phase node.
 * separation = 0 means fully mixed (homogeneous)
 * separation = 1 means fully separated (distinct liquid and vapor regions)
 *
 * This is used by both rendering (to show pixelation) and flow calculations
 * (to determine what phase flows out of connections at different elevations).
 */
// Debug flag for separation calculation
let separationDebugEnabled = false;
let separationDebugLastLog = 0;

export function setSeparationDebug(enabled: boolean): void {
  separationDebugEnabled = enabled;
}

export function calculateSeparation(node: FlowNode, massFlowRate: number): number {
  // A node with explicitly zero height has no vertical extent to stratify
  // over - a geometric statement, not a component-type exemption. (The old
  // id-prefix list - pumps, pipes, valves always mixed - is gone: a small,
  // hard-driven volume comes out mixed below because its residence time is
  // short, and a STAGNANT vertical pipe genuinely does stratify.)
  if (node.height === 0) return 0;
  const nodeHeight = node.height ?? Math.cbrt(node.volume);

  // Interface physics at the node's (saturation) temperature. Both the
  // density difference and the surface tension vanish at the critical
  // point, taking the drift velocity - and so the separation - smoothly to
  // zero: near-critical fluid does not stratify, with no special case.
  const T = node.fluid.temperature;
  const sigma = surfaceTension(T);
  const rho_f = saturatedLiquidDensity(T);
  const rho_g = saturatedVaporDensity(T);
  // What a drop falls through, and what lifts it, is ALL the gas in the
  // vapour space: the steam and any air, nitrogen or helium with it.
  const gasVolume = nodeGasVolume(node);
  const rho_gas = node.fluid.ncg && gasVolume > 0
    ? rho_g + ncgTotalMass(node.fluid.ncg) / gasVolume
    : rho_g;
  const delta_rho = rho_f - rho_gas;
  if (!(sigma > 0) || !(delta_rho > 0)) return 0;

  // Terminal speed of a particle big enough to be distorted by its own drag
  // (Harmathy 1960): surface tension sets its size, so the speed is
  // INDEPENDENT of diameter -
  //   u_inf = 1.53 (sigma g delta_rho / rho_c^2)^(1/4)
  // - which is what lets the model exist without inventing one. rho_c is the
  // density of what surrounds the particle, and the same law covers both
  // ends: bubbles rising through liquid (rho_c = rho_f, ~0.25 m/s in
  // atmospheric water) and drops falling through gas (rho_c = rho_gas, ~6 m/s
  // in a containment; Ishii & Zuber's constant for drops is 1.41, not 1.53).
  // In between, neither phase is alone round the particle and it moves
  // through the mixture, so rho_c is the mixture's own density. That meets
  // both ends exactly and needs no void at which one phase takes over from
  // the other. (Using rho_f everywhere gave rain the speed of a bubble, and
  // hung most of a blowdown's water in the containment atmosphere.)
  const g = 9.81;
  const rho_c = nodeBulkDensity(node);
  const u_inf = 1.53 * Math.pow(sigma * g * delta_rho / (rho_c * rho_c), 0.25);

  // Segregation reached within one residence time: a parcel dwells
  // tau = M/mdot while its phases drift apart at u_inf, so the fraction of
  // the height they clear is L/(L + h) with L = u_inf tau - smoothly 0 for
  // a flow-through blender, 1 for a still tank, no clamp anywhere.
  const mdot = Math.abs(massFlowRate);
  const sepTime = mdot > 0
    ? (() => { const L = u_inf * node.fluid.mass / mdot; return L / (L + nodeHeight); })()
    : 1;

  // Carryover re-mixing: vapor percolating up through the interface faster
  // than the Kutateladze flooding velocity (Ku = 3.2) entrains droplets and
  // churns the column. Superficial velocity over the vessel's own
  // cross-section V/h. (No liquid-velocity term: liquid throughput limits
  // how much of the PASSING liquid degasses, which is exactly what the
  // residence-time factor above already expresses - counting it again here
  // would call every vessel with strong recirculation fully mixed, the same
  // failure shape the old turbulence heuristic had.)
  const A = node.volume / nodeHeight;
  const x = Math.max(0, Math.min(1, node.fluid.quality ?? 0));
  const j_g = x * mdot / (rho_g * A);
  const u_flood = 3.2 * Math.pow(sigma * g * delta_rho / (rho_gas * rho_gas), 0.25);
  const r = j_g / u_flood;
  const separation = sepTime / (1 + r * r);

  if (separationDebugEnabled && node.id.toLowerCase().startsWith('con-')) {
    const now = Date.now();
    if (now - separationDebugLastLog > 1000) {
      separationDebugLastLog = now;
      console.log(`[Sep] ${node.id}: h=${nodeHeight.toFixed(2)}m A=${A.toFixed(2)}m2 ` +
        `x=${(x * 100).toFixed(1)}% mdot=${mdot.toFixed(1)}kg/s | sigma=${(sigma * 1e3).toFixed(1)}mN/m ` +
        `u_inf=${u_inf.toFixed(3)}m/s u_flood=${u_flood.toFixed(2)}m/s | ` +
        `j_g=${j_g.toFixed(3)} sepTime=${sepTime.toFixed(2)} ` +
        `r=${r.toFixed(2)} sep=${(separation * 100).toFixed(0)}%`);
    }
  }
  return separation;
}


// ============================================================================
// Liquid Level Calculation with Internal Obstructions
// ============================================================================

/**
 * Calculate liquid level in a node that may contain internal obstructions.
 *
 * For nodes with internal components (e.g., reactor vessel with core barrel),
 * the available cross-sectional area varies with elevation. This function
 * computes the liquid level accounting for this variation.
 *
 * Given liquid volume V_liq, we need to find height h such that:
 *   V_liq = ∫₀ʰ A(z) dz
 *
 * where A(z) = A_outer - Σ A_obstruction(z) for obstructions present at elevation z.
 *
 * @param node The flow node
 * @param liquidVolume Volume of liquid to fill (m³)
 * @returns Liquid level height from node bottom (m)
 */
export function calculateLiquidLevelWithObstructions(node: FlowNode, liquidVolume: number): number {
  const nodeHeight = node.height ?? Math.cbrt(node.volume);
  if (nodeHeight <= 0) return 0;

  // Base cross-sectional area (total volume / height)
  const baseArea = node.volume / nodeHeight;

  // If no obstructions, simple calculation
  if (!node.internalObstructions || node.internalObstructions.length === 0) {
    return Math.min(nodeHeight, liquidVolume / baseArea);
  }

  // Build sorted list of elevation breakpoints where area changes
  const breakpoints = new Set<number>([0, nodeHeight]);
  for (const obs of node.internalObstructions) {
    if (obs.bottomElevation > 0 && obs.bottomElevation < nodeHeight) {
      breakpoints.add(obs.bottomElevation);
    }
    if (obs.topElevation > 0 && obs.topElevation < nodeHeight) {
      breakpoints.add(obs.topElevation);
    }
  }
  const sortedBreakpoints = Array.from(breakpoints).sort((a, b) => a - b);

  // Calculate area at a given elevation
  const getAreaAt = (z: number): number => {
    let area = baseArea;
    for (const obs of node.internalObstructions!) {
      if (z >= obs.bottomElevation && z < obs.topElevation) {
        area -= obs.crossSectionalArea;
      }
    }
    return Math.max(0, area); // Never negative
  };

  // Integrate piecewise to find liquid level
  let volumeAccumulated = 0;

  for (let i = 0; i < sortedBreakpoints.length - 1; i++) {
    const z_low = sortedBreakpoints[i];
    const z_high = sortedBreakpoints[i + 1];
    const sliceArea = getAreaAt((z_low + z_high) / 2); // Area is constant in this slice
    const sliceHeight = z_high - z_low;
    const sliceVolume = sliceArea * sliceHeight;

    if (volumeAccumulated + sliceVolume >= liquidVolume) {
      // Liquid level is within this slice
      const remainingVolume = liquidVolume - volumeAccumulated;
      const levelInSlice = sliceArea > 0 ? remainingVolume / sliceArea : 0;
      return z_low + levelInSlice;
    }

    volumeAccumulated += sliceVolume;
  }

  // Liquid volume exceeds node capacity - return max height
  return nodeHeight;
}

/**
 * Calculate the total available volume in a node up to a given elevation,
 * accounting for internal obstructions.
 *
 * This is the inverse operation of calculateLiquidLevelWithObstructions.
 *
 * @param node The flow node
 * @param elevation Height from node bottom (m)
 * @returns Volume available up to that elevation (m³)
 */
export function calculateVolumeAtElevation(node: FlowNode, elevation: number): number {
  const nodeHeight = node.height ?? Math.cbrt(node.volume);
  if (nodeHeight <= 0 || elevation <= 0) return 0;

  const clampedElevation = Math.min(elevation, nodeHeight);
  const baseArea = node.volume / nodeHeight;

  // If no obstructions, simple calculation
  if (!node.internalObstructions || node.internalObstructions.length === 0) {
    return baseArea * clampedElevation;
  }

  // Build sorted list of elevation breakpoints
  const breakpoints = new Set<number>([0, clampedElevation]);
  for (const obs of node.internalObstructions) {
    if (obs.bottomElevation > 0 && obs.bottomElevation < clampedElevation) {
      breakpoints.add(obs.bottomElevation);
    }
    if (obs.topElevation > 0 && obs.topElevation < clampedElevation) {
      breakpoints.add(obs.topElevation);
    }
  }
  const sortedBreakpoints = Array.from(breakpoints).sort((a, b) => a - b);

  // Calculate area at a given elevation
  const getAreaAt = (z: number): number => {
    let area = baseArea;
    for (const obs of node.internalObstructions!) {
      if (z >= obs.bottomElevation && z < obs.topElevation) {
        area -= obs.crossSectionalArea;
      }
    }
    return Math.max(0, area);
  };

  // Integrate piecewise
  let totalVolume = 0;
  for (let i = 0; i < sortedBreakpoints.length - 1; i++) {
    const z_low = sortedBreakpoints[i];
    const z_high = sortedBreakpoints[i + 1];
    const sliceArea = getAreaAt((z_low + z_high) / 2);
    totalVolume += sliceArea * (z_high - z_low);
  }

  return totalVolume;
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
  const g = 9.81;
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
    liquidVolume = node.volume - Math.max(0, Math.min(node.volume, nodeGasVolume(node)));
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
  if (opening !== undefined && opening > 0) return pressureAtConnection(node, stated, opening);
  const elev = nodePortElevation(node, stated);
  const h = node.height ?? Math.cbrt(node.volume);
  const half = node.isBoundary ? conn.hydraulicDiameter / 2
    : Math.max(0, Math.min(conn.hydraulicDiameter / 2, elev, h - elev));
  return pressureAtConnection(node, stated, 2 * half);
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
  pump: { npshRequired?: number; pumpType?: 'centrifugal' | 'positive' },
  suctionNode: FlowNode,
  pumpRho: number
): number {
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
  const npshAvailable = (suctionNode.fluid.pressure - saturationPressure(suctionNode.fluid.temperature)) / (pumpRho * g);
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
  const ev = node.otsg?.lastEval;
  const ncg = node.fluid.ncg;
  if (!ev && node.fluid.phase === 'vapor') return nodeBulkDensity(node);
  let rho = ev
    ? otsgZoneDensity(node, ev.vSteamOut, 'vSteamOut')
    : saturatedVaporDensity(node.fluid.temperature);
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

/**
 * The WATER share of the mass one zone of `node` delivers. Liquid-zone flow
 * leaves the gas behind in the vapour space (share 1). A vapour draw from a
 * two-phase node carries the vapour space's steam and gas in proportion; a
 * mixture draw, or any draw from a single-phase node, the whole inventory's.
 * A helium-filled node (~no water) delivers ~pure gas and a steam node ~pure
 * water, with no special cases.
 */
export function zoneWaterShare(node: FlowNode, zone: 'liquid' | 'vapor' | 'mixture'): number {
  if (zone === 'liquid') return 1;
  const ncg = node.fluid.ncg;
  if (!ncg || !(totalMoles(ncg) > 0)) return 1;
  const gasMass = ncgTotalMass(ncg);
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
  const f = node.fluid;
  // Two-phase: the vapour over a pool is saturated, and u_g is exact.
  if (f.phase === 'two-phase') return saturatedVaporEnergy(f.temperature);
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
  return STEAM_TRIPLE_ENERGY +
    (steamIdealEnergy(f.temperature) - steamIdealEnergy(T_TRIPLE_K)) / M_H2O;
}

const T_TRIPLE_K = 273.16;
const M_H2O = 0.018015;
/** The steam tables' own u_g at the triple point, J/kg - the anchor that puts
 *  ideal-gas steam on the same scale as everything else water-side. */
const STEAM_TRIPLE_ENERGY = saturatedVaporEnergy(T_TRIPLE_K);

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
  // A draw that carries its own prices (a boiler tube's, read off the
  // partition's axial profile at the opening) is priced at them: the state
  // at the nozzle, not a section-wide figure.
  if (comp?.hZone) return comp.hZone[zone === 'liquid' ? 0 : zone === 'mixture' ? 1 : 2];
  if (node.otsg?.lastEval) {
    throw new Error(`[OTSG] ${node.id}: a ${zone} draw from a boiler tube was priced without ` +
      `its draw composition - the tube's state varies along its length, so the price needs ` +
      `the opening it leaves by.`);
  }
  const f = node.fluid;
  // Steam leaving a bundle's shell leaves at the gas profile's temperature
  // at its nozzle, with the gas it rides in (DrawComposition.dTGas).
  // cp at the MIDPOINT of the offset, not at either end: the offset is an
  // enthalpy difference over dTGas, so the mean cp across that span is the
  // exact secant of the caloric curve to second order. The node's own
  // temperature is in hand here, which is what makes the flat 37 J/mol-K this
  // used to carry replaceable at all (see steamInGasCp).
  const offset = comp?.dTGas !== undefined && zone !== 'liquid'
    ? steamInGasCp(f.temperature + 0.5 * comp.dTGas) * comp.dTGas
    : 0;
  if (f.phase !== 'two-phase' || zone === 'mixture') {
    // No water: nothing to price (the caller's water share is zero too)
    if (!(f.mass > 0)) return 0;
    return (f.internalEnergy + f.pressure * node.volume - nodeGasEnthalpy(node)) / f.mass + offset;
  }
  const T = f.temperature;
  if (zone === 'liquid') {
    return saturatedLiquidEnergy(T) + f.pressure / saturatedLiquidDensity(T);
  }
  return saturatedVaporEnergy(T) + saturationPressure(T) / saturatedVaporDensity(T) + offset;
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
  return node.fluid.temperature + (comp?.dTGas ?? 0);
}

/**
 * Specific enthalpy per kg of EVERYTHING one zone delivers (water plus the
 * gas that rides with it): the water at zoneWaterEnthalpy, the gas at its
 * n·Cp·T per kg, weighted by zoneWaterShare.
 */
export function zoneDrawEnthalpy(
  node: FlowNode, zone: 'liquid' | 'vapor' | 'mixture', comp?: DrawComposition,
): number {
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
  const water = comp.wLiquid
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
    comp.dTGas = shellDrawTemperature(node, connectionElevation) - node.fluid.temperature;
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
  return fromEnd
    ? drawCompositionAt(node, conn.fromElevation, massFlowRate, conn.fromPhaseTolerance,
      conn.fromOpeningHeight, out, needRho, conn.flowArea, conn.hydraulicDiameter)
    : drawCompositionAt(node, conn.toElevation, massFlowRate, conn.toPhaseTolerance,
      conn.toOpeningHeight, out, needRho, conn.flowArea, conn.hydraulicDiameter);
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
 * Mean from height zA to zB of a void profile that is 0 below b1, 1 above b2
 * and zeta^(1/alphaBar - 1) across the froth between them. Each layer's part is
 * worked from its own thickness, never as the difference of two integrals from
 * the floor: over a thin step that difference is mostly rounding, and came out
 * as more than all gas.
 */
function meanVoid(zA: number, zB: number, b1: number, b2: number, alphaBar: number): number {
  const lo = Math.min(zA, zB), hi = Math.max(zA, zB);
  if (hi <= b1) return 0;
  if (lo >= b2) return 1;
  if (!(hi > lo)) return voidAt(lo, b1, b2, alphaBar);
  let gas = hi > b2 ? hi - b2 : 0;
  const top = Math.min(hi, b2), bottom = Math.max(lo, b1);
  if (alphaBar > 0 && top > bottom) {
    // t^n - s^n, with n = 1/alphaBar and s/t = 1 - (top - bottom)/(top - b1)
    const n = 1 / alphaBar;
    gas -= (b2 - b1) * alphaBar * Math.pow((top - b1) / (b2 - b1), n)
      * Math.expm1(n * Math.log1p(-(top - bottom) / (top - b1)));
  }
  return gas / (hi - lo);
}

/** Local void of that profile at a point. */
function voidAt(z: number, b1: number, b2: number, alphaBar: number): number {
  if (z <= b1) return 0;
  if (z >= b2) return 1;
  return alphaBar > 0 ? Math.pow((z - b1) / (b2 - b1), (1 - alphaBar) / alphaBar) : 0;
}

/**
 * Gas share by volume of what a nozzle draws from a node whose void profile
 * is voidAt(z; b1, b2, alphaBar).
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
  rhoL: number, rhoV: number, b1: number, b2: number, alphaBar: number,
): number {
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
  if (zPureLiquid <= zPureVapor) return voidAt(zPureLiquid, b1, b2, alphaBar);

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
    if (v !== vPrev) sum += (v - vPrev) * meanVoid(z, zPrev, b1, b2, alphaBar);
    if (z <= b1) break;            // water from here down
    vPrev = v; zPrev = z;
  }
  return sum;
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

  // Zone boundaries b1 (top of liquid zone) and b2 (bottom of vapor zone),
  // and the froth's void profile between them (see below).
  let b1: number, b2: number;
  let alphaBar = 0;
  {
    const separation = calculateSeparation(node, massFlowRate);
    // Partial separation LAYERS the node rather than smearing it: the
    // separated share of the liquid has clarified into a pool at the bottom
    // (sep * V_liq), the separated share of the vapor into a clear space at
    // the top (sep * V_vap), and everything else is froth in between. At
    // sep = 1 this is a sharp interface, at sep = 0 all froth - continuously.
    // The split is the node's own: its vapour space as the mixture solve left
    // it (nodeGasVolume), everything else liquid. (This used to recompute the
    // liquid volume from the mass over a density FIT, 1000 - 0.08*T_C, which
    // is 0.05% light at 12 C - enough, in a pump pot of ~8 m3, to "fill" the
    // 3.5 L of air the solve said was there. The draw at the casing's top
    // nozzle then saw no gas zone at all, took pure liquid, and the air could
    // never vent: it sat in the casing as a stiff spring for as long as the
    // pump ran. The fit is 3-4% off near 100 and 200 C, so every hot tank's
    // interface was being drawn somewhere its equation of state did not
    // put it.)
    const vaporVolume = Math.max(0, Math.min(node.volume, nodeGasVolume(node)));
    const liquidVolume = node.volume - vaporVolume;
    const zLiquid = calculateLiquidLevelWithObstructions(node, separation * liquidVolume);
    const zVapor = calculateLiquidLevelWithObstructions(node, node.volume - separation * vaporVolume);
    // Interface smear: waves and slosh blur the zone boundaries by ~10 cm; a
    // connection's explicit phaseTolerance overrides.
    const tolerance = phaseTolerance !== undefined ? phaseTolerance : 0.1;
    b1 = zLiquid - tolerance;
    b2 = zVapor + tolerance;
    // The froth's mean void equals the node's bulk void: the froth holds the
    // same (1 - sep) share of each phase, so sep cancels.
    alphaBar = Math.max(0, Math.min(1, vaporVolume / node.volume));
  }

  // Opening-area fraction in each zone.
  const a = openingHeight ?? 0;
  const lo = Math.max(0, elev - a / 2);
  const hi = Math.min(nodeHeight, elev + a / 2);
  let fLiquid: number, fVapor: number;
  if (hi - lo > 0) {
    fLiquid = Math.max(0, Math.min(hi, b1) - lo) / (hi - lo);
    fVapor = Math.max(0, hi - Math.max(lo, b2)) / (hi - lo);
  } else {
    // Point sample - the openingHeight-unset limit, preserving the exact
    // comparison semantics the point model always had.
    fLiquid = elev < b1 ? 1 : 0;
    fVapor = elev > b2 ? 1 : 0;
  }
  const fMixture = Math.max(0, 1 - fLiquid - fVapor);

  // What the nozzle draws is the profile over as much of the node's height as
  // its flow reaches (pullThroughVoid). The fractions above stay what they
  // say - the opening's own area in each zone - while the mass weights and
  // the density are those of the stream.
  const rhoL = nodeLiquidDensity(node);
  const rhoV = nodeVaporDensity(node);
  const plan = nodeHeight > 0 ? node.volume / nodeHeight : Infinity;
  const v = pullThroughVoid(
    elev, nodeHeight, plan, a, flowArea, bore, Math.abs(massFlowRate),
    rhoL, rhoV, b1, b2, alphaBar);
  if (!(v >= -1e-9 && v <= 1 + 1e-9)) {
    throw new Error(`[Draw] ${node.id}: a nozzle at ${elev} m of ${nodeHeight} m drawing ` +
      `${massFlowRate} kg/s came out ${v} gas by volume (liquid ${rhoL}, vapour ${rhoV} kg/m3, ` +
      `zones ${b1} / ${b2} m, mean void ${alphaBar}, bore ${bore} m, area ${flowArea} m2).`);
  }
  if (v <= 0) return fillPure(node, 'liquid', out, needRho);
  if (v >= 1) return fillPure(node, 'vapor', out, needRho);
  const rho = v * rhoV + (1 - v) * rhoL;
  const wVapor = v * rhoV / rho;
  return fillComp(out, 'mixture', fLiquid, fMixture, fVapor, 1 - wVapor, 0, wVapor, rho);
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

/** Label-only view of drawCompositionAt, for callers that just branch. */
export function flowPhaseAt(
  node: FlowNode,
  connectionElevation?: number,
  massFlowRate: number = 0,
  phaseTolerance?: number,
): 'liquid' | 'vapor' | 'mixture' {
  return drawCompositionAt(node, connectionElevation, massFlowRate, phaseTolerance).phase;
}



/**
 * Calculate sound speed for choked flow detection.
 * Accounts for NCG presence using mixture properties.
 */
export function nodeSoundSpeed(node: FlowNode, flowPhase: 'liquid' | 'vapor' | 'mixture'): number {
  // Liquid is essentially incompressible - very high sound speed
  if (flowPhase === 'liquid') {
    return 1500; // m/s - approximate for water
  }

  const fluid = node.fluid;
  const T = fluid.temperature;
  const P = fluid.pressure;
  // The gas and the steam share the vapour space, not the node
  const V = nodeGasVolume(node);

  // Check if NCG is present
  const ncg = fluid.ncg;
  const ncgMoles = ncg ? totalMoles(ncg) : 0;

  if (ncgMoles > 0 && V > 0) {
    // NCG is present - calculate mixture sound speed
    const P_ncg = ncgMoles * R_GAS * T / V;
    const P_steam = Math.max(0, P - P_ncg);
    const steamMoles = P_steam * V / (R_GAS * T);

    if (steamMoles < ncgMoles * 0.02) {
      // Negligible steam - use pure NCG sound speed
      return ncgSoundSpeed(ncg!, T);
    } else {
      // Steam + NCG mixture
      return steamNcgSoundSpeed(ncg!, steamMoles, T);
    }
  }

  // Pure steam - use water properties
  const quality = fluid.phase === 'two-phase' ? (fluid.quality ?? 0.5) : (flowPhase === 'vapor' ? 1 : 0);
  const rho = flowPhase === 'vapor'
    ? nodeVaporDensity(node)
    : flowPhase === 'mixture'
      ? fluid.mass / V
      : nodeLiquidDensity(node);

  const waterState: WaterState = {
    temperature: T,
    pressure: P,
    density: rho,
    phase: flowPhase === 'mixture' ? 'two-phase' : flowPhase,
    quality: quality,
    iceFraction: fluid.iceFraction ?? 0,
    specificEnergy: fluid.internalEnergy / fluid.mass,
  };

  return soundSpeed(waterState);
}

/**
 * Get critical pressure ratio for choked flow detection.
 * Returns the P_downstream/P_upstream ratio below which flow is choked.
 */
export function nodeCriticalPressureRatio(node: FlowNode, flowPhase: 'liquid' | 'vapor' | 'mixture'): number {
  if (flowPhase === 'liquid') {
    return 0; // Liquid doesn't choke
  }

  const fluid = node.fluid;
  const ncg = fluid.ncg;
  const ncgMoles = ncg ? totalMoles(ncg) : 0;

  // NCG mixtures use air-like critical ratio
  if (ncgMoles > 0) {
    return 0.53; // gamma ≈ 1.4 for air
  }

  // Pure steam - use water properties
  const quality = fluid.phase === 'two-phase' ? (fluid.quality ?? 0.5) : (flowPhase === 'vapor' ? 1 : 0);
  const rho = flowPhase === 'vapor'
    ? nodeVaporDensity(node)
    : fluid.mass / node.volume;

  const waterState: WaterState = {
    temperature: fluid.temperature,
    pressure: fluid.pressure,
    density: rho,
    phase: flowPhase === 'mixture' ? 'two-phase' : flowPhase,
    quality: quality,
    iceFraction: fluid.iceFraction ?? 0,
    specificEnergy: fluid.internalEnergy / fluid.mass,
  };

  return criticalPressureRatio(waterState);
}

/**
 * Isentropic critical mass flux at this node, as a fraction of rho times c
 * evaluated
 * at STAGNATION conditions - i.e. the correction that turns "upstream density
 * times upstream sound speed" into the flux a sonic throat actually passes
 * (~0.56-0.6). See criticalFluxFactorForGamma.
 */
export function nodeCriticalFluxFactor(
  node: FlowNode,
  flowPhase: 'liquid' | 'vapor' | 'mixture'
): number {
  if (flowPhase === 'liquid') return 1; // never used - liquid does not choke

  const fluid = node.fluid;
  const ncg = fluid.ncg;
  const ncgMoles = ncg ? totalMoles(ncg) : 0;

  const gasVolume = nodeGasVolume(node);
  if (ncgMoles > 0 && gasVolume > 0) {
    const T = fluid.temperature;
    const P_ncg = (ncgMoles * R_GAS * T) / gasVolume;
    const P_steam = Math.max(0, fluid.pressure - P_ncg);
    const steamMoles = (P_steam * gasVolume) / (R_GAS * T);
    if (steamMoles < ncgMoles * 0.02) return ncgCriticalFluxFactor(ncg!, T);
    return steamNcgCriticalFluxFactor(ncg!, steamMoles, T);
  }

  // Pure steam/water: same effective gamma correlation the critical pressure
  // ratio uses, via the identity G_crit / (rho_0 c_0) = r * sqrt((g+1)/2).
  // Exact on the single-phase vapor branch, where r comes from that very
  // gamma. On the TWO-PHASE branch r is an empirical blend on quality rather
  // than an ideal-gas result, so the identity is only nominal there and can
  // read a couple percent above 1 for cold, low-quality mixtures - harmless,
  // because that same branch holds r near 0.95 and choking essentially never
  // engages. Genuine two-phase critical flow wants HEM/Moody, which this
  // model does not have.
  const r = nodeCriticalPressureRatio(node, flowPhase);
  if (!(r > 0)) return 1;
  const T_ratio = Math.min(1, Math.max(0, (fluid.temperature - 373) / (647 - 373)));
  const gamma = 1.33 - 0.20 * T_ratio;
  return r * Math.sqrt((gamma + 1) / 2);
}

// ============================================================================
// Full connection hydraulics
// ============================================================================

/** Default decay time constant for flow through a closed valve/check valve (s) */
export const CLOSED_FLOW_DECAY_TAU = 0.1;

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
  dP_driving: number;        // dP_pressure + dP_gravity + dP_pump (Pa)
  dP_friction: number;       // friction at current flow, signed to oppose it (Pa)
  /** A hanging interface: the line is stratified and nothing is driven
   *  either way (see computeConnectionHydraulics). dP_gravity then equals
   *  -(dP_pressure + dP_pump) and dP_driving is zero. */
  stagnant: boolean;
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
   *  for the Reynolds-dependent law: it carries the df/dRe term, so the
   *  implicit solvers are not working from a stale constant-f Jacobian. */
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
   *  step can pick the branch of the end-of-step flow sign (the reverse-block
   *  resistance of running pumps is direction-structural, not a function of
   *  the current flow sign). */
  frictionQuadForward: number;
  frictionQuadReverse: number;
  frictionLinForward: number;
  frictionLinReverse: number;
  /** Pump-curve decomposition dP_pump(Q) = pumpShutoff − pumpQuad·max(0,Q)²
   *  for a running pump driving this connection (both 0 when none). Q is the
   *  flow through the impeller: this line's own ṁ when the pump has one
   *  discharge line, the sum over them when it has several. */
  pumpShutoff: number;       // Pa at current speed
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
  throatArea: number;         // geometric area reduced by openFraction (m²)
  valveClosed: boolean;
  governorClosed: boolean;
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
 * The 0.01 floor is the pre-existing one from the K-factor path, kept here so
 * both uses stay exactly consistent at the shut limit.
 */
export function connectionRestriction(
  state: SimulationState,
  conn: FlowConnection,
  toNode: FlowNode
): ConnectionRestriction {
  let valveOpenFraction = 1.0;
  for (const [, valve] of state.components.valves) {
    if (valve.connectedFlowPath === conn.id) {
      valveOpenFraction = valve.position;
    }
  }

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
    throatArea: A * openFraction,
    valveClosed: valveOpenFraction < 0.01,
    governorClosed: governorValve !== undefined && governorValve < 0.01,
  };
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
  if (machine.turbineTripped) return 0;
  return machine.governorAdmission ?? machine.governorValve;
}

export interface ChokeLimit {
  soundSpeed: number;     // m/s at upstream conditions
  m_dot_choked: number;   // kg/s sonic bound incl. discharge coefficient
  critRatio: number;      // critical P_down/P_up ratio (0 = never chokes)
  actualRatio: number;    // current P_down/P_up
  chokedByRatio: boolean; // pressure ratio is below critical
}

/**
 * Compute the choking limit for a connection, or null when the flowing phase
 * is liquid (which does not choke).
 *
 * `throatArea` is the restricted area from connectionRestriction, not the bare
 * bore - a throttled valve chokes at its own throat.
 */
export function computeChokeLimit(
  conn: FlowConnection,
  upstreamNode: FlowNode,
  downstreamNode: FlowNode,
  flowPhase: 'liquid' | 'vapor' | 'mixture',
  rho_flow: number,
  throatArea: number
): ChokeLimit | null {
  if (flowPhase === 'liquid') return null;

  const c = nodeSoundSpeed(upstreamNode, flowPhase);
  // Critical mass flux at the THROAT, not at stagnation. The gas reaching
  // Mach 1 has already expanded and cooled, so it carries only ~0.56-0.60 of
  // rho_0*c_0; using rho_0*c_0 as the sonic bound overstates every choked
  // discharge by ~1.7x (measured 1.52x on the analytic helium blowdown, where
  // the exact factor is 0.5625). See scripts/test-blowdown.ts.
  const fluxFactor = nodeCriticalFluxFactor(upstreamNode, flowPhase);
  const m_dot_sonic = fluxFactor * rho_flow * throatArea * c;

  // Geometric discharge coefficient (vena contracta), now genuinely just
  // geometry: the compressibility that these numbers used to stand in for is
  // carried by fluxFactor above.
  const dischargeCoeff = conn.breakDischargeCoeff ?? (conn.isBreakConnection ? 0.62 : NOZZLE_DISCHARGE_COEFF);
  const m_dot_choked = dischargeCoeff * m_dot_sonic;

  const critRatio = nodeCriticalPressureRatio(upstreamNode, flowPhase);
  const P_up = upstreamNode.fluid.pressure;
  const P_down = downstreamNode.fluid.pressure;
  const actualRatio = P_down / P_up;

  return {
    soundSpeed: c,
    m_dot_choked,
    critRatio,
    actualRatio,
    chokedByRatio: critRatio > 0 && actualRatio < critRatio,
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
  const T = node.fluid.temperature;
  const ncg = node.fluid.ncg;
  const muGas = ncg && totalMoles(ncg) > 0 ? mixtureViscosity(ncg, T) : 0;

  const muLiquid = liquidViscosity(T);
  const rhoVapor = nodeVaporDensity(node);
  const muVapor = rhoVapor > 0 ? waterViscosity(T, rhoVapor) : muLiquid;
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
  let dP_gravity = -rho_flow * g * dz;

  // Pump head - need to determine correct density for pump suction
  let dP_pump = 0;
  let pumpShutoff = 0;
  let pumpQuad = 0;
  let pumpFlow = 0;
  let runningPumpOnOutlet: {
    running: boolean; effectiveSpeed: number; ratedHead: number; ratedFlow: number;
  } | undefined;
  for (const [, pump] of state.components.pumps) {
    if (pumpDrives(pump, conn.id) && pump.running && pump.effectiveSpeed > 0) {
      runningPumpOnOutlet = pump;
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

      // Head from the pump curve: falls off with flow, zero at runout - and
      // the whole curve scales down with what the suction can supply
      // (cavitation, vapor in the pump: see pumpHeadFactor)
      const headFactor = pumpHeadFactor(pump, pumpNode, pumpRho);
      dP_pump = pumpHeadPressure(pump, pumpFlow, pumpRho) * headFactor;

      // Decomposition for implicit momentum: the affinity-law curve is
      // dP(ṁ) = 1.25·s²·ρgH − 0.25·ρgH/Q_r²·max(0,ṁ)², i.e. a constant
      // shutoff term plus a quadratic that composes with pipe friction.
      const gH = pump.ratedHead * pumpRho * 9.81 * headFactor;
      const s = pump.effectiveSpeed;
      pumpShutoff = 1.25 * s * s * gH;
      if (pump.ratedFlow > 0) {
        pumpQuad = 0.25 * gH / (pump.ratedFlow * pump.ratedFlow);
      }
    }
  }

  // === The hanging interface ===
  //
  // The line's contents are priced from whichever end is upstream of the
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
  // the driving term is zero. Outside that band the flow is real and the
  // current pricing stands; the transition at either edge is continuous (the
  // driving term is zero at the edge either way).
  let stagnant = false;
  {
    const otherNode = currentFlow >= 0 ? toNode : fromNode;
    const otherDraw = drawAtEnd(otherNode, conn, currentFlow < 0, -currentFlow);
    const gravityOther = -otherDraw.rho * g * dz;
    // Driving terms with each end's own fluid in the line
    const drivingHere = dP_pressure + dP_gravity + dP_pump;
    const drivingOther = dP_pressure + gravityOther + dP_pump;
    // Forward-pricing says "not forward" and reverse-pricing says "not
    // reverse" (or the mirror image when the flow is currently reverse)
    const forwardPriced = currentFlow >= 0 ? drivingHere : drivingOther;
    const reversePriced = currentFlow >= 0 ? drivingOther : drivingHere;
    if (forwardPriced < 0 && reversePriced > 0) {
      stagnant = true;
      dP_gravity = -(dP_pressure + dP_pump);
    }
  }

  const dP_driving = dP_pressure + dP_gravity + dP_pump;

  // === Resistances ===

  const restriction = connectionRestriction(state, conn, toNode);
  const { valveClosed, governorClosed, throatArea } = restriction;

  // Check if there's a running pump on this connection (outlet or inlet side)
  let pumpOnOutlet: { running: boolean; effectiveSpeed: number } | undefined;
  let pumpOnInlet: { running: boolean; effectiveSpeed: number } | undefined;
  for (const [pumpId, pump] of state.components.pumps) {
    if (pumpDrives(pump, conn.id)) {
      pumpOnOutlet = pump;
    }
    if (conn.toNodeId === pumpId) {
      pumpOnInlet = pump;
    }
  }

  // Form losses: Reynolds-independent K the component declares. Throttling
  // increases them as K/frac² (see connectionRestriction - the same fraction
  // defines the throat area). Wall friction below is deliberately NOT scaled:
  // shutting a valve adds a form loss, it does not lengthen the pipe.
  const K_form_base = connectionFormK(conn);
  const K_form = K_form_base / (restriction.openFraction * restriction.openFraction);

  // Wall friction over every wetted passage, at the Reynolds number the
  // current flow implies (pipe-friction.ts). This is the piece that used to
  // be a constant folded into K.
  const mu_flow = drawViscosity(upstreamNode, drawComp);
  const wallFriction = passageFriction(
    connectionFrictionPassages(conn), currentFlow, rho_flow, mu_flow);

  // Running pumps have very high resistance to reverse flow through the pump -
  // the impeller physically blocks backflow. This term is structural per
  // direction (it applies to any reverse flow), so track it separately from
  // the direction-independent resistance.
  //
  // It is a MULTIPLIER on whatever resistance the line already has rather
  // than the old `10000 * K_base`. That expression vanished on a connection
  // declaring no form loss, which was harmless only as long as the missing-K
  // default silently supplied one; now that a bare pipe run really can have
  // K_form = 0, a block proportional to it would be no block at all.
  const PUMP_REVERSE_BLOCK = 10000;
  let reverseFactor = 1;
  if (pumpOnOutlet && pumpOnOutlet.running) reverseFactor += PUMP_REVERSE_BLOCK;
  if (pumpOnInlet && pumpOnInlet.running) reverseFactor += PUMP_REVERSE_BLOCK;
  const dirFactor = currentFlow < 0 ? reverseFactor : 1;

  // Friction pressure drop (always opposes flow direction): the form loss's
  // exact quadratic plus the wall friction's exact Churchill value.
  const quadDenom = 2 * rho_flow * A * A;
  const formQuad = K_form / quadDenom;
  const dP_friction = -dirFactor * (
    formQuad * currentFlow * Math.abs(currentFlow) + Math.sign(currentFlow) * wallFriction.dP);

  // Slope of resisting pressure w.r.t. mass flow: the EXACT slope of the law
  // above (the wall term's slope carries df/dRe), plus the falling pump head
  // curve. Both in Pa per (kg/s).
  let resistanceSlope = dirFactor * (
    2 * formQuad * Math.abs(currentFlow) + wallFriction.slope);
  if (runningPumpOnOutlet) {
    resistanceSlope += pumpHeadSlopeMagnitude(runningPumpOnOutlet, pumpFlow, rho_flow);
  }

  const checkValve = findCheckValveForConnection(state, conn.id);

  // The two-term tangent per candidate direction.
  const frictionQuadForward = formQuad + wallFriction.cQuad;
  const frictionQuadReverse = reverseFactor * frictionQuadForward;
  const frictionLinForward = wallFriction.cLin;
  const frictionLinReverse = reverseFactor * frictionLinForward;

  return {
    A, throatArea, L, flowPhase, drawComp, rho_flow, v,
    dP_pressure, dP_gravity, dP_pump, dP_driving, dP_friction,
    K_form, wallFriction, mu_flow, resistanceSlope,
    frictionQuadForward, frictionQuadReverse,
    frictionLinForward, frictionLinReverse,
    pumpShutoff, pumpQuad,
    valveClosed, governorClosed,
    stagnant,
    checkValve,
    crackingPressure: checkValve?.crackingPressure ?? 0,
    upstreamNode, downstreamNode,
  };
}
