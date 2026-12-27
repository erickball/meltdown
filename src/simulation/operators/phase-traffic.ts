/**
 * What crosses each node's boundary, phase by phase and height by height: the
 * input to the void profile (phase-profile.ts). Brought up to date once per
 * accepted step from the flows, the draws and the rates of that step.
 */
import type { FlowNode, PhaseTraffic, SimulationState } from '../types';
import { drawAtEnd, zoneWaterShare } from './connection-hydraulics';
import { dryRodHeat } from './rising-gas';
import { driftScales, driftSpeed, profileSeparation, nodeVoidProfile } from './phase-profile';
import { nodeGasVolume } from '../mixture-properties';
import { averageMolecularWeight, mixtureCv, totalMoles } from '../gas-properties';
import {
  saturatedLiquidDensity, saturatedVaporDensity, saturatedLiquidEnergy, saturatedVaporEnergy, latentHeat,
} from '../water-properties';

type NodeRates = Map<string, { dMass: number; dEnergy: number }>;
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
  const f = node.fluid, T = f.temperature, dT = 0.1;
  const vf = 1 / saturatedLiquidDensity(T), vg = 1 / saturatedVaporDensity(T);
  const uf = saturatedLiquidEnergy(T), ug = saturatedVaporEnergy(T);
  // Downwards, so the critical point is never stepped over
  const slope = (now: number, before: number): number => (now - before) / dT;
  const mg = f.mass * f.quality, mf = f.mass - mg;
  const Cv = mf * slope(vf, 1 / saturatedLiquidDensity(T - dT)) + mg * slope(vg, 1 / saturatedVaporDensity(T - dT));
  const Cu = mf * slope(uf, saturatedLiquidEnergy(T - dT)) + mg * slope(ug, saturatedVaporEnergy(T - dT))
    + (f.ncg ? totalMoles(f.ncg) * mixtureCv(f.ncg, T) : 0);
  // (v_g - v_f) x + Cv t = -v_f dM;  (u_g - u_f) x + Cu t = dU - u_f dM
  const det = (vg - vf) * Cu - (ug - uf) * Cv;
  return (-vf * dMass * Cu - (dEnergy - uf * dMass) * Cv) / det;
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
    for (const isFrom of [true, false]) {
      const node = isFrom ? from : to;
      if (node.fluid.phase !== 'two-phase') continue;
      const sign = isFrom === forward ? -1 : 1;
      const [lo, hi] = isFrom
        ? span(node, c.fromElevation, c.fromOpeningHeight, c.hydraulicDiameter)
        : span(node, c.toElevation, c.toOpeningHeight, c.hydraulicDiameter);
      const n = at(node.id);
      n.ends.push({ id: isFrom ? `${c.id}<` : `${c.id}>`, lo, hi, liquid: sign * liquid, steam: sign * steam, gas: sign * gas });
      n.steam += sign * steam;
      if (sign > 0) n.through += w;
    }
  }

  updateSwirl(state, dt);
  const dryHeat = dryRodHeat(state);

  for (const [id, node] of state.flowNodes) {
    if (node.fluid.phase !== 'two-phase') { node.phaseTraffic = undefined; node.separation = undefined; continue; }
    // (A once-through boiler's tube has sections of its own)
    if (node.otsg) { node.phaseTraffic = undefined; continue; }
    const n = now.get(id) ?? { ends: [], through: 0, steam: 0 };
    const r = rates?.get(id);
    // One temperature for the node means the heat its steam takes up over the
    // water boils water too. That steam comes off the surface: it raises no
    // bubbles below it, and is left out here.
    const overWater = dryHeat.get(id);
    const offSurface = overWater ? overWater / latentHeat(node.fluid.temperature) : 0;
    const boiling = r ? steamGrowth(node, r.dMass, r.dEnergy) - n.steam - offSurface : 0;
    const old = node.phaseTraffic;
    let traffic: PhaseTraffic;
    if (!old) {
      traffic = { ends: n.ends, boiling };
    } else {
      const H = node.height ?? Math.cbrt(node.volume);
      const u = driftSpeed(driftScales(node), nodeGasVolume(node) / node.volume);
      const f = H > 0 ? 1 - Math.exp(-dt * (u / H + n.through / node.fluid.mass)) : 1;
      const was = new Map(old.ends.map(e => [e.id, e]));
      traffic = {
        ends: n.ends.map(e => {
          const o = was.get(e.id);
          const follow = (a: number, b: number): number => a + f * (b - a);
          return {
            ...e, liquid: follow(o?.liquid ?? 0, e.liquid), steam: follow(o?.steam ?? 0, e.steam), gas: follow(o?.gas ?? 0, e.gas),
          };
        }),
        boiling: old.boiling + f * (boiling - old.boiling),
      };
    }
    for (const e of traffic.ends) {
      if (!Number.isFinite(e.liquid + e.steam + e.gas)) {
        throw new Error(`[PhaseTraffic] ${id}: ${e.id} carries ${e.liquid} kg/s water, ${e.steam} kg/s steam, ${e.gas} mol/s gas.`);
      }
    }
    if (!Number.isFinite(traffic.boiling)) throw new Error(`[PhaseTraffic] ${id}: boiling at ${traffic.boiling} kg/s.`);
    node.phaseTraffic = traffic;
    node.separation = profileSeparation(nodeVoidProfile(node));
  }
}
