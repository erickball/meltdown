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
 * - I, Cs, Te, BaSr, Ru, Ce, La, Ag - the FISSION PRODUCT CLASSES, each a
 *   group of elements that behave alike in an accident, as NUREG-1465 and
 *   MELCOR group them (noble gases are Xe above; the eighth 1465 group,
 *   lanthanides, is La here, and silver is added for control rods and TRISO).
 *   None is a real gas: they ride the gas flow the way an aerosol does,
 *   their moles are tiny so their pressure contribution is negligible, and
 *   reusing the NCG machinery gives radionuclide transport through breaks,
 *   valves, fans and containment for free. Settling and agglomeration:
 *   aerosol.ts. Each class carries the mass of the ELEMENTS in it, not of
 *   the compound they travel as, which is what the dose model wants and is
 *   how MELCOR counts them: caesium really travels as CsOH or CsI, so the
 *   17 g/mol of hydroxide riding with each mole of Cs is not in these books.
 *   They are skipped by the transport mixing rules below (they are not
 *   gases, and a trace of them must not price a node's conduction).
 * - AeroN - HOW MANY PARTICLES that aerosol is divided into, in mol of
 *   particles (1 mol = Avogadro's number of them). Even less of a gas than
 *   the classes, and here for the same reason: a particle count has to travel with
 *   the mass it counts, through every break, valve, filter and fan in the
 *   plant, or the size the pair implies is nonsense the first time gas
 *   moves. Every transport path the gas composition has is a path the count
 *   needs, and there is exactly one of those. See aerosol.ts for what the
 *   ratio of the two means.
 */

// ============================================================================
// Gas Species and Composition Types
// ============================================================================

// The vapour space a gas shares with steam needs steam's own transport
// properties to price (steamNcgViscosity below). steam-transport.ts is a leaf
// of pure IAPWS correlations and imports nothing, so this does not create a
// cycle - it is the only dependency this module has.
import { waterViscosity } from './steam-transport';

/**
 * Gas species identifiers.
 * Each species has distinct thermodynamic properties.
 */
export type GasSpecies = 'N2' | 'O2' | 'H2' | 'He' | 'CO' | 'CO2' | 'Xe' | 'Ar'
  | 'I' | 'Cs' | 'Te' | 'BaSr' | 'Ru' | 'Ce' | 'La' | 'Ag'
  | 'AeroN' | 'FuelVapor' | 'HCl' | 'H2O';

/**
 * All supported gas species in order.
 */
export const ALL_GAS_SPECIES: readonly GasSpecies[] = ['N2', 'O2', 'H2', 'He', 'CO', 'CO2', 'Xe', 'Ar',
  'I', 'Cs', 'Te', 'BaSr', 'Ru', 'Ce', 'La', 'Ag',
  'AeroN', 'FuelVapor', 'HCl', 'H2O'] as const;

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
  /**
   * THE FISSION PRODUCT CLASSES, mol of the elements in each (see the module
   * header): halogens, alkali metals, tellurium group, barium and strontium,
   * noble metals, cerium group, lanthanides, silver.
   */
  I: number;
  Cs: number;
  Te: number;
  BaSr: number;
  Ru: number;
  Ce: number;
  La: number;
  Ag: number;
  /**
   * mol of PARTICLES the classes above are divided into (1 mol = 6.022e23 of
   * them), from which aerosol.ts reads the size of the cloud.
   *
   * It is a count, not a substance, so the "mass" the gas machinery gives it
   * (its molecular weight below) is a billionth of the aerosol it counts and
   * its partial pressure is a billionth of the cloud's already negligible
   * one -
   * both far under the rounding of anything that reads them. What it buys is
   * that the count cannot come apart from the mass: they leave through the
   * same break, ride the same fan, and are caught by the same filter,
   * because they are the same kind of thing to every transport path here.
   */
  AeroN: number;
  /**
   * mol - LUMPED hydrocarbon fuel vapour, surrogate CH2.
   *
   * Pyrolysate and evaporated fuel from every condensed fuel share this one
   * species rather than each carrying its own. That is a much better
   * approximation than it looks, because what the gas phase needs from a
   * hydrocarbon is its energy and oxygen demand PER KG, and those barely
   * vary: diesel 42.6 MJ/kg, lube oil 42.0, polyethylene 43.3, PVC's polyene
   * residue 40.0 - an 8% spread - with oxygen demands all within a few
   * percent of 3.4 kg/kg. Per MOLE they differ enormously, which is why the
   * gasification operators convert mass to CH2 moles rather than tracking
   * molecules.
   *
   * The cost is that PVC's residue is really CH (acetylenic), not CH2, so its
   * oxygen demand is overstated by ~10% once the vapour is in the gas.
   */
  FuelVapor: number;
  /**
   * mol - hydrogen chloride, from chlorinated polymers decomposing.
   *
   * WARNING: treated as insoluble and non-condensable like every other
   * species here, which for HCl is WRONG - it is among the most soluble
   * gases there is. The error has a known direction: too much HCl,
   * travelling too far, never scrubbed by condensate or sprinklers. See the
   * fuels.ts header. Do not build anything that reads this far from a fire.
   */
  HCl: number;
  /**
   * mol - steam in a node whose liquid is NOT water: over salt or lead, where
   * the node's own liquid and vapour are those. In a water node it is always
   * zero, and the steam there is the node's water. What goes from one kind to
   * the other changes books at the opening (crossing.ts).
   */
  H2O: number;
}

/**
 * The fission product classes: every entry that is aerosol (or the vapour of
 * one) rather than a gas, noble gases excepted. One cloud, shared between
 * them - they agglomerate into the same particles, so they share one size.
 */
export const FP_CLASSES: readonly GasSpecies[] = ['I', 'Cs', 'Te', 'BaSr', 'Ru', 'Ce', 'La', 'Ag'] as const;

/**
 * The classes plus the count of particles the whole cloud is divided into.
 * They are caught by a filter together, let through together, and the count
 * must never be separated from the mass - a mass without its count has no
 * size (aerosol.ts).
 */
export const AEROSOL_SPECIES: readonly GasSpecies[] = [...FP_CLASSES, 'AeroN'] as const;
const AEROSOL_SET = new Set<GasSpecies>(AEROSOL_SPECIES);
export const isAerosolSpecies = (s: GasSpecies): boolean => AEROSOL_SET.has(s);
export const isFissionProductClass = (s: GasSpecies): boolean => s !== 'AeroN' && AEROSOL_SET.has(s);

/**
 * mol of actual GAS in a composition: everything but the fission product
 * classes and the particle count, which ride in here but are aerosol.
 *
 * This is the count to weight a vapour space's transport properties by, and
 * to ask "is there gas here?" with. totalMoles() includes the aerosol,
 * because for PRESSURE it is carried as though it were gas (a negligible
 * partial pressure, but a consistent one); for conduction, viscosity and
 * diffusion it is not gas at all, and a space holding nothing but aerosol is
 * a space with no gas in it - weighting anything by its 1e-46 mol of caesium
 * hands a whole film's conduction to a made-up number.
 */
export function gasMoles(comp: GasComposition | undefined): number {
  if (!comp) return 0;
  let n = 0;
  for (const s of ALL_GAS_SPECIES) if (!AEROSOL_SET.has(s)) n += comp[s] ?? 0;
  return n;
}

/**
 * kg of actual GAS in a composition: everything but the aerosol, as
 * gasMoles() above. This is the mass a flow's gas share is measured against:
 * aerosol RIDES the gas, it is not part of it, and counting it as gas mass
 * sets off a feedback - a kilogram of aerosol in a water-solid node reads as
 * a kilogram of gas, so the node's draws are read as gas-rich, so more
 * aerosol is carried in, so it reads as more gas still. A prompt-criticality
 * preset reached 2e11 mol of caesium iodide in a pipe that way.
 */
export function gasMass(comp: GasComposition | undefined): number {
  if (!comp) return 0;
  let mass = 0;
  for (const s of ALL_GAS_SPECIES) {
    if (AEROSOL_SET.has(s)) continue;
    mass += (comp[s] ?? 0) * GAS_PROPERTIES[s].molecularWeight;
  }
  return mass;
}

/** mol of fission products in a composition: the classes summed, count excluded. */
export function fpClassMoles(comp: Partial<Record<GasSpecies, number>> | undefined): number {
  if (!comp) return 0;
  let n = 0;
  for (const c of FP_CLASSES) n += comp[c] ?? 0;
  return n;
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
    I: 0,
    Cs: 0,
    Te: 0,
    BaSr: 0,
    Ru: 0,
    Ce: 0,
    La: 0,
    Ag: 0,
    AeroN: 0,
    FuelVapor: 0,
    HCl: 0,
    H2O: 0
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
 * before a species existed (e.g. a fission product class) come back with
 * explicit zeros.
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
  /**
   * Cp in J/(mol·K) at ~300K. LEGACY: kept for display and for the few
   * consumers that want a representative number. Anything thermodynamic
   * must call speciesCp(species, T) - see THE CALORIC MODEL below.
   */
  cp: number;
  /** Cv in J/(mol·K) at ~300K. LEGACY, as `cp`: use speciesCv(species, T). */
  cv: number;
  /** Heat capacity ratio γ = Cp/Cv at ~300 K. LEGACY: use speciesGamma(). */
  gamma: number;
  /**
   * Rotational degrees of freedom as a multiple of R: 0 for a monatomic gas,
   * 1 for a linear molecule (2 rotational axes), 1.5 for a nonlinear one
   * (3 axes). With translation's 3/2 R this fixes the rigid-rotor Cv, which
   * is what the legacy `cv` constants above already are.
   */
  rotationalModes: number;
  /**
   * Characteristic vibrational temperatures (K), one entry per NORMAL MODE
   * with degenerate modes repeated. theta = h*nu/k_B, so these are just the
   * molecule's infrared frequencies in temperature units. Empty for a
   * monatomic gas, which is why monatomics come out at exactly 3/2 R at
   * every temperature with no special case.
   */
  vibrationalTemperatures: number[];
  /**
   * Standard enthalpy of formation at T_REF, J/mol (CODATA/JANAF). Zero for
   * an element in its reference state. These REPLACE the per-reaction heats
   * that used to be hard-coded in three different operators: see
   * reactionEnergyRelease().
   */
  formationEnthalpy: number;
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
    rotationalModes: 1,         // linear
    vibrationalTemperatures: [3395],      // 2359 cm-1
    formationEnthalpy: 0,       // element in its reference state
    color: '#b8b8c8',           // pale gray with slight blue tint
    name: 'Nitrogen',
    formula: 'N₂'
  },
  O2: {
    molecularWeight: 0.032,     // kg/mol
    cp: 29.38,                  // J/(mol·K)
    cv: 21.07,                  // J/(mol·K)
    gamma: 1.39,
    rotationalModes: 1,         // linear
    vibrationalTemperatures: [2274],      // 1580 cm-1
    formationEnthalpy: 0,       // element in its reference state
    color: '#80c080',           // green - tints air
    name: 'Oxygen',
    formula: 'O₂'
  },
  H2: {
    molecularWeight: 0.002016,  // kg/mol
    cp: 28.84,                  // J/(mol·K)
    cv: 20.52,                  // J/(mol·K)
    gamma: 1.41,
    rotationalModes: 1,         // linear
    vibrationalTemperatures: [6332],      // 4401 cm-1 - stiffest bond here
    formationEnthalpy: 0,       // element in its reference state
    color: '#d05050',           // red
    name: 'Hydrogen',
    formula: 'H₂'
  },
  He: {
    molecularWeight: 0.004003,  // kg/mol
    cp: 20.79,                  // J/(mol·K) - monatomic, Cp = 5/2 R
    cv: 12.47,                  // J/(mol·K) - monatomic, Cv = 3/2 R
    gamma: 1.67,                // monatomic
    rotationalModes: 0,         // monatomic - no rotation, no vibration
    vibrationalTemperatures: [],
    formationEnthalpy: 0,
    color: '#c080c0',           // purple
    name: 'Helium',
    formula: 'He'
  },
  CO: {
    molecularWeight: 0.028010,  // kg/mol
    cp: 29.14,                  // J/(mol·K)
    cv: 20.83,                  // J/(mol·K)
    gamma: 1.40,
    rotationalModes: 1,         // linear
    vibrationalTemperatures: [3122],      // 2170 cm-1
    formationEnthalpy: -110530,
    color: '#7a1a1a',           // dark red
    name: 'Carbon Monoxide',
    formula: 'CO'
  },
  CO2: {
    molecularWeight: 0.044009,  // kg/mol
    cp: 37.11,                  // J/(mol·K) - triatomic, higher
    cv: 28.80,                  // J/(mol·K)
    gamma: 1.29,                // lower for polyatomic
    rotationalModes: 1,         // LINEAR, despite being triatomic
    // 667 cm-1 bend (doubly degenerate), 1333 symmetric stretch, 2349
    // asymmetric stretch. The bend is the reason CO2 is the species a 300 K
    // constant gets most wrong: 960 K sits inside the range reactors run at.
    vibrationalTemperatures: [960, 960, 1932, 3380],
    formationEnthalpy: -393510,
    color: '#808080',           // medium gray
    name: 'Carbon Dioxide',
    formula: 'CO₂'
  },
  Xe: {
    molecularWeight: 0.131293,  // kg/mol
    cp: 20.79,                  // J/(mol·K) - monatomic
    cv: 12.47,                  // J/(mol·K)
    gamma: 1.67,                // monatomic
    rotationalModes: 0,
    vibrationalTemperatures: [],
    formationEnthalpy: 0,
    color: '#a0a0d0',           // light blue-gray
    name: 'Xenon',
    formula: 'Xe'
  },
  Ar: {
    molecularWeight: 0.039948,  // kg/mol
    cp: 20.79,                  // J/(mol·K) - monatomic
    cv: 12.47,                  // J/(mol·K)
    gamma: 1.67,                // monatomic
    rotationalModes: 0,
    vibrationalTemperatures: [],
    formationEnthalpy: 0,
    color: '#d0a0d0',           // light purple
    name: 'Argon',
    formula: 'Ar'
  },
  /**
   * THE FISSION PRODUCT CLASSES. Modelled as depositing aerosol, not as
   * reacting gases: none takes part in a reaction or carries a thermally
   * significant amount of energy, so all are left monatomic with no heat of
   * formation rather than given the real spectra of CsI, CsOH or Te2. If a
   * class ever becomes thermally or chemically interesting - iodine
   * chemistry will want exactly that - this is where it stops being true.
   * The molar mass is the representative element's, so a mole of the Cs
   * class is a mole of caesium atoms however they are bound.
   */
  I: {
    molecularWeight: 0.12690,   // kg/mol - the class's representative element
    cp: 20.79,                  // J/(mol·K) - treated as monatomic (thermal role negligible)
    cv: 12.47,                  // J/(mol·K)
    gamma: 1.67,
    rotationalModes: 0,
    vibrationalTemperatures: [],
    formationEnthalpy: 0,
    color: '#ff30c0',
    name: 'Iodine (halogens: I, Br)',
    formula: 'I'
  },
  Cs: {
    molecularWeight: 0.13291,   // kg/mol - the class's representative element
    cp: 20.79,                  // J/(mol·K) - treated as monatomic (thermal role negligible)
    cv: 12.47,                  // J/(mol·K)
    gamma: 1.67,
    rotationalModes: 0,
    vibrationalTemperatures: [],
    formationEnthalpy: 0,
    color: '#ff70d0',
    name: 'Cesium (alkali metals: Cs, Rb)',
    formula: 'Cs'
  },
  Te: {
    molecularWeight: 0.12760,   // kg/mol - the class's representative element
    cp: 20.79,                  // J/(mol·K) - treated as monatomic (thermal role negligible)
    cv: 12.47,                  // J/(mol·K)
    gamma: 1.67,
    rotationalModes: 0,
    vibrationalTemperatures: [],
    formationEnthalpy: 0,
    color: '#d060b0',
    name: 'Tellurium group (Te, Sb, Se)',
    formula: 'Te'
  },
  BaSr: {
    molecularWeight: 0.13733,   // kg/mol - the class's representative element
    cp: 20.79,                  // J/(mol·K) - treated as monatomic (thermal role negligible)
    cv: 12.47,                  // J/(mol·K)
    gamma: 1.67,
    rotationalModes: 0,
    vibrationalTemperatures: [],
    formationEnthalpy: 0,
    color: '#c080d0',
    name: 'Barium and strontium',
    formula: 'Ba'
  },
  Ru: {
    molecularWeight: 0.10107,   // kg/mol - the class's representative element
    cp: 20.79,                  // J/(mol·K) - treated as monatomic (thermal role negligible)
    cv: 12.47,                  // J/(mol·K)
    gamma: 1.67,
    rotationalModes: 0,
    vibrationalTemperatures: [],
    formationEnthalpy: 0,
    color: '#a0a0b0',
    name: 'Noble metals (Ru, Rh, Pd, Mo, Tc)',
    formula: 'Ru'
  },
  Ce: {
    molecularWeight: 0.14012,   // kg/mol - the class's representative element
    cp: 20.79,                  // J/(mol·K) - treated as monatomic (thermal role negligible)
    cv: 12.47,                  // J/(mol·K)
    gamma: 1.67,
    rotationalModes: 0,
    vibrationalTemperatures: [],
    formationEnthalpy: 0,
    color: '#b0d070',
    name: 'Cerium group (Ce, Np, Pu)',
    formula: 'Ce'
  },
  La: {
    molecularWeight: 0.13891,   // kg/mol - the class's representative element
    cp: 20.79,                  // J/(mol·K) - treated as monatomic (thermal role negligible)
    cv: 12.47,                  // J/(mol·K)
    gamma: 1.67,
    rotationalModes: 0,
    vibrationalTemperatures: [],
    formationEnthalpy: 0,
    color: '#70c0a0',
    name: 'Lanthanides (La, Y, Zr, Nd, Eu)',
    formula: 'La'
  },
  Ag: {
    molecularWeight: 0.10787,   // kg/mol - the class's representative element
    cp: 20.79,                  // J/(mol·K) - treated as monatomic (thermal role negligible)
    cv: 12.47,                  // J/(mol·K)
    gamma: 1.67,
    rotationalModes: 0,
    vibrationalTemperatures: [],
    formationEnthalpy: 0,
    color: '#d8d8e0',
    name: 'Silver (control rods, TRISO)',
    formula: 'Ag'
  },
  AeroN: {
    // A mole of PARTICLES, not of molecules (GasComposition.AeroN). Given
    // caesium iodide's molar mass so that every ratio taken of it stays in a
    // normal range; the mass that puts in a node is ~1e-9 of the aerosol's
    // own, which is ~1e-9 of the node's.
    molecularWeight: 0.2598,    // kg/mol - see above: bookkeeping, not physics
    cp: 20.79,                  // J/(mol·K) - as the classes: no thermal role
    cv: 12.47,
    gamma: 1.67,
    rotationalModes: 0,
    vibrationalTemperatures: [],
    formationEnthalpy: 0,
    color: '#ff30c0',           // as iodine: it is the same cloud
    name: 'Aerosol particle count',
    formula: 'N'
  },
  /**
   * Lumped hydrocarbon fuel vapour, surrogate CH2 (see GasComposition).
   *
   * Caloric data is for a CH2 group of an alkane treated as a nonlinear
   * triatomic: 3N-6 = 3 vibrational modes, the two C-H stretches near
   * 2900 cm-1 and the bend near 1450.
   *
   * The formation enthalpy is the ONE number that sets how much heat this
   * fuel releases, and it is -20.6 kJ/mol because that is the real value per
   * CH2 of a gaseous n-alkane. Burning it against the tabulated CO2 and H2O
   * enthalpies then yields 43.8 MJ/kg with no heat of combustion written
   * anywhere - the same route every other reaction in this codebase takes
   * (see reactionEnergyRelease). check-diffusion-flame.ts asserts that this
   * agrees with the condensed-phase values in fuels.ts.
   */
  FuelVapor: {
    molecularWeight: 0.014027,  // kg/mol - CH2
    cp: 33.2,                   // J/(mol·K)
    cv: 24.9,                   // J/(mol·K)
    gamma: 1.33,
    rotationalModes: 1.5,       // nonlinear
    vibrationalTemperatures: [2086, 4172, 4172],  // 1450, 2900, 2900 cm-1
    formationEnthalpy: -20600,  // J/mol per CH2 of a gaseous n-alkane
    color: '#e8a030',           // amber - unburnt fuel
    name: 'Fuel vapour',
    formula: 'CH₂'
  },
  /** Hydrogen chloride from chlorinated polymers. Linear diatomic, 2991 cm-1. */
  HCl: {
    molecularWeight: 0.036458,  // kg/mol
    cp: 29.14,                  // J/(mol·K)
    cv: 20.83,                  // J/(mol·K)
    gamma: 1.40,
    rotationalModes: 1,         // linear
    vibrationalTemperatures: [4303],      // 2991 cm-1
    formationEnthalpy: -92310,  // J/mol (CODATA)
    color: '#c8d048',           // sickly yellow-green
    name: 'Hydrogen Chloride',
    formula: 'HCl'
  },
  /** Steam over a liquid that is not water (see GasComposition). The modes are
   *  H2O_CALORIC's: bend 1595 cm-1, stretches 3657 and 3756. */
  H2O: {
    molecularWeight: 0.018015,  // kg/mol, M_H2O_KG_PER_MOL
    cp: 33.58,                  // J/(mol·K)
    cv: 25.27,                  // J/(mol·K)
    gamma: 1.33,
    rotationalModes: 1.5,       // nonlinear
    vibrationalTemperatures: [2295, 5255, 5400],
    formationEnthalpy: -241826, // J/mol (CODATA)
    color: '#d8e8f8',
    name: 'Steam',
    formula: 'H₂O'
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
  // The classes and the count are skipped by the mixing rules below (they
  // are not gases), so these entries exist only to keep the table total.
  I: { k300: 0.005, mu300: 2.30e-5 },
  Cs: { k300: 0.005, mu300: 2.30e-5 },
  Te: { k300: 0.005, mu300: 2.30e-5 },
  BaSr: { k300: 0.005, mu300: 2.30e-5 },
  Ru: { k300: 0.005, mu300: 2.30e-5 },
  Ce: { k300: 0.005, mu300: 2.30e-5 },
  La: { k300: 0.005, mu300: 2.30e-5 },
  Ag: { k300: 0.005, mu300: 2.30e-5 },
  AeroN: { k300: 0.005, mu300: 2.30e-5 },
  FuelVapor: { k300: 0.015, mu300: 0.75e-5 }, // ~propane/butane vapour
  HCl: { k300: 0.0133, mu300: 1.46e-5 },
  // From steam at 800 K (0.0592 W/m-K, 2.90e-5 Pa-s), it being over hot salt
  H2O: { k300: 0.0284, mu300: 1.46e-5 },
};

/**
 * MIXING RULES FOR TRANSPORT PROPERTIES
 *
 * Mole-fraction averaging of k and mu is not a mixing rule, it is a guess,
 * and it fails hardest for pairs with very disparate molecular weights -
 * which is exactly the air-ingress case this simulator cares about. A light
 * molecule in a heavy bath is far less effective at carrying heat than its
 * mole fraction suggests, because the collision cross-section it presents to
 * the heavy species is what limits the transfer. For 50/50 He-N2 at 300 K,
 * linear averaging gives 0.089 W/m-K against a measured 0.065-0.070: about
 * 30% high, in the one gas mixture whose conductivity decides whether a
 * depressurized gas-cooled core sets up a natural-circulation loop.
 *
 * Both rules below are built on the same pair interaction coefficient:
 *
 *   phi_ij = [1 + (mu_i/mu_j)^(1/2) (M_j/M_i)^(1/4)]^2 / [8 (1 + M_i/M_j)]^(1/2)
 *
 * Viscosity is then Wilke's rule, mu = sum_i x_i mu_i / sum_j x_j phi_ij.
 *   Wilke, C.R., "A Viscosity Equation for Gas Mixtures", J. Chem. Phys. 18,
 *   517-519 (1950). Poling, Reid & Prausnitz, "The Properties of Gases and
 *   Liquids", 5th ed., eq. 9-5.14 / 9-5.15.
 *
 * Conductivity is the Wassiljewa equation, k = sum_i x_i k_i / sum_j x_j A_ij,
 * with the Mason-Saxena approximation for A_ij.
 *   Mason, E.A. & Saxena, S.C., "Approximate Formula for the Thermal
 *   Conductivity of Gas Mixtures", Phys. Fluids 1, 361-369 (1958). Poling et
 *   al., 5th ed., eq. 10-6.1 / 10-6.2.
 *
 * Mason-Saxena writes A_ij in Wilke's form with the viscosity ratio replaced
 * by the ratio of MONATOMIC (translational) conductivities, times a numerical
 * factor eps. For a monatomic gas lambda_tr = (15/4)(R/M) mu, so
 *   lambda_tr_i / lambda_tr_j = (mu_i/M_i) / (mu_j/M_j) = (mu_i M_j)/(mu_j M_i)
 * and substituting that into the Mason-Saxena numerator,
 *   (lambda_tr_i/lambda_tr_j)^(1/2) (M_i/M_j)^(1/4)
 *     = (mu_i/mu_j)^(1/2) (M_j/M_i)^(1/2) (M_i/M_j)^(1/4)
 *     = (mu_i/mu_j)^(1/2) (M_j/M_i)^(1/4),
 * which is Wilke's numerator exactly. So A_ij = eps * phi_ij and the two
 * rules share all their machinery; the second costs almost nothing once the
 * first is in. eps is taken as 1.0, the value Poling et al. report as
 * adequate (Mason & Saxena originally suggested 1.065); since eps multiplies
 * every A_ij including A_ii it is a pure scaling of the denominator and
 * eps = 1 is what makes a pure gas come back exactly as itself.
 *
 * Two properties worth knowing about phi_ij:
 *  - phi_ii = (1+1)^2 / (8*2)^(1/2) = 4/4 = 1 identically, so a single-species
 *    composition reduces to that species' own value with no special case, and
 *    a mixture of chemically identical species reduces to the linear average.
 *  - it does not depend on temperature as long as every species scales its
 *    viscosity by the same power law (the ratio mu_i/mu_j is then constant),
 *    which is the case here. So the temperature factor comes straight back
 *    out of both sums and is applied once at the end.
 *
 * Cost: O(n^2) in the species actually PRESENT, not in the 9 the type allows.
 * A helium plant has one species and pays one phi; an air-ingress mixture has
 * three or four and pays 9-16, all of them a few multiplies and two pows.
 * Measured on the probe-record path this is not visible against the rest of a
 * convection evaluation.
 */
function wilkePhi(mu_i: number, M_i: number, mu_j: number, M_j: number): number {
  const num = 1 + Math.sqrt(mu_i / mu_j) * Math.pow(M_j / M_i, 0.25);
  return (num * num) / Math.sqrt(8 * (1 + M_i / M_j));
}

/**
 * phi_ij for every ordered pair of species in the table, precomputed once.
 *
 * phi depends only on the 300 K viscosities and the molecular weights, both
 * constants, so the whole matrix is fixed at module load: one entry per
 * ordered pair, two pows and a sqrt each, paid once instead of per call. This is what keeps the
 * O(n^2) mixing rule affordable in the rate solver - the inner loop that
 * remains is a multiply-add per pair with no transcendentals in it.
 *
 * Indexed by position in ALL_GAS_SPECIES.
 */
const TRANSPORT_PHI: readonly number[][] = ALL_GAS_SPECIES.map(si =>
  ALL_GAS_SPECIES.map(sj => wilkePhi(
    GAS_TRANSPORT[si].mu300, GAS_PROPERTIES[si].molecularWeight,
    GAS_TRANSPORT[sj].mu300, GAS_PROPERTIES[sj].molecularWeight)));

/**
 * Scratch buffers for the species actually present in the composition being
 * evaluated. Module-level and reused rather than allocated per call: these
 * functions run inside the rate solver, neither of them calls the other or
 * anything that could call back in, and allocating four arrays per evaluation
 * cost more than the mixing arithmetic does.
 */
const nPresent = new Int32Array(ALL_GAS_SPECIES.length);     // index into ALL_GAS_SPECIES
const xPresent = new Float64Array(ALL_GAS_SPECIES.length);   // mole fraction
let countPresent = 0;

/**
 * Fill the scratch buffers; returns false for a composition with no moles.
 *
 * THE FISSION PRODUCT CLASSES ARE IN HERE, weighted by mole fraction like
 * everything else, on placeholder transport entries (GAS_TRANSPORT) - and
 * that is deliberate, after trying the other way. They are not gases and a
 * made-up k300 for them has no business in a mixing rule, so they were first
 * passed over here; but a composition whose only entries are aerosol then has
 * no gas properties to give, and the liquid-full nodes that reach this with
 * 1e-46 mol of caesium and no steam jumped from the aerosol's accidental
 * 0.005 W/m-K to dry air's 0.026 - five times the film conduction on a node
 * that is already marginal, and two layered-vessel tests diverged on it. The
 * real answer for a node with no gas is steam at saturation (k ~ 0.05, more
 * still), so the fragility is in what those nodes do with a film property at
 * all, not in this table. Whenever there IS gas, a class's mole fraction is
 * ~1e-9 of it and it cannot move the result either way.
 */
function gatherPresent(comp: GasComposition): boolean {
  let total = 0;
  countPresent = 0;
  for (let i = 0; i < ALL_GAS_SPECIES.length; i++) {
    const n = comp[ALL_GAS_SPECIES[i]] ?? 0;
    if (!(n > 0)) continue;
    nPresent[countPresent] = i;
    xPresent[countPresent] = n;
    countPresent++;
    total += n;
  }
  if (!(total > 0) || countPresent === 0) return false;
  for (let a = 0; a < countPresent; a++) xPresent[a] /= total;
  return true;
}

/**
 * Shared Wilke/Wassiljewa denominator for the a'th present species:
 * sum_b x_b phi_ab.
 */
function phiDenominator(a: number): number {
  const row = TRANSPORT_PHI[nPresent[a]];
  let d = 0;
  for (let b = 0; b < countPresent; b++) d += xPresent[b] * row[nPresent[b]];
  return d;
}

/**
 * Mixture thermal conductivity (W/m-K) at temperature T, by the Wassiljewa
 * equation with Mason-Saxena interaction coefficients (see above).
 */
export function mixtureThermalConductivity(comp: GasComposition, T_K: number): number {
  if (!gatherPresent(comp)) {
    emptyMixtureTransportWarning('mixtureThermalConductivity', comp, T_K,
      `${EMPTY_MIXTURE_K} W/m-K (dry air at 300 K)`);
    return EMPTY_MIXTURE_K;
  }
  let k = 0;
  for (let a = 0; a < countPresent; a++) {
    k += (xPresent[a] * GAS_TRANSPORT[ALL_GAS_SPECIES[nPresent[a]]].k300) / phiDenominator(a);
  }
  return k * Math.pow(Math.max(200, T_K) / 300, 0.75);
}

/**
 * Mixture dynamic viscosity (Pa·s) at temperature T, by Wilke's rule (see
 * above).
 */
export function mixtureViscosity(comp: GasComposition, T_K: number): number {
  if (!gatherPresent(comp)) {
    emptyMixtureTransportWarning('mixtureViscosity', comp, T_K,
      `${EMPTY_MIXTURE_MU} Pa-s (dry air at 300 K)`);
    return EMPTY_MIXTURE_MU;
  }
  let mu = 0;
  for (let a = 0; a < countPresent; a++) {
    mu += (xPresent[a] * GAS_TRANSPORT[ALL_GAS_SPECIES[nPresent[a]]].mu300) / phiDenominator(a);
  }
  return mu * Math.pow(Math.max(200, T_K) / 300, 0.7);
}

/** kg/mol - water's molar mass, for the per-kilogram steam capacities. */
export const M_H2O_KG_PER_MOL = 0.018015;

/**
 * What a gas with no molecules in it is given for k and mu.
 *
 * These are dry air at 300 K, and they are FICTION - a composition with zero
 * moles has no transport properties at all, and the honest answer is that the
 * caller should not have asked. They are kept, loudly, rather than replaced
 * with zero or with a throw, because several callers divide by k to form a
 * Prandtl number and feed mu into a Reynolds number: zero turns a quiet wrong
 * answer into an Infinity that propagates, and a throw would kill a run over
 * a momentarily empty node that the simulation otherwise handles fine.
 *
 * The warning below is the point. Every caller in the tree today guards on
 * having moles before it asks (see vaporPropsFor, the pebble-heap film
 * properties, the graphite-oxidation mass transfer), so this should never
 * print. If it does, the fix belongs in the caller that asked, and the
 * message names it.
 */
const EMPTY_MIXTURE_K = 0.026;    // W/m-K, dry air at 300 K
const EMPTY_MIXTURE_MU = 1.8e-5;  // Pa-s, dry air at 300 K

const warnedEmptyMixture = new Set<string>();
function emptyMixtureTransportWarning(
  fn: string, comp: GasComposition, T_K: number, substituted: string,
): void {
  if (warnedEmptyMixture.has(fn)) return;
  warnedEmptyMixture.add(fn);
  console.error(
    `[GasProperties] ${fn} was asked for the transport properties of a gas with ` +
    `no molecules in it: total ${totalMoles(comp)} mol at T=${T_K} K, ` +
    `composition ${compositionSummary(comp)}. There is no such property, so a ` +
    `FICTITIOUS dry-air value of ${substituted} is being substituted and the ` +
    `heat-transfer or pressure-drop correlation downstream is meaningless. ` +
    `Every caller is supposed to check for moles first - find the one that did ` +
    `not. (Reported once per function per session.)\n` +
    // The stack is here because the message asks the reader to find a caller
    // and, without it, finding one meant re-running the simulation with print
    // statements - which is exactly the workflow this project's notes tell
    // people not to fall back on. It is paid once per function per session,
    // never in the inner loop, and capturing it is the whole cost. The first
    // time this warning fired for real, identifying the caller cost a ten-
    // minute instrumented re-run that this line would have made unnecessary.
    `${new Error('empty-mixture caller').stack}`);
}

/**
 * Heat capacity of steam sharing a vapour space with gas, per mole and per
 * kilogram: what the wall-film property blend, a bundle's gas march and the
 * pricing of a draw offset from its donor's temperature all carry their steam
 * at.
 *
 * These were a flat 37 J/mol-K. Steam's cp is not flat - the caloric model
 * below (steamIdealCv, the same Einstein modes every other gas gets) puts it
 * at 33.9 J/mol-K at 373 K, 35.1 at 500 K and 38.6 at 800 K, because the
 * 1595 cm-1 bend is only starting to populate at containment temperatures and
 * is half-active by 800 K. So 37 was ~9% high for a containment atmosphere and
 * ~4% low for hot steam in a gas loop: the constant sat in the middle of the
 * range it was meant to cover, which is the usual failure of a flat property.
 *
 * Ideal-gas cp = cv + R is the right model here BY CONSTRUCTION: this is steam
 * at its PARTIAL pressure in a gas space, which is the dilute limit where the
 * steam tables' residual terms vanish. Where the steam is dense enough for
 * them to matter (a boiler's superheat section) the caller differences the
 * isobar instead (otsgSteamFilmConductance).
 */
export function steamInGasCpMolar(T: number): number {
  return steamIdealCv(T) + R_GAS;
}

export function steamInGasCp(T: number): number {
  return steamInGasCpMolar(T) / M_H2O_KG_PER_MOL;
}

/**
 * Dynamic viscosity (Pa-s) of the WHOLE vapour phase - steam plus
 * non-condensables - mole-fraction blended at temperature T.
 *
 * This exists because asking `mixtureViscosity(ncg, T)` for the viscosity of a
 * vapour space is only right when that space holds no steam, and several
 * callers that very much do have steam were asking it anyway. The worst of
 * them were the two oxidation models: steam is a first-class OXIDANT in both
 * (graphite gasification by H2O, and Zircaloy-steam), their oxidant inventory
 * and their diffusivity are both told about the steam moles, and then the
 * viscosity that sets the Reynolds number - and through the Sherwood
 * correlation the external mass-transfer coefficient that limits that very
 * reaction - was computed from the non-condensables alone. In a node of pure
 * steam with no non-condensables, that asked for the viscosity of nothing.
 *
 * The blend is mole-fraction weighted, consistent with how the sound speed and
 * the choked-flow coefficient above treat the same two-part vapour space. It
 * is deliberately NOT Wilke's rule: Wilke needs a pure-component viscosity and
 * molecular weight for each constituent, which steam has, but the NCG side
 * enters here as an already-mixed pseudo-species, and applying a pair rule
 * between steam and a pseudo-species would be a worse approximation than the
 * linear one, not a better one. (Within the NCG itself the mixing IS Wilke -
 * mixtureViscosity does that.) A steam/gas split is also the mild case for
 * linear weighting: steam's molecular weight sits between helium's and
 * nitrogen's rather than at an extreme of the range.
 *
 * Steam's own viscosity comes from the IAPWS correlation, which wants
 * (T, rho_steam) - the steam's PARTIAL density in the vapour space, for the
 * same reason vaporPropsFor evaluates it there: the dilute-gas limit is a
 * function of temperature alone and the finite-density corrections belong to
 * how much steam is actually present.
 *
 * @param ncg        non-condensable composition (may be empty)
 * @param steamMoles moles of steam sharing the vapour space
 * @param rhoSteam   steam's partial density in that space, kg/m3
 * @param T_K        temperature to evaluate both legs at
 */
export function steamNcgViscosity(
  ncg: GasComposition | undefined,
  steamMoles: number,
  rhoSteam: number,
  T_K: number,
): number {
  const nNcg = ncg ? totalMoles(ncg) : 0;
  const total = nNcg + steamMoles;
  // A vapour space with neither steam nor gas in it has no viscosity. Unlike
  // the zero-mole guards in mixtureViscosity, there is no plausible-looking
  // number to fall back to here and no reason to want one: every caller is
  // sizing a Reynolds number for a flow of something.
  if (!(total > 0)) {
    throw new Error(
      `[GasProperties] steamNcgViscosity: the vapour space holds ${steamMoles} mol of ` +
      `steam and ${nNcg} mol of non-condensables at T=${T_K} K ` +
      `(NCG ${compositionSummary(ncg ?? emptyGasComposition())}). An empty vapour ` +
      `space has no viscosity - the caller must establish that there is a gas ` +
      `phase before asking what it flows like.`);
  }
  const xNcg = nNcg / total;
  // Pure gas: never touch the steam tables, and return bit-for-bit what
  // mixtureViscosity would have, so every air-ingress result is unchanged.
  if (xNcg >= 1) return mixtureViscosity(ncg!, T_K);
  if (!(rhoSteam > 0)) {
    throw new Error(
      `[GasProperties] steamNcgViscosity: ${steamMoles} mol of steam at T=${T_K} K was ` +
      `given a partial density of ${rhoSteam} kg/m3, so the IAPWS viscosity ` +
      `correlation has no density to be evaluated at. The caller computed this ` +
      `from a steam mass and a gas volume - one of them is wrong.`);
  }
  const muSteam = waterViscosity(T_K, rhoSteam);
  if (xNcg <= 0) return muSteam;
  return (1 - xNcg) * muSteam + xNcg * mixtureViscosity(ncg!, T_K);
}

// ============================================================================
// Universal Gas Constant
// ============================================================================

/** Universal gas constant in J/(mol·K) */
export const R_GAS = 8.31446;

// ============================================================================
// Molecular Diffusion
// ============================================================================

/** A diffusing species: any gas, steam included. */
export type DiffusingSpecies = GasSpecies;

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
  // Fuller's atomic increments, C 15.9 + 2 H 2.31 each, for the CH2 surrogate
  FuelVapor: 20.5,
  HCl: 21.0,
  O2:  16.3,
  Ar:  16.2,
  CO:  18.0,
  N2:  18.5,
  CO2: 26.9,
  Xe:  32.7,
  // Fuller tabulates iodine (29.8) but none of the metals. 70 is an estimate
  // from an alkali halide's size and is the one set of entries here that is
  // not published: the classes are modelled as depositing aerosol, not as
  // diffusing reactants, so nothing currently depends on it - if something
  // ever does (a class that really is a vapour), replace this with a
  // measured value for that class first.
  I: 70, Cs: 70, Te: 70, BaSr: 70, Ru: 70, Ce: 70, La: 70, Ag: 70,
  // The particle count diffuses with the mass it counts, so it is given the
  // same volume: anything else would change the cloud's size by diffusing
  // along a path, which is not a thing diffusion does.
  AeroN: 70,
};

/** Molecular weight (kg/mol) of any diffusing species, steam included. */
export function speciesMolecularWeight(species: DiffusingSpecies): number {
  return GAS_PROPERTIES[species].molecularWeight;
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

// ============================================================================
// THE CALORIC MODEL
// ============================================================================
//
// Heat capacity comes from the molecule, not from a fitted curve:
//
//   Cv(T) = (3/2 + rotationalModes) R  +  sum over modes of E(theta_i, T)
//   E(theta, T) = R (theta/T)^2 e^(theta/T) / (e^(theta/T) - 1)^2
//
// the Einstein function for one harmonic oscillator. Three things follow that
// a polynomial fit does not give:
//
//  - The T -> 0 limit is EXACTLY the rigid-rotor value, which is exactly the
//    300 K constant this model used to carry everywhere (20.79 for a linear
//    molecule, 12.47 monatomic). So nothing regresses at low temperature;
//    the vibrational term is purely additive on top of the old behaviour.
//  - Monatomics come out at exactly 3/2 R at every temperature, with no
//    special case - their mode list is simply empty.
//  - It is smooth and analytic everywhere, with correct asymptotes. NASA and
//    Shomate polynomials are piecewise with a break at 1000 K, which would
//    put a kink in the equation of state right in the middle of the range an
//    air-ingress fire runs in, and RK45 would hunt for it.
//
// Accuracy against JANAF over 300-2000 K is within ~1.5% for everything
// except H2 (4.5%, anharmonicity), versus up to 45% for a 300 K constant
// (CO2, whose bending mode sits at 960 K).
//
// THE ENERGY INTEGRAL IS ALSO ANALYTIC, which is what makes this cheap: the
// Einstein oscillator's internal energy is R*theta/(e^(theta/T) - 1), so
//
//   u(T) = integral from 0 to T of Cv dT' = (3/2 + rot) R T
//                                         + sum of R theta_i/(e^(theta_i/T) - 1)
//
// No quadrature, no lookup table, no cached grid. u(0) = 0, so this is the
// exact extension of the old n*Cv*T and every node's energy stays positive.
// (The zero-point energy sum R theta/2 is omitted, the standard thermal
// convention; it is a per-species constant and is absorbed into the
// formation enthalpies where it matters, i.e. in reactionEnergyRelease.)

/** The reference temperature every formation enthalpy is tabulated at, K. */
export const T_REF = 298.15;

/**
 * Water vapour's place in the caloric model. H2O is not a GasComposition
 * species - it is tracked as water, with its own steam tables - but steam
 * appearing in a gas space still needs a heat capacity, and it should be the
 * same molecule-derived one every other gas gets rather than a separate
 * constant. Nonlinear (3 rotational axes), with the bend at 1595 cm-1 and
 * the two stretches at 3657 and 3756.
 */
export const H2O_CALORIC = {
  rotationalModes: 1.5,
  vibrationalTemperatures: [2295, 5255, 5400],
};

/** Cv of water vapour as an ideal gas at T, J/(mol·K). */
export function steamIdealCv(T: number): number {
  let cv = R_GAS * (1.5 + H2O_CALORIC.rotationalModes);
  for (const theta of H2O_CALORIC.vibrationalTemperatures) cv += einsteinCv(theta, T);
  return cv;
}

/** Internal energy of water vapour as an ideal gas at T, J/mol from 0 K. */
export function steamIdealEnergy(T: number): number {
  let u = R_GAS * (1.5 + H2O_CALORIC.rotationalModes) * T;
  for (const theta of H2O_CALORIC.vibrationalTemperatures) u += einsteinEnergy(theta, T);
  return u;
}

/** Einstein heat capacity of one harmonic mode, J/(mol·K). */
function einsteinCv(theta: number, T: number): number {
  if (!(T > 0)) return 0;
  const x = theta / T;
  // e^x overflows past ~709 and the mode is frozen out long before that;
  // this is a floating-point guard, not a physical threshold (the function
  // is already zero to double precision by x = 60).
  if (x > 60) return 0;
  const e = Math.exp(x);
  const d = e - 1;
  return R_GAS * x * x * e / (d * d);
}

/** Einstein internal energy of one harmonic mode, J/mol, zero at T = 0. */
function einsteinEnergy(theta: number, T: number): number {
  if (!(T > 0)) return 0;
  const x = theta / T;
  if (x > 60) return 0;
  return R_GAS * theta / (Math.exp(x) - 1);
}

/** Cv of one species at T, J/(mol·K). Exact 3/2 R for a monatomic gas. */
export function speciesCv(species: GasSpecies, T: number): number {
  const p = GAS_PROPERTIES[species];
  let cv = R_GAS * (1.5 + p.rotationalModes);
  for (const theta of p.vibrationalTemperatures) cv += einsteinCv(theta, T);
  return cv;
}

/** Cp of one species at T, J/(mol·K). Ideal gas, so Cp = Cv + R. */
export function speciesCp(species: GasSpecies, T: number): number {
  return speciesCv(species, T) + R_GAS;
}

/**
 * Internal energy one mole of a species holds at T (J/mol), measured from
 * absolute zero - the exact integral of speciesCv, and the scale a flow node
 * reads its temperature back from.
 *
 * Any reaction that creates or destroys gas molecules must price them with
 * this, or new moles arrive at absolute zero and cool the node that made
 * them. Because storage and reaction accounting share one function, the books
 * close by construction.
 */
export function speciesEnergy(species: GasSpecies, T: number): number {
  const p = GAS_PROPERTIES[species];
  let u = R_GAS * (1.5 + p.rotationalModes) * T;
  for (const theta of p.vibrationalTemperatures) u += einsteinEnergy(theta, T);
  return u;
}

/**
 * The temperature part of an ideal gas's molar entropy at constant pressure,
 * integral of Cp dT/T, J/(mol·K): the same rigid-rotor + Einstein modes as
 * speciesCv, so the two agree exactly. Only differences mean anything.
 */
function speciesEntropyOfT(species: GasSpecies, T: number): number {
  const p = GAS_PROPERTIES[species];
  let s = R_GAS * (2.5 + p.rotationalModes) * Math.log(T);
  for (const theta of p.vibrationalTemperatures) {
    const x = theta / T;
    s += R_GAS * (x / Math.expm1(x) - Math.log(-Math.expm1(-x)));
  }
  return s;
}

/**
 * Where a gas mixture's temperature ends up when its pressure is changed by
 * `pressureRatio` (P2/P1) at constant entropy from T1. Exact for the caloric
 * model above: T2 = T1 * ratio^(R/Cp) for a monatomic gas, and Cp's rise with
 * temperature is followed for the rest.
 */
export function isentropicGasTemperature(comp: GasComposition, T1: number, pressureRatio: number): number {
  const n = totalMoles(comp);
  if (!(n > 0) || !(T1 > 0) || !(pressureRatio > 0)) {
    throw new Error(`[GasProperties] isentropicGasTemperature: ${n} mol from ${T1} K through a pressure ratio of ${pressureRatio}`);
  }
  const s = (T: number): number => {
    let sum = 0;
    for (const species of ALL_GAS_SPECIES) {
      const m = comp[species] ?? 0;
      if (m > 0) sum += m * speciesEntropyOfT(species, T);
    }
    return sum / n;
  };
  const target = s(T1) + R_GAS * Math.log(pressureRatio);
  // Newton in ln T, where the slope is Cp: constant for a monatomic gas
  let lnT = Math.log(T1) + R_GAS * Math.log(pressureRatio) / mixtureCp(comp, T1);
  for (let i = 0; i < 40; i++) {
    const T = Math.exp(lnT);
    const step = (s(T) - target) / mixtureCp(comp, T);
    lnT -= step;
    if (Math.abs(step) < 1e-12) return Math.exp(lnT);
  }
  throw new Error(`[GasProperties] isentropicGasTemperature did not converge from ${T1} K through a ratio of ${pressureRatio}`);
}

/**
 * Get the mixture Cp in J/(mol·K) at T, using mole-fraction weighting.
 */
export function mixtureCp(comp: GasComposition, T: number): number {
  return mixtureCv(comp, T) + R_GAS;
}

/**
 * Get the mixture Cv in J/(mol·K) at T, using mole-fraction weighting.
 */
export function mixtureCv(comp: GasComposition, T: number): number {
  const total = totalMoles(comp);
  if (total <= 0) return 0;

  let cvSum = 0;
  for (const species of ALL_GAS_SPECIES) {
    const n = comp[species] ?? 0;
    if (n > 0) cvSum += n * speciesCv(species, T);
  }
  return cvSum / total;
}

/**
 * Total internal energy of a composition at T, J - the quantity a flow node
 * actually stores for its non-condensibles. Monotonically increasing in T
 * (every Cv is positive), which is what makes the inversion below safe.
 */
export function mixtureEnergy(comp: GasComposition, T: number): number {
  let u = 0;
  for (const species of ALL_GAS_SPECIES) {
    const n = comp[species] ?? 0;
    if (n > 0) u += n * speciesEnergy(species, T);
  }
  return u;
}

/**
 * Invert mixtureEnergy: the temperature at which `comp` holds `energy` joules.
 *
 * Newton on a monotonic function whose derivative is exactly the mixture's
 * heat capacity, seeded from the node's previous temperature - which is
 * always within a few K because timesteps are milliseconds, so this
 * converges in one or two evaluations. A pure monatomic mixture converges on
 * the first step because its Cv really is constant, which is the normal
 * operating state of a helium-cooled reactor: the common case pays nothing.
 */
export function temperatureFromEnergy(
  comp: GasComposition, energy: number, temperatureGuess: number,
): number {
  const n = totalMoles(comp);
  if (!(n > 0)) return temperatureGuess;
  if (!(energy > 0)) return 0;

  let T = temperatureGuess > 0 ? temperatureGuess : 300;
  for (let i = 0; i < 30; i++) {
    const f = mixtureEnergy(comp, T) - energy;
    const slope = n * mixtureCv(comp, T);   // dU/dT > 0 always
    const step = f / slope;
    T -= step;
    // A Newton step cannot be allowed to land on a non-positive temperature:
    // the energy function is only defined for T > 0. Halving back toward the
    // previous point keeps the iterate in the domain without capping the
    // answer, so the converged root is unaffected.
    if (!(T > 0)) T = (T + step) / 2;
    if (Math.abs(step) < 1e-10 * Math.max(1, T)) return T;
  }
  throw new Error(
    `[GasProperties] temperatureFromEnergy failed to converge: ${energy} J in ` +
    `${n} mol (guess ${temperatureGuess} K, last ${T} K). The caloric model is ` +
    `monotonic, so this means the energy or the composition is not finite.`);
}

// ============================================================================
// REACTION ENERGETICS
// ============================================================================
//
// Heats of reaction are DERIVED from the species' formation enthalpies rather
// than hard-coded per reaction. This is not just tidiness: the operators used
// to carry eight separate constants (graphite's four oxidant heats, hydrogen
// and CO combustion, and Zircaloy's steam and air reactions), every one of
// which is a difference of formation enthalpies and so could silently
// disagree with the others about the same molecule.
//
// WHAT "RELEASE" MEANS HERE. A reaction's participants are stored on their own
// caloric scales - gases on speciesEnergy (zero at 0 K), water on the steam
// tables (zero at the liquid triple point), solids on their own cp integral.
// An operator moves those sensible streams explicitly: the reactants carry
// their energy to the interface, the products carry theirs away, and the solid
// pays the difference. What is left over - what this function returns - is the
// purely CHEMICAL part, and it is a constant per reaction.
//
// Getting it right means correcting for the fact that each species' stored
// energy is not zero at T_REF. For species i the absolute energy is
//     A_i(T) = B_i + stored_i(T)
// and matching A_i(T_REF) to the tabulated formation enthalpy fixes
//     B_i = formationEnthalpy_i - stored_i(T_REF).
// The chemical release is then the B difference, which is what this returns.
// Pass each participant's stored energy at T_REF; for an element in its
// reference state with no gas-phase stored energy (graphite, Zr metal) that
// is simply zero.
//
// Because the sensible streams carry the temperature dependence, the heat that
// actually appears at a given temperature follows Kirchhoff's law without
// anything here being a function of T.

/** One side of a reaction: a species' stoichiometric coefficient and the
 *  energy one mole of it holds at T_REF on the scale its node stores it on. */
export interface ReactionParticipant {
  moles: number;
  /** J/mol: formation enthalpy at T_REF. */
  formationEnthalpy: number;
  /** J/mol: stored energy at T_REF on this participant's own caloric scale. */
  storedEnergyAtRef: number;
}

/** A gas participant, priced straight from the species table. */
export function gasParticipant(
  species: GasSpecies, moles: number,
): ReactionParticipant {
  return {
    moles,
    formationEnthalpy: GAS_PROPERTIES[species].formationEnthalpy,
    storedEnergyAtRef: speciesEnergy(species, T_REF),
  };
}

/**
 * The STANDARD energy of reaction at T_REF (J, positive = exothermic): the
 * plain difference of formation enthalpies, which is the number a textbook
 * or a JANAF table quotes, and what the operators' old hard-coded constants
 * were. Use this for verification and display.
 *
 * It is NOT what an operator should add to a node - see
 * reactionEnergyRelease.
 */
export function standardReactionEnergy(
  reactants: ReactionParticipant[], products: ReactionParticipant[],
): number {
  const h = (p: ReactionParticipant) => p.moles * p.formationEnthalpy;
  return reactants.reduce((a, p) => a + h(p), 0) -
    products.reduce((a, p) => a + h(p), 0);
}

/** Total stored energy at T_REF, reactants minus products - the bridge
 *  between reactionEnergyRelease and standardReactionEnergy. */
export function reactionStoredAtRef(
  reactants: ReactionParticipant[], products: ReactionParticipant[],
): number {
  const s = (p: ReactionParticipant) => p.moles * p.storedEnergyAtRef;
  return reactants.reduce((a, p) => a + s(p), 0) -
    products.reduce((a, p) => a + s(p), 0);
}

/**
 * Chemical energy released (J, positive = exothermic) by one pass of a
 * reaction, on the SCALE THE NODES STORE THEIR ENERGY ON.
 *
 * This differs from standardReactionEnergy by the participants' stored energy
 * at T_REF, and the difference is not small: for C + H2O -> CO + H2 the
 * standard value is -131.3 kJ/mol but this returns -162.3, because a mole of
 * steam is stored carrying ~43 kJ (mostly its latent heat) that a mole of CO
 * or H2 at the same temperature is not.
 *
 * That is deliberate, and it is the point. An operator moves the sensible
 * streams explicitly, each priced on its own node's storage scale, so the
 * constant it adds on top has to be on that same scale or the books do not
 * close. Add the stored energies back and you recover the standard value
 * exactly - which is what check-caloric-model asserts, and is also why the
 * heat that physically appears at temperature T follows Kirchhoff's law
 * without anything here being a function of T.
 */
export function reactionEnergyRelease(
  reactants: ReactionParticipant[], products: ReactionParticipant[],
): number {
  const b = (p: ReactionParticipant) =>
    p.moles * (p.formationEnthalpy - p.storedEnergyAtRef);
  return reactants.reduce((a, p) => a + b(p), 0) -
    products.reduce((a, p) => a + b(p), 0);
}

/**
 * Get the mixture gamma (Cp/Cv) at T, using mole-fraction weighting.
 */
export function mixtureGamma(comp: GasComposition, T: number): number {
  const cv = mixtureCv(comp, T);
  // Every speciesCv is strictly positive, so a non-positive mixture Cv means
  // the composition is empty - and an empty gas has no ratio of specific
  // heats. This used to answer 1.4 (air), which is a number, not an answer:
  // it feeds a sound speed and a choked-flow coefficient, so a caller that
  // reached here would get a confident discharge rate for nothing at all.
  // Both call paths (ncgSoundSpeed, ncgCriticalFluxFactor) and both of their
  // callers in connection-hydraulics already require moles, so this is a
  // guard rail, not a branch the simulation takes.
  if (!(cv > 0)) {
    throw new Error(
      `[GasProperties] mixtureGamma: mixture Cv is ${cv} J/(mol-K) at T=${T} K for ` +
      `composition ${compositionSummary(comp)} (${totalMoles(comp)} mol). An empty ` +
      `gas has no gamma; the caller must check for moles before asking rather ` +
      `than be handed air's 1.4.`);
  }
  return (cv + R_GAS) / cv;
}

/** Cp/Cv of steam: ~1.33 at 100 C and below, ~1.13 near the critical point. */
export function steamGamma(T_K: number): number {
  return 1.33 - 0.20 * Math.min(1, Math.max(0, (T_K - 373) / (647 - 373)));
}

/** Cp/Cv of a gas and the steam in it. */
export function steamNcgGamma(ncg: GasComposition, steamMoles: number, T_K: number): number {
  const ncgMoles = totalMoles(ncg);
  if (!(ncgMoles + steamMoles > 0)) {
    throw new Error(
      `[GasProperties] steamNcgGamma: ${ncgMoles} mol of NCG plus ${steamMoles} mol of steam at T=${T_K} K ` +
      `(NCG ${compositionSummary(ncg)}). An empty vapour space has no gamma.`);
  }
  const cp_steam = 37;                       // J/(mol-K)
  const cv_steam = cp_steam / steamGamma(T_K);
  const cp_ncg = ncgMoles > 0 ? mixtureCp(ncg, T_K) : 0;
  const cv_ncg = ncgMoles > 0 ? mixtureCv(ncg, T_K) : 0;
  return (steamMoles * cp_steam + ncgMoles * cp_ncg) / (steamMoles * cv_steam + ncgMoles * cv_ncg);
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
