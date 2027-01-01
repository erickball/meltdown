/**
 * DiffusionFlameRateOperator - a liquid fuel pool burning.
 *
 * WHY THIS IS NOT THE COMBUSTION OPERATOR. combustion.ts burns H2 and CO as a
 * PREMIXED flame: fuel and air mingle first, then a front propagates through
 * the mixture, and flammability limits and flame speed decide what happens.
 * That is right for hydrogen released into a containment, which really does
 * premix before it lights.
 *
 * A burning pool is the other kind of flame entirely. Fuel leaves the surface
 * and oxygen arrives from the room, and they meet at a sheet where the
 * mixture is stoichiometric WHATEVER the room-average concentration is. A
 * candle burns in a room that is 0.0001% wax vapour. So routing pool vapour
 * through the premixed operator's flammability gate would be wrong in the
 * worst way: the vapour would be diluted below its lower limit by the volume
 * of the room and the fire would never light at all.
 *
 * Hence this operator burns the vapour AT THE SURFACE, and only the surplus
 * that the flame could not consume is handed to the gas as FuelVapor. That
 * surplus is not a rounding term - it is what a ventilation-starved fire
 * actually produces, and once it drifts somewhere with oxygen the PREMIXED
 * operator can deflagrate it. Backdraft is the two mechanisms meeting, and
 * neither one has it written in.
 *
 * ## The chain
 *
 * Vaporisation is limited by two different things in two different regimes,
 * so they go in series like every other transport chain here:
 *
 *     m''_vapor = 1 / ( 1/m''_diffusion + 1/m''_energy )
 *
 *   m''_diffusion = h_m * M * (P_sat(T_s) - P_fuel,bulk) / (R T)
 *       Evaporation into the room, driven by the vapour-pressure difference.
 *       This is what governs a COOL pool: a puddle below its flash point is
 *       barely volatile and this term is tiny, which is why such a puddle
 *       will not light however long a flame sits on it. No flash point is
 *       written anywhere - it comes out of P_sat.
 *
 *   m''_energy = q''_flame / L_g
 *       Once the surface reaches boiling, P_sat reaches the total pressure,
 *       the diffusion term stops being the constraint and the fire is limited
 *       by how fast its own flame can boil the fuel off. This is the branch
 *       that sets a developed pool fire's burning rate.
 *
 * Nothing switches between them, and the crossover is the boiling point
 * arriving rather than a test on it.
 *
 * ## Flame temperature, which does two jobs
 *
 * Burning a kilogram of fuel requires r = (O2 per kg fuel)/(O2 mass fraction
 * of the room gas) kilograms of that gas to be dragged in with it, so
 *
 *     T_flame = T_gas + dH_c * (1 - chi_r) / ((1 + r) * cp_flame)
 *
 * In air that is ~1640 K for diesel. As the room's oxygen falls, r climbs -
 * the flame must drag in more and more gas to find the same oxygen, and that
 * gas is ballast it then has to heat - so T_flame falls. Two things follow
 * from this one expression:
 *
 *   EXTINCTION. A hydrocarbon diffusion flame cannot sustain itself below a
 *   critical flame temperature of about 1700 K; this is a measured and
 *   remarkably fuel-independent quantity, not a tuning constant. Gating the
 *   burn on T_flame therefore puts limiting oxygen at ~15% by volume, which
 *   is where pool fires are measured to go out, WITHOUT a limiting-oxygen
 *   number appearing in the code. Vitiation extinction is not a rule here -
 *   it is what dragging in ballast does.
 *
 *   FEEDBACK. The flame radiates back to the fuel it is standing on, which is
 *   what boils off the next kilogram. So the same temperature closes the loop
 *   on m''_energy.
 *
 * ## The one calibrated constant
 *
 * FLAME_SURFACE_EMISSIVITY lumps three things that a real calculation would
 * separate: the flame's emissivity, the view factor from flame to pool, and
 * the fact that a flame is nowhere near a uniform radiator. Resolving them
 * needs a flame height and a soot field, which is a different project. It is
 * set by requiring that a developed diesel pool burn at the measured
 * 0.04 kg/m2-s, and the test then checks a SECOND fuel (lube oil) lands in
 * its own measured range unaided - one constant fitting two fuels is the
 * evidence that it stands for something real rather than absorbing error.
 *
 * ## Deliberately absent
 *
 * - A RECEDING PYROLYSIS FRONT. A solid's decomposition is first-order in its
 *   remaining mass, because a thermal node is lumped and has one temperature,
 *   so the whole thickness of a cable jacket pyrolyses together. A real one
 *   burns from the outside in: slower at first, while the surface layer heats
 *   through, and concentrated at a front thereafter. Resolving it needs the
 *   insulation nodalized through its thickness, which is the same move the
 *   pebble heap already makes for the same reason.
 *
 *   Shrinking the exposed area with the fraction of mass remaining stands in
 *   for that front, and does one job properly: it makes the burn
 *   CONSTANT-TEMPERATURE. With the area fixed, the flame's feedback would stay
 *   put while the kinetic rate fell with the dwindling mass, so the node had
 *   to climb to ~1200 K to keep consuming it - a cable tray glowing brighter
 *   the less of it was left. Scaling the area cancels the mass from both
 *   sides and the tray instead burns at a steady temperature over a shrinking
 *   footprint, which is what one actually does. Note the geometry this suits:
 *   a tray losing whole cables, rather than a single jacket thinning at
 *   constant area.
 * - CHAR. Everything that pyrolyses here leaves as gas. PVC really stops at a
 *   polyene char that is harder to ignite than the virgin polymer, and that
 *   residue is a large part of why a PVC fire gives up; see the two-stage
 *   note in the fuels.ts header. A cable tray therefore disappears completely
 *   instead of leaving a burnt carcass.
 * - Soot and CO as yields. An oxygen-short flame makes CO rather than CO2,
 *   and here it simply makes less CO2 and more surplus FuelVapor. Routing
 *   the carbon to CO under vitiation is the honest next refinement.
 * - Flame HEIGHT, and so any view factor better than "share of the enclosure
 *   by area". A tall flame favours the ceiling over the floor and shades
 *   surfaces behind it, and none of that is represented: every bounding
 *   surface gets its area's share. Enough to heat a compartment, not enough
 *   to say which wall gets hot first.
 * - Re-radiation from the heated structures back to the fire, and between
 *   each other. They warm and then exchange by the ordinary conduction and
 *   convection paths; the fire's radiation is one-way.
 */

import { requireWater } from '../coolant';
import { SimulationState, ThermalNode } from '../types';
import { RateOperator, StateRates, createZeroRates } from '../rk45-solver';
import {
  fuelByKey, fuelVaporPressure, heatOfGasification, oxygenMassPerKg,
  combustionProductsPerKg, flammableGasificationFraction, hclMolesPerKg,
  pyrolysisRateConstant,
} from '../fuels';
import type { CondensedFuel } from '../fuels';
import {
  emptyGasComposition, totalMoles, GAS_PROPERTIES, T_REF, diffusivityInMixture, speciesEnergy,
} from '../gas-properties';
import { saturatedVaporEnergy } from '../water-properties';
import { steamSpecificEnergy } from './connection-hydraulics';
import { nodeGasVolume } from '../mixture-properties';
import { nodeHeatCapacity } from './rate-operators';

const SIGMA_SB = 5.67e-8;
/** Molar mass of the lumped CH2 fuel-vapour species (kg/mol) */
const M_FUEL_VAPOR = GAS_PROPERTIES.FuelVapor.molecularWeight;

/**
 * Critical flame temperature for a hydrocarbon diffusion flame (K).
 *
 * Measured, and close to fuel-independent: below roughly this the reaction
 * zone cannot outrun its own heat loss and the flame goes out. It is the
 * reason a pool fire extinguishes near 15% oxygen, and it is a property of
 * flames rather than a number chosen to make that happen.
 */
const CRITICAL_FLAME_TEMPERATURE = 1700;
/** Width of the extinction gate (K) - flames do not snuff at a sharp edge */
const EXTINCTION_WIDTH = 60;

/**
 * Mean heat capacity of flame products over 300-2000 K (J/kg-K). A mixture of
 * N2, CO2 and steam at flame temperature; the vibrational modes are well
 * excited by then, which is why it is far above the 1000 or so a cold-gas
 * value would give.
 */
const FLAME_PRODUCTS_CP = 1400;

/**
 * Fraction of the chemical heat release leaving a sooty hydrocarbon flame as
 * radiation rather than staying in the gas. ~0.3 is the standard measured
 * value for pool fires of this scale.
 */
const RADIATIVE_FRACTION = 0.3;

/** Share of the flame's radiation whose solid angle is the pool below it. */
const POOL_VIEW_FRACTION = 0.5;

/**
 * Lumped coupling between the flame's blackbody radiation and its own fuel
 * surface - see "The one calibrated constant" in the header.
 *
 * It looks absurdly small for an emissivity, and that is because it is not
 * one: most of it is the gap between the ADIABATIC flame temperature used
 * here and the far lower temperature at which a real sooty flame actually
 * radiates. A pool-fire flame radiates near 1400 K, and (1400/2294)^4 = 0.14,
 * so 0.0069/0.14 = 0.05 is the emissivity-times-view-factor this really
 * stands for - an unremarkable number. The rest is absorption in the vapour
 * layer sitting over the pool and the flame's radial non-uniformity.
 */
const SURFACE_RADIATION_COUPLING = 0.0069;

/**
 * Standard formation enthalpies of the combustion products (J/mol, CODATA).
 * Water is not a GasComposition species - it is tracked as water - so its
 * value lives here rather than in GAS_PROPERTIES alongside the others.
 */
const DHF_CO2 = -393510;
const DHF_H2O_GAS = -241826;

/**
 * Heat released burning the lumped fuel vapour, J per kg of vapour.
 *
 *     CH2 + 1.5 O2 -> CO2 + H2O
 *
 * DERIVED from formation enthalpies, not tabulated - the same route
 * reactionEnergyRelease() puts every other reaction in this codebase through.
 * Comes out at 43.8 MJ/kg, which is where gaseous alkanes measure, and
 * check-diffusion-flame.ts holds it against the condensed-phase heating
 * values in fuels.ts so the two descriptions cannot drift apart.
 */
const FUEL_VAPOR_HEAT_OF_COMBUSTION =
  (GAS_PROPERTIES.FuelVapor.formationEnthalpy - DHF_CO2 - DHF_H2O_GAS) / M_FUEL_VAPOR;

/** Smooth logistic gate, same form the combustion operator uses. */
function gateAbove(x: number, x0: number, width: number): number {
  return 1 / (1 + Math.exp(-(x - x0) / width));
}

/**
 * The burning surface a thermal node presents, if any.
 *
 * Two kinds of node burn here and they differ in exactly two ways: where the
 * area comes from, and which vaporisation law applies. A pool's area is
 * integrated state that spreads; a solid's is its own geometry, because a
 * solid burns where it is. The rate law then follows from which data the fuel
 * carries (`liquid` or `pyrolysis`), not from which record was found - so a
 * mismatch between the two is a configuration error worth failing on rather
 * than papering over.
 */
function fuelSurface(
  id: string,
  node: ThermalNode
): { fuel: CondensedFuel; area: number } | null {
  if (node.fuelPool) {
    const fuel = fuelByKey(node.fuelPool.fuel);
    if (!fuel.liquid) {
      throw new Error(
        `[DiffusionFlame] Node '${id}' holds a pool of ${fuel.label}, which does not ` +
        `evaporate. A fuel in a pool must be a liquid; a decomposing solid belongs ` +
        `in a 'combustible' record.`
      );
    }
    return { fuel, area: node.fuelPool.area };
  }
  if (node.combustible) {
    const fuel = fuelByKey(node.combustible.fuel);
    if (!fuel.pyrolysis) {
      throw new Error(
        `[DiffusionFlame] Node '${id}' is a solid combustible of ${fuel.label}, which ` +
        `has no pyrolysis kinetics. A liquid fuel belongs in a 'fuelPool' record so ` +
        `that it can spread.`
      );
    }
    if (!(node.combustible.initialMass > 0)) {
      throw new Error(
        `[DiffusionFlame] Solid combustible '${id}' has initialMass=` +
        `${node.combustible.initialMass}. Without the as-installed mass the consumed ` +
        `fraction is unknown and the burning area cannot shrink as it is used up.`
      );
    }
    // Exposed surface falls with the material remaining - see the record's doc
    return {
      fuel,
      area: node.surfaceArea * (node.mass / node.combustible.initialMass),
    };
  }
  return null;
}

export interface DiffusionFlameDiagnostics {
  nodeId: string;
  fuel: string;
  /** Burning footprint (m2) */
  area: number;
  /** kg/s of condensed fuel leaving the surface as vapour */
  vaporRate: number;
  /** kg/s of that actually burnt in the flame */
  burnRate: number;
  /** kg/s escaping unburnt into the gas */
  surplusRate: number;
  /** Chemical power released (W) - what the flame rendering reads */
  power: number;
  /** W returned to the fuel surface by flame radiation */
  feedbackPower: number;
  /** W radiated onto the structures bounding the compartment */
  radiationToStructures: number;
  /**
   * W of radiation that found no solid boundary and was given to the gas
   * instead. Should be zero in any real compartment; non-zero means the gas
   * space has no wetted structure, and the fire is heating gas with energy
   * that ought to be heating walls.
   */
  radiationUnaccounted: number;
  /**
   * Area-weighted-in-T^4 mean temperature of the solids bounding the gas
   * space (K) - the same statistic radiationSink() reports for a pebble heap,
   * so a room containing both reports one enclosure rather than two.
   */
  enclosureTemperature: number;
  flameTemperature: number;
  /** 0-1 extinction gate: 1 burning freely, 0 snuffed by vitiation */
  sustained: number;
  /** Which limb of the series chain is binding */
  diffusionLimit: number;
  energyLimit: number;
}

export class DiffusionFlameRateOperator implements RateOperator {
  name = 'DiffusionFlame';

  public diagnostics = new Map<string, DiffusionFlameDiagnostics>();

  computeRates(state: SimulationState): StateRates {
    const rates = createZeroRates();
    this.diagnostics.clear();

    for (const [id, node] of state.thermalNodes) {
      const surface = fuelSurface(id, node);
      if (!surface || !(surface.area > 0) || !(node.mass > 0)) continue;
      const { fuel, area: A } = surface;

      const gasId = node.associatedVesselNode;
      const gas = gasId ? state.flowNodes.get(gasId) : undefined;
      if (!gas) {
        throw new Error(
          `[DiffusionFlame] Pool '${id}' names gas space '${gasId}', which does not ` +
          `exist. A flame needs somewhere to take oxygen from and put its products; ` +
          `there is no default.`
        );
      }
      const ncg = gas.fluid.ncg;
      if (!ncg) continue;   // no gas at all: nothing to burn in
      requireWater(gas, 'the steam a fuel fire makes');

      const T_s = node.temperature;
      const T_gas = gas.fluid.temperature;
      const P = gas.fluid.pressure;

      // --- Gas-space composition ------------------------------------------
      const vaporWaterMass = gas.fluid.phase === 'vapor'
        ? gas.fluid.mass
        : gas.fluid.mass * (gas.fluid.quality ?? 0);
      const steamMoles = vaporWaterMass / 0.018015;
      const gasMoles = totalMoles(ncg) + steamMoles;
      if (!(gasMoles > 0)) continue;

      // Oxygen MASS fraction - the flame drags in gas by mass, not by mole
      let gasMass = steamMoles * 0.018015;
      for (const sp of Object.keys(GAS_PROPERTIES) as Array<keyof typeof GAS_PROPERTIES>) {
        const n = (ncg as unknown as Record<string, number>)[sp] ?? 0;
        if (n > 0) gasMass += n * GAS_PROPERTIES[sp].molecularWeight;
      }
      const o2MassFraction = gasMass > 0 ? (ncg.O2 * 0.032) / gasMass : 0;

      // --- Flame temperature, extinction and feedback ----------------------
      const dHc = FUEL_VAPOR_HEAT_OF_COMBUSTION;
      // Per kg of FLAMMABLE vapour: oxygenMassPerKg is per kg of condensed
      // fuel, and for a chlorinated polymer only part of that is flammable.
      const o2PerFuel = oxygenMassPerKg(fuel) / flammableGasificationFraction(fuel);

      // kg of room gas that must be dragged in per kg of flammable vapour.
      // This is the ADIABATIC flame temperature - no radiative loss taken off
      // - because the critical flame temperature below is defined against the
      // adiabatic value. In air it comes to ~2290 K, which is where
      // hydrocarbon adiabatic flame temperatures measure; a real flame
      // radiates from nearer 1400 K, and that gap lives in
      // SURFACE_RADIATION_COUPLING instead of being taken off twice.
      const ballast = o2MassFraction > 0 ? o2PerFuel / o2MassFraction : Infinity;
      const T_flame = Number.isFinite(ballast)
        ? T_gas + dHc / ((1 + ballast) * FLAME_PRODUCTS_CP)
        : T_gas;
      const sustained = gateAbove(T_flame, CRITICAL_FLAME_TEMPERATURE, EXTINCTION_WIDTH);

      // --- Radiative feedback, and why it is not simply sigma T^4 -----------
      // The flame boils off the next kilogram of fuel, so this closes the
      // loop - but it cannot be the blackbody flux alone. A flame that is
      // barely burning has barely any energy to radiate, and taking the
      // blackbody value regardless had an almost-extinguished flame returning
      // 180x the heat it was releasing.
      //
      // Two limits, in series as ever. Optically THIN: the flame can return
      // at most chi_r x (the share of its solid angle filled by the pool) of
      // what it is actually releasing. Optically THICK: a big sooty flame
      // saturates at its blackbody flux however much fuel is available.
      //
      //     1/P = 1/(chi_r F Q) + 1/P_blackbody
      //
      // Q is itself proportional to P (the feedback sets the vaporisation,
      // which sets the burning), so rather than iterate, substitute
      // Q = P x K with K = phi s dHc/L_g and solve:
      //
      //     P = P_blackbody (1 - 1/(chi_r F K))
      //
      // That bracket is the ignition criterion, and it arrives derived rather
      // than placed: a flame sustains only if the heat it can return exceeds
      // the heat of gasifying the fuel that produced it. Below that the pool
      // cannot keep its own flame fed and P goes to zero - no ignition
      // temperature anywhere.
      const flammableFraction = flammableGasificationFraction(fuel);
      const L_g = heatOfGasification(fuel, Math.min(T_s, fuel.gasificationTemperature));
      const blackbody = sustained * SURFACE_RADIATION_COUPLING * SIGMA_SB *
        (Math.pow(T_flame, 4) - Math.pow(T_s, 4));
      const gain = RADIATIVE_FRACTION * POOL_VIEW_FRACTION *
        flammableFraction * sustained * dHc / L_g;
      const qFlame = gain > 1 ? blackbody * (1 - 1 / gain) : 0;

      // --- Vaporisation: diffusion and energy limits in series --------------
      // --- Solid: Arrhenius decomposition, and nothing else -----------------
      // A polymer has no vapour pressure, so the evaporation chain below has
      // no meaning for it. Its rate is set by temperature alone, exactly as
      // the graphite and cladding oxidation rates are, and the loop still
      // closes: the flame's radiation heats the node, the heat of
      // gasification cools it, and the Arrhenius rate follows the result. No
      // energy limb is needed because the energy balance IS the regulator -
      // pyrolyse too fast and the node cools itself out of the regime.
      let mVapor: number;
      let mDiffusion = Infinity;
      let mEnergy = Infinity;
      if (fuel.pyrolysis) {
        mVapor = node.mass * pyrolysisRateConstant(fuel, T_s);
      } else {

      const D = diffusivityInMixture('FuelVapor', ncg, steamMoles, T_gas, P);
      const diameter = Math.sqrt(4 * A / Math.PI);
      // Sherwood number over the pool's own diameter. A hot pool drives its
      // own buoyant convection, Sh = 0.15 Ra^(1/3) for a heated horizontal
      // surface facing up, with the stagnant limit 2 added the way the
      // graphite operator adds it - so h_m stays finite and positive on a
      // cold pool in a still room. The purely stagnant value was ~700x too
      // small and capped a BOILING pool at 2e-6 kg/m2-s, which is what sent
      // the first version of this file four orders of magnitude wrong.
      const nu = 1.6e-5;      // m2/s - air-like kinematic viscosity
      const dT = Math.max(0, T_s - T_gas);
      const Ra = D > 0 && T_gas > 0
        ? (9.80665 * (dT / T_gas) * Math.pow(diameter, 3)) / (nu * D)
        : 0;
      const Sh = 2 + 0.15 * Math.cbrt(Ra);
      const h_m = diameter > 0 ? (Sh * D) / diameter : 0;

      // Evaporation into the gas, in Spalding form rather than as a simple
      // concentration difference. B is the mass-transfer number
      //
      //     B = (Y_s - Y_inf) / (1 - Y_s)
      //
      // and the flux goes as ln(1 + B). The (1 - Y_s) is the Stefan flow: the
      // leaving vapour blows the boundary layer away from the surface, so as
      // the surface approaches pure vapour - which is exactly boiling, where
      // P_sat reaches the total pressure - B diverges and this limb stops
      // being a constraint at all. Without it a boiling pool is pinned at a
      // diffusion rate it has physically outgrown.
      const pSat = fuelVaporPressure(fuel, T_s, P);
      const mGas = gasMoles > 0 ? gasMass / gasMoles : 0.029;
      const ySat = pSat * M_FUEL_VAPOR /
        (pSat * M_FUEL_VAPOR + Math.max(0, P - pSat) * mGas);
      const yBulk = gasMass > 0 ? (ncg.FuelVapor * M_FUEL_VAPOR) / gasMass : 0;
      const volume = nodeGasVolume(gas);
      const rhoGas = volume > 0 ? gasMass / volume : 0;
      const B = ySat < 1 ? (ySat - yBulk) / (1 - ySat) : Infinity;
      mDiffusion = B > 0
        ? (Number.isFinite(B) ? h_m * rhoGas * Math.log(1 + B) * A : Infinity)
        : 0;

      mEnergy = Math.max(0, qFlame) * A / L_g;

      mVapor = (mDiffusion > 0 || mEnergy > 0)
        ? 1 / (1 / Math.max(mDiffusion, 1e-30) + 1 / Math.max(mEnergy, 1e-30))
        : 0;

      }
      if (!(mVapor > 0)) continue;

      // The condensed fuel leaving the pool carries its inert HCl with it;
      // only the flammable part can burn.
      const mFlammable = mVapor * flammableFraction;

      // --- What the flame can actually consume ------------------------------
      // Fuel supply, gated by whether a flame survives at all; then capped by
      // the oxygen actually present so a sealed room cannot burn more than it
      // has (the inventory limit, as distinct from the vitiation limit above).
      let mBurn = mFlammable * sustained;
      const o2Available = ncg.O2 * 0.032;   // kg
      const o2Demand = mBurn * o2PerFuel;    // kg/s
      if (o2Demand > 0 && o2Available <= 0) mBurn = 0;
      const mSurplus = Math.max(0, mFlammable - mBurn);

      const power = mBurn * dHc;
      const feedbackPower = Math.max(0, qFlame) * A;

      this.diagnostics.set(id, {
        nodeId: id, fuel: fuel.label, area: A,
        vaporRate: mVapor, burnRate: mBurn, surplusRate: mSurplus,
        power, feedbackPower, flameTemperature: T_flame, sustained,
        diffusionLimit: mDiffusion, energyLimit: mEnergy,
        radiationToStructures: 0, radiationUnaccounted: 0, enclosureTemperature: T_gas,
      });

      // --- Bookkeeping ------------------------------------------------------
      // The pool loses the vaporised mass and pays its heat of gasification.
      // The flame's radiation comes back to the same surface, so the node sees
      // the difference - which is how a fire that cannot keep up with its own
      // heat feedback warms toward boiling instead of jumping there.
      const tRates = rates.thermalNodes.get(id) ?? { dTemperature: 0 };
      tRates.dMass = (tRates.dMass ?? 0) - mVapor;
      const heatCap = nodeHeatCapacity(node);
      if (heatCap > 0) {
        tRates.dTemperature += (feedbackPower - mVapor * L_g) / heatCap;
      }
      rates.thermalNodes.set(id, tRates);

      // The gas receives: combustion products, the unburnt surplus, the HCl
      // that came off with the vapour, and the heat that did not radiate away.
      const gRates = rates.flowNodes.get(gasId!) ?? { dMass: 0, dEnergy: 0 };
      if (!gRates.dNcg) gRates.dNcg = emptyGasComposition();

      // Products of what burnt. Per kg of CONDENSED fuel these come from the
      // surrogate; scale by the condensed mass that actually burnt.
      const condensedBurnt = mBurn / Math.max(flammableFraction, 1e-30);
      const prod = combustionProductsPerKg(fuel);
      gRates.dNcg.CO2 += condensedBurnt * prod.CO2;
      gRates.dNcg.O2 -= mBurn * o2PerFuel / 0.032;
      // Combustion water joins the water inventory, as it does for H2
      gRates.dMass += condensedBurnt * prod.H2O * 0.018015;

      // Surplus vapour, as lumped CH2 moles
      if (mSurplus > 0) gRates.dNcg.FuelVapor += mSurplus / M_FUEL_VAPOR;

      // HCl rides out with the vapour whether or not anything burnt
      const hcl = hclMolesPerKg(fuel);
      if (hcl > 0) gRates.dNcg.HCl += mVapor * hcl;

      // --- Where the heat goes ---------------------------------------------
      // A fire radiates about a third of its output, and that radiation lands
      // on whatever bounds the compartment - walls, ceiling, equipment - NOT
      // on the gas, which is nearly transparent to it. Only the convective
      // remainder heats the gas.
      //
      // The split over the bounding surfaces is weighted by A_i * (T_f^4 -
      // T_i^4), which is area AND temperature to the fourth - the same
      // convention radiationSink() in pebble-spill.ts uses for the heap, so
      // that two radiating sources in one room do not divide the same
      // enclosure by two different rules.
      //
      // Area alone - the lumped grey-enclosure view factor A_i/sum(A_j) - is
      // the right answer only while every surface is far colder than the
      // flame. It is wrong exactly where it matters: a wall already glowing at
      // 1200 K radiates most of it straight back, so its NET take is much
      // smaller than its area says, and in a developed compartment fire that
      // is most of the enclosure. Weighting in T^4 rather than in T matters
      // for the same reason it does for the heap - the quantity being split
      // lives inside a fourth-power law, so one hot panel against a lot of
      // cold wall is badly misstated by a linear weight.
      //
      // A surface AT the flame temperature takes nothing, and one above it
      // takes nothing rather than feeding the fire (max(0, ...)): the flame is
      // not a surface this operator can heat in reverse.
      //
      // The pool or tray itself is excluded - its own share is the feedback
      // term, already paid above.
      const radiatedTotal = RADIATIVE_FRACTION * power;
      const toStructures = Math.max(0, radiatedTotal - feedbackPower);
      const flameT4 = Math.pow(T_flame, 4);
      let weightTotal = 0;
      for (const conv of state.convectionConnections) {
        if (conv.flowNodeId !== gasId || conv.thermalNodeId === id) continue;
        const target = state.thermalNodes.get(conv.thermalNodeId);
        if (!target || !(conv.surfaceArea > 0)) continue;
        weightTotal += conv.surfaceArea *
          Math.max(0, flameT4 - Math.pow(target.temperature, 4));
      }
      let unaccounted = 0;
      let enclosureT4 = 0;
      let boundingArea = 0;
      if (toStructures > 0 && weightTotal > 0) {
        for (const conv of state.convectionConnections) {
          if (conv.flowNodeId !== gasId || conv.thermalNodeId === id) continue;
          const target = state.thermalNodes.get(conv.thermalNodeId);
          if (!target || !(conv.surfaceArea > 0)) continue;
          boundingArea += conv.surfaceArea;
          enclosureT4 += conv.surfaceArea * Math.pow(target.temperature, 4);
          const cap = nodeHeatCapacity(target);
          if (!(cap > 0)) continue;
          const weight = conv.surfaceArea *
            Math.max(0, flameT4 - Math.pow(target.temperature, 4));
          if (weight <= 0) continue;
          const share = toStructures * (weight / weightTotal);
          const tr = rates.thermalNodes.get(conv.thermalNodeId) ?? { dTemperature: 0 };
          tr.dTemperature += share / cap;
          rates.thermalNodes.set(conv.thermalNodeId, tr);
        }
      } else {
        // Either no solid bounds this gas space at all - an open atmosphere
        // node, or a bare test harness - or every surface that does has
        // reached the flame temperature and can take no more. Both leave the
        // radiation with nothing to land on, so it goes to the gas to keep the
        // books closed, and is reported rather than hidden: in a real
        // compartment this should never be where the radiation ends up.
        unaccounted = toStructures;
      }

      const toGas = Math.max(0, power - radiatedTotal) + unaccounted;
      // `power` is the heat of burning vapour at T_REF, so besides that share
      // of it the gas gets what its new species hold there, on the scales it
      // stores them on, less what the oxygen held; and what the vapour, burnt
      // or not, brought from the pool over T_REF. (They used to arrive holding
      // nothing, and cooled the gas they joined.) The pool pays, in L_g, to
      // make its vapour at the gasification temperature.
      const steam = condensedBurnt * prod.H2O * 0.018015;
      const oxygen = mBurn * o2PerFuel / 0.032, surplus = mSurplus / M_FUEL_VAPOR;
      const T_vapor = Math.max(T_s, fuel.gasificationTemperature);
      const brought = mFlammable / M_FUEL_VAPOR * (speciesEnergy('FuelVapor', T_vapor) - speciesEnergy('FuelVapor', T_REF))
        + mVapor * hcl * (speciesEnergy('HCl', T_vapor) - speciesEnergy('HCl', T_REF));
      const newSpecies = (T: number, steamEnergy: number): number => steam * steamEnergy
        + condensedBurnt * prod.CO2 * speciesEnergy('CO2', T) - oxygen * speciesEnergy('O2', T)
        + surplus * speciesEnergy('FuelVapor', T) + mVapor * hcl * speciesEnergy('HCl', T);
      const energy = toGas + brought + newSpecies(T_REF, saturatedVaporEnergy(T_REF));
      gRates.dEnergy += energy;
      if (gas.fluid.phase === 'two-phase') {
        gRates.dGasSteam = (gRates.dGasSteam ?? 0) + steam;
        // What is left to warm the gas once they are as warm as it
        gRates.dGasHeat = (gRates.dGasHeat ?? 0) + energy - newSpecies(T_gas, steamSpecificEnergy(gas));
      }
      rates.flowNodes.set(gasId!, gRates);

      const diagEntry = this.diagnostics.get(id);
      if (diagEntry) {
        diagEntry.radiationToStructures = toStructures - unaccounted;
        diagEntry.radiationUnaccounted = unaccounted;
        // Area-weighted in T^4, matching radiationSink()'s sink temperature,
        // so the two sources report the enclosure the same way
        diagEntry.enclosureTemperature = boundingArea > 0
          ? Math.pow(enclosureT4 / boundingArea, 0.25)
          : T_gas;
      }
    }

    return rates;
  }

  /**
   * A developed pool fire turns over its own surface layer in seconds, and the
   * feedback loop (hotter surface -> more vapour -> more flame -> hotter
   * surface) is the fast mode. Cap dt so no step vaporises a large fraction of
   * the remaining pool, which is the same inventory-depletion limit the
   * combustion operator applies to its hydrogen.
   */
  getMaxStableDt(state: SimulationState): number {
    let limit = Infinity;
    for (const [id, node] of state.thermalNodes) {
      const d = this.diagnostics.get(id);
      if (!d || !(d.vaporRate > 0) || !(node.mass > 0)) continue;
      limit = Math.min(limit, 0.1 * node.mass / d.vaporRate);
    }
    return limit;
  }
}
