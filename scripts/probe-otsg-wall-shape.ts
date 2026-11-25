/**
 * How good is the closure's assumed SHAPE for a subcooled section?
 *
 *   npx tsx scripts/probe-otsg-wall-shape.ts <preset.json> <snap.json> [tubeId]
 *
 * The closure carries two moments of the economizer (m1, U1) and turns them
 * into a volume by ASSUMING a shape: mass uniform per unit energy, running
 * from a cold end up to saturation. This probe tests that assumption against
 * the tube's own metal, by putting the water at the local metal temperature
 * in every zone (the infinite-hA limit) and reading off the mass
 * distribution that implies.
 *
 * Three readings of the same region's mean specific volume come out:
 *   - over the metal's own distribution (the best estimate available here);
 *   - v at the region's mass-mean energy (what the closure does today);
 *   - the u-average over a uniform-in-u span (what a convexity correction
 *     does if it trusts the assumed shape).
 *
 * CAUTION on the infinite-hA limit: it is only a good estimate where the
 * water is strongly coupled to its metal, which is the FLOODED case (a nearly
 * stagnant tube whose metal has equilibrated with it). At the design point
 * the feed enters well below the feed-end metal and lags it, so this probe
 * overstates the cold end there - compare against uFeed before trusting it.
 */
import * as fs from 'fs';
import { buildSimFromFile } from './lib/sim-harness';
import { deserializeSimulationState } from '../src/simulation/serialization';
import {
  saturationAtP, subcooledLiquidV, marchLiquidStreams, economizerOverlaps, fitLiquidShape,
} from '../src/simulation/otsg';
import { saturatedLiquidEnergy } from '../src/simulation/water-properties';
import { otsgWallPin, classifyOtsgFlows, tubeWaterState } from '../src/simulation/operators/otsg-operator';

const [presetPath, snapPath, tubeArg] = process.argv.slice(2);
if (!presetPath || !snapPath) {
  console.error('usage: probe-otsg-wall-shape.ts <preset.json> <snap.json> [tubeId]');
  process.exit(2);
}
const sim = buildSimFromFile(presetPath);
sim.state = deserializeSimulationState(JSON.parse(fs.readFileSync(snapPath, 'utf-8')));

const ids = tubeArg ? [tubeArg]
  : [...sim.state.flowNodes.entries()].filter(([, n]) => (n as any).otsg).map(([id]) => id);

for (const id of ids) {
  const node = sim.state.flowNodes.get(id)!;
  const cfg: any = (node as any).otsg;
  const water = tubeWaterState(node);
  const flows = classifyOtsgFlows(sim.state, id, node, node.fluid.pressure);
  const pin = otsgWallPin(sim.state, node, flows);
  const Tw = pin.zoneTemps, V = node.volume, dV = V / Tw.length;
  const P = node.fluid.pressure;
  const sat = saturationAtP(P);

  console.log(`\n=== ${id} at t=${sim.state.time.toFixed(3)} s, published ${(P / 1e5).toFixed(1)} bar ===`);
  console.log(`  metal ${Tw[0].toFixed(0)} -> ${Tw[Tw.length - 1].toFixed(0)} K over ${Tw.length} zones, ` +
    `T_sat = ${sat.T.toFixed(0)} K;  feed ${(flows.uFeed / 1e3).toFixed(0)} kJ/kg ` +
    `(metal at the feed end would put it at ${(saturatedLiquidEnergy(Tw[0]) / 1e3).toFixed(0)})`);

  let m = 0, U = 0, Vsub = 0;
  const us: number[] = [];
  for (const T of Tw) {
    if (T >= sat.T) continue;
    const u = saturatedLiquidEnergy(T);
    us.push(u);
    const mi = dV / subcooledLiquidV(u, P);
    m += mi; U += mi * u; Vsub += dV;
  }
  if (us.length < 2) { console.log('  the metal is above saturation nearly everywhere - no subcooled region to test'); continue; }
  const uBar = U / m, uLo = us[0], uHi = us[us.length - 1];
  console.log(`  metal-implied subcooled region: ${m.toFixed(0)} kg in ${Vsub.toFixed(3)} m3, ` +
    `span ${(uLo / 1e3).toFixed(0)} -> ${(uHi / 1e3).toFixed(0)} kJ/kg (midpoint ${((uLo + uHi) / 2e3).toFixed(0)})`);
  console.log(`  its MASS-mean energy is ${(uBar / 1e3).toFixed(0)} kJ/kg; a uniform-in-u profile with ` +
    `that mean and top needs a cold end of ${((2 * uBar - uHi) / 1e3).toFixed(0)} kJ/kg`);
  console.log(`  (ledger for comparison: m1=${cfg.m1.toFixed(0)} kg at ` +
    `${(cfg.U1 / cfg.m1 / 1e3).toFixed(0)} kJ/kg)`);

  // What the CLOSURE now makes of the same region: its own march over this
  // metal, fitted to the metal-implied mass-mean (fitLiquidShape). This is the
  // row the economizer-profile work has to land, and the one the closure's own
  // section-1 volume is built from.
  const L1 = Vsub / V;
  const trace = { s: [] as number[], T: [] as number[] };
  marchLiquidStreams(Tw, economizerOverlaps(Tw.length, L1), pin.hA1Full,
    pin.liquidNozzles ?? [], sat.T, sat.T, P, trace);
  const fit = fitLiquidShape(trace.T, trace.s, uBar, sat.u_f, P);

  const vTrue = Vsub / m;
  const rows: [string, number][] = [
    ["the metal's own distribution", vTrue],
    ["v at the mass-mean energy (the closure's predecessor)", subcooledLiquidV(uBar, P)],
    ["the marched profile, fitted to that mean (the closure now)", fit.vRatio * subcooledLiquidV(uBar, P)],
  ];
  console.log(`\n  mean specific volume of that region, three ways:`);
  for (const [what, v] of rows) {
    console.log(`    ${(v * 1e6).toFixed(2).padStart(9)} mL/kg  ${((100 * (v / vTrue - 1)).toFixed(2) + '%').padStart(8)}  ${what}`);
  }
  console.log(`  the fitted profile runs ${(fit.uCold / 1e3).toFixed(0)} -> ${(fit.uHot / 1e3).toFixed(0)} kJ/kg ` +
    `over ${fit.s.length} stations, vRatio ${fit.vRatio.toFixed(5)}`);
}
