/**
 * Steam or oxygen that hot metal (cladding, steel) uses up faster than the step can follow.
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
import { coolantOf } from '../coolant';
import type { SimulationState, FlowNode, StarvedOxidant } from '../types';
import type { StateRates } from '../rk45-solver';
import { thinSteamEnergy } from './connection-hydraulics';
import { bookCladdingReaction, claddingReaction, type MetalReaction, type OxidantUse } from './rate-operators';
import { bookSteelReaction, steelReactions } from './steel-oxidation';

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
  for (const user of pool.users) book(rates, state, user, oxidant, used * user.share, energy);
}

/** Put one user's `moles` mol/s of the oxidant on its books. */
function book(
  rates: StateRates, state: SimulationState, user: { id: string; face?: string }, oxidant: 'steam' | 'O2',
  moles: number, energy?: number,
): void {
  const steam = oxidant === 'steam' ? moles : 0, O2 = oxidant === 'O2' ? moles : 0;
  if (user.face === undefined) bookCladdingReaction(rates, state, user.id, steam, O2, energy);
  else bookSteelReaction(rates, state, state.convectionConnections.find(c => c.id === user.face)!, steam, O2, energy);
}

/** mol/s a surface uses with `n` mol in the node. */
function useAt(use: OxidantUse, n: number): number {
  return use.most > 0 && use.perMol > 0 ? n / (1 / use.perMol + n / use.most) : 0;
}

/**
 * How much the pool comes to hold in `dt`, mol, with `supply` mol/s coming in:
 * n = held + dt (supply - what n is used at). This is what tells hot metal from
 * cold. Either would take all of a trace, but cold steel lets what comes in
 * build up, and a pool that builds up is not a starved one.
 */
function comesToHold(uses: OxidantUse[], held: number, supply: number, dt: number): number {
  let n = 0;
  // Newton from below on a function that only flattens: it cannot overshoot
  for (let i = 0; i < 50; i++) {
    let over = n - held - dt * supply, slope = 1;
    for (const u of uses) {
      const use = useAt(u, n);
      if (!(u.most > 0 && u.perMol > 0)) continue;
      over += dt * use;
      slope += dt * (n > 0 ? (use / n) ** 2 / u.perMol : u.perMol);
    }
    const step = -over / slope;
    n += step;
    if (!(step > 1e-6 * n)) break;
  }
  return n;
}

/** Book the starved pools' reactions, once everything else in `rates` is in. */
export function feedStarvedMetal(state: SimulationState, rates: StateRates): void {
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
  const around = new Map<FlowNode, Array<MetalReaction & { id: string; face?: string }>>();
  const add = (r: MetalReaction, id: string, face?: string): void => {
    if (r.coolant.isBoundary) return;
    const list = around.get(r.coolant);
    if (list) list.push({ ...r, id, face }); else around.set(r.coolant, [{ ...r, id, face }]);
  };
  for (const id of state.thermalNodes.keys()) {
    const r = claddingReaction(state, id);
    if (r) add(r, id);
  }
  for (const { conn, reaction } of steelReactions(state)) add(reaction, conn.thermalNodeId, conn.id);
  let planned = 0;
  for (const [node, reactions] of around) {
    for (const oxidant of ['steam', 'O2'] as const) {
      if (oxidant === 'steam' && (node.fluid.phase !== 'vapor' || !coolantOf(node).oxidises)) continue;
      const held = oxidant === 'steam' ? node.fluid.mass / H2O_KG_PER_MOL : node.fluid.ncg?.O2 ?? 0;
      const all = reactions.map(r => r[oxidant]);
      // Most pools, and every cold one: not even a trace would go that fast
      let trace = 0, now = 0;
      for (const u of all) { if (u.most > 0) trace += u.perMol; now += u.rate; }
      if (!(trace * dt > 1)) continue;
      const F = gain(k0, node.id, oxidant);
      const supply = F + now;
      // Each reaction in proportion to what is there: exactly so where there
      // is little, and as it is at the fullest the pool gets where the oxide
      // has begun to hold it up
      const n = Math.max(held, comesToHold(all, held, supply, dt));
      if (!(n > 0)) continue;
      const uses = all.map(u => useAt(u, n) / n);
      const reacting = uses.reduce((a, b) => a + b, 0);
      if (!(reacting * dt > 1)) continue;
      const K = reacting + (supply < 0 && held > 0 ? -supply / held : 0);
      const pool: StarvedOxidant = {
        change: -F * Math.expm1(-K * dt) / (K * dt),
        users: reactions.map((r, i) => ({ id: r.id, face: r.face, share: uses[i] / reacting })).filter(u => u.share > 0),
      };
      (node.starvedOxidant ??= {})[oxidant] = pool;
      for (const r of reactions) {
        book(k0, state, r, oxidant, -r[oxidant].rate);
      }
      shareOut(k0, state, node, oxidant, pool);
      planned++;
    }
  }
  return planned;
}
