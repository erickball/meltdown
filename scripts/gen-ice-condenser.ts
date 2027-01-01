/**
 * Writes src/presets/ice-condenser.json: the 4-loop PWR (w4loop.json) in an
 * ice-condenser containment, loosely Sequoyah.
 *
 *   npx tsx scripts/gen-ice-condenser.ts
 *
 * The plant is the w4loop as it stands; only what is inside the containment
 * moves, to leave room for the ring of ice, and lines that no longer reach are
 * longer. See docs/ice-condenser.md for
 * where each number comes from, and which are only remembered.
 */
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { iceCondenserPorts, iceCondenserSizes } from '../src/ice-condenser-geometry';
import { buildingWalls } from '../src/simulation/wall-sizing';
import { lengthenLines } from './lib/lengthen-lines';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'presets');
const plant = JSON.parse(fs.readFileSync(path.join(DIR, 'w4loop.json'), 'utf-8'));
const components = new Map<string, any>(plant.components);
const get = (id: string): any => {
  const c = components.get(id);
  if (!c) throw new Error(`the w4loop has no ${id}`);
  return c;
};
const round = (v: number): number => Math.round(v * 1000) / 1000;
const CX = 48, CY = 80;                                    // the reactor
const stand = (id: string, x: number, y: number): void => { get(id).position = { x: round(CX + x), y: round(CY + y) }; };

// --- The containment: 12 psig, in two rooms --------------------------------
// Reinforced concrete, as D.C. Cook's is, where Sequoyah's is a bare steel
// shell: a building here is one material throughout, and the deck between the
// rooms would be two metres of solid steel.
const DECK = 12, DECK_THICKNESS = 2, HEIGHT = 37.5;
const AIR = { N2: 0.78, O2: 0.21, Ar: 0.009 };
const bui = get('bui-1');
Object.assign(bui, {
  label: 'Ice Condenser Containment',
  diameter: 35, height: HEIGHT, floors: [DECK], floorThickness: [DECK_THICKNESS],
  steelFraction: 0.012, steelForm: 'rebar', pressureRating: 0.83,
  ports: ['east', 'plenum', 'dome', 'sump', 'deck-under', 'deck-over', 'fan-in', 'fan-out', 'spray'].map((name, k) =>
    ({ id: `bui-1-${name}`, position: { x: k % 2 ? -17.5 : 17.5, y: 0 }, direction: 'both' })),
});
bui.wallThickness = buildingWalls({ ...bui, nqa1: true }, bui.pressureRating).wall;

// --- The loops, drawn in to 14 m from the middle ----------------------------
const lay = (id: string, a: { x: number; y: number }, offA: number, b: { x: number; y: number }, offB: number): void => {
  const L = Math.hypot(b.x - a.x, b.y - a.y), ux = (b.x - a.x) / L, uy = (b.y - a.y) / L;
  const p = get(id);
  p.position = { x: round(a.x + ux * offA), y: round(a.y + uy * offA) };
  p.endPosition = { x: round(b.x - ux * offB), y: round(b.y - uy * offB) };
  const dx = p.endPosition.x - p.position.x, dy = p.endPosition.y - p.position.y;
  p.length = round(Math.hypot(dx, dy, p.endElevation - p.elevation));
  p.rotation = Math.atan2(dy, dx);
  p.ports[1].position.x = p.length;
};
for (const [i, sx, sy] of [[1, 1, -1], [2, -1, -1], [3, 1, 1], [4, -1, 1]] as const) {
  for (const id of [`sg-${i}`, `hx-${i}`, `sep-${i}`]) stand(id, 8.5 * sx, 7 * sy);
  stand(`pump-${i}`, 10.5 * sx, 1.8 * sy);
  const sg = get(`sg-${i}`).position, pump = get(`pump-${i}`).position, rv = get('rv-1').position;
  lay(`pipe-cb-1-hx-${i}`, rv, 2.42, sg, 2.25);
  lay(`pipe-hx-${i}-pump-${i}`, sg, 2.25, pump, 0.72);
  lay(`pipe-pump-${i}-rv-1`, pump, 0.72, rv, 2.42);
}
// The pressurizer comes up through the gap in the ring, on the south side
stand('pzr-1', 1, -11); get('pzr-1').elevation = 9;
stand('val-spray-1', -1.5, -12); get('val-spray-1').elevation = 19;
stand('val-porv-1', -0.5, -13.5); get('val-porv-1').elevation = 22;
stand('val-srv-1', 2.5, -13.5); get('val-srv-1').elevation = 22;
stand('prt-1', 5, -13.5);
stand('acc-1', -9.5, 12.2); stand('acc-2', -4, 14.8); stand('acc-3', 4, 14.8); stand('acc-4', 9.5, 12.2);
stand('val-acccv-1', -5.5, 11); stand('val-acccv-2', -2.5, 12); stand('val-acccv-3', 2.5, 12); stand('val-acccv-4', 5.5, 11);
stand('val-break-1', 0, 9.5);

// --- The ice ----------------------------------------------------------------
const ice: any = {
  id: 'ice-1', type: 'iceCondenser', label: 'Ice Condenser', position: { x: CX, y: CY }, rotation: 0, elevation: 9.5,
  outerDiameter: 34.8, bedWidth: 3.5, arc: 300, height: 17.6, bedHeight: 14.6,
  basketCount: 1944, basketDiameter: 0.305, iceMass: 1.04e6, iceTemperature: 265,
  inletDoorPressure: 48, outletDoorPressure: 48, fillLevel: 0,
  fluid: { temperature: 265, pressure: 250, phase: 'vapor', quality: 1, flowRate: 0 },
  initialNcg: AIR, nqa1: true, containedBy: 'bui-1',
};
ice.ports = iceCondenserPorts(ice);
components.set(ice.id, ice);
const line = (from: string, fromPort: string, fromElevation: number, to: string, toPort: string, toElevation: number,
  flowArea: number, length: number, more: object = {}): void => {
  plant.connections.push({ fromComponentId: from, fromPortId: `${from}-${fromPort}`, toComponentId: to, toPortId: `${to}-${toPort}`,
    fromElevation, toElevation, flowArea, length, ...more });
};
line('bui-1', 'plenum', 11, 'ice-1', 'inlet', 1.5, 84, 1);
line('ice-1', 'outlet', 17.6, 'bui-1', 'dome', 28, 120, 1);
line('ice-1', 'drain', 0, 'bui-1', 'sump', 0.5, 1.4, 9);
// What gets by the ice, and the way spray water runs back down: the gaps and drains in the deck
line('bui-1', 'deck-under', DECK - 0.05, 'bui-1', 'deck-over', DECK + DECK_THICKNESS + 0.02, 0.3, 2.2);

// --- Air return fans and spray, off until someone starts them ---------------
const machine = (id: string, label: string, x: number, y: number, elevation: number, more: object): void => {
  components.set(id, {
    id, type: 'pump', label, position: { x, y }, rotation: 0, elevation, running: false, speed: 1, orientation: 'left-right',
    ports: [{ id: `${id}-inlet`, position: { x: -0.4, y: 0 }, direction: 'in' }, { id: `${id}-outlet`, position: { x: 0.4, y: 0 }, direction: 'out' }],
    dischargeCheck: true, nqa1: true, ...more,
  });
};
for (const [k, x] of [[1, -5], [2, 5]] as const) {
  const id = `fan-${k}`;
  // 40,000 cfm of air against a few inches of water
  machine(id, `Air Return Fan ${'AB'[k - 1]}`, CX + x, CY - 2, DECK + DECK_THICKNESS + 0.5, {
    diameter: 1.5, ratedFlow: 22, ratedHead: 150, dischargeCheckPressure: 50, pressureRating: 5, initialFill: 'dry', containedBy: 'bui-1',
    fluid: { temperature: 293, pressure: 2000, phase: 'vapor', quality: 1, flowRate: 0 }, initialNcg: AIR,
  });
  line('bui-1', 'fan-in', 26, id, 'inlet', 0, 1.8, 14);
  line(id, 'outlet', 0, 'bui-1', 'fan-out', 6, 1.8, 12);
}
// Both trains as one: 2 x 4750 gpm to a ring header under the dome
machine('cs-pump-1', 'Containment Spray Pump', 15, 126, 0, {
  diameter: 0.6, ratedFlow: 600, ratedHead: 130, pressureRating: 25,
  fluid: { temperature: 300, pressure: 1e5, phase: 'liquid', quality: 0, flowRate: 0 },
});
line('rwst-1', 'bottom', 0.2, 'cs-pump-1', 'inlet', 0, 0.2, 30, { toPhaseTolerance: 0 });
line('cs-pump-1', 'outlet', 0, 'bui-1', 'spray', 34, 0.07, 70);

plant._comment = 'The 4-loop PWR of w4loop.json in an ice-condenser containment, loosely Sequoyah: 12 psig design pressure, ' +
  'lower and upper compartments, 1,944 baskets of ice between them. Scenario levers: val-break-1 (LOCA), fan-1 and fan-2 ' +
  '(air return), cs-pump-1 (spray). Generated by scripts/gen-ice-condenser.ts.';
plant.components = [...components];
// The loops and their boilers have moved away from what the w4loop pipes them to
lengthenLines(plant.components, plant.connections);
fs.writeFileSync(path.join(DIR, 'ice-condenser.json'), JSON.stringify(plant, null, 1) + '\n');
const s = iceCondenserSizes(ice);
console.log(`bed ${s.freeVolume.toFixed(0)} m3 free, ${s.freeFlowArea.toFixed(0)} m2 of ${s.planArea.toFixed(0)} open, ` +
  `${s.basketArea.toFixed(0)} m2 of baskets, packed to ${s.packing.toFixed(0)} kg/m3; wall ${bui.wallThickness.toFixed(2)} m`);
