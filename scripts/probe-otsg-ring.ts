/**
 * What a ringing moving-boundary boiler is doing, finely enough to see it.
 *
 * One line per <every> seconds for each tube of a bundle: pressure, section
 * masses and lengths, duties, metal zones, feed and steam flow, and the outlet
 * temperature. `x` marks an exact partition solve, `~` one riding the tangent.
 *
 * Usage: npx tsx scripts/probe-otsg-ring.ts <preset.json> <snapshot> <seconds> [every]
 * Env:   TUBES=hx-1-tube,hx-1-tube-b2   MAXDT=0.5
 */
import * as fs from 'fs';
import { buildSimFromFile } from './lib/sim-harness';
import { deserializeSimulationState } from '../src/simulation/serialization';
import {
  evaluateOtsgSections, otsgWaterSideDuties, otsgZoneTemps, otsgSteamFilmConductance,
  otsgLiquidFilmConductance, otsgBoilingFilm,
} from '../src/simulation/operators/otsg-operator';

const [preset, snap, secArg, everyArg] = process.argv.slice(2);
const every = parseFloat(everyArg ?? '0.5');
const TUBES = (process.env.TUBES ?? 'hx-1-tube,hx-1-tube-b2').split(',');
const out = console.log.bind(console);
const sim = buildSimFromFile(preset, process.env.MAXDT ? { maxDt: parseFloat(process.env.MAXDT) } : undefined);
sim.state = deserializeSimulationState(JSON.parse(fs.readFileSync(snap, 'utf8')));
const end = sim.state.time + parseFloat(secArg);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const s = sim.solver as any;
const wall0 = Date.now();
while (sim.state.time < end - 1e-9 && Date.now() - wall0 < parseFloat(process.env.WALL ?? '1e9') * 1000) {
  sim.state = sim.solver.advance(sim.state, every).state;
  for (const id of TUBES) {
    const node = structuredClone(sim.state.flowNodes.get(id)!);
    const { ev, flows } = evaluateOtsgSections(sim.state, id, node, { exact: true });
    const zoneT = otsgZoneTemps(sim.state, node);
    const d = otsgWaterSideDuties(ev, flows, zoneT, node.otsg!.heatArea,
      otsgSteamFilmConductance(node, ev, flows.WSteamOut),
      otsgLiquidFilmConductance(node, ev, flows.WFeed), otsgBoilingFilm(node, ev, flows));
    const sec = ev.sections;
    out(`t=${sim.state.time.toFixed(2)} ${id.slice(-2)} P=${(ev.P / 1e5).toFixed(2)} m=${node.fluid.mass.toFixed(0)} ` +
      `m123=${sec.map(x => x.mass.toFixed(1)).join('/')} L=${sec.map(x => (100 * x.lengthFrac).toFixed(1)).join('/')} ` +
      `Q=${[d.Q1, d.Q2, d.Q3].map(q => (q / 1e6).toFixed(1)).join('/')} W=${flows.WFeed.toFixed(1)}/${flows.WSteamOut.toFixed(1)} ` +
      `Tout=${(ev.TSteamOut - 273.15).toFixed(1)} T3=${(sec[2].T - 273.15).toFixed(0)} Ts=${(ev.sat.T - 273.15).toFixed(1)} ` +
      `Tm=${zoneT.map(T => (T - 273.15).toFixed(0)).join('/')} ${ev.regime}`);
  }
}
out(`steps=${s.totalSteps} rejected=${s.rejectedSteps} wall=${((Date.now() - wall0) / 1000).toFixed(0)}s pin=${JSON.stringify((globalThis as any).__k)}`);
