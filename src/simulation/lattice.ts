/**
 * Reactivity of a core from what it is built of: fuel, coolant, moderator and
 * absorbers, each its own choice.
 *
 * The core is turned into one repeating cell (a pin and its water, a pebble and
 * its gas, a channel of pins in a block of graphite or a tank of heavy water),
 * lattice-cell.ts finds what neutrons do in it from measured cross sections, and
 * core-leakage.ts what leaks. There is no constant here fitted to a reactor, and
 * no list of reactor types: whether voiding adds or takes reactivity, how much
 * hot fuel takes, and how long a neutron lives all come out of the arrangement.
 *
 * Against Monte Carlo (scripts/check-lattice-cell.ts, docs/core-physics.md) k is
 * good to about 1%, 1.5% for fast cores.
 *
 * Where in the core anything is, a core in one piece cannot say: one half voiding
 * is the whole core half voided. For one cut into levels and rings, LatticeConstants
 * gives what core-regions.ts needs to work out each part as it is.
 *
 * LEFT OUT: burnup (the fuel is what it was built with); what gas coolant absorbs;
 * pellets and cladding getting wider.
 */
import { solveCell, plainMaterial, type Cell, type CellLumps, type CellMaterial, type CellZone } from './lattice-cell';
import { equivalentSphere, wholeCore } from './core-leakage';
import { collapse, collapseSpectrum, cylinderK, FEW, FEW_LENGTH, type FewGroup } from './core-regions';
import { SOLID_DENSITY } from './solid-properties';

export type FuelMaterial = 'UO2' | 'metal';
export type TubeMaterial = 'zircaloy' | 'stainless-steel';

export interface LatticeParams {
  /** U-235 in uranium, weight fraction (0.00711 natural) */
  enrichment: number;
  /** Plutonium (reactor grade) in heavy metal, weight fraction; absent, none. */
  plutonium?: number;
  fuelMaterial: FuelMaterial;
  /** fuel rod, or pebble, outer diameter (m) */
  rodDiameter: number;
  /** number of fuel rods (in all the channels together), or of pebbles */
  rodCount: number;
  /** m, of cladding round each rod (0.6 mm) */
  cladThickness?: number;
  /** (zircaloy) */
  cladMaterial?: TubeMaterial;
  /** m, across a hole down the middle of the pellets (none) */
  pelletHole?: number;
  /** Share of the core taken by steel other than cladding, as the boxes round bundles are. It is stirred into the coolant. */
  steelFraction?: number;
  /** core diameter (m) */
  coreDiameter: number;
  /** active fuel height (m) */
  activeHeight: number;

  /** The liquid among the fuel, by its name in coolant.ts (water). */
  coolant?: string;
  /** Share of D2O in water, by molecules, in the coolant (0). */
  heavyWaterFraction?: number;

  /** Graphite in the core (m³): what the pebbles are made of, or blocks the rods or channels stand in. */
  solidModeratorVolume?: number;
  /** m³ of fuel compound, in `grainDiameter` grains through each pebble. Absent, the fuel is rods. */
  fuelVolume?: number;
  /** m (0.0005) */
  grainDiameter?: number;
  /** What stands all round the core (m) */
  reflectorThickness?: number;
  /** Absent, that is graphite. Otherwise the coolant, with steel taking this share of the room. */
  reflectorSteel?: number;

  /** Rods in clusters, each in a tube of its own. What is not tube is moderator. */
  channels?: {
    count: number;
    /** Where the rods of one channel stand, from the middle out (m). */
    rings: Array<{ rods: number; radius: number; phase?: number }>;
    /** Walls from the inside out, radii in m. Between them is gas. The first one's inside holds the coolant. */
    tubes: Array<{ inner: number; outer: number; material: TubeMaterial }>;
    /** Outside them: graphite (solidModeratorVolume is then worked out), or water with this much D2O. */
    moderator: 'graphite' | { heavyWaterFraction: number };
  };

  // What the core is like to begin with, which reactivity is reckoned from
  refModeratorDensity: number;      // kg/m³ of coolant
  refFuelTemp: number;              // K
  refCoolantTemp?: number;          // K (580)
  /** K, of graphite, or the water outside the channels (as the coolant) */
  refModeratorTemp?: number;
  /** kg/m³, of the water outside the channels (1000) */
  refSeparateDensity?: number;
  /** kg/m³, of the coolant round the core (as in it), for a core with `reflectorSteel` */
  refAroundDensity?: number;
}

/** The core as it is at some moment. What is not given is as at the start. */
export interface CoreState {
  fuelTemp: number;
  /** kg/m³, of liquid and its vapour together */
  coolantDensity: number;
  coolantTemp?: number;
  moderatorTemp?: number;
  separateDensity?: number;
  /** Natural boron in the coolant, ppm by weight */
  boronPpm?: number;
  /** kg/m³, of the coolant round the core */
  aroundDensity?: number;
  /** How long the fuel is, and how wide the core, over what they were built as. Each bundle keeps its rods; the coolant fills what opens up. */
  fuelStretch?: number;
  widthStretch?: number;
}

export interface DerivedNeutronics {
  /** k_eff at reference conditions, all rods out */
  kEffRef: number;
  /** excess reactivity (k-1)/k at reference, rods out (>=0 means critical is reachable) */
  excessReactivity: number;
  /** Doppler: d(rho)/dT_fuel (1/K), evaluated at reference */
  fuelTempCoeff: number;
  /** d(rho)/d(coolant density) (per kg/m³), evaluated at reference */
  coolantDensityCoeff: number;
  /** d(rho)/dT_coolant at constant density (1/K) */
  coolantTempCoeff: number;
  /** neutron generation time Λ (s) */
  promptNeutronLifetime: number;
  /** Delayed neutrons, of all those made, and how fast they come (1/s) */
  delayedNeutronFraction: number;
  precursorDecayConstant: number;
  /** moderator-to-fuel volume ratio (diagnostic; ~1.5-2.5 typical PWR) */
  moderationRatio: number;
  /** true when d(k)/d(rho_mod) < 0: MORE water reduces reactivity */
  overModerated: boolean;
}

// --- What things are made of ------------------------------------------------

const AVOGADRO = 0.602214;      // atoms/(barn cm) of 1 g/cm³ of something of 1 g/mol

/** Atoms to a kilogram, in mol, of each liquid in coolant.ts. */
function liquidAtoms(id: string, heavy: number): Record<string, number> {
  switch (id) {
    case 'water': {
      const moles = 1000 / (18.015 * (1 - heavy) + 20.028 * heavy);
      return { H_H2O: 2 * moles * (1 - heavy), D_D2O: 2 * moles * heavy, O16: moles };
    }
    // 2 LiF + BeF2, its lithium 99.995% Li-7
    case 'flibe': { const m = 1000 / (2 * 7.016 + 9.012 + 4 * 18.998); return { Li7: 2 * m * 0.99995, Li6: 2 * m * 5e-5, Be9: m, F19: 4 * m }; }
    // 60% NaNO3, 40% KNO3 by weight
    case 'nitrate': { const a = 600 / 84.99, b = 400 / 101.1; return { Na23: a, K: b, N14: a + b, O16: 3 * (a + b) }; }
    case 'lead': return { Pb: 1000 / 207.2 };
    case 'lead-bismuth': return { Pb: 445 / 207.2, Bi209: 555 / 208.98 };
  }
  throw new Error(`[Lattice] what neutrons do in a coolant called '${id}' is not known: add its atoms to liquidAtoms in lattice.ts`);
}

/** Natural boron, mol to a kilogram. */
const BORON_10 = 0.199 * 1000 / 10.811, BORON_11 = 0.801 * 1000 / 10.811;
/** Every space has at least this much gas in it, atoms/(barn cm) of helium: about 1 kg/m³. */
const GAS = 1.5e-4;
const TUBE: Record<TubeMaterial, Record<string, number>> = {
  'zircaloy': { Zr: SOLID_DENSITY.zircaloy / 1000 * AVOGADRO / 91.22 },
  'stainless-steel': Object.fromEntries(Object.entries({ Fe: 0.70 / 55.85, Cr: 0.19 / 52.0, Ni: 0.09 / 58.69, Mn55: 0.02 / 54.94 })
    .map(([n, x]) => [n, x * SOLID_DENSITY['stainless-steel'] / 1000 * AVOGADRO])),
};
const GRAPHITE_DENSITY = 1750;      // kg/m³, as in factory.ts
const GRAPHITE = { C_graphite: GRAPHITE_DENSITY / 1000 * AVOGADRO / 12.011, B10: GRAPHITE_DENSITY / 1000 * 1e-6 * AVOGADRO * 0.199 / 10.811 };   // with 1 ppm of boron

function fuelAtoms(p: LatticeParams, density: number): Record<string, number> {
  const e = p.enrichment, pu = p.plutonium ?? 0;
  if (!(e >= 0 && e <= 1 && pu >= 0 && pu <= 1)) throw new Error(`[Lattice] fuel of ${e} U-235 and ${pu} plutonium`);
  const solid = p.pelletHole ? 1 - (p.pelletHole / (p.rodDiameter - 2 * (p.cladThickness ?? 0.0006))) ** 2 : 1;
  if (!(solid > 0)) throw new Error(`[Lattice] a hole ${p.pelletHole} m across leaves nothing of the pellet`);
  const metal = solid * density / 1000 * AVOGADRO * (p.fuelMaterial === 'metal' ? 1 : 238 / 270);
  const out: Record<string, number> = {
    U235: metal * (1 - pu) * e / 235.04, U238: metal * (1 - pu) * (1 - e) / 238.05,
    // Of spent light-water fuel
    Pu239: metal * pu * 0.60 / 239.05, Pu240: metal * pu * 0.24 / 240.05, Pu241: metal * pu * 0.10 / 241.06, Pu242: metal * pu * 0.06 / 242.06,
  };
  if (p.fuelMaterial !== 'metal') out.O16 = 2 * metal / 238;
  return out;
}

// --- Control rods -----------------------------------------------------------

/**
 * One bank of control rods, as a share of the core's volume, all through it. Among
 * pins in a liquid, rods of silver-indium-cadmium the size of the pins: four banks
 * are a large PWR's 1272. In a core of pebbles, blocks or channels the rods are of
 * boron carbide and 10 cm across, and stand so far apart that a bank is less of
 * the core: four are 20 rods in a core 10 m wide. Fast neutrons are harder to
 * catch: among pins in metal or salt the rods are of boron carbide with 90% of its
 * boron B-10, and a bank is more of the core.
 */
const BANK = { slim: 0.0021, stout: 0.0005, fast: 0.005 };
const SILVER_ALLOY = { Ag: 10.17 * AVOGADRO * 0.80 / 107.87, In: 10.17 * AVOGADRO * 0.15 / 114.82, Cd: 10.17 * AVOGADRO * 0.05 / 112.41 };
const BORON_CARBIDE = { B10: 1.76 * AVOGADRO * 4 * 0.199 / 55.25, B11: 1.76 * AVOGADRO * 4 * 0.801 / 55.25, C12: 1.76 * AVOGADRO / 55.25 };

const ENRICHED_CARBIDE = { B10: 1.70 * AVOGADRO * 4 * 0.9 / 52.5, B11: 1.70 * AVOGADRO * 4 * 0.1 / 52.5, C12: 1.70 * AVOGADRO / 52.5 };

// --- The cell ---------------------------------------------------------------

interface Volumes { core: number; fuel: number; solid: number; cool: number }

/** m³ of each thing in the core. */
function volumesOf(p: LatticeParams): Volumes {
  const core = Math.PI * (p.coreDiameter / 2) ** 2 * p.activeHeight;
  if (p.fuelVolume !== undefined) {
    const balls = p.rodCount * Math.PI / 6 * p.rodDiameter ** 3;
    return { core, fuel: p.fuelVolume, solid: p.solidModeratorVolume ?? 0, cool: core - balls };
  }
  const pellet = p.rodDiameter / 2 - (p.cladThickness ?? 0.0006);
  const fuel = p.rodCount * Math.PI * pellet ** 2 * p.activeHeight, rods = p.rodCount * Math.PI * (p.rodDiameter / 2) ** 2 * p.activeHeight;
  if (p.channels) {
    const { count, tubes } = p.channels, across = (r: number) => count * Math.PI * r * r * p.activeHeight;
    return { core, fuel, solid: core - across(tubes[tubes.length - 1].outer), cool: across(tubes[0].inner) - rods };
  }
  const solid = p.solidModeratorVolume ?? 0;
  return { core, fuel, solid, cool: core * (1 - (p.steelFraction ?? 0)) - rods - solid };
}

/** The core with its fuel longer and its bundles further apart. (The steel in it, by the metre of height, is what it was.) */
function stretched(p: LatticeParams, s: CoreState): LatticeParams {
  const long = s.fuelStretch ?? 1, wide = s.widthStretch ?? 1;
  return long === 1 && wide === 1 ? p : { ...p, activeHeight: p.activeHeight * long, coreDiameter: p.coreDiameter * wide, steelFraction: (p.steelFraction ?? 0) / wide ** 2 };
}

/** One cell of the core in cm, with `banks` of control rods in it. */
export function cellOf(built: LatticeParams, s: Required<CoreState>, banks = 0): Cell {
  const p = stretched(built, s);
  const V = volumesOf(p), cm = 100;
  if (!(V.cool > 0)) throw new Error(`[Lattice] what stands in the core takes ${(V.core - V.cool).toFixed(1)} of its ${V.core.toFixed(1)} m³, which leaves no room for coolant`);
  const liquid = (id: string, heavy: number, density: number, temperature: number, boron = 0): CellMaterial => {
    const nuclides: Record<string, number> = { He4: GAS }, scale = density / 1000 * AVOGADRO / 1000;
    for (const [n, a] of Object.entries(liquidAtoms(id, heavy))) if (a * density > 0) nuclides[n] = a * scale;
    if (boron * density > 0) { nuclides.B10 = boron * 1e-6 * BORON_10 * scale; nuclides.B11 = boron * 1e-6 * BORON_11 * scale; }
    return { temperature, nuclides };
  };
  const coolant = liquid(p.coolant ?? 'water', p.heavyWaterFraction ?? 0, s.coolantDensity, s.coolantTemp, s.boronPpm);
  const graphite: CellMaterial = { temperature: s.moderatorTemp, nuclides: GRAPHITE };
  const tube = (m: TubeMaterial, T: number): CellMaterial => ({ temperature: T, nuclides: TUBE[m] });
  const slim = !(V.solid > 0) && !p.channels, fast = slim && p.coolant !== undefined && p.coolant !== 'water';
  /** Control rods for a cell of this much of the core (cm³, or cm² to the cm). */
  const control = (share: number, temperature: number): CellLumps[] => {
    if (!banks) return [];
    const r = slim ? p.rodDiameter / 2 * cm : 5;
    return [{ shape: 'pin', count: banks * BANK[fast ? 'fast' : slim ? 'slim' : 'stout'] * share / (Math.PI * r * r), radii: [{ outer: r, material: { temperature, nuclides: fast ? ENRICHED_CARBIDE : slim ? SILVER_ALLOY : BORON_CARBIDE } }] }];
  };

  if (p.fuelVolume !== undefined) {
    // A pebble: grains in graphite, a skin 5 mm thick without any, and its share of the gas
    const ball = p.rodDiameter / 2 * cm, bed = ball > 1 ? ball - 0.5 : ball * 0.83, r = (p.grainDiameter ?? 0.0005) / 2 * cm;
    const each = p.fuelVolume / p.rodCount * 1e6, grains = each / (4 / 3 * Math.PI * r ** 3);
    const edge = Math.cbrt(V.core * 1e6 / p.rodCount / (4 / 3 * Math.PI));
    return { shape: 'sphere', zones: [
      { outer: bed, material: graphite, lumps: [{ shape: 'grain', count: grains, radii: [{ outer: r, material: { temperature: s.fuelTemp, nuclides: fuelAtoms(p, 10500) } }] }] },
      { outer: ball, material: graphite },
      { outer: edge, material: coolant, lumps: control(V.core * 1e6 / p.rodCount, s.coolantTemp) },
    ] };
  }

  const pellet = (p.rodDiameter / 2 - (p.cladThickness ?? 0.0006)) * cm, rod = p.rodDiameter / 2 * cm;
  const fuel: CellMaterial = { temperature: s.fuelTemp, nuclides: fuelAtoms(p, SOLID_DENSITY[p.fuelMaterial === 'metal' ? 'uranium-metal' : 'uo2']) };
  if (s.fuelStretch !== 1) for (const n in fuel.nuclides) fuel.nuclides[n] /= s.fuelStretch;
  const pin = [{ outer: pellet, material: fuel }, { outer: rod, material: tube(p.cladMaterial ?? 'zircaloy', s.coolantTemp) }];
  const across = Math.PI * (p.coreDiameter / 2 * cm) ** 2;

  if (p.channels) {
    const { count, rings, tubes, moderator } = p.channels, zones: CellZone[] = [];
    const inChannel = rings.reduce((n, r) => n + r.rods, 0), bore = tubes[0].inner * cm;
    if (Math.abs(inChannel * count - p.rodCount) > 0.5) throw new Error(`[Lattice] ${count} channels of ${inChannel} rods are not ${p.rodCount} rods`);
    let n = 0;
    for (const ring of rings) {       // a zone to each ring, every rod having the same share of the coolant
      n += ring.rods;
      zones.push({ outer: bore * Math.sqrt(n / inChannel), material: coolant, lumps: [{ shape: 'pin', count: ring.rods, ring: { radius: ring.radius * cm, phase: ring.phase ?? 0 }, radii: pin }] });
    }
    const gas: CellMaterial = { temperature: s.coolantTemp, nuclides: { He4: GAS } };
    tubes.forEach((t, i) => {
      if (i && t.inner > tubes[i - 1].outer) zones.push({ outer: t.inner * cm, material: gas });
      zones.push({ outer: t.outer * cm, material: tube(t.material, i ? s.moderatorTemp : s.coolantTemp) });
    });
    zones.push({
      outer: Math.sqrt(across / count / Math.PI), lumps: control(across / count, s.moderatorTemp),
      material: moderator === 'graphite' ? graphite : liquid('water', moderator.heavyWaterFraction, s.separateDensity, s.moderatorTemp),
    });
    return { shape: 'cylinder', zones };
  }

  if (p.steelFraction) coolant.nuclides = mixed(coolant.nuclides, TUBE['stainless-steel'], p.steelFraction * V.core / (V.cool + p.steelFraction * V.core));
  const cell = across / p.rodCount, passage = V.cool / p.activeHeight / p.rodCount * 1e4;
  const zones: CellZone[] = [...pin.map(l => ({ outer: l.outer, material: l.material }))];
  const wet = Math.sqrt(rod * rod + passage / Math.PI);
  zones.push({ outer: V.solid > 0 ? wet : Math.sqrt(cell / Math.PI), material: coolant, lumps: V.solid > 0 ? [] : control(cell, s.coolantTemp) });
  if (V.solid > 0) zones.push({ outer: Math.sqrt(cell / Math.PI), material: graphite, lumps: control(cell, s.moderatorTemp) });
  return { shape: 'cylinder', zones };
}

/** `a` with `share` of its room taken by `b`. */
function mixed(a: Record<string, number>, b: Record<string, number>, share: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const n in a) out[n] = a[n] * (1 - share);
  for (const n in b) out[n] = (out[n] ?? 0) + b[n] * share;
  return out;
}

/** The core as it is at the start. */
function reference(p: LatticeParams): Required<CoreState> {
  const coolantTemp = p.refCoolantTemp ?? 580;
  return {
    fuelTemp: p.refFuelTemp, coolantDensity: p.refModeratorDensity, coolantTemp,
    moderatorTemp: p.refModeratorTemp ?? coolantTemp, separateDensity: p.refSeparateDensity ?? 1000, boronPpm: 0,
    aroundDensity: p.refAroundDensity ?? p.refModeratorDensity, fuelStretch: 1, widthStretch: 1,
  };
}

/** What stands round the core. */
function surroundings(p: LatticeParams, s: Required<CoreState>): CellMaterial {
  if (p.reflectorSteel === undefined) return { temperature: s.moderatorTemp, nuclides: GRAPHITE };
  const coolant: Record<string, number> = { He4: GAS };
  for (const [n, a] of Object.entries(liquidAtoms(p.coolant ?? 'water', p.heavyWaterFraction ?? 0))) if (a * s.aroundDensity > 0) coolant[n] = a * s.aroundDensity / 1000 * AVOGADRO / 1000;
  return { temperature: s.coolantTemp, nuclides: mixed(coolant, TUBE['stainless-steel'], p.reflectorSteel) };
}

/** The core worked out from nothing, which takes tens of milliseconds. */
export function solveCore(p: LatticeParams, state: Partial<CoreState>, banks = 0) {
  const s = { ...reference(p), ...state }, { smeared, kInf } = solveCell(cellOf(p, s, banks));
  const thickness = (p.reflectorThickness ?? 0) * 100;
  const around = thickness > 0 ? { thickness, material: plainMaterial(surroundings(p, s), thickness) } : undefined;
  // cm
  const radius = p.coreDiameter / 2 * 100 * s.widthStretch, height = p.activeHeight * 100 * s.fuelStretch;
  return { kInf, beta: smeared.beta, lambda: smeared.lambda, radius, height, sphere: equivalentSphere(radius, height), smeared, around };
}

const reactivity = (k: number): number => 1 - 1 / k;
function solveReactivity(p: LatticeParams, s: Partial<CoreState>, banks = 0): number {
  const c = solveCore(p, s, banks);
  return reactivity(c.around ? cylinderK(c.smeared, c.radius, c.height, c.around) : wholeCore(c.smeared, c.sphere, undefined, false).k);
}

// --- Reading it off as the plant runs ---------------------------------------

/** What is taken together with coolant density, one thing at a time. */
const APART = ['coolantTemp', 'moderatorTemp', 'boronPpm', 'separateDensity', 'aroundDensity', 'fuelStretch', 'widthStretch'] as const;

/**
 * Reactivity as a table that is worked out where the plant goes, and kept.
 *
 * Fuel temperature and coolant density are taken together. Each other thing (the
 * temperatures of coolant and moderator, boron, the density of the water outside
 * the channels or of the coolant round the core, its length and width) is taken together with coolant density and added to that, which
 * leaves out how two of those change what the other does. Between points it goes
 * by cubics that meet with the same slope.
 */
class ReactivityTable {
  private known = new Map<string, number>();
  private ref: Required<CoreState>;
  private dense: number;
  constructor(private p: LatticeParams) {
    this.ref = reference(p);
    this.dense = densest(p);
  }

  at(s: CoreState): number {
    let rho = this.look('fuelTemp', s.fuelTemp, s.coolantDensity);
    for (const what of APART) {
      const x = s[what], x0 = this.ref[what];
      if (x !== undefined && x !== x0) rho += this.look(what, x, s.coolantDensity) - this.look(what, x0, s.coolantDensity);
    }
    return rho;
  }

  private look(what: keyof typeof POINTS, x: number, density: number): number {
    let sum = 0;
    look(what, x, density, this.dense, (weight, at, _, key) => {
      let rho = this.known.get(key);
      if (rho === undefined) this.known.set(key, rho = solveReactivity(this.p, { ...this.ref, ...at() }));
      sum += weight * rho;
    });
    return sum;
  }
}

/**
 * What core-regions.ts is to know of each part of a core: cross sections in a few
 * groups, tabled and looked up as ReactivityTable does, with the control rods there
 * one more thing taken together with coolant density.
 *
 * A cell's own flux has no leakage in it. The many groups are averaged into few
 * over that flux times what leaking makes of it in the whole core, at the start.
 */
export class LatticeConstants {
  readonly chi: Float64Array;
  private outside?: ArrayLike<number>;
  private round = new Map<number, FewGroup>();
  private known = new Map<string, FewGroup>();
  private ref: Required<CoreState>;
  private dense: number;
  private leaning: Float64Array;
  constructor(private p: LatticeParams) {
    this.ref = reference(p);
    this.dense = densest(p);
    const core = solveCore(p, this.ref), whole = wholeCore(core.smeared, core.sphere, core.around, false);
    this.leaning = whole.flux.map((x, g) => x / core.smeared.flux[g]);
    this.chi = collapseSpectrum(core.smeared.chi);
    if (core.around) this.outside = whole.outside!;
  }

  /** What stands round the core, where that is its coolant at this density, kg/m³. */
  around(density = this.ref.aroundDensity): FewGroup {
    const { p } = this, out = new Float64Array(FEW_LENGTH), { to, from } = POINTS.aroundDensity;
    if (!this.outside) throw new Error('[Lattice] nothing stands round this core');
    weigh(p.reflectorSteel === undefined ? 0 : to(density), true, (i, weight) => {
      let found = this.round.get(i);
      if (!found) {
        const s = { ...this.ref, ...(p.reflectorSteel === undefined ? {} : { aroundDensity: from(i) }) };
        this.round.set(i, found = collapse(plainMaterial(surroundings(p, s), p.reflectorThickness! * 100), this.outside!));
      }
      for (let k = 0; k < FEW_LENGTH; k++) out[k] += weight * found[k];
    });
    return out;
  }

  /** One cell of it, with each of `banks` (in banks' worth of rods, as BANK) in turn. */
  at(s: CoreState, banks: number[]): FewGroup[] {
    const sum = new Float64Array(FEW_LENGTH), density = s.coolantDensity;
    this.add(sum, 1, 'fuelTemp', s.fuelTemp, density);
    for (const what of APART) {
      const x = s[what], x0 = this.ref[what];
      if (what !== 'aroundDensity' && x !== undefined && x !== x0) { this.add(sum, 1, what, x, density); this.add(sum, -1, what, x0, density); }
    }
    return banks.map(b => {
      const out = sum.slice();
      if (b > 0) { this.add(out, 1, 'banks', b, density); this.add(out, -1, 'banks', 0, density); }
      for (let g = 0; g < 2 * FEW; g++) if (!(out[g] > 0)) throw new Error(`[Lattice] cross section ${g} comes out at ${out[g]} for ${JSON.stringify(s)} with ${b} banks of rods`);
      return out;
    });
  }

  private add(to: FewGroup, sign: number, what: keyof typeof POINTS, x: number, density: number): void {
    look(what, x, density, this.dense, (weight, at, rods, key) => {
      let found = this.known.get(key);
      if (!found) {
        const { smeared } = solveCell(cellOf(this.p, { ...this.ref, ...at() }, rods));
        this.known.set(key, found = collapse(smeared, smeared.flux.map((x, g) => x * this.leaning[g])));
      }
      const w = sign * weight;
      for (let k = 0; k < FEW_LENGTH; k++) to[k] += w * found[k];
    });
  }
}

/** The scale of the coolant density points: about that of the liquid. */
function densest(p: LatticeParams): number {
  return p.coolant === undefined || p.coolant === 'water' ? 1000 : Math.max(1000, p.refModeratorDensity);
}

/** Takes the points round `what` at `x` and this density of coolant, each with how much of it there is in the answer. */
function look(what: keyof typeof POINTS, x: number, density: number, dense: number,
  take: (weight: number, at: () => Partial<CoreState>, banks: number, key: string) => void): void {
  const { to, from } = POINTS[what];
  if (!(density >= 0) || !isFinite(density) || !isFinite(to(x))) throw new Error(`[Lattice] nothing is known for ${what} ${x} and ${density} kg/m³ of coolant`);
  weigh(10 * Math.sqrt(density / dense), true, (j, down) => weigh(to(x), what === 'separateDensity' || what === 'aroundDensity', (i, along) => {
    const at = (): Partial<CoreState> => ({ ...(what === 'banks' ? {} : { [what]: from(i) }), coolantDensity: dense * (j / 10) ** 2 });
    take(down * along, at, what === 'banks' ? from(i) : 0, `${what} ${i} ${j}`);
  }));
}

/** Where the points are along each thing: whole numbers of `to`, and back. */
const POINTS = {
  fuelTemp: { to: (T: number) => Math.sqrt(T) / 5, from: (i: number) => (5 * i) ** 2 },
  coolantTemp: { to: (T: number) => T / 100, from: (i: number) => 100 * i },
  moderatorTemp: { to: (T: number) => T / 150, from: (i: number) => 150 * i },
  boronPpm: { to: (x: number) => x / 1000, from: (i: number) => 1000 * i },
  separateDensity: { to: (d: number) => 10 * Math.sqrt(d / 1000), from: (i: number) => 1000 * (i / 10) ** 2 },
  aroundDensity: { to: (d: number) => 5 * Math.sqrt(d / 1000), from: (i: number) => 1000 * (i / 5) ** 2 },
  fuelStretch: { to: (x: number) => (x - 1) * 200, from: (i: number) => 1 + i / 200 },
  widthStretch: { to: (x: number) => (x - 1) * 200, from: (i: number) => 1 + i / 200 },
  banks: { to: (b: number) => 2 * Math.log2(1 + b), from: (i: number) => 2 ** (i / 2) - 1 },
} satisfies Partial<Record<keyof CoreState | 'banks', { to(x: number): number; from(i: number): number }>>;

/**
 * A cubic through whole-numbered points, its slope at each that between its
 * neighbours: how much of each point there is in it at `x`. `even` if what lies
 * below nought mirrors what lies above, as along the square root of a density.
 */
function weigh(x: number, even: boolean, take: (i: number, weight: number) => void): void {
  const i = Math.floor(x), t = x - i, u = 1 - t;
  if (t === 0) return take(i, 1);
  const a = u * u * (1 + 2 * t), b = t * t * (3 - 2 * t), sa = t * u * u / 2, sb = t * t * u / 2;
  if (i > 0) { take(i - 1, -sa); take(i, a + sb); take(i + 1, b + sa); }
  else if (even) { take(i, a + sb); take(i + 1, b); }
  else { take(i, a + sb - 2 * sa); take(i + 1, b + 2 * sa); }
  take(i + 2, -sb);
}

const constants = new Map<string, LatticeConstants>(), constantsOf = new WeakMap<LatticeParams, LatticeConstants>();
/** The same core asked about twice is not worked out twice, copies of it included. */
export function latticeConstants(p: LatticeParams): LatticeConstants {
  let found = constantsOf.get(p);
  if (!found) {
    const key = JSON.stringify(p);
    found = constants.get(key);
    if (!found) constants.set(key, found = new LatticeConstants(p));
    constantsOf.set(p, found);
  }
  return found;
}

const tables = new Map<string, ReactivityTable>(), tableOf = new WeakMap<LatticeParams, ReactivityTable>();

/** Reactivity, rods out. The same core asked about twice is not worked out twice, copies of it included. */
export function latticeReactivity(p: LatticeParams, s: CoreState): number {
  let table = tableOf.get(p);
  if (!table) {
    const key = JSON.stringify(p);
    table = tables.get(key);
    if (!table) tables.set(key, table = new ReactivityTable(p));
    tableOf.set(p, table);
  }
  return table.at(s);
}

/** k_eff, rods out. */
export function latticeKeff(p: LatticeParams, fuelTemp: number, coolantDensity: number): number {
  return 1 / (1 - latticeReactivity(p, { fuelTemp, coolantDensity }));
}

/**
 * Total control rod worth (Δk/k, positive) for the given number of rod banks, at
 * the reference conditions: between all out and all in. Point kinetics goes
 * evenly between those with rod position.
 */
export function deriveControlRodWorth(params: LatticeParams, banks: number): number {
  const s = reference(params);
  return solveReactivity(params, s) - solveReactivity(params, s, banks);
}

/** What point kinetics needs to know of a core, at its reference conditions. */
export function deriveNeutronics(params: LatticeParams): DerivedNeutronics {
  const s = reference(params), V = volumesOf(params), { fuelTemp, coolantDensity, coolantTemp } = s;
  const rho = (change: Partial<CoreState>) => latticeReactivity(params, { ...s, ...change });
  const rho0 = rho({}), dT = 25, dRho = Math.min(coolantDensity, Math.max(1, 0.02 * coolantDensity));
  const core = solveCore(params, s);
  const coolantDensityCoeff = (rho({ coolantDensity: coolantDensity + dRho }) - rho({ coolantDensity: coolantDensity - dRho })) / (2 * dRho);
  return {
    kEffRef: 1 / (1 - rho0),
    excessReactivity: rho0,
    fuelTempCoeff: (rho({ fuelTemp: fuelTemp + dT }) - rho({ fuelTemp: fuelTemp - dT })) / (2 * dT),
    coolantDensityCoeff,
    coolantTempCoeff: (rho({ coolantTemp: coolantTemp + dT }) - rho({ coolantTemp: coolantTemp - dT })) / (2 * dT),
    promptNeutronLifetime: wholeCore(core.smeared, core.sphere, core.around).generationTime,
    delayedNeutronFraction: core.beta,
    precursorDecayConstant: core.lambda,
    moderationRatio: (V.cool + V.solid) / V.fuel,
    overModerated: coolantDensityCoeff < 0,
  };
}
