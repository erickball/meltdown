/**
 * Molecular diffusion and conduction along a flow path - the floor under
 * every other transport.
 *
 * Advection moves what a path's flow carries, and buoyant counter-current
 * exchange moves what a density difference overturns (exchange-flow.ts).
 * Both can be exactly zero: two dead-end volumes at the same density on one
 * horizontal path have no flow and nothing to overturn. They still mix. Gas
 * does not stay sorted by which side of a tee it started on, and a hot leg
 * does not stay hot against a cold one forever.
 *
 * THE MODEL is the two gradient laws, each over the path's own geometry
 * (area A, length L), with nothing tuned:
 *
 *   species   J_i = D_i(mixture) * (A/L) * (c_i,from - c_i,to)      mol/s
 *   heat      q   = k(path)      * (A/L) * (T_from   - T_to )       W
 *
 * D_i comes from the same Fuller correlation the condensation film and the
 * in-pore oxidation chain use (gas-properties.diffusivityInMixture), with
 * the steam in the vapour space counted as a diffusion PARTNER, so helium
 * through wet air is slower than helium through dry air. k is each end's own
 * fluid conductivity, blended over the gas and liquid it holds by volume and
 * taken as the two halves of the run in series.
 *
 * EQUIMOLAR COUNTER-DIFFUSION. Computing each species' Fickian flux on its
 * own does not conserve total moles, and the leftover would slowly pump one
 * volume up against the other through a path carrying no flow - a pressure
 * difference manufactured by the mixing model, which the momentum equation
 * would then have to chase. The fluxes are therefore taken relative to the
 * molar-average velocity, J_i -> J_i - x_i * sum_j J_j, which makes the sum
 * identically zero: diffusion here swaps moles, it does not move them. Bulk
 * motion is the momentum equation's job and is not double-counted.
 *
 * ENERGY. The swap is billed in INTERNAL energy, not enthalpy: no net moles
 * cross and neither volume changes, so there is no flow work to carry. Each
 * species' share is priced at its OWN donor's temperature, n * Cv * T, and
 * both ends are billed the same number, so the trade conserves energy
 * exactly. Swapping a mole of helium for a mole of nitrogen at one
 * temperature therefore does move energy - the nitrogen holds more at the
 * same T - which is correct ideal-gas bookkeeping, and it is the separate
 * conduction term that answers a temperature difference.
 *
 * HOW BIG IS IT: small, and deliberately kept anyway. For a 0.1 m bore, 3 m
 * line between two 10 m3 volumes, helium against air, D ~ 7e-5 m2/s gives a
 * conductance of 2e-7 m3/s - about two years to mix, against the hour the
 * same pair takes by buoyant exchange, some four orders of magnitude faster.
 * Three reasons it is here regardless: a horizontal path between equal
 * densities has no exchange at all and this is the only thing that ever
 * equalises it; day-scale runs are long enough for it to
 * show; and being LINEAR it smooths the sqrt(drho) corner the exchange law
 * has at zero density difference, where the error controller would otherwise
 * have nothing but an infinite-slope term to step along.
 *
 * ONCE PER STEP. The rates are worked out at the start of each solver step and
 * held for the whole of it, rather than redone at all seven Runge-Kutta
 * stages: agreed with Erick, 2026-12-24. That makes this one term first-order
 * in the step, which costs nothing on something this slow - its own rate,
 * D A/(L V) or k A/(L m c), was 3e-5 /s at the fastest over nine plants -
 * and it was a fifth of a small plant's run time. A gas pocket of a few
 * millilitres on a short wide line could be fast, so the operator reports how
 * fast it is (fastestRate) and the solver goes back to every stage where the
 * step does not resolve it (HOLD_MAX_CHANGE).
 *
 * It is scaled by the throat area, so a part-open valve diffuses in
 * proportion and a shut one not at all - the same geometry the momentum
 * equation and the exchange law are throttled by. A check valve passes none.
 *
 * Species cross only where gas stands in the path at both ends. (Without that
 * a bubble of a few 1e-11 mol of xenon in a full core, at two bar like any
 * bubble, traded places with cover gas a metre of salt away.) What dissolves
 * and crosses a liquid is not modelled.
 *
 * SCOPE: the NCG species diffuse; the WATER does not. The water is a lumped
 * mass-and-energy pair rather than a gas-space species, so diffusing it
 * would need a vapour-space partial-pressure model of its own to push on -
 * a separate piece of work. The consequence is that a dead-end pair holding
 * dry gas against humid gas equalises its helium but not its humidity, on a
 * timescale where nothing else in the model is watching. It is a documented
 * bound, not a hidden one.
 */

import { coolantOf, WATER } from '../coolant';
import { crossing, STEAM_OFFSET } from '../crossing';
import { SimulationState, FlowConnection, FlowNode } from '../types';
import { RateOperator, StateRates, createZeroRates, FlowNodeRates } from '../rk45-solver';
import {
  ALL_GAS_SPECIES, GAS_PROPERTIES, GasComposition, emptyGasComposition,
  diffusivityInMixture, gasMoles, mixtureThermalConductivity, totalMoles,
} from '../gas-properties';
import { nodeGasVolume } from '../mixture-properties';
import { connectionRestriction, drawAtEnd, findCheckValveForConnection, type DrawComposition } from './connection-hydraulics';

/** Moles of steam in a node's vapour space (the ice in a frost node is not vapour). */
function steamMoles(node: FlowNode): number {
  const f = node.fluid;
  const vapourFraction = (f.quality ?? 0) - (f.iceFraction ?? 0);
  if (!(vapourFraction > 0) || !(f.mass > 0)) return 0;
  return (f.mass * vapourFraction) / coolantOf(node).molarMass;
}

/**
 * A node's own fluid conductivity (W/m/K): what it holds, blended over the
 * gas and liquid shares of its volume. Conduction through the two in
 * parallel is what a bore filled with both does.
 */
function nodeFluidConductivity(node: FlowNode): number {
  const coolant = coolantOf(node);
  const f = node.fluid;
  const T = f.temperature;
  if (!(T > 0) || !(node.volume > 0)) return 0;

  const V_gas = nodeGasVolume(node);
  const gasShare = Math.min(1, Math.max(0, V_gas / node.volume));
  const liquidShare = 1 - gasShare;

  let k = 0;

  if (gasShare > 0 && V_gas > 0) {
    // The vapour space is NCG plus steam; conduct with their mole-weighted
    // blend, which is what mixtureThermalConductivity does within the NCG.
    const nNcg = gasMoles(f.ncg); // gas only: aerosol is not a gas to conduct through
    const nSteam = steamMoles(node);
    const nTotal = nNcg + nSteam;
    if (nTotal > 0) {
      let kGas = 0;
      if (nNcg > 0) kGas += nNcg * mixtureThermalConductivity(f.ncg!, T);
      if (nSteam > 0) {
        const rhoVapour = (nSteam * coolant.molarMass) / V_gas;
        if (rhoVapour > 0) kGas += nSteam * coolant.vaporConductivity(T, rhoVapour);
      }
      k += gasShare * (kGas / nTotal);
    }
  }

  if (liquidShare > 0) {
    k += liquidShare * coolant.liquidThermalConductivity(T);
  }

  return k;
}

/**
 * The least heat capacity (J/K) a node's contents could have: its liquid
 * as thin vapour (Cv = 3R for steam, less for a metal's), its gas monatomic (Cv = 3R/2). For fastestRate, which
 * wants a bound; an infinite boundary holds infinitely much.
 */
function leastHeatCapacity(node: FlowNode): number {
  if (node.isBoundary) return Infinity;
  const R = 8.314;
  const f = node.fluid;
  return 3 * R * f.mass / coolantOf(node).molarMass + (f.ncg ? 1.5 * R * totalMoles(f.ncg) : 0);
}

export class PathDiffusionRateOperator implements RateOperator {
  name = 'PathDiffusion';
  /**
   * 1/s, for the state computeRates last saw: an upper bound on how fast this
   * operator relaxes anything. The conductances of all the paths together,
   * each over what its ends hold.
   */
  fastestRate = 0;

  // Reused across connections within one computeRates call; never retained.
  private meanComp: GasComposition = emptyGasComposition();
  private draw = {} as DrawComposition;
  private flux: number[] = new Array(ALL_GAS_SPECIES.length).fill(0);

  computeRates(state: SimulationState): StateRates {
    const rates = createZeroRates();
    this.fastestRate = 0;

    for (const conn of state.flowConnections) {
      const fromNode = state.flowNodes.get(conn.fromNodeId);
      const toNode = state.flowNodes.get(conn.toNodeId);
      if (!fromNode || !toNode) continue;
      if (fromNode.isBoundary && toNode.isBoundary) continue;

      const L = conn.length;
      if (!(L > 0)) continue;

      // Throttled in proportion to the throat, shut at a shut valve - the
      // same geometry the momentum equation and the exchange law see.
      const restriction = connectionRestriction(state, conn, toNode);
      if (restriction.valveClosed || restriction.governorClosed) continue;
      // A check valve is shut to it too: seated there is no open throat, and
      // off its seat the forward flow sweeps it away (see pathExchange)
      if (findCheckValveForConnection(state, conn.id)) continue;
      const AoverL = restriction.throatArea / L;
      if (!(AoverL > 0)) continue;

      // Gas mixes through gas: under the surface at either end there is none to
      // go through, whatever bubble the node holds somewhere
      const a = this.gasShare(fromNode, conn, true), b = a > 0 ? this.gasShare(toNode, conn, false) : 0;
      if (b > 0) {
        this.diffuseSpecies(rates, conn.fromNodeId, conn.toNodeId, fromNode, toNode, AoverL * (2 * a * b) / (a + b));
      }
      this.conductHeat(rates, conn.fromNodeId, conn.toNodeId, fromNode, toNode, AoverL);
    }

    return rates;
  }

  /** The share of a path's opening into a node that has the node's gas standing
   *  in it. (Each end's holds for its half of the run: the two are in series) */
  private gasShare(node: FlowNode, conn: FlowConnection, fromEnd: boolean): number {
    if (node.fluid.phase === 'vapor') return 1;
    if (node.fluid.phase === 'liquid') return 0;
    return drawAtEnd(node, conn, fromEnd, 0, this.draw, false).fVapor;
  }

  private nodeRates(rates: StateRates, id: string): FlowNodeRates {
    let r = rates.flowNodes.get(id);
    if (!r) {
      r = { dMass: 0, dEnergy: 0 };
      rates.flowNodes.set(id, r);
    }
    return r;
  }

  /** Equimolar counter-diffusion of the NCG species through the vapour space. */
  private diffuseSpecies(
    rates: StateRates, fromId: string, toId: string,
    fromNode: FlowNode, toNode: FlowNode, AoverL: number,
  ): void {
    const ncgFrom = fromNode.fluid.ncg;
    const ncgTo = toNode.fluid.ncg;
    if (!ncgFrom && !ncgTo) return;

    const V_from = nodeGasVolume(fromNode);
    const V_to = nodeGasVolume(toNode);
    if (!(V_from > 0) || !(V_to > 0)) return;

    const T_from = fromNode.fluid.temperature;
    const T_to = toNode.fluid.temperature;
    const T_mean = 0.5 * (T_from + T_to);
    const P_mean = 0.5 * (fromNode.fluid.pressure + toNode.fluid.pressure);
    if (!(T_mean > 0) || !(P_mean > 0)) return;

    // The mixture the diffusion happens in: both ends' gas, plus the steam
    // sharing the space as a diffusion partner.
    let nTotal = 0;
    for (const species of ALL_GAS_SPECIES) {
      const n = (ncgFrom?.[species] ?? 0) + (ncgTo?.[species] ?? 0);
      this.meanComp[species] = n;
      nTotal += n;
    }
    if (!(nTotal > 0)) return;
    const nSteamMean = 0.5 * (steamMoles(fromNode) + steamMoles(toNode));

    // Fickian flux per species, positive = from -> to
    let sumFlux = 0;
    let DMax = 0;
    for (let i = 0; i < ALL_GAS_SPECIES.length; i++) {
      const species = ALL_GAS_SPECIES[i];
      const c_from = (ncgFrom?.[species] ?? 0) / V_from;
      const c_to = (ncgTo?.[species] ?? 0) / V_to;
      const dc = c_from - c_to;
      if (dc === 0) { this.flux[i] = 0; continue; }
      const D = diffusivityInMixture(species, this.meanComp, nSteamMean, T_mean, P_mean);
      if (!(D > 0) || !isFinite(D)) {
        throw new Error(
          `[PathDiffusion] non-physical diffusivity for ${species}: D=${D} m2/s ` +
          `at T=${T_mean} K, P=${P_mean} Pa (mixture ${nTotal} mol, steam ${nSteamMean} mol).`);
      }
      if (D > DMax) DMax = D;
      const J = D * AoverL * dc;
      this.flux[i] = J;
      sumFlux += J;
    }

    this.fastestRate += DMax * AoverL
      * ((fromNode.isBoundary ? 0 : 1 / V_from) + (toNode.isBoundary ? 0 : 1 / V_to));

    // Relative to the molar-average velocity: diffusion swaps moles, it does
    // not move them (see header). Exactly zero net molar flux by construction.
    const fromRates = this.nodeRates(rates, fromId);
    const toRates = this.nodeRates(rates, toId);
    let dEnergy = 0;
    let moved = false;
    for (let i = 0; i < ALL_GAS_SPECIES.length; i++) {
      const species = ALL_GAS_SPECIES[i];
      const x = this.meanComp[species] / nTotal;
      const J = this.flux[i] - x * sumFlux;
      if (J === 0) continue;
      if (!moved) {
        if (!fromRates.dNcg) fromRates.dNcg = emptyGasComposition();
        if (!toRates.dNcg) toRates.dNcg = emptyGasComposition();
        moved = true;
      }
      // (Steam over salt or metal is a gas; on the other side of a break into
      // a room it is the room's water: crossing.ts)
      if (species === 'H2O' && crossing(fromNode, toNode) !== 'none') {
        for (const [node, rates, into] of [[fromNode, fromRates, -J], [toNode, toRates, J]] as const) {
          if (coolantOf(node) !== WATER) { rates.dNcg![species] += into; continue; }
          rates.dMass += into * GAS_PROPERTIES.H2O.molecularWeight;
          rates.dEnergy += into * GAS_PROPERTIES.H2O.molecularWeight * STEAM_OFFSET;
        }
      } else {
        fromRates.dNcg![species] -= J;
        toRates.dNcg![species] += J;
      }
      // Priced at its own donor's temperature, the same number on both ends
      dEnergy += J * GAS_PROPERTIES[species].cv * (J > 0 ? T_from : T_to);
    }
    if (moved) {
      fromRates.dEnergy -= dEnergy;
      toRates.dEnergy += dEnergy;
    }
  }

  /** Conduction through the fluid standing in the run. */
  private conductHeat(
    rates: StateRates, fromId: string, toId: string,
    fromNode: FlowNode, toNode: FlowNode, AoverL: number,
  ): void {
    const dT = fromNode.fluid.temperature - toNode.fluid.temperature;
    if (dT === 0) return;

    const k_from = nodeFluidConductivity(fromNode);
    const k_to = nodeFluidConductivity(toNode);
    if (!(k_from > 0) || !(k_to > 0)) return;
    // Each end's fluid fills its half of the run: the two in series
    const k_path = (2 * k_from * k_to) / (k_from + k_to);

    const q = k_path * AoverL * dT;
    if (!isFinite(q)) {
      throw new Error(
        `[PathDiffusion] non-finite conduction: k_from=${k_from}, k_to=${k_to} W/m/K, ` +
        `A/L=${AoverL} m, dT=${dT} K between '${fromId}' and '${toId}'.`);
    }
    this.nodeRates(rates, fromId).dEnergy -= q;
    this.nodeRates(rates, toId).dEnergy += q;
    this.fastestRate += k_path * AoverL
      * (1 / leastHeatCapacity(fromNode) + 1 / leastHeatCapacity(toNode));
  }
}
