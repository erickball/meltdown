/**
 * Gas Properties Module
 *
 * Provides thermodynamic properties and utility functions for non-condensible gases (NCGs).
 * These gases can accumulate in containment, accumulators, or leak into the primary system.
 *
 * Species supported:
 * - N₂ (nitrogen) - air component, inert blanket gas
 * - O₂ (oxygen) - air component
 * - H₂ (hydrogen) - from cladding oxidation, radiolysis
 * - He (helium) - advanced reactor coolant, cover gas
 * - CO (carbon monite) - from MCCI
 * - CO₂ (carbon dioxide) - advanced reactor coolant, from MCCI
 * - Xe (xenon) - fission product gas
 * - Ar (argon) - inert cover gas
 * - CsI (cesium iodide) - volatile fission-product AEROSOL. Not a real gas:
 *   it rides the gas flow like one (which is how aerosols move), its moles
 *   are tiny so its pressure contribution is negligible, and reusing the NCG
 *   machinery gives radionuclide transport through breaks, valves, and
 *   containment for free. Deposition/plate-out is not modeled.
 */

// ============================================================================
// Gas Species and Composition Types
// ============================================================================

/**
 * Gas species identifiers.
 * Each species has distinct thermodynamic properties.
 */
export type GasSpecies = 'N2' | 'O2' | 'H2' | 'He' | 'CO' | 'CO2' | 'Xe' | 'Ar' | 'CsI';

/**
 * All supported gas species in order.
 */
export const ALL_GAS_SPECIES: readonly GasSpecies[] = ['N2', 'O2', 'H2', 'He', 'CO', 'CO2', 'Xe', 'Ar', 'CsI'] as const;

/**
 * Gas composition - moles of each species present.
 * Using moles (not mass) simplifies ideal gas law calculations.
 */
export interface GasComposition {
  N2: number;   // mol - nitrogen
  O2: number;   // mol - oxygen
  H2: number;   // mol - hydrogen
  He: number;   // mol - helium
  CO: number;   // mol - carbon monoxide
  CO2: number;  // mol - carbon dioxide
  Xe: number;   // mol - xenon
  Ar: number;   // mol - argon
  CsI: number;  // mol - cesium iodide aerosol (radioactive fission product)
}

/**
 * Create an empty gas composition (all zeros).
 */
export function emptyGasComposition(): GasComposition {
  return {
    N2: 0,
    O2: 0,
    H2: 0,
    He: 0,
    CO: 0,
    CO2: 0,
    Xe: 0,
    Ar: 0,
    CsI: 0
  };
}

/**
 * Create a gas composition with specified amounts, defaulting others to zero.
 */
export function createGasComposition(partial: Partial<GasComposition>): GasComposition {
  return { ...emptyGasComposition(), ...partial };
}

/**
 * Clone a gas composition. Spread over an empty composition so states saved
 * before a species existed (e.g. CsI) come back with explicit zeros.
 */
export function cloneGasComposition(comp: GasComposition): GasComposition {
  return { ...emptyGasComposition(), ...comp };
}

// ============================================================================
// Gas Properties Data
// ============================================================================

/**
 * Physical properties for each gas species.
 */
export interface GasPropertyData {
  /** Molecular weight in kg/mol */
  molecularWeight: number;
  /** Specific heat at constant pressure (Cp) in J/(mol·K) at ~300K */
  cp: number;
  /** Specific heat at constant volume (Cv) in J/(mol·K) at ~300K */
  cv: number;
  /** Heat capacity ratio γ = Cp/Cv */
  gamma: number;
  /** Display color for rendering (CSS color string) */
  color: string;
  /** Human-readable name */
  name: string;
  /** Chemical formula for display */
  formula: string;
}

/**
 * Gas properties table.
 * Cp and Cv values are approximate at ~300K and 1 atm.
 * For accurate high-temperature calculations, temperature-dependent correlations
 * should be used, but these are sufficient for initial implementation.
 */
export const GAS_PROPERTIES: Record<GasSpecies, GasPropertyData> = {
  N2: {
    molecularWeight: 0.028014,  // kg/mol
    cp: 29.12,                  // J/(mol·K)
    cv: 20.81,                  // J/(mol·K)
    gamma: 1.40,
    color: '#b8b8c8',           // pale gray with slight blue tint
    name: 'Nitrogen',
    formula: 'N₂'
  },
  O2: {
    molecularWeight: 0.032,     // kg/mol
    cp: 29.38,                  // J/(mol·K)
    cv: 21.07,                  // J/(mol·K)
    gamma: 1.39,
    color: '#d05050',           // red
    name: 'Oxygen',
    formula: 'O₂'
  },
  H2: {
    molecularWeight: 0.002016,  // kg/mol
    cp: 28.84,                  // J/(mol·K)
    cv: 20.52,                  // J/(mol·K)
    gamma: 1.41,
    color: '#80c080',           // green
    name: 'Hydrogen',
    formula: 'H₂'
  },
  He: {
    molecularWeight: 0.004003,  // kg/mol
    cp: 20.79,                  // J/(mol·K) - monatomic, Cp = 5/2 R
    cv: 12.47,                  // J/(mol·K) - monatomic, Cv = 3/2 R
    gamma: 1.67,                // monatomic
    color: '#c080c0',           // purple
    name: 'Helium',
    formula: 'He'
  },
  CO: {
    molecularWeight: 0.028010,  // kg/mol
    cp: 29.14,                  // J/(mol·K)
    cv: 20.83,                  // J/(mol·K)
    gamma: 1.40,
    color: '#404040',           // dark gray (almost black)
    name: 'Carbon Monoxide',
    formula: 'CO'
  },
  CO2: {
    molecularWeight: 0.044009,  // kg/mol
    cp: 37.11,                  // J/(mol·K) - triatomic, higher
    cv: 28.80,                  // J/(mol·K)
    gamma: 1.29,                // lower for polyatomic
    color: '#808080',           // medium gray
    name: 'Carbon Dioxide',
    formula: 'CO₂'
  },
  Xe: {
    molecularWeight: 0.131293,  // kg/mol
    cp: 20.79,                  // J/(mol·K) - monatomic
    cv: 12.47,                  // J/(mol·K)
    gamma: 1.67,                // monatomic
    color: '#a0a0d0',           // light blue-gray
    name: 'Xenon',
    formula: 'Xe'
  },
  Ar: {
    molecularWeight: 0.039948,  // kg/mol
    cp: 20.79,                  // J/(mol·K) - monatomic
    cv: 12.47,                  // J/(mol·K)
    gamma: 1.67,                // monatomic
    color: '#d0a0d0',           // light purple
    name: 'Argon',
    formula: 'Ar'
  },
  CsI: {
    molecularWeight: 0.2598,    // kg/mol
    cp: 20.79,                  // J/(mol·K) - treated as monatomic (thermal role negligible)
    cv: 12.47,                  // J/(mol·K)
    gamma: 1.67,
    color: '#ff30c0',           // hot magenta - radioactive aerosol, meant to alarm
    name: 'Cesium Iodide (fission products)',
    formula: 'CsI'
  }
};

// ============================================================================
// Transport Properties (thermal conductivity, viscosity)
// ============================================================================

/**
 * Transport properties at 300 K with power-law temperature scaling:
 *   k(T) = k300 * (T/300)^0.75,  mu(T) = mu300 * (T/300)^0.7
 * Good to ~±10% over 300-1500 K - plenty for heat-transfer correlations.
 * Helium and hydrogen conduct ~5-7x better than steam or air, which is why
 * they make good reactor coolants.
 */
const GAS_TRANSPORT: Record<GasSpecies, { k300: number; mu300: number }> = {
  N2:  { k300: 0.0259, mu300: 1.78e-5 },
  O2:  { k300: 0.0263, mu300: 2.06e-5 },
  H2:  { k300: 0.186,  mu300: 0.89e-5 },
  He:  { k300: 0.152,  mu300: 1.99e-5 },
  CO:  { k300: 0.0250, mu300: 1.77e-5 },
  CO2: { k300: 0.0166, mu300: 1.49e-5 },
  Xe:  { k300: 0.0057, mu300: 2.30e-5 },
  Ar:  { k300: 0.0177, mu300: 2.26e-5 },
  CsI: { k300: 0.005,  mu300: 2.30e-5 }, // aerosol - never thermally significant
};

/**
 * Mixture thermal conductivity (W/m-K) at temperature T, mole-fraction
 * weighted (crude vs. Wilke's rule but fine for correlation-grade work).
 */
export function mixtureThermalConductivity(comp: GasComposition, T_K: number): number {
  const total = totalMoles(comp);
  if (total <= 0) return 0.026; // air-like default
  let k = 0;
  for (const species of ALL_GAS_SPECIES) {
    if ((comp[species] ?? 0) > 0) k += ((comp[species] ?? 0) / total) * GAS_TRANSPORT[species].k300;
  }
  return k * Math.pow(Math.max(200, T_K) / 300, 0.75);
}

/**
 * Mixture dynamic viscosity (Pa·s) at temperature T, mole-fraction weighted.
 */
export function mixtureViscosity(comp: GasComposition, T_K: number): number {
  const total = totalMoles(comp);
  if (total <= 0) return 1.8e-5; // air-like default
  let mu = 0;
  for (const species of ALL_GAS_SPECIES) {
    if ((comp[species] ?? 0) > 0) mu += ((comp[species] ?? 0) / total) * GAS_TRANSPORT[species].mu300;
  }
  return mu * Math.pow(Math.max(200, T_K) / 300, 0.7);
}

/**
 * Heat capacity of steam sharing a vapour space with gas, per mole and per
 * kilogram (37 J/mol-K over 18.015 g/mol): the one figure the wall-film
 * blend, a bundle's gas march and the pricing of a draw offset from its
 * donor's temperature all carry their steam at.
 */
export const STEAM_IN_GAS_CP_MOLAR = 37;
export const STEAM_IN_GAS_CP = STEAM_IN_GAS_CP_MOLAR / 0.018015;

// ============================================================================
// Universal Gas Constant
// ============================================================================

/** Universal gas constant in J/(mol·K) */
export const R_GAS = 8.31446;

// ============================================================================
// Molecular Diffusion
// ============================================================================

/**
 * A diffusing species: any non-condensable, or steam. Steam is not a
 * GasSpecies (water is tracked as a fluid, not an NCG) but it is an oxidant
 * and a diffusing partner, so the diffusion routines accept it by name.
 */
export type DiffusingSpecies = GasSpecies | 'H2O';

/**
 * Fuller-Schettler-Giddings diffusion volumes (dimensionless), the standard
 * tabulated values from Fuller et al. (1966).
 *
 * These characterise how much space a molecule sweeps out as it diffuses.
 * They are what let us compute binary diffusivity from first principles
 * instead of tabulating every pair - which matters here because gas-cooled
 * reactor accidents mix helium, air, steam, CO and CO2 in proportions no
 * lookup table would anticipate.
 */
export const FULLER_DIFFUSION_VOLUMES: Record<DiffusingSpecies, number> = {
  He:  2.67,
  H2:  6.12,
  H2O: 13.1,
  O2:  16.3,
  Ar:  16.2,
  CO:  18.0,
  N2:  18.5,
  CO2: 26.9,
  Xe:  32.7,
  // Fuller tabulates iodine (29.8) but not caesium. This is an estimate
  // from the alkali's size and is the one entry here that is not a
  // published value. CsI is modelled as a depositing aerosol, not a
  // diffusing reactant, so nothing currently depends on it - if something
  // ever does, replace this with a measured value first.
  CsI: 70,
};

/** Molecular weight (kg/mol) of any diffusing species, steam included. */
export function speciesMolecularWeight(species: DiffusingSpecies): number {
  return species === 'H2O' ? 0.018015 : GAS_PROPERTIES[species].molecularWeight;
}

/**
 * Binary gas diffusivity (m²/s) from the Fuller correlation.
 *
 *   D_AB = 1.43e-7 T^1.75 / (P M_AB^0.5 (v_A^1/3 + v_B^1/3)^2)
 *
 * with T in K, P in bar, M_AB = 2/(1/M_A + 1/M_B) in g/mol. Accurate to
 * ~5-10% across the range reactor accidents visit.
 *
 * Two dependencies matter physically. D ~ T^1.75 means diffusion-limited
 * chemistry accelerates as things heat up; D ~ 1/P means it accelerates as
 * a vessel depressurises. Both fall out of the correlation rather than
 * being asserted, which is why a depressurised hot core is the worst case
 * for oxidation without anything special-casing that condition.
 */
export function binaryDiffusivity(
  a: DiffusingSpecies,
  b: DiffusingSpecies,
  T_K: number,
  P_Pa: number,
): number {
  if (!(T_K > 0) || !(P_Pa > 0)) {
    throw new Error(
      `[GasProperties] binaryDiffusivity(${a}, ${b}) needs a positive temperature ` +
      `and pressure, got T=${T_K} K, P=${P_Pa} Pa. Diffusivity diverges as either ` +
      `goes to zero, so there is no meaningful value to return here.`
    );
  }
  const M_a = speciesMolecularWeight(a) * 1000; // g/mol
  const M_b = speciesMolecularWeight(b) * 1000;
  const M_ab = 2 / (1 / M_a + 1 / M_b);
  const vSum = Math.pow(FULLER_DIFFUSION_VOLUMES[a], 1 / 3) +
    Math.pow(FULLER_DIFFUSION_VOLUMES[b], 1 / 3);
  const P_bar = P_Pa / 1e5;
  // 0.00143 cm²/s in the original units; 1e-4 converts cm²/s to m²/s.
  return 1e-4 * (0.00143 * Math.pow(T_K, 1.75)) /
    (P_bar * Math.sqrt(M_ab) * vSum * vSum);
}

/**
 * Diffusivity of one species through a multicomponent mixture (m²/s), by
 * Blanc's law: the mixture resistance is the mole-fraction-weighted sum of
 * the binary resistances.
 *
 * @param species     the diffusing species
 * @param comp        non-condensable inventory (mol)
 * @param steamMoles  steam in the same volume (mol) - a real diffusion
 *                    partner, and the other graphite oxidant
 */
export function diffusivityInMixture(
  species: DiffusingSpecies,
  comp: GasComposition,
  steamMoles: number,
  T_K: number,
  P_Pa: number,
): number {
  const partners: Array<[DiffusingSpecies, number]> = [];
  for (const s of ALL_GAS_SPECIES) {
    if (s !== species && (comp[s] ?? 0) > 0) partners.push([s, comp[s] ?? 0]);
  }
  if (species !== 'H2O' && steamMoles > 0) partners.push(['H2O', steamMoles]);

  const partnerTotal = partners.reduce((sum, [, n]) => sum + n, 0);
  if (partnerTotal <= 0) {
    // Nothing to diffuse THROUGH but itself. Self-diffusion is the correct
    // physical limit here, not an error: a bed filled with pure oxygen
    // still transports oxygen, just by self-diffusion.
    return binaryDiffusivity(species, species, T_K, P_Pa);
  }

  let resistance = 0;
  for (const [s, n] of partners) {
    resistance += (n / partnerTotal) / binaryDiffusivity(species, s, T_K, P_Pa);
  }
  return 1 / resistance;
}

/**
 * Knudsen diffusivity (m²/s) inside a pore of radius r.
 *
 *   D_K = (2/3) r sqrt(8RT/(pi M))
 *
 * When the pore is narrower than the mean free path, molecules collide with
 * the walls more often than with each other and transport stops depending
 * on pressure at all. This is why a depressurised graphite block does not
 * simply oxidise proportionally faster forever: bulk diffusion rises as 1/P
 * until the Knudsen limit takes over and caps it - a ceiling that emerges
 * from the two resistances in series rather than from any imposed limit.
 */
export function knudsenDiffusivity(
  poreRadius: number,
  T_K: number,
  molecularWeight: number,
): number {
  return (2 / 3) * poreRadius *
    Math.sqrt((8 * R_GAS * T_K) / (Math.PI * molecularWeight));
}

/**
 * Effective diffusivity through a porous solid (m²/s).
 *
 * Bosanquet puts bulk and Knudsen diffusion in series (the slower one
 * dominates, smoothly), and the Bruggeman relation D_eff = eps^1.5 D_pore
 * supplies the tortuosity correction without a fitted parameter - the pore
 * network is longer and narrower than a straight channel, and porosity
 * alone sets how much.
 */
export function effectivePoreDiffusivity(
  bulkDiffusivity: number,
  knudsenDiff: number,
  porosity: number,
): number {
  const poreD = 1 / (1 / bulkDiffusivity + 1 / knudsenDiff);
  return Math.pow(porosity, 1.5) * poreD;
}

// ============================================================================
// Gas Composition Calculations
// ============================================================================

/**
 * Get the total number of moles in a gas composition.
 */
export function totalMoles(comp: GasComposition): number {
  let sum = 0;
  for (const species of ALL_GAS_SPECIES) {
    sum += comp[species] ?? 0;
  }
  return sum;
}

/**
 * Get the mole fraction of a specific species.
 * Returns 0 if total moles is 0.
 */
export function moleFraction(comp: GasComposition, species: GasSpecies): number {
  const total = totalMoles(comp);
  if (total <= 0) return 0;
  return (comp[species] ?? 0) / total;
}

/**
 * Get mole fractions for all species.
 */
export function allMoleFractions(comp: GasComposition): Record<GasSpecies, number> {
  const total = totalMoles(comp);
  const fractions: Partial<Record<GasSpecies, number>> = {};
  for (const species of ALL_GAS_SPECIES) {
    fractions[species] = total > 0 ? (comp[species] ?? 0) / total : 0;
  }
  return fractions as Record<GasSpecies, number>;
}

/**
 * Get the total mass of a gas composition in kg.
 */
export function totalMass(comp: GasComposition): number {
  let mass = 0;
  for (const species of ALL_GAS_SPECIES) {
    mass += (comp[species] ?? 0) * GAS_PROPERTIES[species].molecularWeight;
  }
  return mass;
}

/**
 * Get the average molecular weight of the mixture in kg/mol.
 * Returns 0 if no gas present.
 */
export function averageMolecularWeight(comp: GasComposition): number {
  const total = totalMoles(comp);
  if (total <= 0) return 0;
  return totalMass(comp) / total;
}

/**
 * Get the mixture Cp in J/(mol·K) using mole-fraction weighting.
 */
export function mixtureCp(comp: GasComposition): number {
  const total = totalMoles(comp);
  if (total <= 0) return 0;

  let cpSum = 0;
  for (const species of ALL_GAS_SPECIES) {
    cpSum += (comp[species] ?? 0) * GAS_PROPERTIES[species].cp;
  }
  return cpSum / total;
}

/**
 * Get the mixture Cv in J/(mol·K) using mole-fraction weighting.
 */
export function mixtureCv(comp: GasComposition): number {
  const total = totalMoles(comp);
  if (total <= 0) return 0;

  let cvSum = 0;
  for (const species of ALL_GAS_SPECIES) {
    cvSum += (comp[species] ?? 0) * GAS_PROPERTIES[species].cv;
  }
  return cvSum / total;
}

/**
 * Internal energy one mole of a species holds at T (J/mol), on exactly the
 * n*Cv*T scale a flow node reads its temperature back from
 * (solveMixtureState). Any reaction that creates or destroys gas molecules
 * has to price them with this, or the new moles arrive at absolute zero and
 * cool the node that made them. Using the same Cv the state solve uses is
 * what makes energy put into a node come back out as the temperature
 * intended - so this deliberately shares GAS_PROPERTIES[].cv rather than
 * carrying its own table.
 */
export function speciesEnergy(species: GasSpecies, T: number): number {
  return GAS_PROPERTIES[species].cv * T;
}

/**
 * Get the mixture gamma (Cp/Cv) using mole-fraction weighting.
 */
export function mixtureGamma(comp: GasComposition): number {
  const cp = mixtureCp(comp);
  const cv = mixtureCv(comp);
  if (cv <= 0) return 1.4;  // Default to air-like value
  return cp / cv;
}

/**
 * Calculate sound speed in an NCG mixture (no steam).
 * c = sqrt(gamma * R * T / M)
 *
 * For ideal gas mixtures, sound speed depends on:
 * - gamma (Cp/Cv) of the mixture
 * - Temperature
 * - Average molecular weight of the mixture
 *
 * @param comp - Gas composition (moles)
 * @param T_K - Temperature in Kelvin
 * @returns Sound speed in m/s
 */
export function ncgSoundSpeed(comp: GasComposition, T_K: number): number {
  const total = totalMoles(comp);
  if (total <= 0) return 340;  // Default to air at room temp

  const gamma = mixtureGamma(comp);
  const M_avg = averageMolecularWeight(comp);  // kg/mol

  // c = sqrt(gamma * R * T / M)
  return Math.sqrt(gamma * R_GAS * T_K / M_avg);
}

/**
 * Calculate sound speed in a steam + NCG mixture.
 *
 * For a mixture of steam and NCG, we treat them as an ideal gas mixture
 * and calculate the effective gamma and molecular weight.
 *
 * @param ncg - NCG composition (moles)
 * @param steamMoles - Moles of steam in the mixture
 * @param T_K - Temperature in Kelvin
 * @returns Sound speed in m/s
 */
export function steamNcgSoundSpeed(ncg: GasComposition, steamMoles: number, T_K: number): number {
  const ncgMoles = totalMoles(ncg);
  const totalMol = ncgMoles + steamMoles;

  if (totalMol <= 0) return 400;  // Default to steam-like

  // Steam properties (approximate)
  const M_steam = 0.018015;  // kg/mol
  // Steam gamma varies with temperature, ~1.33 at low T, ~1.13 near critical
  const T_ratio = Math.min(1, Math.max(0, (T_K - 373) / (647 - 373)));
  const gamma_steam = 1.33 - 0.20 * T_ratio;
  // Steam Cp ≈ 37 J/(mol·K) at low pressure
  const cp_steam = 37;
  const cv_steam = cp_steam / gamma_steam;

  // Calculate mixture properties
  const steamFrac = steamMoles / totalMol;
  const ncgFrac = ncgMoles / totalMol;

  // Mole-weighted average molecular weight
  const M_ncg = ncgMoles > 0 ? averageMolecularWeight(ncg) : 0.029;  // Default to air M
  const M_mix = steamFrac * M_steam + ncgFrac * M_ncg;

  // Mole-weighted Cp and Cv
  const cp_ncg = ncgMoles > 0 ? mixtureCp(ncg) : 29;  // Default to N2
  const cv_ncg = ncgMoles > 0 ? mixtureCv(ncg) : 21;

  const cp_mix = steamFrac * cp_steam + ncgFrac * cp_ncg;
  const cv_mix = steamFrac * cv_steam + ncgFrac * cv_ncg;
  const gamma_mix = cp_mix / cv_mix;

  // c = sqrt(gamma * R * T / M)
  return Math.sqrt(gamma_mix * R_GAS * T_K / M_mix);
}

/**
 * Isentropic critical (choked) mass flux, as a fraction of rho_0 * c_0.
 *
 * A sonic throat does NOT pass rho_0 * c_0. The gas accelerating to Mach 1 has
 * already expanded and cooled, so the throat carries
 *   rho_throat / rho_0 = (2/(gamma+1))^(1/(gamma-1))
 *   c_throat   / c_0   = sqrt(2/(gamma+1))
 * and therefore
 *   G_crit / (rho_0 * c_0) = (2/(gamma+1))^((gamma+1)/(2*(gamma-1))).
 *
 * That is 0.5625 for helium, 0.578 for diatomic gases, ~0.60 for steam - so
 * treating stagnation density times stagnation sound speed AS the sonic bound
 * overstates every choked discharge by ~1.7x. Equivalent form, handy when a
 * critical pressure ratio r is already in hand:
 *   G_crit / (rho_0 c_0) = r * sqrt((gamma+1)/2).
 */
export function criticalFluxFactorForGamma(gamma: number): number {
  return Math.pow(2 / (gamma + 1), (gamma + 1) / (2 * (gamma - 1)));
}

/** Critical mass flux factor for a pure NCG mixture. */
export function ncgCriticalFluxFactor(comp: GasComposition): number {
  if (totalMoles(comp) <= 0) return criticalFluxFactorForGamma(1.4);
  return criticalFluxFactorForGamma(mixtureGamma(comp));
}

/**
 * Critical mass flux factor for a steam + NCG mixture. Uses the same
 * mole-weighted mixture gamma as steamNcgSoundSpeed, so the flux factor and
 * the sound speed always describe the same gas.
 */
export function steamNcgCriticalFluxFactor(
  ncg: GasComposition, steamMoles: number, T_K: number
): number {
  const ncgMoles = totalMoles(ncg);
  const totalMol = ncgMoles + steamMoles;
  if (totalMol <= 0) return criticalFluxFactorForGamma(1.33);

  const T_ratio = Math.min(1, Math.max(0, (T_K - 373) / (647 - 373)));
  const gamma_steam = 1.33 - 0.20 * T_ratio;
  const cp_steam = 37;
  const cv_steam = cp_steam / gamma_steam;

  const steamFrac = steamMoles / totalMol;
  const ncgFrac = ncgMoles / totalMol;
  const cp_ncg = ncgMoles > 0 ? mixtureCp(ncg) : 29;
  const cv_ncg = ncgMoles > 0 ? mixtureCv(ncg) : 21;

  const cp_mix = steamFrac * cp_steam + ncgFrac * cp_ncg;
  const cv_mix = steamFrac * cv_steam + ncgFrac * cv_ncg;
  return criticalFluxFactorForGamma(cp_mix / cv_mix);
}

// ============================================================================
// Ideal Gas Law Calculations
// ============================================================================

/**
 * Calculate total NCG partial pressure using ideal gas law.
 * P_ncg = n_total * R * T / V
 *
 * @param comp - Gas composition (moles)
 * @param T_K - Temperature in Kelvin
 * @param V_m3 - Volume in cubic meters
 * @returns Partial pressure in Pa
 */
export function ncgPartialPressure(comp: GasComposition, T_K: number, V_m3: number): number {
  if (V_m3 <= 0) return 0;
  const n = totalMoles(comp);
  return n * R_GAS * T_K / V_m3;
}

/**
 * Calculate partial pressure of a specific species.
 * P_i = x_i * P_total = n_i * R * T / V
 *
 * @param comp - Gas composition (moles)
 * @param species - Which gas species
 * @param T_K - Temperature in Kelvin
 * @param V_m3 - Volume in cubic meters
 * @returns Partial pressure of species in Pa
 */
export function speciesPartialPressure(
  comp: GasComposition,
  species: GasSpecies,
  T_K: number,
  V_m3: number
): number {
  if (V_m3 <= 0) return 0;
  return (comp[species] ?? 0) * R_GAS * T_K / V_m3;
}

/**
 * Calculate NCG density from composition, temperature, and pressure.
 * Uses ideal gas law: ρ = P * M_avg / (R * T)
 *
 * @param comp - Gas composition
 * @param T_K - Temperature in Kelvin
 * @param P_Pa - Pressure in Pa
 * @returns Density in kg/m³
 */
export function ncgDensity(comp: GasComposition, T_K: number, P_Pa: number): number {
  const M = averageMolecularWeight(comp);
  if (M <= 0 || T_K <= 0) return 0;
  return P_Pa * M / (R_GAS * T_K);
}

// ============================================================================
// Hydrogen Flammability
// ============================================================================

/**
 * Flammability status for hydrogen-containing atmospheres.
 */
export type FlammabilityStatus = 'safe' | 'flammable' | 'detonable';

/**
 * Hydrogen flammability limits in air (volume/mole fraction).
 * Note: Steam dilutes flammability, high pressure increases it.
 * These are simplified limits for normal conditions.
 */
export const H2_FLAMMABILITY = {
  /** Lower flammability limit in dry air */
  lowerLimit: 0.04,         // 4% H₂
  /** Upper flammability limit in dry air */
  upperLimit: 0.75,         // 75% H₂
  /** Detonation threshold (roughly) */
  detonationLimit: 0.15,    // 15% H₂
  /** Steam inerting threshold - above this steam fraction, not flammable */
  steamInertingLimit: 0.55  // 55% steam
};

/**
 * Evaluate hydrogen flammability in a gas mixture.
 *
 * Simplified model:
 * - If steam fraction > 55%, mixture is inerted (safe)
 * - If H₂ < 4%, safe
 * - If 4% <= H₂ < 7%, flammable warning threshold (we'll use 7% as the display threshold per user request)
 * - If 7% <= H₂ < 15%, flammable
 * - If H₂ >= 15%, detonable
 *
 * @param comp - NCG composition
 * @param steamMoleFraction - Mole fraction of steam in total atmosphere (0-1)
 * @param pressure_Pa - Total pressure (higher pressure lowers limits slightly)
 * @returns Flammability status
 */
export function evaluateFlammability(
  comp: GasComposition,
  steamMoleFraction: number = 0,
  pressure_Pa: number = 101325
): FlammabilityStatus {
  // Check steam inerting
  if (steamMoleFraction >= H2_FLAMMABILITY.steamInertingLimit) {
    return 'safe';
  }

  // Calculate H₂ mole fraction in the NCG mixture
  const total = totalMoles(comp);
  if (total <= 0) return 'safe';

  const h2Fraction = comp.H2 / total;

  // Need oxygen present for combustion - check O₂ fraction
  const o2Fraction = comp.O2 / total;
  if (o2Fraction < 0.05) {
    // Less than 5% O₂ - limiting oxidizer
    return 'safe';
  }

  // Pressure correction factor (simplified - higher pressure lowers limits)
  // At 2 bar, limits are ~10% lower; at 10 bar, ~30% lower
  const pressureRatio = pressure_Pa / 101325;
  const pressureFactor = Math.max(0.7, 1 - 0.03 * (pressureRatio - 1));

  // Apply steam dilution factor (linear reduction)
  const steamFactor = 1 - steamMoleFraction / H2_FLAMMABILITY.steamInertingLimit;

  // Effective H₂ fraction for flammability evaluation
  const effectiveH2 = h2Fraction / (pressureFactor * steamFactor);

  // User-specified thresholds: 7% flammable, 15% detonable
  if (effectiveH2 >= 0.15) {
    return 'detonable';
  } else if (effectiveH2 >= 0.07) {
    return 'flammable';
  }

  return 'safe';
}

/**
 * Get the hydrogen mole fraction as a percentage.
 * Useful for display purposes.
 */
export function hydrogenPercentage(comp: GasComposition): number {
  const total = totalMoles(comp);
  if (total <= 0) return 0;
  return (comp.H2 / total) * 100;
}

// ============================================================================
// Air Composition
// ============================================================================

/**
 * Standard dry air composition (mole fractions).
 */
export const DRY_AIR_COMPOSITION = {
  N2: 0.7808,
  O2: 0.2095,
  Ar: 0.0093,
  CO2: 0.0004
  // Other trace gases ignored
};

/**
 * Create a gas composition representing dry air with specified total moles.
 */
export function createAirComposition(totalMol: number): GasComposition {
  return createGasComposition({
    N2: totalMol * DRY_AIR_COMPOSITION.N2,
    O2: totalMol * DRY_AIR_COMPOSITION.O2,
    Ar: totalMol * DRY_AIR_COMPOSITION.Ar,
    CO2: totalMol * DRY_AIR_COMPOSITION.CO2
  });
}

/**
 * Calculate moles of air from P, V, T using ideal gas law.
 * n = PV / RT
 */
export function molesFromPVT(P_Pa: number, V_m3: number, T_K: number): number {
  if (T_K <= 0 || V_m3 <= 0) return 0;
  return (P_Pa * V_m3) / (R_GAS * T_K);
}

// ============================================================================
// Composition Arithmetic
// ============================================================================

/**
 * Add two gas compositions together.
 */
export function addCompositions(a: GasComposition, b: GasComposition): GasComposition {
  const result = emptyGasComposition();
  for (const species of ALL_GAS_SPECIES) {
    result[species] = (a[species] ?? 0) + (b[species] ?? 0);
  }
  return result;
}

/**
 * Subtract composition b from a (clamped to non-negative).
 */
export function subtractCompositions(a: GasComposition, b: GasComposition): GasComposition {
  const result = emptyGasComposition();
  for (const species of ALL_GAS_SPECIES) {
    result[species] = Math.max(0, (a[species] ?? 0) - (b[species] ?? 0));
  }
  return result;
}

/**
 * Scale a gas composition by a factor.
 */
export function scaleComposition(comp: GasComposition, factor: number): GasComposition {
  const result = emptyGasComposition();
  for (const species of ALL_GAS_SPECIES) {
    result[species] = (comp[species] ?? 0) * factor;
  }
  return result;
}

/**
 * Check if a composition is effectively empty (total moles < threshold).
 */
export function isCompositionEmpty(comp: GasComposition, threshold: number = 1e-10): boolean {
  return totalMoles(comp) < threshold;
}

// ============================================================================
// Display Helpers
// ============================================================================

/**
 * Get the dominant color for rendering a gas mixture.
 * Uses mole-fraction weighted blending.
 */
export function mixedGasColor(comp: GasComposition): string {
  const total = totalMoles(comp);
  if (total <= 0) return 'transparent';

  // Parse colors and blend by mole fraction
  let r = 0, g = 0, b = 0;

  for (const species of ALL_GAS_SPECIES) {
    const fraction = (comp[species] ?? 0) / total;
    if (fraction <= 0) continue;

    const color = GAS_PROPERTIES[species].color;
    // Parse hex color #RRGGBB
    const parsed = parseInt(color.slice(1), 16);
    r += ((parsed >> 16) & 0xFF) * fraction;
    g += ((parsed >> 8) & 0xFF) * fraction;
    b += (parsed & 0xFF) * fraction;
  }

  const rHex = Math.round(r).toString(16).padStart(2, '0');
  const gHex = Math.round(g).toString(16).padStart(2, '0');
  const bHex = Math.round(b).toString(16).padStart(2, '0');

  return `#${rHex}${gHex}${bHex}`;
}

/**
 * Get a text summary of the composition for display.
 * Only shows species with > 0.1% mole fraction.
 */
export function compositionSummary(comp: GasComposition): string {
  const total = totalMoles(comp);
  if (total <= 0) return 'No NCG';

  const parts: string[] = [];
  for (const species of ALL_GAS_SPECIES) {
    const fraction = (comp[species] ?? 0) / total;
    if (fraction >= 0.001) {  // > 0.1%
      const pct = (fraction * 100).toFixed(1);
      parts.push(`${GAS_PROPERTIES[species].formula}: ${pct}%`);
    }
  }

  return parts.length > 0 ? parts.join(', ') : 'Trace NCG';
}
