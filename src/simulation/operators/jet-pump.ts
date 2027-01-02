/**
 * Jet pumps: what the drive and suction streams do to each other in the throat.
 *
 * The pump's body (throat and diffuser) is a flow node; the drive and suction
 * are ordinary lines into it. Three planes lie between the end of those lines
 * and the body:
 *
 *   1  the nozzle's mouth, where both streams run side by side at one
 *      pressure p0: the jet through the nozzle's area An, the suction through
 *      what is left of the throat's, As = At - An
 *   2  the throat's end, mixed, at pm
 *   3  the diffuser's outlet, at the body's pressure P
 *
 * Bernoulli with a loss to plane 1, conservation of momentum across the mixing,
 * and Bernoulli with a loss to plane 3 (q is a velocity head, rho V^2 / 2):
 *
 *   Pd - p0 = (1 + Kn) qd        Ps - p0 = (1 + Ks) qs
 *   p0 At + Wd Vd + Ws Vs = pm At + Wt Vt
 *   P - pm = (1 - Kt) qt
 *
 * so each line meets, between its end and the body,
 *
 *   Pi - P = (1 + Ki) qi - (Wd Vd + Ws Vs) / At + (1 + Kt) qt
 *
 * That is the whole model. Nothing in it is a pump curve: the textbook curve of
 * head ratio against flow ratio is what comes out (test-jet-pump.ts), and with
 * the drive stopped what is left is a loss.
 *
 * EITHER WAY ROUND. The jet goes down the throat whatever becomes of it after:
 * with the suction blowing backwards it is stopped there and turned back up
 * past the nozzle, and the throat feels all its momentum. The slower suction
 * stream, where it leaves by a nozzle that is drawing backwards, turns into it
 * at its mouth, and only the share that goes on, W / Ws, pushes. A stream going
 * out has first to gain its speed, at the inlet's loss, and then loses it in the
 * line, the same (1 + K) q the other way. What is sucked back up through the
 * diffuser comes to the mouth with the diffuser's loss and no push of its own:
 *
 *   Pi - P = sign(Wi) (1 + Ki) qi - push - Kt qt          (throat flow backwards)
 *
 * No way round does the pump give out more mechanical energy than it is given
 * (test-jet-pump.ts tries them all). Counting the momentum of every stream
 * whatever became of it did: a suction stream let out through the nozzle raised
 * the body above its own total pressure.
 */
import type { FlowConnection, FlowNode, SimulationState } from '../types';

export interface JetPumpState {
  nozzleArea: number;     // m2, all pumps of the bank together
  throatArea: number;     // m2, likewise
  nozzleLoss: number;     // velocity heads
  suctionLoss: number;
  diffuserLoss: number;
}

export type JetStream = 'drive' | 'suction';

/** Flow into the throat and density, of each stream. */
export interface JetFlows {
  drive: number; suction: number;            // kg/s, into the throat
  rhoDrive: number; rhoSuction: number;      // kg/m3
  rhoThroat: number;
}

export function streamArea(j: JetPumpState, stream: JetStream): number {
  return stream === 'drive' ? j.nozzleArea : j.throatArea - j.nozzleArea;
}

/**
 * Pressure each stream loses between the end of its line and the body (Pa,
 * negative where the pump lifts it), and how that changes with each flow:
 * slope.drive.suction is what the drive line meets per kg/s of suction.
 */
export function jetPumpDrop(j: JetPumpState, f: JetFlows): {
  drive: number; suction: number;
  slope: Record<JetStream, Record<JetStream, number>>;
} {
  const At = j.throatArea, W = f.drive + f.suction;
  const own = (w: number, rho: number, A: number, K: number): { dP: number; d: number; push: number; dPush: number } => {
    const per = 1 / (rho * A), into = w > 0 ? 1 : 0;
    return {
      dP: (1 + K) * w * Math.abs(w) * per / (2 * A), d: (1 + K) * Math.abs(w) * per / A,
      push: into * w * w * per / At, dPush: into * 2 * w * per / At,
    };
  };
  const d = own(f.drive, f.rhoDrive, j.nozzleArea, j.nozzleLoss);
  const s = own(f.suction, f.rhoSuction, At - j.nozzleArea, j.suctionLoss);
  const per = 1 / (f.rhoThroat * At * At);
  // The suction's push counts for the share of it that goes on down the throat
  const turned = f.drive < 0 && f.suction > 0;
  const on = turned ? Math.max(0, W / f.suction) : 1;
  const onByDrive = turned && W > 0 ? 1 / f.suction : 0, onBySuction = turned && W > 0 ? -f.drive / (f.suction * f.suction) : 0;
  const k = W > 0 ? 1 + j.diffuserLoss : -j.diffuserLoss;
  // Pressure at the nozzle's mouth over the body's
  const mouth = k * W * W * per / 2 - d.push - on * s.push;
  const byDrive = k * W * per - d.dPush - onByDrive * s.push;
  const bySuction = k * W * per - on * s.dPush - onBySuction * s.push;
  return {
    drive: d.dP + mouth, suction: s.dP + mouth,
    slope: { drive: { drive: d.d + byDrive, suction: bySuction }, suction: { drive: byDrive, suction: s.d + bySuction } },
  };
}

/** The lines into a jet pump's throat. `sign` is +1 where the line runs towards it. */
export function jetPumpLines(state: SimulationState, node: FlowNode): Array<{ conn: FlowConnection; stream: JetStream; sign: 1 | -1 }> {
  const out: Array<{ conn: FlowConnection; stream: JetStream; sign: 1 | -1 }> = [];
  for (const conn of state.flowConnections) {
    if (conn.jetStream === undefined) continue;
    if (conn.toNodeId === node.id) out.push({ conn, stream: conn.jetStream, sign: 1 });
    else if (conn.fromNodeId === node.id) out.push({ conn, stream: conn.jetStream, sign: -1 });
  }
  return out;
}

/** The jet pump whose throat a line runs into, if any. */
export function jetPumpOf(state: SimulationState, conn: FlowConnection): FlowNode | undefined {
  if (conn.jetStream === undefined) return undefined;
  const to = state.flowNodes.get(conn.toNodeId), from = state.flowNodes.get(conn.fromNodeId);
  const node = to?.jetPump ? to : from?.jetPump ? from : undefined;
  if (!node) throw new Error(`[JetPump] '${conn.id}' is the ${conn.jetStream} of a jet pump, and neither end of it is one`);
  return node;
}

/**
 * The two streams as the lines have them, `rho` what each is carrying. The throat holds what comes into it, each in its share; where
 * nothing does, what the body holds (`body`, its density).
 */
export function jetPumpFlows(
  body: number, lines: ReadonlyArray<{ flow: number; rho: number; stream: JetStream }>,
): JetFlows {
  const f = { drive: 0, suction: 0 }, rho = { drive: 0, suction: 0 };
  let inMass = 0, inVolume = 0;
  for (const stream of ['drive', 'suction'] as const) {
    let mass = 0, volume = 0;
    for (const l of lines) {
      if (l.stream !== stream) continue;
      f[stream] += l.flow;
      mass += Math.abs(l.flow);
      volume += Math.abs(l.flow) / l.rho;
    }
    rho[stream] = mass > 0 ? mass / volume : lines.find(l => l.stream === stream)?.rho ?? body;
    if (f[stream] > 0) { inMass += f[stream]; inVolume += f[stream] / rho[stream]; }
  }
  // (back up through the diffuser)
  const back = -(f.drive + f.suction);
  if (back > 0) { inMass += back; inVolume += back / body; }
  return { ...f, rhoDrive: rho.drive, rhoSuction: rho.suction, rhoThroat: inMass > 0 ? inMass / inVolume : body };
}
