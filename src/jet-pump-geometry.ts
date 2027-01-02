/**
 * Jet pump geometry: a bank of jet pumps side by side, all on one drive line.
 * In each, a nozzle blows a fast stream down the middle of a throat, where it
 * drags the slower water round it along, and a diffuser turns the speed of the
 * two together back into pressure. No moving parts. What that does to the flow
 * is simulation/operators/jet-pump.ts; this is the shape.
 */

export interface JetPumpGeometry {
  id: string;
  /** Pumps in parallel. */
  units: number;
  /** Nozzle bore, m (one of the same area, where a nozzle has several holes). */
  nozzleDiameter: number;
  /** Bore of the throat (mixing tube), m. */
  throatDiameter: number;
  /** Bore at the diffuser's outlet, m. */
  outletDiameter: number;
  /** Nozzle to diffuser outlet, m. */
  height: number;
  /** Losses in velocity heads: of the jet, of the suction stream where it
   *  passes the nozzle, and (throat friction and diffuser) of the throat. */
  nozzleLoss: number;
  suctionLoss: number;
  diffuserLoss: number;
}

/** Share of the height the throat takes; the diffuser has the rest. */
export const THROAT_SHARE = 0.45;
/** Pump spacing over outlet bore, as drawn. */
const PITCH = 1.25;

function checked(j: JetPumpGeometry): JetPumpGeometry {
  const bad = (what: string): never => { throw new Error(`[JetPump] '${j.id}': ${what}.`); };
  if (!(j.units >= 1)) bad(`has ${j.units} pumps`);
  if (!(j.nozzleDiameter > 0)) bad(`has nozzles ${j.nozzleDiameter} m across`);
  if (!(j.throatDiameter > j.nozzleDiameter)) bad(`has a throat ${j.throatDiameter} m across round a nozzle of ${j.nozzleDiameter} m; nothing could get past the nozzle`);
  if (!(j.outletDiameter >= j.throatDiameter)) bad(`has a diffuser that narrows, from ${j.throatDiameter} m to ${j.outletDiameter} m`);
  if (!(j.height > 0)) bad(`is ${j.height} m long`);
  for (const k of ['nozzleLoss', 'suctionLoss', 'diffuserLoss'] as const) if (!(j[k] >= 0)) bad(`has a ${k} of ${j[k]}`);
  if (!(j.diffuserLoss < 1)) bad(`loses ${j.diffuserLoss} of the throat's velocity head; at 1 or more its diffuser recovers nothing`);
  return j;
}

const disc = (d: number): number => Math.PI * d * d / 4;

/** The outline of one pump, from its foot up: bore at each height, m. */
export function jetPumpOutline(j: { height: number; throatDiameter: number; outletDiameter: number }): Array<{ z: number; bore: number }> {
  const neck = (1 - THROAT_SHARE) * j.height, mouth = Math.min(0.05 * j.height, j.throatDiameter);
  return [
    { z: 0, bore: j.outletDiameter }, { z: neck, bore: j.throatDiameter },
    { z: j.height - mouth, bore: j.throatDiameter },
    // (the bell the suction goes in by, and no wider than its neighbours leave room for)
    { z: j.height, bore: Math.min(1.5 * j.throatDiameter, j.outletDiameter) },
  ];
}

/** Areas of all the pumps together, m2. */
export function jetPumpAreas(j: JetPumpGeometry): { nozzle: number; suction: number; throat: number; outlet: number } {
  checked(j);
  const nozzle = j.units * disc(j.nozzleDiameter), throat = j.units * disc(j.throatDiameter);
  return { nozzle, suction: throat - nozzle, throat, outlet: j.units * disc(j.outletDiameter) };
}

/** Water in the throats and diffusers, m3. */
export function jetPumpVolume(j: JetPumpGeometry): number {
  const { throat, outlet } = jetPumpAreas(j);
  return j.height * (THROAT_SHARE * throat + (1 - THROAT_SHARE) * (throat + outlet + Math.sqrt(throat * outlet)) / 3);
}

/** How the pumps stand: in a straight row, or round a ring (the annulus of a
 *  reactor vessel, whose middle is then the component's position). */
export interface JetPumpLayout {
  units: number;
  outletDiameter: number;
  /** Diameter of the ring their middles stand on, m; 0 or absent = a row. */
  ringDiameter?: number;
  /** Where on the ring the bank's middle is, degrees round from the right towards the back. */
  ringAngle?: number;
}

/** Where each stands, from the component's position, m. */
export function jetPumpPositions(j: JetPumpLayout): Array<{ x: number; y: number }> {
  const pitch = PITCH * j.outletDiameter, R = (j.ringDiameter ?? 0) / 2;
  const along = Array.from({ length: j.units }, (_, k) => pitch * (k - (j.units - 1) / 2));
  if (!(R > 0)) return along.map(x => ({ x, y: 0 }));
  // (the chord between neighbours is the pitch)
  const step = 2 * Math.asin(pitch / (2 * R)), middle = (j.ringAngle ?? 0) * Math.PI / 180;
  if (!(step * j.units <= 2 * Math.PI * (1 + 1e-9))) {
    throw new Error(`[JetPump] ${j.units} pumps ${j.outletDiameter} m across do not fit round a ring of ${2 * R} m.`);
  }
  return along.map(s => ({ x: R * Math.cos(middle + step * s / pitch), y: R * Math.sin(middle + step * s / pitch) }));
}

/** Width they take up about the component's position, m. */
export function jetPumpBankWidth(j: JetPumpLayout): number {
  return 2 * Math.max(...jetPumpPositions(j).map(p => Math.max(Math.abs(p.x), Math.abs(p.y)))) + j.outletDiameter;
}

/** From the component's position to the middle of the bank, as seen from in front. */
function middleOf(j: JetPumpLayout): number {
  return (j.ringDiameter ?? 0) / 2 * Math.cos((j.ringAngle ?? 0) * Math.PI / 180);
}

export type JetPumpPort = 'drive' | 'suction' | 'discharge';

export function jetPumpPortKind(id: string, portId: string): JetPumpPort {
  for (const kind of ['drive', 'suction', 'discharge'] as const) if (portId.endsWith(`-${kind}`)) return kind;
  throw new Error(`[JetPump] '${id}': port '${portId}' is not a drive, a suction or a discharge.`);
}

/** Drive and suction at the top, discharge at the foot. */
export function jetPumpPorts(id: string, j: JetPumpLayout & { height: number; throatDiameter: number }): Array<{
  id: string; position: { x: number; y: number }; direction: 'in' | 'out';
}> {
  const x = middleOf(j), { height } = j;
  return [
    { id: `${id}-drive`, position: { x, y: -height / 2 }, direction: 'in' },
    { id: `${id}-suction`, position: { x: x + j.throatDiameter / 2, y: -height / 2 }, direction: 'in' },
    { id: `${id}-discharge`, position: { x, y: height / 2 }, direction: 'out' },
  ];
}

/** Height over the pump's foot at which a port opens, m. */
export function jetPumpPortElevation(j: { height: number }, port: JetPumpPort): number {
  return port === 'discharge' ? 0 : j.height;
}
