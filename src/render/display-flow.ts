/**
 * Which end's fluid is actually sitting in each pipe, for line colouring.
 *
 * A connection is drawn in the colour of its donor node, and the donor used
 * to be picked from the instantaneous sign of the mass flow. Plenty of real
 * lines sit at zero NET flow while sloshing hard: the stub between the
 * Xe-100 steam generator and its shut tube-leak valve fills and empties at a
 * few Hz, reversing ~38 times a second, which strobed that line between the
 * tube's steam colour and the valve body's water colour.
 *
 * The sign of the flow is the wrong question. What the line CONTAINS is the
 * right one, and that is a plug-flow ledger: the pipe holds flowArea*length
 * of fluid, whatever enters one end pushes the interface toward the other,
 * and the line only changes what it is full of once a whole pipe volume has
 * gone through. So track the interface and colour by the end that last
 * flushed the line. Sloshing that moves less than a pipe volume never
 * flushes anything, so the colour holds; a genuine reversal changes it after
 * exactly the time it takes to sweep the line, which is the physical answer.
 *
 * The interface saturates at the two pipe ends. That is geometry, not a
 * numerical clamp: fluid pushed into a line that is already full of that
 * fluid leaves the contents unchanged.
 *
 * This is display state only - it lives in the renderer, never in
 * SimulationState, so it cannot perturb the physics, saves, or replay.
 */

import type { Fluid } from '../types';
import type { SimulationState, FlowConnection, FlowNode } from '../simulation';
import { drawAtEnd, drawCompositionAt, zoneWaterShare, type DrawComposition } from '../simulation/operators/connection-hydraulics';
import { nodeGasVolume } from '../simulation/mixture-properties';
import { steamPartialPressurePa } from '../simulation/resume';
import { stateAtPh } from '../simulation/turbine-expansion';
import { P_CRITICAL, tempOfSubcooledU } from '../simulation/otsg';

/** Reusable scratch for the per-frame draw sampling below (one call per
 *  connection per frame; the result is consumed immediately). */
const drawScratch = {} as DrawComposition;

/** Which end of a connection the fluid in it came from. */
export type PipeEnd = 'from' | 'to';

interface LineState {
  /** Volume of the pipe (m³, measured from the "from" end) occupied by fluid
   *  that came from the "from" node. 0 = full of the "to" node's fluid. */
  fromVolume: number;
  /** The end that last flushed the line - i.e. the last end the interface
   *  reached. Held while the interface sits somewhere in between. */
  end: PipeEnd;
}

export class PipeContentsTracker {
  private lines = new Map<string, LineState>();
  /** Sim time the ledger was last advanced to (null = never). */
  private lastTime: number | null = null;
  private degenerateWarned = new Set<string>();

  /**
   * Advance every line's contents to this state's sim time.
   *
   * dt <= 0 means the sim is paused or history was scrubbed backwards; hold
   * the ledger rather than integrating a negative interval.
   */
  update(state: SimulationState): void {
    const dt = this.lastTime === null ? 0 : state.time - this.lastTime;
    this.lastTime = state.time;

    for (const conn of state.flowConnections) {
      const pipeVolume = conn.flowArea * conn.length;
      if (!(pipeVolume > 0)) {
        if (!this.degenerateWarned.has(conn.id)) {
          this.degenerateWarned.add(conn.id);
          console.error(`[PipeContentsTracker] ${conn.id} has no volume ` +
            `(flowArea=${conn.flowArea}, length=${conn.length}) - line colour falls ` +
            `back to the instantaneous flow direction and may flicker`);
        }
        this.lines.delete(conn.id);
        continue;
      }

      let line = this.lines.get(conn.id);
      if (!line) {
        // A line first seen while flowing is already full of its upstream
        // fluid; start it there rather than at some arbitrary midpoint
        const forward = conn.massFlowRate >= 0;
        line = { fromVolume: forward ? pipeVolume : 0, end: forward ? 'from' : 'to' };
        this.lines.set(conn.id, line);
        continue;
      }

      if (!(dt > 0)) continue;

      // Volumetric rate of what is entering the line, at the density of the
      // end it is entering from (a bottom nozzle draws liquid, a top one
      // vapor, so the draw density - not the node's bulk - sets how fast the
      // interface moves)
      const donor = state.flowNodes.get(conn.massFlowRate >= 0 ? conn.fromNodeId : conn.toNodeId);
      if (!donor) continue;
      const elevation = conn.massFlowRate >= 0 ? conn.fromElevation : conn.toElevation;
      const rho = drawCompositionAt(
        donor, elevation, conn.massFlowRate, undefined, undefined, drawScratch).rho;
      if (!(rho > 0)) continue;

      const swept = line.fromVolume + (conn.massFlowRate / rho) * dt;
      if (swept >= pipeVolume) {
        line.fromVolume = pipeVolume;
        line.end = 'from';
      } else if (swept <= 0) {
        line.fromVolume = 0;
        line.end = 'to';
      } else {
        line.fromVolume = swept;
      }
    }

    // Rebuilding the plant retires connection ids; drop the ones that went
    // away so the ledger cannot grow across construction/run cycles
    if (this.lines.size > state.flowConnections.length) {
      const live = new Set(state.flowConnections.map(c => c.id));
      for (const id of this.lines.keys()) {
        if (!live.has(id)) this.lines.delete(id);
      }
    }
  }

  /**
   * The end whose fluid this line is full of. Falls back to the flow
   * direction for a line the ledger cannot track (no volume) or has not seen
   * yet (first frame after a plant change).
   */
  donorEnd(conn: FlowConnection): PipeEnd {
    const line = this.lines.get(conn.id);
    if (line) return line.end;
    return conn.massFlowRate >= 0 ? 'from' : 'to';
  }

  /** Fraction of the line filled from its "from" end, for tests/debug. */
  fromFraction(conn: FlowConnection): number {
    const line = this.lines.get(conn.id);
    const pipeVolume = conn.flowArea * conn.length;
    if (!line || !(pipeVolume > 0)) return NaN;
    return line.fromVolume / pipeVolume;
  }
}

/**
 * The fluid a line is full of: what its donor node (the end `donorEnd` names)
 * gives up at the line's own nozzle, labelled for getFluidColor. Every view
 * colours its lines from this.
 *
 *  - A separated two-phase node feeds liquid from a bottom nozzle and vapour
 *    from a top one: the line is that phase, not the node's bulk mixture.
 *    `flow.currentFlowPhase` answers for the node the INSTANTANEOUS sign
 *    picked, the wrong end whenever the ledger disagrees, so the physics'
 *    draw sampler is asked about the donor actually chosen.
 *  - A once-through boiler tube is one node holding feedwater, boiling water
 *    and superheated steam, whose own temperature is an average no nozzle
 *    ever sees. Its line shows the state its axial profile has at the nozzle,
 *    the one the transport prices the draw at - so a steam line is the colour
 *    of the superheated steam in it.
 */
export function lineFluid(flow: FlowConnection, donor: FlowNode, end: PipeEnd): Fluid {
  // getFluidColor needs the node volume to recover NCG partial pressure, and
  // the steam partial said outright: a node's own `pressure` is the TOTAL,
  // which read as steam paints a helium line half steam (peach).
  const fluid: Fluid = {
    ...donor.fluid,
    volume: donor.volume,
    gasVolume: nodeGasVolume(donor),
    steamPressure: steamPartialPressurePa(donor),
    flowRate: flow.massFlowRate,
  };
  const forward = end === 'from';
  const elevation = forward ? flow.fromElevation : flow.toElevation;

  // (Above the critical pressure there is no dome and the tube has no sections)
  const tube = donor.otsg?.lastEval;
  if (tube && tube.P < P_CRITICAL) {
    const draw = drawCompositionAt(donor, elevation, flow.massFlowRate,
      forward ? flow.fromPhaseTolerance : flow.toPhaseTolerance,
      forward ? flow.fromOpeningHeight : flow.toOpeningHeight, drawScratch);
    if (!draw.hZone) throw new Error(`[lineFluid] ${flow.id}: boiler tube ${donor.id} gave a draw with no enthalpy`);
    const h = draw.wLiquid * draw.hZone[0] + draw.wMixture * draw.hZone[1] + draw.wVapor * draw.hZone[2];
    const at = stateAtPh(tube.P, h);
    fluid.phase = at.phase;
    fluid.quality = at.quality;
    // stateAtPh reads subcooled water as saturated: its temperature is in its energy
    fluid.temperature = at.phase === 'liquid' ? tempOfSubcooledU(at.u) : at.T;
    fluid.steamPressure = tube.P;
    return fluid;
  }

  if (fluid.phase === 'two-phase') {
    // The steam in the stream itself, not in the node: a drain under a froth
    // can carry a trace of it, and that is still a line full of water.
    const draw = drawAtEnd(donor, flow, forward, Math.abs(flow.massFlowRate), drawScratch, false);
    const steam = draw.wVapor * zoneWaterShare(donor, 'vapor');
    if (draw.wVapor === 0) { fluid.phase = 'liquid'; fluid.quality = 0; }
    else if (draw.wLiquid === 0) { fluid.phase = 'vapor'; fluid.quality = 1; }
    else fluid.quality = steam / (steam + draw.wLiquid);
  }
  return fluid;
}
