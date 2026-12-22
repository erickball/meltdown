/**
 * The Xe-100's secondary side, end to end: main steam, the three turbine
 * bleeds, the heaters and deaerator, the feed pumps, and what the plant makes
 * from it. One line per interval, plus the wall time it took.
 *
 * Usage: npx tsx scripts/probe-xe100-feedtrain.ts <preset.json> <seconds> [every] [trip]
 *   trip   'fwp' trips feed pump 2 at half time; 'turbine' shuts the governor
 *   FROM=<snap.json>  start from a saved state; SAVE=<snap.json> writes one at the end
 */
import * as fs from 'fs';
import { serializeSimulationState, deserializeSimulationState } from '../src/simulation/serialization';
import { buildSimFromFile } from './lib/sim-harness';
import { getTurbineCondenserState } from '../src/simulation';

const [preset, secArg, everyArg, trip] = process.argv.slice(2);
const seconds = parseFloat(secArg ?? '200');
const every = parseFloat(everyArg ?? '20');
const log = console.log;
console.log = () => {};
const sim = buildSimFromFile(preset);
if (process.env.FROM) sim.state = deserializeSimulationState(JSON.parse(fs.readFileSync(process.env.FROM, 'utf8')));

const node = (id: string) => {
  const n = sim.state.flowNodes.get(id);
  if (!n) throw new Error(`no flow node '${id}'; have ${[...sim.state.flowNodes.keys()].join(' ')}`);
  return n;
};
const flow = (id: string) => {
  const c = sim.state.flowConnections.find(c => c.id === id);
  if (!c) throw new Error(`no connection '${id}'; have ${sim.state.flowConnections.map(c => c.id).join(' ')}`);
  return c.massFlowRate;
};
/** Net flow into a node from everywhere. */
const net = (id: string) => sim.state.flowConnections.reduce((w, c) =>
  w + (c.toNodeId === id ? c.massFlowRate : 0) - (c.fromNodeId === id ? c.massFlowRate : 0), 0);
const P = (id: string) => node(id).fluid.pressure / 1e5;
const T = (id: string) => node(id).fluid.temperature - 273.15;
const mass = (id: string) => node(id).fluid.mass;
const pos = (id: string) => sim.state.components.valves.get(id)!.position;

if (process.env.LIST) { log(sim.state.flowConnections.map(c => `${c.id}: ${c.fromNodeId} -> ${c.toNodeId}`).join('\n')); }
const wall = performance.now();
const start = sim.state.time;
let next = start, tripped = false;
while (sim.state.time < start + seconds) {
  sim.state = sim.solver.advance(sim.state, 0.5).state;
  for (const e of sim.state.pendingEvents ?? []) log(`  t=${sim.state.time.toFixed(1)} EVENT ${e.message}`);
  sim.state.pendingEvents = [];
  if (trip && !tripped && sim.state.time >= start + seconds / 2) {
    tripped = true;
    log(`  --- ${trip} trip ---`);
    if (trip === 'fwp') sim.state.components.pumps.get('fw-pump-2')!.running = false;
    else {
      const c = sim.state.components.controllers.get('ctl-msp-1')!;
      c.mode = 'manual'; c.manualOutput = 0;
    }
  }
  if (sim.state.time < next) continue;
  next += every;
  const f = (x: number, d = 1) => x.toFixed(d);
  const s = sim.state;
  const da = s.flowNodes.has('deaerator-1');
  log(`t=${f(s.time, 0)} wall=${f((performance.now() - wall) / 1000, 0)}s rx=${f(s.neutronics.power / 1e6)}MW ` +
    `gen=${f(getTurbineCondenserState().turbinePower / 1e6)} P=${f(P('hx-1-tube'))} Tms=${f(T('pipe-ms-1'))} ` +
    `gov=${f(node('turbine-1').governorValve ?? NaN, 3)} feed=${f(flow('flow-val-fwiv-1-hx-1') + flow('flow-val-fwiv-2-hx-1'))} Tfeed=${f(T('fwh-1-tube'))} ` +
    `HPsh=${f(P('fwh-1-shell'))}bar/${f(mass('fwh-1-shell'), 0)}kg v=${f(pos('val-bleed-1'), 2)}/${f(pos('val-fwhdr-1'), 2)} cond=${f(P('condenser-1'), 3)}bar/${f(node('condenser-1').fluid.mass / 1e3)}t` +
    (da ? `\n     DA=${f(P('deaerator-1'), 2)}bar ${f(node('deaerator-1').fluid.mass / 1e3, 2)}t lcv=${f(pos('val-dalcv-1'), 2)} ` +
      `st=${['1', '2', '3'].map(k => f(P(`turbine-1-extraction-${k}`), 2)).join('/')}bar ` +
      `LPsh=${f(P('fwh-lp-1-shell'), 2)}bar/${f(mass('fwh-lp-1-shell'), 0)}kg v=${f(pos('val-lphdr-1'), 2)} Tlp=${f(T('fwh-lp-1-tube'))} ` +
      `fwp=${[1, 2].map(n => `${f(s.components.pumps.get(`fw-pump-${n}`)!.effectiveSpeed, 3)}@${f(P(`fw-pump-${n}`))}bar`).join(',')} net DA=${f(net('deaerator-1'))}` : ''));
}
log(`${seconds} s in ${((performance.now() - wall) / 1000).toFixed(0)} s wall`);
if (process.env.SAVE) fs.writeFileSync(process.env.SAVE, JSON.stringify(serializeSimulationState(sim.state)));
