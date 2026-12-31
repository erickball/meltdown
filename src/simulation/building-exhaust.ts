/**
 * A building's exhaust fan: it draws on the rooms, through filters if it has
 * them, and blows up a stack. Drawing more than leaks in, it holds the building
 * below the outside pressure, so that what gets out goes by the filters and the
 * stack and not through the walls (building-leakage.ts).
 *
 * The fan is a PumpState per room above ground, each on its own duct to the
 * stack and sharing the flow by wall area, as the leaks do. So it has a motor
 * to lose, a coast-down and a head curve like any pump's. The vacuum is not
 * controlled: it is where the fan's curve meets the leaks.
 *
 * A damper keeps the outside from blowing back. Forward it stays a way out: with
 * the fan stopped, a building under pressure still vents through the filters.
 *
 * The filters take aerosol, and let the noble gas by. What they take is counted
 * with what has settled in the room (FlowNode.depositedCsI), where they stand,
 * and its heat with it. Not in the model: charcoal, for which there is no
 * gaseous iodine here to catch; filters clogging, or weakened by heat or damp;
 * and what is on them coming off when they burst.
 */
import type { FlowConnection, FlowNode, PumpState, SimulationState } from './types';
import type { ConstraintOperator } from './rk45-solver';
import { cloneSimulationState } from './solver';
import { computeConnectionHydraulics } from './operators/connection-hydraulics';

/** Outside air, kg/m3: what a fan's m3/s is rated on. */
const AIR = 1.2;
/** 0.25 inch of water, Pa: what NRC's Standard Review Plan asks of a secondary
 *  containment. The head a fan has left over for the building at its rated flow. */
export const DESIGN_VACUUM = 62;
/** Across clean filters at rated flow, Pa - 6 inches of water for a train of
 *  prefilter and two HEPA banks. An estimate. */
const FILTER_DROP = 1500;
/** Share of the aerosol caught: what is usually credited for a tested HEPA
 *  bank, well short of the 99.97% it is made to. */
export const FILTER_EFFICIENCY = 0.99;
/** Standard HEPA filters burst at about 13.8 kPa (Los Alamos, tornado pulses). */
const FILTER_BURSTS_AT = 13.8e3;
const DUCT_SPEED = 10;          // m/s at rated flow
const DUCT_FORM_LOSS = 3;       // inlet, bends and the damper, velocity heads
const DUCT_FRICTION = 0.02;     // Darcy, for sizing the fan only
const FAN_EFFICIENCY = 0.7;

export interface ExhaustSpec { fanFlow?: number; fanFiltered?: boolean; stackHeight?: number }

export interface ExhaustDuct {
  buildingId: string;
  stackHeight: number;          // m above the ground
  /** Absent = unfiltered. */
  filter?: { efficiency: number; burstsAt: number; formLoss: number; burst: boolean };
}

export const DEFAULT_STACK_HEIGHT = 60;

/** The duct that carries `flow` m3/s, and the pressure the fan must make in it. */
function duct(flow: number, stackHeight: number, filtered: boolean) {
  const area = flow / DUCT_SPEED, diameter = Math.sqrt(4 * area / Math.PI);
  const q = 0.5 * AIR * DUCT_SPEED ** 2;
  const line = q * (DUCT_FORM_LOSS + DUCT_FRICTION * stackHeight / diameter) + (filtered ? FILTER_DROP : 0);
  return { area, diameter, line, filterLoss: filtered ? FILTER_DROP / q : 0, total: line + DESIGN_VACUUM };
}

/** The whole fan, or undefined for a building without one. */
export function exhaustDesign(b: ExhaustSpec & { label?: string }) {
  const flow = b.fanFlow ?? 0;
  if (!(flow > 0)) return undefined;
  const stackHeight = b.stackHeight ?? DEFAULT_STACK_HEIGHT;
  if (!(stackHeight > 0)) throw new Error(`[Exhaust] building '${b.label ?? '?'}': its stack is ${stackHeight} m high`);
  const filtered = b.fanFiltered ?? true;
  const d = duct(flow, stackHeight, filtered);
  return { flow, stackHeight, filtered, ...d, massFlow: flow * AIR, head: d.total / (AIR * 9.81), efficiency: FAN_EFFICIENCY };
}

/** The vacuum it settles at, Pa, in a building that needs `flowAtDesign` m3/s to be held at DESIGN_VACUUM. */
export function vacuumHeld(b: ExhaustSpec, flowAtDesign: number): number {
  const d = exhaustDesign(b);
  if (!d) return 0;
  // Fan curve (pump-curve.ts) = losses in the line + the building, all going
  // as the flow squared
  const building = DESIGN_VACUUM * (d.flow / flowAtDesign) ** 2;
  return building * 1.25 / (0.25 + (d.line + building) / d.total);
}

export const fanId = (nodeId: string): string => `${nodeId}-fan`;

/** The fans of a building, one per room it draws on. */
export function fansOf(state: SimulationState, buildingId: string): PumpState[] {
  return [...state.components.pumps.values()].filter(p => p.fanOf === buildingId);
}

/** What a START/STOP or speed order to a component reaches: its pump, or a building's fans. */
export function drivesOf(state: SimulationState, componentId: string): PumpState[] {
  const pump = state.components.pumps.get(componentId);
  return pump ? [pump] : fansOf(state, componentId);
}

/** Gives a room its duct. `share` of the building's fan; `scatter` draws its filters' strength. */
export function exhaustRoom(
  building: ExhaustSpec & { id: string; label?: string; fanRunning?: boolean },
  node: FlowNode, atmosphere: FlowNode, share: number, state: SimulationState, scatter: () => number,
): void {
  const design = exhaustDesign(building);
  if (!design) return;
  const d = duct(design.flow * share, design.stackHeight, design.filtered);
  const inlet = node.height! * 0.75, id = fanId(node.id), path = `flow-${id}`;
  const top = (node.groundHeight ?? 0) + design.stackHeight;
  state.flowConnections.push({
    id: path, fromNodeId: node.id, toNodeId: atmosphere.id,
    flowArea: d.area, hydraulicDiameter: d.diameter, length: design.stackHeight,
    elevation: top - (node.elevation + inlet),
    fromElevation: inlet, toElevation: top - atmosphere.elevation,
    resistanceCoeff: DUCT_FORM_LOSS + d.filterLoss,
    massFlowRate: 0,
    exhaust: {
      buildingId: building.id, stackHeight: design.stackHeight,
      ...(design.filtered ? { filter: {
        efficiency: FILTER_EFFICIENCY, burstsAt: FILTER_BURSTS_AT * scatter(), formLoss: d.filterLoss, burst: false,
      } } : {}),
    },
  });
  state.components.checkValves.set(`${id}-damper`, {
    id: `${id}-damper`, connectedFlowPath: path, crackingPressure: 0,
  });
  const running = building.fanRunning ?? true;
  state.components.pumps.set(id, {
    id, fanOf: building.id, running, speed: 1, effectiveSpeed: running ? 1 : 0,
    ratedHead: d.total / (AIR * 9.81), ratedFlow: design.massFlow * share, efficiency: FAN_EFFICIENCY,
    connectedFlowPath: path, rampUpTime: 5, coastDownTime: 30, npshRequired: 0,
    motorElevation: node.elevation + node.height!, pumpType: 'centrifugal',
  });
}

/** Share of the aerosol in a stream down `conn` that its filters keep. */
export function filterShare(conn: FlowConnection): number {
  const f = conn.exhaust?.filter;
  return f && !f.burst ? f.efficiency : 0;
}

/** Pressure across the filters now, Pa. */
export function filterDrop(state: SimulationState, conn: FlowConnection): number {
  const f = conn.exhaust?.filter;
  if (!f || f.burst) return 0;
  const { rho_flow } = computeConnectionHydraulics(
    state, conn, state.flowNodes.get(conn.fromNodeId)!, state.flowNodes.get(conn.toNodeId)!);
  return f.formLoss * conn.massFlowRate ** 2 / (2 * rho_flow * conn.flowArea ** 2);
}

/** Bursts filters that are pushed too hard, on accepted steps. For good. */
export class ExhaustFilterOperator implements ConstraintOperator {
  name = 'ExhaustFilter';
  postAcceptOnly = true;

  applyConstraints(state: SimulationState, dt?: number): SimulationState {
    if (dt === undefined || !(dt > 0)) return state;
    const over = state.flowConnections.filter(c => c.exhaust?.filter && filterDrop(state, c) > c.exhaust.filter.burstsAt);
    if (over.length === 0) return state;
    const next = cloneSimulationState(state);
    for (const { id } of over) {
      const conn = next.flowConnections.find(c => c.id === id)!;
      const f = conn.exhaust!.filter!;
      (next.pendingEvents ??= []).push({
        type: 'component-burst',
        message: `EXHAUST FILTERS BURST: ${conn.exhaust!.buildingId}, at ${(filterDrop(state, conn) / 1e3).toFixed(1)} kPa across them. What it exhausts now goes up the stack unfiltered.`,
      });
      conn.exhaust = { ...conn.exhaust!, filter: { ...f, burst: true } };
      conn.resistanceCoeff -= f.formLoss;
    }
    return next;
  }
}
