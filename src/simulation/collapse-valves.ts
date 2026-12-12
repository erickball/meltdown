/**
 * In-line valves without a flow node of their own.
 *
 * A valve is a restriction, not a volume. It has a node today only because a
 * connection joins two nodes and the valve sits between two connections; that
 * node holds a valve body's worth of fluid plus half of each adjacent run, and
 * on a saturated drain or a steam tap it is a sliver sitting exactly on the
 * dome edge. Those slivers do not just force a small step - they defeat the
 * error estimate outright: on the Xe-100 preset at power, four steps in five
 * were being REJECTED (11272 of 14394 over 300 s), and folding the twelve
 * in-line valves takes that to 699 of 3697.
 *
 * The rule, with no size test in it:
 *  - A valve with exactly TWO connections is in-line. One of them carries its
 *    seat (connectedFlowPath). The body's fluid is contiguous with whatever
 *    is on the OTHER, open side, so the node's volume and contents join that
 *    neighbour, the open connection's run is added in series to the seat
 *    connection, and the node is gone.
 *  - A valve with any other number of connections is a header as well as a
 *    valve (two tube bundles joining at a stop valve) and keeps its node.
 *  - A neighbour that cannot take the body is left alone and reported: a
 *    boundary (the inventory would vanish) or a moving-boundary OTSG tube
 *    (its geometry is not the node volume alone).
 *
 * Everything that named the valve's node goes on working, because the valve
 * keeps a `bodyNodeId` pointing at its host and the consumers resolve through
 * `valveBodyNodeId()`: its wall's burst state, a controller sensing it, the
 * inspector. Nothing here searches objects for strings to rewrite.
 *
 * Returns what it did, so a probe can print it.
 */

import {
  SimulationState, FlowConnection, FlowNode, ControllerSignal, ValveState, CheckValveState,
} from './types';
import { connectionFrictionPassages } from './operators/connection-hydraulics';

export interface ValveCollapseReport {
  collapsed: Array<{ valveId: string; hostId: string; volume: number }>;
  kept: Array<{ valveId: string; reason: string }>;
}

/**
 * The flow node a valve's body fluid is in: the host it was folded into, or
 * its own node when it still has one.
 */
export function valveBodyNodeId(valve: ValveState | CheckValveState): string {
  return valve.bodyNodeId ?? valve.id;
}

export function collapseInlineValves(state: SimulationState): ValveCollapseReport {
  const report: ValveCollapseReport = { collapsed: [], kept: [] };
  const seats = new Map<string, { seatId: string | undefined; valve: ValveState | CheckValveState }>();
  for (const [id, v] of state.components.valves) seats.set(id, { seatId: v.connectedFlowPath, valve: v });
  if (state.components.checkValves) {
    for (const [id, v] of state.components.checkValves) seats.set(id, { seatId: v.connectedFlowPath, valve: v });
  }

  for (const [valveId, { seatId, valve }] of seats) {
    const node = state.flowNodes.get(valveId);
    if (!node) continue;
    const conns = state.flowConnections.filter(c => c.fromNodeId === valveId || c.toNodeId === valveId);
    if (conns.length !== 2) {
      report.kept.push({ valveId, reason: `${conns.length} connections (a header)` });
      continue;
    }
    const seat = conns.find(c => c.id === seatId);
    if (!seat) {
      report.kept.push({ valveId, reason: `seat connection '${seatId}' is not one of its two` });
      continue;
    }
    const open = conns[0] === seat ? conns[1] : conns[0];
    if (open.isBreakConnection || seat.isBreakConnection || open.openPort || seat.openPort) {
      report.kept.push({ valveId, reason: 'a break or an open nozzle is on it' });
      continue;
    }
    const hostId = open.fromNodeId === valveId ? open.toNodeId : open.fromNodeId;
    const host = state.flowNodes.get(hostId);
    if (!host) throw new Error(`[collapseInlineValves] ${valveId}: neighbour '${hostId}' has no flow node`);
    if (host.isBoundary) { report.kept.push({ valveId, reason: `open side is the boundary '${hostId}'` }); continue; }
    if (host.otsg) { report.kept.push({ valveId, reason: `open side is the OTSG tube '${hostId}'` }); continue; }
    const farId = seat.fromNodeId === valveId ? seat.toNodeId : seat.fromNodeId;
    if (farId === hostId) { report.kept.push({ valveId, reason: 'both sides are the same node' }); continue; }

    mergeContents(host, node);

    // The open run, in series with the seat's.
    //
    // INERTIA adds as L/A referred to the seat's bore, so the run's length
    // scales by the area ratio and goes on inertiaLength. FRICTION does not
    // transfer that way - the run is a wide pipe and the seat a narrow
    // throat - so the run becomes a friction passage carrying its OWN
    // diameter, area and roughness. Charging it as extra seat length instead
    // (which is what the first cut of this did) prices the run's wall
    // friction at the throat's bore, and f is Reynolds-dependent now, so that
    // is wrong by more than the diameter ratio.
    const openHostIsFrom = open.fromNodeId === hostId;
    const seatLeavesValve = seat.fromNodeId === valveId;
    const areaRatio = seat.flowArea / open.flowArea;
    // host -> valve along the open run is +open.elevation when the host is
    // its from-node. The seat wants host -> valve if it leaves the valve,
    // valve -> host if it arrives at it.
    const hostToValve = openHostIsFrom ? open.elevation : -open.elevation;
    seat.elevation += seatLeavesValve ? hostToValve : -hostToValve;
    seat.inertiaLength = (seat.inertiaLength ?? seat.length) + open.length * areaRatio;
    seat.resistanceCoeff += open.resistanceCoeff * areaRatio * areaRatio;
    // connectionFrictionPassages derives the run's bore the same way the
    // momentum equation does, including the defaults for an unspecified
    // pipe, so the passages it hands back describe exactly the wetted
    // geometry the open run had while it was a connection of its own.
    seat.frictionPassages = [
      ...(seat.frictionPassages ?? []),
      ...connectionFrictionPassages(open),
    ];
    const hostElevation = openHostIsFrom ? open.fromElevation : open.toElevation;
    const hostTolerance = openHostIsFrom ? open.fromPhaseTolerance : open.toPhaseTolerance;
    const hostOpening = openHostIsFrom ? open.fromOpeningHeight : open.toOpeningHeight;
    if (seatLeavesValve) {
      seat.fromNodeId = hostId;
      seat.fromElevation = hostElevation;
      seat.fromPhaseTolerance = hostTolerance;
      seat.fromOpeningHeight = hostOpening;
    } else {
      seat.toNodeId = hostId;
      seat.toElevation = hostElevation;
      seat.toPhaseTolerance = hostTolerance;
      seat.toOpeningHeight = hostOpening;
    }

    state.flowConnections = state.flowConnections.filter((c: FlowConnection) => c !== open);
    state.flowNodes.delete(valveId);
    valve.bodyNodeId = hostId;
    repointConnection(state, open.id, seat.id);
    repointNode(state, valveId, hostId);
    // The valve's metal now sees the fluid it is actually sitting in
    for (const cv of state.convectionConnections ?? []) {
      if (cv.flowNodeId === valveId) cv.flowNodeId = hostId;
    }
    report.collapsed.push({ valveId, hostId, volume: node.volume });
  }
  return report;
}

/**
 * The body takes the host's fluid: the host grows by the body's volume at its
 * own intensive state. (Adding the body's own initial contents instead put a
 * valve's default 350 K water - 130 kg of it - into a helium vessel.)
 */
function mergeContents(host: FlowNode, body: FlowNode): void {
  const factor = (host.volume + body.volume) / host.volume;
  host.volume += body.volume;
  host.fluid.mass *= factor;
  host.fluid.internalEnergy *= factor;
  if (host.fluid.gasVolume !== undefined) host.fluid.gasVolume *= factor;
  if (host.fluid.ncg) {
    for (const species of Object.keys(host.fluid.ncg)) {
      host.fluid.ncg[species as keyof typeof host.fluid.ncg]! *= factor;
    }
  }
}

/**
 * The valve's wall is still a pressure boundary - it just encloses the host's
 * fluid now. It keeps its own burst state, under its own id, with `nodeId`
 * moved to the host: two walls on one node, each with the thickness, rating
 * and material it was built with, and either free to be the one that goes.
 * The break it would open is named for the boundary, not the node, so the
 * host's own break and the valve's cannot collide.
 */
function repointNode(state: SimulationState, valveId: string, hostId: string): void {
  const burst = state.burstStates?.get(valveId);
  if (burst) burst.nodeId = hostId;

  // Controllers that measured the body measure the host. Only the kinds whose
  // targetId IS a flow node - the rest name a connection, a component or
  // nothing, and must not be touched.
  for (const ctl of state.components.controllers?.values() ?? []) {
    ctl.sensor = remapSignalNode(ctl.sensor, valveId, hostId);
    if (typeof ctl.setpoint === 'object') {
      ctl.setpoint = remapSignalNode(ctl.setpoint, valveId, hostId);
    }
    if ((ctl.actuator.kind === 'heater-power' || ctl.actuator.kind === 'governor-valve') &&
        ctl.actuator.targetId === valveId) {
      ctl.actuator.targetId = hostId;
    }
  }
}

/** The sensor kinds whose targetId is a FLOW NODE. The rest name a connection,
 *  a component or nothing, and must not be re-pointed at a node. */
const NODE_SENSOR_KINDS: ReadonlySet<string> = new Set([
  'node-level', 'node-pressure', 'node-temperature',
  'otsg-superheat-fraction', 'otsg-outlet-temperature',
]);

/**
 * Rebuild a signal tree with `mapLeaf` applied to every measurement in it.
 *
 * Structural recursion over the union - it descends the operators it knows and
 * touches only leaves, rather than searching objects for strings that happen to
 * equal an id. An expression tree is the one place a controller can hide a
 * reference, so this is where the re-pointing has to be exact.
 */
function mapSignalLeaves(
  sig: ControllerSignal,
  mapLeaf: (leaf: { op?: 'signal'; kind: string; targetId: string }) => ControllerSignal,
): ControllerSignal {
  if ('inputs' in sig) {
    return { ...sig, inputs: sig.inputs.map(i => mapSignalLeaves(i, mapLeaf)) };
  }
  if ('input' in sig) {
    return { ...sig, input: mapSignalLeaves(sig.input, mapLeaf) };
  }
  if (sig.op === 'const') return sig;
  return mapLeaf(sig);
}

/** Every flow-node reference to `from` now points at `to`. */
function remapSignalNode(sig: ControllerSignal, from: string, to: string): ControllerSignal {
  return mapSignalLeaves(sig, leaf =>
    NODE_SENSOR_KINDS.has(leaf.kind) && leaf.targetId === from
      ? { ...leaf, targetId: to } as ControllerSignal
      : leaf as ControllerSignal);
}

/** Everything that named the removed CONNECTION by id now names the seat's. */
function repointConnection(state: SimulationState, oldId: string, newId: string): void {
  // Recorded as well as re-pointed: the views are built from the design, which
  // still has a line for the run that is gone, so they ask by the old id.
  if (!state.collapsedConnections) state.collapsedConnections = new Map();
  state.collapsedConnections.set(oldId, newId);
  for (const pump of state.components.pumps.values()) {
    if (pump.connectedFlowPath === oldId) pump.connectedFlowPath = newId;
  }
  for (const valve of state.components.valves.values()) {
    if (valve.connectedFlowPath === oldId) valve.connectedFlowPath = newId;
  }
  for (const valve of state.components.checkValves?.values() ?? []) {
    if (valve.connectedFlowPath === oldId) valve.connectedFlowPath = newId;
  }
  for (const ctl of state.components.controllers?.values() ?? []) {
    ctl.sensor = remapSignalConnection(ctl.sensor, oldId, newId);
    if (typeof ctl.setpoint === 'object') {
      ctl.setpoint = remapSignalConnection(ctl.setpoint, oldId, newId);
    }
    if (ctl.feedforward?.targetId === oldId) ctl.feedforward.targetId = newId;
  }
}

/** Every flow-connection reference to `from` now points at `to`. */
function remapSignalConnection(sig: ControllerSignal, from: string, to: string): ControllerSignal {
  return mapSignalLeaves(sig, leaf =>
    leaf.kind === 'connection-flow' && leaf.targetId === from
      ? { ...leaf, targetId: to } as ControllerSignal
      : leaf as ControllerSignal);
}
