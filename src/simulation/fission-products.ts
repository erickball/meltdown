/**
 * What the fuel holds, and how fast it lets go of it, class by class.
 *
 * WHAT A CORE HOLDS. One table, mol per watt of rated thermal power, for the
 * nine classes the gas composition carries (gas-properties.ts: the noble gas
 * and the eight aerosol classes). The elemental inventory of a core is not a
 * fission yield - most of the mass is in STABLE isotopes that pile up with
 * burn-up, and the radioactive part of each element saturates - so the table
 * is the long-lived and stable yield of each class times the fissions the core
 * has done, with the short-lived part added where it matters:
 *
 *   fissions = NOBLE_MOL_PER_W / 0.25, the noble gas yield: 2.8 umol of
 *   fissions per watt, which is 658 kg of heavy metal per GWt - a core about
 *   650 effective full-power days through its life. The anchor is deliberate:
 *   the noble gas figure is the one the consequence model measures a core's
 *   rated power against (source-term.ts), and it has not moved.
 *
 * Checked against the MACCS sample 3412 MWt PWR inventory (NUREG/CR-6604
 * Table 1.4.3.2.2, which is where consequences/dose-data.json gets its
 * activities): the activity of each class, turned back into moles through each
 * nuclide's half-life, gives Cs-137 162 mol/GWt against the 172 this table
 * implies (Cs-137 is 41% of the caesium yield), Sr-90 124 against 162, I-131
 * 1.6 against the ~1.4 its yield and 8-day half-life saturate at, Kr-85 5.9,
 * Xe-133 2.2. The classes agree with that table wherever it can see them.
 *
 * WHAT THE IODINE FIGURE MEANS. 27 mol/GWt is 3.4 kg - about 12 kg in a large
 * PWR, which is the figure the literature gives. The model used to carry 250
 * mol/GWt of lumped "CsI", so it held nine times too much iodine and two and a
 * half times too little caesium. It made no difference to dose, because the
 * consequence model works in RELEASE FRACTIONS and normalises by the same
 * inventory it released from, but it made the aerosol the wrong mixture.
 *
 * HOW IT COMES OUT: ORNL-Booth, diffusion out of spherical fuel grains, the
 * model MELCOR's own best practice uses (NUREG/CR-7008 Table 3-3, the
 * "Modified ORNL-Booth" column, which is what SOARCA ran):
 *
 *   D = D0 exp(-Q/RT),  D0 = 1e-6 m2/s, Q = 3.814e5 J/mol, grain radius 6 um
 *
 * and a scaling factor per class on that diffusivity. Every class diffuses on
 * the caesium curve, faster or slower by its factor, which is a crude picture
 * (the lanthanides do not leave the fuel by grain diffusion at all - they
 * leave with the fuel) and is what the factors are fitted to stand in for.
 *
 * The progress of that diffusion is one number per fuel ledger, the
 * dimensionless D*t/a^2 (`booth` on FissionProducts). It starts at
 * BOOTH_GAP, the point on the curve where 5% has come out, because the 5% that
 * sits at the grain boundaries and in the rod gap at the start of an accident
 * DID diffuse there, over the fuel's life at power. Starting from zero instead
 * would also mean starting from an infinite release rate: the Booth solution
 * goes as sqrt(t), so its slope at the origin is unbounded, and no integrator
 * survives that.
 *
 * WHAT THIS IS NOT. There is no oxidising/reducing chemistry (Ba, Mo and Ru
 * release all depend on it, and MELCOR's own manual calls its treatment
 * crude), no fuel volatilisation carrying refractories out with the matrix, no
 * dependence on burn-up in D0, and the class-to-class scaling is applied to
 * the grain diffusivity rather than to a chemistry each class has of its own.
 */
import { FP_CLASSES, GAS_PROPERTIES, type GasSpecies } from './gas-properties';

/** The species the fuel holds an inventory of: the noble gas and the classes. */
export const FP_SPECIES: readonly GasSpecies[] = ['Xe', ...FP_CLASSES] as const;

/** Moles of one or more of those species. */
export type FpMoles = Partial<Record<GasSpecies, number>>;

/**
 * What an equilibrium core holds per watt it is rated at, mol/W.
 *
 * Xe    the noble gases, Xe and Kr: yield 0.25 - the anchor (unchanged).
 * I     halogens. Long-lived iodine is I-127 and I-129 only (0.009); the rest
 *       of the chain is a precursor of xenon and has decayed away. Plus ~2
 *       mol/GWt of I-131/133/135 standing in saturation.
 * Cs    alkali metals: Cs-133 (0.067), Cs-137 (0.062), Cs-135 net of the
 *       Xe-135 its chain loses to neutron capture (~0.02), plus Rb.
 * Te    chalcogens. Te-132 is 3 days and mostly gone to xenon; the standing
 *       element is Te-125/126/128/130, yield ~0.02.
 * BaSr  alkaline earths: Sr (0.094, over half of it Sr-90) and Ba (0.067,
 *       Ba-138, plus Ba-140 in saturation).
 * Ru    noble metals, the A~100 yield peak: Mo, Tc, Ru, Rh, Pd, ~0.45 between
 *       them. The heaviest class in the core by mole and by mass.
 * Ce    Ce-140 and Ce-142 (0.124), PLUS the plutonium and neptunium this class
 *       carries in the consequence model (Pu-239 alone is 441 mol/GWt in the
 *       MACCS table). They are in the fuel lattice, not the grain boundaries,
 *       and leaving them out would make every Ce-class release fraction three
 *       times what it should be.
 * La    lanthanides and the refractories grouped with them: Zr (0.30), Nd
 *       (0.20), La, Pr, Y, Sm. Never released in any quantity - scale 4e-8 -
 *       but it is what the zirconium and yttrium activities are measured
 *       against.
 * Ag    silver, from fission only (A~109-111 is the deep valley of the yield
 *       curve, ~5e-4). The silver of an Ag-In-Cd control rod is a far bigger
 *       pool and is not in here: nothing in the model releases it yet.
 */
export const CORE_MOL_PER_W: Readonly<Record<string, number>> = {
  Xe: 700e-9,
  I: 27e-9,
  Cs: 417e-9,
  Te: 57e-9,
  BaSr: 456e-9,
  Ru: 1260e-9,
  Ce: 1020e-9,
  La: 1930e-9,
  Ag: 1.4e-9,
};

/**
 * Of a class's inventory, what sits in the rod gap and at the grain boundaries
 * when an accident starts - the part that comes out as soon as the cladding
 * opens, whatever the fuel is doing (rod-burst.ts, GAP_SHARE).
 *
 * NUREG-1465's gap release phase: 5% of the noble gases, the halogens and the
 * alkali metals, and none of anything else. The same 5% is where BOOTH_GAP
 * puts the start of the diffusion curve, so the two agree on what has already
 * left the grains.
 */
export const GAP_BEARING: Readonly<Record<string, boolean>> = {
  Xe: true, I: true, Cs: true,
};

/** Grain diffusion (NUREG/CR-7008 Table 3-3, Modified ORNL-Booth). */
export const BOOTH_D0 = 1e-6;        // m2/s
export const BOOTH_Q = 3.814e5;      // J/mol
export const GRAIN_RADIUS = 6e-6;    // m
const R_GAS = 8.314;                 // J/mol-K

/**
 * What each class's diffusivity is, as a multiple of caesium's (the same
 * table). Iodine and tellurium come out at two thirds of caesium's rate, the
 * alkaline earths at 4e-4 of it, the noble metals 0.0025, the lanthanides and
 * cerium 4e-8 - which is to say, never. Silver is MELCOR's class 11 (the
 * Ag-In-Cd group), 0.25.
 */
export const CLASS_SCALE: Readonly<Record<string, number>> = {
  Xe: 1,
  Cs: 1,
  I: 0.64,
  Te: 0.64,
  BaSr: 4e-4,
  Ru: 0.0025,
  Ce: 4e-8,
  La: 4e-8,
  Ag: 0.25,
};

/** d(D t / a^2)/dt at this fuel temperature, 1/s. */
export function boothRate(T: number): number {
  return BOOTH_D0 * Math.exp(-BOOTH_Q / (R_GAS * T)) / (GRAIN_RADIUS * GRAIN_RADIUS);
}

/** Where the Booth solution's two branches meet. */
const BOOTH_SPLIT = 1 / (Math.PI * Math.PI);

/**
 * The Booth solution: what fraction of a grain's inventory has diffused out
 * after a dimensionless time x = D t / a^2 (NUREG/CR-7008 Equations 5 and 6).
 */
export function boothFraction(x: number): number {
  if (!(x > 0)) return 0;
  return x < BOOTH_SPLIT
    ? 6 * Math.sqrt(x / Math.PI) - 3 * x
    : 1 - 6 / (Math.PI * Math.PI) * Math.exp(-Math.PI * Math.PI * x);
}

/** Its slope, dF/dx. Unbounded at x = 0 (see BOOTH_GAP). */
export function boothSlope(x: number): number {
  if (!(x > 0)) return Infinity;
  return x < BOOTH_SPLIT
    ? 3 / Math.sqrt(Math.PI * x) - 3
    : 6 * Math.exp(-Math.PI * Math.PI * x);
}

/**
 * The FRACTIONAL rate at which what is still in the grain comes out, per unit
 * of dimensionless time: F'(x) / (1 - F(x)). This, rather than F itself, is
 * what the release operator wants - it books a rate against the inventory that
 * is actually there, so relocated and newly failed fuel can join the pool
 * without the books having to remember where each part of it is on the curve.
 *
 * Long after the start it settles at pi^2, the exponential tail of the Booth
 * solution.
 */
export function boothShedding(x: number): number {
  const left = boothFraction(x);
  if (!(left < 1)) return Math.PI * Math.PI;
  return boothSlope(x) / (1 - left);
}

/**
 * Where on the curve a core starts: the point at which 5% has diffused out,
 * which is the gap and grain-boundary inventory the fuel accumulated at power.
 * Solved once from boothFraction (6 sqrt(x/pi) - 3x = 0.05).
 */
export const BOOTH_GAP = (() => {
  let lo = 0, hi = BOOTH_SPLIT;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (boothFraction(mid) < 0.05) lo = mid; else hi = mid;
  }
  return lo;
})();

/**
 * Where on the curve a fraction `f` of the caesium class has come out: the
 * inverse of boothFraction, for putting a reloaded save back where its release
 * had got to. Never below BOOTH_GAP, where a core starts.
 */
export function boothProgressAt(f: number): number {
  if (!(f > 0.05)) return BOOTH_GAP;
  if (f >= 1) return 1;            // F(1) is 1 - 6e^-pi^2/pi^2, within 4e-5 of 1
  let lo = BOOTH_GAP, hi = 1;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (boothFraction(mid) < f) lo = mid; else hi = mid;
  }
  return lo;
}

/** The inventory of a core rated at `watts`, or the `share` of it this node holds. */
export function coreInventory(watts: number, share = 1): FpMoles {
  const out: FpMoles = {};
  for (const s of FP_SPECIES) out[s] = CORE_MOL_PER_W[s] * watts * share;
  return out;
}

/**
 * The classes that carry the decay heat a release takes with it: the noble
 * gas, the halogens, the alkali metals and tellurium. Between them they hold
 * most of the short-lived activity (VOLATILE_DECAY_SHARE in rate-operators.ts);
 * the rest of the classes hold most of the MOLES, which is why the fraction of
 * the inventory that has escaped has to be asked of these and not of the lot.
 */
export const VOLATILE_SPECIES: readonly GasSpecies[] = ['Xe', 'I', 'Cs', 'Te'] as const;

/** mol in an inventory, summed over `which` (every class by default). */
export function fpTotal(inv: FpMoles | undefined, which: readonly GasSpecies[] = FP_SPECIES): number {
  if (!inv) return 0;
  let n = 0;
  for (const s of which) n += inv[s] ?? 0;
  return n;
}

/** kg of aerosol in an inventory: the classes, the noble gas left out. */
export function fpAerosolMass(inv: FpMoles | undefined): number {
  if (!inv) return 0;
  let kg = 0;
  for (const s of FP_CLASSES) kg += (inv[s] ?? 0) * GAS_PROPERTIES[s].molecularWeight;
  return kg;
}
