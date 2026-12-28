/**
 * Does the partition's superheat pin have ONE answer at a frozen state?
 *
 * The closure solves the tube's pressure with the superheat offset du3 held,
 * then re-reads du3 from a steam march over the metal the section covers.
 * This walks that map du3 -> du3' at one saved state: a fixed point is where
 * they agree, and a slope steeper than -1 there (or above +1) means repeated
 * substitution cannot settle on it.
 *
 * Usage: npx tsx scripts/probe-otsg-pin-map.ts <preset.json> <snapshot> [tube]
 */
import * as fs from 'fs';
import { deserializeSimulationState } from '../src/simulation/serialization';
import { buildSimFromFile } from './lib/sim-harness';
import { evaluateOtsgSections, otsgWallPin, tubeWaterState } from '../src/simulation/operators/otsg-operator';
import {
  otsgPartitionAtP, marchSteamStreams, superheatOverlaps, pinSteamNozzles, isobarAt,
} from '../src/simulation/otsg';

const [preset, snap, tube = 'hx-1-tube'] = process.argv.slice(2);
buildSimFromFile(preset);
const state = deserializeSimulationState(JSON.parse(fs.readFileSync(snap, 'utf8')));
const node = state.flowNodes.get(tube)!;
const { ev, flows } = evaluateOtsgSections(state, tube, node, { exact: true });
const pin = otsgWallPin(state, node, flows);
const cfg = node.otsg!, water = tubeWaterState(node);
const vRatio1 = ev.liquidProfile?.vRatio ?? 1;
const iso = ev.steamIsobar!;
console.log(`P=${(ev.P / 1e5).toFixed(3)} m=${node.fluid.mass.toFixed(1)} L=${ev.sections.map(s => s.lengthFrac.toFixed(4))} ` +
  `du3=${((ev.u3 - ev.sat.u_g) / 1e3).toFixed(1)}kJ/kg W=${pin.WSteam.toFixed(2)} hA3=${(pin.hA3Full / 1e6).toFixed(2)}MW/K`);
console.log('metal from the steam end down:', [...pin.zoneTemps].reverse().slice(0, 14).map(T => (T - 273.15).toFixed(1)).join(' '), ' Tsat', (ev.sat.T - 273.15).toFixed(1));
const solve = (du3: number) => {
  const at = (P: number) => otsgPartitionAtP(P, {
    massTotal: node.fluid.mass, UTotal: water.energy,
    slug: { m1: cfg.m1, U1: cfg.U1, uFRef: cfg.uFRef }, du3, vRatio1 });
  let lo = 0.8 * ev.P, hi = 1.2 * ev.P;
  for (let i = 0; i < 45; i++) { const P = 0.5 * (lo + hi); if (at(P).Vsum > node.volume) lo = P; else hi = P; }
  const P = 0.5 * (lo + hi);
  return { P, r: at(P) };
};
console.log('du3 in    P(bar)    m2      m3      L3      TMean   du3 out   slope');
let prev: { x: number; y: number } | undefined;
for (let x = 100e3; x <= 900e3; x += 25e3) {
  const { P, r } = solve(x);
  const L3 = r.m3 * r.v3 / node.volume;
  const { TMean } = marchSteamStreams(iso, ev.sat, pin.zoneTemps,
    superheatOverlaps(pin.zoneTemps.length, L3), pin.hA3Full, pinSteamNozzles(pin));
  const y = TMean > ev.sat.T ? isobarAt(iso, 'u', TMean) - ev.sat.u_g : 0;
  const mark = prev && (prev.y - prev.x) * (y - x) <= 0 ? '  <== fixed point crossed' : '';
  console.log([x / 1e3, P / 1e5, r.m2, r.m3, L3, TMean - 273.15, y / 1e3].map((v, i) => v.toFixed(i === 4 ? 4 : i === 1 ? 3 : 1).padStart(8)).join(' ') +
    (prev ? ((y - prev.y) / (x - prev.x)).toFixed(2).padStart(8) : '') + mark);
  prev = { x, y };
}
