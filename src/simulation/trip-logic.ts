/**
 * Trip logic: what starts a plant's safety systems. A cabinet watches some
 * measurements and, when they say so, does a list of things once: starts pumps,
 * moves valves, puts controllers in automatic, scrams the reactor.
 *
 *   trips when  ANY of its trip conditions is met
 *        and    ALL of its permissives are
 *        and    that has stood for `delay` seconds without a break
 *
 * It acts on the EDGE, of each trip condition for itself. What it has started, the
 * operator may stop, and it does not fight them for it; a condition that clears is
 * armed again. That is also
 * what lets two cabinets hand a system to and fro, one starting it on low level
 * and the other stopping it on high. The one exception is a scram, which cannot
 * be reset while what caused it still stands.
 *
 * The actions are a scenario's own (scenario.ts): nothing here can do what an
 * operator could not. A cabinet without power does nothing and forgets its timer.
 */
import type { ControllerSignal, FlowNode, SimulationState } from './types';
import type { ScenarioAction } from './scenario-types';
import { applyScenarioAction } from './scenario';
import { evaluateControllerSignal, primaryControllerSignal, describeControllerSignal } from './operators/control-system';
import { cloneSimulationState } from './solver';
import type { ConstraintOperator } from './rk45-solver';

export interface TripCondition {
  sensor: ControllerSignal;
  /** Met above this, or below this (SI; fractions for power, positions and speeds). One of the two. */
  above?: number;
  below?: number;
  /** Does not trip anything by itself, but nothing trips without it. */
  permissive?: boolean;
}

export interface TripLogicConfig {
  conditions: TripCondition[];
  /** How long it must stand before anything is done, s (default 0). */
  delay?: number;
  actions: ScenarioAction[];
  /** 'manual' = inhibited: it watches and does nothing. */
  mode?: 'auto' | 'manual';
}

export interface TripLogicState extends Omit<TripLogicConfig, 'mode'> {
  id: string;
  label: string;
  mode: 'auto' | 'manual';
  /** How long its conditions have stood, s; undefined while they do not. */
  standing?: number;
  /** Which of its conditions (by number) it has acted on and still stand: another one coming in trips it again. */
  tripped?: number[];
  /** When it last acted, and on what. */
  lastTrip?: { time: number; cause: string };
  /** false = no power to the cabinet. Absent = powered. */
  powered?: boolean;
}

/** What trip logic may do: what an operator could, and nothing that breaks things. */
const ACTIONS = new Set<ScenarioAction['kind']>([
  'pump', 'valve', 'controller', 'turbine-governor', 'breaker', 'diesel', 'generator-breaker', 'turbine-trip', 'scram']);

const UNITS: Record<string, { name: string; show: (v: number) => string }> = {
  'node-level': { name: 'level', show: v => `${v.toFixed(2)} m` },
  'node-pressure': { name: 'pressure', show: v => `${(v / 1e5).toFixed(2)} bar` },
  'node-temperature': { name: 'temperature', show: v => `${(v - 273.15).toFixed(0)} \u00b0C` },
  'connection-flow': { name: 'flow', show: v => `${v.toFixed(0)} kg/s` },
  'reactor-power': { name: 'reactor power', show: v => `${(100 * v).toFixed(0)}%` },
  'valve-position': { name: 'position', show: v => `${(100 * v).toFixed(0)}% open` },
  'pump-speed': { name: 'speed', show: v => `${(100 * v).toFixed(0)}%` },
};

/** A condition in words: "Reactor Vessel level below 12.43 m". `label` names a node, valve, pump or line. */
export function describeTripCondition(c: TripCondition, label: (id: string) => string): string {
  const leaf = primaryControllerSignal(c.sensor), unit = UNITS[leaf?.kind ?? ''];
  const op = (sig: ControllerSignal): string => (sig as { op?: string }).op ?? 'signal';
  const inputs = (c.sensor as { inputs?: ControllerSignal[] }).inputs ?? [];
  let what = describeControllerSignal(c.sensor);
  if (leaf && unit && op(c.sensor) === 'signal') what = `${leaf.targetId ? `${label(leaf.targetId)} ` : ''}${unit.name}`;
  // The highest of several above a limit is any one of them above it; the lowest above it, all of them
  else if (leaf && unit && (op(c.sensor) === 'max' || op(c.sensor) === 'min')
    && inputs.every(i => op(i) === 'signal' && (i as { kind: string }).kind === leaf.kind)) {
    const any = (op(c.sensor) === 'max') === (c.above !== undefined);
    what = `${any ? 'any' : 'all'} of ${inputs.map(i => label((i as { targetId: string }).targetId)).join(', ')}: ${unit.name}`;
  }
  const limit = (c.above ?? c.below)!;
  return `${what} ${c.above !== undefined ? 'above' : 'below'} ${unit ? unit.show(limit) : limit}`;
}

export function tripReading(state: SimulationState, c: TripCondition, id: string): { value: number; text: string; met: boolean } {
  const value = evaluateControllerSignal(state, c.sensor, id);
  const unit = UNITS[primaryControllerSignal(c.sensor)?.kind ?? ''];
  return { value, text: unit ? unit.show(value) : value.toPrecision(4), met: c.above !== undefined ? value > c.above : value < c.below! };
}

/** What is wrong with a cabinet's logic, as the end of a sentence about it. */
export function tripLogicProblem(config: TripLogicConfig | undefined): string | undefined {
  const { conditions, actions, delay = 0 } = config ?? {} as Partial<TripLogicConfig>;
  if (!conditions?.some(c => !c.permissive)) return 'has nothing to trip on: give it a condition that is not only a permissive';
  if (!actions?.length) return 'does nothing when it trips: give it an action';
  if (!(delay >= 0)) return `has a delay of ${delay} s`;
  for (const c of conditions) {
    if (Number.isFinite(c.above) === Number.isFinite(c.below)) return 'has a condition without a limit';
    const leaf = primaryControllerSignal(c.sensor);
    if (leaf && !leaf.targetId && leaf.kind !== 'reactor-power') return 'has a condition that does not say where it is measured';
  }
  for (const a of actions) {
    if (!ACTIONS.has(a.kind)) return `cannot do '${a.kind}'`;
    if (a.kind !== 'scram' && !(a as { id?: string }).id) return 'has an action that does not say on what';
    const share = a.kind === 'valve' ? a.position : a.kind === 'controller' && a.mode === 'manual' ? a.manualOutput ?? 0 : 0;
    if (!(share >= 0)) return 'has an action without its percentage';
    if (a.kind === 'valve' && share > 1) return `opens a valve to ${100 * share}%`;
  }
  return undefined;
}

/** A cabinet's state from its design. Throws if it could not work. */
export function tripLogicState(id: string, label: string, config: TripLogicConfig | undefined, state: SimulationState): TripLogicState {
  const wrong = tripLogicProblem(config);
  if (wrong || !config) throw new Error(`[TripLogic] '${label}' (${id}) ${wrong}`);
  const { conditions, actions, delay = 0 } = config;
  const logic: TripLogicState = { id, label, conditions, actions, delay, mode: config.mode ?? 'auto' };
  for (const c of conditions) tripReading(state, c, id);          // (throws, naming what is not there)
  return logic;
}

/** Everything it is to move must be there: found out when it is built, not when it is needed. */
export function checkTripTargets(state: SimulationState, t: TripLogicState): void {
  const { pumps, valves, controllers, trips } = state.components;
  for (const a of t.actions) {
    const found = a.kind === 'scram' ? !!state.neutronics.coreId
      : a.kind === 'pump' ? pumps.has(a.id) : a.kind === 'valve' ? valves.has(a.id)
      : a.kind === 'controller' ? controllers.has(a.id) || !!trips?.has(a.id)
      : a.kind === 'turbine-governor' ? state.flowNodes.has(a.id) : true;
    if (!found) throw new Error(`[TripLogic] '${t.label}' (${t.id}): there is no ${a.kind === 'scram' ? 'reactor to scram' : `${a.kind} '${(a as { id: string }).id}'`}`);
  }
}

/** How a cabinet stands, in two or three words. */
export function tripStatus(t: TripLogicState): { text: string; tone: 'good' | 'warn' | 'bad' } {
  if (t.powered === false) return { text: 'NO POWER', tone: 'bad' };
  if (t.mode === 'manual') return { text: 'INHIBITED', tone: 'warn' };
  if (t.tripped?.length) return { text: 'TRIPPED', tone: 'bad' };
  if (t.standing !== undefined && t.delay) return { text: `TRIPS IN ${Math.max(0, t.delay - t.standing).toFixed(0)} s`, tone: 'warn' };
  return { text: 'ARMED', tone: 'good' };
}

/** Everything it does, now, and why. */
export function actuateTrip(state: SimulationState, t: TripLogicState, cause: string): void {
  t.lastTrip = { time: state.time, cause };
  state.pendingEvents ??= [];
  state.pendingEvents.push({ type: 'trip', message: `${t.label}: ${cause}`, data: { componentId: t.id } });
  for (const a of t.actions) applyScenarioAction(state, a.kind === 'scram' ? { ...a, reason: `${t.label}: ${cause}` } : a);
}

function labelIn(state: SimulationState): (id: string) => string {
  return id => (state.flowNodes.get(id) as FlowNode | undefined)?.label ?? id;
}

/** Looks once per ACCEPTED step: candidates the solver throws away trip nothing. */
export class TripLogicOperator implements ConstraintOperator {
  name = 'TripLogic';
  postAcceptOnly = true;

  applyConstraints(before: SimulationState, dt?: number): SimulationState {
    if (!before.components.trips?.size || dt === undefined || !(dt > 0)) return before;
    const state = cloneSimulationState(before);
    for (const t of state.components.trips!.values()) {
      const met = t.powered === false ? [] : t.conditions.map((_, k) => k).filter(k => tripReading(state, t.conditions[k], t.id).met);
      const causes = met.filter(k => !t.conditions[k].permissive);
      if (!causes.length || met.length - causes.length < t.conditions.filter(c => c.permissive).length) {
        t.standing = undefined;
        t.tripped = undefined;
        continue;
      }
      t.standing = t.standing === undefined ? 0 : t.standing + dt;
      if (t.mode === 'manual' || t.standing < (t.delay ?? 0)) continue;
      const fresh = causes.filter(k => !t.tripped?.includes(k));
      const say = (which: number[]): string => which.map(k => describeTripCondition(t.conditions[k], labelIn(state))).join(', ');
      t.tripped = causes;
      if (fresh.length) {
        actuateTrip(state, t, say(fresh));
      } else if (!state.neutronics.scrammed) {
        for (const a of t.actions) if (a.kind === 'scram') applyScenarioAction(state, { ...a, reason: `${t.label}: ${say(causes)}` });
      }
    }
    return state;
  }
}
