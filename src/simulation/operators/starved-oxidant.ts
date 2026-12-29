/**
 * Steam or oxygen that hot cladding uses up faster than the step can follow.
 *
 * Above ~1200 K the metal takes every oxidant molecule that reaches it. What
 * is left standing in a dried-out core lasts ~10 ms, and is what trickles in
 * times that. The explicit stages could not take a longer step than a few of
 * those: the core's 1e-9 kg of steam went negative, the step was refused, and
 * a melting core was run in 40 ms steps by a film of steam that has no effect
 * on anything. The amount that burns does not depend on it either - it is
 * what is supplied.
 *
 * Where the reactions would use up a pool within the step, the pool is
 * followed exactly instead. Holding n moles, fed S mol/s and reacting (and
 * leaving) in proportion to what is there,
 *
 *   n' = S - K n     so over the step  n gains  F dt phi1(-K dt),
 *
 * F being n' at its start. The stages are given that gain, and the reactions
 * get whatever else each stage's supply brings. As dt goes to nothing this is
 * the live rate; at dt >> 1/K everything supplied reacts.
 *
 * It is taken only where K dt > 1, below which the stages are the better
 * integrator (the same boundary as stiff-convection.ts), and for steam only
 * where the node has no water left to boil: a pool renews its steam.
 */
import type { SimulationState, FlowNode, StarvedOxidant } from '../types';
import type { StateRates } from '../rk45-solver';
import { thinSteamEnergy } from './connection-hydraulics';
import { bookCladdingReaction, claddingReaction, type CladdingReaction } from './rate-operators';

const H2O_KG_PER_MOL = 0.018015;

/** What the pool gains at these rates, mol/s. */
function gain(rates: StateRates, id: string, oxidant: 'steam' | 'O2'): number {
  const r = rates.flowNodes.get(id);
  return r === undefined ? 0 : oxidant === 'steam' ? r.dMass / H2O_KG_PER_MOL : r.dNcg?.O2 ?? 0;
}

/** Give a starved pool's users what `rates` supplies beyond its planned gain. */
function shareOut(rates: StateRates, state: SimulationState, node: FlowNode, oxidant: 'steam' | 'O2', pool: StarvedOxidant): void {
  // (Where more leaves than comes in, nothing is left to react)
  const used = Math.max(0, gain(rates, node.id, oxidant) - pool.change);
  // What burns has just come in and mixed. The pool's own energy per kg will
  // not do for it: of a pool of 1e-20 kg that is the rounding of the gas's.
  const energy = thinSteamEnergy(node.fluid.temperature);
  for (const { id, share } of pool.users) {
    if (oxidant === 'steam') bookCladdingReaction(rates, state, id, used * share / 2, 0, energy);
    else bookCladdingReaction(rates, state, id, 0, used * share);
  }
}

/** Book the starved pools' reactions, once everything else in `rates` is in. */
export function feedStarvedCladding(state: SimulationState, rates: StateRates): void {
  for (const node of state.flowNodes.values()) {
    const plan = node.starvedOxidant;
    if (plan?.steam) shareOut(rates, state, node, 'steam', plan.steam);
    if (plan?.O2) shareOut(rates, state, node, 'O2', plan.O2);
  }
}

export function clearStarvedOxidant(state: SimulationState): void {
  for (const node of state.flowNodes.values()) node.starvedOxidant = undefined;
}

/**
 * After the first stage, whose rates `k0` has every reaction live: find the
 * pools a step of `dt` uses up, plan them for the other stages, and put k0 on
 * the same plan. Returns how many.
 */
export function planStarvedOxidant(state: SimulationState, k0: StateRates, dt: number): number {
  const around = new Map<FlowNode, Array<CladdingReaction & { id: string }>>();
  for (const id of state.thermalNodes.keys()) {
    const r = claddingReaction(state, id);
    if (!r || r.coolant.isBoundary) continue;
    const list = around.get(r.coolant);
    if (list) list.push({ ...r, id }); else around.set(r.coolant, [{ ...r, id }]);
  }
  let planned = 0;
  for (const [node, reactions] of around) {
    for (const oxidant of ['steam', 'O2'] as const) {
      if (oxidant === 'steam' && node.fluid.phase !== 'vapor') continue;
      const perZr = oxidant === 'steam' ? 2 : 1;
      const held = oxidant === 'steam' ? node.fluid.mass / H2O_KG_PER_MOL : node.fluid.ncg?.O2 ?? 0;
      // Each reaction in proportion to what is there: exactly so where there
      // is little, and where there is enough to be held up by the oxide too
      // slow to matter here
      const uses = reactions.map(r => {
        const now = oxidant === 'steam' ? r.steam : r.air;
        return perZr * (held > 0 ? now / held : oxidant === 'steam' ? r.steamPerMol : r.airPerMol);
      });
      const reacting = uses.reduce((a, b) => a + b, 0);
      if (!(reacting * dt > 1)) continue;
      const F = gain(k0, node.id, oxidant);
      const supply = F + reacting * Math.max(0, held);
      const K = reacting + (supply < 0 && held > 0 ? -supply / held : 0);
      const pool: StarvedOxidant = {
        change: -F * Math.expm1(-K * dt) / (K * dt),
        users: reactions.map((r, i) => ({ id: r.id, share: uses[i] / reacting })),
      };
      (node.starvedOxidant ??= {})[oxidant] = pool;
      for (const r of reactions) {
        if (oxidant === 'steam') bookCladdingReaction(k0, state, r.id, -r.steam, 0);
        else bookCladdingReaction(k0, state, r.id, 0, -r.air);
      }
      shareOut(k0, state, node, oxidant, pool);
      planned++;
    }
  }
  return planned;
}
