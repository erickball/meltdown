/**
 * The channel set a recorded run reports: time series columns derived purely
 * from a SimulationState.
 *
 * Shared so there is ONE definition of "everything worth recording about a
 * state", used both by scripts/probe-record.ts (recording a headless run as it
 * integrates) and by scripts/history-bundle.ts (rendering series.csv out of a
 * history exported from the browser). A run recorded either way therefore has
 * the same columns, and scripts/probe-record-query.ts questions both the same
 * way.
 *
 * Columns the recorder owns - wall clock, solver dt, step and rejection
 * counts - are NOT here: they are properties of the integration, not of the
 * state, and a browser-exported history has no equivalent. probe-record
 * prepends its own.
 */

import type { SimulationState } from '../../src/simulation/types';

export type Col = [string, (s: SimulationState) => number];

/**
 * Build the column list from a representative state (the plant's shape: which
 * nodes, connections and valves exist). Every accessor looks its element up by
 * id on each call, because the state it is handed later is a different object
 * - and flowConnections is rebuilt between steps, so it is indexed per state.
 */
export function stateColumns(shape: SimulationState): Col[] {
  const cols: Col[] = [];
  cols.push(['neutronics.power', s => s.neutronics.power]);
  cols.push(['neutronics.decayHeat', s => (s.neutronics.decayHeatPools ?? []).reduce((a, b) => a + b, 0)]);
  cols.push(['neutronics.rods', s => s.neutronics.controlRodPosition]);

  const molOf = (s: SimulationState, id: string) => {
    const g = s.flowNodes.get(id)?.fluid.ncg as unknown as Record<string, number> | undefined;
    return g ? Object.values(g).reduce((a, b) => a + b, 0) : 0;
  };
  for (const [id, n] of shape.flowNodes) {
    if (n.isBoundary) continue;
    const f = (s: SimulationState) => s.flowNodes.get(id)?.fluid;
    cols.push([`${id}.m`, s => f(s)?.mass ?? NaN], [`${id}.P`, s => f(s)?.pressure ?? NaN],
      [`${id}.T`, s => f(s)?.temperature ?? NaN], [`${id}.x`, s => f(s)?.quality ?? NaN],
      [`${id}.mol`, s => molOf(s, id)]);
  }
  for (const id of shape.thermalNodes.keys()) {
    cols.push([`${id}.T`, s => s.thermalNodes.get(id)?.temperature ?? NaN]);
  }

  // connections by id: the array is rebuilt between steps, so look up each time
  let connCache: { state: SimulationState; map: Map<string, SimulationState['flowConnections'][number]> } | null = null;
  const conn = (s: SimulationState, id: string) => {
    if (!connCache || connCache.state !== s) {
      connCache = { state: s, map: new Map(s.flowConnections.map(c => [c.id, c])) };
    }
    return connCache.map.get(id);
  };
  for (const c of shape.flowConnections) {
    cols.push([`${c.id}.mdot`, s => conn(s, c.id)?.massFlowRate ?? NaN]);
  }
  for (const id of shape.components.valves.keys()) {
    cols.push([`${id}.pos`, s => s.components.valves.get(id)?.position ?? NaN]);
  }
  return cols;
}

/** One CSV row's worth of values, in the format probe-record-query reads. */
export function formatRow(cols: Col[], s: SimulationState): string[] {
  return cols.map(c => {
    const v = c[1](s);
    return Number.isFinite(v) ? v.toPrecision(7) : String(v);
  });
}
