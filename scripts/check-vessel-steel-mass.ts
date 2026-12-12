/**
 * A reactor vessel's thermal mass: derived from its drawn wall by default,
 * taken from a stated weight when the design gives one.
 *
 * A wall node's heat capacity is normally its surface times its PRESSURE
 * wall, which misses the flanges, nozzle reinforcements, shell tapers and
 * bolted closure a real vessel carries - and on a transient where the vessel
 * is the heat sink, that steel is most of the answer. `shellSteelMass` and
 * `headSteelMass` let a preset state the published weights instead. What must
 * NOT change with them is the geometry: the convection areas are what the
 * fluid and the cavity see, and characteristicLength is what heat has to
 * cross.
 */
import * as fs from 'fs';
import { buildSimFromPlantJson, test, assert, assertBetween, report } from './lib/sim-harness';

const PRESET = 'src/presets/htgr.json';
const raw = () => JSON.parse(fs.readFileSync(PRESET, 'utf-8'));

function vessel(plant: any): any {
  const entry = (plant.components as Array<[string, any]>).find(([, c]) => c.type === 'reactorVessel');
  assert(!!entry, `${PRESET} must hold a reactorVessel for this test`);
  return entry![1];
}

/**
 * The whole wall's mass, summed over the nodes it is divided into through its
 * thickness. A wall thicker than what diffuses into it over the reference
 * transient is meshed as `<id>-wall` (the wetted face) plus `<id>-wall-2..N`
 * going outward - see wallSegmentThicknesses - so the first node alone is a
 * slice, not the wall. These tests are about how much steel the wall HAS,
 * which is the sum; where the heat goes is a different question and the
 * conduction chain's business.
 */
function wallMass(state: { thermalNodes: Map<string, { id: string; mass: number }> }, id: string): number {
  let total = 0;
  for (const [nodeId, node] of state.thermalNodes) {
    if (nodeId === `${id}-wall` || nodeId.startsWith(`${id}-wall-`)) total += node.mass;
  }
  return total;
}

test('a vessel with no stated weight keeps the mass its drawn wall gives', () => {
  const plant = raw();
  const rv = vessel(plant);
  const s = buildSimFromPlantJson(plant).state;
  const wall = s.thermalNodes.get(`${rv.id}-wall`);
  assert(!!wall, 'the vessel must have a wall thermal node');
  // Cylinder at the bore over the full height, plus one head term, times the
  // wall and 7850 kg/m3 - the long-standing derivation.
  const r = rv.innerDiameter / 2;
  const area = Math.PI * rv.innerDiameter * rv.height + 2 * Math.PI * r * r;
  const expected = area * rv.wallThickness * 7850;
  assertBetween(wallMass(s, rv.id), 0.99 * expected, 1.01 * expected, 'derived wall mass (kg)');
  assert(!s.thermalNodes.has(`${rv.id}-head`), 'no closure node without a stated head weight');
});

test('stated weights set the heat capacity and leave the geometry alone', () => {
  const plant = raw();
  const rv = vessel(plant);
  const before = buildSimFromPlantJson(plant).state;
  const derived = wallMass(before, rv.id);

  // Arbitrary round weights, chosen only to be positive and clearly unlike
  // the derived mass. Nothing here is a real vessel's weight: the test is
  // about which number the node takes, not about what any design weighs.
  const SHELL = 500e3, HEAD = 200e3, HEAD_T = 0.3;
  rv.shellSteelMass = SHELL;
  rv.headSteelMass = HEAD;
  rv.headThickness = HEAD_T;
  const s = buildSimFromPlantJson(plant).state;

  const wall = s.thermalNodes.get(`${rv.id}-wall`)!;
  const head = s.thermalNodes.get(`${rv.id}-head`);
  assert(!!head, 'a stated head weight must give the closure its own node');
  const statedTotal = wallMass(s, rv.id);
  assert(Math.abs(statedTotal - SHELL) < 1e-6 * SHELL,
    `wall took ${statedTotal} kg across its slices, not the stated ${SHELL}`);
  assert(head!.mass === HEAD, `head took ${head!.mass} kg, not the stated ${HEAD}`);
  assert(statedTotal !== derived, 'the stated weight must actually displace the derived one');

  // The wall still conducts across its real wall, not across a thickness
  // back-figured from the weight; the closure conducts across its own plate.
  // Each slice's conduction length is its OWN thickness - that is the point of
  // meshing the wall - so the geometry the stated weight must leave alone is
  // the total: the slices have to add back up to the wall that was drawn.
  let meshed = 0;
  for (const [nodeId, node] of s.thermalNodes) {
    if (nodeId === `${rv.id}-wall` || nodeId.startsWith(`${rv.id}-wall-`)) {
      meshed += node.characteristicLength;
    }
  }
  assert(Math.abs(meshed - rv.wallThickness) < 1e-9,
    `the wall's slices span ${meshed} m, not the ${rv.wallThickness} m wall that was drawn`);
  assert(head!.characteristicLength === HEAD_T,
    `head conduction length is ${head!.characteristicLength}, not the stated ${HEAD_T} m plate`);

  // The head's area comes OFF the shell rather than being counted in both
  const r = rv.innerDiameter / 2;
  const headArea = 2 * Math.PI * r * r;
  const shellArea = Math.PI * rv.innerDiameter * rv.height;
  assertBetween(wall.surfaceArea!, 0.99 * shellArea, 1.01 * shellArea, 'shell area less the head (m2)');
  assertBetween(head!.surfaceArea!, 0.99 * headArea, 1.01 * headArea, 'closure area (m2)');

  // Both faces of the closure are wired: its own gas inside, the cavity out
  const ids = s.convectionConnections.map(c => c.id);
  for (const want of [`convection-${rv.id}-head`, `convection-${rv.id}-head-outer`]) {
    assert(ids.includes(want), `the closure needs its ${want} face`);
  }
});

test('a stated weight that is not a weight fails loudly', () => {
  for (const bad of [0, -1]) {
    const plant = raw();
    vessel(plant).shellSteelMass = bad;
    let threw = '';
    try {
      buildSimFromPlantJson(plant);
    } catch (e) {
      threw = e instanceof Error ? e.message : String(e);
    }
    assert(/shellSteelMass/.test(threw),
      `shellSteelMass ${bad} must throw about the weight, got ${threw || 'no error'}`);
  }
});

report('Vessel Steel Mass Suite');
