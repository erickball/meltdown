/**
 * The two lists in a trip logic cabinet's dialog: what it trips on, and what it
 * does then. Each writes the very array the model stores (SI) into a hidden
 * input. A row the form has no fields for, an expression over several
 * measurements say, is shown in words: it can be taken out but not changed here.
 */
import type { TripCondition } from '../simulation/trip-logic';
import { describeTripCondition } from '../simulation/trip-logic';
import type { ScenarioAction } from '../simulation/scenario-types';
import { describeScenarioAction } from '../simulation/scenario-describe';

export type Choices = Record<string, Array<{ id: string; label: string }>>;
export type TripListKind = 'tripConditions' | 'tripActions';

/** What can be watched: the list it is picked from, and the units of its limit. */
const MEASURES: Record<string, { label: string; list?: string; unit: string; scale: number; offset?: number; start: number }> = {
  'node-level': { label: 'Liquid level', list: 'flowNodes', unit: 'm', scale: 1, start: 1 },
  'node-pressure': { label: 'Pressure', list: 'flowNodes', unit: 'bar', scale: 1e5, start: 1e5 },
  'node-temperature': { label: 'Temperature', list: 'flowNodes', unit: '\u00b0C', scale: 1, offset: 273.15, start: 373.15 },
  'connection-flow': { label: 'Flow rate', list: 'flowConnections', unit: 'kg/s', scale: 1, start: 100 },
  'reactor-power': { label: 'Reactor power', unit: '%', scale: 0.01, start: 1 },
  'valve-position': { label: 'Valve position', list: 'valves', unit: '% open', scale: 0.01, start: 0.5 },
  'pump-speed': { label: 'Pump speed', list: 'pumps', unit: '%', scale: 0.01, start: 0.5 },
};

/** What can be done: the list it is done to, and the ways of doing it. `amount` marks the one that takes a percentage. */
type Order = { label: string; make: (id: string, amount: number) => ScenarioAction; amount?: (a: ScenarioAction) => number | undefined; is: (a: ScenarioAction) => boolean };
const has = (a: ScenarioAction, key: string): boolean => !!(a as unknown as Record<string, unknown>)[key];
const DEEDS: Record<string, { label: string; list?: string; orders: Order[] }> = {
  pump: { label: 'Pump', list: 'pumps', orders: [
    { label: 'start', make: id => ({ kind: 'pump', id, running: true, speed: 1 }), is: a => has(a, 'running') },
    { label: 'stop', make: id => ({ kind: 'pump', id, running: false }), is: a => !has(a, 'running') }] },
  valve: { label: 'Valve', list: 'valves', orders: [
    { label: 'set to', make: (id, position) => ({ kind: 'valve', id, position }), amount: a => a.kind === 'valve' ? a.position : undefined, is: () => true }] },
  controller: { label: 'Controller', list: 'controllers', orders: [
    { label: 'to automatic', make: id => ({ kind: 'controller', id, mode: 'auto' }), is: a => a.kind === 'controller' && a.mode === 'auto' },
    { label: 'to manual at', make: (id, manualOutput) => ({ kind: 'controller', id, mode: 'manual', manualOutput }),
      amount: a => a.kind === 'controller' ? a.manualOutput ?? 0 : undefined, is: a => a.kind === 'controller' && a.mode === 'manual' }] },
  scram: { label: 'Scram the reactor', orders: [{ label: '', make: () => ({ kind: 'scram', reason: 'trip logic' }), is: () => true }] },
  breaker: { label: 'Breaker', list: 'breakers', orders: [
    { label: 'close', make: id => ({ kind: 'breaker', id, closed: true }), is: a => has(a, 'closed') },
    { label: 'open', make: id => ({ kind: 'breaker', id, closed: false }), is: a => !has(a, 'closed') }] },
  diesel: { label: 'Diesel generator', list: 'diesels', orders: [
    { label: 'start', make: id => ({ kind: 'diesel', id, running: true }), is: a => has(a, 'running') },
    { label: 'stop', make: id => ({ kind: 'diesel', id, running: false }), is: a => !has(a, 'running') }] },
  'turbine-trip': { label: 'Turbine-generator', list: 'turbineGenerators', orders: [
    { label: 'trip', make: id => ({ kind: 'turbine-trip', id }), is: a => !has(a, 'reset') }] },
};

const STYLE = 'font-size: 11px; min-width: 0; padding: 4px 6px;';

function select(title: string, options: Array<{ id: string; label: string }>, value: string, changed: (v: string) => void, width = 90): HTMLSelectElement {
  const el = document.createElement('select');
  el.title = title;
  el.style.cssText = `${STYLE} flex: 1 1 ${width}px;`;
  const known = options.some(o => o.id === value);
  for (const o of known ? options : [{ id: value, label: value ? `NOT IN THE PLANT: ${value}` : 'choose\u2026' }, ...options]) {
    const opt = document.createElement('option');
    opt.value = o.id;
    opt.textContent = o.label;
    opt.selected = o.id === value;
    el.appendChild(opt);
  }
  el.addEventListener('change', () => changed(el.value));
  return el;
}

function amount(title: string, value: number, unit: string, changed: (v: number) => void): HTMLElement {
  const box = document.createElement('span');
  box.style.cssText = 'flex: none; display: flex; gap: 3px; align-items: center; font-size: 11px;';
  const el = document.createElement('input');
  el.type = 'number';
  el.step = 'any';
  el.title = title;
  el.value = String(parseFloat(value.toPrecision(7)));
  el.style.cssText = `${STYLE} width: 72px;`;
  // (an emptied field is NaN, which the dialog refuses when it is sent)
  el.addEventListener('input', () => changed(parseFloat(el.value)));
  box.append(el, unit);
  return box;
}

/** What a row's fields start from, and what they change: the list as it is when one is touched, not as it was drawn. */
type Change<T> = (edit: (now: T) => T, redraw?: boolean) => void;

function conditionFields(c: TripCondition, choices: Choices, change: Change<TripCondition>): HTMLElement[] | null {
  const leaf = c.sensor as { op?: string; kind: string; targetId: string };
  const m = (leaf.op ?? 'signal') === 'signal' ? MEASURES[leaf.kind] : undefined;
  if (!m) return null;
  const limited = (now: TripCondition, v: number, above: boolean): TripCondition =>
    ({ sensor: now.sensor, ...(above ? { above: v } : { below: v }), ...(now.permissive ? { permissive: true } : {}) });
  const up = (now: TripCondition): boolean => now.above !== undefined, limit = (now: TripCondition): number => (now.above ?? now.below)!;
  return [
    select('"Trips on": any one of these is enough. "Only while": nothing happens unless every one of these is true as well.',
      [{ id: 'trip', label: 'Trips on' }, { id: 'permissive', label: 'Only while' }], c.permissive ? 'permissive' : 'trip',
      v => change(now => limited({ ...now, permissive: v === 'permissive' }, limit(now), up(now)))),
    select('What is measured', Object.entries(MEASURES).map(([id, x]) => ({ id, label: x.label })), leaf.kind, kind => change(now => {
      const to = MEASURES[kind], at = (now.sensor as { targetId: string }).targetId;
      return limited({ ...now, sensor: { kind, targetId: to.list === m.list ? at : '' } as TripCondition['sensor'] }, to.start, up(now));
    }, true)),
    ...(m.list ? [select('Where it is measured', choices[m.list] ?? [], leaf.targetId,
      targetId => change(now => ({ ...now, sensor: { kind: leaf.kind, targetId } as TripCondition['sensor'] })), 190)] : []),
    select('Which side of the limit trips it', [{ id: 'above', label: 'above' }, { id: 'below', label: 'below' }], up(c) ? 'above' : 'below',
      v => change(now => limited(now, limit(now), v === 'above'))),
    amount(leaf.kind === 'node-level' ? 'Height of the liquid above the bottom of the component' : leaf.kind === 'node-pressure' ? 'The limit, absolute' : 'The limit',
      (limit(c) - (m.offset ?? 0)) / m.scale, m.unit, v => change(now => limited(now, v * m.scale + (m.offset ?? 0), up(now)))),
  ];
}

function actionFields(a: ScenarioAction, choices: Choices, change: Change<ScenarioAction>): HTMLElement[] | null {
  const deed = DEEDS[a.kind], order = deed?.orders.find(o => o.is(a));
  if (!deed || !order) return null;
  const on = (now: ScenarioAction): string => (now as { id?: string }).id ?? '';
  return [
    select('What it works on', Object.entries(DEEDS).filter(([k, d]) => k === a.kind || !d.list || choices[d.list]?.length)
      .map(([k, d]) => ({ id: k, label: d.label })), a.kind, k => change(() => DEEDS[k].orders[0].make('', 1), true)),
    ...(deed.list ? [select('Which one', choices[deed.list] ?? [], on(a), id => change(now => order.make(id, order.amount?.(now) ?? 1)), 190)] : []),
    ...(deed.orders.length > 1 ? [select('What it does to it', deed.orders.map((o, k) => ({ id: String(k), label: o.label })),
      String(deed.orders.indexOf(order)), v => change(now => deed.orders[+v].make(on(now), 0), true))] : []),
    ...(order.amount ? [amount('How far open, or the output it is held at', order.amount(a)! * 100, '%', v => change(now => order.make(on(now), v / 100)))] : []),
  ];
}

/** The list as rows, over the hidden `input` that carries it. */
export function tripListPanel(kind: TripListKind, input: HTMLInputElement, choices: Choices): HTMLElement {
  const box = document.createElement('div'), rows = document.createElement('div');
  rows.style.cssText = 'display: flex; flex-direction: column; gap: 4px;';
  box.appendChild(rows);
  const read = (): any[] => JSON.parse(input.value);
  const label = (id: string): string => Object.values(choices).flat().find(c => c.id === id)?.label ?? id;
  const draw = (): void => {
    rows.innerHTML = '';
    read().forEach((item, k) => {
      const change: Change<any> = (edit, redraw) => {
        const list = read();
        list[k] = edit(list[k]);
        input.value = JSON.stringify(list);
        if (redraw) draw();
      };
      const fields = kind === 'tripConditions' ? conditionFields(item, choices, change) : actionFields(item, choices, change);
      const row = document.createElement('div');
      row.style.cssText = 'display: flex; flex-wrap: wrap; gap: 5px; align-items: center; font-size: 11px; padding: 5px; border: 1px solid #3a4452; border-radius: 4px;';
      if (fields) row.append(...fields);
      else {
        const words = document.createElement('span');
        words.style.cssText = 'flex: 1; color: #9ab;';
        words.title = 'Made outside this form, which has no fields for it. It can be taken out here but not changed.';
        words.textContent = kind === 'tripConditions' ? `${item.permissive ? 'Only while ' : 'Trips on '}${describeTripCondition(item, label)}` : describeScenarioAction(item, label);
        row.appendChild(words);
      }
      const out = document.createElement('button');
      out.type = 'button';
      out.textContent = '\u00d7';
      out.title = 'Take this line out';
      out.style.cssText = 'background: #3a2a2a; color: #faa; border: 1px solid #6a4a4a; padding: 2px 8px; border-radius: 4px; cursor: pointer; font-size: 12px;';
      out.addEventListener('click', () => {
        const list = read();
        list.splice(k, 1);
        input.value = JSON.stringify(list);
        draw();
      });
      row.appendChild(out);
      rows.appendChild(row);
    });
  };
  const add = document.createElement('button');
  add.type = 'button';
  add.textContent = kind === 'tripConditions' ? '+ Add a condition' : '+ Add an action';
  add.style.cssText = 'margin-top: 6px; background: #3a4a5a; color: #adf; border: 1px solid #4a6a8a; padding: 4px 10px; border-radius: 4px; cursor: pointer; font-size: 11px;';
  add.addEventListener('click', () => {
    input.value = JSON.stringify([...read(), kind === 'tripConditions'
      ? { sensor: { kind: 'node-level', targetId: '' }, below: 1 } : DEEDS.pump.orders[0].make('', 1)]);
    draw();
  });
  box.appendChild(add);
  draw();
  return box;
}
