/**
 * Where does the economizer's COLD END sit, against the water that entered?
 *
 * Nothing in a once-through tube can be colder than the coldest water that
 * went into it, so the economizer profile's cold end against the feed is an
 * invariant - and it is the first place a bad economizer shows up.
 * OtsgLedgerCheckOperator watches it.
 *
 * This probe measures the margin directly, tick by tick, two ways:
 *   - the PROFILE's own cold end (ev.liquidProfile.uCold): the march over the
 *     tube's own metal, fitted to the ledger (fitLiquidShape);
 *   - 2 u1 - u_f, the cold end a uniform-in-energy shape implies, which is
 *     what the closure read out before the march supplied a shape.
 *
 * The second is why the check needed a persistence window, a running feed
 * minimum and a margin: it doubles every wobble in u1 and cannot hold a real
 * tube's cold-skewed distribution, so it grazes its limits in states that are
 * perfectly sound. Run this to see whether the first still does.
 *
 * Usage: npx tsx scripts/probe-otsg-cold-end.ts [seconds] [preset]
 * Env:   TUBE=hx-1-tube  (default: every bundle)  STEP=10
 */
import * as path from 'path';
import { fileURLToPath } from 'url';
import { buildSimFromFile } from './lib/sim-harness';
import { evaluateOtsgSections } from '../src/simulation/operators/otsg-operator';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const seconds = parseFloat(process.argv[2] || '300');
const preset = process.argv[3] || path.join(HERE, '..', 'src', 'presets', 'xe100.json');
const ONLY = process.env.TUBE;
const STEP = parseFloat(process.env.STEP || '10');

const sim = buildSimFromFile(preset);
const dt = 0.1;

interface Worst { t: number; margin: number; uCold: number; uFeed: number }
const worstProfile = new Map<string, Worst>();
const worstUniform = new Map<string, Worst>();
const worstFloor = new Map<string, Worst>();      // profile, against the COLDEST feed so far
const belowProfile = new Map<string, number>();   // s of sim time under the feed
const belowUniform = new Map<string, number>();
const belowFloor = new Map<string, number>();
const feedFloor = new Map<string, number>();

let nextPrint = 0;
console.log(`     t(s)  tube            P(bar)   feed   profile cold end   uniform 2u1-u_f   m1(kg)`);
for (let i = 0; i < Math.round(seconds / dt); i++) {
  sim.state = sim.solver.advance(sim.state, dt).state;
  sim.state.pendingEvents = [];
  const show = sim.state.time >= nextPrint;
  if (show) nextPrint += STEP;
  for (const [id, node] of sim.state.flowNodes) {
    if (!node.otsg || !(node.fluid.mass > 0)) continue;
    if (ONLY && id !== ONLY) continue;
    const { ev, flows } = evaluateOtsgSections(sim.state, id, node);
    if (!(ev.sections[0].mass > 0)) continue;
    const u1 = ev.sections[0].hBar - ev.P * ev.sections[0].vBar;
    const uUniform = 2 * u1 - ev.sat.u_f;
    const uCold = ev.liquidProfile ? ev.liquidProfile.uCold : NaN;
    const uFeed = flows.uFeed;
    if (!Number.isFinite(uFeed)) continue;
    const floor = Math.min(feedFloor.get(id) ?? Infinity, uFeed);
    feedFloor.set(id, floor);
    for (const [what, u, ref, worst, below] of [
      ['profile', uCold, uFeed, worstProfile, belowProfile] as const,
      ['uniform', uUniform, uFeed, worstUniform, belowUniform] as const,
      ['floor', uCold, floor, worstFloor, belowFloor] as const,
    ]) {
      if (!Number.isFinite(u)) continue;
      const margin = u - ref;
      const w = worst.get(id);
      if (!w || margin < w.margin) worst.set(id, { t: sim.state.time, margin, uCold: u, uFeed: ref });
      if (margin < 0) below.set(id, (below.get(id) ?? 0) + dt);
      void what;
    }
    if (show) {
      console.log(`  ${sim.state.time.toFixed(1).padStart(7)}  ${id.padEnd(15)} ` +
        `${(ev.P / 1e5).toFixed(1).padStart(6)} ${(uFeed / 1e3).toFixed(0).padStart(6)} ` +
        `${(uCold / 1e3).toFixed(0).padStart(10)} (${((uCold - uFeed) / 1e3).toFixed(0).padStart(6)}) ` +
        `${(uUniform / 1e3).toFixed(0).padStart(11)} (${((uUniform - uFeed) / 1e3).toFixed(0).padStart(6)}) ` +
        `${ev.sections[0].mass.toFixed(0).padStart(8)}`);
    }
  }
}

console.log(`\nworst margin over ${seconds} s (cold end minus the feed that entered), and how long under it:`);
for (const id of new Set([...worstProfile.keys(), ...worstUniform.keys()])) {
  const p = worstProfile.get(id), u = worstUniform.get(id);
  console.log(`  ${id}`);
  if (p) console.log(`    profile:  ${(p.margin / 1e3).toFixed(1).padStart(8)} kJ/kg at t=${p.t.toFixed(1)} s ` +
    `(cold end ${(p.uCold / 1e3).toFixed(0)}, feed ${(p.uFeed / 1e3).toFixed(0)});  ` +
    `${(belowProfile.get(id) ?? 0).toFixed(1)} s under the feed`);
  if (u) console.log(`    uniform:  ${(u.margin / 1e3).toFixed(1).padStart(8)} kJ/kg at t=${u.t.toFixed(1)} s ` +
    `(cold end ${(u.uCold / 1e3).toFixed(0)}, feed ${(u.uFeed / 1e3).toFixed(0)});  ` +
    `${(belowUniform.get(id) ?? 0).toFixed(1)} s under the feed`);
  const f = worstFloor.get(id);
  if (f) console.log(`    profile vs the COLDEST feed so far: ${(f.margin / 1e3).toFixed(1).padStart(8)} kJ/kg ` +
    `at t=${f.t.toFixed(1)} s (cold end ${(f.uCold / 1e3).toFixed(0)}, floor ${(f.uFeed / 1e3).toFixed(0)});  ` +
    `${(belowFloor.get(id) ?? 0).toFixed(1)} s under it`);
}
