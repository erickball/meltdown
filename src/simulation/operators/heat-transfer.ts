/**
 * Initial fluid state from declared conditions (T, P, phase, quality, NCG).
 *
 * This file used to hold the forward-Euler conduction / convection / fluid
 * state operators as well. The RK45 rate and constraint operators in
 * rate-operators.ts replaced them; only the state builder remains.
 */

import { coolantById, type CoolantId, WATER } from '../coolant';
import { seedAerosolCount } from '../aerosol';
import { FluidState } from '../types';
import { vapourSpace } from '../mixture-properties';
import { type GasSpecies, emptyGasComposition, R_GAS, ALL_GAS_SPECIES, mixtureEnergy } from '../gas-properties';

/**
 * NCG initial condition as partial pressures in bar.
 * Used for specifying initial gas content in components.
 */
export interface NcgPartialPressures {
  N2?: number;   // bar
  O2?: number;
  H2?: number;
  He?: number;
  CO?: number;
  CO2?: number;
  Xe?: number;
  Ar?: number;
  CsI?: number;  // fission-product aerosol (never a sensible initial fill)
  AeroN?: number;  // its particle count (never a sensible initial fill)
  FuelVapor?: number;  // fire product (never a sensible initial fill)
  HCl?: number;        // fire product (never a sensible initial fill)
}

// ============================================================================
// Utility function to initialize fluid state from T, P, phase
// ============================================================================

/**
 * Create a FluidState from temperature, pressure, phase, and volume
 * Calculates mass and internal energy for the new energy-conserving formulation
 */
/**
 * Create a FluidState with proper density calculation for the given conditions.
 *
 * @param temperature - Temperature in Kelvin
 * @param pressure - Steam/water pressure in Pascals (NOT including NCG partial pressure)
 * @param phase - Phase of the fluid
 * @param quality - Vapor mass fraction (0-1, only meaningful for two-phase)
 * @param volume - Volume in m³
 * @param ncgPartialPressures - Optional NCG content as partial pressures in bar
 * @returns FluidState with calculated mass, energy, and optionally NCG moles
 */
export function createFluidState(
  temperature: number,
  pressure: number,
  phase: 'liquid' | 'two-phase' | 'vapor',
  quality: number,
  volume: number,
  ncgPartialPressures?: NcgPartialPressures,
  coolantId?: CoolantId
): FluidState {
  const coolant = coolantById(coolantId);
  // Calculate density based on phase
  let density: number, liquidEnergy = NaN;

  if (phase === 'liquid') {
    // The density and energy whose state is this temperature and pressure
    const at = coolant.liquidAt(temperature, pressure);
    density = at.density;
    liquidEnergy = at.specificEnergy;
  } else if (phase === 'vapor') {
    // For vapor, use ideal gas with given pressure
    // ρ = P / (R * T), with R = 461.5 J/kg-K for water vapor
    const R_VAPOR = coolant === WATER ? 461.5 : R_GAS / coolant.molarMass;
    density = pressure / (R_VAPOR * temperature);

    // Check if this is superheated steam (P < P_sat at this T)
    const P_sat = coolant.saturationPressure(temperature);
    if (pressure < P_sat * 0.99) {
      // Superheated steam. Invert the steam tables for the (u, v) that
      // actually reads back as this (T, P) - see water-inverse.ts.
      //
      // The old closed form here was ideal-gas density plus
      //   u = u_g(T_sat(P)) + 1500*(T - T_sat(P))
      // which is the same crude caloric fit that used to sit in the NCG
      // mixture solve, and it is wrong by the same kind of margin: a node
      // declared "6 MPa, 700 K" was built with an energy whose temperature
      // reads back as 626 K. Every superheated node therefore started with a
      // ~70 K step that the solver had to absorb in the first milliseconds -
      // worse at high pressure, where steam is least ideal, which is exactly
      // where a once-through SG or a main steam line lives.
      let specificEnergy: number;
      const inverted = coolant.superheatedFromTP(temperature, pressure);
      if (inverted) {
        density = 1 / inverted.specificVolume;
        specificEnergy = inverted.specificEnergy;
      } else {
        // Fall back to the closed form, but SAY SO - a silent fallback here
        // reintroduces the initialization step it exists to avoid.
        if (coolant !== WATER) {
          throw new Error(`[createFluidState] no ${coolant.name} vapour at ${temperature} K and ${pressure} Pa`);
        }
        const T_sat = coolant.saturationTemperature(pressure);
        const u_sat_g = coolant.saturatedVaporEnergy(T_sat);
        specificEnergy = u_sat_g + 1500 * (temperature - T_sat);
        console.warn(
          `[createFluidState] Could not invert the steam tables for superheated vapour at ` +
          `T=${temperature.toFixed(1)}K, P=${(pressure / 1e5).toFixed(3)}bar - falling back to the ` +
          `ideal-gas/linear-cv estimate. This node will start with a temperature step.`
        );
      }

      const mass = density * volume;
      const internalEnergy = mass * specificEnergy;

      // Create fluid state for superheated vapor
      const fluidState: FluidState = {
        mass,
        internalEnergy,
        temperature,
        pressure,
        phase,
        quality,
      };
      if (coolantId !== undefined) fluidState.coolant = coolantId;

      // Add NCG if specified (a gas-only node: the gas has the whole volume)
      fluidState.gasVolume = volume;
      if (ncgPartialPressures && Object.keys(ncgPartialPressures).length > 0) {
        const ncg = emptyGasComposition();
        let hasNcg = false;
        let totalNcgPressure = 0; // Pa

        for (const species of ALL_GAS_SPECIES) {
          const P_bar = ncgPartialPressures[species as GasSpecies];
          if (P_bar && P_bar > 0) {
            const P_Pa = P_bar * 1e5; // bar to Pa
            // n = PV / RT
            const moles = (P_Pa * volume) / (R_GAS * temperature);
            ncg[species as GasSpecies] = moles;
            totalNcgPressure += P_Pa;
            hasNcg = true;
          }
        }

        if (hasNcg) {
          seedAerosolCount(ncg); // aerosol somebody put there by hand has no size of its own
          fluidState.ncg = ncg;
          // Add NCG partial pressure to total pressure (Dalton's law)
          fluidState.pressure += totalNcgPressure;
          // Add the NCG's internal energy from the caloric model, so this is
          // exactly what the state solve will read back out of it.
          // This is crucial - without it, subtracting NCG energy later would go negative
          fluidState.internalEnergy += mixtureEnergy(ncg, temperature);
        }
      }

      return fluidState;
    }
  } else {
    // Two-phase mixture - pressure is locked to saturation
    const rho_f = coolant.saturatedLiquidDensity(temperature);
    const rho_g = coolant.saturatedVaporDensity(temperature);
    density = 1 / (quality / rho_g + (1 - quality) / rho_f);
  }

  const mass = density * volume;
  const specificEnergy = phase === 'liquid' ? liquidEnergy : coolant.energyFromTemperature(temperature, phase, quality);
  const internalEnergy = mass * specificEnergy;

  // Create base fluid state
  const fluidState: FluidState = {
    mass,
    internalEnergy,
    temperature,
    pressure,
    phase,
    quality,
  };
  if (coolantId !== undefined) fluidState.coolant = coolantId;

  // The room the gas has: what the liquid leaves it. A declared partial
  // pressure means that pressure IN THAT ROOM, so the moles follow from the
  // vapour space, not the node - a 78%-full tank with "0.79 bar of N2" holds
  // 0.79 bar of N2 over its water, and a liquid-full node with a gas partial
  // holds only the little the gas can squeeze room for (see vapourSpace).
  const liquidMass = phase === 'vapor' ? 0 : mass * (1 - Math.max(0, Math.min(1, phase === 'liquid' ? 0 : quality)));
  const Ts = phase === 'liquid' ? coolant.liquidSaturationTemperature(specificEnergy) : temperature;
  const liquidVolume0 = liquidMass > 0 ? liquidMass / coolant.saturatedLiquidDensity(Ts) : 0;
  fluidState.gasVolume = vapourSpace(liquidVolume0, volume, 0, temperature, coolant);

  // Add NCG if specified
  if (ncgPartialPressures && Object.keys(ncgPartialPressures).length > 0) {
    // Convert partial pressures (bar) to moles using ideal gas law over the
    // vapour space: n = P V_gas / RT. The gas's own pressure opens a little
    // more room by squeezing the liquid (the same balance vapourSpace solves
    // the other way round).
    const ncg = emptyGasComposition();
    let hasNcg = false;
    let totalNcgPressure = 0; // Pa
    for (const species of ALL_GAS_SPECIES) {
      const P_bar = ncgPartialPressures[species as GasSpecies];
      if (P_bar && P_bar > 0) totalNcgPressure += P_bar * 1e5;
    }
    const free = Math.max(0, volume - liquidVolume0);
    const gasVolume = liquidVolume0 > 0
      ? free + liquidVolume0 * (1 - 1 / (1 + coolant.liquidSqueeze(Ts, totalNcgPressure)))
      : volume;
    totalNcgPressure = 0;

    for (const species of ALL_GAS_SPECIES) {
      const P_bar = ncgPartialPressures[species as GasSpecies];
      if (P_bar && P_bar > 0) {
        const P_Pa = P_bar * 1e5; // bar to Pa
        const moles = (P_Pa * gasVolume) / (R_GAS * temperature);
        ncg[species as GasSpecies] = moles;
        totalNcgPressure += P_Pa;
        hasNcg = true;
      }
    }

    if (hasNcg) {
      seedAerosolCount(ncg); // aerosol somebody put there by hand has no size of its own
      fluidState.ncg = ncg;
      fluidState.gasVolume = gasVolume;
      // Add NCG partial pressure to total pressure (Dalton's law)
      // This makes the pressure field consistent with what constraint operator expects
      fluidState.pressure += totalNcgPressure;
      // Add the NCG's internal energy from the caloric model, so this is
      // exactly what the state solve will read back out of it.
      // This is crucial - without it, subtracting NCG energy later would go negative
      fluidState.internalEnergy += mixtureEnergy(ncg, temperature);
    }
  }

  return fluidState;
}
