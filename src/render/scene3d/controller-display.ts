/**
 * What a controller's three screens say, from the plant and the running
 * simulation: what the controller is and how it stands, what it measures
 * against what it wants, and what it is doing about it. Pure - no DOM, no
 * three.js; sign-boards.ts draws it.
 *
 * It only ever READS the simulation. In particular the once-through boiler
 * sensors are not evaluated here (evaluateOtsgSections keeps its answers in
 * the state it is given, and looking at a screen must not change a run):
 * those are worked back from the error the controller itself last computed.
 */
import type { ControllerComponent, PlantState } from '../../types';
import type { SimulationState } from '../../simulation';
import type { ControllerSignal, ControllerState } from '../../simulation/types';
import { describeControllerSignal, nodeLiquidLevel, primaryControllerSignal } from '../../simulation/operators/control-system';
import { tripStatus } from '../../simulation/trip-logic';
import { describeScenarioAction } from '../../simulation/scenario-describe';
import { controllerTitleLines, findComponentForFlowNode, findPlantConnectionForFlowId } from '../components';

export type ScreenTone = 'plain' | 'dim' | 'good' | 'warn' | 'bad' | 'value';
export interface ScreenLine {
  text: string;
  /** Height of the line against the others. */
  size: number;
  tone: ScreenTone;
}
export interface ScreenContent {
  lines: ScreenLine[];
  /** A bar along the bottom, filled to this share of its length (0..1), with ticks where the controller's own limits are. */
  bar?: { fraction: number; limits: [number, number] };
}

const line = (text: string, size = 1, tone: ScreenTone = 'plain'): ScreenLine => ({ text, size, tone });

/** A measurement read straight off the state; null when it cannot be without working something out in it. */
export function readSignal(sim: SimulationState, sig: ControllerSignal | number): number | null {
  if (typeof sig === 'number') return sig;
  switch (sig.op) {
    case 'const': return sig.value;
    case 'scale': {
      const v = readSignal(sim, sig.input);
      return v === null ? null : v * sig.factor + (sig.offset ?? 0);
    }
    case undefined:
    case 'signal':
      switch (sig.kind) {
        case 'node-level': { const n = sim.flowNodes.get(sig.targetId); return n ? nodeLiquidLevel(n) : null; }
        case 'node-pressure': return sim.flowNodes.get(sig.targetId)?.fluid.pressure ?? null;
        case 'node-temperature': return sim.flowNodes.get(sig.targetId)?.fluid.temperature ?? null;
        case 'connection-flow': return sim.flowConnections.find(c => c.id === sig.targetId)?.massFlowRate ?? null;
        case 'valve-position': return sim.components.valves.get(sig.targetId)?.position ?? null;
        case 'pump-speed': return sim.components.pumps.get(sig.targetId)?.effectiveSpeed ?? null;
        case 'reactor-power': return sim.neutronics.nominalPower > 0 ? sim.neutronics.power / sim.neutronics.nominalPower : null;
        default: return null;
      }
    default: {
      const v: number[] = [];
      for (const i of sig.inputs) {
        const x = readSignal(sim, i);
        if (x === null) return null;
        v.push(x);
      }
      switch (sig.op) {
        case 'sum': return v.reduce((a, b) => a + b, 0);
        case 'diff': return v.slice(1).reduce((a, b) => a - b, v[0]);
        case 'product': return v.reduce((a, b) => a * b, 1);
        case 'min': return Math.min(...v);
        case 'max': return Math.max(...v);
        case 'ratio': { const r = v.slice(1).reduce((a, b) => a / b, v[0]); return Number.isFinite(r) ? r : null; }
      }
    }
  }
}

/** The measurement and the setpoint now; whichever cannot be read is worked back from the loop's own last error. */
export function loopReadings(sim: SimulationState, ctl: ControllerState): { measured: number | null; setpoint: number | null } {
  let measured = readSignal(sim, ctl.sensor), setpoint = readSignal(sim, ctl.setpoint);
  if (ctl.signals !== undefined) {
    // error = setpoint - measured, the other way about on a reverse-acting loop
    const short = ctl.invert ? -ctl.lastError : ctl.lastError;
    if (measured === null && setpoint !== null) measured = setpoint - short;
    else if (setpoint === null && measured !== null) setpoint = measured + short;
  }
  return { measured, setpoint };
}

const WHAT: Record<string, string> = {
  'node-level': 'LEVEL', 'node-pressure': 'PRESSURE', 'node-temperature': 'TEMPERATURE', 'connection-flow': 'FLOW',
  'reactor-power': 'POWER', 'valve-position': 'POSITION', 'pump-speed': 'SPEED', 'otsg-superheat-fraction': 'SUPERHEAT', 'otsg-outlet-temperature': 'STEAM TEMP',
};

/** In the units the selected-component panel and the setpoint's own dialog use. */
function reading(v: number | null, kind: string | undefined): string {
  if (v === null) return '--';
  switch (kind) {
    case 'node-pressure': return `${(v / 1e6).toFixed(2)} MPa`;
    case 'node-temperature': case 'otsg-outlet-temperature': return `${v.toFixed(1)} K`;
    case 'node-level': return `${v.toFixed(2)} m`;
    case 'valve-position': case 'pump-speed': return `${(v * 100).toFixed(0)}%`;
    case 'reactor-power': case 'otsg-superheat-fraction': return `${(v * 100).toFixed(1)}%`;
    case 'connection-flow': return `${v.toFixed(1)} kg/s`;
    default: return v.toPrecision(4);
  }
}

const named = (plant: PlantState, id: string): string => plant.components.get(id)?.label || id;

/** What a measurement is taken on, by name. */
function sensorPlace(plant: PlantState, sig: ControllerSignal): string {
  const leaf = primaryControllerSignal(sig);
  if (!leaf) return describeControllerSignal(sig);
  if (leaf.kind === 'reactor-power') return 'Reactor';
  if (leaf.kind === 'connection-flow') {
    const c = findPlantConnectionForFlowId(leaf.targetId, plant);
    return c ? `${named(plant, c.fromComponentId)} > ${named(plant, c.toComponentId)}` : leaf.targetId;
  }
  const c = findComponentForFlowNode(leaf.targetId, plant);
  return c ? c.label || c.id : leaf.targetId;
}

const ACTUATORS: Record<string, { heading: string; unit: string }> = {
  'valve-position': { heading: 'VALVE', unit: 'open' },
  'pump-speed': { heading: 'PUMP SPEED', unit: '' },
  'governor-valve': { heading: 'GOVERNOR', unit: 'open' },
  'heater-power': { heading: 'HEATERS', unit: '' },
  'control-rods': { heading: 'CONTROL RODS', unit: 'inserted' },
};

function pidScreens(c: ControllerComponent, plant: PlantState, sim: SimulationState | null): [ScreenContent, ScreenContent, ScreenContent] {
  const ctl = sim?.components.controllers.get(c.id), pid = (ctl ?? c.pid) as ControllerState | undefined;
  const title = controllerTitleLines(c).map(t => line(t, 1.3));
  if (!pid) return [{ lines: [...title, line('NOT SET UP', 1.1, 'bad')] }, { lines: [] }, { lines: [] }];
  const manual = pid.mode === 'manual';
  const kind = primaryControllerSignal(pid.sensor)?.kind;
  const { measured, setpoint } = sim && ctl ? loopReadings(sim, ctl)
    : { measured: null, setpoint: typeof pid.setpoint === 'number' ? pid.setpoint : null };
  const a = pid.actuator, what = ACTUATORS[a.kind] ?? { heading: a.kind.toUpperCase(), unit: '' };
  const lo = a.min ?? 0, hi = a.max ?? 1;
  // The rods' own controller says where the rods are; the operator's hand may have moved them since
  const out = !ctl || !sim ? null : a.kind === 'control-rods' ? sim.neutronics.controlRodPosition : ctl.actual ?? ctl.lastOutput;
  const heater = a.kind === 'heater-power', rods = a.kind === 'control-rods';
  // Rod position is counted from fully in; the control panel's slider, and this, count insertion
  const shown = (v: number): string => heater ? `${(v / 1e6).toFixed(2)} MW` : `${(100 * (rods ? 1 - v : v)).toFixed(1)}%`;
  const share = (v: number): number => heater ? (hi > 0 ? v / hi : 0) : rods ? 1 - v : v;
  const limits = [share(lo), share(hi)].sort((p, q) => p - q) as [number, number];
  return [
    { lines: [
      ...title,
      line(manual ? 'MANUAL' : 'AUTO', 1.5, manual ? 'warn' : 'good'),
      line(rods ? 'Sets rod speed by the error' : `${pid.invert ? 'Reverse' : 'Direct'}-acting PI`, 0.8, 'dim'),
      ...(pid.feedforward ? [line('with feedforward', 0.8, 'dim')] : []),
    ] },
    { lines: [
      line(`MEASURED ${WHAT[kind ?? ''] ?? ''}`.trim(), 0.8, 'dim'),
      line(reading(measured, kind), 1.7, 'value'),
      line('SETPOINT', 0.8, 'dim'),
      line(reading(setpoint, kind), 1.4, 'plain'),
      line(sensorPlace(plant, pid.sensor), 0.8, 'dim'),
    ] },
    {
      lines: [
        line(what.heading, 0.8, 'dim'),
        line(out === null ? '--' : `${shown(out)}${what.unit ? ` ${what.unit}` : ''}`, 1.5, 'value'),
        ...(a.targetId ? [line(findComponentForFlowNode(a.targetId, plant)?.label || named(plant, a.targetId), 0.8, 'dim')] : []),
        line(`Range ${[lo, hi].map(shown).sort((p, q) => parseFloat(p) - parseFloat(q)).join(' to ')}`, 0.8, 'dim'),
      ],
      ...(out === null ? {} : { bar: { fraction: share(out), limits } }),
    },
  ];
}

function scramScreens(c: ControllerComponent, plant: PlantState, sim: SimulationState | null): [ScreenContent, ScreenContent, ScreenContent] {
  const n = sim?.neutronics, sp = c.setpoints;
  const core = c.connectedCoreId ? named(plant, c.connectedCoreId) : null;
  return [
    { lines: [
      ...controllerTitleLines(c).map(t => line(t, 1.3)),
      !core ? line('NO CORE', 1.5, 'bad') : n?.scrammed ? line('SCRAMMED', 1.5, 'bad') : line('ARMED', 1.5, 'good'),
      ...(core ? [line(core, 0.8, 'dim')] : []),
      ...(core && n?.scrammed && n.scramReason ? [line(n.scramReason, 0.8, 'warn')] : []),
    ] },
    { lines: [
      line('REACTOR POWER', 0.8, 'dim'),
      line(n && n.nominalPower > 0 ? `${(100 * n.power / n.nominalPower).toFixed(1)}%` : '--', 1.7, 'value'),
      ...(sp ? [line(`Trips above ${sp.highPower}%`, 1), line(`Trips below ${sp.lowPower}%`, 1)] : []),
    ] },
    { lines: sp ? [
      line('OTHER TRIPS', 0.8, 'dim'),
      line('Fuel temperature over', 0.8, 'dim'),
      line(`${Math.round(100 * sp.highFuelTemp)}% of melting`, 1.1),
      line('Core flow under', 0.8, 'dim'),
      line(`${sp.lowCoolantFlow} kg/s`, 1.1),
    ] : [] },
  ];
}

function tripScreens(c: ControllerComponent, plant: PlantState, sim: SimulationState | null): [ScreenContent, ScreenContent, ScreenContent] {
  const t = sim?.components.trips?.get(c.id), logic = t ?? c.trip!;
  const label = (id: string): string => named(plant, id);
  const status = t ? tripStatus(t) : undefined;
  // (what stands against its limit first: there is only so much screen)
  const read = logic.conditions.map(x => ({ x, r: sim && t ? readSignal(sim, x.sensor) : null }))
    .map(({ x, r }) => ({ x, r, met: r !== null && (x.above !== undefined ? r > x.above : r < x.below!) }))
    .sort((a, b) => Number(b.met) - Number(a.met)).slice(0, 3);
  return [
    { lines: [
      ...controllerTitleLines(c).map(l => line(l, 1.3)),
      status ? line(status.text, 1.5, status.tone) : line('TRIP LOGIC', 1.1, 'dim'),
      ...(t?.lastTrip ? [line(`Last at ${t.lastTrip.time.toFixed(0)} s`, 0.8, 'dim')] : []),
    ] },
    { lines: read.flatMap(({ x, r, met }) => {
      const kind = primaryControllerSignal(x.sensor)?.kind;
      return [line(`${WHAT[kind ?? ''] ?? 'SIGNAL'} ${sensorPlace(plant, x.sensor)}`, 0.7, 'dim'),
        line(`${reading(r, kind)} (${x.above !== undefined ? '>' : '<'} ${reading((x.above ?? x.below)!, kind)})`, 1, met ? 'warn' : 'value')];
    }) },
    { lines: [line('WHEN IT TRIPS', 0.8, 'dim'),
      ...logic.actions.slice(0, 5).map(a => line(a.kind === 'scram' ? 'Scram the reactor' : describeScenarioAction(a, label), 0.75))] },
  ];
}

/** The three screens, from the left; null when the cabinet has no power and they are dark. */
export function controllerScreens(c: ControllerComponent, plant: PlantState, sim: SimulationState | null): [ScreenContent, ScreenContent, ScreenContent] | null {
  if (sim?.electrical?.loads[c.id]?.powered === false || sim?.components.controllers.get(c.id)?.powered === false
    || sim?.components.trips?.get(c.id)?.powered === false) return null;
  if (c.controllerType === 'trip') return tripScreens(c, plant, sim);
  return c.controllerType === 'pid' ? pidScreens(c, plant, sim) : scramScreens(c, plant, sim);
}
