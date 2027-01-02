/**
 * Temperature-dependent properties of the SOLIDS the plant is built out of:
 * specific heat, thermal conductivity, and the fuel-pin gap.
 *
 * Why this file exists. Graphite already had cp(T) and k(T) (graphite.ts),
 * wired in through `ThermalNode.specificHeatModel` and the `packedBed` /
 * `graphiteConduction` blocks on a thermal connection. Nothing else did: every
 * other solid in the model carried a single build-time scalar, and the SAME
 * material carried different scalars in different places - steel cp was 490 in
 * three spots and 500 in two others, steel k was 20, 40 and 50 depending on
 * which node you looked at, and UO2 was a flat cp 300 / k 3 everywhere. Those
 * are not disagreements about the physics; they are the residue of each site
 * having been typed in separately. One module, one number per material per
 * temperature, every number with a source.
 *
 * How much it matters, worst case first:
 *
 *  - UO2 CONDUCTIVITY. ~7.6 W/m-K at 300 K falling to ~2.1 at 2000 K, a factor
 *    of 3.7 across the range a fuel pin actually visits. It sets the pellet's
 *    average-to-surface drop r/(4k), hence fuel centerline temperature, hence
 *    Doppler feedback - so a flat k=3 was simultaneously too cold at power and
 *    far too optimistic in a transient, in the one place the reactor's own
 *    feedback lives.
 *  - CARBON STEEL cp. 440 J/kg-K at 20 C, 760 at 600 C, and a 5000 J/kg-K
 *    spike at 735 C where the ferrite-to-austenite transition absorbs its
 *    latent heat. A vessel is the heat sink of last resort in a severe
 *    accident and it was being credited with 490 the whole way up.
 *  - CARBON STEEL vs STAINLESS k. These move in OPPOSITE directions: carbon
 *    steel falls 54 -> 27 W/m-K over 20-800 C while austenitic stainless rises
 *    15 -> 25. Averaging them, or picking one number for "steel", gets one of
 *    the two wrong by a factor of two at red heat. They are kept as separate
 *    materials here for exactly that reason.
 *
 * SOURCES, per material, are in the comment on each entry. Where a number is a
 * typical-scale figure rather than a fit to data, the comment says so in those
 * words - see CORIUM_OXIDE, which is the weakest thing in this file.
 *
 * All temperatures are in kelvin at the function boundary. The Eurocode
 * correlations are published in degrees Celsius and are converted inside, so a
 * reader can check them against the code text as written.
 */

import {
  mixtureThermalConductivity, type GasComposition,
} from './gas-properties';
import { SIGMA_SB } from './graphite';
import { SODIUM } from './plain-liquid';

/**
 * The solids this module knows. Graphite is deliberately NOT in here: it has
 * two distinct grades with their own oxidation and irradiation data, so it
 * keeps its own module (graphite.ts) and its own 'graphite' model name.
 */
export type SolidMaterial =
  | 'uo2'               // ceramic oxide fuel
  | 'uranium-metal'     // metal fuel (fast reactors, research reactors)
  | 'zircaloy'          // LWR cladding
  | 'carbon-steel'      // low-alloy pressure-vessel and structural steel
  | 'stainless-steel'   // austenitic (304/316) - the OPPOSITE k slope
  | 'concrete'          // structural/shielding concrete
  | 'corium-oxide';     // relocated fuel/clad melt and ex-vessel debris

/**
 * Reactor fuel that is not uranium alone: plutonium and thorium as shares of its
 * heavy metal atoms, and the rest uranium. (Isotopes make no difference here.)
 */
export interface FuelMix {
  readonly oxide: boolean;
  readonly plutonium: number;
  readonly thorium: number;
}
export type FuelSolid = 'uo2' | 'uranium-metal' | FuelMix;
/** Anything this module has the heat properties of. */
export type ThermalMaterial = SolidMaterial | FuelMix;

/** Every solid material name, for iteration in checks and UI. */
export const ALL_SOLID_MATERIALS: SolidMaterial[] = [
  'uo2', 'uranium-metal', 'zircaloy', 'carbon-steel', 'stainless-steel',
  'concrete', 'corium-oxide',
];

/**
 * Density (kg/m3) at room temperature, for the places that build a mass from a
 * volume. Thermal expansion is not modelled: a thermal node's mass is a
 * conserved state, so letting density drift with temperature would quietly
 * change how much steel is in a wall.
 */
export const SOLID_DENSITY: Record<SolidMaterial, number> = {
  'uo2': 10970,            // theoretical density of UO2
  'uranium-metal': 19050,  // alpha-uranium
  'zircaloy': 6500,
  'carbon-steel': 7850,
  'stainless-steel': 7900,
  'concrete': 2300,
  'corium-oxide': 8000,    // UO2/ZrO2 mixture scale
};

/** Human-readable label, for tooltips and error messages. */
export const SOLID_LABEL: Record<SolidMaterial, string> = {
  'uo2': 'UO2 (ceramic oxide fuel)',
  'uranium-metal': 'Uranium metal fuel',
  'zircaloy': 'Zircaloy cladding',
  'carbon-steel': 'Carbon / low-alloy steel',
  'stainless-steel': 'Austenitic stainless steel',
  'concrete': 'Structural concrete',
  'corium-oxide': 'Corium (oxide melt)',
};

/** kg/m3 of each fuel by itself. Plutonium metal is as it is above 590 K, much lighter than cold. */
export const FUEL_DENSITY = {
  oxide: { U: SOLID_DENSITY.uo2, Pu: 11460, Th: 10000 },
  metal: { U: SOLID_DENSITY['uranium-metal'], Pu: 15900, Th: 11720 },
};
/** kg for a mole of heavy metal. */
const FUEL_MOLE = {
  oxide: { U: 0.27003, Pu: 0.27105, Th: 0.26404 },
  metal: { U: 0.23803, Pu: 0.23905, Th: 0.23204 },
};

/** Density (kg/m3) of any of them; each metal of a fuel fills the room it would by itself. */
export function solidDensity(material: ThermalMaterial): number {
  if (typeof material === 'string') return SOLID_DENSITY[material];
  const kind = material.oxide ? 'oxide' : 'metal', mole = FUEL_MOLE[kind], rho = FUEL_DENSITY[kind];
  const { plutonium: pu, thorium: th } = material, u = 1 - pu - th;
  return (u * mole.U + pu * mole.Pu + th * mole.Th) / (u * mole.U / rho.U + pu * mole.Pu / rho.Pu + th * mole.Th / rho.Th);
}

/** How far short of the oxide's own melting point fuel rods come apart (K). */
const RODS_COME_APART = 3120 - 2800;

/**
 * Solidus (K) of uranium-plutonium metal against the share of its atoms that is
 * uranium, off the phase diagram of Peterson & Foltyn (1989; Advanced Fuels
 * Campaign Metallic Fuels Handbook, INL 2018, fig. 36).
 */
const U_PU_SOLIDUS: [number, number][] = [
  [0, 913], [0.12, 880], [0.2, 887], [0.3, 907], [0.4, 942], [0.5, 990], [0.6, 1045],
  [0.7, 1112], [0.8, 1192], [0.9, 1290], [1, 1405],
];
/**
 * How far thorium has raised the solidus of uranium metal, and of plutonium
 * metal, towards its own (0-1), against its share of the atoms. Off the phase
 * diagrams in BMI-1300 (Rough & Bauer 1958). Thorium hardly mixes with uranium,
 * so until little uranium is left there is some that melts at 1363 K.
 * (Nearly all of the plutonium diagram's solidus is an estimate.)
 */
const TH_IN_U: [number, number][] = [[0, 0], [0.02, -0.068], [0.88, -0.068], [0.9, 0.33], [1, 1]];
const TH_IN_PU: [number, number][] = [[0, 0], [0.05, -0.022], [0.51, -0.022], [1, 1]];
const THORIUM_MELTS = 2023, THORIA_MELTS = 3640;

/**
 * Where a fuel melts (K) and what that takes (J/kg). A property of the
 * material, so nothing else states it: a core that stored its own used to be
 * stamped with the oxide's whatever it was made of.
 *
 * UO2 by itself melts at 3120 K. 2800 K is where fuel rods come apart in this
 * model - molten Zircaloy dissolves the oxide well below its own melting
 * point - and it is what the relocated melt pool freezes at. The other oxides
 * are taken to come apart as far short of their own melting points.
 *
 * Mixtures begin to melt at their solidus: the oxides of uranium and plutonium
 * by PNNL's MatLib (PNNL-39258), and with thorium by the ideal solution of Belle
 * & Berman (DOE/NE-0060, table 5.5); the metals by the diagrams above. Where all
 * three are mixed, thorium raises what the other two do by themselves, in
 * proportion to how much of each there is.
 */
export function fuelMelting(fuel: FuelSolid): { meltingPoint: number; latentHeatFusion: number } {
  if (fuel === 'uranium-metal') return { meltingPoint: 1405, latentHeatFusion: 38e3 };
  if (fuel === 'uo2') return { meltingPoint: 2800, latentHeatFusion: 274e3 };
  const { oxide, plutonium: pu, thorium: th } = fuel, u = 1 - pu - th;
  const puShare = pu + u > 0 ? pu / (pu + u) : 0;      // of what is not thorium
  if (oxide) {
    const X = 100 * puShare;
    const without = 3120 - 5.41395 * X + 7.46839e-3 * X * X;
    return {
      meltingPoint: without + (THORIA_MELTS - without) * th * (1 - 0.154 * (1 - th)) - RODS_COME_APART,
      latentHeatFusion: mixed(fuel, 274e3, 274e3, 344e3),
    };
  }
  const without = interpolateSolidTable(U_PU_SOLIDUS, 1 - puShare);
  const raised = (1 - puShare) * interpolateSolidTable(TH_IN_U, th) + puShare * interpolateSolidTable(TH_IN_PU, th);
  return {
    meltingPoint: without + (THORIUM_MELTS - without) * raised,
    latentHeatFusion: mixed(fuel, 38e3, 11.6e3, 59.5e3),
  };
}

/** Something per kg of a fuel, out of what each of the three is by itself. */
function mixed(fuel: FuelMix, u: number, pu: number, th: number): number {
  const m = FUEL_MOLE[fuel.oxide ? 'oxide' : 'metal'];
  const U = (1 - fuel.plutonium - fuel.thorium) * m.U, Pu = fuel.plutonium * m.Pu, Th = fuel.thorium * m.Th;
  return (U * u + Pu * pu + Th * th) / (U + Pu + Th);
}

// ============================================================================
// Specific heat
// ============================================================================

/**
 * Specific heat of UO2 (J/kg-K).
 *
 * Fink, "Thermophysical properties of uranium dioxide", J. Nucl. Mater. 279
 * (2000) 1-18, eq. (2) - the same Einstein + dilation + Schottky form MATPRO
 * carries, with Fink's recommended constants:
 *
 *   cp = C1 th^2 e^(th/T) / (T^2 (e^(th/T)-1)^2)   Einstein term (lattice)
 *      + 2 C2 T                                     anharmonic dilation
 *      + C3 (Ea/2T^2) e^(-Ea/T)                     Schottky / oxygen defects
 *
 * with C1 = 302.27 J/kg-K, th = 548.68 K, C2 = 8.463e-3 J/kg-K^2,
 * C3 = 8.741e7 J/kg and Ea = 18531.7 K (the activation energy already divided
 * by R, which is why it appears as a temperature).
 *
 * Gives 235 J/kg-K at 300 K, 326 at 1500 K, and the Schottky term then runs
 * away towards melting. The flat 300 it replaces was right at about 800 K and
 * wrong by 28% cold - and cold is where a decay-heat transient starts.
 */
function uo2SpecificHeat(T: number): number {
  const C1 = 302.27, th = 548.68, C2 = 8.463e-3, C3 = 8.741e7, Ea = 18531.7;
  const x = th / T;
  const ex = Math.exp(x);
  const einstein = C1 * th * th * ex / (T * T * (ex - 1) * (ex - 1));
  const dilation = 2 * C2 * T;
  const schottky = C3 * (Ea / (2 * T * T)) * Math.exp(-Ea / T);
  return einstein + dilation + schottky;
}

/**
 * Specific heat of alpha/gamma uranium metal (J/kg-K).
 *
 * TWO-POINT LINEAR FIT, not a published correlation: the JANAF/Barin value at
 * 298 K is 27.67 J/mol-K, which over the 0.23803 kg/mol molar mass is
 * 116 J/kg-K, and cp rises to about 160 J/kg-K by 1000 K (alpha-uranium's cp
 * climbs steeply and the alpha-beta-gamma transitions at 942 and 1049 K add
 * small latent heats this does NOT represent). Stated as a fit because that is
 * what it is: metal fuel is a sandbox option here, not something the model has
 * been validated for, and 120 J/kg-K was the constant it replaces.
 */
function uraniumMetalSpecificHeat(T: number): number {
  return 116 + (160 - 116) * (T - 298) / (1000 - 298);
}

/** PuO2 (J/kg-K): PNNL's MatLib (PNNL-39258), the form MATPRO has. */
function puo2SpecificHeat(T: number): number {
  const th = 571.0, ex = Math.exp(th / T), Ea = 1.967e5 / 8.3145;
  return 347.4 * th * th * ex / (T * T * (ex - 1) * (ex - 1)) + 3.95e-4 * T + 3.860e7 * Ea / (T * T) * Math.exp(-Ea / T);
}

/** ThO2 (J/kg-K): Fischer et al. 1981, in Belle & Berman (DOE/NE-0060) eq. 5.30. It steps up at 2950 K. */
function tho2SpecificHeat(T: number): number {
  if (T >= 2950) return 142.33 / FUEL_MOLE.oxide.Th;
  const th = 408.14, ex = Math.exp(th / T);
  return (68.654 * th * th * ex / (T * T * (ex - 1) * (ex - 1)) + 2 * 4.8174e-3 * T) / FUEL_MOLE.oxide.Th;
}

/**
 * Plutonium metal (J/kg-K) through its six solid forms and melted: Konings & Benes
 * (2010), in the INL Metallic Fuels Handbook (2018), eqs. 18-24. The heat that
 * each change of form takes, some 30 kJ/kg in all, is left out.
 */
const PLUTONIUM_CP: [number, number][] = [
  [298, 131], [395, 149], [408, 137], [476, 141], [493, 139], [586, 148], [602, 146], [680, 150], [740, 149],
  [756, 141], [900, 141], [926, 179],
];

/** Thorium metal (J/kg-K): Rand, and Levinson for the melt, in ORNL's report of 1977 (OSTI 5291605). */
function thoriumSpecificHeat(T: number): number {
  const mole = FUEL_MOLE.metal.Th;
  if (T < 1633) return (25.48 + 7.82e-3 * T - 0.51e5 / (T * T)) / mole;
  return T < THORIUM_MELTS ? (15.69 + 11.97e-3 * T) / mole : 46.0 / mole;
}

/**
 * Specific heat of Zircaloy-4 (J/kg-K) - the MATPRO tabulation
 * (NUREG/CR-6150 Vol. 4, MATPRO-11 CCP/CPDEL), linearly interpolated.
 *
 * It is a TABLE rather than a fit on purpose: between 1090 and 1250 K Zircaloy
 * goes through its alpha-to-beta phase change, and the apparent cp spikes from
 * 375 to above 700 J/kg-K and back down again. No smooth function reproduces
 * that, and it is not cosmetic - it is tens of kelvin of hold-up in a clad
 * heatup, right where Zr-steam oxidation is taking off. The flat 330 it
 * replaces could not express it at all.
 *
 * Values are (K, J/kg-K). Below 300 K and above 2098 K the end values hold
 * (interpolateSolidTable), which is the MATPRO convention.
 */
const ZIRCALOY_CP: [number, number][] = [
  [300, 281], [400, 302], [640, 331], [1090, 375],
  [1093, 502], [1113, 590], [1133, 615], [1153, 719], [1173, 816],
  [1193, 770], [1213, 619], [1233, 469], [1248, 356], [2098, 356],
];

/**
 * Specific heat of carbon / low-alloy steel (J/kg-K).
 *
 * EN 1993-1-2:2005 section 3.4.1.2, the code expression verbatim (theta in
 * degrees C):
 *
 *   20  <= th < 600 :  425 + 7.73e-1 th - 1.69e-3 th^2 + 2.22e-6 th^3
 *   600 <= th < 735 :  666 + 13002/(738 - th)
 *   735 <= th < 900 :  545 + 17820/(th - 731)
 *   900 <= th       :  650
 *
 * 440 J/kg-K at 20 C, 760 at 600 C, a peak of 5000 at 735 C, and 650 above
 * 900 C. The peak is the ferrite-to-austenite magnetic/phase transition: it is
 * real latent heat smeared over the transition, and the Eurocode's piecewise
 * ranges are what keep the 1/(738-th) branch away from its own pole - it is
 * only ever evaluated up to 735 C, where it equals the 545 + 17820/(th-731)
 * branch exactly. No clamping and no epsilon is needed anywhere.
 */
function carbonSteelSpecificHeat(T: number): number {
  const th = T - 273.15;
  if (th < 600) {
    return 425 + 0.773 * th - 1.69e-3 * th * th + 2.22e-6 * th * th * th;
  }
  if (th < 735) return 666 + 13002 / (738 - th);
  if (th < 900) return 545 + 17820 / (th - 731);
  return 650;
}

/**
 * Specific heat of austenitic stainless steel (J/kg-K).
 * EN 1993-1-2:2005 Annex C, eq. (C.4) (theta in degrees C):
 *   c = 450 + 0.280 th - 2.91e-4 th^2 + 1.34e-7 th^3
 * 456 J/kg-K at 20 C rising smoothly to 551 at 727 C. Austenitic steel has no
 * magnetic transition, so there is no peak - which is the point of keeping it
 * separate from carbon steel.
 */
function stainlessSpecificHeat(T: number): number {
  const th = T - 273.15;
  return 450 + 0.280 * th - 2.91e-4 * th * th + 1.34e-7 * th * th * th;
}

/**
 * Specific heat of concrete (J/kg-K), DRY.
 * EN 1992-1-2:2004 section 3.3.2, eq. (3.2a-d), for 0% moisture (theta in C):
 *   20  <= th <= 100 :  900
 *   100 <  th <= 200 :  900 + (th - 100)
 *   200 <  th <= 400 :  1000 + (th - 200)/2
 *   400 <  th        :  1100
 *
 * The moisture peak the code adds on top (up to 2020 J/kg-K at 115 C for 3%
 * water by weight) is NOT included: free water in concrete is driven off, and
 * where that matters here - MCCI ablation of a basemat - the water and CO2
 * release is already modelled as mass leaving the slab (mcci.ts), so adding
 * the latent heat here as well would count it twice.
 */
function concreteSpecificHeat(T: number): number {
  const th = T - 273.15;
  if (th <= 100) return 900;
  if (th <= 200) return 900 + (th - 100);
  if (th <= 400) return 1000 + (th - 200) / 2;
  return 1100;
}

// ============================================================================
// Thermal conductivity
// ============================================================================

/**
 * Thermal conductivity of 95%-dense UO2 (W/m-K).
 *
 * Fink (2000), eq. (29) - the recommended form, and the one MATPRO's later
 * revisions carry. Two physical terms, with t = T/1000:
 *
 *   k = 100 / (7.5408 + 17.692 t + 3.6142 t^2)      phonon (Umklapp) term
 *     + 6400 t^(-5/2) e^(-16.35/t)                   electronic / small-polaron
 *
 * The phonon term is the familiar 1/(A + BT) resistivity sum with a quadratic
 * correction; the exponential term is negligible below ~1500 K and then takes
 * over as electrons and radiation start carrying heat through the lattice.
 *
 * 7.6 W/m-K at 300 K, 5.8 at 500 K, 3.2 at 1000 K, 2.1 at 2000 K - a factor of
 * 3.7, which is why a flat value cannot serve. This is the single
 * highest-value correlation in the file: it sets r/(4k) in the pellet, so it
 * sets fuel centerline temperature and therefore the Doppler coefficient the
 * reactor runs on.
 *
 * NOT corrected for porosity or burnup. Fink's recommendation is for 95% of
 * theoretical density, which is what commercial pellets are pressed to, and
 * the model's fuel density (SOLID_DENSITY.uo2) is the theoretical value, so
 * the two are mildly inconsistent - worth ~3% on k, against the factor of 3.7
 * this captures. Burnup degradation (another ~30-40% by end of life) is NOT
 * modelled: there is no burnup state on a fuel node to drive it.
 */
function uo2ThermalConductivity(T: number): number {
  const t = T / 1000;
  const phonon = 100 / (7.5408 + 17.692 * t + 3.6142 * t * t);
  const electronic = 6400 * Math.pow(t, -2.5) * Math.exp(-16.35 / t);
  return phonon + electronic;
}

/**
 * Thermal conductivity of uranium metal (W/m-K).
 *
 * TWO-POINT LINEAR FIT to the standard recommended values (Touloukian, and the
 * ANL metal-fuel handbook): ~27 W/m-K at 300 K rising to ~40 by 1000 K. Metal
 * fuel conducts an order of magnitude better than oxide and gets better with
 * temperature rather than worse, which is the whole thermal argument for it;
 * that behaviour is what this reproduces. Stated as a fit because it is one -
 * 27 W/m-K was the constant it replaces.
 */
function uraniumMetalThermalConductivity(T: number): number {
  return 27 + (40 - 27) * (T - 300) / (1000 - 300);
}

/**
 * Plutonium metal (W/m-K): Alexander & Wood, in the INL Metallic Fuels Handbook
 * (2018), eqs. 28-32. Held past 822 K, where they end.
 */
const PLUTONIUM_K: [number, number][] = [
  [294, 5.8], [394, 7.7], [415, 9.4], [490, 11.4], [595, 15.1], [602, 15.5], [696, 17.5], [750, 19.1], [822, 20.2],
];
/** Thorium metal (W/m-K): ORNL's comparison with uranium (OSTI 4622065). */
const THORIUM_K: [number, number][] = [[373, 38], [673, 42], [923, 45]];

/**
 * Thermal conductivity (W/m-K) of a fuel that is not uranium alone. What resists
 * the heat is what each metal resists by itself, in proportion to its atoms, and
 * more for every pair of unlike atoms side by side.
 *
 * In an oxide that is the same at any temperature. For thorium with uranium it
 * is fitted to Belle & Berman (DOE/NE-0060; up to 30% uranium, to 16%); for
 * plutonium with uranium, to the 7% by which mixed oxide conducts worse than UO2
 * at 15-30% plutonium (PNNL-39258). THORIUM WITH PLUTONIUM IS A GUESS: as with
 * uranium. PuO2 is 6.0 W/m-K at 300 C and 2.5 at 1200 C (Lagedrost et al., Nucl.
 * Appl. 4, 1968). What electrons carry when it is hottest is UO2's, in
 * the uranium and plutonium.
 *
 * In a metal it goes as 1/T. Plutonium with uranium is fitted to U-10Pu (INL
 * Metallic Fuels Handbook 2018, to 14%); it is taken to be the same with thorium.
 * Uranium and thorium do not dissolve in each other, so they have none.
 */
const OXIDE_PAIR = { UTh: 0.275, UPu: 0.09, PuTh: 0.275 };     // m-K/W
const METAL_PAIR = { UPu: 12, PuTh: 12 };                      // m-K2/W
function fuelMixConductivity(fuel: FuelMix, T: number): number {
  const { plutonium: pu, thorium: th } = fuel, u = 1 - pu - th;
  if (!fuel.oxide) {
    return 1 / (u / uraniumMetalThermalConductivity(T) + pu / interpolateSolidTable(PLUTONIUM_K, T)
      + th / interpolateSolidTable(THORIUM_K, T) + (METAL_PAIR.UPu * u + METAL_PAIR.PuTh * th) * pu / T);
  }
  const t = T / 1000, packed = 0.95 / (1 + 1.15 * 0.05);      // (thoria's is for the solid without holes)
  const atoms = u * (7.5408 + 17.692 * t + 3.6142 * t * t) / 100 + pu * (0.0181 + 0.2593 * t) + th * (0.0213 + 0.1597 * t) / packed
    + OXIDE_PAIR.UTh * u * th + OXIDE_PAIR.UPu * u * pu + OXIDE_PAIR.PuTh * pu * th;
  return 1 / atoms + (u + pu) * 6400 * Math.pow(t, -2.5) * Math.exp(-16.35 / t);
}

/**
 * Thermal conductivity of Zircaloy (W/m-K).
 * MATPRO (NUREG/CR-6150 Vol. 4, CTHCON), the standard cubic in T (K):
 *   k = 7.51 + 2.09e-2 T - 1.45e-5 T^2 + 7.67e-9 T^3
 * 12.7 W/m-K at 300 K rising to 21.6 at 1000 K. The flat 16 it replaces was a
 * mid-range value: it understated a cold clad by 25% and a hot one by 35%.
 */
function zircaloyThermalConductivity(T: number): number {
  return 7.51 + 2.09e-2 * T - 1.45e-5 * T * T + 7.67e-9 * T * T * T;
}

/**
 * Thermal conductivity of carbon / low-alloy steel (W/m-K).
 * EN 1993-1-2:2005 section 3.4.1.3 (theta in degrees C):
 *   20 <= th < 800 :  54 - 3.33e-2 th
 *   800 <= th      :  27.3
 * 53.3 W/m-K at 20 C FALLING to 27.3 by 800 C. Opposite slope to stainless -
 * see below.
 */
function carbonSteelThermalConductivity(T: number): number {
  const th = T - 273.15;
  return th < 800 ? 54 - 3.33e-2 * th : 27.3;
}

/**
 * Thermal conductivity of austenitic stainless steel (W/m-K).
 * EN 1993-1-2:2005 Annex C, eq. (C.3) (theta in degrees C):
 *   lambda = 14.6 + 1.27e-2 th
 * 14.9 W/m-K at 20 C RISING to 23.8 at 727 C.
 *
 * The two steels cross over: cold, carbon steel conducts 3.6x better; at
 * 800 C they are within 15% of each other. Any single "steel" conductivity
 * therefore has to be wrong by a factor of two somewhere in the range, which
 * is why these are two materials and not one with an average.
 */
function stainlessThermalConductivity(T: number): number {
  return 14.6 + 1.27e-2 * (T - 273.15);
}

/**
 * Thermal conductivity of concrete (W/m-K).
 * EN 1992-1-2:2004 section 3.3.3, eq. (3.17) - the LOWER limit, which the code
 * recommends for concrete structures (theta in degrees C, x = th/100):
 *   lambda = 1.36 - 0.136 x + 0.0057 x^2
 * 1.33 W/m-K at 20 C falling to 0.82 at 500 C and 0.62 at 1000 C. The upper
 * limit of the same clause starts at 1.95 and is intended for composite
 * steel-concrete sections; the 1.5 this replaces sat between the two.
 *
 * The fall with temperature is the useful part: a hot basemat insulates itself,
 * which is exactly the behaviour that makes MCCI ablation self-sustaining.
 */
function concreteThermalConductivity(T: number): number {
  const x = (T - 273.15) / 100;
  return 1.36 - 0.136 * x + 0.0057 * x * x;
}

// ============================================================================
// Corium: the honest gap in this file
// ============================================================================
/**
 * TYPICAL-SCALE FIGURES, NOT FITS. There is no published cp(T) or k(T)
 * correlation for corium, because "corium" is not a material - it is whatever
 * mixture of UO2, ZrO2, unoxidized Zr, steel and (ex-vessel) dissolved
 * concrete a particular accident produced, and its properties move with that
 * composition far more than with temperature.
 *
 * What is used here:
 *  - cp = 485 J/kg-K once molten. This is Fink's (2000) recommended value for
 *    LIQUID UO2, which is the dominant constituent by mass of an in-vessel
 *    melt, and liquid UO2's cp genuinely is flat with temperature. Solid, it is
 *    what it came from, 85% UO2 and 15% cladding (an LWR core's shares): most
 *    of a core that falls does so in solid pieces, and at 485 all the way from
 *    cold they came out 600 K cooler for having landed.
 *  - k = 3 W/m-K, constant. A typical ceramic-melt scale. NO SOURCE IS CLAIMED
 *    FOR THIS NUMBER. It barely matters: a corium pool's heat transfer in this
 *    model goes through mass-scaled contact conductances and a convective
 *    crust, not through conduction across the pool, so the pool's own k is not
 *    on the limiting path. If corium conduction ever becomes load-bearing, this
 *    is the first thing to replace.
 */
const MOLTEN_CORIUM_CP = 485;
const CLADDING_SHARE = 0.15;
/** Melts about here (K), over some 100 K. */
const CORIUM_MELTS = 2800;
function coriumSpecificHeat(T: number): number {
  const molten = 1 / (1 + Math.exp(-(T - CORIUM_MELTS) / 30));
  const solid = (1 - CLADDING_SHARE) * uo2SpecificHeat(T) + CLADDING_SHARE * interpolateSolidTable(ZIRCALOY_CP, T);
  return molten * MOLTEN_CORIUM_CP + (1 - molten) * solid;
}
const CORIUM_K = 3;

// ============================================================================
// Public accessors
// ============================================================================

/**
 * Linear interpolation of a (K, value) table, holding the end values outside
 * it. Shared by every tabulated solid property, so MATPRO's Zircaloy cp peak
 * is read the same way the Eurocode strength tables are
 * (materials.ts interpolateHotStrength, which is the same shape in degrees C).
 */
export function interpolateSolidTable(table: [number, number][], T: number): number {
  if (T <= table[0][0]) return table[0][1];
  const last = table[table.length - 1];
  if (T >= last[0]) return last[1];
  for (let i = 1; i < table.length; i++) {
    const [t1, v1] = table[i];
    if (T <= t1) {
      const [t0, v0] = table[i - 1];
      return v0 + (v1 - v0) * (T - t0) / (t1 - t0);
    }
  }
  return last[1];
}

/** Specific heat (J/kg-K) of `material` at `T` (K). */
export function solidSpecificHeat(material: ThermalMaterial, T: number): number {
  if (typeof material !== 'string') {
    return material.oxide ? mixed(material, uo2SpecificHeat(T), puo2SpecificHeat(T), tho2SpecificHeat(T))
      : mixed(material, uraniumMetalSpecificHeat(T), interpolateSolidTable(PLUTONIUM_CP, T), thoriumSpecificHeat(T));
  }
  switch (material) {
    case 'uo2': return uo2SpecificHeat(T);
    case 'uranium-metal': return uraniumMetalSpecificHeat(T);
    case 'zircaloy': return interpolateSolidTable(ZIRCALOY_CP, T);
    case 'carbon-steel': return carbonSteelSpecificHeat(T);
    case 'stainless-steel': return stainlessSpecificHeat(T);
    case 'concrete': return concreteSpecificHeat(T);
    case 'corium-oxide': return coriumSpecificHeat(T);
  }
  // Unreachable for a SolidMaterial, but a saved state or a hand-edited preset
  // can carry a name this build has never heard of. Heat capacity decides how
  // fast everything warms up, so guessing silently is the one thing not to do.
  throw new Error(
    `[SolidProperties] no specific-heat model for material '${material}'. ` +
    `Known: ${ALL_SOLID_MATERIALS.join(', ')}.`);
}

/** Thermal conductivity (W/m-K) of `material` at `T` (K). */
export function solidThermalConductivity(material: ThermalMaterial, T: number): number {
  if (typeof material !== 'string') return fuelMixConductivity(material, T);
  switch (material) {
    case 'uo2': return uo2ThermalConductivity(T);
    case 'uranium-metal': return uraniumMetalThermalConductivity(T);
    case 'zircaloy': return zircaloyThermalConductivity(T);
    case 'carbon-steel': return carbonSteelThermalConductivity(T);
    case 'stainless-steel': return stainlessThermalConductivity(T);
    case 'concrete': return concreteThermalConductivity(T);
    case 'corium-oxide': return CORIUM_K;
  }
  throw new Error(
    `[SolidProperties] no conductivity model for material '${material}'. ` +
    `Known: ${ALL_SOLID_MATERIALS.join(', ')}.`);
}

/**
 * The four material fields a ThermalNode needs, for one material at the
 * temperature the node is being built at.
 *
 * Every thermal node in the factory goes through this, which is the point: the
 * node declares WHAT IT IS MADE OF in one place, and the scalars
 * (`specificHeat`, `thermalConductivity`) fall out of the correlation at the
 * node's own starting temperature instead of being typed in. That is what
 * stopped steel from being cp 490 in three places and 500 in two others.
 *
 * Spread it into the node literal:
 *   ...solidNodeProperties('carbon-steel', startTemperature),
 */
export function solidNodeProperties(material: ThermalMaterial, T: number): {
  specificHeat: number;
  specificHeatModel: ThermalMaterial;
  thermalConductivity: number;
  conductivityModel: ThermalMaterial;
} {
  return {
    specificHeat: solidSpecificHeat(material, T),
    specificHeatModel: material,
    thermalConductivity: solidThermalConductivity(material, T),
    conductivityModel: material,
  };
}

// ============================================================================
// Fuel-pin gap conductance
// ============================================================================

/**
 * As-fabricated surface roughness (m) of the two faces of the pellet-clad gap,
 * and the Ross & Stoute allowance that turns them into an open thickness.
 *
 * FRAPCON's as-fabricated defaults are an arithmetic roughness of about
 * 2.1 microns on the ground pellet and about 0.5 microns on the clad bore.
 * Two such surfaces pressed together are NOT in contact over their nominal
 * area - they touch at asperity peaks, and the mean thickness of gas left
 * between them is several times the summed arithmetic roughness. Ross &
 * Stoute's gas-gap model (AECL-1552, the model FRAPCON and GAPCON both use)
 * carries that as a multiple of the summed roughness; 3.6 is used here.
 *
 * HOW SURE WE ARE: the roughness multiplier is the weakest number in the gap
 * model, and a factor of two on it moves the CLOSED-gap conductance by the
 * same factor. It moves fuel temperature much less, because once the gap is
 * shut the pellet's own r/(4k) is four to six times the gap resistance - see
 * the note on gapConductance below for the arithmetic.
 */
const PELLET_ROUGHNESS = 2.1e-6;      // m
const CLAD_ROUGHNESS = 0.5e-6;        // m
const ROUGHNESS_MULTIPLIER = 3.6;     // Ross & Stoute, AECL-1552

/**
 * Thermal accommodation coefficient of helium on UO2/Zircaloy, and the
 * molecular diameter used for its mean free path.
 *
 * Lanning & Hann's gap-conductance review puts the accommodation coefficient
 * for helium on these surfaces near 0.5 (it is the lowest of the fill gases,
 * which is part of why helium's advantage is less than its bulk conductivity
 * suggests). The temperature-jump distance it produces is small at the
 * pressures a fuel pin runs at - about 2 microns at 1 bar and 0.04 microns at
 * 50 bar - so it only matters for a depressurized or low-prepressure pin,
 * where it correctly makes the gap worse.
 */
const ACCOMMODATION_COEFF = 0.5;
const GAS_MOLECULAR_DIAMETER = 2.6e-10;  // m - helium kinetic diameter
const BOLTZMANN = 1.380649e-23;          // J/K

/** Emissivity of the two gap faces, for the radiation term. UO2 ~0.8 (Fink);
 *  oxidised Zircaloy ~0.8 (MATPRO ZOEMIS for a thin oxide). */
const PELLET_EMISSIVITY = 0.8;
const CLAD_EMISSIVITY = 0.8;

/**
 * Meyer hardness of the cladding (Pa), for the solid-contact term. MATPRO's
 * CMHARD for Zircaloy is about 1.9e9 Pa at room temperature falling towards
 * 1e9 by 600 K; 1.3e9 is used as a single operating-range value, and the
 * contact term is only ever active when a caller supplies a contact pressure
 * (the default is zero - see gapConductance).
 */
const CLAD_MEYER_HARDNESS = 1.3e9;

/** What a fuel pin's pellet-clad gap is, as data. */
export interface FuelGap {
  /**
   * Radial gap width (m) between pellet OD and clad ID, COLD. Default is zero,
   * i.e. the gap is closed: that is the end-of-life state most accident
   * analysis is run at, and it is deliberately the default here so a plant the
   * user has said nothing about is analysed the way a licensing calculation
   * would be. Set it to the as-fabricated gap (typically 40-85 microns radial
   * on an LWR pin) to get beginning-of-life fuel temperatures.
   */
  width: number;
  /** Fill-gas composition (mole amounts; only the ratios are used). Helium
   *  unless the user says otherwise. */
  fillGas: GasComposition;
  /** Fill-gas pressure (Pa). Only enters through the temperature-jump
   *  distance, which is why a rough value is enough. */
  fillGasPressure: number;
  /** Sodium in it in place of gas, as round metal fuel: 20 times better than helium at the same width. */
  sodium?: boolean;
  /**
   * Pellet-clad interfacial contact pressure (Pa). Zero means "just touching":
   * the surfaces meet at their asperities and the gas trapped between them
   * carries the heat, which is already a finite and large conductance. A
   * non-zero value adds the Ross & Stoute solid-contact term on top, which is
   * what a swollen high-burnup pin pressing on its clad really has. There is
   * no mechanical model here to derive it from, so it is an input.
   */
  contactPressure: number;
}

/** A closed, helium-filled, just-touching gap - the end-of-life default. */
export function defaultFuelGap(fillGas: GasComposition, fillGasPressure = 2e6): FuelGap {
  return { width: 0, fillGas, fillGasPressure, contactPressure: 0 };
}

/**
 * Pellet-to-clad gap conductance (W/m2-K).
 *
 * Three parallel paths across the same interface, which simply add:
 *
 *   h_gas     = k_fill(T_gap) / (w + 3.6(R_f + R_c) + g_f + g_c)
 *   h_contact = 0.6 k_m (P_contact / H_clad) / sqrt(R_f^2 + R_c^2)
 *   h_rad     = sigma (T_f^2 + T_c^2)(T_f + T_c) / (1/e_f + 1/e_c - 1)
 *
 * with w the cold radial gap, R the surface roughnesses, g the temperature-jump
 * distances, k_m the harmonic mean of the pellet and clad conductivities and H
 * the clad's Meyer hardness. This is the standard Ross & Stoute decomposition
 * (AECL-1552) as carried by FRAPCON and GAPCON: gas conduction through a gap
 * whose effective width includes the asperities and the kinetic-theory jump,
 * plus solid contact at the asperity peaks, plus radiation.
 *
 * k_fill comes from mixtureThermalConductivity (gas-properties.ts), the same
 * function the packed-bed and film correlations use - the fill gas is a
 * GasComposition like any other gas in the model, so no new gas conductivity
 * is introduced here.
 *
 * WHAT IT GIVES, which is the point of deriving it instead of writing 5000:
 *   closed  (w = 0)       ~3e4 W/m2-K - roughness-limited
 *   as-built (w = 80 um)  ~4e3 W/m2-K
 * The closed figure sits at the top of the 1-3e4 W/m2-K range published for
 * high-burnup pins, because the asperity gas film is the ONLY thing holding
 * these surfaces apart here: a real end-of-life pellet is cracked and
 * relocated against its clad, which this does not model. The open figure is
 * the textbook beginning-of-life value.
 *
 * The consequence, which is what was missing: at 600 kW/m2 of rod surface flux
 * the gap drop is ~20 K closed and ~150 K open, so a user who declares an
 * as-fabricated gap gets a visibly hotter pellet and a stronger Doppler
 * response. With a constant 5000 W/m2-K, fuel temperature had no gap
 * dependence at all.
 *
 * Nothing here can divide by zero: the roughness and jump terms are strictly
 * positive, so a fully closed gap has a finite effective width.
 */
export function gapConductance(
  gap: FuelGap,
  fuelMaterial: ThermalMaterial,
  cladMaterial: SolidMaterial,
  pelletSurfaceTempK: number,
  cladTempK: number,
): number {
  const T_gap = 0.5 * (pelletSurfaceTempK + cladTempK);
  if (gap.sodium) return SODIUM.liquidThermalConductivity(T_gap) / Math.max(gap.width, PELLET_ROUGHNESS + CLAD_ROUGHNESS);

  // --- gas conduction. Temperature-jump distance from kinetic theory
  // (Kennard): g = (2-a)/a * 2 gamma/(gamma+1) * lambda / Pr, with lambda the
  // molecular mean free path. Helium is monatomic (gamma = 5/3, Pr = 0.67) and
  // the same distance applies at both faces, so the two g's are equal.
  const lambda = BOLTZMANN * T_gap /
    (Math.SQRT2 * Math.PI * GAS_MOLECULAR_DIAMETER * GAS_MOLECULAR_DIAMETER *
      gap.fillGasPressure);
  const jump = ((2 - ACCOMMODATION_COEFF) / ACCOMMODATION_COEFF) *
    (2 * (5 / 3) / (5 / 3 + 1)) * lambda / 0.67;
  const roughGap = ROUGHNESS_MULTIPLIER * (PELLET_ROUGHNESS + CLAD_ROUGHNESS);
  const effectiveWidth = gap.width + roughGap + 2 * jump;
  const kGas = mixtureThermalConductivity(gap.fillGas, T_gap);
  const hGas = kGas / effectiveWidth;

  // --- solid contact at the asperities (Ross & Stoute). Zero contact pressure
  // means the surfaces are merely touching and this term vanishes, leaving the
  // gas film - which is the state `defaultFuelGap` describes.
  const kFuel = solidThermalConductivity(fuelMaterial, pelletSurfaceTempK);
  const kClad = solidThermalConductivity(cladMaterial, cladTempK);
  const kMean = 2 * kFuel * kClad / (kFuel + kClad);
  const rmsRough = Math.sqrt(
    PELLET_ROUGHNESS * PELLET_ROUGHNESS + CLAD_ROUGHNESS * CLAD_ROUGHNESS);
  const hContact = 0.6 * kMean *
    (gap.contactPressure / CLAD_MEYER_HARDNESS) / rmsRough;

  // --- radiation across the gap. Linearised onto a conductance the same way
  // the thermal connections do it, so there is no division by a temperature
  // difference and no singularity when the two faces are equal.
  const Tf = pelletSurfaceTempK, Tc = cladTempK;
  const hRad = SIGMA_SB * (Tf * Tf + Tc * Tc) * (Tf + Tc) /
    (1 / PELLET_EMISSIVITY + 1 / CLAD_EMISSIVITY - 1);

  return hGas + hContact + hRad;
}

/**
 * Fuel-to-clad conductance per unit of ROD OUTER area (W/m2-K): the series
 * resistance of
 *   (a) the pellet interior, average-to-surface, r/(4 k_fuel(T_fuel)) for a
 *       uniformly heat-generating cylinder,
 *   (b) the pellet-clad gap, 1/h_gap (gapConductance above),
 *   (c) half the clad wall, t/(2 k_clad(T_clad)), to the clad node's mean
 *       temperature.
 *
 * All three resistances are referred to the rod outer area, which is the area
 * the caller multiplies by - the same convention the hard-coded version used,
 * so the geometry is unchanged and only the properties have become live.
 *
 * The pellet surface temperature is not a state here (the fuel node carries its
 * VOLUME-AVERAGE temperature), so the gap and clad terms are evaluated at the
 * mean of the fuel and clad node temperatures. That is the same approximation
 * the packed-bed and graphite paths make for a lumped node, and it is self-
 * consistent: the pellet term is the one that carries the average-to-surface
 * drop, so the surface is not being asked for twice.
 */
/**
 * How a wall is divided through its thickness, as node thicknesses from the
 * WETTED FACE inward (m).
 *
 * A wall lumped into one node is isothermal, so its far face is as hot as the
 * face the fluid touches and its whole mass is available to the transient
 * instantly. For thin metal that is true enough. For a shielding wall it is
 * badly wrong in the direction that matters: heat diffuses into concrete at
 * sqrt(alpha t), which is 21 mm in ten minutes and 250 mm in a day, so a 2.1 m
 * wall lumped whole is credited with far more sink than it has, holds its
 * surface artificially cold, and over-removes heat from the room it encloses.
 *
 * The criterion for segmenting at all is the wall's own diffusion, not a
 * picked thickness: a wall no thicker than what diffuses into it over
 * `referenceSeconds` participates fully anyway, so one node is exact and it
 * gets one. Above that it is divided geometrically from the wetted face - a
 * thin skin that can follow a fast transient, doubling inward to the bulk that
 * cannot. That shape is the standard one for a semi-infinite solid: the
 * gradient is steepest at the surface and flattens with depth, so
 * equal-thickness nodes would waste resolution deep and lack it where it is
 * needed.
 *
 * `referenceSeconds` and `surfaceSeconds` are DISCRETISATION parameters, not
 * physics: they set how fine the mesh is, and the answer converges as they
 * shrink rather than changing character. 3600 s is the duration of transient
 * these scenarios run for; 10 s resolves the fast end of one while keeping the
 * surface node's own time constant (dx^2/alpha) comfortably above the solver's
 * 1 s maximum step, so segmenting costs node count and not step size.
 *
 * Thin metal is left alone on purpose. A 95 mm RPV wall or a 50 mm tank wall
 * diffuses right through in minutes, so those stay single nodes and nothing
 * calibrated against them moves.
 */
export function wallSegmentThicknesses(
  thickness: number,
  material: SolidMaterial,
  temperatureK: number,
  referenceSeconds = 3600,
  surfaceSeconds = 10,
): number[] {
  if (!(thickness > 0)) {
    throw new Error(
      `[SolidProperties] wall segmentation asked for a ${thickness} m wall - a wall ` +
      `with no thickness has nothing to divide.`);
  }
  const alpha = solidThermalConductivity(material, temperatureK) /
    (SOLID_DENSITY[material] * solidSpecificHeat(material, temperatureK));
  // Everything within reach over the reference transient: one node is exact
  if (thickness <= Math.sqrt(alpha * referenceSeconds)) return [thickness];

  // Resolve finely only as deep as the heat actually gets over the reference
  // transient, then carry everything beyond it as ONE node. That last node is
  // not a shortcut: past the penetration depth the wall genuinely is
  // isothermal and barely participates - it sits at its initial temperature
  // acting as the far-field boundary - so splitting it buys nothing and costs
  // a thermal node per slice on every wall in the plant. Measured on
  // xe100-chute, slices past the fifth did not move by a millikelvin in 600 s.
  const penetration = Math.sqrt(alpha * referenceSeconds);
  const out: number[] = [];
  let depth = 0;
  let dx = Math.sqrt(alpha * surfaceSeconds);
  while (depth < penetration && thickness - depth > 2 * dx) {
    out.push(dx);
    depth += dx;
    dx *= 2;
  }
  const rest = thickness - depth;
  if (rest > 0) out.push(rest);
  return out;
}

export function fuelPinConductance(
  pelletRadius: number,
  cladThickness: number,
  gap: FuelGap,
  fuelMaterial: ThermalMaterial,
  cladMaterial: SolidMaterial,
  fuelTempK: number,
  cladTempK: number,
): number {
  const kFuel = solidThermalConductivity(fuelMaterial, fuelTempK);
  const kClad = solidThermalConductivity(cladMaterial, cladTempK);
  const surfaceT = 0.5 * (fuelTempK + cladTempK);
  const hGap = gapConductance(gap, fuelMaterial, cladMaterial, surfaceT, cladTempK);
  return 1 / (
    pelletRadius / (4 * kFuel) +
    1 / hGap +
    cladThickness / (2 * kClad)
  );
}
