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
  assertBetween(wall!.mass, 0.99 * expected, 1.01 * expected, 'derived wall mass (kg)');
  assert(!s.thermalNodes.has(`${rv.id}-head`), 'no closure node without a stated head weight');
});

test('stated weights set the heat capacity and leave the geometry alone', () => {
  const plant = raw();
  const rv = vessel(plant);
  const before = buildSimFromPlantJson(plant).state;
  const derived = before.thermalNodes.get(`${rv.id}-wall`)!.mass;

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
  assert(wall.mass === SHELL, `wall took ${wall.mass} kg, not the stated ${SHELL}`);
  assert(head!.mass === HEAD, `head took ${head!.mass} kg, not the stated ${HEAD}`);
  assert(wall.mass !== derived, 'the stated weight must actually displace the derived one');

  // The wall still conducts across its real wall, not across a thickness
  // back-figured from the weight; the closure conducts across its own plate.
  assert(wall.characteristicLength === rv.wallThickness,
    `wall conduction length is ${wall.characteristicLength}, not the ${rv.wallThickness} m wall`);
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
