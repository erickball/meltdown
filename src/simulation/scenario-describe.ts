/**
 * Scenario events in words: one line per action, for the Scenario Details
 * panel. A scenario arrives as JSON written against component ids, which is
 * unreadable to whoever loaded the preset ("kind: turbine-governor, id:
 * tg-1-turbine, value: 0" is not "shut the turbine's governor valve").
 *
 * Pure formatting with no imports but the action types, so the whole
 * discriminated union is covered in one place and a new action kind fails to
 * compile here until it has wording.
 */

import { ScenarioAction, ScenarioEvent } from './scenario-types';

/** Looks up a component's display name; falls back to the raw id. */
export type LabelLookup = (id: string) => string;

/** A percentage with no trailing noise: 0.5 -> "50%", 0.125 -> "12.5%". */
function pct(x: number): string {
  return `${parseFloat((x * 100).toPrecision(4))}%`;
}

/** Break area in whichever unit reads smaller: cm² up to 1 m², else m². */
function area(m2: number): string {
  return m2 < 1 ? `${parseFloat((m2 * 1e4).toPrecision(4))} cm²` : `${parseFloat(m2.toPrecision(4))} m²`;
}

/**
 * One action as a sentence. `label` names components the way the rest of the
 * UI does, so a reader can match each line to something on the screen.
 */
export function describeScenarioAction(a: ScenarioAction, label: LabelLookup): string {
  switch (a.kind) {
    case 'pump':
      return a.running
        ? `Start pump ${label(a.id)}${a.speed !== undefined ? ` at ${pct(a.speed)} speed` : ''}`
        : `Trip pump ${label(a.id)}`;
    case 'valve':
      return `Set valve ${label(a.id)} to ${pct(a.position)} open`;
    case 'controller':
      return a.mode === 'manual'
        ? `Put controller ${label(a.id)} in manual` +
          (a.manualOutput !== undefined ? ` at ${pct(a.manualOutput)} output` : ' at its current output')
        : `Return controller ${label(a.id)} to automatic`;
    case 'turbine-governor':
      return `Set ${label(a.id)}'s governor valve to ${pct(a.value)} open`;
    case 'water-level':
      return `Move ${label(a.id)}'s water surface to ${a.surface} m` +
        (a.over ? ` over ${a.over} s` : ' at once');
    case 'burst': {
      const size = a.area !== undefined ? area(a.area)
        : a.fraction !== undefined ? `${pct(a.fraction)} of the flow area`
        : 'a hole';
      const where = a.elevation !== undefined ? ` at ${a.elevation} m up` : '';
      const tall = a.openingHeight ? `, ${a.openingHeight} m tall` : '';
      const facing = a.bearing !== undefined ? `, facing ${a.bearing}°` : '';
      return `Tear ${size} in ${label(a.id)}${where}${tall}${facing}`;
    }
    case 'shake':
      return `Shake the view for ${a.seconds} s` +
        (a.amplitude !== undefined ? ` (${a.amplitude} px)` : '');
    case 'offsite-power':
      return a.available
        ? `Restore offsite power at ${label(a.id)}`
        : `Lose offsite power at ${label(a.id)}`;
    case 'breaker':
      return `${a.closed ? 'Close' : 'Open'} breaker ${label(a.id)}`;
    case 'diesel':
      return `${a.running ? 'Start' : 'Stop'} diesel generator ${label(a.id)}`;
    case 'generator-breaker':
      return `${a.closed ? 'Close' : 'Open'} ${label(a.id)}'s output breaker`;
    case 'turbine-trip':
      return a.reset ? `Reset ${label(a.id)}'s turbine trip` : `Trip ${label(a.id)}'s turbine`;
    case 'scram':
      return `SCRAM the reactor: ${a.reason}`;
  }
  // Unreachable while the union above is exhaustive; a scenario loaded from
  // JSON can still carry a kind this build does not know, and showing that
  // beats showing nothing.
  return `Unknown action: ${JSON.stringify(a)}`;
}

/** Every action of an event, in firing order, one sentence each. */
export function describeScenarioEvent(ev: ScenarioEvent, label: LabelLookup): string[] {
  return ev.actions.map(a => describeScenarioAction(a, label));
}
