import type { FlowConnection, FlowNode } from '../types';
import { drawAtEnd, zoneDrawEnthalpy } from './connection-hydraulics';
import { solveMixtureState } from '../mixture-properties';
import { ALL_GAS_SPECIES, totalMass } from '../gas-properties';

export interface Leaving { conn: FlowConnection; fromEnd: boolean; w: number }

export const turnover = (node: FlowNode, out: number, dt: number): number =>
  dt * out / (node.fluid.mass + (node.fluid.ncg ? totalMass(node.fluid.ncg) : 0));

export function drawEnthalpy(node: FlowNode, l: Leaving): number {
  const d = drawAtEnd(node, l.conn, l.fromEnd, l.w);
  return (d.wLiquid > 0 ? d.wLiquid * zoneDrawEnthalpy(node, 'liquid', d) : 0)
    + (d.wMixture > 0 ? d.wMixture * zoneDrawEnthalpy(node, 'mixture', d) : 0)
    + (d.wVapor > 0 ? d.wVapor * zoneDrawEnthalpy(node, 'vapor', d) : 0);
}

export function withInventory(node: FlowNode, m: number, U: number, ncg = node.fluid.ncg): FlowNode {
  const s = solveMixtureState(m, U, node.volume, ncg, node.fluid.temperature);
  return { ...node, fluid: { ...node.fluid, ncg, mass: m, internalEnergy: U, temperature: s.temperature,
    pressure: s.pressure, quality: s.quality, phase: s.phase, gasVolume: s.gasVolume, iceFraction: s.iceFraction } };
}

/** Backward-Euler end state of a node flushed several times over in a step. */
export function flushedState(node: FlowNode, dt: number, dM: number, power: number, leaving: Leaving[],
  dNcg?: Record<string, number>): FlowNode {
  const m1 = node.fluid.mass + dt * dM;
  let ncg = node.fluid.ncg;
  if (ncg && dNcg) {
    const W = leaving.reduce((a, l) => a + l.w, 0), k = turnover(node, W, dt);
    const n1: any = { ...ncg };
    for (const s of ALL_GAS_SPECIES) n1[s] = (ncg[s] * (1 + k) + dt * (dNcg[s] ?? 0)) / (1 + k);
    ncg = n1;
  }
  const at = (U: number): { n: FlowNode; r: number } => {
    const n = withInventory(node, m1, U, ncg);
    let out = 0;
    for (const l of leaving) out += l.w * drawEnthalpy(n, l);
    return { n, r: U - node.fluid.internalEnergy - dt * (power - out) };
  };
  let Ua = node.fluid.internalEnergy * m1 / node.fluid.mass, a = at(Ua);
  const k = turnover(node, leaving.reduce((s, l) => s + l.w, 0), dt);
  let Ub = Ua - a.r / (1 + k), b = at(Ub);
  for (let i = 0; i < 30; i++) {
    if (Math.abs(b.r) <= 1e-4 * Math.abs(Ub)) return b.n;
    const Uc = Ub - b.r * (Ub - Ua) / (b.r - a.r);
    Ua = Ub; a = b; Ub = Uc; b = at(Ub);
  }
  throw new Error(`[FlushedNode] ${node.id}: no end-of-step state found (turnover ${k}, residual ${b.r} J of ${Ub} J)`);
}
