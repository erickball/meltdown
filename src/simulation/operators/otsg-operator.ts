/**
 * Moving-boundary OTSG rate operator.
 *
 * For every flow node carrying `otsg` state, this operator replaces the
 * ordinary bulk-temperature convection path (which the factory suppresses
 * for these nodes) with the sectioned model of docs/otsg-moving-boundary-
 * design.md:
 *
 *   shell gas, or salt or metal --[its streams marched over the metal zones]--> tube metal
 *   tube metal --[transit + standing branches, per section]--> water sections
 *
 * Nothing here assumes which nozzle is an inlet, which way a stream runs, or
 * which fluid is the hot one: every stream is marched from the flows its
 * nozzles actually carry (design doc section 5a).
 *
 * The node's ordinary (mass, energy) totals stay owned by the existing flow
 * machinery - this operator adds ONLY the wall heat, plus the matching energy
 * changes on the shell node and metal. The partition itself is not integrated
 * at all: it is solved from the totals on every evaluation, with the
 * superheat section pinned by its own metal (evaluateOtsgPartition), so no
 * bookkeeping here can disagree with conservation, with the room the tubes
 * actually have, or with the walls doing the heating.
 *
 * External flows and the partition: an OUTFLOW is booked to the section that
 * physically occupies its nozzle - the partition's own phase-by-elevation
 * answer (drawCompositionAt), the same weights the energy side prices the
 * draw with - so slug water leaving a flooded tube is debited from the slug
 * whatever the momentum path's phase label says. Only that share needs
 * booking - the boiling and superheat masses are derived from the totals -
 * and the rest of what a nozzle ships is the steam pass's stream. An INFLOW
 * is priced by the DONOR's own draw model and joins the section it enters:
 * water colder than saturation joins section 1 where section 1 is (always at
 * the feed end, and wherever the slug has risen to); anything else stays in
 * the node's totals. Liquid draws leave section 1 weighted by m1/(m1+1), so
 * an emptying subcooled section never steps its own rate.
 */

import { coolantOf, liquidVolumeFraction, requireWater, WATER } from '../coolant';
import { forcedNusselt, isLiquidMetal, metalBankNusselt } from '../plain-convection';
import { levelOf } from './phase-profile';
import { SimulationState, FlowNode, FlowConnection, ThermalNode } from '../types';
import { RateOperator, ConstraintOperator, StateRates, createZeroRates } from '../rk45-solver';
import {
  evaluateOtsgPartition,
  otsgRates,
  otsgZoneOverlaps,
  reconcileSlug, steamExcessAt, steamExcessRate,
  saturationAtP,
  OtsgEval,
  OtsgWallPin,
  SteamNozzle,
  SteamIsobar,
  ZoneSource,
  marchCells,
  marchSteamStreams,
  marchLiquidStreams,
  liquidEnergyOfH,
  tempOfSubcooledU,
  otsgAxialProfile,
} from '../otsg';
import { nodeHeatCapacity, priceDrawAt, vaporPropsFor, liquidPropsFor, naturalConvectionCoeff, type VaporFluidProps } from './rate-operators';
import { pathExchange } from './exchange-flow';
import { type DrawComposition, drawCompositionAt, shellDrawTemperature } from './connection-hydraulics';
import { solveMixtureState } from '../mixture-properties';

// Tube-side film coefficients live in otsg.ts so the factory's design-point
// seeding and this operator's duties use the same numbers by construction.
import {
  H_TUBE_LIQUID, H_TUBE_BOILING, H_TUBE_STEAM,
  tubeFlowBoilingFilm, tubeFilmCondensation, tubeSubcooledBoilingFilm,
} from '../otsg';
import type { OtsgSlug } from '../otsg';
import { tubeSideFilm, waterThermalConductivity } from '../steam-transport';
import { liquidSpecificHeat, liquidThermalConductivity } from '../water-properties';

/**
 * The WATER's own state inside a tube node: its partial pressure and its
 * share of the node's internal energy.
 *
 * A flow node's `fluid.pressure` is the TOTAL pressure and `internalEnergy`
 * the TOTAL energy - steam plus any non-condensible gas sharing the volume
 * (Dalton, see mixture-properties.ts). Handing those to the sectioned model
 * asks it to place saturation boundaries at a pressure the water is not at
 * and to account for energy the water does not hold: helium leaking into a
 * depressurized bundle would have the model looking for a dome at, say, 60
 * bar around water that is really at 5, and the closure would rightly report
 * that the totals and the pressure disagree about what phase the tube is in.
 *
 * The water sub-problem is exactly the pure-water problem at its own partial
 * pressure - that is the whole point of the Dalton split - so this hands the
 * sections the water's half of it. With no gas present the mixture solve
 * short-circuits to the stored state, so this costs nothing in the ordinary
 * case.
 *
 * The gas shares the VAPOUR space with the steam (Dalton), so the water
 * sub-problem is still the pure-water problem in the whole tube volume and
 * the section volumes close over the full tube: the two conventions match.
 */
export function tubeWaterState(node: FlowNode): { pressure: number; energy: number; gasPressure: number } {
  // An empty node has no state to solve - the closure handles it by having
  // nothing to partition.
  if (!(node.fluid.mass > 0)) {
    return { pressure: node.fluid.pressure, energy: node.fluid.internalEnergy, gasPressure: 0 };
  }
  // Solve the state FRESH rather than reading fluid.pressure. That field is
  // written by FluidStateConstraintOperator, which runs on accepted states
  // only, while mass and energy move on every RK stage - so mid-step the
  // stored pressure belongs to totals the node no longer has. The sections
  // are far more sensitive to that than a bulk node is: the closure places
  // saturation boundaries with it, and a pressure 7 bar stale against its own
  // (u,v) puts the state below the saturation TIE LINE, where no partition
  // exists and
  // the closure rightly refuses. That is what a feedwater heater's surge
  // first surfaced.
  requireWater(node, 'a boiler tube');
  const mix = solveMixtureState(
    node.fluid.mass, node.fluid.internalEnergy, node.volume,
    node.fluid.ncg, node.fluid.temperature, WATER);
  return { pressure: mix.steamPressure, energy: mix.waterEnergy, gasPressure: mix.gasPressure };
}


/** What the attached connections are doing to a tube node, in the terms the
 *  sectioned model needs. Shared so the ledger check (which runs on ACCEPTED
 *  states) sees exactly what the rate operator saw. */
export interface OtsgFlows {
  /** kg/s - the inflow the economizer takes: water arriving colder than
   *  saturation, where the economizer is (see classifyOtsgFlows). */
  WFeed: number;
  /** W - the enthalpy that inflow arrives with, each stream at its own. */
  HFeed: number;
  /** J/kg - the enthalpy of the water STANDING at the tube's feed end. Not a
   *  rate and not flow-weighted, so it does not move when the feed stops: it
   *  prices the partition's pressure tangent, which asks "what would feed
   *  add" whether or not any is arriving. */
  hFeed: number;
  uFeed: number;       // J/kg - the same, as internal energy
  /** kg/s - everything the bundle ships that is NOT economizer water. A
   *  diagnostic total; the steam pass itself runs on steamNozzles. */
  WSteamOut: number;
  /** kg/s - the share of the outflow drawn from the economizer, by the
   *  partition's own phase-by-elevation answer. The one draw the ledger has
   *  to be debited for. */
  WLiquidOut: number;
  /** W - the enthalpy that economizer water leaves with, each draw priced
   *  at its own nozzle's point on the axial profile. */
  HLiquidOut: number;
  /** Every nozzle's flow as the ECONOMIZER sees it: what it takes in (W > 0,
   *  at enthalpy h) and what is drawn out of it (W < 0), by the metal zone
   *  the nozzle opens into. The economizer's stream is marched from these. */
  slugNozzles: SteamNozzle[];
  /** Every nozzle's flow that is NOT the economizer's: the steam pass is
   *  marched from these (marchSteamStreams). */
  steamNozzles: SteamNozzle[];
}

/** One flow through one of a node's openings: a connection's net flow, or one
 *  leg of the counter-current exchange through a break (exchange-flow.ts). */
interface NodeStream {
  conn: FlowConnection;
  /** true: the node is the connection's to-node */
  isTo: boolean;
  /** kg/s INTO the node (negative = out of it) */
  w: number;
  /** true for the connection's own net flow, false for an exchange leg */
  net: boolean;
  /** An exchange leg's own composition (ExchangeLeg.draw) */
  draw?: DrawComposition;
}

/** Everything flowing through `id`'s openings: each connection's net flow,
 *  and both legs of the counter-current exchange along it. */
function nodeStreams(state: SimulationState, id: string): NodeStream[] {
  const out: NodeStream[] = [];
  for (const conn of state.flowConnections) {
    const isFrom = conn.fromNodeId === id;
    const isTo = conn.toNodeId === id;
    if (!isFrom && !isTo) continue;
    out.push({ conn, isTo, w: isTo ? conn.massFlowRate : -conn.massFlowRate, net: true });
    const ex = pathExchange(state, conn);
    if (ex) {
      for (const leg of [ex.heavy, ex.light]) {
        out.push({ conn, isTo, w: leg.fromIsDonor === isTo ? leg.massFlow : -leg.massFlow, net: false, draw: leg.draw });
      }
    }
  }
  return out;
}

/**
 * Which metal zone a nozzle opens into. `s` is its position along the bundle
 * (0 = feed end, 1 = steam end) when the nozzles' elevations give one;
 * undefined when they do not - every nozzle at one height, a bundle lying on
 * its side - and elevation says nothing about where along the tube anything
 * is. Then the only axis left is the one the exchanger is built around:
 * `inflowEnd` is the end a stream entering takes (and one leaving takes the
 * other).
 */
function nozzleZone(s: number | undefined, w: number, inflowEnd: 0 | 1, nZones: number): number {
  const pos = s !== undefined ? s : (w > 0 ? inflowEnd : 1 - inflowEnd);
  return Math.min(nZones - 1, Math.max(0, Math.floor(pos * nZones)));
}

export function classifyOtsgFlows(
  state: SimulationState, id: string, node: FlowNode, waterPressure: number,
): OtsgFlows {
  let WFeed = 0, HFeed = 0;
  let WSteamOut = 0, WLiquidOut = 0, HLiquidOut = 0;
  const slugNozzles: SteamNozzle[] = [];
  const steamNozzles: SteamNozzle[] = [];
  // THE FEED END'S STANDING ENTHALPY is accumulated WITHOUT any flow rate in
  // it - see the note where hFeed is formed below - so it cannot step when
  // the feed stops.
  let hInNum = 0, hInDen = 0;
  // Saturated liquid enthalpy in the tube itself: the top of the
  // economizer's profile, and the reference every inlet's subcooling is
  // measured against. It is the saturation at the tube's own PRESSURE.
  // Reading it off node.fluid.temperature instead - which the partition
  // publishes as the mass-weighted MEAN of the three sections - put it
  // wherever the superheat section happened to be: a bundle holding 18 kg of
  // 450 C steam reported a mean 30 K above its own T_sat, so feed that was
  // 6 kJ/kg ABOVE saturation was scored 30 K subcooled and routed into the
  // economizer at full weight. That is the routing ramp's whole job -
  // near-saturated inflow belongs in the boiling section, whose mass is
  // derived - and it was reading the wrong thermometer. Measured: on a
  // blackout with a hot feed line it drove the slug's mean at 7 kJ/kg-s
  // toward a saturation 28 kJ/kg away while Q1 ran backwards, and the
  // partition ran out of leftovers.
  const satNow = saturationAtP(waterPressure);
  const hfNow = satNow.h_f;
  const nZones = node.otsg!.metalNodeIds.length;
  const height = node.height ?? Math.cbrt(node.volume);
  const streams = nodeStreams(state, id);
  // WHERE each nozzle is along the tube is GEOMETRY, not flow: its elevation,
  // the same convention the partition's own phase-by-elevation answer rests
  // on (drawCompositionAt reads the section boundaries by height). The tube's
  // LOWEST connection is its feed end: nothing enters below it, so water
  // arriving there is the bottom of the column whatever the column is made
  // of at the moment. Selecting by elevation keeps the feed end independent
  // of the flow rate and of the momentum solve's phase LABEL - and the label
  // matters, because a flooded tube ships water out its steam nozzle, and
  // letting those (2-5 kg, wildly swinging) sliver valve nodes price a 73 kg
  // slug put their noise straight into the published pressure.
  let minElev = Infinity, loClamped = Infinity, hiClamped = -Infinity;
  for (const st of streams) {
    const e = (st.isTo ? st.conn.toElevation : st.conn.fromElevation) ?? 0;
    minElev = Math.min(minElev, e);
    const c = Math.max(0, Math.min(height, e));
    loClamped = Math.min(loClamped, c);
    hiClamped = Math.max(hiClamped, c);
  }
  const spread = hiClamped > loClamped;
  // Liquid arriving within this much enthalpy of saturation is not
  // economizer water: it flashes into the boiling region essentially on
  // entry (~12 K of subcooling), so it stays in the node's totals, whose
  // boiling and superheat masses are derived. A smoothing WIDTH, not a
  // threshold: the routing varies continuously with subcooling, so a
  // transiently near-saturated stream (leak backflow, recirculation) cannot
  // poison the subcooled section's mean-enthalpy closure - which is exactly
  // how this ramp's absence killed a run.
  const subcooledShare = (h: number) => Math.min(1, Math.max(0, (hfNow - h) / 50e3));
  for (const st of streams) {
    const { conn, isTo, w } = st;
    const other = state.flowNodes.get(isTo ? conn.fromNodeId : conn.toNodeId);
    if (!other) {
      throw new Error(`[OTSG] node '${id}': connection '${conn.id}' names a node ` +
        `('${isTo ? conn.fromNodeId : conn.toNodeId}') that does not exist.`);
    }
    const elevHere = (isTo ? conn.toElevation : conn.fromElevation) ?? 0;
    const tolHere = isTo ? conn.toPhaseTolerance : conn.fromPhaseTolerance;
    const openHere = isTo ? conn.toOpeningHeight : conn.fromOpeningHeight;
    const atFeedEnd = elevHere === minElev;
    const zone = nozzleZone(
      spread ? Math.max(0, Math.min(height, elevHere)) / height : undefined, w, 0, nZones);
    // What the water on the OTHER side of this opening would arrive as: the
    // donor's own draw at its own nozzle, priced exactly as the transport
    // prices it (priceDrawAt), so the economizer's book and the node's
    // totals are credited with the same enthalpy for the same kilogram. (It
    // used to be re-derived here as saturated liquid at the donor's
    // temperature - close for an ordinary feed line, but not the number the
    // node's energy actually received, and nothing like it for a donor that
    // is not liquid.) Which end is the donor depends on the flow's sign; which
    // node is the OTHER one does not, and the water standing there is a fact
    // either way - so the feed end's standing enthalpy is read whether or not
    // anything is flowing.
    const arriving = w > 0 || (atFeedEnd && st.net)
      ? priceDrawAt(other, conn, isTo, Math.abs(w), st.draw)
      : undefined;
    if (atFeedEnd && st.net && arriving && arriving.waterShare > 0) {
      const wSub = subcooledShare(arriving.h);
      hInNum += wSub * arriving.h;
      hInDen += wSub;
    }
    if (w > 0) {
      // AN INFLOW JOINS THE SECTION IT ENTERS.
      //
      // Subcooled water joins the economizer when the economizer is what is
      // at its nozzle: always at the feed end, and anywhere the slug has
      // risen to (the partition's own answer by elevation - the same one an
      // outflow from that nozzle would be booked by). Water entering ABOVE
      // the slug - a steam line draining back into the top of the tube, an
      // injection part-way up - lands in the boiling or superheat section
      // and quenches it, which needs no booking: it is in the node's totals,
      // and the partition those totals solve to has less steam in it.
      //
      // Every liquid inflow used to be booked to the economizer wherever it
      // entered, priced at the FEED end's enthalpy. Water backing in at the
      // top was thereby teleported to the bottom of the tube past the steam
      // it should have condensed, and the slug's energy book was credited
      // with an enthalpy the node never received - a disagreement between
      // ledger and totals that lands on the leftovers that set the pressure.
      //
      // Vapour needs no rule of its own: steam arrives above saturation, so
      // its subcooled share is zero and it stays in the totals.
      const Ww = w * arriving!.waterShare;
      if (Ww > 0) {
        const share = subcooledShare(arriving!.h) * (atFeedEnd ? 1
          : node.otsg!.lastEval
            ? drawCompositionAt(node, elevHere, w, tolHere, openHere, undefined, false).fLiquid
            : 0);
        const q = Ww * share;
        if (q > 0) {
          WFeed += q;
          HFeed += q * arriving!.h;
          slugNozzles.push({ zone, W: q, h: arriving!.h });
        }
        if (Ww - q > 0) steamNozzles.push({ zone, W: Ww - q, h: arriving!.h });
      }
    } else if (w < 0) {
      // WHAT LEAVES IS DECIDED BY THE PARTITION, NOT BY A LABEL.
      //
      // This used to book an outflow by conn.currentFlowPhase - the momentum
      // path's phase LABEL. That label is written last, before the rates run,
      // by FlowDynamicsConstraintOperator's own phase model, which knows
      // nothing about the partition: it estimates the node's height from its
      // volume as a cylinder (1.2 m for an Xe-100 bundle whose real tubes are
      // 14 m) and compares the connection's elevation against a bulk-quality
      // liquid level inside it. Every nozzle above ~1 m therefore reads
      // 'vapor' whatever is actually there. On a FLOODED tube - the whole
      // second half of a circulator trip - that booked 20-25 kg/s of boiling
      // water leaving the top nozzle to the steam section and NOTHING to the
      // slug, and a mid-bundle leak draining the economizer to the steam
      // section too. The node's totals lost that water; the ledger did not,
      // so m1 drifted up over the inventory, hit the closure's cap
      // ("economizer ledger claims 99.x%"), and the partition it then asked
      // for needed more than 220 bar to pack.
      //
      // The section that owns a draw is the one PHYSICALLY at the nozzle, and
      // the partition already answers that question - drawCompositionAt reads
      // its own section boundaries by elevation (economizer / boiling /
      // superheat). It is also the answer the ENERGY side already uses: both
      // FlowRateOperator and the pressure solver price a draw by blending
      // these same mass weights over the section enthalpies. So booking the
      // mass by the same weights makes the section debit and the energy the
      // node loses describe one event instead of two.
      //
      // Only the LIQUID share needs booking - the boiling and superheat
      // masses are derived from the totals - and it is the elevation's to
      // answer: water leaving at 5 m came out of whatever section holds 5 m.
      const compOut = st.draw ?? drawCompositionAt(node, elevHere, -w, tolHere, openHere, undefined, false);
      const liq = -w * compOut.wLiquid;
      WLiquidOut += liq;
      // The enthalpy that water leaves the economizer with: its state at
      // the nozzle on the section's own profile (the price the node's
      // totals are charged), so the slug's energy book loses what left.
      if (compOut.wLiquid > 0) HLiquidOut += liq * compOut.hZone![0];
      if (liq > 0) slugNozzles.push({ zone, W: -liq, h: 0 });
      // THE REST IS THE STEAM PASS'S, WHATEVER IT IS MADE OF. The sections of
      // a once-through tube are in SERIES, so what leaves by a nozzle had to
      // flow through everything between the water it came from and that
      // nozzle: a draw at the steam end pulls its whole flow up through the
      // superheat section, whether the nozzle is handing over dry steam or -
      // on a flooding tube whose boiling section has reached it - wet. So
      // the steam pass's stream is set by the flow and WHERE the nozzle is,
      // never by what the nozzle currently draws, and it does not step when a
      // section boundary sweeps past. Counting only the vapour share was
      // measured: the moment the boiling section's top rose past the steam
      // nozzle on a flooding tube, the pin's theta stepped from ~0.1 to 1 (a
      // dead-ended pocket soaking to its metal, T3 270 -> 390 C) and, on a
      // tube that is 99% water, that step lands in the published pressure
      // through the last cubic centimetres of vapour - circulator-trip
      // rejections 649 -> 1201 for it. A discontinuity in an ARGUMENT, which
      // no timestep can shrink.
      WSteamOut += -w - liq;
      if (-w - liq > 0) steamNozzles.push({ zone, W: w + liq, h: 0 });
    }
  }
  // The enthalpy of the water standing at the tube's LOWEST connections -
  // its feed end - weighted by how subcooled each one is, the same weight
  // that decides how much of an inflow the economizer takes at all. It must
  // not depend on the feed's flow RATE. It used to: `WFeed > 0 ? mean :
  // h_f(473 K)` handed the profile a hard-coded 200 C the instant the feed
  // stopped. Measured on a blacked-out Xe-100 bundle: uFeed stepped 1136 ->
  // 840 kJ/kg in one step, which (the slug being priced off it at the time)
  // repriced a 73 kg slug by 11 MJ - 6% of the node's energy, landing
  // entirely on the 31 kg of leftovers that set the pressure - and the
  // published pressure jumped 81 -> 99 bar. It drove 79% of that run's
  // rejections, and no amount of dt could shrink it. With nothing subcooled
  // at the feed end the weights vanish together with (h_f - h_in), so the
  // ratio tends to h_f itself: no colder water to draw on is zero
  // subcooling, continuously.
  const hFeed = hInDen > 0 ? hInNum / hInDen : hfNow;
  return {
    WFeed, HFeed, hFeed,
    uFeed: hFeed - waterPressure * 0.0012,   // u = h - Pv, liquid v ~ 1.2 L/kg
    WSteamOut, WLiquidOut, HLiquidOut,
    slugNozzles, steamNozzles,
  };
}


/** The bundle's tube-metal zones, feed end to steam end. */
export function otsgMetalZones(state: SimulationState, node: FlowNode): ThermalNode[] {
  const cfg = node.otsg!;
  const zones = cfg.metalNodeIds.map(mid => state.thermalNodes.get(mid));
  if (zones.length === 0 || zones.some(z => !z)) {
    throw new Error(`[OTSG] node '${node.id}': tube metal zones ` +
      `[${cfg.metalNodeIds.join(', ')}] missing or empty.`);
  }
  return zones as ThermalNode[];
}

export function otsgZoneTemps(state: SimulationState, node: FlowNode): number[] {
  return otsgMetalZones(state, node).map(z => z.temperature);
}

/**
 * THE TUBE-SIDE FILM IS ONE FILM: the forced film and the standing one
 * combined, never added as two branches over the same metal. Read this before
 * touching either single-phase conductance below.
 *
 * Both sections' films are Dittus-Boelter on the section's own mass flux
 * composed with the film a tube has when NOTHING flows through it, by the
 * cube-root rule
 *
 *     h = (h_forced^3 + h_still^3)^(1/3)
 *
 * the same rule shellFilmCoefficient uses on the shell side and the wall
 * convection path uses on every other wall in the plant (rate-operators.ts).
 * It is smooth, has no branch, and reduces to whichever mechanism is doing the
 * work - so the two trade off as the FLOW RATE moves, which is the physical
 * statement: a boiler whose feed pump is slowing down does not switch from one
 * correlation to another, its forced term fades and what is left is what a
 * still column of water in a hot tube does.
 *
 * THIS REPLACED A SECOND FILM IN PARALLEL. The duty model used to put a
 * standing branch (a flat 250 W/m2-K, H_TUBE_NATURAL) in parallel with the
 * transit branch over the SAME area, so the metal under a flowing economizer
 * was charged for its forced film AND for a second one at once - on a large
 * economizer, about a third of its design duty, delivered twice. Now there is one
 * coefficient per section and one area, and what the transit/standing split
 * carries is the stream's CAPACITY, not a second conductance. See
 * otsgWaterSideDuties.
 *
 * WHAT THE STILL FILM IS: Nu = 3.66, the fully-developed laminar limit of a
 * round tube at a uniform wall temperature (the first Graetz eigenvalue;
 * Incropera & DeWitt, Fundamentals of Heat and Mass Transfer, 6th ed., Sec.
 * 8.4.1, Table 8.1). It is the correct asymptote of the SAME family of
 * correlations the forced film comes from: as Re falls the Nusselt number of a
 * tube does not go to zero, it goes to 3.66, and the heat still crossing is
 * conduction across the bore. For a 20 mm economizer tube that is
 * 3.66 * 0.6 / 0.02 = 110 W/m2-K, and for superheat steam about 14 - which
 * is also why the old flat 250 behaved: it was standing in for this, not for
 * buoyancy, and it was about twice too big at both ends.
 *
 * WHY NOT CHURCHILL-CHU HERE, when the shell side and every containment wall
 * in the plant use it. Because those are surfaces in an unbounded fluid and
 * this is a 20 mm bore. Run on the bore it returns Nu = 121 (3.6 kW/m2-K) for
 * water 105 K off its wall, which would mean a 0.17 mm boundary layer on a
 * "plate" 20 mm tall inside a column of water 10 mm deep - the correlation is
 * being asked about a geometry it is not about. Two independent routes agree
 * on the real order instead: the Graetz limit above (Nu 3.66) and the slender
 * vertical-cavity correlation Nu = 0.42 Ra^(1/4) Pr^0.012 (H/L)^(-0.3)
 * (MacGregor & Emery 1969, as quoted in Incropera Sec. 9.6.1), which at this
 * bundle's aspect ratio gives Nu ~ 5. Tried and measured: with Churchill-Chu
 * on the bore, a bundle holding 7.3 t of water 105 K hotter than its metal
 * (test-otsg-flow-directions, "tube side hotter than the gas") takes 1.2 GW,
 * which on a water-solid tube is a pressure collapse inside a millisecond and
 * the integrator cannot follow it to any dt. That is not a limiter the model
 * is missing - it is a coefficient thirty times too large for a confined
 * column.
 *
 * This DOES mean the still film carries no temperature dependence, where
 * buoyancy would. Inside a tube that is the honest bound: the real internal
 * coefficient sits between this conduction limit and the (unreachable)
 * external-plate value, and a mixed-convection correction to a vertical tube
 * is an O(1) factor on 3.66, not the O(30) the plate correlation implies.
 *
 * WHICH FLUID EACH PART OF THE FILM TOUCHES, which is what the duty model then
 * does with them, is decided by what each part IS. The forced part exists only
 * because fluid is moving past the wall, and the fluid moving past it is the
 * stream - so it answers to the stream's own marched temperature. The still
 * part is conduction across the bore, which is there whether or not anything
 * flows, and it reaches the fluid that is simply sitting in the tube - so it
 * answers to the section's own inventory. Both conductances are returned
 * (`full` and `still`) and otsgWaterSideDuties refers each to its own fluid.
 */

/**
 * A single-phase tube-side film (W/m2-K): the forced film and the still-tube
 * film as ONE coefficient. Both single-phase sections' conductances and the
 * factory's design-point seeding go through here, so the plant is built
 * against the film it is then simulated with - the invariant the tube-side
 * film constants were put in otsg.ts to guarantee in the first place.
 */
export function tubeSinglePhaseFilm(
  T: number,        // K - the fluid's own temperature
  rho: number,      // kg/m3
  cp: number,       // J/kg-K
  k: number,        // W/m-K - the fluid's conductivity at that state
  G: number,        // kg/m2-s through the bore (0 for a standing section)
  bore: number,     // m
): { full: number; still: number } {
  const hForced = tubeSideFilm(T, rho, cp, G, bore);
  const still = NU_STILL_TUBE * k / bore;
  return {
    full: Math.cbrt(hForced * hForced * hForced + still * still * still),
    still,
  };
}

/** Nusselt number of a round tube with no through-flow and a uniform wall
 *  temperature - the fully-developed laminar (Graetz) limit, 48/11 for uniform
 *  flux and 3.66 for uniform temperature (Incropera & DeWitt 6th ed. Sec.
 *  8.4.1). A tube-metal zone IS a uniform temperature, so 3.66 is the one that
 *  applies. See the block comment above. */
export const NU_STILL_TUBE = 3.66;

/** A single-phase section's film: its conductance over the whole bundle's area
 *  and the still tube's share of it (W/K), and the coefficient itself
 *  (W/m2-K) where there was a fluid to evaluate one on. An economizer also
 *  carries what its wall boils above saturation: `nucleate`, W/m2-K against
 *  T_wall - T_sat (tubeSubcooledBoilingFilm). */
export interface SinglePhaseFilm {
  full: number; still: number; film?: number; nucleate?: (dTWall: number) => number;
}

/** Specific heat (J/kg-K) at temperature T on a steam isobar - the slope of
 *  the segment T sits in, the same chord the stream march spends its
 *  conductance against (approachWall). Throws rather than guess: a Prandtl
 *  number built on a bad cp poisons every correlation downstream. */
function isobarCp(iso: SteamIsobar, T: number, nodeId: string): number {
  let j = 0;
  while (j + 2 < iso.T.length && iso.T[j + 1] < T) j++;
  const cp = (iso.h[j + 1] - iso.h[j]) / Math.max(1e-9, iso.T[j + 1] - iso.T[j]);
  if (!(cp > 0) || !Number.isFinite(cp)) {
    throw new Error(
      `[OTSG] bundle '${nodeId}': the steam isobar gave cp = ${cp} J/kg-K around ` +
      `${T.toFixed(0)} K, so the tube-side film has no Prandtl number. The isobar ` +
      `spans ${iso.T[0].toFixed(0)}-${iso.T[iso.T.length - 1].toFixed(0)} K.`);
  }
  return cp;
}

/**
 * Tube-side steam film conductance for a bundle's superheat section (W/K) -
 * what used to be the flat `H_TUBE_STEAM * heatArea`.
 *
 * H_TUBE_STEAM is 1200 W/m2-K, and its comment justified a constant by saying
 * the gas shell limits "by an order of magnitude". That holds in the boiling
 * section (25 kW/m2-K) but not here: a real superheater runs a very high mass
 * flux through a narrow bore, and the IAPWS properties put the film at 6-9
 * kW/m2-K, not 1.2. The constant was low by about 7x, which made the superheat
 * section the controlling resistance when it is not, and left the model
 * growing a long, over-hot superheat section to pass its duty.
 *
 * Dittus-Boelter on the section's OWN state and the bore it actually occupies
 * (steam-transport.ts). Two things make that worth doing rather than just
 * raising the constant: the film follows the steam as conditions move, and it
 * responds to bore - a stepped tube narrows where it superheats, and
 * h ~ bore^-1.8.
 *
 * Falls back to the constant only where there is no steam section to describe
 * (no isobar, or L3 = 0), where the conductance is unused anyway.
 *
 * A section with NO FLOW is no longer a special case - the forced term simply
 * vanishes with its Reynolds number and the still-tube term is the whole film.
 * It used to return the flat constant at exactly zero flow and a
 * Reynolds-tapered film just either side of it, which was a step of the whole
 * coefficient across a measure-zero set.
 */
export function otsgSteamFilmConductance(
  node: FlowNode, ev: OtsgEval, WSteam: number,
): SinglePhaseFilm {
  const cfg = node.otsg!;
  const s3 = ev.sections[2];
  const flat = { full: H_TUBE_STEAM * cfg.heatArea, still: 0 };
  if (!ev.steamIsobar || !(s3.lengthFrac > 0) || !(s3.vBar > 0)) return flat;
  // The bore over the span the superheat section occupies - the top of the
  // tube, the steam end. A tube here has ONE bore over its whole length, so
  // that span's bore is simply the tube's; the bore-vs-elevation form of this
  // (xenergy's stepped-wall tubes, which take the flow-area weighted bore over
  // the span) is not on master, and the scaling below is written so that
  // adding it later only has to change this one assignment.
  const boreAvg = node.hydraulicDiameter;
  const bore = boreAvg;
  if (!(bore > 0) || !(boreAvg > 0) || !(node.flowArea > 0)) return flat;
  // `flowArea` is the bundle's total bore area at the AVERAGE bore, so scale
  // it to the local bore to keep the tube count consistent between them.
  const flowArea = node.flowArea * (bore / boreAvg) * (bore / boreAvg);
  const G = Math.abs(WSteam) / flowArea;
  const rho = 1 / s3.vBar;
  // cp off the isobar, the same segment-slope the stream march uses
  const iso = ev.steamIsobar;
  const cp = isobarCp(iso, s3.T, node.id);
  // Forced and still as ONE film - see the block comment above. tubeSideFilm
  // returns zero at zero flux, so a stalled superheater is carried by the
  // still term with nothing switched.
  const h = tubeSinglePhaseFilm(
    s3.T, rho, cp, waterThermalConductivity(s3.T, rho), G, bore);
  if (!(h.full > 0)) return { full: 0, still: 0 };   // no fluid to have a film
  return { full: h.full * cfg.heatArea, still: h.still * cfg.heatArea, film: h.full };
}

/** The superheat film conductance (W/K) the wall pin should close on: the
 *  last duty pass's film, or the old constant before there has been one. */
function pinSteamFilmConductance(node: FlowNode): number {
  const cfg = node.otsg!;
  return (cfg.hSteamFilm ?? H_TUBE_STEAM) * cfg.heatArea;
}

/**
 * Tube-side liquid film conductance for a bundle's economizer (W/K) - what
 * used to be the flat `H_TUBE_LIQUID * heatArea`.
 *
 * Dittus-Boelter on the section's own state and the bore it actually occupies,
 * the same correlation and the same helper the superheat section uses
 * (steam-transport.ts tubeSideFilm). The economizer sits at the FEED end, so
 * the bore is read over the bottom of the tube - the opposite end from the
 * steam film, and on a stepped tube a different bore.
 *
 * WHY, GIVEN IT BARELY MOVES THE STEADY STATE. Measured on a gas-heated
 * helical boiler at its design point, raising this film from 4000 to 25000
 * W/m2-K moves the settled section split by 0.2 points of length and the steam
 * temperature by 2.5 K: the shell-side gas is the controlling resistance, as
 * the constants' comment always said. Two things still make it worth having:
 *
 *  - It is what stops the pressure loop hunting. At 4000 the main steam
 *    pressure oscillated 165.25-166.58 bar; at 25000 it sat on its 165.000 bar
 *    setpoint to three decimals. The film sets how fast the economizer answers
 *    its wall, so it decides whether ctl-msp-1 can hold its setpoint, even
 *    where it does not decide where the setpoint lands.
 *  - "The shell dominates" is true of THIS plant at THIS point, not of every
 *    plant a sandbox can build. A constant that happens not to matter at one
 *    operating point is still a constant waiting to be wrong at another - a
 *    stagnant tube, a depressurized one, a bundle with ten times the flow.
 *
 * Falls back to the constant where there is no economizer to describe (no
 * length at all), where the conductance is unused anyway. A standing
 * economizer is NOT that case: its forced term vanishes with its Reynolds
 * number and its still-tube term carries it - see the block comment above
 * otsgSteamFilmConductance.
 */
export function otsgLiquidFilmConductance(
  node: FlowNode, ev: OtsgEval, WLiquid: number,
): SinglePhaseFilm {
  const cfg = node.otsg!;
  const s1 = ev.sections[0];
  const flat = { full: H_TUBE_LIQUID * cfg.heatArea, still: 0 };
  if (!(s1.lengthFrac > 0) || !(s1.vBar > 0)) return flat;
  // The bore over the span the economizer occupies - the bottom of the tube,
  // the feed end. One bore over the whole tube here, as for the steam end; see
  // otsgSteamFilmConductance for why the per-elevation form is absent.
  const boreAvg = node.hydraulicDiameter;
  const bore = boreAvg;
  if (!(bore > 0) || !(boreAvg > 0) || !(node.flowArea > 0)) return flat;
  const flowArea = node.flowArea * (bore / boreAvg) * (bore / boreAvg);
  const G = Math.abs(WLiquid) / flowArea;
  const rho = 1 / s1.vBar;
  // c_p off the saturated-liquid curve the tables already carry
  // (liquidSpecificHeat): 4.18 kJ/kg-K across most of the range and climbing
  // steeply near the dome, which one constant cannot cover. tubeSideFilm takes
  // the viscosity from IAPWS on this section's own (T, rho), so the compressed
  // liquid is priced as compressed; the conductivity the still term needs comes
  // off the same saturated-liquid line the cp does. Forced and still are ONE
  // film - see the block comment above otsgSteamFilmConductance.
  const h = tubeSinglePhaseFilm(
    s1.T, rho, liquidSpecificHeat(s1.T), liquidThermalConductivity(s1.T), G, bore);
  if (!(h.full > 0)) return { full: 0, still: 0 };   // no fluid to have a film
  return { full: h.full * cfg.heatArea, still: h.still * cfg.heatArea, film: h.full,
    nucleate: dTWall => tubeSubcooledBoilingFilm(ev.P, G, bore, dTWall) };
}

/**
 * The WET-WALL film a bundle's two-phase water presents to its metal
 * (W/m2-K), as a function of the local wall-to-saturation difference - what
 * used to be the flat `H_TUBE_BOILING = 25000` on both sides of zero.
 *
 * Two correlations, each on the side of saturation where its physics exists
 * (both in otsg.ts, so the factory's seeding reaches the same code):
 *
 *  - dT > 0, the wall boils: Chen's flow-boiling superposition
 *    (tubeFlowBoilingFilm) on the section's own pressure, quality, mass flux
 *    and bore.
 *  - dT < 0, the wall condenses: Chen's convective term still applies - it is
 *    two-phase forced convection, which does not care which way the heat goes
 *    - plus Nusselt film condensation over the zone's own length
 *    (tubeFilmCondensation). This is the case the old comment argued for by
 *    saying a wet wall takes "twenty times" the dry steam film; it does take
 *    far more than the dry film, but Nusselt says about 4 kW/m2-K at 165 bar,
 *    not 25.
 *
 * The two meet at zero: the nucleate term goes as dT^0.24 dP^0.75 and the
 * condensation FLUX as dT^0.75, so both duties vanish there and the only term
 * surviving the crossing is the convective one, which is continuous through
 * it. A section boundary sweeping over cold metal therefore still sees one
 * coefficient on both sides of it, which is what the duty model needs.
 *
 * QUALITY. The film serves the whole boiling section, so the quality it is
 * evaluated at is that section's LENGTH-mean - the film is an area-weighted
 * quantity and area goes with length, which is why this is the length mean and
 * not the mass-weighted one boilingMeanQuality returns for the thermodynamic
 * state. A boiling section always enters at h_f (the W12 interface flux is at
 * saturated liquid by construction), so the mean is half the outlet quality,
 * and therefore at most 0.5 - which is exactly the range where Chen is sound
 * and clear of the near-dryout region where it is known to under-read.
 *
 * MASS FLUX. The boiling section sits between the feed nozzle and the steam
 * nozzle, so the through-flow it carries is the mean of what those two pass.
 * In steady state they are equal and the mean is that flow; in a transient the
 * difference between them is the section storing or giving up inventory, and
 * the mean is the best single number a lumped section has for what is
 * crossing it.
 */
export function otsgBoilingFilm(
  node: FlowNode, ev: OtsgEval, flows: OtsgFlows,
): (dTWall: number) => number {
  const cfg = node.otsg!;
  const boreAvg = node.hydraulicDiameter;
  if (!(boreAvg > 0) || !(node.flowArea > 0) || !(node.volume > 0) || !(ev.P > 0)) {
    return () => H_TUBE_BOILING;
  }
  // The bore over the span this film is applied to: the boiling section where
  // there is one, and the tube above the economizer where there is not (a
  // dried-out bundle's wet wall is whatever metal under the steam has fallen
  // below saturation).
  // One bore over the whole tube here, so the span the film is applied over
  // does not change which bore it gets; see otsgSteamFilmConductance for why
  // the per-elevation form is absent.
  const bore = boreAvg;
  if (!(bore > 0)) return () => H_TUBE_BOILING;
  // `flowArea` is the bundle's total bore area at the AVERAGE bore, scaled to
  // the local bore to keep the tube count consistent - the same scaling the
  // single-phase films use.
  const flowArea = node.flowArea * (bore / boreAvg) * (bore / boreAvg);
  const W = 0.5 * (Math.abs(flows.WFeed) + Math.abs(flows.WSteamOut));
  const G = W / flowArea;
  const x = 0.5 * Math.min(1, Math.max(0, ev.x2Out));
  // The condensate film's own length: a metal zone's share of the tube. The
  // tube's length is its volume over its bore area - the geometry it is built
  // from - and a wet patch is bounded by the zone it sits in, since the next
  // zone's metal is at a different temperature and grows its own film.
  const zones = Math.max(1, cfg.metalNodeIds.length);
  const zoneLength = node.volume / node.flowArea / zones;
  return (dTWall: number) =>
    tubeFlowBoilingFilm(ev.P, x, G, bore, dTWall) +
    tubeFilmCondensation(ev.P, dTWall, zoneLength);
}

/** The economizer film conductance (W/K) the wall pin should close on: the
 *  last duty pass's film, or the old constant before there has been one. */
function pinLiquidFilmConductance(node: FlowNode): number {
  const cfg = node.otsg!;
  return (cfg.hLiquidFilm ?? H_TUBE_LIQUID) * cfg.heatArea;
}

/** The wall pin for a bundle - the closure information the totals cannot
 *  supply (see evaluateOtsgPartition): the superheat section's temperature,
 *  and the economizer profile's shape. Built from the bundle's own metal, its
 *  steam draw and its feed. */
export function otsgWallPin(
  state: SimulationState, node: FlowNode, flows: OtsgFlows,
): OtsgWallPin {
  return {
    zoneTemps: otsgZoneTemps(state, node),
    hA3Full: pinSteamFilmConductance(node),
    WSteam: Math.max(0, flows.WSteamOut),
    steamNozzles: flows.steamNozzles,
    hA1Full: pinLiquidFilmConductance(node),
    liquidNozzles: flows.slugNozzles,
  };
}

/**
 * The shell gas as a set of streams along the bundle: where each shell
 * nozzle sits, what flows through it, and the temperature an inflow arrives
 * at - the terms marchCells walks.
 *
 * WHICH END THE GAS ENTERS IS READ OFF THE SHELL, NOT ASSUMED. The march used
 * to run steam end to feed end whatever the gas was doing - counterflow by
 * decree - and take its inlet temperature as the hottest thing in sight (the
 * shell's own bulk, or any hotter donor flowing in). Both are right for a
 * circulator pushing hot helium down over a boiler and wrong the moment the
 * shell stops behaving like one: a reversed loop (natural circulation after a
 * trip can run the bundle backwards) went on being marched from the end the
 * gas now LEAVES by, and gas arriving COLDER than the shell - a tube bundle
 * hotter than its primary side, heating it - was marched in at the shell's
 * bulk temperature instead of its own, so the water could never give the gas
 * its heat back at the right rate.
 *
 * So: each shell connection is a nozzle at its own elevation, placed along
 * the bundle between the shell's lowest and highest connection (the bundle
 * fills the shell between its outermost nozzles; where the drawing puts them
 * relative to the tube sheets is not a bypass). The flow crossing any height
 * is half the difference between what the nozzles below it and above it take
 * in - the two estimates of the same through-flow, which differ only by the
 * gas the shell is storing or giving up - and each inflow enters at ITS
 * donor's temperature. Parallel bundles each take `share` of every stream.
 * `stored` is the share of what leaves a shell of salt or metal that it is
 * giving up of its own, over what comes in.
 *
 * A shell whose nozzles are all at one elevation gives no axis to read, and
 * falls back to the arrangement a once-through boiler is built for: gas in at
 * the steam end, out at the feed end.
 */
export function otsgGasStreams(
  state: SimulationState, shell: FlowNode, nZones: number, share: number,
): { up: number[]; sources: ZoneSource[]; lo: number; hi: number; stored: number } {
  const streams = nodeStreams(state, shell.id);
  const height = shell.height ?? Math.cbrt(shell.volume), liquid = isLiquidShell(shell);
  let lo = Infinity, hi = -Infinity;
  const elevOf = (st: NodeStream) =>
    (st.isTo ? st.conn.toElevation : st.conn.fromElevation) ?? height / 2;
  for (const st of streams) {
    const e = elevOf(st);
    lo = Math.min(lo, e);
    hi = Math.max(hi, e);
  }
  const into = new Array<number>(nZones).fill(0);
  const sources: ZoneSource[] = [];
  let total = 0, entering = 0, leaving = 0;
  for (const st of streams) {
    if (st.w === 0) continue;
    if (st.w > 0) entering += st.w; else leaving -= st.w;
    const zone = nozzleZone(hi > lo ? (elevOf(st) - lo) / (hi - lo) : undefined, st.w, 1, nZones);
    const W = st.w * share;
    into[zone] += W;
    total += W;
    if (W > 0) sources.push({ zone, W, T: streamArrivalTemp(state, shell, st) });
  }
  const up = new Array<number>(nZones + 1).fill(0);
  let below = 0;
  for (let k = 1; k < nZones; k++) {
    below += into[k - 1];
    up[k] = 0.5 * (below - (total - below));
    // A shell of salt can run empty, tons a second out and nothing in. What it
    // gives up of its own passes no tubes on the way: only what both ends
    // agree on does.
    if (liquid) {
      const above = below - total;
      up[k] = below * above > 0 ? Math.sign(below) * Math.min(Math.abs(below), Math.abs(above)) : 0;
    }
  }
  return { up, sources, lo, hi, stored: liquid && leaving > entering ? 1 - entering / leaving : 0 };
}

/** The temperature a stream flowing INTO `shell` arrives at: its donor's, at
 *  the donor's end of the connection - which for a donor that is itself a
 *  bundle's shell (two steam generators in series) is that shell's gas
 *  profile at the nozzle, not its mean. */
function streamArrivalTemp(state: SimulationState, shell: FlowNode, st: NodeStream): number {
  const donorId = st.isTo ? st.conn.fromNodeId : st.conn.toNodeId;
  const donor = state.flowNodes.get(donorId);
  if (!donor) {
    throw new Error(`[OTSG] shell '${shell.id}': connection '${st.conn.id}' names a node ` +
      `('${donorId}') that does not exist.`);
  }
  return shellDrawTemperature(donor, st.isTo ? st.conn.fromElevation : st.conn.toElevation);
}

/**
 * The gas temperature arriving at the bundle's shell: the flow-weighted mean
 * of whatever is flowing in, at each donor's own temperature - hotter than
 * the shell or colder. With nothing flowing in it is the shell's own bulk. A
 * diagnostic: the march itself takes each inflow at its own nozzle
 * (otsgGasStreams).
 */
export function otsgGasInletTemp(state: SimulationState, shell: FlowNode): number {
  let W = 0, WT = 0;
  for (const st of nodeStreams(state, shell.id)) {
    if (!(st.w > 0)) continue;
    W += st.w;
    WT += st.w * streamArrivalTemp(state, shell, st);
  }
  return W > 0 ? WT / W : shell.fluid.temperature;
}

/**
 * One bundle's shell gas, marched over its metal zones the way the gas
 * actually runs (otsgGasStreams), each stream approaching its zone's metal
 * across that zone's film. Every zone has its own temperature - one shared
 * wall cannot superheat (boiling pins it to T_sat and clamps every other
 * section's wall) - and one temperature per zone makes the isothermal
 * approach exact for it; the wall's ramp along the bundle is the zones' own
 * profile. The approach is the same expression whichever side is hotter, so
 * gas colder than the tubes is heated by them.
 *
 * WHAT THE SHELL NODE HOLDS. The march gives the gas temperature at every
 * height of the bundle, and the shell node is all of that gas at once: its
 * temperature is the profile's MEAN, and what leaves it through a nozzle
 * leaves at the profile's value there (`TDraw`, published as
 * FlowNode.shellGasProfile and read by every draw). The node used to stand
 * for the gas at its OUTLET instead - the only way a node that hands out its
 * own temperature can deliver the right cold leg - which held too much gas
 * for its pressure (a shell at 260 C packs 45% more helium than the same
 * shell at its 500 C mean) and left gas that is not flowing with nothing to
 * exchange heat with: a transit duty is flow times temperature change, and
 * goes to zero with the flow however large the film.
 *
 * So the gas the shell HOLDS exchanges with the tubes too, across the same
 * film: toward `TTarget`, the temperature the gas along this bundle has when
 * each cell holds what the march says it does. A cell the stream crosses
 * holds gas at the mean of its exponential approach to the metal, and a cell
 * nothing flows through holds gas at its metal's temperature - which is also
 * what the flowing cell's mean tends to as the flow stops, so the target is
 * continuous through zero flow. The cells share one pressure and equal
 * volumes, so each holds gas in proportion to 1/T and the temperature of the
 * whole is their HARMONIC mean - the one that gets the shell's gas inventory
 * right. With the gas flowing steadily the node already sits at the target
 * and this term is zero (the transit balance closes on its own: what comes
 * in less the duty is exactly what leaves at the marched outlet); with it
 * stagnant the target is the metal and the shell gas follows the tubes. The
 * heat is taken from every zone across that zone's own film - it is the
 * inventory's exchange, and moves nothing from one end of the bundle to the
 * other.
 */
export function otsgGasMarch(
  state: SimulationState, shell: FlowNode, zoneTemps: readonly number[],
  heatArea: number, share: number,
): { gasQ: number[]; TDraw: number[]; TTarget: number; lo: number; hi: number } {
  const N = zoneTemps.length;
  // One film per zone: the forced part is the same everywhere, the buoyant
  // part is driven by that zone's own metal-to-gas temperature difference.
  const throughput = otsgShellThroughput(shell, state);
  const { up, sources, lo, hi, stored } = otsgGasStreams(state, shell, N, share);
  const hA = zoneTemps.map((TZone, k) =>
    shellFilmAt(shell, throughput, TZone, lo + (hi - lo) * k / N, lo + (hi - lo) * (k + 1) / N) * heatArea / N);
  const cp = shellHeatPerDegree(shell);
  const liquid = isLiquidShell(shell);
  const TBulk = shell.fluid.temperature;
  const march = marchCells(N, 0, N - 1, up, sources, TBulk, TBulk,
    (k, T, W) => {
      return T + (1 - Math.exp(-hA[k] / (W * cp))) * (zoneTemps[k] - T);
    },
    T => cp * T,
    h => h / cp,
    k => zoneTemps[k]);
  // The gas each cell holds: the mean of T(x) = Tm + (TIn - Tm) e^(-NTU x)
  // over the cell, which is Tm + (TIn - TOut) / NTU.
  // (A liquid hardly thins as it warms: equal volumes hold equal weights.)
  const held = new Array<number>(N);
  let invSum = 0, sum = 0;
  for (let k = 0; k < N; k++) {
    const W = march.W[k];
    const TCell = !(W > 0) ? zoneTemps[k]
      : hA[k] > 0 ? zoneTemps[k] + (march.TIn[k] - march.TOut[k]) * (W * cp) / hA[k]
      : march.TIn[k];
    held[k] = TCell;
    invSum += 1 / TCell;
    sum += TCell;
  }
  const TTarget = liquid ? sum / N : N / invSum;
  const gasQ = new Array<number>(N);
  const behind = liquid ? standingOff(held, TBulk, [...zoneTemps, ...sources.map(s => s.T)]) : undefined;
  for (let k = 0; k < N; k++) gasQ[k] = -march.Q[k] - hA[k] * (behind ? behind[k] : TTarget - TBulk);
  // What leaves is the stream, and as much of the shell's own as it is losing
  const TDraw = stored > 0 ? march.TOut.map(T => T + stored * (TBulk - T)) : march.TOut;
  return { gasQ, TDraw, TTarget, lo, hi };
}

/**
 * K, by zone: how far what a shell of salt or metal holds there is below what its
 * stream would have left there, when the shell's own mean is `mean`.
 *
 * As much everywhere, but that nothing in it can be colder than the coldest thing
 * it has touched, nor hotter than the hottest. Tons of lead are slow to follow when
 * the steam end of their tubes warms. Taken from the feed end as well, that had the
 * tubes there 40 K colder than their own feedwater, and the lead set.
 */
function standingOff(held: readonly number[], mean: number, touched: readonly number[]): number[] {
  const low = Math.min(mean, ...touched), high = Math.max(mean, ...touched), T = [...held];
  for (let pass = 0; pass <= held.length; pass++) {
    const short = mean - T.reduce((a, t) => a + t, 0) / T.length, free = T.filter(t => short < 0 ? t > low : t < high).length;
    if (Math.abs(short) < 1e-9 || !free) break;
    for (let k = 0; k < T.length; k++) T[k] = Math.min(high, Math.max(low, T[k] + short * T.length / free));
  }
  return held.map((t, k) => t - T[k]);
}

/** Heat the shell gas gives each metal zone of one bundle (W, positive = gas
 *  heats metal): its streams' transit and its inventory's exchange
 *  (otsgGasMarch). */
export function otsgGasDuties(
  state: SimulationState, shell: FlowNode, zoneTemps: readonly number[],
  heatArea: number, share: number,
): number[] {
  return otsgGasMarch(state, shell, zoneTemps, heatArea, share).gasQ;
}

/**
 * How much each once-through bundle's shell-side heat changes per kg/s of
 * flow through each of the shell's connections: for the flow solve, which
 * moves those flows and holds everything else about the duty where the last
 * step left it (see flowSourceSlopes in pressure-solver.ts).
 *
 * Calls back with the shell, the connection and d(heat INTO the shell)/dw,
 * J per kg of from->to flow. The slope is the march's own, by a small
 * difference taken away from zero flow, where the duty has a corner.
 */
export function otsgDutyFlowSlopes(
  state: SimulationState, visit: (shellId: string, conn: FlowConnection, slope: number) => void,
): void {
  const bundles = new Map<string, Array<{ zoneT: number[]; area: number; share: number }>>();
  for (const [, node] of state.flowNodes) {
    const cfg = node.otsg;
    if (!cfg) continue;
    const list = bundles.get(cfg.shellNodeId) ?? [];
    list.push({ zoneT: otsgZoneTemps(state, node), area: cfg.heatArea, share: cfg.gasShare ?? 1 });
    bundles.set(cfg.shellNodeId, list);
  }
  for (const [shellId, list] of bundles) {
    const shell = state.flowNodes.get(shellId);
    if (!shell) continue; // the rate operator reports a missing shell
    const duty = (): number => {
      let q = 0;
      for (const b of list) for (const z of otsgGasDuties(state, shell, b.zoneT, b.area, b.share)) q += z;
      return q;
    };
    const base = duty();
    for (const conn of state.flowConnections) {
      if (conn.fromNodeId !== shellId && conn.toNodeId !== shellId) continue;
      const w = conn.massFlowRate;
      const dw = (w < 0 ? -1 : 1) * 1e-3 * (1 + Math.abs(w));
      conn.massFlowRate = w + dw;
      const moved = duty();
      conn.massFlowRate = w;
      visit(shellId, conn, -(moved - base) / dw);
    }
  }
}

/**
 * Publish every bundle shell's gas profile (FlowNode.shellGasProfile) for
 * this state: the temperature of the gas leaving each metal zone, which is
 * what a nozzle there draws. Parallel bundles in one shell each pass their
 * share of every stream, so a nozzle draws their shares mixed.
 *
 * A shell fed by another bundle's shell reads that one's profile for its
 * inlet, so the feeding shell is published first; shells that feed each other
 * have no such order and are refused.
 */
export function publishShellGasProfiles(state: SimulationState): void {
  const tubesByShell = new Map<string, FlowNode[]>();
  for (const [, node] of state.flowNodes) {
    if (!node.otsg) continue;
    const list = tubesByShell.get(node.otsg.shellNodeId);
    if (list) list.push(node); else tubesByShell.set(node.otsg.shellNodeId, [node]);
  }
  if (tubesByShell.size === 0) return;
  // 1 = in progress, 2 = published
  const status = new Map<string, number>();
  const publish = (shellId: string): void => {
    const shell = state.flowNodes.get(shellId);
    if (!shell) return; // the rate operator reports a missing shell
    status.set(shellId, 1);
    if (tubesByShell.size > 1) {
      for (const st of nodeStreams(state, shellId)) {
        if (!(st.w > 0)) continue;
        const donorId = st.isTo ? st.conn.fromNodeId : st.conn.toNodeId;
        if (donorId === shellId || !tubesByShell.has(donorId)) continue;
        const s = status.get(donorId) ?? 0;
        if (s === 1) {
          throw new Error(`[OTSG] shells '${shellId}' and '${donorId}' each take gas from the ` +
            `other at t=${state.time.toFixed(2)} s: neither's inlet temperature can be read ` +
            `before the other's gas profile is known. Two bundle shells exchanging gas both ` +
            `ways is not supported.`);
        }
        if (s === 0) publish(donorId);
      }
    }
    let TDraw: number[] | undefined;
    let lo = 0, hi = 0;
    for (const tube of tubesByShell.get(shellId)!) {
      const cfg = tube.otsg!;
      const share = cfg.gasShare ?? 1;
      const m = otsgGasMarch(state, shell, otsgZoneTemps(state, tube), cfg.heatArea, share);
      lo = m.lo; hi = m.hi;
      if (!TDraw) {
        TDraw = m.TDraw.map(T => T * share);
      } else {
        if (m.TDraw.length !== TDraw.length) {
          throw new Error(`[OTSG] shell '${shellId}': its bundles have different numbers of metal ` +
            `zones (${TDraw.length} and ${m.TDraw.length}), so their gas profiles cannot be mixed.`);
        }
        for (let k = 0; k < TDraw.length; k++) TDraw[k] += m.TDraw[k] * share;
      }
    }
    shell.shellGasProfile = { lo, hi, TDraw: TDraw! };
    status.set(shellId, 2);
  };
  for (const shellId of tubesByShell.keys()) {
    if ((status.get(shellId) ?? 0) === 0) publish(shellId);
  }
}

/**
 * What the shell-side film is made of: the gas AND the steam sharing the
 * shell with it, blended the way every other wall in the plant blends them
 * (vaporPropsFor). After a tube rupture the shell is helium with steam in it,
 * and a shell can be built holding steam alone.
 *
 * The bundle's shell side is a GAS model. A shell full of liquid has no gas
 * film to describe, and one with nothing in it has no fluid at all; neither
 * gets a made-up conductivity (this was k = 0.05, mu = 3e-5, cp = 2000 for
 * any shell without non-condensible gas, silently). A shell holding a pool
 * under its gas is still treated as gas over the whole bundle - boiling and
 * condensation on the outside of the tubes are not modelled yet.
 */
function shellGasProps(shell: FlowNode): VaporFluidProps {
  if (shell.fluid.phase === 'liquid') {
    throw new Error(`[OTSG] shell '${shell.id}' is full of liquid water ` +
      `(${shell.fluid.mass.toFixed(1)} kg in ${shell.volume.toFixed(2)} m3 at ` +
      `${(shell.fluid.temperature - 273.15).toFixed(0)} C). The once-through bundle models gas ` +
      `(or steam), or a liquid that is not water, on its shell side; water there is not supported.`);
  }
  const props = vaporPropsFor(shell);
  if (!(props.nSteam + props.nNcg > 0)) {
    throw new Error(`[OTSG] shell '${shell.id}' holds no gas and no steam, so there is nothing ` +
      `on the shell side of the tubes to exchange heat with.`);
  }
  return props;
}

/** Salt or metal round the tubes, with or without cover gas over it. */
const isLiquidShell = (shell: FlowNode): boolean => coolantOf(shell) !== WATER && shell.fluid.phase !== 'vapor';

/** J/kg-K of the shell's stream. */
const shellHeatPerDegree = (shell: FlowNode): number => isLiquidShell(shell)
  ? coolantOf(shell).liquidHeatPerDegree(shell.fluid.temperature) : shellGasProps(shell).cpMass;

/**
 * The film at tubes at `TWall` from `from` to `to` m up the shell. Salt or
 * metal wets them up to its level and its cover gas, standing, has the rest;
 * where the two heights are one (the nozzles give no axis) every stretch is as
 * wet as the shell is full.
 */
function shellFilmAt(shell: FlowNode, throughput: number, TWall: number, from: number, to: number): number {
  if (!isLiquidShell(shell)) return shellFilmCoefficient(shell, throughput, shellGasProps(shell), TWall);
  const full = liquidVolumeFraction(shell);
  const wet = full >= 1 || !(to > from) ? full
    : Math.max(0, Math.min(1, (levelOf(shell, full * shell.volume) - from) / (to - from)));
  return (wet > 0 ? wet * liquidShellFilm(shell, throughput, TWall) : 0)
    + (wet < 1 ? (1 - wet) * shellFilmCoefficient(shell, 0, shellGasProps(shell), TWall) : 0);
}

/**
 * shellFilmCoefficient for salt or metal: the same bank and the same sum of
 * forced and free convection, with the liquid's own properties. Across a bank
 * a metal goes by its own law (metalBankNusselt), and along the tubes both go
 * by the one for passages (forcedNusselt).
 */
function liquidShellFilm(shell: FlowNode, throughput: number, TWall: number): number {
  const bundle = shell.shellBundle;
  if (!bundle) throw new Error(`[OTSG] shell '${shell.id}' carries no bundle geometry (shellBundle).`);
  const { rho, mu, k, cp, Pr, beta } = liquidPropsFor(shell);
  const atWall = mu / coolantOf(shell).liquidViscosity(Math.max(coolantOf(shell).freezes, TWall));
  const buoyancy = Math.abs(beta * (TWall - shell.fluid.temperature));
  let forced: number, free: number;
  if (bundle.flow === 'cross') {
    const { l, Re, psi } = bankStream(bundle, throughput, mu);
    forced = isLiquidMetal(Pr)
      ? metalBankNusselt(throughput * bundle.tubeOD / (bundle.faceArea * (1 - 1 / bundle.pitchRatio) * mu) * Pr) * k / bundle.tubeOD
      : bankNusselt(Re, Pr, psi) * Math.pow(atWall, 0.11) * k / l;
    free = naturalConvectionCoeff(buoyancy, rho, mu, k, cp, l);
  } else {
    const D = shell.hydraulicDiameter;
    forced = forcedNusselt(throughput * D / (shell.flowArea * mu), Pr, atWall) * k / D;
    free = naturalConvectionCoeff(buoyancy, rho, mu, k, cp, shell.height!);
  }
  const clean = Math.cbrt(forced ** 3 + free ** 3);
  return bundle.fouling && clean > 0 ? 1 / (1 / clean + bundle.fouling) : clean;
}

/** A stream across a bank: the length it runs over each tube, and its Reynolds number on that. */
function bankStream(
  bundle: { tubeOD: number; pitchRatio: number; faceArea: number }, throughput: number, mu: number,
): { l: number; psi: number; Re: number } {
  const l = 0.5 * Math.PI * bundle.tubeOD, psi = 1 - Math.PI / (4 * bundle.pitchRatio);
  return { l, psi, Re: throughput * l / (bundle.faceArea * psi * mu) };
}

/** Gnielinski's in-line bank at equal pitches (shellFilmCoefficient). */
function bankNusselt(Re: number, Pr: number, psi: number): number {
  const prThird = Math.cbrt(Pr);
  const row = 0.3 + Math.hypot(0.664 * Math.sqrt(Re) * prThird, 0.037 * Math.pow(Re, 0.8) * prThird);
  return (1 + 0.7 * 0.7 / (Math.pow(psi, 1.5) * 1.7 * 1.7)) * row;
}

/**
 * Shell-side film coefficient (W/m2-K) between the shell mixture (gas plus
 * steam) and tubes at `TWall`, from how the shell fluid meets the tubes
 * (FlowNode.shellBundle).
 *
 * ACROSS a bank of tubes (a helical bundle) the forced film is Gnielinski's
 * tube-bundle method: every tube is a body the gas streams around over the
 * length l = pi d / 2, at the velocity between the tubes of its row,
 *
 *     Re = rho w l / (psi mu),   psi = 1 - pi / (4 S/d)   (w on the open face)
 *     Nu_row = 0.3 + sqrt(Nu_lam^2 + Nu_turb^2)
 *     Nu_lam = 0.664 Re^(1/2) Pr^(1/3),   Nu_turb = 0.037 Re^0.8 Pr^(1/3)
 *
 * raised by the in-line arrangement factor 1 + 0.7 (b/a - 0.3) /
 * (psi^1.5 (b/a + 0.7)^2), with b/a = 1 for the equal pitches the bank is
 * built with. One expression from creeping flow to fully turbulent - nothing
 * switches. The turbulent term is the Colburn flat-plate form rather than
 * Gnielinski's own: his carries a factor 1 + 2.443 Re^-0.1 (Pr^(2/3) - 1)
 * underneath, which for a gas (Pr < 1) passes through zero near Re = 0.005 -
 * a pole every stagnating loop would cross. Where the bundle runs the two
 * agree within a few percent.
 *
 * ALONG straight or U tubes the forced film is Dittus-Boelter on the shell's
 * own hydraulic diameter, which is the flow that correlation describes.
 *
 * Either way the gas a stopped loop leaves around the tubes still moves, by
 * buoyancy: free convection off the tube (Churchill-Chu, on the same streamed
 * length for a tube lying across the shell, on the bundle height for one
 * standing in it), driven by the gas-to-wall temperature difference and
 * combined with the forced film as (h_f^3 + h_n^3)^(1/3) - the usual rule for
 * forced and free convection acting together, and the reason no floor is
 * needed under the forced value.
 *
 * This replaced Dittus-Boelter for every bundle, on a hard-coded 19 mm
 * diameter and the whole shell cross-section, floored at 60 W/m2-K. A pipe
 * correlation on a tube bank read a third of the film a helical HTGR boiler
 * has (about 350 W/m2-K against 1600), and since helium's film is the
 * controlling resistance the Xe-100 bundle could carry only 160 of its
 * 200 MW.
 */
export function shellFilmCoefficient(
  shell: FlowNode, throughput: number, props: VaporFluidProps, TWall: number,
): number {
  const bundle = shell.shellBundle;
  if (!bundle) {
    throw new Error(`[OTSG] shell '${shell.id}' carries no bundle geometry (shellBundle), so ` +
      `there is nothing to compute its shell-side film from. A state saved before the ` +
      `tube-bank film model has none - rebuild the plant from its design.`);
  }
  const { k, mu, Pr, rho_g: rho, cpMass } = props;
  const TGas = shell.fluid.temperature;
  // Ideal gas at fixed composition: drho/rho = dT/T, at the film temperature
  const buoyancy = (TWall - TGas) / (0.5 * (TWall + TGas));
  let hForced: number, hFree: number;
  if (bundle.flow === 'cross') {
    const { l, Re, psi } = bankStream(bundle, throughput, mu);
    hForced = bankNusselt(Re, Pr, psi) * k / l;
    hFree = naturalConvectionCoeff(buoyancy, rho, mu, k, cpMass, l);
  } else {
    const D = shell.hydraulicDiameter;
    const Re = throughput * D / (shell.flowArea * mu);
    hForced = 0.023 * Math.pow(Re, 0.8) * Math.pow(Pr, 0.4) * k / D;
    if (!(shell.height !== undefined && shell.height > 0)) {
      throw new Error(`[OTSG] shell '${shell.id}' has no height, so free convection along its ` +
        `tubes has no length to develop over.`);
    }
    hFree = naturalConvectionCoeff(buoyancy, rho, mu, k, cpMass, shell.height);
  }
  const clean = Math.cbrt(hForced * hForced * hForced + hFree * hFree * hFree);
  // Fouling is a resistance IN SERIES with the film, not a change to it: a
  // deposit on the tube does not alter how the gas moves, it adds a layer the
  // heat has to cross afterwards. So it composes as 1/(1/h + R_f) and cannot
  // raise the coefficient, whatever is passed.
  //
  // WHY A BOILER WANTS ONE. A rated duty is quoted for a FOULED exchanger near
  // the end of its life, because that is the condition the plant still has to
  // make power in; a clean one transfers more, so a clean model compared
  // against a datasheet overperforms it rather than matching it.
  //
  // Absent (undefined) means clean, so every preset that does not ask for
  // fouling behaves exactly as before.
  const Rf = bundle.fouling;
  if (!(Rf !== undefined && Rf > 0) || !(clean > 0)) return clean;
  return 1 / (1 / clean + Rf);
}

/** shellFilmCoefficient at the shell's present flow (W/m2-K). */
export function otsgGasFilmCoefficient(
  shell: FlowNode, state: SimulationState, TWall: number,
  props?: VaporFluidProps,
): number {
  const throughput = otsgShellThroughput(shell, state);
  return props ? shellFilmCoefficient(shell, throughput, props, TWall) : shellFilmAt(shell, throughput, TWall, 0, 0);
}

/** Gas capacity rate mdot*cp through the shell (W/K). */
export function otsgGasMcp(shell: FlowNode, state: SimulationState): number {
  return otsgShellThroughput(shell, state) * shellHeatPerDegree(shell);
}

function otsgShellThroughput(shell: FlowNode, state: SimulationState): number {
  let throughput = 0;
  for (const st of nodeStreams(state, shell.id)) throughput += Math.abs(st.w);
  return throughput / 2; // in + out both counted
}

/** What a solved partition publishes on its node for everything that draws
 *  from the tube: the states at its ends, where its section boundaries sit,
 *  and the axial profile a nozzle part-way up reads. */
/** The tube's integrated partition state, as the closure takes it. */
function otsgLedger(cfg: NonNullable<FlowNode['otsg']>): OtsgSlug {
  return { m1: cfg.m1, U1: cfg.U1, uFRef: cfg.uFRef, steamExcess: cfg.steamExcess, PRef: cfg.PRef, dry: cfg.dry };
}

function publishedEval(ev: OtsgEval, dPdm: number): NonNullable<NonNullable<FlowNode['otsg']>['lastEval']> {
  return {
    P: ev.P,
    dPdm,
    hSteamOut: ev.hSteamOut,
    hLiquidOut: ev.sections[0].hBar,
    vSteamOut: ev.vSteamOut,
    vLiquidOut: ev.sections[0].vBar,
    TSat: ev.sat.T,
    T3: ev.sections[2].T,
    TSteamOut: ev.TSteamOut,
    lengthFracs: [ev.sections[0].lengthFrac, ev.sections[1].lengthFrac, ev.sections[2].lengthFrac],
    profile: otsgAxialProfile(ev),
  };
}

/**
 * The one-stop sectioned evaluation of a bundle: water's own state, flows
 * classified by carried phase, wall pin from its own metal, partition from
 * the totals. EVERY consumer - the rate operator, sensors, checks, probes -
 * goes through here, because a diagnostic that re-derives any of these
 * ingredients differently will quietly disagree with the physics (the
 * section display once read far healthier than the operator by using the
 * feed-energy ceiling instead of the classified feed).
 */
export function evaluateOtsgSections(
  state: SimulationState, id: string, node: FlowNode,
  /** `exact` solves the partition rather than riding its tangent; `tangent:
   *  false` leaves the new tangent out, for a state nobody will ride from. */
  opts?: { exact?: boolean; tangent?: boolean },
): { ev: OtsgEval; flows: OtsgFlows; water: { pressure: number; energy: number; gasPressure: number }; exact: boolean } {
  const cfg = node.otsg;
  if (!cfg) {
    throw new Error(`[OTSG] node '${id}' has no otsg state - it is not a ` +
      `moving-boundary boiler tube node.`);
  }
  const water = tubeWaterState(node);
  // Warm start the pressure solve from the partition's own last PUBLISHED
  // pressure. Not from node.fluid.pressure: inside a constraint pass the fluid
  // operator has just overwritten that with the uniform read of the whole tube
  // (75 bar on an Xe-100 bundle standing at 165), and the search then tried 18
  // pressures where it needs 4 - and the flows below were classified against
  // the saturation at 75 bar. The very first evaluation starts from the
  // uniform read, which is all there is at t=0; so does an empty tube, which
  // has no partition and answers with whatever it is given here.
  const PStart = cfg.lastEval && node.fluid.mass > 0
    ? cfg.lastEval.P
    : Math.max(800, node.fluid.pressure - water.gasPressure);
  // A tube whose partition has never been published has nothing for its
  // nozzles to be read off - which section stands at each one is the
  // partition's answer, and classifying the flows needs it. That is the
  // state a freshly built plant is in for its very first evaluation (the
  // solver's opening pass runs before any constraint has), and it used to be
  // survivable only when nothing was flowing yet: a rig that starts with its
  // lines already moving died there, pricing a draw off a profile that did
  // not exist. Publish it now, from the totals and the metal alone. Flows
  // enter the partition only through the superheat pin's draw, so this is
  // the partition of the same tube with its nozzles shut, and the ordinary
  // evaluation below then refines it with the flows it lets us classify.
  if (!cfg.lastEval && node.fluid.mass > 0) {
    const ev0 = evaluateOtsgPartition(
      node.fluid.mass, water.energy,
      otsgLedger(cfg),
      { tubeVolume: node.volume, tubeLength: 1, heatArea: cfg.heatArea },
      { zoneTemps: otsgZoneTemps(state, node), hA3Full: pinSteamFilmConductance(node), WSteam: 0,
        hA1Full: pinLiquidFilmConductance(node) },
      PStart);
    cfg.lastEval = publishedEval(ev0, 0);
  }
  const flows = classifyOtsgFlows(state, id, node, PStart);
  // The partition costs a pressure solve with property calls inside; the
  // constraint, the rate operator and any sensors all want it on the SAME
  // stage state, so the constraint leaves its solution behind keyed on the
  // exact inputs. A consumer whose state has moved re-solves - or, within a
  // small band of the last anchored solve, rides its tangent (see
  // types.ts partitionLin): internal RK stages sit within fractions of a
  // percent of their step's anchor, and re-solving the partition exactly on
  // each was ~95% of the simulation's property traffic.
  const c = cfg.partitionCache;
  if (c && c.forMass === node.fluid.mass && c.forEnergy === water.energy && c.forM1 === cfg.m1 &&
      c.forU1 === cfg.U1 && c.forUFRef === cfg.uFRef && c.forSteamExcess === cfg.steamExcess && (c.exact || !opts?.exact)) {
    return { ev: c.ev as OtsgEval, flows, water, exact: c.exact };
  }
  // Diagnostics, tests and once-per-step consumers ask for exact: the
  // tangent's frozen sections are anchored up to ~0.4% of mass away, which
  // is fine for stage rates and fatal for invariants checked at 1e-6.
  const lin = opts?.exact ? undefined : cfg.partitionLin;
  if (lin) {
    const dm = node.fluid.mass - lin.m;
    const dU = water.energy - lin.U;
    const BAND = 0.004;
    // The slug is a (ledger, reference) pair that the partition re-bases
    // whenever it solves exactly, and the anchor object is SHARED by every
    // clone of a state - so neither side's raw ledger is a stable thing to
    // compare. Compare what is invariant under re-basing: this state's slug
    // reconciled to the ANCHOR's pressure, against the anchor's own slug.
    // (Uncapped reconciliation: this decides a band, not the physics.)
    const evA = lin.ev as OtsgEval;
    const satA = saturationAtP(lin.P);
    const here = reconcileSlug(Math.min(cfg.m1, node.fluid.mass),
      cfg.m1 > 0 ? cfg.U1 * Math.min(1, node.fluid.mass / cfg.m1) : 0,
      cfg.uFRef ?? NaN, satA.u_f, node.fluid.mass);
    const dm1 = here.m1 - evA.sections[0].mass;
    const U1A = evA.sections[0].mass * (evA.sections[0].hBar - lin.P * evA.sections[0].vBar);
    const dU1 = here.U1 - U1A;
    // The steam excess is compared the same way, restated at the anchor's
    // pressure. (An anchor whose steam floated off its pin has none.)
    const dExcess = steamExcessAt(lin.P, node.fluid.mass, water.energy, otsgLedger(cfg), evA.u3 - satA.u_g)
      - (evA.steamExcess ?? 0);
    const P = lin.P + lin.dPdm * dm + lin.dPdU * dU + lin.dPdm1 * dm1 + lin.dPdU1 * dU1 + lin.dPdExcess * dExcess;
    // The state bands above bound how stale the anchor's SECTIONS are; this
    // one bounds the linearization itself, in the only variable the tangent
    // predicts. It matters because the tube's pressure is not equally
    // sensitive everywhere: on a nearly water-solid tube the leftovers are a
    // difference of two large integrated numbers and dP/dU1 is enormous, so
    // a slug-energy move well inside its own band can imply tens of bar.
    // Measured on a circulator trip once the slug carried its own energy:
    // without this gate the linearized pressure failed the solver's own
    // 20%-per-step sanity check 943 times and the run paid 1714 rejections;
    // with it, 634 and none from the tube. Where the tangent is this stiff
    // the correct price is an exact solve, which is what falling through to
    // one below does.
    if (Math.abs(dm) < BAND * lin.m && Math.abs(dU) < BAND * Math.abs(lin.U) &&
        Math.abs(dm1) < BAND * Math.max(evA.sections[0].mass, 0.02 * lin.m) &&
        Math.abs(dU1) < BAND * Math.max(U1A, 0.02 * Math.abs(lin.U)) &&
        Math.abs(dExcess) < BAND * lin.m &&
        Math.abs(P - lin.P) < BAND * lin.P) {
      const ev: OtsgEval = { ...evA, P, steamExcess: (evA.steamExcess ?? 0) + dExcess };
      cfg.partitionCache = { forMass: node.fluid.mass, forEnergy: water.energy, forM1: cfg.m1, forU1: cfg.U1, forUFRef: cfg.uFRef, forSteamExcess: cfg.steamExcess, ev, exact: false };
      return { ev, flows, water, exact: false };
    }
  }
  const ev = evaluateOtsgPartition(
    node.fluid.mass, water.energy,
    otsgLedger(cfg),
    { tubeVolume: node.volume, tubeLength: 1, heatArea: cfg.heatArea },
    otsgWallPin(state, node, flows),
    PStart, opts?.tangent === false ? undefined : { hFeed: flows.hFeed },
  );
  // Anchor the tangent from the closure's own implicit-function derivatives
  // (OtsgEval.tangent): residual evaluations at the solved pressure, not
  // three more root finds. Absent at a regime edge - every state in that
  // neighborhood then pays for its own exact solve, the correct price there.
  cfg.partitionLin = ev.tangent
    ? { m: node.fluid.mass, U: water.energy, m1: cfg.m1, U1: cfg.U1, uFRef: cfg.uFRef, P: ev.P,
        dPdm: ev.tangent.dPdm, dPdU: ev.tangent.dPdU, dPdm1: ev.tangent.dPdm1,
        dPdU1: ev.tangent.dPdU1, dPdExcess: ev.tangent.dPdExcess, ev }
    : undefined;
  cfg.partitionCache = { forMass: node.fluid.mass, forEnergy: water.energy, forM1: cfg.m1, forU1: cfg.U1, forUFRef: cfg.uFRef, forSteamExcess: cfg.steamExcess, ev, exact: true };
  return { ev, flows, water, exact: true };
}

/**
 * Wall-to-water duty for each section (W into the water). Exported so a probe
 * can ask what the operator is actually doing to a bundle without
 * re-deriving it - a re-derivation that drifts is how the section display
 * came to read far healthier than the physics.
 *
 * ONE FILM per single-phase section (forced composed with still - see the
 * block comment above otsgSteamFilmConductance), referred to the fluid each
 * part of it actually touches:
 *
 *     Q_k = transit_k  -  hA_still_k * (T_section - mean_k(T_march_k))
 *           \_______/     \_________________________________________/
 *           the stream            the standing inventory
 *
 *  - THE STREAM. transit_k is the march (marchLiquidStreams /
 *    marchSteamStreams) run through the WHOLE combined film - the same march
 *    whose profile the partition fits its section to, so the duty and the
 *    shape describe one stream. Its conductance is the film's, capacity-limited
 *    by the stream's own enthalpy rise: that limit, and nothing else, is what
 *    the old transit/standing pair's split is for. Written as a conductance it
 *    is hA_k (T_wall_k - T_march_k), where T_march_k = T_wall_k - transit_k/hA_k
 *    is the march's own implied mean fluid temperature in cell k.
 *  - THE INVENTORY. What the stream does not replace is reached by conduction
 *    across the bore, hA_still, and that part answers to the section's own
 *    integrated state rather than to the march. The difference between the two
 *    - the SHIFT - is zero in steady flow (the state's energy is integrated
 *    from this very duty), and in the standing limit it is the whole
 *    wall-to-inventory difference while every transit term is zero, which is
 *    how a bottled boiler still exchanges.
 *
 * WHY THE STILL CONDUCTANCE AND NOT THE WHOLE FILM carries the shift: the
 * forced film only exists because the stream is moving past the wall, so the
 * fluid IT touches is the stream, whose temperature the march already has.
 * Referring the whole film to the state instead was tried and measured: at a
 * large economizer's film conductance, the few kelvin by which a lumped
 * section's mean and its march's mean can legitimately differ is tens of MW of
 * duty, the economizer ran away to 67% of the tube and the tube's pressure left
 * 210 bar at 198 s. The still film keeps the state-referred conductance at the
 * conduction floor (0.15 MW/K here, under 1% of the film), where it decides a
 * stagnant bundle's equilibration and nothing else.
 *
 * WHAT BOUNDS A STAGNANT BUNDLE is then not a limiter: the inventory has finite
 * heat capacity, so the duty moves the section's own energy, the state's mean
 * closes on the wall, and the shift - the whole driving difference in that
 * limit - dies with it.
 *
 * The flat H_TUBE_NATURAL branch that used to sit in PARALLEL with the transit
 * branch over the same area is gone; its history is in the block comment above
 * otsgSteamFilmConductance.
 */
export function otsgWaterSideDuties(
  ev: OtsgEval, flows: OtsgFlows, zoneTemps: readonly number[], heatArea: number,
  /** W/K - the superheat section's steam-film conductance, and the share of it
   *  the STILL tube carries (`still`, the part referred to the section's own
   *  inventory - see the header). Callers that hold the bundle's node pass
   *  otsgSteamFilmConductance(node, ev, W), which is the real film; the default
   *  is the old flat constant with no still share, kept so the pure callers
   *  (unit tests, probes) still work without a node. */
  hA3: { full: number; still: number } = { full: H_TUBE_STEAM * heatArea, still: 0 },
  /** W/K - the economizer's liquid-film conductance and its still share.
   *  Callers that hold the bundle's node pass otsgLiquidFilmConductance(node,
   *  ev, W); the default is the old flat constant exactly as hA3's is. */
  hA1: SinglePhaseFilm = { full: H_TUBE_LIQUID * heatArea, still: 0 },
  /** W/m2-K as a function of the wall-to-saturation difference - the wet-wall
   *  film (otsgBoilingFilm). Boiling above saturation, two-phase convection
   *  plus condensation below, so it serves both sides of the crossing the way
   *  the flat constant did. Defaults to that constant for the pure callers. */
  hWet: (dTWall: number) => number = () => H_TUBE_BOILING,
): { Q1: number; Q2: number; Q3: number; TFeedIn: number; zoneQ: number[]; zoneQ2: number[]; zoneQ3: number[] } {
  const N = zoneTemps.length;
  const ov = otsgZoneOverlaps(
    [ev.sections[0].lengthFrac, ev.sections[1].lengthFrac, ev.sections[2].lengthFrac], N);
  const zoneQ = new Array<number>(N).fill(0);
  // The boiling section's share of each zone's duty - the part
  // applyStiffOtsgWallExchange can take out of the stages
  const zoneQ2 = new Array<number>(N).fill(0);
  const zoneQ3 = new Array<number>(N).fill(0);
  // A transiting stream marches through the zones its section covers, in
  // the water's flow direction, approaching each zone's wall across that
  // piece (a piece has one metal temperature, so the isothermal form is
  // exact for it - the wall's ramp along the section is the zones' own
  // temperatures now).
  //
  // Section 1: the economizer's stream, whichever way it runs - the SAME march
  // (marchLiquidStreams) whose profile the partition fits its shape to, so the
  // duty and the shape describe one stream - plus what the still tube gives
  // the inventory the stream is not replacing, which is what carries a STANDING
  // economizer (see the header).
  const TFeedIn = flows.WFeed > 0 ? tempOfSubcooledU(liquidEnergyOfH(flows.HFeed / flows.WFeed, ev.P), ev.P) : ev.sections[0].T;
  let Q1 = 0;
  {
    const { transit } = marchLiquidStreams(zoneTemps, ov.map(o => o[0]),
      hA1.full, flows.slugNozzles, ev.sections[0].T, ev.sat.T, ev.P);
    const hA = new Array<number>(N).fill(0);
    let hASum = 0, marchSum = 0;
    for (let k = 0; k < N; k++) {
      if (!(ov[k][0] > 0)) continue;
      hA[k] = hA1.full * ov[k][0];
      if (!(hA[k] > 0)) continue;
      hASum += hA[k];
      // hA_k * T_march_k, the march's own implied mean fluid temperature in
      // this cell - weighted by conductance, which IS by area here
      marchSum += hA[k] * zoneTemps[k] - transit[k];
    }
    // The section's state against the march's mean. Zero in steady flow; the
    // whole wall-to-inventory difference where nothing flows.
    const shift = hASum > 0 ? ev.sections[0].T - marchSum / hASum : 0;
    for (let k = 0; k < N; k++) {
      if (!(hA[k] > 0)) continue;
      // Metal above saturation boils the water against it as well. That heat
      // answers to the metal and to T_sat, not to the stream, so a standing
      // economizer gets it whole. (The march does not see it: the stream it
      // warms is priced a little cold where the wall boils, which over-reads
      // the convective part there - the small one.)
      const dTSat = zoneTemps[k] - ev.sat.T;
      const boiled = hA1.nucleate && dTSat > 0
        ? hA1.nucleate(dTSat) * heatArea * ov[k][0] * dTSat : 0;
      const q = transit[k] - hA1.still * ov[k][0] * shift + boiled;
      zoneQ[k] += q;
      Q1 += q;
    }
  }
  // Section 2: the wet wall at T_sat - a large film coefficient, pure
  // standing form (the boiling water is isothermal, so there is no stream to
  // march).
  //
  // The SAME film, run backwards, on any metal under the STEAM section that
  // is colder than saturation: steam condenses on it, the film's face is at
  // saturation whatever the steam beyond it is doing (marchSteamStreams
  // stops the stream's sensible cooling there), and the heat crossing the
  // film is the condensing duty. It belongs to the two-phase duty, not the
  // steam's: it answers to T_sat - so to the tube's pressure - exactly as
  // the boiling film does, the condensate joins the boiling section through
  // the node's totals, and a section boundary sweeping over cold metal sees
  // one coefficient on both sides of it. It is zero at T_metal = T_sat, so
  // it comes in with no step. (Cold metal under steam used to take only the
  // dry steam film's 1.2 kW/m2K against the stream's own falling
  // temperature; a wet wall takes several times that, against saturation -
  // Nusselt's ~4 kW/m2-K at 165 bar, where this used to assert the
  // flow-boiling 25. See otsgBoilingFilm.)
  let Q2 = 0;
  for (let k = 0; k < N; k++) {
    const dT = zoneTemps[k] - ev.sat.T;
    const q = hWet(dT) * heatArea * (ov[k][1] + (dT < 0 ? ov[k][2] : 0)) * dT;
    zoneQ[k] += q;
    zoneQ2[k] += q;
    Q2 += q;
  }
  // Section 3: steam heated toward its own wall - which the boiling section
  // can no longer clamp - entering at saturation from the boiling boundary,
  // or at its own temperature through whichever nozzle it is coming in by.
  // The transit branch is the partition's own march on the partition's own
  // isobar with the partition's own nozzles (marchSteamStreams): the heat
  // each zone gives the stream is the enthalpy the stream gains crossing it,
  // so the steam offered at the outlet is the steam heated here.
  let Q3 = 0;
  if (ev.sections[2].lengthFrac > 0) {
    if (!ev.steamIsobar) {
      throw new Error(`[OTSG] a superheat section ${(100 * ev.sections[2].lengthFrac).toFixed(1)}% of ` +
        `the tube long (regime '${ev.regime}') came without its steam isobar - the wall duty ` +
        `has no property surface to price the stream on.`);
    }
    const { transit } = marchSteamStreams(ev.steamIsobar, ev.sat, zoneTemps, ov.map(o => o[2]),
      hA3.full, flows.steamNozzles);
    // The same one-film form as the economizer above, against the surface the
    // steam touches: the metal, or the condensate film's face on metal below
    // saturation (the stream march reads the same surface - marchSteamStreams
    // - so the two agree about what the steam is looking at).
    const hA = new Array<number>(N).fill(0);
    let hASum = 0, marchSum = 0;
    for (let k = 0; k < N; k++) {
      if (!(ov[k][2] > 0)) continue;
      hA[k] = hA3.full * ov[k][2];
      if (!(hA[k] > 0)) continue;
      const TSurface = zoneTemps[k] > ev.sat.T ? zoneTemps[k] : ev.sat.T;
      hASum += hA[k];
      marchSum += hA[k] * TSurface - transit[k];
    }
    const shift = hASum > 0 ? ev.sections[2].T - marchSum / hASum : 0;
    for (let k = 0; k < N; k++) {
      if (!(hA[k] > 0)) continue;
      const q = transit[k] - hA3.still * ov[k][2] * shift;
      zoneQ[k] += q;
      zoneQ3[k] += q;
      Q3 += q;
    }
  }
  return { Q1, Q2, Q3, TFeedIn, zoneQ, zoneQ2, zoneQ3 };
}

/**
 * The wall exchange of a tube whose water answers it faster than the step:
 * the OTSG counterpart of the stiff wall-fluid pairs (stiff-convection.ts), in two halves -
 * stampStiffOtsgTubes before the first stage, completeStiffOtsgTubes right
 * after it.
 *
 * Two arms, by which side of the seam (steam at the wall pin) the tube is on:
 *
 *  - Pinned arm (a boiling section present): the variable that answers is
 *    Q2. The partition gives the boiling section from the energy - at fixed
 *    pressure dm2/dU = -1/(u3 - u2), so adding dU* = m2 (u3 - u2) closes it -
 *    and the wet-wall film is tens of kW/m2K (otsgBoilingFilm - a small
 *    multiple of the flat 25 this used to say), so Q2 falls as the water's
 *    energy rises at
 *    k = -dQ2/dU. Two routes: the section's own length (k >= Q2 / dU*), and
 *    the pressure, because boiling packs steam into the tube and raises
 *    T_sat under the whole film. On a dried-out tube blowing down (a sliver
 *    of grams that expansion keeps re-creating) the first is ~4 ms at 1 bar,
 *    ~0.4 ms at condenser vacuum; on a healthy flowing evaporator the second
 *    is ~20 ms (52 /s measured on the steady xe100). Q3, priced at the pin,
 *    does not depend on the water's energy (to the pin's theta ~ 1), so it
 *    stays constant over the step.
 *  - Free arm (no boiling section, steam off the pin): the variable is Q3,
 *    pulling grams of steam toward its wall across the whole bundle
 *    (k = hA3 / (m3 cv) ~ 2 ms at 0.6 kg).
 *  k is measured from the partition itself by a small energy probe (one more
 *  solve; the free arm probes closer in if the first probe already reaches
 *  the seam, where the slope is the other arm's).
 *
 * Stepped explicitly those time constants became the plant's step (the
 * xe100-dlofc crawl past ~7200 s, scripts/probe-step-limiter.ts). Where
 * k*dt > 1 - the resolution boundary, the same criterion as the convection
 * pairs - the tube is stamped: the rate operator leaves the stiff duty
 * (Q2 + Q3) out of its evaluation and adds instead a CONSTANT duty per zone
 * that integrates the stiff variable exactly over the step. Constant across
 * the stages, it integrates to exactly duty * dt in the 5th-order solution,
 * cancels out of the embedded error estimate (the E weights sum to zero),
 * and is booked in the step's rates (the pressure solver's measured heat
 * source sees it).
 *
 * The integral is of the whole tube's linearized energy balance, not the wall
 * term alone. With q the stiff duty and R everything else the tube's energy
 * receives (feed, steam out, Q1, and in the pinned arm the constant Q3 -
 * read from the first stage's rates, which are evaluated with the stiff duty
 * left out; completeStiffOtsgTubes), the free arm takes q' = -k (q + R), so
 *   q(t) = (q0 + R) e^{-kt} - R,   integral = (q0 + R)(1 - e^{-k dt})/k - R dt.
 * Leaving R out relaxes q toward zero - the fixed point of a sealed tube -
 * and on a flowing evaporator that under-booked the boiling by two thirds at
 * a 55 ms step (feed and steam out hold q at -R in steady state, which this
 * form returns exactly: q0 = -R gives q0 dt). The pinned arm solves the same
 * balance against the duty at the END of the step instead of one tangent at
 * its start, because boiling is not linear in the tube's energy and does not
 * answer mass and energy alike: see pinnedArmIntegral, which is this formula
 * wherever the duty is linear.
 *
 * Zones: in both arms each zone's duty is H a_z (T_z - T_fluid) with ONE
 * fluid temperature for all of them (T_sat under the boiling section, T3
 * under free steam). A change of that temperature reaches the zones by
 * conductance; the differences between them - heat carried from metal above
 * the fluid's temperature to metal below it - belong to each zone's own
 * metal. On the pinned arm that relaxes over the step too (pinnedZoneDuties);
 * under free steam, whose film moves the metal at under 0.5 /s, it is held.
 * NEVER share by scaling each zone's duty by integral/(q0 dt). On the free
 * arm that suppressed the mixing and drove the feed-end metal 11 K colder in
 * 120 s. On the pinned arm it is unbounded: a boiling section lying over
 * metal both hotter and colder than saturation (a tripped bundle whose
 * section has slid over the cold feed end) has a q0 that is the small
 * difference of megawatts, and the ratio multiplied every zone's duty by it -
 * 679 W against a 4.6 MW mean threw the zones 80 GW apart and left metal
 * below absolute zero in one accepted step.
 *
 * The metal gives up exactly what the water receives. Where k*dt <= 1, or
 * the tube is flooded (no seam), the stages are the better integrator and
 * nothing changes. Returns the number of tubes stamped.
 */
export function stampStiffOtsgTubes(state: SimulationState, dt: number): number {
  let n = 0;
  for (const [id, node] of state.flowNodes) {
    const cfg = node.otsg;
    if (!cfg) continue;
    cfg.wallImplicit = undefined;
    if (node.isBoundary || !(node.fluid.mass > 0)) continue;
    const { ev } = evaluateOtsgSections(state, id, node, { exact: true });
    if (ev.regime !== 'superheat' && ev.regime !== 'dryout') continue;
    const [, s2, s3] = ev.sections;
    if (!(s3.mass > 0)) continue;
    const zoneT = otsgMetalZones(state, node).map(z => z.temperature);
    const d = stiffWallDuties(state, id, node).d;
    if (s2.mass > 0) {
      const w = pinnedWallStamp(state, id, node);
      if (!w || !(w.k * dt > 1)) continue;
      cfg.wallImplicit = w;
    } else {
      if (d.Q3 === 0) continue;
      // Probe toward where Q3 is heading, a thousandth of the tube's energy;
      // closer in if that already reaches the seam
      let k = NaN;
      for (const frac of [1e-3, 1e-5]) {
        const dU = frac * Math.abs(node.fluid.internalEnergy) * Math.sign(d.Q3);
        const probe: FlowNode = {
          ...node,
          fluid: { ...node.fluid, internalEnergy: node.fluid.internalEnergy + dU },
          otsg: { ...cfg, partitionCache: undefined, partitionLin: undefined },
        };
        const moved = stiffWallDuties(state, id, probe);
        if (moved.ev.sections[1].mass > 0) continue;
        k = -(moved.d.Q3 - d.Q3) / dU;
        break;
      }
      if (!(k * dt > 1)) continue;
      const N = zoneT.length;
      const ov = otsgZoneOverlaps(
        [ev.sections[0].lengthFrac, ev.sections[1].lengthFrac, ev.sections[2].lengthFrac], N);
      const L3 = ov.reduce((a, o) => a + o[2], 0);
      if (!(L3 > 0)) continue;
      cfg.wallImplicit = {
        arm: 'free', k, q0: d.Q3, zoneQ2: d.zoneQ2, zoneQ3: d.zoneQ3,
        share: ov.map(o => o[2] / L3),
      };
    }
    n++;
  }
  return n;
}

/**
 * The pinned arm's stamp for a tube as it stands, whatever the step: its
 * duties, how fast the boiling duty answers the tube's energy (k), and how the
 * zones share it. Null for a tube with no boiling section between an
 * economizer and pinned steam.
 */
function pinnedWallStamp(state: SimulationState, id: string, node: FlowNode): StiffWallStamp | null {
  const cfg = node.otsg!;
  const { ev, flows } = evaluateOtsgSections(state, id, node, { exact: true });
  if (ev.regime !== 'superheat' && ev.regime !== 'dryout') return null;
  const [, s2, s3] = ev.sections;
  if (!(s2.mass > 0 && s3.mass > 0)) return null;
  // On the films the rate operator uses: q0/zoneQ2/zoneQ3 are applied as the
  // step's constant duties. This once left the two single-phase films to
  // otsgWaterSideDuties' flat defaults, so a tube lost 15 of its 37 MW of
  // superheat on every step long enough to be stamped and got it back on every
  // step that was not - an Xe-100 at 565 C steam rang on that by 1-2 bar.
  const { d } = stiffWallDuties(state, id, node);
  const u2 = s2.hBar - ev.P * s2.vBar;
  const u3 = s3.hBar - ev.P * s3.vBar;
  const closeSection = s2.mass * (u3 - u2);
  if (!(closeSection > 0)) return null;
  // The probe stays inside the boiling section so the slope is this arm's
  const dU = Math.min(0.5 * closeSection, 1e-4 * Math.abs(node.fluid.internalEnergy));
  const moved = stiffWallDuties(state, id, {
    ...node,
    fluid: { ...node.fluid, internalEnergy: node.fluid.internalEnergy + dU },
    otsg: { ...cfg, partitionCache: undefined, partitionLin: undefined },
  });
  // Whichever way the heat goes: a section over metal a little colder than
  // saturation condenses through the same film. Left to the stages, a
  // blacked-out Xe-100 tube, which hovers about zero, lost every step over 3 s
  // that began on the condensing side.
  const k = Math.max(d.Q2 / closeSection, -(moved.d.Q2 - d.Q2) / dU);
  if (!(k > 0)) return null;
  // Each zone's boiling conductance, W/K: how its duty answers its own metal,
  // with the sections where they are
  const T = otsgMetalZones(state, node).map(z => z.temperature);
  const dT = 1e-3;
  const warmer = otsgWaterSideDuties(ev, flows, T.map(t => t + dT), cfg.heatArea,
    otsgSteamFilmConductance(node, ev, flows.WSteamOut),
    otsgLiquidFilmConductance(node, ev, flows.WFeed),
    otsgBoilingFilm(node, ev, flows));
  const share = warmer.zoneQ2.map((q, j) => (q - d.zoneQ2[j]) / dT);
  if (!(share.reduce((a, g) => a + g, 0) > 0)) return null;
  return { arm: 'pinned', k, q0: d.Q2, zoneQ2: d.zoneQ2, zoneQ3: d.zoneQ3, share };
}

/**
 * The boiling duty's integral over the step (J), for a tube on the pinned arm.
 *
 * E = dt [ (1 - th) q0 + th Q2(state at the END of the step) ]
 *
 * with th = 1/(1 - e^-z) - 1/z, z = k dt: the exponentially fitted implicit
 * step. Where the duty is linear in the tube's state it is the exponential
 * integral exactly (th runs from the trapezoid's 1/2 at small z to backward
 * Euler's 1 at large z), and the end state is the whole tube's - moved along
 * everything k0 is doing to it (mass, energy, the economizer's ledger, the
 * metal) plus E itself, taken out of the metal. Two things the closed form
 * this replaces could not carry:
 *
 *  - THE DUTY IS NOT LINEAR. Its slope is set by where the top of the boiling
 *    section stands: over metal a few kelvin above saturation the front can
 *    slide a long way for a megawatt, and one metal zone further on (60 K
 *    hotter on an Xe-100 at 565 C steam) it cannot. The measured k runs from
 *    23 to 260 /s across a zone edge. One tangent at the start books boiling
 *    the tube does not have at the end.
 *  - MASS LEAVES WITH THE ENERGY. Steam drawn off takes its enthalpy and its
 *    volume; the same joules taken from a tube that keeps its mass drop the
 *    pressure, and so raise the boiling, several times as much. Counting only
 *    the energy was exact while feed and steam balanced and over-answered
 *    every movement of the steam draw.
 *
 * Together they kept an Xe-100 at 565 C steam wandering by 0.7 bar at 100 ms
 * steps, with a quarter of them rejected, on a state whose own equations
 * (steps of 3-20 ms) sit still.
 *
 * Q2 falls as E rises, so the residual crosses once: a safeguarded secant,
 * started from the closed form's answer. Boiling that runs out inside the
 * step needs no case of its own - Q2 of a closed section is what the metal
 * colder than saturation condenses, usually zero.
 */
function pinnedArmIntegral(
  id: string, w: StiffWallStamp, dt: number, R: number, boilingAtEnd: (E: number) => number,
): number {
  const { k, q0 } = w;
  const z = k * dt;
  const th = 1 / (1 - Math.exp(-z)) - 1 / z;
  const g = (E: number): number => dt * ((1 - th) * q0 + th * boilingAtEnd(E)) - E;
  // To a part in 1e4 of what the zones exchange - not of their sum, which can
  // be the small difference of megawatts. Tight because the tube is: what is
  // left goes into the pressure at a third of a pascal per joule, 0.005 bar
  // from 34 MW over 0.4 s (a part in 1e3 was 0.05 bar of noise on every step).
  const tol = 1e-4 * dt * w.zoneQ2.reduce((a, q) => a + Math.abs(q), 0);
  let E = (q0 + R) * (1 - Math.exp(-z)) / k - R * dt, gE = g(E);
  let lo = NaN, gLo = NaN, hi = NaN, gHi = NaN, side = 0, slope = 1 + th * z;
  // Done when E is known, by a small residual or a closed bracket: where the
  // partition itself steps, so does the duty, and the answer is the step.
  for (let i = 0; Math.abs(gE) > tol && !(hi - lo <= tol); i++) {
    if (i === 60) {
      throw new Error(`[OTSG] stiff wall exchange on '${id}' does not settle: ${(E / dt / 1e6).toFixed(3)} MW ` +
        `over ${dt} s is ${(gE / dt / 1e6).toFixed(3)} MW from what its end state boils ` +
        `(k=${k}, q0=${q0}, bracket ${lo / dt} - ${hi / dt} W).`);
    }
    if (gE > 0) {
      lo = E; gLo = gE;
      if (side === 1) gHi *= 0.5;   // Illinois, as in the partition's own solves
      side = 1;
    } else {
      hi = E; gHi = gE;
      if (side === -1) gLo *= 0.5;
      side = -1;
    }
    // Until both sides are known: the slope the stamp measured, then the one
    // last seen (k can be ten times too steep for where the step ends). g
    // falls by at least a joule per joule, as Q2 only falls with E.
    let next = E + gE / slope;
    if (!Number.isNaN(lo) && !Number.isNaN(hi)) {
      next = lo + (hi - lo) * gLo / (gLo - gHi);
      // Every third one halves: across a step in the duty secants creep up on
      // one side
      if (!(next > lo && next < hi) || (i > 5 && i % 3 === 0)) next = 0.5 * (lo + hi);
    }
    const gNext = g(next);
    slope = Math.max(1, (gE - gNext) / (next - E));
    E = next;
    gE = gNext;
  }
  return E;
}

type StiffWallStamp = NonNullable<NonNullable<FlowNode['otsg']>['wallImplicit']>;

/**
 * Each zone's step-mean duty (W, boiling + steam) on the pinned arm, given
 * what the boiling section takes altogether (E, J).
 *
 * What the zones share is the fluid's temperature. Each zone's own metal
 * relaxes as well, on the heat it is left with: dT/dt = (G - q)/C and
 * dq/dt = g dT/dt, so its mean duty is
 *     G + (q0 - G) phi,     phi = (1 - e^-x)/x,   x = g dt / C
 * and a shift of the fluid's temperature reaches it as g phi. The shift is
 * whatever makes the zones add up to E. For x -> 0 that is each zone's
 * starting duty whole and the change shared by conductance.
 *
 * Holding the starting duty whole at any step was the rule here until
 * 2026-12-27, on the argument that the zones' differences are not stiff. They
 * are not at 50 ms; but the zone at the top of the boiling section has 27 of
 * its 34 MW and relaxes at 8 /s, and a constant duty against that is unstable
 * above 2/8 s. Its metal swung 17 K a step at 0.45 s, and the tube's pressure
 * 2 bar with it, every flow held still.
 */
function pinnedZoneDuties(
  w: StiffWallStamp, zones: ReturnType<typeof otsgMetalZones>, k0: StateRates, dt: number,
): (E: number) => number[] {
  const own: number[] = [], answers: number[] = [];
  let ownTotal = 0, answerTotal = 0;
  zones.forEach((z, j) => {
    const C = nodeHeatCapacity(z);
    const x = w.share[j] * dt / C;
    const phi = x === 0 ? 1 : -Math.expm1(-x) / x;
    // Everything else heating this zone; the first stage left both stiff
    // duties out of it
    const G = (k0.thermalNodes.get(z.id)?.dTemperature ?? 0) * C - w.zoneQ3[j];
    own[j] = x === 0 ? w.zoneQ2[j] : G + (w.zoneQ2[j] - G) * phi;
    answers[j] = w.share[j] * phi;
    ownTotal += own[j];
    answerTotal += answers[j];
  });
  return E => own.map((q, j) => q + w.zoneQ3[j] - answers[j] / answerTotal * (ownTotal - E / dt));
}

/** What a stamped tube boils at the end of a step in which the stiff duty has
 *  put E joules into it: the tube moved along everything else k0 is doing to
 *  it, and its metal along with it. */
export function tubeBoilingAtEnd(
  state: SimulationState, id: string, node: FlowNode, w: StiffWallStamp, k0: StateRates, dt: number,
): (E: number) => number {
  const cfg = node.otsg!;
  const zones = otsgMetalZones(state, node);
  const rest = k0.flowNodes.get(id) ?? { dMass: 0, dEnergy: 0 };
  const dEnergy = rest.dEnergy + w.zoneQ3.reduce((a, b) => a + b, 0);
  const zoneDuties = pinnedZoneDuties(w, zones, k0, dt);
  return (E: number): number => {
    const duties = zoneDuties(E);
    const thermalNodes = new Map(state.thermalNodes);
    zones.forEach((z, j) => {
      const dT = dt * ((k0.thermalNodes.get(z.id)?.dTemperature ?? 0) - duties[j] / nodeHeatCapacity(z));
      thermalNodes.set(z.id, { ...z, temperature: z.temperature + dT });
    });
    const end: FlowNode = {
      ...node,
      fluid: {
        ...node.fluid,
        mass: node.fluid.mass + dt * rest.dMass,
        internalEnergy: node.fluid.internalEnergy + dt * dEnergy + E,
      },
      otsg: {
        ...cfg,
        m1: cfg.m1 + dt * (rest.dOtsgM1 ?? 0),
        U1: cfg.U1 + dt * (rest.dOtsgU1 ?? 0),
        steamExcess: cfg.steamExcess === undefined ? undefined : cfg.steamExcess + dt * (rest.dOtsgSteam ?? 0),
        partitionCache: undefined, partitionLin: undefined,
      },
    };
    return stiffWallDuties({ ...state, thermalNodes }, id, end).d.Q2;
  };
}

/** The duties of a tube on the rate operator's own films. */
function stiffWallDuties(state: SimulationState, id: string, node: FlowNode) {
  const { ev, flows } = evaluateOtsgSections(state, id, node, { exact: true, tangent: false });
  const zoneT = otsgMetalZones(state, node).map(z => z.temperature);
  return { ev, flows, d: otsgWaterSideDuties(ev, flows, zoneT, node.otsg!.heatArea,
    otsgSteamFilmConductance(node, ev, flows.WSteamOut),
    otsgLiquidFilmConductance(node, ev, flows.WFeed),
    otsgBoilingFilm(node, ev, flows)) };
}

/**
 * Second half of the stiff wall exchange (see stampStiffOtsgTubes): with the
 * first stage's rates k0 in hand - evaluated with the stamped tubes' stiff
 * duty left out, so k0's tube energy rate is R (less the pinned arm's
 * constant Q3) - set each stamped tube's constant zone duties for the step
 * and add them to k0, which was evaluated before they existed. Later stages
 * get them from the rate operator.
 */
export function completeStiffOtsgTubes(
  state: SimulationState, k0: StateRates, dt: number,
  /** The pinned arm's end-of-step duty; a test hands in one it knows. */
  boilingAtEnd: typeof tubeBoilingAtEnd = tubeBoilingAtEnd,
): void {
  for (const [id, node] of state.flowNodes) {
    const w = node.otsg?.wallImplicit;
    if (!w) continue;
    const zones = otsgMetalZones(state, node);
    const nodeRates = k0.flowNodes.get(id) ?? { dMass: 0, dEnergy: 0 };
    // The duty the stamp holds constant over the step: the steam's under a
    // boiling section, and on the free arm whatever is condensing on metal
    // colder than saturation (the only two-phase duty a tube with no boiling
    // section has).
    const QConst = (w.arm === 'pinned' ? w.zoneQ3 : w.zoneQ2).reduce((a, b) => a + b, 0);
    const R = nodeRates.dEnergy + QConst;
    const { k, q0 } = w;
    const integral = w.arm === 'pinned'
      ? pinnedArmIntegral(id, w, dt, R, boilingAtEnd(state, id, node, w, k0, dt))
      : (q0 + R) * (1 - Math.exp(-k * dt)) / k - R * dt;
    if (!Number.isFinite(integral)) {
      throw new Error(`[OTSG] stiff wall exchange on '${id}' produced a non-finite duty ` +
        `(arm ${w.arm}, k=${k}, q0=${q0}, R=${R}, dt=${dt})`);
    }
    const qMean = integral / dt;
    // Free arm: the step-mean duty differs from the starting one by
    // (q0 - qMean), and the zones under the steam give that difference up by
    // area; what each was exchanging at the start stays whole (steam's film
    // moves a zone's metal at under 0.5 /s).
    const zoneRate = w.arm === 'pinned'
      ? pinnedZoneDuties(w, zones, k0, dt)(integral)
      : w.zoneQ2.map((q, j) => q + w.zoneQ3[j] - w.share[j] * (q0 - qMean));
    w.zoneRate = zoneRate;
    let total = 0;
    zones.forEach((z, j) => {
      total += zoneRate[j];
      const mr = k0.thermalNodes.get(z.id) ?? { dTemperature: 0 };
      mr.dTemperature -= zoneRate[j] / nodeHeatCapacity(z);
      k0.thermalNodes.set(z.id, mr);
    });
    nodeRates.dEnergy += total;
    k0.flowNodes.set(id, nodeRates);
  }
}

export class OtsgRateOperator implements RateOperator {
  name = 'OTSG';

  computeRates(state: SimulationState): StateRates {
    const rates = createZeroRates();

    for (const [id, node] of state.flowNodes) {
      const cfg = node.otsg;
      if (!cfg) continue;

      const zones = otsgMetalZones(state, node);
      const zoneT = zones.map(z => z.temperature);
      const shell = state.flowNodes.get(cfg.shellNodeId);
      if (!shell) {
        throw new Error(`[OTSG] node '${id}' references shell '${cfg.shellNodeId}', ` +
          `which does not exist.`);
      }

      // The sections are a description of the WATER, so they run at the
      // water's own partial pressure and account for the water's own share of
      // the node energy - identical to the stored totals unless gas has got
      // into the tubes (see tubeWaterState). Flows are classified by the
      // phase they actually carry, and the partition is solved from the
      // node's totals with this bundle's own metal as the superheat pin -
      // one shared path for operator, sensors, checks and probes.
      const { ev, flows } = evaluateOtsgSections(state, id, node);
      const { WFeed, HFeed, hFeed, WSteamOut, WLiquidOut } = flows;

      // (The draw-enthalpy cache otsg.lastEval is owned by
      // OtsgPartitionConstraintOperator, which runs on every state before
      // rates - including the once-per-step pressure solve this operator
      // never sees.)

      // ----------------------------------------------------------------
      // Gas side: the shell's streams marched against the metal zones
      // ----------------------------------------------------------------
      // Each inflow is marched from ITS donor's temperature (the upstream
      // duct node), not the shell's bulk: with the duty evaluated from the
      // inlet, the well-mixed shell node's own energy balance lands its bulk
      // exactly at the plug-flow OUTLET temperature - the transit-branch
      // principle applied to the gas side. Marching from bulk instead left
      // the cold leg 200 C hot because the outlet never propagated
      // downstream. Which end that inlet is at, and which way the gas then
      // runs over the zones, is the shell's own flows' to say
      // (otsgGasStreams): hot gas in at the steam end and down to the feed
      // end is counterflow, the ordinary case, and it is no longer the only
      // one. Parallel bundles in one shell each take their share of the gas
      // stream (equal areas -> equal flows), so each marches against its own
      // mdot*cp. Their duties then sum onto the shell node below, which is
      // the same total the single-bundle case delivers.
      const gasQ = otsgGasDuties(state, shell, zoneT, cfg.heatArea, cfg.gasShare ?? 1);
      const QGasTotal = gasQ.reduce((a, b) => a + b, 0);


      // ----------------------------------------------------------------
      // Water side: one combined film per section, against its own fluid
      // ----------------------------------------------------------------
      // This is the plant's own duty pass, so it uses the REAL films from
      // each section's state and bore - and caches them for the wall pin,
      // which is built before the next step's eval exists. Each single-phase
      // film is the forced one composed with the still-tube one, which is what
      // makes the standing contribution fade in as the flow fades out instead
      // of standing beside it.
      const steamFilm = otsgSteamFilmConductance(node, ev, flows.WSteamOut);
      const liquidFilm = otsgLiquidFilmConductance(node, ev, flows.WFeed);
      if (steamFilm.film !== undefined) cfg.hSteamFilm = steamFilm.film;
      if (liquidFilm.film !== undefined) cfg.hLiquidFilm = liquidFilm.film;
      const { Q1, Q2, Q3, zoneQ, zoneQ2, zoneQ3 } = otsgWaterSideDuties(
        ev, flows, zoneT, cfg.heatArea, steamFilm, liquidFilm,
        otsgBoilingFilm(node, ev, flows));
      // A tube stamped for this step (stampStiffOtsgTubes) takes its boiling
      // + superheat exchange as the step's constant zone duties instead of
      // the live Q2 + Q3; before completeStiffOtsgTubes has set them (the
      // first stage) it takes none, and the solver adds them to that stage.
      const implicitWall = cfg.wallImplicit;
      const zoneRate = implicitWall?.zoneRate;
      const QWaterTotal = implicitWall
        ? Q1 + (zoneRate ? zoneRate.reduce((a, b) => a + b, 0) : 0)
        : Q1 + Q2 + Q3;
      // OTSG_TRACE=<nodeId>: one line per 0.5 s of sim time with the
      // partition, the metal and the duties - the view that found the
      // bottled-boiler ring. Reads an env var once per evaluation; the
      // string compare is nothing next to the partition solve.
      const traceId = (globalThis as any).process?.env?.OTSG_TRACE;
      if (traceId === id) {
        const g: any = globalThis as any;
        const slot = Math.floor(state.time * 2);
        if (g.__otsgTraceSlot !== slot) {
          g.__otsgTraceSlot = slot;
          const sec = ev.sections;
          console.log(`[OTSG_TRACE] t=${state.time.toFixed(2)} P=${(ev.P / 1e5).toFixed(2)}bar ` +
            `m=${node.fluid.mass.toFixed(2)}kg u=${(node.fluid.internalEnergy / node.fluid.mass / 1e3).toFixed(0)}kJ/kg ` +
            `regime=${ev.regime} m123=${sec[0].mass.toFixed(2)}/${sec[1].mass.toFixed(2)}/${sec[2].mass.toFixed(2)} ` +
            `A123=${sec[0].area.toFixed(1)}/${sec[1].area.toFixed(1)}/${sec[2].area.toFixed(1)} ` +
            `T123=${(sec[0].T - 273).toFixed(0)}/${(sec[1].T - 273).toFixed(0)}/${(sec[2].T - 273).toFixed(0)} ` +
            `Tm=${zoneT.map(T => (T - 273).toFixed(0)).join('/')} ` +
            `Q123=${(Q1 / 1e6).toFixed(2)}/${(Q2 / 1e6).toFixed(2)}/${(Q3 / 1e6).toFixed(2)}MW Qgas=${(QGasTotal / 1e6).toFixed(2)}MW ` +
            `WFeed=${flows.WFeed.toFixed(2)} WSteam=${flows.WSteamOut.toFixed(2)} WLiq=${WLiquidOut.toFixed(2)}`);
        }
      }

      // ----------------------------------------------------------------
      // Partition rates: the economizer's own transit AND energy balances.
      // Feed enters at its enthalpy, mass crosses the boundary at h_f as
      // fast as the wall can heat it there (W12 = Q1/(h_f - h_a)), the wall
      // adds Q1, and a liquid draw takes slug water with it - weighted so
      // an emptying section never steps its own rate, and at the SAME
      // weighted mass on both books so the pair keeps describing a profile.
      // A draw's energy costs the section its enthalpy out less the
      // boundary work the vacated volume does, which is the flow work it
      // left with. The boiling/superheat split (and the pressure) are
      // solved, not stepped.
      // ----------------------------------------------------------------
      // A domeless tube (supercritical) has no phase boundary for the
      // transit balance to move - otsgRates' interface algebra divides by
      // widths that do not exist there and returns garbage that once walked
      // the ledger from 227 to 373 kg in a second. The ledger holds still
      // and resumes when the dome comes back.
      let dM1 = 0, dU1 = 0, dSteam = 0;
      if (ev.regime !== 'supercritical') {
        // The feed is priced at what actually arrived (each stream at its
        // own enthalpy), not at the feed end's standing figure.
        const r = otsgRates(ev, WFeed, WFeed > 0 ? HFeed / WFeed : hFeed, WSteamOut, Q1, Q2, Q3);
        const m1Now = ev.sections[0].mass;
        const w1 = m1Now / (m1Now + 1);
        const WSlugOut = w1 * WLiquidOut;
        // Enthalpy out at the nozzle's own point on the profile, less the
        // boundary work of the volume the slug gives up (its mean specific
        // volume per kg, the same volume dm1 is priced with in otsgRates).
        dM1 = r.dm1 - WSlugOut;
        dSteam = steamExcessRate(ev, Q2);
        dU1 = r.dU1 - w1 * (flows.HLiquidOut - WLiquidOut * ev.P * ev.sections[0].vBar);
      }

      const nodeRates = rates.flowNodes.get(id) ?? { dMass: 0, dEnergy: 0 };
      nodeRates.dEnergy += QWaterTotal;
      nodeRates.dOtsgM1 = (nodeRates.dOtsgM1 ?? 0) + dM1;
      nodeRates.dOtsgU1 = (nodeRates.dOtsgU1 ?? 0) + dU1;
      nodeRates.dOtsgSteam = (nodeRates.dOtsgSteam ?? 0) + dSteam;
      rates.flowNodes.set(id, nodeRates);

      const shellRates = rates.flowNodes.get(cfg.shellNodeId) ?? { dMass: 0, dEnergy: 0 };
      shellRates.dEnergy -= QGasTotal;
      rates.flowNodes.set(cfg.shellNodeId, shellRates);

      // Each zone balances its own gas-in against whatever water covers it;
      // axial conduction along the bundle is negligible against either.
      zones.forEach((z, k) => {
        const mr = rates.thermalNodes.get(z.id) ?? { dTemperature: 0 };
        const waterQ = implicitWall
          ? zoneQ[k] - zoneQ2[k] - zoneQ3[k] + (zoneRate ? zoneRate[k] : 0)
          : zoneQ[k];
        mr.dTemperature += (gasQ[k] - waterQ) / nodeHeatCapacity(z);
        rates.thermalNodes.set(z.id, mr);
      });
    }

    return rates;
  }
}

/**
 * Publish the partition's own pressure (and mean temperature and vapor
 * fraction) as the tube node's fluid state.
 *
 * FluidStateConstraintOperator writes every node's (P, T, phase) from the
 * uniform (u, v) read - and for a boiler tube that read is biased tens of
 * bar LOW, because cold slug and superheated steam both sit below the
 * saturation tie line and their blend looks like low-pressure two-phase
 * mush (a partition built at 80 bar reads back at 53). The flow solver, the
 * relief valves and the governor were all steering on that fiction. This
 * runs AFTER FluidState on every stage and overwrites the tube's published
 * state with the partition's: the pressure that actually packs the sections
 * into the tube volume (plus any NCG partial), the mass-weighted section
 * temperature, and the partition's vapor fraction.
 */
export class OtsgPartitionConstraintOperator implements ConstraintOperator {
  name = 'OtsgPartition';

  applyConstraints(state: SimulationState): SimulationState {
    return this.applyImpl(state);
  }

  applyConstraintsMutating(state: SimulationState): SimulationState {
    return this.applyImpl(state);
  }

  private applyImpl(state: SimulationState): SimulationState {
    for (const [id, node] of state.flowNodes) {
      if (!node.otsg) continue;
      if (!(node.fluid.mass > 0)) continue;
      const { ev, water, exact } = evaluateOtsgSections(state, id, node);
      node.fluid.pressure = ev.P + water.gasPressure;
      // The economizer boundary moved with this state's pressure (flash /
      // joining, reconcileSlug): make the moved (mass, energy) pair the
      // ledger and record the saturation it is now consistent with. Only from an EXACT
      // solve - a tangent-riding evaluation carries its anchor's sections,
      // and writing those over the integrated ledger would erase the
      // step's transit. At the same pressure the reconciliation of the
      // written pair is the identity, so the cached evaluation stays valid
      // for it: re-key the cache instead of paying for a second solve on the
      // same state.
      if (exact && ev.regime !== 'supercritical') {
        const m1New = ev.sections[0].mass;
        const U1New = m1New * (ev.sections[0].hBar - ev.P * ev.sections[0].vBar);
        node.otsg.m1 = m1New;
        node.otsg.U1 = U1New;
        // ...which is saturation, unless the tube went solid short of it
        // (OtsgEval.uTop1).
        const uRef = ev.uTop1 ?? ev.sat.u_f;
        node.otsg.uFRef = uRef;
        node.otsg.steamExcess = ev.steamExcess ?? 0;
        node.otsg.PRef = ev.P;
        node.otsg.dry = m1New === 0 && ev.sections[1].mass === 0;
        // Replace, never mutate: the cache and tangent objects are shared by
        // every clone of this state (otsg is spread-copied). The tangent
        // anchor is left alone - its band test reconciles both sides to the
        // anchor's pressure, so re-basing this state does not move it.
        if (node.otsg.partitionCache) {
          node.otsg.partitionCache = { ...node.otsg.partitionCache, forM1: m1New, forU1: U1New, forUFRef: uRef, forSteamExcess: node.otsg.steamExcess };
        }
      }
      // Refresh the draw-enthalpy cache HERE, where every state passes -
      // the rate operator's write lands on stage clones and never reaches
      // the accepted state or the once-per-step pressure solve, and a vapor
      // draw priced at the bulk instead (2x too cheap on a slug-heavy tube)
      // leaves the vapor's energy behind: the totals inflate over the
      // ledger until no pressure can pack the partition. Measured on the
      // bundle rig: 93 kg drawn at 1.46 MJ/kg where the superheat section
      // held ~3.
      // The pressure solver's compliance stiffness rides the same tangent
      // the stage evaluations use (partitionLin); a neighborhood with no
      // tangent (regime edge) reports 0 and the generic compliance carries
      // it, which is the correct price at a boundary.
      const dPdm = Math.max(0, node.otsg.partitionLin?.dPdm ?? 0);
      node.otsg.lastEval = publishedEval(ev, dPdm);
      if (ev.regime === 'supercritical') {
        // One fluid: the uniform read FluidState already wrote is unbiased
        // above the dome - only the (identical) pressure is restated.
        continue;
      }
      const m = node.fluid.mass;
      const [s1, s2, s3] = ev.sections;
      node.fluid.temperature = (s1.mass * s1.T + s2.mass * s2.T + s3.mass * s3.T) / m;
      // Vapor MASS fraction: the boiling section's mean quality carries its
      // share, the superheat section is all vapor.
      const x2Bar = (s2.vBar - ev.sat.v_f) / (ev.sat.v_g - ev.sat.v_f);
      const quality = (s2.mass * Math.max(0, x2Bar) + s3.mass) / m;
      node.fluid.quality = quality;
      node.fluid.phase = quality <= 0 ? 'liquid' : quality >= 1 ? 'vapor' : 'two-phase';
    }
    // The shells' gas profiles, for this state's draws: every outflow from a
    // bundle's shell is priced at the profile's temperature at its nozzle.
    publishShellGasProfiles(state);
    return state;
  }
}

/**
 * Is the steam section hotter than anything that could have heated it?
 *
 * With the partition solved from the node's totals and pinned by the wall,
 * steam hotter than every surface around it can only appear through the
 * closure's UNPINNED regimes - the post-depressurization transient where a
 * subcooled slug sits directly under flash-heated vapor. That state is
 * physical for a while and relaxes through Q3 running backwards; one that
 * PERSISTS means either the upstream physics is genuinely pumping energy in
 * (worth seeing) or a regime is stuck (a bug). Report, never clamp: the
 * number is the size of whatever is going on, and this is where it is
 * visible.
 *
 * Runs postAcceptOnly - trial stages routinely swing far harder than the
 * trajectory the plant actually follows, and a guard that cries wolf on them
 * is worse than no guard.
 */
export class OtsgLedgerCheckOperator implements ConstraintOperator {
  name = 'OtsgLedgerCheck';
  /** ACCEPTED states only - reporting on a candidate the solver then rejects
   *  is the crying-wolf this check exists to avoid. */
  postAcceptOnly = true;

  /** K - how far above the hottest wall a superheat section has to land before
   *  it is reported. Compression heating in a fast pressurization is worth
   *  tens of kelvin, so this sits above that. A reporting width only: no
   *  rate depends on it. */
  private static readonly REPORT_MARGIN = 50;
  /** Once per 10 s of SIM time per bundle - keyed on sim time, not wall time,
   *  so a replay reports identically. */
  private static readonly QUIET_SECONDS = 10;
  private lastReport = new Map<string, number>();

  /** The coldest feed each bundle has been given, which is the coldest water
   *  it can be holding - the reference the cold-end test judges against. A
   *  running minimum, so it cannot cry wolf at a tube still holding water
   *  from a colder era. (A reloaded session re-learns it from the feed it then
   *  sees; this drives a report, never a rate, so the cost of re-learning is a
   *  log line.)
   *
   *  It is NOT scaffolding, which is what it looked like while the cold end
   *  was inferred. Measured over 900 s of a built Xe-100 (see
   *  scripts/probe-otsg-cold-end.ts): the classified feed itself wanders from
   *  851 to 870 to 809 kJ/kg while the feedwater heater's controller settles,
   *  and judging the profile against the INSTANTANEOUS feed turns that wander
   *  into a 24 kJ/kg breach lasting 106 s. Against the coldest feed so far -
   *  which is the physical invariant, since the tube holds the water that
   *  entered earlier - the same run breaches by 12.6 kJ/kg for 54 s. */
  private feedFloor = new Map<string, number>();
  /**
   * s of SIM time a cold-end breach has to last before it is reported.
   *
   * WHAT THIS COVERS NOW, AND WHAT IT USED TO. The cold end is no longer read
   * out as u_a = 2 u1 - u_f - a doubled read-out of an inferred quantity that
   * forced a symmetric shape onto a cold-skewed tube and so sat under the feed
   * in states that were perfectly sound. It is the economizer's own marched
   * profile (OtsgEval.liquidProfile), whose span comes from the feed, the
   * metal and the flow, and which cannot leave the property surface at all.
   * Measured on the same 900 s of a built Xe-100: the old read-out was under
   * the feed for 439 s of 900 and by as much as 101.6 kJ/kg; the profile's own
   * cold end is under the coldest feed for 54 s, by 12.6 kJ/kg, and all of it
   * in the plant's first minute.
   *
   * So two of the three tuned numbers this check carried are gone: the 50
   * kJ/kg margin (which had to swallow 100 and would then have missed the real
   * cases) and the off-the-property-surface test for a NEGATIVE cold end,
   * which the profile makes structurally impossible. The window is halved and
   * covers exactly one thing: the plant's own startup, where the preset's
   * design point is not yet its controllers' equilibrium - the Xe-100's
   * economizer grows from 222 to 565 kg over its first 200 s, and the ledger's
   * mean lags that growth.
   *
   * REMOVE IT when a preset's design point IS the equilibrium its controllers
   * hold. That is now the only thing keeping it: with the margin gone, waiting
   * is the only way a settling initial condition is told from a genuine
   * defect, and nothing about the cold end itself needs patience any more.
   */
  private static readonly COLD_END_SECONDS = 60;
  /** When each bundle's cold end first went under the feed, or absent. */
  private belowFeedSince = new Map<string, number>();

  applyConstraints(state: SimulationState): SimulationState {
    for (const [id, node] of state.flowNodes) {
      const cfg = node.otsg;
      if (!cfg) continue;
      // NOT { exact: true }. This watch asks whether the ledger the physics
      // is running has drifted, so it has to read the evaluation the physics
      // actually used - the one OtsgPartitionConstraintOperator just cached
      // for this very accepted state. Asking for `exact` re-solved the
      // partition AND re-anchored its tangent (four warm-started solves per
      // bundle) on every accepted step, purely to feed a diagnostic: on the
      // Xe-100 that was 49% of total simulation wall time. It also judged the
      // physics against numbers the physics never saw, which is the quiet
      // disagreement the single-entry-point rule above exists to prevent.
      // Both tests below are gross - a 50 K margin and a 99.5% claim - while
      // the tangent band is 0.4% of mass, orders of magnitude inside them.
      const { ev, water, flows } = evaluateOtsgSections(state, id, node);

      // The hottest thing that could have heated this steam: its own tube
      // metal, the shell gas - or whatever is flowing INTO the tube. A header
      // backing hot steam into a tube that has lost its feed puts steam in it
      // hotter than every wall, and that is the header's temperature arriving,
      // not a stuck regime.
      let TWallMax = state.flowNodes.get(cfg.shellNodeId)?.fluid.temperature ?? 0;
      for (const mid of cfg.metalNodeIds) {
        const m = state.thermalNodes.get(mid);
        if (m && m.temperature > TWallMax) TWallMax = m.temperature;
      }
      for (const st of nodeStreams(state, id)) {
        if (!(st.w > 0)) continue;
        const donor = state.flowNodes.get(st.isTo ? st.conn.fromNodeId : st.conn.toNodeId);
        if (donor && donor.fluid.temperature > TWallMax) TWallMax = donor.fluid.temperature;
      }

      // Two distinct diseases, one watch. (1) Steam hotter than every
      // surface around it: only the unpinned (post-depressurization) regime
      // can produce it, and it should relax through Q3 - persisting means
      // upstream physics is pumping energy in or a regime is stuck.
      // (2) The ledger claiming the whole inventory: the economizer's
      // transit balance has walked away from the water actually in the tube
      // - this is the drift this closure is designed to make VISIBLE rather
      // than absorb. (It also fires on a tube that has genuinely gone water
      // solid, where a 99.8% claim is the truth; the condition that would
      // separate the two is the integrator's ceiling CLIPPING the pair,
      // which scripts/probe-otsg-draw.ts measures directly.)
      const m1Claim = ev.sections[0].mass / node.fluid.mass;
      const excess = ev.sections[2].T - TWallMax;
      // A tube with no steam section has no steam to be too hot: its
      // sections[2].T is just the saturation temperature standing in for a
      // section of no mass (an all-liquid tube under a cold wall used to be
      // reported here as steam 129 K above its metal).
      const hotSteam = ev.sections[2].mass > 0 && excess > OtsgLedgerCheckOperator.REPORT_MARGIN;
      const overClaim = m1Claim > 0.995 && node.fluid.phase !== 'liquid';

      // (3) The economizer profile's COLD END below the coldest feed the tube
      // has ever taken. Nothing in a once-through tube can be colder than the
      // coldest water that entered it, so this is not a state the plant can
      // be in - and it is the FIRST place a bad economizer shows up.
      //
      // The quantity is the profile's own (OtsgEval.liquidProfile.uCold): the
      // march over this tube's metal, fitted to the ledger's (mass, energy).
      // Its span is the march's, so a cold end below the feed now means one
      // thing - the ledger's mean energy sits further below what the tube's
      // own stream says the section holds than the march's own mean-to-coldest
      // distance allows. That is ledger drift, and nothing else.
      //
      // It used to be u_a = 2 u1 - u_f, which answered a different question
      // badly: it doubled every error in u1, and it forced a shape uniform in
      // mass per unit energy - symmetric about its mean - onto a tube that is
      // strongly cold-skewed (measured on the SGTR state: mass-mean 776 kJ/kg
      // over a 369-1624 span whose midpoint is 997, so a symmetric shape with
      // that mean needs a cold end of -71). So it read below the feed in
      // states that were perfectly sound, and a report meant "look at the
      // shape OR the pair". scripts/probe-otsg-cold-end.ts measures both
      // read-outs side by side; probe-otsg-wall-shape.ts reads the
      // distribution off the tube's own metal.
      let feedFloor = this.feedFloor.get(id);
      if (Number.isFinite(flows.uFeed) && (feedFloor === undefined || flows.uFeed < feedFloor)) {
        feedFloor = flows.uFeed;
        this.feedFloor.set(id, feedFloor);
      }
      const s1cold = ev.sections[0];
      const u1cold = s1cold.mass > 0 ? s1cold.hBar - ev.P * s1cold.vBar : NaN;
      const uCold = ev.liquidProfile?.uCold ?? NaN;
      // Not before the pair has a reference saturation to have moved away
      // from. On the FIRST evaluation of a freshly built plant uFRef is
      // unset, so reconcileSlug reads the profile at the current saturation
      // and the expression is an identity - there is nothing to have drifted
      // from, and any cold end it implies is the initial condition's own, not
      // a defect.
      const haveColdEnd = s1cold.mass > 0 && Number.isFinite(uCold)
        && cfg.uFRef !== undefined && Number.isFinite(cfg.uFRef);
      // No margin: the profile's cold end does not graze its limits the way
      // the inferred one did (measured steady margin on the Xe-100, +3 to
      // +9 kJ/kg), so a breach of any size is worth a line. What remains is
      // the window, and it covers the plant's own startup - see
      // COLD_END_SECONDS. The off-the-property-surface test that stood beside
      // this one is gone: the profile is capped at the triple point by
      // construction, so a negative cold end cannot be reached.
      const breach = haveColdEnd && feedFloor !== undefined && uCold < feedFloor;
      let since = this.belowFeedSince.get(id);
      // Rewind can put the mark in the future; take the earlier of the two.
      if (since !== undefined && since > state.time) { since = state.time; this.belowFeedSince.set(id, since); }
      if (!breach) this.belowFeedSince.delete(id);
      else if (since === undefined) { since = state.time; this.belowFeedSince.set(id, since); }
      const coldEnd = breach && since !== undefined
        && state.time - since >= OtsgLedgerCheckOperator.COLD_END_SECONDS;

      if (!hotSteam && !overClaim && !coldEnd) continue;
      const last = this.lastReport.get(id);
      if (last !== undefined && state.time - last < OtsgLedgerCheckOperator.QUIET_SECONDS) continue;
      this.lastReport.set(id, state.time);

      // The slug's own state, as the march-fitted profile it carries: its two
      // ends and the mean the ledger put between them. Reported on every
      // disease, not just the cold-end one - it is where a bad economizer
      // shows up first, whichever test caught it.
      const u1 = u1cold;
      const prof = ev.liquidProfile;
      const where = `Node: ${(node.fluid.pressure / 1e5).toFixed(1)} bar published, ` +
        `${node.fluid.mass.toFixed(0)} kg, ` +
        `u=${(water.energy / node.fluid.mass / 1e3).toFixed(0)} kJ/kg, ` +
        `v=${(node.volume / node.fluid.mass).toFixed(5)} m3/kg; ` +
        `sections ${ev.sections.map(x => x.mass.toFixed(0)).join('/')} kg, ` +
        `economizer ledger=${node.otsg!.m1.toFixed(0)} kg carrying ` +
        `${(node.otsg!.U1 / 1e6).toFixed(0)} MJ (profile ` +
        (prof
          ? `${(prof.uCold / 1e3).toFixed(0)} -> ${(prof.uHot / 1e3).toFixed(0)} kJ/kg, ` +
            `vRatio ${prof.vRatio.toFixed(4)}`
          : `none - one-fluid branch`) +
        `, mean ${(u1 / 1e3).toFixed(0)}), '${ev.regime}' branch.`;
      if (hotSteam) {
        console.error(
          `[OTSG] ${id}: the steam section is ${excess.toFixed(0)} K ABOVE the hottest surface ` +
          `heating it (${(ev.sections[2].T - 273.15).toFixed(0)} C vs ` +
          `${(TWallMax - 273.15).toFixed(0)} C) at t=${state.time.toFixed(1)} s, longer than a ` +
          `depressurization transient explains. ${where}`
        );
      } else if (coldEnd) {
        // Reported ahead of the over-claim, which it usually arrives with:
        // this one names a defect, the over-claim only a symptom.
        console.error(
          `[OTSG] ${id}: the economizer profile's COLD END is ` +
          `${(uCold / 1e3).toFixed(0)} kJ/kg at t=${state.time.toFixed(1)} s, ` +
          `${((feedFloor! - uCold) / 1e3).toFixed(0)} kJ/kg below the coldest feed ` +
          `this tube has taken (${(feedFloor! / 1e3).toFixed(0)} kJ/kg) - no water in a ` +
          `once-through tube can be colder than its own feed` +
          `, and still there ${(state.time - since!).toFixed(0)} s later. ` +
          `The profile's SPAN is the tube's own march, so this is the (m1, U1) pair: its mean ` +
          `energy sits further below what the stream crossing this metal says the section ` +
          `holds than the march's own spread allows. probe-otsg-cold-end.ts measures the ` +
          `margin tick by tick; probe-otsg-wall-shape.ts reads the distribution off the metal.` +
          (overClaim ? ` (The ledger also claims ${(100 * m1Claim).toFixed(1)}% of the inventory.)` : '') +
          ` ${where}`
        );
      } else {
        console.error(
          `[OTSG] ${id}: the economizer ledger claims ${(100 * m1Claim).toFixed(1)}% of the ` +
          `node's inventory at t=${state.time.toFixed(1)} s while the node is not liquid - ` +
          `its transit balance has drifted from the water actually in the tube. ${where}`
        );
      }
    }
    return state;
  }
}
