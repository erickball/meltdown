/**
 * What reactor fuel is made of: which heavy metals, in what shares, as an oxide
 * or as metal. The shares are free, so any of them can be mixed with any other.
 *
 * The metals are taken to fill the room each would by itself, and to be as dense
 * as the solid can be made.
 *
 * LEFT OUT: U-234 and U-236 (1% of highly enriched uranium), Pu-238 and Am-241.
 */
import { FUEL_DENSITY, SOLID_DENSITY, type FuelSolid } from './solid-properties';

export type FuelMaterial = 'UO2' | 'metal';
export type PlutoniumGrade = 'reactor' | 'weapons';

/** Shares of the heavy metal are by weight, 0-1. What is not plutonium, U-233 or thorium is uranium. */
export interface FuelMakeup {
  /** U-235 in that uranium, weight fraction (0.00711 natural) */
  enrichment: number;
  plutonium?: number;
  /** Which isotopes the plutonium is (reactor) */
  plutoniumGrade?: PlutoniumGrade;
  uranium233?: number;
  thorium?: number;
  /** 'UO2' is the oxide of whatever metals these are. */
  fuelMaterial: FuelMaterial;
}

/** Isotopes of plutonium by weight: out of spent light-water fuel, and bred quickly for weapons. */
export const PLUTONIUM: Record<PlutoniumGrade, Record<string, number>> = {
  reactor: { Pu239: 0.60, Pu240: 0.24, Pu241: 0.10, Pu242: 0.06 },
  weapons: { Pu239: 0.94, Pu240: 0.06 },
};

/**
 * Neutrons each gives off untouched, per second per kg of it: from fissions of
 * its own, and, in an oxide, from oxygen struck by its alpha particles.
 * (Reilly et al., Passive Nondestructive Assay of Nuclear Materials, NUREG/CR-5550,
 * tables 11-1 and 11-3.)
 */
const NUCLIDES: Record<string, { mass: number; element: 'U' | 'Pu' | 'Th'; fissions: number; alphas: number }> = {
  Th232: { mass: 232.04, element: 'Th', fissions: 6e-5, alphas: 0.022 },
  U233: { mass: 233.04, element: 'U', fissions: 0.86, alphas: 4800 },
  U235: { mass: 235.04, element: 'U', fissions: 0.299, alphas: 0.71 },
  U238: { mass: 238.05, element: 'U', fissions: 13.6, alphas: 0.083 },
  Pu239: { mass: 239.05, element: 'Pu', fissions: 21.8, alphas: 38100 },
  Pu240: { mass: 240.05, element: 'Pu', fissions: 1.02e6, alphas: 141000 },
  Pu241: { mass: 241.06, element: 'Pu', fissions: 50, alphas: 1300 },
  Pu242: { mass: 242.06, element: 'Pu', fissions: 1.72e6, alphas: 2000 },
};
const OXYGEN = 2 * 15.999;
const AVOGADRO = 0.602214;      // atoms/(barn cm) of 1 g/cm³ of something of 1 g/mol

/** m³ that a mole of each takes up. */
const ROOM = {
  UO2: { U: 0.27003 / FUEL_DENSITY.oxide.U, Pu: 0.27105 / FUEL_DENSITY.oxide.Pu, Th: 0.26404 / FUEL_DENSITY.oxide.Th },
  metal: { U: 0.23803 / FUEL_DENSITY.metal.U, Pu: 0.23905 / FUEL_DENSITY.metal.Pu, Th: 0.23204 / FUEL_DENSITY.metal.Th },
};

/** Why there can be no such fuel, if there can't. */
export function fuelProblem(f: FuelMakeup): string | undefined {
  const { enrichment: e, plutonium: pu = 0, uranium233: u3 = 0, thorium: th = 0 } = f;
  if (![e, pu, u3, th].every(x => x >= 0 && x <= 1)) return 'Each share of the fuel has to be between 0 and 100%';
  // (shares typed as percentages can add up to a hair over 1)
  if (pu + u3 + th > 1 + 1e-9) return `Plutonium, U-233 and thorium come to ${+((pu + u3 + th) * 100).toFixed(2)}% of the fuel, more than all of it`;
  if (f.plutoniumGrade !== undefined && !PLUTONIUM[f.plutoniumGrade]) return `There is no '${f.plutoniumGrade}' plutonium`;
  return undefined;
}

/** Share of each nuclide in the heavy metal, by weight. */
export function heavyMetal(f: FuelMakeup): Record<string, number> {
  const wrong = fuelProblem(f);
  if (wrong) throw new Error(`[Fuel] ${wrong}`);
  const { enrichment: e, plutonium: pu = 0, uranium233: u3 = 0, thorium: th = 0 } = f;
  const uranium = 1 - pu - u3 - th, grade = PLUTONIUM[f.plutoniumGrade ?? 'reactor'];
  const shares: Record<string, number> = { U235: uranium * e, U238: uranium * (1 - e), U233: u3, Th232: th };
  for (const [n, x] of Object.entries(grade)) shares[n] = pu * x;
  return Object.fromEntries(Object.entries(shares).filter(([, x]) => x > 1e-9));
}

/** Of the solid: kg/m³, and how much of that is heavy metal. */
export function fuelDensity(f: FuelMakeup): { total: number; heavyMetal: number } {
  let moles = 0, room = 0;      // for each kg of heavy metal
  for (const [n, x] of Object.entries(heavyMetal(f))) {
    const m = x / NUCLIDES[n].mass * 1000;
    moles += m; room += m * ROOM[f.fuelMaterial][NUCLIDES[n].element];
  }
  const oxygen = f.fuelMaterial === 'metal' ? 0 : moles * OXYGEN / 1000;
  return { total: (1 + oxygen) / room, heavyMetal: 1 / room };
}

/** What it is as something that holds, conducts and melts (solid-properties.ts). */
export function fuelSolid(f: FuelMakeup): FuelSolid {
  const moles = { U: 0, Pu: 0, Th: 0 };
  for (const [n, x] of Object.entries(heavyMetal(f))) moles[NUCLIDES[n].element] += x / NUCLIDES[n].mass;
  const all = moles.U + moles.Pu + moles.Th, oxide = f.fuelMaterial !== 'metal';
  if (moles.U === all) return oxide ? 'uo2' : 'uranium-metal';
  return { oxide, plutonium: moles.Pu / all, thorium: moles.Th / all };
}

/** Atoms/(barn cm) of each nuclide, for fuel `packed` as close as the solid can be (1). */
export function fuelAtoms(f: FuelMakeup, packed = 1): Record<string, number> {
  const metal = fuelDensity(f).heavyMetal / 1000 * packed, out: Record<string, number> = {};
  let atoms = 0;
  for (const [n, x] of Object.entries(heavyMetal(f))) atoms += out[n] = metal * x / NUCLIDES[n].mass * AVOGADRO;
  if (f.fuelMaterial !== 'metal') out.O16 = 2 * atoms;
  return out;
}

/** Neutrons the fuel gives off by itself before it has ever been used, per second per kg of heavy metal. */
export function ownNeutrons(f: FuelMakeup): number {
  return Object.entries(heavyMetal(f)).reduce((s, [n, x]) =>
    s + x * (NUCLIDES[n].fissions + (f.fuelMaterial === 'metal' ? 0 : NUCLIDES[n].alphas)), 0);
}

/** How close TRISO kernels are packed: 10.5 g/cm³ for UO2. */
export const KERNEL_PACKING = 10500 / SOLID_DENSITY.uo2;

/** The fuel of a core as it is stored on its component. Kernels in pebbles are always oxide. */
export function fuelMakeupOf(core: Partial<FuelMakeup> & { fuelForm?: string }): FuelMakeup {
  const pebbles = core.fuelForm === 'pebbles';
  return {
    enrichment: core.enrichment ?? (pebbles ? 0.085 : 0.05),
    plutonium: core.plutonium, plutoniumGrade: core.plutoniumGrade, uranium233: core.uranium233, thorium: core.thorium,
    fuelMaterial: pebbles ? 'UO2' : core.fuelMaterial ?? 'UO2',
  };
}

/** In words, as "8% reactor-grade plutonium, 92% uranium at 0.25% U-235". */
export function describeFuel(f: FuelMakeup): string {
  const pct = (x: number) => `${+(x * 100).toFixed(2)}%`, parts: string[] = [];
  const { plutonium: pu = 0, uranium233: u3 = 0, thorium: th = 0 } = f, uranium = 1 - pu - u3 - th;
  if (pu > 0) parts.push(`${pct(pu)} ${f.plutoniumGrade ?? 'reactor'}-grade plutonium`);
  if (u3 > 0) parts.push(`${pct(u3)} U-233`);
  if (th > 0) parts.push(`${pct(th)} thorium`);
  if (uranium > 1e-9) parts.push(`${parts.length ? `${pct(uranium)} ` : ''}uranium at ${pct(f.enrichment)} U-235`);
  return parts.join(', ');
}

/** The same from the core dialog's fields, which are in percent, to store on the component. */
export function fuelFromDialog(p: Record<string, any>): FuelMakeup {
  const share = (pct?: number) => pct ? pct / 100 : undefined;
  return {
    enrichment: (p.enrichmentPct ?? 5) / 100, fuelMaterial: p.fuelMaterial || 'UO2',
    plutonium: share(p.plutoniumPct), plutoniumGrade: p.plutoniumPct ? p.plutoniumGrade ?? 'reactor' : undefined,
    uranium233: share(p.uranium233Pct), thorium: share(p.thoriumPct),
  };
}
