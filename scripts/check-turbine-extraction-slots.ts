/**
 * A turbine's extraction SLOTS: the path from the edit dialog's bar fields to
 * the stage chain the simulation expands through.
 *
 *   npx tsx scripts/check-turbine-extraction-slots.ts
 *
 * The slot list is enumerated in four places - the dialog field definitions,
 * the dialog read path, the create path and the update path - and nothing
 * made them agree until TURBINE_EXTRACTION_SLOTS. Each of the properties
 * below is one they disagreed about, or would have:
 *
 *  1. The dialog offers exactly TURBINE_EXTRACTION_SLOTS fields, and the
 *     create path turns every one of them into a connectable port.
 *  2. A slot's id is stable: slot 4 is always 'extraction-4', whatever
 *     pressure it holds and whatever order the slots were filled in. The
 *     array is pressure-sorted, so id and array position are NOT the same
 *     thing, and the read path has to go by id. Filling the slots BACKWARDS
 *     (slot 1 lowest) is the case that catches a read path using the index.
 *  3. Zeroing a slot removes its port; a slot that still carries piping
 *     refuses rather than orphaning the connection.
 *  4. The simulation chains one stage node per port in falling pressure
 *     order, for a count the UI never used to be able to produce (5).
 */

import { componentDefinitions } from '../src/construction/component-config';
import { readComponentOption } from '../src/construction/component-properties';
import { ConstructionManager } from '../src/construction/construction-manager';
import { createSimulationFromPlant } from '../src/simulation/factory';
import {
  PlantState, ExtractionPort,
  TURBINE_EXTRACTION_SLOTS, turbineExtractionSlots, extractionSlotField, extractionSlotPortId,
} from '../src/types';

let failures = 0;
function check(ok: boolean, msg: string) {
  if (!ok) { console.log(`  FAIL  ${msg}`); failures++; }
}

function newManager(): { plantState: PlantState; manager: ConstructionManager } {
  const plantState: PlantState = {
    components: new Map(), connections: [], simTime: 0, simSpeed: 1, isPaused: true,
  };
  return { plantState, manager: new ConstructionManager(plantState) };
}

function defaultsFor(type: string): Record<string, any> {
  const def = (componentDefinitions as Record<string, any>)[type];
  const props: Record<string, any> = {};
  for (const o of def.options ?? []) {
    if (o.type !== 'calculated') props[o.name] = o.default;
  }
  return props;
}

/** Build a turbine with the given slot -> bar map applied. */
function buildTurbine(slotBar: Record<number, number>) {
  const { plantState, manager } = newManager();
  const props = defaultsFor('turbine-generator');
  for (const [slot, bar] of Object.entries(slotBar)) props[extractionSlotField(Number(slot))] = bar;
  const id = manager.createComponent({
    type: 'turbine-generator', name: 'tg', position: { x: 0, y: 0 }, properties: props,
  });
  if (!id) throw new Error('[check-turbine-extraction-slots] could not create the turbine');
  return { plantState, manager, id, turbine: plantState.components.get(id) as Record<string, any> };
}

const ports = (t: Record<string, any>): ExtractionPort[] => (t.extractionPorts ?? []) as ExtractionPort[];
const portObjects = (t: Record<string, any>) =>
  (t.ports as Array<{ id: string }>).filter(p => p.id.includes('-extraction-'));

// ---------------------------------------------------------------------------
// 1. Every slot the dialog offers becomes a port
// ---------------------------------------------------------------------------
console.log(`\n=== The dialog's ${TURBINE_EXTRACTION_SLOTS} slots all become ports ===`);
{
  const fields = (componentDefinitions as Record<string, any>)['turbine-generator'].options
    .filter((o: { name: string }) => /^extraction\d+Pressure$/.test(o.name));
  check(fields.length === TURBINE_EXTRACTION_SLOTS,
    `dialog must offer ${TURBINE_EXTRACTION_SLOTS} extraction fields, offers ${fields.length}`);

  // The Xe-100 conventional island's five bleeds, highest slot first
  const design: Record<number, number> = { 1: 29.511, 2: 14.304, 3: 5.773, 4: 1.968, 5: 0.5039 };
  const { turbine } = buildTurbine(design);
  check(ports(turbine).length === TURBINE_EXTRACTION_SLOTS,
    `${TURBINE_EXTRACTION_SLOTS} nonzero slots must give that many ports, gave ${ports(turbine).length}`);
  check(portObjects(turbine).length === TURBINE_EXTRACTION_SLOTS,
    `...and that many connectable Port objects, gave ${portObjects(turbine).length}`);
  for (const slot of turbineExtractionSlots()) {
    const port = ports(turbine).find(p => p.id === extractionSlotPortId(slot));
    check(port !== undefined && Math.abs(port.pressure - design[slot] * 1e5) < 1,
      `slot ${slot} must carry ${design[slot]} bar, carries ${port ? port.pressure / 1e5 : 'nothing'}`);
    const read = readComponentOption(extractionSlotField(slot), turbine, 0);
    check(Math.abs(read - design[slot]) < 1e-6,
      `dialog must read slot ${slot} back as ${design[slot]} bar, reads ${read}`);
  }
  console.log('  ' + ports(turbine).map(p => `${p.id}=${(p.pressure / 1e5).toFixed(3)} bar`).join('  '));
}

// ---------------------------------------------------------------------------
// 2. Slot ids are stable under pressure order, not array order
// ---------------------------------------------------------------------------
console.log('\n=== Slot id survives the pressure sort (slots filled backwards) ===');
{
  // Deliberately ASCENDING: slot 1 is the lowest-pressure bleed, so the
  // pressure-sorted array runs slot N first and array index != slot number.
  const ascending: Record<number, number> = {};
  turbineExtractionSlots().forEach((slot, i) => { ascending[slot] = 0.5 + i * 7; });
  const { turbine } = buildTurbine(ascending);

  check(ports(turbine)[0].id === extractionSlotPortId(TURBINE_EXTRACTION_SLOTS),
    `array must be pressure-sorted, so slot ${TURBINE_EXTRACTION_SLOTS} comes first, got ${ports(turbine)[0].id}`);
  for (const slot of turbineExtractionSlots()) {
    const read = readComponentOption(extractionSlotField(slot), turbine, 0);
    check(Math.abs(read - ascending[slot]) < 1e-6,
      `slot ${slot} holds ${ascending[slot]} bar but the dialog reads ${read} - read path is using the array index`);
  }
  console.log('  ' + ports(turbine).map(p => `${p.id}=${(p.pressure / 1e5).toFixed(3)} bar`).join('  '));
}

// ---------------------------------------------------------------------------
// 3. Zeroing a slot removes its port, unless piping is still on it
// ---------------------------------------------------------------------------
console.log('\n=== Zeroing a slot removes its port; a connected one refuses ===');
{
  const design: Record<number, number> = { 1: 29.511, 2: 14.304, 3: 5.773, 4: 1.968, 5: 0.5039 };
  const { manager, id, turbine } = buildTurbine(design);

  manager.updateComponent(id, { [extractionSlotField(3)]: 0 });
  check(ports(turbine).length === TURBINE_EXTRACTION_SLOTS - 1,
    `zeroing slot 3 must leave ${TURBINE_EXTRACTION_SLOTS - 1} ports, left ${ports(turbine).length}`);
  check(!ports(turbine).some(p => p.id === extractionSlotPortId(3)), 'slot 3 must be gone');
  for (const slot of [1, 2, 4, 5]) {
    check(ports(turbine).some(p => p.id === extractionSlotPortId(slot)),
      `slot ${slot} must survive an edit to slot 3`);
  }

  // Put piping on slot 5 and try to zero it
  const port5 = (turbine.ports as Array<{ id: string; connectedTo?: string }>)
    .find(p => p.id.endsWith(extractionSlotPortId(5)));
  if (!port5) throw new Error('[check-turbine-extraction-slots] slot 5 port missing');
  port5.connectedTo = 'some-heater-shell';
  const refused = manager.updateComponent(id, { [extractionSlotField(5)]: 0 });
  check(refused === false, 'zeroing a slot that still carries piping must refuse');
  check(ports(turbine).some(p => p.id === extractionSlotPortId(5)),
    'a refused edit must leave slot 5 in place');
  console.log(`  ${ports(turbine).length} ports after removing slot 3; slot 5 held by its piping`);
}

// ---------------------------------------------------------------------------
// 4. The simulation chains one stage per port, in falling pressure order
// ---------------------------------------------------------------------------
console.log('\n=== Five slots build five stage nodes in falling pressure order ===');
{
  const design: Record<number, number> = { 1: 29.511, 2: 14.304, 3: 5.773, 4: 1.968, 5: 0.5039 };
  const { plantState, id, turbine } = buildTurbine(design);
  // ratedSteamFlow is what fitTurbineStageNozzles sizes the nozzle rows from
  check(turbine.ratedSteamFlow > 0, 'the turbine must carry a rated steam flow for its nozzles to be sized');

  const sim = createSimulationFromPlant(plantState);
  const stages = [...sim.flowNodes.values()].filter(n => n.id.startsWith(`${id}-extraction-`));
  check(stages.length === TURBINE_EXTRACTION_SLOTS,
    `expected ${TURBINE_EXTRACTION_SLOTS} stage nodes, got ${stages.length}`);
  for (let i = 1; i < stages.length; i++) {
    check(stages[i].fluid.pressure < stages[i - 1].fluid.pressure,
      `stage ${i} (${stages[i].id}) must sit below stage ${i - 1} (${stages[i - 1].id}) in pressure`);
  }
  console.log('  ' + stages.map(s => `${s.id}=${(s.fluid.pressure / 1e5).toFixed(3)} bar`).join('  '));
}

console.log(failures === 0
  ? '\nTurbine extraction slot check PASSED'
  : `\nTurbine extraction slot check FAILED (${failures} failure(s))`);
if (failures > 0) process.exit(1);
