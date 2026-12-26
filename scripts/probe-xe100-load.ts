/**
 * How the Xe-100 holds its operating point: steam temperature against
 * everything it is traded for (reactor power, helium flow and temperatures,
 * circulator and feed pump speed, steam pressure, turbine output).
 *
 * Every line is an average over the interval, except the actuator positions.
 *
 * Usage: npx tsx scripts/probe-xe100-load.ts <preset.json> <seconds> [printEvery] [event ...]
 *   event  <t>:trip:<pump>             trip a pump (and put its loop in manual at 0)
 *          <t>:set:<controller>:<value>    change a loop's setpoint, or for an
 *                                      expression setpoint its first constant
 *          <t>:speed:<controller>:<value>  put a loop in manual at an output
 *          <t>:snap:<file>            save the whole state
 *   FROM=<file>  start from a saved state. The controllers are the PRESET's,
 *                carrying over only where each saved loop left its actuator, so
 *                a changed control scheme can be tried from a settled plant.
 */
import * as fs from 'fs';
import { serializeSimulationState, deserializeSimulationState } from '../src/simulation/serialization';
import { buildSimFromFile } from './lib/sim-harness';
import { evaluateOtsgSections } from '../src/simulation/operators/otsg-operator';
import { getTurbineCondenserState } from '../src/simulation/operators/turbine-condenser';
import type { ControllerSignal } from '../src/simulation/types';

const [presetPath, secArg, everyArg, ...eventArgs] = process.argv.slice(2);
const seconds = parseFloat(secArg ?? '1200');
const every = parseFloat(everyArg ?? '100');
const events = eventArgs.map(e => {
  const [t, kind, id, value] = e.split(':');
  return { t: parseFloat(t), kind, id: kind === 'snap' ? e.split(':').slice(2).join(':') : id, value: parseFloat(value), done: false };
});
const sim = buildSimFromFile(presetPath);
if (process.env.FROM) {
  const fresh = sim.state.components.controllers;
  sim.state = deserializeSimulationState(JSON.parse(fs.readFileSync(process.env.FROM, 'utf8')));
  const saved = sim.state.components.controllers;
  for (const [id, c] of fresh) {
    const old = saved.get(id);
    if (!old) continue;
    c.lastOutput = old.lastOutput; c.actual = old.actual; c.lastScanTime = old.lastScanTime;
    c.mode = old.mode; c.manualOutput = old.manualOutput; c.lastError = old.lastError;
    if (JSON.stringify([c.sensor, c.setpoint, c.aggressiveness]) === JSON.stringify([old.sensor, old.setpoint, old.aggressiveness])) c.integral = old.integral;
  }
  sim.state.components.controllers = fresh;
}
const TUBES = ['hx-1-tube', 'hx-1-tube-b2'];

const ctl = (id: string) => {
  const c = sim.state.components.controllers.get(id);
  if (!c) throw new Error(`no controller '${id}'`);
  return c;
};
const flow = (id: string) => {
  const c = sim.state.flowConnections.find(x => x.id === id);
  if (!c) throw new Error(`no connection '${id}'`);
  return c.massFlowRate;
};
const node = (id: string) => {
  const n = sim.state.flowNodes.get(id);
  if (!n) throw new Error(`no node '${id}'`);
  return n;
};
function firstConst(sig: ControllerSignal): { value: number } | undefined {
  const s = sig as { op?: string; value?: number; input?: ControllerSignal; inputs?: ControllerSignal[] };
  if (s.op === 'const') return s as { value: number };
  if (s.input) return firstConst(s.input);
  for (const i of s.inputs ?? []) { const f = firstConst(i); if (f) return f; }
  return undefined;
}

const cols: Array<[string, () => number, number]> = [
  ['P_MWt', () => sim.state.neutronics.power / 1e6, 1],
  ['rod', () => sim.state.neutronics.controlRodPosition, 3],
  ['Tout', () => node('cb-1').fluid.temperature - 273.15, 0],
  ['Tin', () => node('rv-1').fluid.temperature - 273.15, 0],
  ['He', () => flow('flow-pump-1a-cv-1') + flow('flow-pump-1b-cv-1'), 1],
  ['circ', () => sim.state.components.pumps.get('pump-1a')!.speed, 3],
  ['Tstm1', () => evaluateOtsgSections(sim.state, TUBES[0], node(TUBES[0])).ev.TSteamOut - 273.15, 1],
  ['Tstm2', () => evaluateOtsgSections(sim.state, TUBES[1], node(TUBES[1])).ev.TSteamOut - 273.15, 1],
  ['Pstm', () => node(TUBES[0]).fluid.pressure / 1e5, 1],
  ['mTube', () => TUBES.reduce((s, t) => s + node(t).fluid.mass, 0), 0],
  ['steam', () => flow('flow-hx-1-val-msiv-1') + flow('flow-hx-1-val-msiv-2'), 2],
  ['feed1', () => flow('flow-val-fpcv-1-fwh-1'), 2],
  ['feed2', () => flow('flow-val-fpcv-2-fwh-1'), 2],
  ['fw1', () => sim.state.components.pumps.get('fw-pump-1')!.speed, 3],
  ['fw2', () => sim.state.components.pumps.get('fw-pump-2')!.speed, 3],
  ['gov', () => node('turbine-1').governorValve ?? NaN, 3],
  ['Tfeed', () => node('fwh-1-tube').fluid.temperature - 273.15, 0],
  ['MWe', () => getTurbineCondenserState().turbinePower / 1e6, 1],
];
console.log(['t', ...cols.map(c => c[0])].map(s => s.padStart(7)).join(''));
const sum = cols.map(() => 0);
const lo = cols.map(() => Infinity), hi = cols.map(() => -Infinity);
let n = 0;
const start = sim.state.time;
let next = start + every;
const wall0 = Date.now();
while (sim.state.time < start + seconds) {
  for (const e of events) {
    if (e.done || sim.state.time < e.t) continue;
    e.done = true;
    console.log(`--- t=${sim.state.time.toFixed(0)}: ${e.kind} ${e.id} ${Number.isNaN(e.value) ? '' : e.value}`);
    if (e.kind === 'trip') {
      const p = sim.state.components.pumps.get(e.id);
      if (!p) throw new Error(`no pump '${e.id}'`);
      p.running = false;
      for (const [, c] of sim.state.components.controllers) {
        if (c.actuator.targetId === e.id) { c.mode = 'manual'; c.manualOutput = 0; }
      }
    } else if (e.kind === 'set') {
      const c = ctl(e.id);
      if (typeof c.setpoint === 'number') c.setpoint = e.value;
      else {
        const k = firstConst(c.setpoint);
        if (!k) throw new Error(`'${e.id}' has no constant in its setpoint`);
        k.value = e.value;
      }
    } else if (e.kind === 'snap') {
      fs.writeFileSync(e.id, JSON.stringify(serializeSimulationState(sim.state)));
    } else if (e.kind === 'speed') {
      const c = ctl(e.id); c.mode = 'manual'; c.manualOutput = e.value;
    } else throw new Error(`unknown event '${e.kind}'`);
  }
  sim.state = sim.solver.advance(sim.state, 0.25).state;
  for (const ev of sim.state.pendingEvents ?? []) console.log(`--- t=${sim.state.time.toFixed(1)}: ${ev.message}`);
  sim.state.pendingEvents = [];
  n++;
  cols.forEach((c, i) => { const v = c[1](); sum[i] += v; lo[i] = Math.min(lo[i], v); hi[i] = Math.max(hi[i], v); });
  if (sim.state.time < next) continue;
  next += every;
  const iT = 7;
  console.log([sim.state.time.toFixed(0), ...cols.map((c, i) => (sum[i] / n).toFixed(c[2]))].map(s => s.padStart(7)).join('') +
    `   Tstm1 ${lo[iT - 1].toFixed(0)}..${hi[iT - 1].toFixed(0)} wall=${((Date.now() - wall0) / 1000).toFixed(0)}s`);
  sum.fill(0); lo.fill(Infinity); hi.fill(-Infinity); n = 0;
}
