/**
 * Ice in baskets, giving way to the gas round it.
 *
 * The bed is cut into levels one above the other (factory.ts, divideIceBed).
 * The ice of a level is one thermal node: its temperature is the bulk of the
 * ice, its mass what is left. Two things decide what the heat arriving at it does.
 *
 *  THE FACE. The gas sees the ice's surface, not its middle. The surface sits
 *  where the heat the gas brings (the ordinary wall correlations: convection,
 *  and steam diffusing through the air to it) is what the ice behind it
 *  conducts away,
 *      q_gas(T_face) = K (T_face - T_bulk),   K = 4 k / r for a round basket,
 *  except that ice cannot be warmer than its melting point. If the gas still
 *  brings more than the ice conducts away with the face AT that point, that is
 *  where the face stays and the difference melts it.
 *
 *  THE SPLIT. Of a heat Q into the ice, K A (T_melt - T_bulk) goes on into the
 *  bulk and warms it; the rest melts the face, and each kilogram has first to
 *  be warmed from the bulk's temperature. It leaves as water at the melting point.
 *
 *  THE WATER runs down the baskets as a film, level to level, and only what falls
 *  off the lowest joins the gas's node, which has one temperature for gas and
 *  water: a tonne melted by a flame in hundredths of a second would boil there at
 *  once and put the flame out. The film stays at the melting point, as the face under
 *  it does, and covers what the baskets covered when full.
 *
 * The area of a level is in proportion to the ice left there: steam comes in
 * at the bottom and burns the baskets out from there, so what goes is height,
 * not thickness.
 */

import type { ConvectionConnection, SimulationState, ThermalNode } from '../types';
import { liquidViscosity, saturatedLiquidDensity, saturatedLiquidEnergy } from '../water-properties';
import { ICE_DENSITY } from '../../ice-condenser-geometry';

/** K. The triple point: ice, water and steam all stand together here. */
export const ICE_MELTING_POINT = 273.16;
/** J/kg to melt ice. */
export const ICE_HEAT_OF_FUSION = 333.6e3;
/** J/kg-K of ice near its melting point. */
export const ICE_SPECIFIC_HEAT = 2090;

/**
 * W/m2-K from the face of a basket of ice flakes to the middle of the ice, for
 * ice taken as warming evenly (Q = 4 k/r A dT is what a cylinder heated steadily
 * at its face has between its face and its mean). The flakes conduct like snow
 * packed to the same density: k = 2.22 (rho/rho_ice)^1.88 (Yen, CRREL 81-10).
 */
export function iceFaceConductance(basketDiameter: number, packing: number): number {
  return 4 * 2.22 * Math.pow(packing / ICE_DENSITY, 1.88) / (basketDiameter / 2);
}

export interface IceFace { temperature: number; melting: boolean; heatToGas: number }

/**
 * The face temperature, and the heat the ice gives the gas with its face
 * there (W; negative while the gas warms it). `heatToGas(T)` is the pair's
 * heat with the face at T, `conductance` W/K from face to bulk.
 */
export function solveIceFace(
  bulk: number, gas: number, conductance: number, heatToGas: (face: number) => number,
): IceFace {
  if (!(conductance > 0)) return { temperature: bulk, melting: false, heatToGas: 0 };   // none left
  // What arrives at the face less what goes on into the ice: falls with the face's temperature
  const excess = (T: number, q: number): number => -q - conductance * (T - bulk);
  let hi = Math.min(ICE_MELTING_POINT, Math.max(bulk, gas)), qHi = heatToGas(hi), fHi = excess(hi, qHi);
  if (fHi >= 0) return { temperature: hi, melting: hi === ICE_MELTING_POINT, heatToGas: qHi };
  let lo = Math.min(hi, bulk, gas), fLo = excess(lo, heatToGas(lo));
  if (!(fLo >= 0)) {
    throw new Error(`[IceBed] no face temperature balances: ice at ${bulk} K in gas at ${gas} K, ` +
      `${fLo} W short with the face at ${lo} K, ${fHi} W at ${hi} K`);
  }
  // False position, halving the weight of an end that stays put (Illinois)
  let T = hi, q = qHi, side = 0;
  for (let i = 0; i < 100 && hi - lo > 1e-9; i++) {
    T = fLo === fHi ? (lo + hi) / 2 : (lo * fHi - hi * fLo) / (fHi - fLo);
    q = heatToGas(T);
    const f = excess(T, q);
    if (Math.abs(f) <= 1e-10 * (Math.abs(q) + conductance)) break;
    if (f > 0) { lo = T; fLo = f; if (side === 1) fHi /= 2; side = 1; }
    else { hi = T; fHi = f; if (side === -1) fLo /= 2; side = -1; }
  }
  return { temperature: T, melting: false, heatToGas: q };
}

/** W/K between the face of the ice a pair touches and its bulk. */
export function iceConductance(ice: ThermalNode, conn: ConvectionConnection): number {
  return ice.ice!.faceConductance * conn.surfaceArea * ice.mass / ice.initialMass!;
}

/** What a heat `Q` (W) into the ice does: water melted off it (kg/s), and how fast the rest warms (K/s). */
export function iceResponse(ice: ThermalNode, conn: ConvectionConnection, Q: number): { melt: number; dTemperature: number } {
  if (!(ice.mass > 0)) return { melt: 0, dTemperature: 0 };
  const below = ICE_MELTING_POINT - ice.temperature;
  const inward = Math.min(Q, iceConductance(ice, conn) * below);
  return {
    melt: (Q - inward) / (ICE_HEAT_OF_FUSION + ice.specificHeat * below),
    dTemperature: inward / (ice.mass * ice.specificHeat),
  };
}

/**
 * kg/s of meltwater running off the foot of the baskets a pair touches: a film of
 * thickness d falling at rho g d^2 / 3 mu on average (Nusselt, smooth and laminar).
 */
export function filmRunoff(ice: ThermalNode, conn: ConvectionConnection): number {
  const { film } = ice.ice!, rho = saturatedLiquidDensity(ICE_MELTING_POINT);
  const thickness = film / (rho * conn.surfaceArea);
  return film * rho * 9.81 * thickness ** 2 / (3 * liquidViscosity(ICE_MELTING_POINT)) / conn.tubeHeight!;
}

/** J/kg the water comes off the ice with. */
export const meltwaterEnergy = (): number => saturatedLiquidEnergy(ICE_MELTING_POINT);

/** How many levels a bed is divided into, one above the other. */
export const ICE_LEVELS = 2;
/** Velocity heads lost passing the frames that hold the baskets, from one level to the next. Not from a drawing. */
export const ICE_LATTICE_LOSS = 1;
/** m, of broken ice behind wire mesh, to both the drag and the heat it takes. A guess. */
export const ICE_ROUGHNESS = 0.01;

/** The gas at a level: the lowest, which has the plenum and the lower doors, goes by the component's own id. */
export const iceLevelNodeId = (componentId: string, level: number): string => level === 0 ? componentId : `${componentId}-z${level + 1}`;
/** The component a node belongs to, if it is a level of one (otherwise the node's own id). */
export const iceLevelOwner = (nodeId: string): string => nodeId.replace(/-z\d+$/, '');
export const iceNodeId = (componentId: string, level: number): string => `${componentId}-ice-${level + 1}`;
export const iceConvectionId = (componentId: string, level: number): string => `convection-${iceNodeId(componentId, level)}`;

export interface IceBedReading {
  /** kg of ice left at each level from the bottom, and of what was loaded there. */
  left: number[]; loaded: number;
  /** K, the coldest and the warmest of the ice. */
  coldest: number; warmest: number;
  /** kg/s coming off as water, and W going into the ice. */
  melting: number; heat: number;
}

/** What an ice condenser's panel and drawings show; null where the simulation has none. */
export function iceBedReading(state: SimulationState, componentId: string, heatRates: ReadonlyMap<string, number>): IceBedReading | null {
  const out: IceBedReading = { left: [], loaded: 0, coldest: Infinity, warmest: -Infinity, melting: 0, heat: 0 };
  for (let k = 0; k < ICE_LEVELS; k++) {
    const ice = state.thermalNodes.get(iceNodeId(componentId, k));
    const conn = state.convectionConnections.find(c => c.id === iceConvectionId(componentId, k));
    if (!ice || !conn) return null;
    const heat = -(heatRates.get(conn.id) ?? 0);
    out.left.push(ice.mass);
    out.loaded = ice.initialMass!;
    out.coldest = Math.min(out.coldest, ice.temperature);
    out.warmest = Math.max(out.warmest, ice.temperature);
    out.melting += iceResponse(ice, conn, heat).melt;
    out.heat += heat;
  }
  return out;
}
