/**
 * The fluid standing at one of a boiler tube's nozzles.
 *
 * A moving-boundary tube is one flow node holding water, boiling froth and
 * superheated steam end to end, so the node's own temperature is an average
 * that is found nowhere in it: 305-350 C on the Xe-100, with 565 C steam at
 * the outlet. Anything that touches the tube's fluid at ONE place - the line
 * it feeds, the metal of a valve sitting on that line - has to ask for the
 * state there.
 *
 * It is the state the transport prices a draw through that nozzle at, so the
 * steam a wall is heated by, the steam a view draws and the steam that leaves
 * are the same steam.
 */

import { FlowConnection, FlowNode } from '../types';
import { drawAtEnd, DrawComposition } from './connection-hydraulics';
import { stateAtPh } from '../turbine-expansion';
import { P_CRITICAL, tempOfSubcooledU } from '../otsg';

export interface NozzleFluid {
  pressure: number;                          // Pa
  temperature: number;                       // K
  phase: 'liquid' | 'two-phase' | 'vapor';
  quality: number;
  v: number;                                 // m3/kg
  u: number;                                 // J/kg
}

const scratch = {} as DrawComposition;

/**
 * What `flow` draws, or would draw, off `node` at its `forward` (from-node)
 * or other end. Undefined when the node has no sections to tell apart: it is
 * not a boiler tube, the tube has not been evaluated yet, or it is above the
 * critical pressure - its own state is then the state everywhere in it.
 */
export function nozzleFluid(node: FlowNode, flow: FlowConnection, forward: boolean): NozzleFluid | undefined {
  const tube = node.otsg?.lastEval;
  if (!tube || !(tube.P < P_CRITICAL)) return undefined;
  const draw = drawAtEnd(node, flow, forward, flow.massFlowRate, scratch);
  if (!draw.hZone) throw new Error(`[nozzleFluid] ${flow.id}: boiler tube ${node.id} gave a draw with no enthalpy`);
  const h = draw.wLiquid * draw.hZone[0] + draw.wMixture * draw.hZone[1] + draw.wVapor * draw.hZone[2];
  const at = stateAtPh(tube.P, h);
  return {
    pressure: tube.P, phase: at.phase, quality: at.quality, v: at.v, u: at.u,
    // stateAtPh reads subcooled water as saturated: its temperature is in its energy and pressure
    temperature: at.phase === 'liquid' ? tempOfSubcooledU(at.u, tube.P) : at.T,
  };
}

/**
 * `node` as something that touches it only at that nozzle finds it: a node
 * filled with the nozzle's fluid, under an id of its own (`id`), as wide as
 * the line. The node itself where nozzleFluid has nothing to add.
 */
export function nodeAtNozzle(node: FlowNode, flow: FlowConnection, id: string): FlowNode {
  const at = nozzleFluid(node, flow, flow.fromNodeId === node.id);
  if (!at) return node;
  const mass = node.volume / at.v;
  return {
    ...node, id, otsg: undefined,
    flowArea: flow.flowArea, hydraulicDiameter: flow.hydraulicDiameter,
    fluid: {
      ...node.fluid, pressure: at.pressure, temperature: at.temperature, phase: at.phase, quality: at.quality,
      mass, internalEnergy: mass * at.u, gasVolume: at.phase === 'liquid' ? 0 : node.volume,
    },
  };
}
