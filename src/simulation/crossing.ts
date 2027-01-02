/**
 * What becomes of a stream that enters a node of another liquid.
 *
 * A node has one liquid (coolant.ts), so a break between two kinds of node is
 * where one kind of stuff has to turn into another:
 *
 *  - WATER INTO SALT OR METAL (a boiler tube bursting into its hot shell). All
 *    of it is steam at once, a gas species there (GasComposition.H2O), and the
 *    heat that takes comes out of the salt. Nothing says so below: the water
 *    brings the energy it has, and steam needs more.
 *  - SALT OR METAL INTO AIR OR WATER (a pipe opening into a room). It leaves
 *    the flow network for a bed on the floor (operators/spill-bed.ts). The gas
 *    with it goes on into the room, and what of that was steam over the salt
 *    is the room's own water again.
 *  - Two liquids neither of which is water: still not modelled, and the run
 *    stops (requireSameCoolant). So does more water than the salt can boil.
 *  - SODIUM OR NaK MEETING AIR OR WATER: they burn, which is not modelled
 *    either, and the run stops (requireQuiet). In a room of nitrogen or argon
 *    they lie on the floor as lead does.
 *
 * ONE SCALE TO THE OTHER. Water's energy is counted from liquid water at its
 * triple point and a gas's from gas at absolute zero. For thin steam the two
 * differ by the same J/kg at every temperature (STEAM_OFFSET), so what is paid
 * going in is what is got back coming out. Dense steam loses nothing either:
 * it brings what it has, and is a little cooler than it was for being an ideal
 * gas now.
 */
import { coolantOf, LiquidsMeet, requireSameCoolant, WATER } from './coolant';
import {
  emptyGasComposition, M_H2O_KG_PER_MOL, mixtureCv, R_GAS, scaleComposition, steamIdealEnergy, totalMass, totalMoles, type GasComposition,
} from './gas-properties';
import type { FlowNode } from './types';

/** J/kg: thin steam on water's energy scale less the same steam as a gas. */
export const STEAM_OFFSET = WATER.thinVaporEnergy(500) - steamIdealEnergy(500) / M_H2O_KG_PER_MOL;

export type Crossing = 'none' | 'water-in' | 'spill' | 'refused';

/** What a flow from `from` into `to` has to go through. */
export function crossing(from: FlowNode, to: FlowNode): Crossing {
  if (from.fluid.coolant === to.fluid.coolant) return 'none';
  const a = coolantOf(from), b = coolantOf(to);
  return a === b ? 'none' : a === WATER ? 'water-in' : b === WATER ? 'spill' : 'refused';
}

/** Water running in where it is not hot enough to boil it: there would be two
 *  liquids in one node, which there cannot be. */
export function requireBoils(from: FlowNode, to: FlowNode, what: string): void {
  const P = to.fluid.pressure, T = to.fluid.temperature;
  // (Past the critical point there is no liquid to stand: hotter than it is enough)
  if (T > (P < WATER.criticalPressure ? WATER.saturationTemperature(P) : WATER.criticalTemperature)) return;
  throw new LiquidsMeet(`[Coolant] ${what}: water from '${from.id}' is running into '${to.id}', whose ${coolantOf(to).name} ` +
    `is down to ${(T - 273.15).toFixed(0)} °C and no longer boils it at ${(P / 1e5).toFixed(1)} bar. ` +
    `Water standing in it is not modelled, so the run stops here.`);
}

/** Share of a room's gas, by moles, that oxygen or steam has to be to count: an inerted cell keeps a percent or so. */
const ENOUGH_TO_BURN = 0.02;

/** Sodium or NaK coming to where it would burn, or what burns it coming to it:
 *  `liquid` and `gas` kg/s run from `from` into `to`. */
export function requireQuiet(from: FlowNode, to: FlowNode, liquid: number, gas: number, what: string): void {
  const a = coolantOf(from), b = coolantOf(to);
  if (a === b || !(a.reacts || b.reacts)) return;
  // (A whiff through a closed valve is none; the metal's vapour goes with the cover gas, and is next to nothing)
  const metal = a.reacts ? a : b, other = a.reacts ? to : from, runs = a.reacts ? liquid : liquid + gas;
  if (!(runs > 1e-3)) return;
  const f = other.fluid, ncg = f.ncg, n = ncg ? totalMoles(ncg) : 0;
  const steam = f.phase === 'vapor' ? f.mass / M_H2O_KG_PER_MOL : 0;
  const wet = f.phase !== 'vapor' || steam > ENOUGH_TO_BURN * (n + steam), air = (ncg?.O2 ?? 0) > ENOUGH_TO_BURN * (n + steam);
  // Open ground has air over it whatever its node says
  if (!wet && !air && !other.isBoundary) return;
  throw new LiquidsMeet(`[Coolant] ${what}: ${metal.name} has met ${f.phase !== 'vapor' ? 'water' : air || other.isBoundary ? 'air' : 'steam'} ` +
    `between '${from.id}' and '${to.id}'. ${metal.reacts}. That is not modelled yet, so the run stops here.`);
}

/** The gas share of a flow as the pressure solve has it: mass fraction, moles
 *  and heat capacity of that gas, and the enthalpy of the liquid beside it. */
export interface StreamGas { y: number; molPerKg: number; cv: number; hWater?: number }

/** What a kilogram of a stream is to the node it enters. */
export interface Arrival<G extends StreamGas = StreamGas> {
  /** kg that enter it, per kg of the stream. */
  share: number;
  /** J/kg of those. */
  h: number;
  gas: G | StreamGas;
  /** The gas in them, in proportion. */
  of?: GasComposition;
}

/** The same, for a kilogram at `h` J/kg with `gas` in it drawn from `from`. */
export function arrival<G extends StreamGas>(from: FlowNode, to: FlowNode, h: number, gas: G, what: string): Arrival<G> {
  const kind = crossing(from, to), ncg = from.fluid.ncg;
  if (kind === 'none') return { share: 1, h, gas, of: ncg };
  const T = from.fluid.temperature;
  if (kind === 'water-in') {
    const water = 1 - gas.y, nGas = gas.y * gas.molPerKg, nSteam = water / M_H2O_KG_PER_MOL, n = nGas + nSteam;
    const of = mixed(ncg, gas.y, water);
    return { share: 1, h: h - water * STEAM_OFFSET, gas: { y: 1, molPerKg: n, cv: mixtureCv(of, T) }, of };
  }
  if (kind === 'refused') {
    if (gas.y < 1) requireSameCoolant(from, to, what);
    return { share: 1, h, gas, of: ncg };
  }
  if (!(gas.y > 0) || !ncg) return { share: 0, h: 0, gas: { y: 0, molPerKg: 0, cv: 0 } };
  const hGas = gas.y < 1 && gas.hWater !== undefined ? (h - (1 - gas.y) * gas.hWater) / gas.y : h;
  const steam = (ncg.H2O ?? 0) * M_H2O_KG_PER_MOL / totalMass(ncg);
  if (!(steam > 0)) return { share: gas.y, h: hGas, gas: { ...gas, y: 1, hWater: undefined }, of: ncg };
  const of = { ...ncg, H2O: 0 }, kg = totalMass(of);
  const hIn = hGas + steam * STEAM_OFFSET;
  return {
    share: gas.y, h: hIn, of,
    gas: kg > 0
      ? { y: 1 - steam, molPerKg: totalMoles(of) / kg, cv: mixtureCv(of, T), hWater: WATER.thinVaporEnergy(T) + gasFlowWork(T) }
      : { y: 0, molPerKg: 0, cv: 0 },
  };
}

const gasFlowWork = (T: number): number => R_GAS * T / M_H2O_KG_PER_MOL;

/** `y` kg of the gas `ncg` and `water` kg of steam, in moles. */
function mixed(ncg: GasComposition | undefined, y: number, water: number): GasComposition {
  const kg = ncg ? totalMass(ncg) : 0;
  const of = ncg && y > 0 && kg > 0 ? scaleComposition(ncg, y / kg) : emptyGasComposition();
  of.H2O += water / M_H2O_KG_PER_MOL;
  return of;
}
