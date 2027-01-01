/**
 * SteelOxidationRateOperator - hot steel rusting in steam and in air.
 *
 *   Fe +   H2O -> FeO   + H2      30 kJ per mol H2     carbon and stainless
 *   Cr + 3/2 H2O -> 1/2 Cr2O3 + 3/2 H2   138 kJ per mol H2     stainless
 *   and the same metals with O2, 242 kJ more per mol of oxygen atoms
 *
 * WHICH STEEL. Any thermal node made of steel (its specificHeatModel) with a
 * convection connection: each such connection is a face, with the gas or water
 * of the flow node it names against it, and grows its own oxide. Nothing is
 * listed by component, so a steel node added anywhere joins in. Three kinds of
 * surface are left out because the gas does not touch the metal: the far side
 * of insulation (seriesResistance), a boiler tube's inside, whose water the
 * moving-boundary model carries without a convection connection, and what of a
 * vessel's lower head and its welds lies under melt.
 * There is no ignition: steel gets going along an exponential. Its far end is
 * left out (NEGLIGIBLE), which is every wall of a plant running normally.
 *
 * RATE LAW. Parabolic, as for cladding: w kg of metal gone per m2 goes as
 *   d(w^2)/dt = K(T),
 * in series with the oxidant's way through the gas (wallTransport),
 * water-covered surface limited by the metal alone. The scale grows at K
 * however many gases feed it, so steam and O2 share that: O2 first, which iron
 * much prefers (and which burns hydrogen), and steam what the O2 able to reach
 * the wall is not enough for. A node whose oxidant runs out within a step
 * shares it with any cladding there (starved-oxidant.ts).
 *
 * CONSTANTS
 *
 * Stainless in steam: Bittel, Sjodahl & White, "Oxidation of 304L Stainless
 * Steel by Steam and by Air", Corrosion 25 (1969) 7, 1000-1375 C:
 *   W^2/t = 2.4e12 exp(-84300/RT),  W mg of OXYGEN gained per cm2, R cal/mol-K.
 * MELCOR's steel constant (COR-RM 2.5.6: 2.42e9 exp(-42400/T), kg2 of steel per
 * m4 s) is the same author's from 1967 and the same rate; through the oxygen
 * per kg of steel used here this one is 2.78e9, 7% more in w. Oxygen is what
 * they weighed and what sets the hydrogen, so it is the one kept.
 *
 * Stainless in air: the same paper, 1100-1360 C: slower by about 1000 in the
 * parabolic constant, a chromia film protecting it that steam does not leave
 * intact. That film breaking away in long exposures is not modelled.
 *
 * Carbon steel, in both: Paidassi, Acta Metallurgica 6 (1958) 184, iron in air,
 * 700-1250 C: scale thickness squared per second = 6.1 exp(-169452/RT) cm2/s,
 * R in J/mol-K, taken as cited in later papers. The scale is 95% wustite, which
 * grows by iron crossing it, so what supplies the oxygen matters little as long
 * as there is enough; steel scales somewhat faster in steam than in dry air,
 * which is left out. At 1000 C that is 12 times the metal stainless loses, and
 * near melting 1.4 times.
 *
 * HEAT. Small beside zirconium's 308 kJ per mol H2, and growing as the slow
 * parabola of a thick oxide: bare 1700 K steel rusting in steam makes
 * ~30 kW/m2 once 0.1 mm of it has gone, and radiates ten times that. It
 * does not run away.
 *
 * NOT MODELLED: hydrogen holding the reaction back. Iron and steam come to
 * balance at about equal steam and hydrogen near 1300 K, so steel in a gas that
 * is mostly hydrogen rusts less than this says (MELCOR leaves it out too).
 * A wall cut into slices rusts as far as its face slice goes (~1 cm), no deeper.
 * Nor does rust flake off, or foam. Oxide stays where it grew and its oxygen
 * is not added to the node's mass, as for cladding.
 */
import { coolantOf } from '../coolant';
import type { ConvectionConnection, FlowNode, SimulationState, ThermalNode } from '../types';
import { createZeroRates, type RateOperator, type StateRates } from '../rk45-solver';
import {
  diffusivityInMixture, GAS_PROPERTIES, gasParticipant, reactionEnergyRelease, totalMass, totalMoles,
  type ReactionParticipant,
} from '../gas-properties';
import { waterVaporParticipant } from '../graphite';
import { SOLID_DENSITY } from '../solid-properties';
import { poolContactFraction, poolInVessel } from './lower-head';
import {
  bookOxygenUptake, effectiveSurfaceAreas, H2O_MOLAR_MASS, naturalConvectionCoeff, nodeHeatCapacity, oxidantGas, oxidantTransport, seriesFlux,
  type MetalReaction, type OxidantGas,
} from './rate-operators';

type Steel = 'carbon-steel' | 'stainless-steel';

const FE_MOLAR_MASS = 0.055845, CR_MOLAR_MASS = 0.051996, O_MOLAR_MASS = 0.015999; // kg/mol
const R_J = 8.314, R_CAL = 1.987;

const metal = (moles: number): ReactionParticipant => ({ moles, formationEnthalpy: 0, storedEnergyAtRef: 0 });
const oxide = (moles: number, formationEnthalpy: number): ReactionParticipant => ({ moles, formationEnthalpy, storedEnergyAtRef: 0 });
/** FeO and Cr2O3, JANAF. */
const FEO = -272040, CR2O3 = -1134700;

/** What the metals of a kilogram of steel do, per mol of oxygen atoms taken. */
function chemistry(fe: number, cr: number): { oxygen: number; steamHeat: number; o2Heat: number } {
  const molFe = fe / FE_MOLAR_MASS, molCr = cr / CR_MOLAR_MASS;
  const oxygen = molFe + 1.5 * molCr;
  const metals = [metal(molFe + molCr)], oxides = [oxide(molFe, FEO), oxide(molCr / 2, CR2O3)];
  return {
    oxygen,
    steamHeat: reactionEnergyRelease([...metals, waterVaporParticipant(oxygen)], [...oxides, gasParticipant('H2', oxygen)]) / oxygen,
    o2Heat: reactionEnergyRelease([...metals, gasParticipant('O2', oxygen / 2)], oxides) / oxygen,
  };
}

interface SteelChemistry {
  /** mol of oxygen atoms a kilogram takes up. */
  oxygen: number;
  /** J per mol of them, from steam and from O2. */
  steamHeat: number;
  o2Heat: number;
  /** d(w^2)/dt, kg2 of metal per m4 s. */
  steam(T: number): number;
  o2(T: number): number;
}

// 304: 19% chromium, 9% nickel. The nickel stays metal inside the scale.
const stainless = chemistry(0.72, 0.19), carbon = chemistry(1, 0);

/** mg2/cm4 of oxygen to kg2/m4 of metal. */
const BITTEL = 2.4e12 * 1e-4 / (stainless.oxygen * O_MOLAR_MASS) ** 2;
const stainlessInSteam = (T: number): number => BITTEL * Math.exp(-84300 / (R_CAL * T));
/** cm2 of scale to kg2/m4 of the iron in it: wustite, 5700 kg/m3. */
const PAIDASSI = 6.1e-4 * (5700 * FE_MOLAR_MASS / (FE_MOLAR_MASS + O_MOLAR_MASS)) ** 2;
const ironScaling = (T: number): number => PAIDASSI * Math.exp(-169452 / (R_J * T));

export const STEEL_CHEMISTRY: Record<Steel, SteelChemistry> = {
  'stainless-steel': { ...stainless, steam: stainlessInSteam, o2: T => 1e-3 * stainlessInSteam(T) },
  'carbon-steel': { ...carbon, steam: ironScaling, o2: ironScaling },
};

/** Metal already rusted when a run starts, m: as for cladding, a parabola has
 *  no finite rate on bare metal and no plant's steel is bare. */
const INITIAL_FILM = 1e-6;

/**
 * Steel that would lose less than a micron a day with only its first film on
 * it is taken not to react, m/s. That is carbon steel below ~680 K and
 * stainless below ~1000 K, where it makes less than 0.05 W/m2.
 *
 * The constants are measured above 970 K and 1270 K, and in the cold iron
 * grows another oxide, so what is left out is not known to be there. And it
 * costs time: with none left out every preset gives the power it gives with
 * this, but there is hydrogen in every node, each has steam and gas to solve
 * for where it had water, and the presets run 10-60% slower. The fastest wall
 * of one running normally is a pressurizer's valve at 618 K, a 25th of this.
 */
const NEGLIGIBLE = 1e-6 / 86400;

/** The steel a node is made of, if it is. */
export function steelOf(node: ThermalNode): Steel | undefined {
  const m = node.specificHeatModel;
  return m === 'carbon-steel' || m === 'stainless-steel' ? m : undefined;
}

/** How much of a steel node's metal is oxide, 0-1. What has melted and run off
 *  took its share of both. */
export function steelOxidizedFraction(node: ThermalNode): number {
  let gone = 0;
  for (const face in node.steelOxidized) gone += node.steelOxidized[face];
  return gone / (node.initialMass ?? node.mass);
}

/**
 * How fast an oxidant crosses the gas to a wall `size` across, m/s.
 *
 * Forced flow by the correlation cladding uses (oxidantTransport), which is for
 * rods: on a wall metres wide with the gas standing still it leaves molecular
 * diffusion over metres. What stirs the gas there is its own weight, so free
 * convection is combined with it as the two are for heat (cubes added), from
 * the same correlation as heat with diffusion for conduction. What lifts the
 * gas at the wall is its being hotter and its having given up its oxidant: steam
 * that has reacted is hydrogen, a ninth of the weight. That is taken as complete,
 * as it is wherever the gas and not the metal sets the pace.
 */
function wallTransport(gas: OxidantGas, species: 'H2O' | 'O2', Twall: number, size: number, passage: number): number {
  const forced = oxidantTransport(gas, species, size, passage);
  if (!(forced > 0)) return 0;
  const moles = gas.steamMoles + totalMoles(gas.ncg);
  const mass = gas.steamMoles * H2O_MOLAR_MASS + totalMass(gas.ncg);
  const spent = species === 'H2O'
    ? { moles, mass: mass - gas.steamMoles * (H2O_MOLAR_MASS - GAS_PROPERTIES.H2.molecularWeight) }
    : { moles: moles - gas.ncg.O2, mass: mass - gas.ncg.O2 * GAS_PROPERTIES.O2.molecularWeight };
  // (Nothing but the oxidant leaves no gas at all behind: only its heat counts)
  const weight = (spent.moles > 0 ? spent.mass / spent.moles : mass / moles) * gas.T / Twall;
  const bulk = mass / moles;
  const lift = 2 * (bulk - weight) / (bulk + weight);
  const D = diffusivityInMixture(species, gas.ncg, gas.steamMoles, gas.T, gas.P);
  // Nu(Ra, Pr) is Sh(Ra, Sc): conductivity rho D cp, and cp cancels
  const free = naturalConvectionCoeff(lift, gas.density, gas.viscosity, gas.density * D, 1, size) / gas.density;
  return Math.cbrt(forced ** 3 + free ** 3);
}

export interface SteelFace { conn: ConvectionConnection; reaction: MetalReaction }

/** How much of a face lies under the melt pool of the vessel it is inside, 0-1. */
function underMelt(state: SimulationState, conn: ConvectionConnection): number {
  const vessel = conn.flowNodeId;
  if (conn.thermalNodeId !== `${vessel}-lowerhead` && conn.thermalNodeId !== `${vessel}-penetrations`) return 0;
  const pool = poolInVessel(state, vessel);
  return pool ? poolContactFraction(pool) : 0;
}

/** What every steel face in the plant is doing. */
export function steelReactions(state: SimulationState): SteelFace[] {
  const gases = new Map<FlowNode, OxidantGas>();
  const gasOf = (node: FlowNode): OxidantGas => {
    let gas = gases.get(node);
    if (!gas) gases.set(node, gas = oxidantGas(state, node));
    return gas;
  };
  const faces: SteelFace[] = [];
  for (const conn of state.convectionConnections) {
    if (conn.seriesResistance) continue;
    const node = state.thermalNodes.get(conn.thermalNodeId), coolant = state.flowNodes.get(conn.flowNodeId);
    if (!node || !coolant) {
      throw new Error(`[SteelOxidation] '${conn.id}' joins '${conn.thermalNodeId}' and '${conn.flowNodeId}', which are not both there.`);
    }
    const steel = steelOf(node);
    if (!steel) continue;
    const { oxygen, steam, o2 } = STEEL_CHEMISTRY[steel];
    const T = node.temperature, film = INITIAL_FILM * SOLID_DENSITY[steel];
    const kSteam = steam(T), kO2 = o2(T);
    if (Math.max(kSteam, kO2) / (2 * film) < NEGLIGIBLE * SOLID_DENSITY[steel]) continue;
    const metalLeft = 1 - steelOxidizedFraction(node);
    if (!(metalLeft > 0)) continue;
    const w = (node.steelOxidized?.[conn.id] ?? 0) / conn.surfaceArea + film;
    // mol/m2-s of oxygen atoms the metal could take (the last of it going as
    // the last of a rod does)
    const take = oxygen * Math.sqrt(metalLeft) / (2 * w);
    const fromSteam = coolantOf(coolant).oxidises ? take * kSteam : 0, fromO2 = take * kO2 / 2; // mol of each

    const left = node.initialMass ? node.mass / node.initialMass : 1;
    const areas = effectiveSurfaceAreas(conn, coolant);
    const bare = left * (1 - underMelt(state, conn));
    const wet = areas.liquidArea * bare, dry = areas.vaporArea * bare;
    const reaction: MetalReaction = {
      coolant,
      steam: { rate: fromSteam * wet, most: 0, perMol: 0 },
      O2: { rate: 0, most: fromO2 * dry, perMol: 0 },
    };
    if (dry > 0) {
      const gas = gasOf(coolant);
      const size = conn.characteristicDiameter ?? coolant.hydraulicDiameter;
      const passage = conn.flowPassageArea ?? coolant.flowArea;
      const hSteam = wallTransport(gas, 'H2O', T, size, passage), hO2 = wallTransport(gas, 'O2', T, size, passage);
      const jO2 = seriesFlux(fromO2, hO2 * gas.C_O2);
      // (no steel here takes O2 faster than steam; but there may be no steam)
      const leftForSteam = Math.max(0, fromSteam - 2 * Math.min(fromO2, hO2 * gas.C_O2));
      reaction.O2.rate = dry * jO2;
      reaction.steam.most = dry * leftForSteam;
      reaction.steam.rate += dry * seriesFlux(leftForSteam, hSteam * gas.C_steam);
      if (gas.volume > 0) {
        reaction.steam.perMol = hSteam * dry / gas.volume;
        reaction.O2.perMol = hO2 * dry / gas.volume;
      }
    }
    if (!Number.isFinite(reaction.steam.rate + reaction.O2.rate)) {
      throw new Error(`[SteelOxidation] '${conn.id}' takes ${reaction.steam.rate} mol/s of steam and ${reaction.O2.rate} of O2 (T=${T} K)`);
    }
    faces.push({ conn, reaction });
  }
  return faces;
}

/** Put a face using `molH2O` and `molO2` mol/s on the books, the steam taken
 *  at `steamEnergy` J/kg. */
export function bookSteelReaction(
  rates: StateRates, state: SimulationState, conn: ConvectionConnection, molH2O: number, molO2: number,
  steamEnergy?: number,
): void {
  if (molH2O === 0 && molO2 === 0) return;
  const node = state.thermalNodes.get(conn.thermalNodeId)!;
  const { oxygen, steamHeat, o2Heat } = STEEL_CHEMISTRY[steelOf(node)!];
  const r = rates.thermalNodes.get(node.id) ?? { dTemperature: 0 };
  const left = node.initialMass ? node.mass / node.initialMass : 1;
  const faces = r.dSteelOxidized ??= {};
  faces[conn.id] = (faces[conn.id] ?? 0) + (molH2O + 2 * molO2) / oxygen / left;
  const heat = molH2O * steamHeat + 2 * molO2 * o2Heat +
    bookOxygenUptake(rates, state.flowNodes.get(conn.flowNodeId)!, node.temperature, molH2O, molO2, steamEnergy);
  r.dTemperature += heat / nodeHeatCapacity(node);
  rates.thermalNodes.set(node.id, r);
}

export class SteelOxidationRateOperator implements RateOperator {
  name = 'SteelOxidation';

  computeRates(state: SimulationState): StateRates {
    const rates = createZeroRates();
    for (const { conn, reaction: r } of steelReactions(state)) {
      const plan = r.coolant.starvedOxidant;
      bookSteelReaction(rates, state, conn, plan?.steam ? 0 : r.steam.rate, plan?.O2 ? 0 : r.O2.rate);
    }
    return rates;
  }
}
