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
 *  - A valve with exactly TWO connections is in-line. The body's fluid is
 *    contiguous with BOTH sides of an open valve, so either neighbour can
 *    take the node's volume and contents; the other connection survives,
 *    carries the valve, and takes the absorbed run's geometry in series.
 *    The open side (the one not holding connectedFlowPath) is tried first,
 *    and the seat side is the fallback - which of the two is "the seat" is
 *    preset ordering, not a fact about the valve, because the factory
 *    assigns connectedFlowPath to whichever connection it processed last.
 *  - A valve with any other number of connections is a header as well as a
 *    valve (two tube bundles joining at a stop valve) and keeps its node.
 *  - A neighbour that cannot take the body is skipped, and the node is kept
 *    only if NEITHER can: a moving-boundary OTSG tube (its geometry is not
 *    the node volume alone), or a boundary once the last-resort pass below
 *    has also declined it. The Xe-100 MSIVs are the case that needs the
 *    fallback - OTSG tube on the open side, ordinary main-steam pipe on the
 *    seat side - and leaving them unfolded cost 1402 of 2574 step rejections
 *    on the SGTR preset.
 *  - If neither side can host, a BOUNDARY side is taken as a last resort,
 *    discarding the body's volume instead of carrying it across. A boundary
 *    is an infinite reservoir at a prescribed pressure, so there is nothing
 *    to conserve into and nothing to grow; the body's geometry still goes to
 *    the survivor in full. Tried last, never in competition with a real node.
 *    The Xe-100 SG reliefs are this case - OTSG tube one side, atmosphere the
 *    other - and were the plant's largest single source of rejected steps.
 *
 * Everything that named the valve's node goes on working, because the valve
 * keeps a `bodyNodeId` pointing at its host and the consumers resolve through
 * `valveBodyNodeId()`: its wall's burst state, a controller sensing it, the
 * inspector. Nothing here searches objects for strings to rewrite.
 *
 * Returns what it did, so a probe can print it.
 *
 * KNOWN ASYMMETRY: THE FOLD IS STATIC, VALVE STATE IS NOT.
 *
 * This runs once at build time (factory.ts, next to the connection-endpoint
 * check), so a body is assigned to one neighbour for the life of the run. That
 * is exact while the valve is OPEN, which is the case the choice is argued
 * from - the body's fluid really is contiguous with both sides. It stops being
 * exact the moment the seat SHUTS: the body is then sealed on one side of the
 * restriction, and the host it was folded into may be the other one.
 *
 * Note what is and is not wrong here. The model has never known which side of
 * its seat a valve body sits on, because `connectedFlowPath` is assigned to
 * whichever connection the factory processed last - so the physical question
 * the shut valve asks has no answer in the data, and never did. The static
 * fold does not introduce the ambiguity; it makes it visible, and it fixes a
 * coin-flip answer at build time rather than leaving the node to hold a state
 * of its own.
 *
 * Where it bites, on xe100-chute: the scenario sets val-msiv-1 and -2 to
 * position 0 at t = 400 s ("steam generator isolated"), and from then on their
 * walls follow pipe-ms-1 down as the steam line depressurises - by
 * construction, since that is the node they were folded into - where a body
 * upstream of a shut seat would still be seeing steam-generator pressure.
 * (The t = 400 s close is read off the preset; the wall divergence follows
 * from the fold and has not been measured over a run.)
 * It UNDER-loads the wall rather than over-loading
 * it, and the body is rated 165 bar either way, so the burst it could miss is
 * one the plant is not close to. Left alone deliberately (simulator-26 and
 * heap-notes-inventory-99 both reviewed it and agree) - but it is a real
 * non-conservatism in a burst analysis, so do not read a quiet wall on a shut
 * valve as evidence the wall is safe.
 *
 * For the Xe-100 MSIVs specifically this asymmetry is NEW as of the seat-side
 * fallback: they previously kept their own node and so sensed their own
 * pressure in both valve states. The twelve valves that already folded have
 * always had it.
 *
 * The fix, if it is ever worth it, is not a dynamic fold - re-folding mid-run
 * would move inventory between nodes and the solver would see mass appear and
 * vanish. It is to give the valve a SIDE: have the factory record which of its
 * two connections the body physically sits on, instead of letting preset order
 * decide, and fold to that side.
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

    // WHICH NEIGHBOUR TAKES THE BODY. Either one can: the body's fluid is
    // contiguous with both sides of a valve that is open, and which of the two
    // connections is "the seat" is not a physical fact about the valve - the
    // factory assigns connectedFlowPath to whichever of its connections it
    // processed last (see the two branches that both overwrite it), so it is
    // preset ordering. So the fold tries the open side FIRST, to keep the
    // long-standing choice for every plant that already folded, and falls
    // back to the seat side when the open side cannot host.
    //
    // That fallback is what lets the Xe-100 MSIVs fold. Their open side is a
    // moving-boundary OTSG tube, whose geometry is not the node volume alone,
    // so they were kept - leaving two ~0.2 m3 bodies passing full steam flow
    // (a ~0.3 s residence time) on the main steam line. The closure error is
    // measured relative to node inventory, so those slivers drove the error
    // controller: on the SGTR preset they were 1402 of 2574 step rejections,
    // and giving them the seat side's pipe as a host removes essentially all
    // of that. Exactly the failure this module was written for - see the
    // header - just reached through the one exclusion that had no fallback.
    const candidates: Array<{ absorbed: FlowConnection; survivor: FlowConnection }> = [
      { absorbed: open, survivor: seat },
      { absorbed: seat, survivor: open },
    ];
    let chosen: { absorbed: FlowConnection; survivor: FlowConnection; host: FlowNode; hostId: string } | null = null;
    const why: string[] = [];
    for (const { absorbed, survivor } of candidates) {
      const id = absorbed.fromNodeId === valveId ? absorbed.toNodeId : absorbed.fromNodeId;
      const h = state.flowNodes.get(id);
      if (!h) throw new Error(`[collapseInlineValves] ${valveId}: neighbour '${id}' has no flow node`);
      const side = absorbed === open ? 'open' : 'seat';
      if (h.isBoundary) { why.push(`${side} side is the boundary '${id}'`); continue; }
      if (h.otsg) { why.push(`${side} side is the OTSG tube '${id}'`); continue; }
      const otherId = survivor.fromNodeId === valveId ? survivor.toNodeId : survivor.fromNodeId;
      if (otherId === id) { why.push('both sides are the same node'); continue; }
      chosen = { absorbed, survivor, host: h, hostId: id };
      break;
    }
    // LAST RESORT: A BOUNDARY HOST, WHICH DISCARDS THE BODY'S VOLUME.
    //
    // Only reached when NEITHER side can host, so every fold that worked
    // before still picks the node it picked before - a boundary must not win
    // a contest against a real node, because a real node carries the volume
    // across and a boundary cannot.
    //
    // A boundary can host because a boundary's state is PRESCRIBED, not
    // integrated: it is an infinite reservoir at a fixed pressure, so there is
    // nothing to conserve into. mergeContents is skipped (see below) and the
    // body's 'inventory would vanish' - which is exactly right for the volume
    // on the discharge side of a seat, and is the one case where vanishing is
    // not a loss. The body's GEOMETRY still transfers to the survivor in full,
    // by the same inertia/friction/elevation arithmetic as any other fold, and
    // that is the part the momentum equation actually reads.
    //
    // This is what lets the Xe-100 SG reliefs fold: OTSG tube on the open side
    // and atmosphere on the seat side, so both the open-side rule and the
    // seat-side fallback refuse them, and they stayed as 0.1 m3 DEAD-END nodes
    // on a 176 bar once-through tube - between them the plant's largest single
    // source of rejected steps (2083 attributed to closure:val-msv-1 alone).
    // It is also the more faithful topology for a spring relief, most of whose
    // casing volume sits downstream of the disc, in the huddling chamber and
    // the outlet: a SHUT relief should hang no dead volume off the tube at all.
    if (!chosen) {
      for (const { absorbed, survivor } of candidates) {
        const id = absorbed.fromNodeId === valveId ? absorbed.toNodeId : absorbed.fromNodeId;
        const h = state.flowNodes.get(id);
        if (!h) throw new Error(`[collapseInlineValves] ${valveId}: neighbour '${id}' has no flow node`);
        if (!h.isBoundary) continue;
        const otherId = survivor.fromNodeId === valveId ? survivor.toNodeId : survivor.fromNodeId;
        if (otherId === id) continue;
        chosen = { absorbed, survivor, host: h, hostId: id };
        break;
      }
    }
    if (!chosen) {
      report.kept.push({ valveId, reason: why.join('; ') });
      continue;
    }
    const { absorbed, survivor, host, hostId } = chosen;
    // The survivor carries the valve from here on, whichever it started as.
    valve.connectedFlowPath = survivor.id;

    // A boundary has no volume to grow and no inventory to scale - its state is
    // prescribed. Growing it would be meaningless at best; scaling the mass of
    // an 'infinite' reservoir by a valve body's volume ratio is nonsense.
    if (!host.isBoundary) mergeContents(host, node);

    // The absorbed run, in series with the survivor's.
    //
    // INERTIA adds as L/A referred to the SURVIVOR's bore, so the run's length
    // scales by the area ratio and goes on inertiaLength. FRICTION does not
    // transfer that way - the run is a wide pipe and the survivor a narrow
    // throat - so the run becomes a friction passage carrying its OWN
    // diameter, area and roughness. Charging it as extra survivor length
    // instead (which is what the first cut of this did) prices the run's wall
    // friction at the throat's bore, and f is Reynolds-dependent now, so that
    // is wrong by more than the diameter ratio.
    const absorbedHostIsFrom = absorbed.fromNodeId === hostId;
    const survivorLeavesValve = survivor.fromNodeId === valveId;
    const areaRatio = survivor.flowArea / absorbed.flowArea;
    // host -> valve along the absorbed run is +absorbed.elevation when the
    // host is its from-node. The survivor wants host -> valve if it leaves
    // the valve, valve -> host if it arrives at it.
    const hostToValve = absorbedHostIsFrom ? absorbed.elevation : -absorbed.elevation;
    survivor.elevation += survivorLeavesValve ? hostToValve : -hostToValve;
    survivor.inertiaLength = (survivor.inertiaLength ?? survivor.length) + absorbed.length * areaRatio;
    survivor.resistanceCoeff += absorbed.resistanceCoeff * areaRatio * areaRatio;
    // connectionFrictionPassages derives the run's bore the same way the
    // momentum equation does, including the defaults for an unspecified
    // pipe, so the passages it hands back describe exactly the wetted
    // geometry the absorbed run had while it was a connection of its own.
    survivor.frictionPassages = [
      ...(survivor.frictionPassages ?? []),
      ...connectionFrictionPassages(absorbed),
    ];
    const hostElevation = absorbedHostIsFrom ? absorbed.fromElevation : absorbed.toElevation;
    const hostTolerance = absorbedHostIsFrom ? absorbed.fromPhaseTolerance : absorbed.toPhaseTolerance;
    const hostOpening = absorbedHostIsFrom ? absorbed.fromOpeningHeight : absorbed.toOpeningHeight;
    if (survivorLeavesValve) {
      survivor.fromNodeId = hostId;
      survivor.fromElevation = hostElevation;
      survivor.fromPhaseTolerance = hostTolerance;
      survivor.fromOpeningHeight = hostOpening;
    } else {
      survivor.toNodeId = hostId;
      survivor.toElevation = hostElevation;
      survivor.toPhaseTolerance = hostTolerance;
      survivor.toOpeningHeight = hostOpening;
    }

    state.flowConnections = state.flowConnections.filter((c: FlowConnection) => c !== absorbed);
    state.flowNodes.delete(valveId);
    valve.bodyNodeId = hostId;
    repointConnection(state, absorbed.id, survivor.id);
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
