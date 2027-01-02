/**
 * The liquid a node holds, and everything the rest of the simulation may ask
 * about it.
 *
 * A node has one liquid, with its own vapour over it (`FluidState.coolant`;
 * absent, it is water). Circuits of different liquids meet only through walls.
 * Gas species are shared by all of them. See docs/liquid-metal-and-salt-coolants.md.
 *
 * Anything that works on a flow node asks `coolantOf(node)`. Only the models
 * that really are about water call the water tables themselves, and those
 * start with `requireWater`, so that another liquid stops them instead of being
 * treated as water. scripts/test-coolant.ts holds the list of them.
 */
import * as Water from './water-properties';
import { superheatedFromTP, type SuperheatedPoint } from './water-inverse';
import {
  diffusivityInMixture, steamGamma, steamIdealEnergy, steamInGasCp, steamInGasCpMolar, steamNcgGamma, steamNcgViscosity,
  M_H2O_KG_PER_MOL, type GasComposition,
} from './gas-properties';
import { FLIBE, LEAD, LEAD_BISMUTH, NAK, NITRATE, SODIUM } from './plain-liquid';
import { waterThermalConductivity, waterViscosity } from './steam-transport';
import type { FlowNode } from './types';

/** Name of a liquid, as saved in a plant. */
export type CoolantId = string;

export interface Coolant {
  id: CoolantId;
  /** As it reads in a message: 'water', 'lead'. */
  name: string;

  // --- Constants ------------------------------------------------------------
  /** kg/mol, of the vapour. */
  molarMass: number;
  /** K and Pa. There is no surface, and nothing boils, above them. */
  criticalTemperature: number;
  criticalPressure: number;
  /** K, the cold end of the liquid's saturation line. */
  triplePoint: number;
  /** K, where it starts to set as it cools, and the share of it that has at T.
   *  (Water's ice is not this: it comes of the steam tables' own state.) */
  freezes: number;
  solidFraction(T: number): number;
  /** K, the hottest the saturation line is smooth enough to take a slope at,
   *  and the hottest either side of such a difference may be. */
  slopeCentreTop: number;
  slopeTop: number;
  /** The saturation line as critical flow tabulates it, K. */
  flashing: { from: number; to: number; step: number };
  /** kg/m3, roughly the densest it gets. A node holding a good deal more has
   *  taken in mass faster than it could pass it on. */
  densest: number;
  /** K, the coldest the model goes. */
  coldest: number;

  // --- What it does ---------------------------------------------------------
  /** K, past which it slowly breaks down, and what that does. Warned of, not
   *  modelled. Absent, it does not. */
  breaksDown?: { above: number; how: string };

  /** Its vapour rusts hot steel and zirconium and gasifies graphite. */
  oxidises: boolean;
  /** The boiling curve (boilingCurve in rate-operators.ts) holds for it. */
  boilingCurve: boolean;
  /** Its own, for another liquid that may boil: with the boiling point, pressure,
   *  wall temperature and the heater's diameter, what boilingCurve returns.
   *  Without either, a wall hot enough to boil it stops the run. */
  boils?(Tsat: number, P: number, Twall: number, D: number): { wettedFraction: number; h_phaseChange: number };
  /** What it does on meeting air or water, where it does more than get hot or
   *  cold. Not modelled: the run stops there. */
  reacts?: string;

  // --- State ----------------------------------------------------------------
  calculateState(mass: number, internalEnergy: number, volume: number): Water.WaterState;
  modelMinSpecificEnergy(): number;
  modelMinPressure(): number;
  /** J/kg, the least a kilogram can hold at this specific volume. */
  minimumSpecificEnergy(v: number): number;
  distanceToSaturationLine(u: number, v: number): Water.SaturationDistanceResult;
  liquidAt(T: number, P: number): { specificEnergy: number; density: number };
  /** Vapour past saturation at T and P; null where there is none. */
  superheatedFromTP(T: number, P: number): SuperheatedPoint | null;
  energyFromTemperature(T: number, phase: 'liquid' | 'two-phase' | 'vapor', quality?: number): number;

  // --- Saturation line ------------------------------------------------------
  saturationPressure(T: number): number;
  saturationTemperature(P: number): number;
  saturatedLiquidDensity(T: number): number;
  saturatedVaporDensity(T: number): number;
  saturatedLiquidEnergy(T: number): number;
  saturatedVaporEnergy(T: number): number;
  latentInternalEnergy(T: number): number;
  heatOfVaporization(T: number): number;

  // --- The liquid under pressure --------------------------------------------
  liquidSaturationTemperature(u: number): number;
  liquidOverpressure(Ts: number, y: number): number;
  liquidOverpressureRise(Ts: number, y: number, more: number): number;
  liquidOverpressureSlope(Ts: number, y: number): number;
  liquidSqueeze(Ts: number, over: number): number;
  liquidSlopes(u: number, v: number): { stiffness: number; rhoC2: number; dPdu: number; cv: number };
  /** Pa, at a temperature in CELSIUS. */
  bulkModulus(T_C: number): number;

  // --- Heat capacity, J/kg-K ------------------------------------------------
  liquidCv(T: number): number;
  vaporCv(T: number): number;
  /** Of the solid. */
  solidCv(T: number): number;
  liquidSpecificHeat(T: number): number;
  /** The same with what it takes to melt it, where it is setting: what a
   *  kilogram needs for a degree. */
  liquidHeatPerDegree(T: number): number;
  effectiveSpecificHeat(state: Water.WaterState): number;

  // --- Transport, liquid ----------------------------------------------------
  surfaceTension(T: number): number;
  liquidViscosity(T: number): number;
  liquidThermalConductivity(T: number): number;
  liquidThermalExpansivity(T: number): number;

  // --- Its vapour, alone and among gas --------------------------------------
  vaporConductivity(T: number, rho: number): number;
  vaporViscosity(T: number, rho: number): number;
  /** Cp of thin vapour, J/mol-K and J/kg-K. */
  vaporCpMolar(T: number): number;
  vaporCp(T: number): number;
  vaporGamma(T: number): number;
  /** Energy of vapour too thin to have a pressure of its own, J/kg. */
  thinVaporEnergy(T: number): number;
  mixedGamma(ncg: GasComposition, vaporMoles: number, T: number): number;
  mixedViscosity(ncg: GasComposition | undefined, vaporMoles: number, vaporDensity: number, T: number): number;
  /** Diffusivity of its vapour through gas, m2/s. */
  diffusivity(ncg: GasComposition, vaporMoles: number, T: number, P: number): number;
}

const TRIPLE = 273.16;
/** u_g of the steam tables at the triple point, J/kg: it puts ideal-gas steam
 *  on their scale. */
const STEAM_TRIPLE_ENERGY = Water.saturatedVaporEnergy(TRIPLE);

export const WATER: Coolant = {
  id: 'water',
  name: 'water',
  molarMass: M_H2O_KG_PER_MOL,
  criticalTemperature: 647.096,
  criticalPressure: 22.064e6,
  triplePoint: TRIPLE,
  freezes: TRIPLE,
  solidFraction: () => 0,
  slopeCentreTop: 646,
  slopeTop: 646.5,
  flashing: { from: 150, to: 646.75, step: 0.25 },
  densest: 1000,
  coldest: Water.MODEL_MIN_TEMPERATURE,
  oxidises: true,
  boilingCurve: true,

  calculateState: Water.calculateState,
  modelMinSpecificEnergy: Water.modelMinSpecificEnergy,
  modelMinPressure: Water.modelMinPressure,
  minimumSpecificEnergy: Water.minimumSpecificEnergy,
  distanceToSaturationLine: Water.distanceToSaturationLine,
  liquidAt: Water.liquidAt,
  superheatedFromTP,
  energyFromTemperature: Water.energyFromTemperature,

  saturationPressure: Water.saturationPressure,
  saturationTemperature: Water.saturationTemperature,
  saturatedLiquidDensity: Water.saturatedLiquidDensity,
  saturatedVaporDensity: Water.saturatedVaporDensity,
  saturatedLiquidEnergy: Water.saturatedLiquidEnergy,
  saturatedVaporEnergy: Water.saturatedVaporEnergy,
  latentInternalEnergy: Water.latentInternalEnergy,
  heatOfVaporization: Water.heatOfVaporization,

  liquidSaturationTemperature: Water.liquidSaturationTemperature,
  liquidOverpressure: Water.liquidOverpressure,
  liquidOverpressureRise: Water.liquidOverpressureRise,
  liquidOverpressureSlope: Water.liquidOverpressureSlope,
  liquidSqueeze: Water.liquidSqueeze,
  liquidSlopes: Water.liquidSlopes,
  bulkModulus: Water.bulkModulus,

  liquidCv: Water.liquidCv,
  vaporCv: Water.vaporCv,
  solidCv: Water.iceCv,
  liquidSpecificHeat: Water.liquidSpecificHeat,
  liquidHeatPerDegree: Water.liquidSpecificHeat,
  effectiveSpecificHeat: Water.effectiveSpecificHeat,

  surfaceTension: Water.surfaceTension,
  liquidViscosity: Water.liquidViscosity,
  liquidThermalConductivity: Water.liquidThermalConductivity,
  liquidThermalExpansivity: Water.liquidThermalExpansivity,

  vaporConductivity: waterThermalConductivity,
  vaporViscosity: waterViscosity,
  vaporCpMolar: steamInGasCpMolar,
  vaporCp: steamInGasCp,
  vaporGamma: steamGamma,
  thinVaporEnergy: T => STEAM_TRIPLE_ENERGY + (steamIdealEnergy(T) - steamIdealEnergy(TRIPLE)) / M_H2O_KG_PER_MOL,
  mixedGamma: steamNcgGamma,
  mixedViscosity: steamNcgViscosity,
  diffusivity: (ncg, moles, T, P) => diffusivityInMixture('H2O', ncg, moles, T, P),
};

/** Every liquid a plant can hold. */
export const COOLANTS: Record<CoolantId, Coolant> = {
  water: WATER, nitrate: NITRATE, flibe: FLIBE, lead: LEAD, 'lead-bismuth': LEAD_BISMUTH, sodium: SODIUM, nak: NAK,
};

export function coolantById(id: CoolantId | undefined): Coolant {
  if (id === undefined) return WATER;
  const found = COOLANTS[id];
  if (!found) throw new Error(`[Coolant] there is no liquid called '${id}' (have ${Object.keys(COOLANTS).join(', ')})`);
  return found;
}

/** The liquid in a node. */
export function coolantOf(node: FlowNode): Coolant {
  return node.fluid.coolant === undefined ? WATER : coolantById(node.fluid.coolant);
}

/** For a model that is about water and nothing else: stops on any other liquid. */
export function requireWater(node: FlowNode, what: string): void {
  const held = coolantOf(node);
  if (held !== WATER) {
    throw new Error(`[Coolant] ${what} is a model of water, and '${node.id}' holds ${held.name}. ` +
      `What ${held.name} would do there is not modelled.`);
  }
}

/** Two liquids meeting. No shorter step would part them, so the solver lets
 *  this one through and the run stops on it. */
export class LiquidsMeet extends Error {}

/** For anything carrying liquid or its vapour from one node to another. */
export function requireSameCoolant(from: FlowNode, to: FlowNode, what: string): void {
  if (from.fluid.coolant === to.fluid.coolant) return;
  const a = coolantOf(from), b = coolantOf(to);
  if (a !== b) {
    const holds = (c: Coolant): string => c === WATER ? 'water, or air with steam in it' : c.name;
    throw new LiquidsMeet(`[Coolant] ${what} brings together '${from.id}' (${holds(a)}) and '${to.id}' (${holds(b)}). ` +
      `What happens next is not modelled, so the run stops here.`);
  }
}

/** Liquid volume fraction of a node (what fillLevel means). */
export function liquidVolumeFraction(node: FlowNode): number {
  const coolant = coolantOf(node);
  const f = node.fluid;
  if (f.phase === 'liquid') return 1;
  if (f.phase === 'vapor') return 0;
  const rho_f = coolant.saturatedLiquidDensity(f.temperature);
  const liquidVolume = (f.mass * (1 - f.quality)) / rho_f;
  // fillLevel is defined on [0,1]; table roundoff can put the ratio a hair
  // outside, which is not a physical statement worth preserving
  return Math.min(1, Math.max(0, liquidVolume / node.volume));
}
