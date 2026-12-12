/**
 * Condensed-phase fuel properties - diesel, lube oil, cable insulation.
 *
 * These are the materials that make an ORDINARY fire, as opposed to the
 * reactor-material oxidation already modelled in graphite.ts (C + O2/H2O/CO2)
 * and the cladding operator (Zr + steam/air). The distinction is not
 * cosmetic, and it is the reason this is a separate module:
 *
 *   Zr and graphite burn AT THE SURFACE. The oxidant diffuses to the solid,
 *   reacts there, and the solid's own mass carries the reaction. Those
 *   operators are rightly written as oxidant transport in series with
 *   surface kinetics.
 *
 *   A hydrocarbon does not. It GASIFIES first - heat alone cracks a polymer
 *   or boils a liquid, with no oxidant involved - and the resulting vapour
 *   burns in the gas phase, in a flame sheet standing off the surface. The
 *   solid never touches oxygen.
 *
 * WHY THAT MATTERS, AND WHY IT IS NOT A STEAM PATHWAY. Because gasification
 * needs no oxidant, a hydrocarbon in a steam atmosphere still pyrolyses: it
 * absorbs heat, emits flammable vapour, and that vapour sits unburnt until it
 * finds oxygen - possibly in another node. What it does NOT do is react with
 * the steam. Zirconium strips oxygen from water because ZrO2 is far more
 * stable than H2O; carbon manages it endothermically above ~900 K; a
 * hydrocarbon has no such driving force and needs a nickel catalyst at
 * reforming temperatures before anything happens. So there is deliberately no
 * H2O entry in the data below - not as a special case, but as an absent
 * table row. Anything looking for a steam reaction here will find nothing.
 *
 * ONE GASIFICATION LAW FOR LIQUIDS AND SOLIDS. A boiling pool and a charring
 * cable look like different physics and are usually written as different
 * models - a latent heat for one, an Arrhenius decomposition for the other.
 * They are not different here. Both are "surface absorbs net heat, surface
 * emits fuel vapour", and the standard fire-science form covers both:
 *
 *     m''_fuel = q''_net / L_g,   L_g = dH_gas + cp * (T_gas - T_surface)
 *
 * L_g is the heat of gasification: the enthalpy to break out of the condensed
 * phase, plus the sensible heat to bring the surface up to the temperature
 * where that happens. For a liquid dH_gas is the latent heat and T_gas is the
 * boiling point. For a polymer dH_gas is the decomposition enthalpy and T_gas
 * is the pyrolysis onset. SAME FORMULA, different rows - so diesel and cable
 * insulation are one mechanism and either can light the other.
 *
 * WHAT IS DERIVED RATHER THAN TABULATED. Three numbers that are usually given
 * independently (and can therefore disagree with each other) come out of the
 * surrogate formula instead:
 *   - oxygen demand per kg of fuel,
 *   - CO2 and H2O production per kg of fuel,
 *   - the stoichiometric vapour fraction in air,
 * all from CxHy + (x + y/4) O2 -> x CO2 + (y/2) H2O. They cannot drift apart
 * because there is only one source for them.
 *
 * Vapour pressure is likewise derived, from the latent heat and the boiling
 * point by Clausius-Clapeyron, rather than carrying Antoine coefficients. One
 * consequence worth stating: a FLASH POINT is then an emergent property, not
 * a datum. A cold puddle is hard to light because its surface vapour
 * concentration is below the flammable limit, and that falls out of the
 * vapour pressure; nothing here contains an ignition temperature.
 *
 * NOT MODELLED, deliberately:
 * - Chlorinated polymers (PVC). The chemistry differs in kind, not degree -
 *   roughly half the heating value of polyethylene, and HCl as a product,
 *   which is a corrosive gas this plant has no inventory for. XLPE below is
 *   the right first cable anyway, being essentially polyethylene.
 * - Soot and CO yields as tabulated fractions. Incomplete combustion is
 *   supposed to EMERGE from the diffusion flame running out of oxygen, so
 *   fixing a yield here would pre-empt the thing we want to observe.
 * - Boiling RANGE. Diesel is a cut, not a compound, so it has no single
 *   boiling point; the figure below is an effective mid-cut value, and a real
 *   pool would weather its light ends off first and climb. Flagged rather
 *   than modelled - it needs a multi-component surface, which is a bigger
 *   change than it is worth before anything is burning.
 *
 *   The cost of that is measured, not guessed: check-fuels.ts finds the
 *   emergent flash point at ~362 K against a measured 325-350 K. A flash
 *   point is set by the LIGHT ENDS, and a mid-cut surrogate necessarily
 *   under-predicts vapour pressure down there, so the model is ~15-20 K
 *   RELUCTANT to call a cold spill ignitable. The mid-cut value is kept
 *   anyway because the boiling point also sets L_g and therefore the burning
 *   rate of an established fire, which matters far more to fire size than the
 *   exact flash point does - and both numbers agree on the behaviour that
 *   actually signifies, that a cold diesel puddle needs a sustained flame
 *   rather than a spark. Fitting the surrogate to the flash point instead
 *   would buy that one number at the price of every burning rate.
 */

/** Universal gas constant (J/mol-K) - local copy to keep this module standalone */
const R_GAS_FUEL = 8.31446;

/** Atomic masses (kg/mol) */
const M_CARBON = 0.012011;
const M_HYDROGEN = 0.001008;
const M_OXYGEN = 0.015999;

/** Mole fraction of O2 in dry air - for the stoichiometric vapour fraction */
const O2_FRACTION_IN_AIR = 0.2095;

/**
 * Properties a fuel needs only if it can FLOW: a liquid in a tank and a pipe.
 *
 * Absent on a solid, which is the honest statement - a cable has no
 * viscosity and no bulk modulus. Code that needs to move a fuel hydraulically
 * must demand this and fail loudly when it is missing, rather than
 * substituting a default that would quietly let a cable flow down a pipe.
 */
export interface LiquidFuelProperties {
  /** Isobaric thermal expansion coefficient (1/K) - sets buoyancy and the
   *  temperature dependence of the pool depth. */
  thermalExpansion: number;
  /** Isothermal bulk modulus (Pa) - the pressure solver's compliance term. */
  bulkModulus: number;
  /** Andrade viscosity mu = A * exp(B/T), in Pa-s with T in K. Two
   *  parameters fitted to the two ends of the service range; oils follow
   *  this form closely enough over the ~100 K that matters here. */
  viscosityA: number;
  viscosityB: number;
  /** Surface tension against air (N/m) at the reference temperature. */
  surfaceTension: number;
}

/**
 * One condensed-phase fuel.
 *
 * `carbonAtoms`/`hydrogenAtoms` describe a SURROGATE molecule - the single
 * composition that stands in for a real mixture or polymer repeat unit. Every
 * stoichiometric quantity is computed from it, so the surrogate is the one
 * place composition is stated.
 */
export interface CondensedFuel {
  label: string;
  /** Surrogate carbon count (per molecule, or per polymer repeat unit). */
  carbonAtoms: number;
  /** Surrogate hydrogen count. */
  hydrogenAtoms: number;
  /** Density (kg/m3) at `referenceTemperature`. */
  density: number;
  /** Temperature the density and surface tension are quoted at (K). */
  referenceTemperature: number;
  /** Condensed-phase specific heat (J/kg-K). */
  specificHeat: number;
  /** Condensed-phase thermal conductivity (W/m-K) - sets how deep the
   *  flame's heat feedback penetrates, and so how much of the fuel is
   *  preheated ahead of the burning surface. */
  thermalConductivity: number;
  /**
   * Temperature at which the condensed phase gives up vapour (K): the boiling
   * point of a liquid, the pyrolysis onset of a polymer. See the header - one
   * field, because the gasification law does not care which it is.
   */
  gasificationTemperature: number;
  /**
   * Enthalpy to convert condensed phase to vapour AT the gasification
   * temperature (J/kg): latent heat of a liquid, decomposition enthalpy of a
   * polymer. The sensible heating is added separately, so this is not the
   * lumped heat of gasification.
   */
  gasificationEnthalpy: number;
  /** Lower heating value of the vapour (J/kg of fuel) - water leaves as
   *  vapour, which is the only relevant case in a fire. */
  heatOfCombustion: number;
  /** Emissivity of the burning surface, for the flame's radiative feedback. */
  emissivity: number;
  /** Present only for fuels that can flow. See LiquidFuelProperties. */
  liquid?: LiquidFuelProperties;
}

/**
 * No. 2 diesel / gas oil, as in a generator day tank.
 *
 * Surrogate C12H23: the usual diesel stand-in, H/C ~ 1.9, molar mass
 * ~167 g/mol, and it reproduces the measured 42-43 MJ/kg heating value with
 * the stoichiometry below rather than needing it fitted separately.
 */
export const DIESEL: CondensedFuel = {
  label: 'Diesel fuel',
  carbonAtoms: 12,
  hydrogenAtoms: 23,
  density: 830,
  referenceTemperature: 288,
  specificHeat: 2000,
  thermalConductivity: 0.12,
  // Effective mid-cut boiling point; the real cut runs ~450-630 K (see header)
  gasificationTemperature: 560,
  gasificationEnthalpy: 260e3,
  heatOfCombustion: 42.6e6,
  emissivity: 0.9,
  liquid: {
    thermalExpansion: 8.3e-4,
    bulkModulus: 1.5e9,
    // Fitted to 3.5e-3 Pa-s at 293 K and 0.8e-3 Pa-s at 373 K
    viscosityA: 3.59e-6,
    viscosityB: 2016,
    surfaceTension: 0.027,
  },
};

/**
 * Turbine lube oil (ISO VG 32). Two orders of magnitude more viscous than
 * diesel at room temperature, which is the whole reason it is a separate
 * entry: a lube oil spill creeps and stays thick where diesel runs and
 * thins, and the burning rate follows the area.
 *
 * It has no true boiling point - it cracks before it boils - so the
 * gasification temperature is an effective onset, the same approximation the
 * polymers below make.
 */
export const LUBE_OIL: CondensedFuel = {
  label: 'Turbine lube oil',
  carbonAtoms: 20,
  hydrogenAtoms: 42,
  density: 860,
  referenceTemperature: 288,
  specificHeat: 1900,
  thermalConductivity: 0.13,
  gasificationTemperature: 620,
  gasificationEnthalpy: 230e3,
  heatOfCombustion: 42.0e6,
  emissivity: 0.9,
  liquid: {
    thermalExpansion: 7.0e-4,
    bulkModulus: 1.6e9,
    // Fitted to 27.5e-3 Pa-s at 313 K and 5.0e-3 Pa-s at 373 K
    viscosityA: 6.93e-7,
    viscosityB: 3315,
    surfaceTension: 0.031,
  },
};

/**
 * Cross-linked polyethylene cable insulation - the solid case, and the proof
 * that the gasification law is shared: no `liquid` block, nothing else
 * special, and the diffusion flame above it is the same one that stands over
 * a diesel pool.
 *
 * Surrogate C2H4, the polyethylene repeat unit, which is exact here rather
 * than a stand-in. The decomposition enthalpy is set so that L_g at room
 * temperature lands at ~2.0 MJ/kg, where cone-calorimeter measurements of
 * polyethylene put it: 1.1e6 + 2300*(700-300) = 2.0e6.
 */
export const XLPE_INSULATION: CondensedFuel = {
  label: 'XLPE cable insulation',
  carbonAtoms: 2,
  hydrogenAtoms: 4,
  density: 930,
  referenceTemperature: 288,
  specificHeat: 2300,
  thermalConductivity: 0.4,
  gasificationTemperature: 700,
  gasificationEnthalpy: 1.1e6,
  heatOfCombustion: 43.3e6,
  emissivity: 0.92,
};

/** Molar mass of the surrogate molecule (kg/mol). */
export function fuelMolarMass(fuel: CondensedFuel): number {
  return fuel.carbonAtoms * M_CARBON + fuel.hydrogenAtoms * M_HYDROGEN;
}

/**
 * Density at temperature T (kg/m3), by thermal expansion from the reference.
 *
 * Liquids only - a solid fuel's thermal expansion is immaterial to anything
 * here (it neither sets a level nor drives buoyancy), so a solid simply
 * reports its reference density.
 */
export function fuelDensity(fuel: CondensedFuel, T: number): number {
  if (!fuel.liquid) return fuel.density;
  const dT = T - fuel.referenceTemperature;
  return fuel.density / (1 + fuel.liquid.thermalExpansion * dT);
}

/**
 * Dynamic viscosity (Pa-s) by the Andrade fit.
 *
 * Throws on a solid rather than returning anything: a caller asking a cable
 * for its viscosity has made a structural mistake, and a plausible number
 * would hide it.
 */
export function fuelViscosity(fuel: CondensedFuel, T: number): number {
  if (!fuel.liquid) {
    throw new Error(
      `[fuels] ${fuel.label} is not a liquid - it has no viscosity. ` +
      `Something is trying to make a solid fuel flow.`
    );
  }
  if (!(T > 0)) {
    throw new Error(`[fuels] Viscosity of ${fuel.label} asked at T=${T} K.`);
  }
  return fuel.liquid.viscosityA * Math.exp(fuel.liquid.viscosityB / T);
}

/**
 * Heat of gasification (J/kg) for a surface sitting at `surfaceTemperature`:
 * the enthalpy of leaving the condensed phase plus the sensible heat still
 * needed to reach the temperature where that happens.
 *
 * Note what this does on its own as a surface heats up: the sensible term
 * shrinks, L_g falls, and the same incident heat flux gasifies more fuel. A
 * fire therefore accelerates as it preheats its own fuel, with no feedback
 * term written anywhere. Once the surface reaches the gasification
 * temperature L_g is just the phase-change enthalpy.
 *
 * A surface driven ABOVE the gasification temperature would give an L_g below
 * the phase-change enthalpy, which is unphysical - it cannot cost less than
 * the bond breaking. It also cannot happen at a freely gasifying surface,
 * because the gasification itself pins the temperature there (the same way a
 * boiling pool sits at its boiling point however hard you heat it). If it
 * does happen, the surface energy balance upstream is wrong, so say so
 * instead of returning a number that would silently overstate the burn.
 */
export function heatOfGasification(fuel: CondensedFuel, surfaceTemperature: number): number {
  const sensible = fuel.specificHeat * (fuel.gasificationTemperature - surfaceTemperature);
  if (sensible < 0) {
    throw new Error(
      `[fuels] ${fuel.label} surface at ${surfaceTemperature.toFixed(1)} K is above its ` +
      `gasification temperature (${fuel.gasificationTemperature} K). A gasifying surface ` +
      `pins itself at that temperature, so the surface energy balance that produced this ` +
      `is wrong - it is not clamping the surface to the gasification plateau.`
    );
  }
  return fuel.gasificationEnthalpy + sensible;
}

/**
 * Moles of O2 needed to burn one kg of fuel vapour completely.
 * CxHy + (x + y/4) O2 -> x CO2 + (y/2) H2O.
 */
export function oxygenMolesPerKg(fuel: CondensedFuel): number {
  const perMole = fuel.carbonAtoms + fuel.hydrogenAtoms / 4;
  return perMole / fuelMolarMass(fuel);
}

/** Mass of O2 (kg) needed to burn one kg of fuel vapour completely. */
export function oxygenMassPerKg(fuel: CondensedFuel): number {
  return oxygenMolesPerKg(fuel) * 2 * M_OXYGEN;
}

/**
 * Complete-combustion products, in moles per kg of fuel vapour burnt.
 *
 * The CO2 here is what a fully oxidised flame makes. A flame short of oxygen
 * makes CO instead, and that split is left to the combustion operator, where
 * the oxygen balance actually lives - see the header.
 */
export function combustionProductsPerKg(fuel: CondensedFuel): { CO2: number; H2O: number } {
  const M = fuelMolarMass(fuel);
  return {
    CO2: fuel.carbonAtoms / M,
    H2O: (fuel.hydrogenAtoms / 2) / M,
  };
}

/**
 * Stoichiometric fuel-vapour mole fraction in air.
 *
 * The anchor the flammable range sits around: a hydrocarbon's lower limit is
 * roughly half this and its upper limit a few times it. Returned exactly from
 * the surrogate so that the combustion operator can place its limits relative
 * to a derived quantity rather than carrying a tabulated LFL per fuel.
 */
export function stoichiometricVaporFraction(fuel: CondensedFuel): number {
  const o2PerFuelMole = fuel.carbonAtoms + fuel.hydrogenAtoms / 4;
  const airPerFuelMole = o2PerFuelMole / O2_FRACTION_IN_AIR;
  return 1 / (1 + airPerFuelMole);
}

/**
 * Saturation vapour pressure (Pa) over a liquid fuel at temperature T, by
 * Clausius-Clapeyron anchored at the boiling point:
 *
 *     ln(P/P0) = -(dH_vap * M / R) * (1/T - 1/T_b)
 *
 * Latent heat is taken as constant over the range, which is the standard
 * single-parameter form and is adequate well below the critical point.
 *
 * This is what makes a flash point emergent: the surface vapour fraction is
 * P_sat/P_total, and a puddle too cold to put a flammable mixture over itself
 * will not light however long an ignition source sits on it - without any
 * flash-point datum existing.
 *
 * Solids get no vapour pressure: a polymer does not evaporate, it decomposes,
 * and its vapour is fragments that did not exist until the bonds broke. Any
 * number here would be fiction, so it throws.
 */
export function fuelVaporPressure(
  fuel: CondensedFuel,
  T: number,
  referencePressure = 101325
): number {
  if (!fuel.liquid) {
    throw new Error(
      `[fuels] ${fuel.label} is a decomposing solid, not an evaporating liquid - ` +
      `it has no vapour pressure. Its gasification rate comes from the surface ` +
      `heat balance, not from a saturation condition.`
    );
  }
  if (!(T > 0)) {
    throw new Error(`[fuels] Vapour pressure of ${fuel.label} asked at T=${T} K.`);
  }
  const exponent = -(fuel.gasificationEnthalpy * fuelMolarMass(fuel) / R_GAS_FUEL) *
    (1 / T - 1 / fuel.gasificationTemperature);
  return referencePressure * Math.exp(exponent);
}

/** Every fuel this module knows, for UI pickers and round-trip tests. */
export const ALL_FUELS: readonly CondensedFuel[] = [DIESEL, LUBE_OIL, XLPE_INSULATION];
