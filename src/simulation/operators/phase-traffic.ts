/**
 * What crosses each node's boundary, phase by phase and height by height: the
 * input to the void profile (phase-profile.ts). Brought up to date once per
 * accepted step from the flows, the draws and the rates of that step.
 */
import { coolantOf } from '../coolant';
import type { FlowConnection, FlowNode, PhaseTraffic, SimulationState } from '../types';
import type { FlowNodeRates } from '../rk45-solver';
import { drawAtEnd, openingVoids, zoneWaterShare } from './connection-hydraulics';
import { rodHeat } from './rising-gas';
import { heatFromAbove, makeConvectionNodeProps } from './rate-operators';
import { driftScales, driftSpeed, profileSeparation, nodeVoidProfile } from './phase-profile';
import { nodeGasVolume } from '../mixture-properties';
import { ALL_GAS_SPECIES, R_GAS, averageMolecularWeight, mixtureCv, totalMoles } from '../gas-properties';

type NodeRates = Map<string, FlowNodeRates>;
type End = PhaseTraffic['ends'][number];

/**
 * Rate at which a two-phase node's steam inventory is growing, kg/s, given how
 * fast its water mass and internal energy are changing.
 *
 * It stays saturated in a fixed volume. Moving dT along the saturation line
 * while dm_g of its water becomes steam has to conserve both:
 *   volume   0         = v_f dm_f + v_g dm_g + (m_f v_f' + m_g v_g') dT
 *   energy   dU        = u_f dm_f + u_g dm_g + (m_f u_f' + m_g u_g' + n c_v) dT
 * with dm_f = dM - dm_g.
 */
export function steamGrowth(node: FlowNode, dMass: number, dEnergy: number): number {
  return saturatedChange(node, dMass, dEnergy).steam;
}

/** The same with how fast it warms, K/s. */
function saturatedChange(node: FlowNode, dMass: number, dEnergy: number): { steam: number; warming: number } {
  const coolant = coolantOf(node);
  const f = node.fluid, T = f.temperature, dT = 0.1;
  const vf = 1 / coolant.saturatedLiquidDensity(T), vg = 1 / coolant.saturatedVaporDensity(T);
  const uf = coolant.saturatedLiquidEnergy(T), ug = coolant.saturatedVaporEnergy(T);
  // Downwards, so the critical point is never stepped over
  const slope = (now: number, before: number): number => (now - before) / dT;
  const mg = f.mass * f.quality, mf = f.mass - mg;
  const Cv = mf * slope(vf, 1 / coolant.saturatedLiquidDensity(T - dT)) + mg * slope(vg, 1 / coolant.saturatedVaporDensity(T - dT));
  const Cu = mf * slope(uf, coolant.saturatedLiquidEnergy(T - dT)) + mg * slope(ug, coolant.saturatedVaporEnergy(T - dT))
    + (f.ncg ? totalMoles(f.ncg) * mixtureCv(f.ncg, T) : 0);
  // (v_g - v_f) x + Cv t = -v_f dM;  (u_g - u_f) x + Cu t = dU - u_f dM
  const det = (vg - vf) * Cu - (ug - uf) * Cv;
  return {
    steam: (-vf * dMass * Cu - (dEnergy - uf * dMass) * Cv) / det,
    warming: ((vg - vf) * (dEnergy - uf * dMass) + (ug - uf) * vf * dMass) / det,
  };
}

/**
 * Heat the water loses from its surface to gas mixing into the steam over it,
 * W.
 *
 * Bubbles have to push the whole pressure aside; vapour leaves the surface
 * against its own share of it. So of p_steam = y P, only the change in P
 * makes the water flash all through. When y falls, as when a fire's hydrogen
 * comes up into the steam, the water cools to follow it by evaporating from
 * the top:
 *   dT = (y dP + P dy) / p_sat'
 * and what the second part of that takes out of the water leaves without a
 * bubble - as far as the water cools at all: with P rising meanwhile it gives
 * up less, or warms. Water that warms takes the heat from what is heating it,
 * which then has less to boil with, and nothing is left out.
 */
function dilutionHeat(node: FlowNode, r: FlowNodeRates, change: { steam: number; warming: number }): number {
  const coolant = coolantOf(node);
  const f = node.fluid, ncg = f.ncg;
  const n = ncg ? totalMoles(ncg) : 0;
  if (!(n > 0)) return 0;
  const T = f.temperature, dT = 0.1;
  const slope = coolant.saturationPressure(T) - coolant.saturationPressure(T - dT);
  const pSteam = coolant.saturationPressure(T), vf = 1 / coolant.saturatedLiquidDensity(T);
  const V = nodeGasVolume(node), pGas = n * R_GAS * T / V;
  const water = f.mass * (1 - f.quality);
  const dV = -vf * (r.dMass - change.steam) - water * (vf - 1 / coolant.saturatedLiquidDensity(T - dT)) / dT * change.warming;
  let dn = 0;
  if (r.dNcg) for (const s of ALL_GAS_SPECIES) dn += r.dNcg[s];
  const dpSteam = slope / dT * change.warming;
  const dpGas = pGas * (dn / n + change.warming / T - dV / V);
  const y = pSteam / (pSteam + pGas);
  const cooling = Math.min(-change.warming, -(dpSteam - y * (dpSteam + dpGas)) * dT / slope);
  if (!(cooling > 0)) return 0;
  return water * (coolant.saturatedLiquidEnergy(T) - coolant.saturatedLiquidEnergy(T - dT)) / dT * cooling;
}

/** The heights a line opens over inside a node: its declared opening, or its
 *  bore, as far as that is inside. */
function span(node: FlowNode, elevation: number | undefined, opening: number | undefined, bore: number): [number, number] {
  const H = node.height ?? Math.cbrt(node.volume);
  const mid = elevation === undefined ? H / 2 : Math.max(0, Math.min(H, elevation));
  const half = Math.max(((opening ?? 0) > 0 ? opening! : bore) / 2, 1e-6 * H);
  return [Math.max(0, mid - half), Math.min(H, mid + half)];
}

/**
 * How high in an opening its water and its gas go through, each the mean height
 * as a share of the opening's own: water lies low in a tall one. Half way
 * where the donor is the same all across it.
 */
function heightsInOpening(donor: FlowNode, c: FlowConnection, forward: boolean): { water: number; gas: number } {
  if (donor.fluid.phase !== 'two-phase' || donor.otsg) return { water: 0.5, gas: 0.5 };
  const strips = openingVoids(donor, forward ? c.fromElevation : c.toElevation,
    forward ? c.fromPhaseTolerance : c.toPhaseTolerance, (forward ? c.fromOpeningHeight : c.toOpeningHeight) || c.hydraulicDiameter);
  let z = 0, water = 0, gas = 0, zWater = 0, zGas = 0;
  for (const s of strips) {
    const mid = z + s.f / 2;
    water += s.f * (1 - s.gas); zWater += s.f * (1 - s.gas) * mid;
    gas += s.f * s.gas; zGas += s.f * s.gas * mid;
    z += s.f;
  }
  return { water: water > 0 ? zWater / water : 0.5, gas: gas > 0 ? zGas / gas : 0.5 };
}

/** The part of an opening, from one end of it, whose middle is at that height. */
const partAbout = (lo: number, hi: number, mean: number): [number, number] =>
  mean < 0.5 ? [lo, lo + 2 * mean * (hi - lo)] : [hi - 2 * (1 - mean) * (hi - lo), hi];

/**
 * How fast the flow goes up each swirl separator's barrels, which is what
 * makes it spin: the volume entering over their cross-section. What is in the
 * barrel keeps its spin until it has been replaced.
 */
function updateSwirl(state: SimulationState, dt: number): void {
  for (const [id, node] of state.flowNodes) {
    const swirl = node.swirl;
    if (!swirl) continue;
    let volume = 0;
    for (const c of state.flowConnections) {
      const into = c.massFlowRate >= 0 ? c.toNodeId : c.fromNodeId;
      if (into !== id || c.massFlowRate === 0) continue;
      const donor = state.flowNodes.get(c.massFlowRate >= 0 ? c.fromNodeId : c.toNodeId);
      if (!donor) throw new Error(`[PhaseTraffic] ${id}: ${c.id} comes from nowhere.`);
      volume += Math.abs(c.massFlowRate) / drawAtEnd(donor, c, c.massFlowRate >= 0, Math.abs(c.massFlowRate)).rho;
    }
    const area = swirl.units * Math.PI * swirl.diameter * swirl.diameter / 4;
    const f = 1 - Math.exp(-dt * volume / node.volume);
    const speed = swirl.speed + f * (volume / area - swirl.speed);
    if (!Number.isFinite(speed)) throw new Error(`[PhaseTraffic] ${id}: flows through at ${speed} m/s.`);
    node.swirl = { ...swirl, speed };
  }
}

/**
 * Bring every node's traffic up to the step just accepted.
 *
 * The phases in transit are not made by the flow at this instant but by what
 * has come in over the time they take to cross, so the record follows the
 * flows over that time: the height over the drift speed, or the time the flow
 * takes to replace what the node holds, whichever is shorter (they add as
 * rates). It starts at the flows it first sees.
 */
export function updatePhaseTraffic(state: SimulationState, rates: NodeRates | undefined, dt: number): void {
  interface Now { ends: End[]; through: number; steam: number }
  const now = new Map<string, Now>();
  const at = (id: string): Now => {
    let n = now.get(id);
    if (!n) now.set(id, n = { ends: [], through: 0, steam: 0 });
    return n;
  };
  for (const c of state.flowConnections) {
    const from = state.flowNodes.get(c.fromNodeId), to = state.flowNodes.get(c.toNodeId);
    if (!from || !to) continue;
    if (from.fluid.phase !== 'two-phase' && to.fluid.phase !== 'two-phase') continue;
    const forward = c.massFlowRate >= 0, w = Math.abs(c.massFlowRate);
    const donor = forward ? from : to;
    let liquid = 0, steam = 0, gas = 0;
    if (w > 0) {
      const d = drawAtEnd(donor, c, forward, w, undefined, false);
      const x = d.wMixture > 0 ? Math.max(0, Math.min(1, donor.fluid.quality ?? 0)) : 0;
      const mixWater = d.wMixture > 0 ? d.wMixture * zoneWaterShare(donor, 'mixture') : 0;
      const spaceWater = d.wVapor > 0 ? d.wVapor * zoneWaterShare(donor, 'vapor') : 0;
      liquid = w * (d.wLiquid + mixWater * (1 - x));
      steam = w * (spaceWater + mixWater * x);
      const gasMass = w * (d.wVapor - spaceWater + d.wMixture - mixWater);
      gas = gasMass > 0 ? gasMass / averageMolecularWeight(donor.fluid.ncg!) : 0;
    }
    const heights = heightsInOpening(donor, c, forward);
    for (const isFrom of [true, false]) {
      const node = isFrom ? from : to;
      if (node.fluid.phase !== 'two-phase') continue;
      const sign = isFrom === forward ? -1 : 1;
      const [lo, hi] = isFrom
        ? span(node, c.fromElevation, c.fromOpeningHeight, c.hydraulicDiameter)
        : span(node, c.toElevation, c.toOpeningHeight, c.hydraulicDiameter);
      const n = at(node.id);
      const id = isFrom ? `${c.id}<` : `${c.id}>`;
      const [waterLo, waterHi] = partAbout(lo, hi, heights.water), [gasLo, gasHi] = partAbout(lo, hi, heights.gas);
      n.ends.push({ id: `${id} water`, lo: waterLo, hi: waterHi, liquid: sign * liquid, steam: 0, gas: 0 });
      n.ends.push({ id: `${id} gas`, lo: gasLo, hi: gasHi, liquid: 0, steam: sign * steam, gas: sign * gas });
      n.steam += sign * steam;
      if (sign > 0) n.through += w;
    }
  }

  updateSwirl(state, dt);
  const rods = rodHeat(state);
  const above = state.convectionConnections.some(c => c.enclosure) ? heatFromAbove(state, makeConvectionNodeProps(state)) : undefined;

  for (const [id, node] of state.flowNodes) {
    if (node.fluid.phase !== 'two-phase') { node.phaseTraffic = undefined; node.separation = undefined; continue; }
    // (A once-through boiler's tube has sections of its own)
    if (node.otsg) { node.phaseTraffic = undefined; continue; }
    // (What crosses the level of two regions is part of their state)
    if (node.layers) { node.phaseTraffic = undefined; node.separation = profileSeparation(nodeVoidProfile(node)); continue; }
    const n = now.get(id) ?? { ends: [], through: 0, steam: 0 };
    const r = rates?.get(id);
    // One temperature for the node means the heat its steam takes up over the
    // water boils water too: from rods standing out of it, from a fire, from
    // hot walls (cold ones, condensing it, take away as much). That
    // steam comes off the surface: it raises no bubbles below it, and is left
    // out here, with what reactions in the gas make or use up themselves.
    const overWater = (rods.get(id)?.dry ?? 0) + (r?.dGasHeat ?? 0) + (above?.get(id) ?? 0);
    let boiling = 0;
    // Steam lifts the water above the place where it is made, not below it
    const perKg = coolantOf(node).heatOfVaporization(node.fluid.temperature);
    let made: NonNullable<PhaseTraffic['made']> = [];
    if (r) {
      for (const w of rods.get(id)?.wet ?? []) made.push({ id: w.id, lo: w.lo, hi: w.hi, steam: w.heat / perKg });
      if (r.dFloorHeat) made.push({ id: 'floor', lo: 0, hi: 0, steam: r.dFloorHeat / perKg });
      const change = saturatedChange(node, r.dMass, r.dEnergy);
      const surface = overWater + dilutionHeat(node, r, change);
      boiling = change.steam - n.steam - (r.dGasSteam ?? 0)
        - (surface !== 0 ? surface / perKg : 0);
    }
    const old = node.phaseTraffic;
    let traffic: PhaseTraffic;
    if (!old) {
      traffic = { ends: n.ends, boiling, made };
    } else {
      const H = node.height ?? Math.cbrt(node.volume);
      const u = driftSpeed(driftScales(node), nodeGasVolume(node) / node.volume);
      const f = H > 0 ? 1 - Math.exp(-dt * (u / H + n.through / node.fluid.mass)) : 1;
      const was = new Map(old.ends.map(e => [e.id, e]));
      const wasMade = new Map((old.made ?? []).map(m => [m.id, m]));
      // What has stopped fades out over the same time
      const still = new Set(made.map(m => m.id));
      for (const m of wasMade.values()) if (!still.has(m.id) && f < 1) made.push({ ...m, steam: 0 });
      made = made.map(m => {
        const o = wasMade.get(m.id)?.steam ?? 0;
        return { ...m, steam: o + f * (m.steam - o) };
      });
      traffic = {
        ends: n.ends.map(e => {
          const o = was.get(e.id);
          const follow = (a: number, b: number): number => a + f * (b - a);
          return {
            ...e, liquid: follow(o?.liquid ?? 0, e.liquid), steam: follow(o?.steam ?? 0, e.steam), gas: follow(o?.gas ?? 0, e.gas),
          };
        }),
        boiling: old.boiling + f * (boiling - old.boiling),
        made,
      };
    }
    for (const e of traffic.ends) {
      if (!Number.isFinite(e.liquid + e.steam + e.gas)) {
        throw new Error(`[PhaseTraffic] ${id}: ${e.id} carries ${e.liquid} kg/s water, ${e.steam} kg/s steam, ${e.gas} mol/s gas.`);
      }
    }
    for (const m of made) {
      if (!Number.isFinite(m.steam + m.lo + m.hi)) throw new Error(`[PhaseTraffic] ${id}: ${m.id} makes ${m.steam} kg/s of steam between ${m.lo} and ${m.hi} m.`);
    }
    if (!Number.isFinite(traffic.boiling)) throw new Error(`[PhaseTraffic] ${id}: boiling at ${traffic.boiling} kg/s.`);
    node.phaseTraffic = traffic;
    node.separation = profileSeparation(nodeVoidProfile(node));
  }
}
