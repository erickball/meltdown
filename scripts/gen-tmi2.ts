/**
 * Writes src/presets/tmi2.json: a Babcock & Wilcox 177-fuel-assembly plant,
 * loosely Three Mile Island Unit 2, with the accident of 28 March 1979 as its
 * scenario.
 *
 *   npx tsx scripts/gen-tmi2.ts [outFile] [--no-settle]
 *
 * What makes this plant different from the other PWR presets, and the accident
 * what it was:
 *
 *  - Two once-through steam generators, reactor coolant straight DOWN the
 *    tubes, which hold a few tens of tonnes of water and boil dry within a
 *    couple of minutes of losing feed.
 *  - Hot legs that climb over the top of the boilers and boilers that stand
 *    low beside the reactor (the "lowered loop"). Steam that collects at the
 *    top of the hot legs stops natural circulation once the pumps are off.
 *  - A pressurizer on a surge line with a dip in it, and a relief valve on
 *    its steam space that lifts as designed and then does not shut. Nothing
 *    in the scenario opens it: the pressure does.
 *
 * docs/tmi2.md says where each number comes from, which are only remembered,
 * and how the run compares with what happened.
 *
 * The plant is first written at its design point by hand, then run without the
 * accident until it is steady, and the state it settles to is what is saved
 * (as switching the app to construction mode would), so the scenario can start
 * a minute in. The JSON is this script's output: change the plant here.
 */
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { heatExchangerPorts } from '../src/construction/construction-manager';
import { lengthenLines } from './lib/lengthen-lines';
import { buildSimFromPlantJson } from './lib/sim-harness';
import { writeSimulationStateToPlant } from '../src/simulation/resume';
import { separatorBankWidth, separatorPorts } from '../src/separator-geometry';
import { buildingWalls } from '../src/simulation/wall-sizing';
import type { Connection, PlantComponent, PlantState } from '../src/types';
import type { ScenarioAction, ScenarioEvent } from '../src/simulation/scenario-types';

const args = process.argv.slice(2);
const OUT = args.find(a => !a.startsWith('--')) ??
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'presets', 'tmi2.json');
const SETTLE_SECONDS = args.includes('--no-settle') ? 0 : 600;

const components: [string, any][] = [];
const connections: any[] = [];
const add = (id: string, c: Record<string, unknown>): void => { components.push([id, { id, rotation: 0, ...c }]); };
const port = (id: string, x = 0, y = 0, direction = 'both') => ({ id, position: { x, y }, direction });
const connect = (from: string, fromPort: string, fromElevation: number, to: string, toPort: string, toElevation: number,
  more: Record<string, unknown> = {}): void => {
  connections.push({
    fromComponentId: from, fromPortId: from.startsWith('turbine') ? fromPort : `${from}-${fromPort}`,
    toComponentId: to, toPortId: to === 'atmosphere' ? 'environment' : to.startsWith('turbine') ? toPort : `${to}-${toPort}`,
    fromElevation, toElevation, ...more,
  });
};
const round = (v: number, n = 3): number => +v.toFixed(n);

// ---------------------------------------------------------------- design point
const POWER = 2772e6;             // W, licensed
const P_RCS = 14.96e6;            // Pa (2155 psig)
const T_HOT = 592, T_COLD = 565;  // K (606 F, 557 F)
const LOOP_FLOW = 4340;           // kg/s through each of the four pumps
const P_STEAM = 5.0e6;            // Pa
const T_STEAM = 537;
const liquid = (temperature: number, pressure: number) => ({ temperature, pressure, phase: 'liquid', quality: 0, flowRate: 0 });
const steam = (temperature: number, pressure: number) => ({ temperature, pressure, phase: 'vapor', quality: 1, flowRate: 0 });
const BOILING = (quality: number) => ({ temperature: T_STEAM, pressure: P_STEAM, phase: 'two-phase', quality, flowRate: 0 });
const AIR = { N2: 0.78, O2: 0.21, Ar: 0.009 };
const HOT = liquid(T_HOT, P_RCS), COLD = liquid(T_COLD, P_RCS);
const CONDENSATE = liquid(306, 5000), TANK_WATER = liquid(300, 1e5);

// Heights above the containment floor (m). What matters is how they stand to
// each other: the boilers' lower tube sheets below the core, the pumps level
// with the reactor nozzles, the hot legs over everything.
const RV_BASE = 3, NOZZLE = 9.7, VENT = 11, SG_BASE = 3.5, SG_TUBES = 15.9, SG_HEAD = 1.5, SG_BORE = 3.3, SG_HEIGHT = 17.4, HOT_LEG_TOP = 23, PUMP = 9.5;
/** 9 m3, as half a sphere the width of the tube sheet holds with the nozzles. */
const HEAD_BASE = 0.35, HEAD_HEIGHT = 1.45, HEAD_BORE = 2.8;
/** Between the nozzles of the lower head and the pumps' inlets. */
const LEG_BASE = HEAD_BASE + 0.35, LEG_HEIGHT = PUMP + 0.355 - LEG_BASE;

// ---------------------------------------------------------------- containment
const bui: any = {
  type: 'building', label: 'Containment', position: { x: 48, y: 80 }, elevation: 0,
  shape: 'cylinder', height: 48, diameter: 39.6, steelForm: 'rebar', steelFraction: 0.05,
  pressureRating: 4.1, fillLevel: 0, ports: [port('bui-1-east', 19.8)],
  fluid: { ...steam(300, 101325) }, initialNcg: AIR, nqa1: true,
};
bui.wallThickness = round(buildingWalls(bui, bui.pressureRating).wall);
add('bui-1', bui);
const inside = { containedBy: 'bui-1', nqa1: true };

// ------------------------------------------------------------ reactor and core
add('rv-1', {
  type: 'reactorVessel', label: 'Reactor Vessel', position: { x: 48, y: 80 }, elevation: RV_BASE,
  innerDiameter: 4.35, wallThickness: 0.22, height: 11.8, pressureRating: 172, fillLevel: 1,
  barrelDiameter: 3.7, barrelThickness: 0.05, barrelBottomGap: 1, barrelTopGap: 1,
  bottomPenetrations: 52, bottomPenetrationDiameter: 0.025, coreBarrelId: 'cb-1',
  ports: [port('rv-1-cold-leg-1', 2.2, 0.8), port('rv-1-cold-leg-2', 2.2, -0.8), port('rv-1-cold-leg-3', -2.2, 0.8),
    port('rv-1-cold-leg-4', -2.2, -0.8), port('rv-1-core-in', 0, 2), port('rv-1-vent', 1.5, -2)],
  fluid: COLD, ...inside,
});
add('cb-1', {
  type: 'coreBarrel', label: 'Core', position: { x: 48, y: 80 }, elevation: RV_BASE + 1,
  innerDiameter: 3.6, thickness: 0.05, height: 9.8, bottomGap: 1, topGap: 1,
  // 177 assemblies of 208 rods; 2.57% average enrichment, first cycle
  fuelRodCount: 8, actualFuelRodCount: 36816, fuelTemperature: 900, activeFuelHeight: 3.66, coreBottomElevation: 1.1,
  controlRodCount: 4, controlRodPosition: 0.9, initializeCritical: true, excessReactivity: 0.03, controlRodWorth: 0.09,
  thermalPower: POWER, initialPower: 0.97 * POWER, decayHeatPower: 0.97 * POWER, coolantDensityCoeff: 0.0002,
  // Four levels: in one piece the wet foot of the rods would cool their dry tops
  axialNodes: 4,
  ports: [port('cb-1-inlet', 0, 4.9), port('cb-1-outlet', 0, -4.9), port('cb-1-vent', 1.8, -2)],
  fluid: HOT, nqa1: true, containedBy: 'rv-1',
});
connect('rv-1', 'core-in', 0.5, 'cb-1', 'inlet', 0, { flowArea: 5.5, length: 1, resistanceCoeff: 8, initialFlowRate: 4 * LOOP_FLOW });

// ----------------------------------------------------------------------- loops
/** A pipe from one point to another; its nozzles are at the middle of its bore. */
function pipe(id: string, label: string, a: [number, number, number], b: [number, number, number], diameter: number,
  length: number, fluid: object, more: object): void {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  add(id, {
    type: 'pipe', label, position: { x: a[0], y: a[1] }, rotation: Math.atan2(dy, dx), elevation: a[2],
    endPosition: { x: b[0], y: b[1] }, endElevation: b[2], diameter, thickness: round(Math.max(0.005, diameter * 0.053)), length,
    ports: [port(`${id}-left`), port(`${id}-right`, length)], fluid, ...more,
  });
}
const RCS = { pressureRating: 172, ...inside };
/** m3. Left out, a pump gets the volume of its suction and discharge pipes as well, which
 *  are drawn here: 17.6 m3 each, and 30 t of water still in them once the pumps were off. */
const RCP_CASING = 3;
const loop = (k: number) => ({ resistanceCoeff: k, initialFlowRate: LOOP_FLOW });
for (const [n, name, side] of [[1, 'A', 1], [2, 'B', -1]] as const) {
  const x = (d: number) => 48 + side * d;
  const hx = `hx-${n}`, sg = `sg-${n}`, sep = `sep-${n}`, at = { x: x(12), y: 80 };
  // The boiler as the other PWR presets build theirs: a vessel, the bundle in
  // its shroud, and something to part the steam from the water. A real OTSG has
  // no separators - its upper tubes boil the last of the water away - but a
  // shell here is one mixed space, which would send water out with the steam.
  add(sg, {
    type: 'tank', label: `OTSG ${name} Vessel`, position: at, elevation: SG_BASE, width: SG_BORE, height: SG_HEIGHT, fillLevel: 0.6, pressureRating: 76,
    ports: [port(`${sg}-feedwater`, side * SG_BORE / 2, 0), port(`${sg}-efw`, side * SG_BORE / 2, -SG_HEIGHT * 0.4),
      port(`${sg}-downcomer`, -SG_BORE / 2, SG_HEIGHT / 2 - 0.3), port(`${sg}-separator-drain`, -SG_BORE / 2, 1.5 - SG_HEIGHT / 2)],
    fluid: BOILING(0), ...inside,
  });
  add(hx, {
    type: 'heatExchanger', label: `OTSG ${name}`, position: at, elevation: SG_BASE,
    width: 3.0, height: SG_TUBES, orientation: 'vertical', hxType: 'straight', tubeCount: 15531, tubeOD: 0.0159, plenumLength: SG_HEAD,
    material: 'alloy-800h', pressureRating: 76, tubePressureRating: 172, shellPressureRating: 20,
    ports: heatExchangerPorts({ id: hx, isVertical: true, hxType: 'straight', shellDiameter: 3.0, shellLength: SG_TUBES, plenumLength: SG_HEAD, bundleCount: 1 }),
    primaryFluid: COLD, secondaryFluid: BOILING(0.2), nqa1: true, containedBy: sg,
  });
  const bank = separatorBankWidth(19, 0.45);
  add(sep, {
    type: 'separator', label: `OTSG ${name} Steam Drying`, position: at, elevation: SG_BASE + SG_TUBES, units: 19, barrelDiameter: 0.45, height: 1.3, vaneAngle: 45,
    lossCoefficient: 3, skimmerFraction: 0.3, width: bank, fillLevel: 0.25, pressureRating: 20, ports: separatorPorts(sep, bank, 1.3),
    fluid: BOILING(0.2), nqa1: true, containedBy: sg,
  });
  connect(sg, 'downcomer', 0.3, hx, 'shell-1', 0.3, { flowArea: 1.2, length: 3, resistanceCoeff: 3, initialFlowRate: 2000 });
  connect(hx, 'shell-2', SG_TUBES - 1, sep, 'inlet', 0, { fromOpeningHeight: 2, flowArea: 3, length: 2, resistanceCoeff: 1, initialFlowRate: 2000 });
  connect(sep, 'drain', 0.2, sg, 'separator-drain', SG_TUBES, { flowArea: 0.9, length: 2, resistanceCoeff: 3, initialFlowRate: 1500 });
  // The hot leg: up the side of the reactor, over the bend and down into the boiler's head
  pipe(`pipe-riser-${n}`, `Hot Leg ${name} Riser`, [x(2.6), 80, NOZZLE], [x(8.5), 80, HOT_LEG_TOP], 0.914, 16, HOT, RCS);
  pipe(`pipe-bend-${n}`, `Hot Leg ${name} Bend`, [x(8.5), 80, HOT_LEG_TOP], [x(12), 80, SG_BASE + SG_TUBES + SG_HEAD], 0.914, 5, HOT, RCS);
  connect('cb-1', 'outlet', NOZZLE - RV_BASE - 1, `pipe-riser-${n}`, 'left', 0.457, { resistanceCoeff: 0.5, initialFlowRate: 2 * LOOP_FLOW });
  connect(`pipe-riser-${n}`, 'right', 0.457, `pipe-bend-${n}`, 'left', 0.457, { resistanceCoeff: 0.2, initialFlowRate: 2 * LOOP_FLOW });
  connect(`pipe-bend-${n}`, 'right', 0.457, hx, 'tube-top', SG_TUBES + SG_HEAD, { resistanceCoeff: 0.8, initialFlowRate: 2 * LOOP_FLOW });
  // The boiler's lower head. (The tube side of a heat exchanger here is the bore of its tubes and no
  // more, so its heads have to be their own.) It lies under where the pumps spill over: water
  // condensed in the boiler gathers in it, and is lost to the core, until it has filled.
  const head = `sg-head-${n}`;
  add(head, {
    type: 'tank', label: `OTSG ${name} Lower Head`, position: at, elevation: HEAD_BASE, width: HEAD_BORE, height: HEAD_HEIGHT, fillLevel: 1, pressureRating: 172,
    ports: [port(`${head}-tubes`, 0, -HEAD_HEIGHT / 2), port(`${head}-cold-1`, -side * 0.75, HEAD_HEIGHT * 0.1), port(`${head}-cold-2`, -side * 0.75, HEAD_HEIGHT * 0.2)],
    fluid: COLD, ...inside,
  });
  connect(hx, 'tube-bottom', -SG_HEAD, head, 'tubes', HEAD_HEIGHT, { flowArea: 2.3, length: 1, resistanceCoeff: 1, initialFlowRate: 2 * LOOP_FLOW });
  for (const [k, y] of [[1, 6], [2, -6]] as const) {
    const p = 2 * (n - 1) + k, pump = `pump-${p}`, cold = `leg-${p}`, discharge = `pipe-discharge-${p}`;
    add(pump, {
      type: 'pump', label: `RCP ${n}${'AB'[k - 1]}`, position: { x: x(8), y: 80 + y }, elevation: PUMP,
      diameter: 0.711, running: true, speed: 1, ratedFlow: 4400, ratedHead: 107, ratedRpm: 1200, flywheelInertia: 2950,
      volume: RCP_CASING,
      pressureRating: 172, orientation: side > 0 ? 'right-left' : 'left-right',
      ports: [port(`${pump}-inlet`, side * 0.5, 0, 'in'), port(`${pump}-outlet`, -side * 0.5, 0, 'out')], fluid: COLD, ...inside,
    });
    // The suction leg stands up to the pump from under the boiler: a loop seal. It is a vessel
    // here, as a pipe is one even mixture from end to end, and a quarter full it would still
    // pass water over the top; in this the water settles once nothing churns it.
    add(cold, {
      type: 'tank', label: `Cold Leg ${n}${'AB'[k - 1]} Suction`, position: { x: x(9.4), y: 80 + y }, elevation: LEG_BASE, width: 0.87, height: LEG_HEIGHT, fillLevel: 1,
      ports: [port(`${cold}-foot`, side * 0.435, LEG_HEIGHT / 2 - 0.355), port(`${cold}-top`, -side * 0.435, 0.355 - LEG_HEIGHT / 2), port(`${cold}-drain`, 0, LEG_HEIGHT / 2)],
      fluid: COLD, ...RCS,
    });
    pipe(discharge, `Cold Leg ${n}${'AB'[k - 1]}`, [x(7), 80 + y, PUMP], [x(2.3), 80 + Math.sign(y), NOZZLE], 0.711, 8.5, COLD, RCS);
    connect(head, `cold-${k}`, 0.7, cold, 'foot', 0.355, { flowArea: 0.397, length: 5.5, ...loop(1) });
    connect(cold, 'top', LEG_HEIGHT - 0.355, pump, 'inlet', 0, { flowArea: 0.397, length: 2, ...loop(1) });
    connect(pump, 'outlet', 0, discharge, 'left', 0.355, loop(1));
    connect(discharge, 'right', 0.355, 'rv-1', `cold-leg-${p}`, NOZZLE - RV_BASE, loop(1));
  }
}

// ---------------------------------------------------------------- pressurizer
const PZR = { x: 53, y: 68 }, PZR_BASE = 10.5, PZR_HEIGHT = 11.9;
add('pzr-1', {
  type: 'tank', label: 'Pressurizer', position: PZR, elevation: PZR_BASE, width: 2.13, height: PZR_HEIGHT, wallThickness: 0.157,
  fillLevel: 0.53, twoRegions: true, pressureRating: 172, heaterCapacity: 1638000,
  ports: [port('pzr-1-bottom', 0, 5.95), port('pzr-1-spray', 0, -5.95, 'in'), port('pzr-1-porv', -0.7, -5.95), port('pzr-1-srv', 0.7, -5.95)],
  fluid: { temperature: 615, pressure: P_RCS, phase: 'two-phase', quality: 0.05, flowRate: 0 }, ...inside,
});
// The surge line dips below the hot leg on its way: a loop seal
pipe('pipe-surge-1', 'Surge Line (down)', [51.5, 79, NOZZLE], [52.5, 73.5, 6.5], 0.222, 7.5, HOT, RCS);
pipe('pipe-surge-2', 'Surge Line (up)', [52.5, 73.5, 6.5], [PZR.x, PZR.y, PZR_BASE], 0.222, 7.5, liquid(605, P_RCS), RCS);
connect('pipe-riser-1', 'left', 0.457, 'pipe-surge-1', 'left', 0.11, { resistanceCoeff: 1 });
connect('pipe-surge-1', 'right', 0.11, 'pipe-surge-2', 'left', 0.11, { resistanceCoeff: 0.5 });
connect('pipe-surge-2', 'right', 0.11, 'pzr-1', 'bottom', 0, { resistanceCoeff: 1 });

const valve = (id: string, label: string, valveType: string, x: number, y: number, elevation: number, diameter: number,
  fluid: object, more: object): void => add(id, {
  type: 'valve', label, valveType, position: { x, y }, elevation, diameter, opening: 0,
  ports: [port(`${id}-in`, -0.1, 0, 'in'), port(`${id}-out`, 0.1, 0, 'out')], fluid, nqa1: true, ...more,
});
// The internals vent valves: eight flaps of 14 in. in the barrel above the nozzles, one here. They
// let steam from over the core straight into the downcomer. Without them it can only push its
// way out round the loops, and holds the water in the core metres below that outside.
valve('val-vent-1', 'Internals Vent Valves', 'check', 50.4, 80, VENT, 0.35, HOT, {
  crackingPressure: 900, pressureRating: 172, containedBy: 'rv-1' });
connect('cb-1', 'vent', VENT - RV_BASE - 1, 'val-vent-1', 'in', 0, { flowArea: 0.79, length: 0.3 });
connect('val-vent-1', 'out', 0, 'rv-1', 'vent', VENT - RV_BASE, { flowArea: 0.79, length: 0.3 });
const PZR_STEAM = steam(615, P_RCS);
valve('val-spray-1', 'Pzr Spray Valve', 'globe', 51, 71, 21, 0.06, COLD, { pressureRating: 172, containedBy: 'bui-1' });
connect('pipe-discharge-1', 'right', 0.355, 'val-spray-1', 'in', 0, { flowArea: 0.0028, length: 24 });
connect('val-spray-1', 'out', 0, 'pzr-1', 'spray', PZR_HEIGHT - 0.3, { flowArea: 0.0028, length: 6 });

// Relief line: block valve, relief valve, drain tank. The orifice of the real
// valve passed 112,000 lb/h (14 kg/s) of steam at its set pressure.
const PORV_BORE = 0.0295;
valve('val-block-1', 'PORV Block Valve', 'gate', 50.5, 65.5, 23.5, 0.064, PZR_STEAM, { opening: 1, pressureRating: 180, containedBy: 'bui-1' });
valve('val-porv-1', 'Pzr PORV', 'porv', 52.5, 64, 23.5, 0.064, PZR_STEAM, {
  seatDiameter: PORV_BORE,
  pressureRating: 180, setpoint: 15.65e6, blowdown: 0.022, controlMode: 'auto', hasBlockValve: true, sticksOpen: true, containedBy: 'bui-1',
});
valve('val-srv-1', 'Pzr Safety Valves', 'relief', 55.5, 65.5, 23.5, 0.07, PZR_STEAM, {
  pressureRating: 190, setpoint: 16.89e6, blowdown: 0.04, containedBy: 'bui-1',
});
add('rcdt-1', {
  type: 'tank', label: 'Reactor Coolant Drain Tank', position: { x: 58, y: 66 }, elevation: 0, width: 2.7, height: 4.55, fillLevel: 0.83, pressureRating: 16,
  ports: [port('rcdt-1-in', 0, -2.27), port('rcdt-1-disc', 0.9, -2.27), port('rcdt-1-relief', -0.9, -2.27)],
  fluid: { temperature: 305, pressure: 4700, phase: 'two-phase', quality: 0.0001, flowRate: 0 }, initialNcg: { N2: 1.1 }, ...inside,
});
valve('val-disc-1', 'Drain Tank Rupture Disc', 'blowout', 60.5, 66, 5.4, 0.45, steam(305, 4700), {
  blowoutDifferential: 13.2e5, pressureRating: 30, initialNcg: { N2: 1.1 }, containedBy: 'bui-1',
});
connect('pzr-1', 'porv', PZR_HEIGHT - 0.1, 'val-block-1', 'in', 0, { flowArea: 0.0032, length: 4, fromPhaseTolerance: 0 });
connect('val-block-1', 'out', 0, 'val-porv-1', 'in', 0, { flowArea: 0.0032, length: 2.6 });
connect('val-porv-1', 'out', 0, 'rcdt-1', 'in', 0.5, { flowArea: 0.0127, length: 30 });
connect('pzr-1', 'srv', PZR_HEIGHT - 0.1, 'val-srv-1', 'in', 0, { flowArea: 0.0039, length: 4, fromPhaseTolerance: 0 });
connect('val-srv-1', 'out', 0, 'rcdt-1', 'in', 0.5, { flowArea: 0.0127, length: 30 });
connect('rcdt-1', 'disc', 4.5, 'val-disc-1', 'in', 0, { flowArea: 0.16, length: 2.6 });
valve('val-rcdtrv-1', 'Drain Tank Relief Valve', 'relief', 58, 69.5, 5.4, 0.08, steam(305, 4700), {
  seatDiameter: 0.026,
  setpoint: 9.4e5, blowdown: 0.1, pressureRating: 30, initialNcg: { N2: 1.1 }, containedBy: 'bui-1',
});
connect('rcdt-1', 'relief', 4.5, 'val-rcdtrv-1', 'in', 0, { flowArea: 0.005, length: 3 });
connect('val-rcdtrv-1', 'out', 0, 'bui-1', 'east', 6, { flowArea: 0.005, length: 1 });
connect('val-disc-1', 'out', 0, 'bui-1', 'east', 6, { flowArea: 0.16, length: 1 });

// ----------------------------------------------------------- makeup / injection
/** Wide enough for 10.5 kg/s of hot water at 70 bar: see MAKEUP_EARLY. */
const LETDOWN_BORE = 0.0221;
const tank = (id: string, label: string, x: number, y: number, width: number, height: number, fillLevel: number): void => add(id, {
  type: 'tank', label, position: { x, y }, elevation: 0, width, height, wallThickness: 0.02, fillLevel, pressureRating: 2,
  ports: [port(`${id}-bottom`, 0, height / 2)],
  fluid: { temperature: 300, pressure: 3600, phase: 'two-phase', quality: 0.0001, flowRate: 0 }, initialNcg: { N2: 0.78, O2: 0.21 }, nqa1: true,
});
const pump = (id: string, label: string, x: number, y: number, ratedFlow: number, ratedHead: number, diameter: number,
  pressureRating: number, fluid: object, more: object): void => add(id, {
  type: 'pump', label, position: { x, y }, elevation: 0, diameter, running: false, speed: 1, ratedFlow, ratedHead, pressureRating, orientation: 'left-right',
  ports: [port(`${id}-inlet`, -0.3, 0, 'in'), port(`${id}-outlet`, 0.3, 0, 'out')], fluid, nqa1: true, ...more,
});
tank('bwst-1', 'Borated Water Storage Tank', 14, 96, 11, 17, 0.95);
pump('hpi-pump-1', 'Makeup / HPI Pumps', 22, 104, 38, 1750, 0.2, 230, TANK_WATER, {});
// (A narrow seat, to hold the few kg/s it was throttled to)
valve('val-hpi-1', 'HPI Throttle Valve', 'globe', 26, 104, 0, 0.1, TANK_WATER, { pressureRating: 230, seatDiameter: 0.03 });
valve('val-hpicv-1', 'HPI Check Valve', 'check', 30, 104, 0, 0.1, TANK_WATER, { crackingPressure: 10000, pressureRating: 230 });
connect('bwst-1', 'bottom', 0.2, 'hpi-pump-1', 'inlet', 0, { flowArea: 0.05, length: 13, toPhaseTolerance: 0 });
connect('hpi-pump-1', 'outlet', 0, 'val-hpi-1', 'in', 0, { flowArea: 0.008, length: 4 });
connect('val-hpi-1', 'out', 0, 'val-hpicv-1', 'in', 0, { flowArea: 0.008, length: 4 });
connect('val-hpicv-1', 'out', 0, 'pipe-discharge-3', 'right', 0.355, { flowArea: 0.008, length: 30 });

// Letdown: reactor coolant drawn off to the bleed tanks. (The coolers on its
// way are left out: the water in the tanks is what cools it.)
tank('bleed-1', 'Reactor Coolant Bleed Tanks', 14, 74, 12, 8, 0.45);
valve('val-letdown-1', 'Letdown Valve', 'globe', 24, 74, 0, 0.0635, COLD, { pressureRating: 172, seatDiameter: LETDOWN_BORE });
connect('leg-1', 'drain', 0.1, 'val-letdown-1', 'in', 0, { flowArea: 0.0032, length: 60 });
connect('val-letdown-1', 'out', 0, 'bleed-1', 'bottom', 0.5, { flowArea: 0.0032, length: 10 });

// ----------------------------------------------------------------- steam plant
const MS = steam(T_STEAM, P_STEAM), TURBINE_DECK = 11;
pipe('pipe-ms-1', 'Main Steam Header', [72, 76, 18], [98, 76, 14], 0.95, 36, MS, { pressureRating: 76, nqa1: true });
for (const [n, x] of [[1, 74], [2, 79]] as const) {
  connect(`sep-${n}`, 'steam', 1.3, 'pipe-ms-1', 'left', 0.47, {
    flowArea: 0.45, length: n === 1 ? 20 : 44, initialFlowRate: 500, initialFlowPhase: 'vapor', fromPhaseTolerance: 0,
  });
  valve(`val-mssv-${n}`, `MSSV ${'AB'[n - 1]}`, 'relief', x, 70, 20, 0.25, MS, { pressureRating: 80, setpoint: 7.34e6, blowdown: 0.05 });
  connect('pipe-ms-1', 'left', 0.47, `val-mssv-${n}`, 'in', 0, { flowArea: 0.05, length: n === 1 ? 6 : 12 });
  connect(`val-mssv-${n}`, 'out', 0, 'atmosphere', '', 24, { flowArea: 0.05, length: 6 });
}
valve('val-tsv-1', 'Turbine Stop Valve', 'gate', 101, 76, 13.5, 0.76, MS, { opening: 1, pressureRating: 80, nqa1: false });
valve('val-tbv-1', 'Turbine Bypass Valve', 'globe', 101, 70, 13.5, 0.3, MS, { pressureRating: 80, nqa1: false });
add('turbine-1', {
  type: 'turbine-generator', label: 'Turbine-Generator', position: { x: 114, y: 76 }, elevation: TURBINE_DECK, width: 20, height: 5,
  orientation: 'left-right', generatorEnd: 'inlet', stages: 1, running: true, power: 0, ratedPower: 959e6, ratedSteamFlow: 1150, efficiency: 0.85,
  governorValve: 0.6, generatorEfficiency: 0.98, designInletPressure: P_STEAM, pressureRating: 90,
  ports: [{ ...port('inlet', -8, 0, 'in'), planSide: 'S' }, port('outlet', 10, 0, 'out')],
  inletFluid: steam(319, 1e4), outletFluid: { temperature: 306, pressure: 5000, phase: 'two-phase', quality: 0.9, flowRate: 0 }, nqa1: false,
});
add('condenser-1', {
  type: 'condenser', label: 'Condenser', position: { x: 118, y: 76 }, elevation: 1, width: 12, height: 7, pressureRating: 2, heatRejection: 0, fillLevel: 0.2,
  coolingWaterTemp: 293, coolingWaterFlow: 90000, coolingCapacity: 2.0e9, tubeCount: 40000,
  ports: [port('condenser-1-inlet', -5, -3.5, 'in'), port('condenser-1-bottom', 0, 3.5, 'out'), port('condenser-1-bypass', -6, 0)],
  fluid: { temperature: 306, pressure: 5000, phase: 'two-phase', quality: 0.1, flowRate: 0 }, nqa1: false,
});
connect('pipe-ms-1', 'right', 0.47, 'val-tsv-1', 'in', 0, { flowArea: 0.45, length: 3, initialFlowRate: 1000, initialFlowPhase: 'vapor' });
connect('val-tsv-1', 'out', 0, 'turbine-1', 'inlet', 0, { flowArea: 0.25, length: 8, initialFlowRate: 1000, initialFlowPhase: 'vapor' });
connect('turbine-1', 'outlet', 0, 'condenser-1', 'inlet', 7, { flowArea: 50, length: 11.5, resistanceCoeff: 1 });
connect('pipe-ms-1', 'right', 0.47, 'val-tbv-1', 'in', 0, { flowArea: 0.05, length: 8 });
connect('val-tbv-1', 'out', 0, 'condenser-1', 'bypass', 4, { flowArea: 0.05, length: 22 });

const TURBINE_HALL = { nqa1: false, running: true };
pump('cond-pump-1', 'Condensate Pumps', 110, 90, 1500, 110, 0.6, 40, CONDENSATE, { ...TURBINE_HALL, speed: 0.8, elevation: -2 });
connect('condenser-1', 'bottom', 0.1, 'cond-pump-1', 'inlet', 0, { flowArea: 0.35, length: 13, resistanceCoeff: 1, initialFlowRate: 1000 });
for (const [n, y] of [[1, 88], [2, 93]] as const) {
  pump(`fw-pump-${n}`, `Main Feed Pump ${'AB'[n - 1]}`, 100, y, 750, 1000, 0.5, 130, CONDENSATE, { ...TURBINE_HALL, speed: 0.85 });
  valve(`val-fwcv-${n}`, `Feed Check Valve ${'AB'[n - 1]}`, 'check', 92, y, 0, 0.35, CONDENSATE, { crackingPressure: 10000, pressureRating: 130 });
  connect('cond-pump-1', 'outlet', 0, `fw-pump-${n}`, 'inlet', 0, { flowArea: 0.2, length: 12, initialFlowRate: 500 });
  connect(`fw-pump-${n}`, 'outlet', 0, `val-fwcv-${n}`, 'in', 0, { flowArea: 0.1, length: 8, initialFlowRate: 500 });
  connect(`val-fwcv-${n}`, 'out', 0, `sg-${n}`, 'feedwater', 9, { flowArea: 0.1, length: n === 1 ? 35 : 60, resistanceCoeff: 3, initialFlowRate: 500 });
}

// ---------------------------------------------------------- emergency feedwater
// The three pumps as one. Each boiler has a level control valve, and behind
// it the block valve (EF-V12A, EF-V12B) that had been left shut.
tank('cst-1', 'Condensate Storage Tank', 108, 104, 11, 12, 0.9);
pump('efw-pump-1', 'Emergency Feed Pumps', 98, 104, 58, 850, 0.2, 130, TANK_WATER, {});
connect('cst-1', 'bottom', 0.2, 'efw-pump-1', 'inlet', 0, { flowArea: 0.05, length: 12, toPhaseTolerance: 0 });
for (const [n, y] of [[1, 101], [2, 107]] as const) {
  const name = 'AB'[n - 1];
  valve(`val-efwc-${n}`, `EFW Control Valve ${name}`, 'globe', 93, y, 0, 0.1, TANK_WATER, { pressureRating: 130 });
  valve(`val-efwb-${n}`, `EFW Block Valve ${name} (left shut)`, 'gate', 89, y, 0, 0.1, TANK_WATER, { pressureRating: 130 });
  valve(`val-efwcv-${n}`, `EFW Check Valve ${name}`, 'check', 85, y, 0, 0.1, TANK_WATER, { crackingPressure: 10000, pressureRating: 130 });
  connect('efw-pump-1', 'outlet', 0, `val-efwc-${n}`, 'in', 0, { flowArea: 0.008, length: 6 });
  connect(`val-efwc-${n}`, 'out', 0, `val-efwb-${n}`, 'in', 0, { flowArea: 0.008, length: 4 });
  connect(`val-efwb-${n}`, 'out', 0, `val-efwcv-${n}`, 'in', 0, { flowArea: 0.008, length: 4 });
  connect(`val-efwcv-${n}`, 'out', 0, `sg-${n}`, 'efw', SG_TUBES - 1, { flowArea: 0.008, length: n === 1 ? 40 : 62 });
}

// ------------------------------------------------------------------ controllers
const control: any = {
  type: 'building', label: 'Control Building', sealing: 'sealed', position: { x: 86, y: 52 }, elevation: 0, shape: 'rectangle', width: 20, length: 13, height: 5,
  steelForm: 'rebar', steelFraction: 0.05, pressureRating: 2, fillLevel: 0, ports: [], fluid: steam(293, 101325), initialNcg: AIR, nqa1: true,
};
control.wallThickness = round(buildingWalls(control, control.pressureRating).wall);
add('bui-ctl', control);
let slot = 0;
const cabinet = (id: string, label: string, c: object): void => {
  add(id, {
    type: 'controller', label, position: { x: 79 + 3.5 * (slot % 5), y: 48 + 4 * Math.floor(slot / 5) }, elevation: 0,
    width: 2.5, height: 2.5, ports: [], containedBy: 'bui-ctl', ...c,
  });
  slot++;
};
const controller = (id: string, label: string, pid: object): void => cabinet(id, label, { controllerType: 'pid', pid });
cabinet('ctl-scram-1', 'Reactor Protection', {
  controllerType: 'scram', connectedCoreId: 'cb-1', setpoints: { highPower: 112, lowPower: 5, highFuelTemp: 0.92, lowCoolantFlow: 3000 },
});
controller('ctl-rods-1', 'Rod Control', {
  sensor: { kind: 'reactor-power', targetId: '' }, setpoint: 0.97,
  actuator: { kind: 'control-rods', targetId: '', min: 0, max: 1, rateLimit: 0.005 },
});
controller('ctl-msp-1', 'Steam Pressure (Governor)', {
  sensor: { kind: 'node-pressure', targetId: 'pipe-ms-1' }, setpoint: P_STEAM, invert: true,
  actuator: { kind: 'governor-valve', targetId: 'turbine-1', min: 0.02, max: 1, rateLimit: 0.05 },
});
controller('ctl-tbv-1', 'Steam Pressure (Bypass)', {
  sensor: { kind: 'node-pressure', targetId: 'pipe-ms-1' }, setpoint: 7.0e6, invert: true,
  actuator: { kind: 'valve-position', targetId: 'val-tbv-1', min: 0, max: 1, rateLimit: 0.3 },
});
for (const n of [1, 2]) {
  controller(`ctl-fw-${n}`, `OTSG ${'AB'[n - 1]} Level (Main Feed)`, {
    sensor: { kind: 'node-level', targetId: `sg-${n}` }, setpoint: 13.5,
    feedforward: { kind: 'connection-flow', targetId: `flow-sep-${n}-pipe-ms-1` },
    actuator: { kind: 'pump-speed', targetId: `fw-pump-${n}`, min: 0.05, max: 1, rateLimit: 0.05 },
  });
  controller(`ctl-efw-${n}`, `OTSG ${'AB'[n - 1]} Level (EFW)`, {
    sensor: { kind: 'node-level', targetId: `sg-${n}` }, setpoint: 2,
    actuator: { kind: 'valve-position', targetId: `val-efwc-${n}`, min: 0, max: 1, rateLimit: 0.1 },
  });
}
controller('ctl-pzrh-1', 'Pzr Pressure (Heaters)', {
  sensor: { kind: 'node-pressure', targetId: 'pzr-1' }, setpoint: P_RCS,
  actuator: { kind: 'heater-power', targetId: 'pzr-1', min: 0, max: 1638000, rateLimit: 327600 },
});
controller('ctl-pzrs-1', 'Pzr Pressure (Spray)', {
  sensor: { kind: 'node-pressure', targetId: 'pzr-1' }, setpoint: 15.3e6, invert: true,
  actuator: { kind: 'valve-position', targetId: 'val-spray-1', min: 0, max: 1, rateLimit: 0.1 },
});

// What starts and stops by itself. (Injection is bypassed once it has started, as it has to be
// before it can be throttled: the operators did, and a second fall in pressure does not bring it back.)
const psig = (p: number): number => Math.round((p + 14.7) * 6894.76);
const hotLegs = { op: 'max', inputs: [1, 2].map(n => ({ kind: 'node-pressure', targetId: `pipe-riser-${n}` })) };
/** Their flow, as unloaded they take most of a minute to run down. */
const feedPumps = { op: 'max', inputs: [1, 2].map(n => ({ kind: 'connection-flow', targetId: `flow-cond-pump-1-fw-pump-${n}` })) };
const tripLogic = (id: string, label: string, condition: object, actions: ScenarioAction[]): void =>
  cabinet(id, label, { controllerType: 'trip', trip: { conditions: [condition], actions } });
tripLogic('ctl-trip-1', 'Turbine Trip (Feed Pumps)', { sensor: feedPumps, below: 50 }, [{ kind: 'valve', id: 'val-tsv-1', position: 0 }]);
tripLogic('ctl-trip-2', 'Reactor Trip (2355 psig)', { sensor: hotLegs, above: psig(2355) }, [{ kind: 'scram', reason: 'high reactor coolant pressure' }]);
tripLogic('ctl-start-1', 'EFW Pump Start (Feed Pumps)', { sensor: feedPumps, below: 50 }, [{ kind: 'pump', id: 'efw-pump-1', running: true, speed: 1 }]);
tripLogic('ctl-start-2', 'Injection Start (1640 psig)', { sensor: hotLegs, below: psig(1640) },
  [{ kind: 'pump', id: 'hpi-pump-1', running: true, speed: 1 }, { kind: 'valve', id: 'val-hpi-1', position: 1 }]);

// --------------------------------------------------------------------- accident
/** Seconds of quiet running before the accident (04:00:37). */
const T0 = 60;
const events: ScenarioEvent[] = [];
const at = (time: number, message: string, ...actions: ScenarioAction[]): void => { events.push({ time: T0 + time, message, actions }); };
const MIN = 60;
const pumpOff = (id: string): ScenarioAction => ({ kind: 'pump', id, running: false });
const manual = (id: string, manualOutput: number): ScenarioAction => ({ kind: 'controller', id, mode: 'manual', manualOutput });
const setValve = (id: string, position: number): ScenarioAction => ({ kind: 'valve', id, position });
/** Feed valve opening that fills steam generator A half way up in the half hour it took. */
const EFW_FILL = 0.1;
/** Turbine bypass opening that brings the coolant down to 605 psig in that time, as it came. */
const BYPASS_OPEN = 0.05;
/** The makeup valve's opening for 110 gal/min (6.9 kg/s) and for 70, NSAC-1's figures for after
 *  the pumps were stopped, and for about 55 before. Nobody recorded makeup or letdown. NSAC-1
 *  takes the coolant lost by 100 minutes, less what the PORV passed by the homogeneous
 *  equilibrium model (71 t, and this one passes 72), and gets letdown ahead by 91 to 141 gal/min;
 *  LETDOWN_BORE and this give about 110. A valve open less than 1% counts as shut. */
const MAKEUP_EARLY = 0.0101, MAKEUP_110 = 0.0774, MAKEUP_70 = 0.0494;
at(0, '04:00:37 - feedwater pumps trip',
  pumpOff('cond-pump-1'), pumpOff('fw-pump-1'), pumpOff('fw-pump-2'), manual('ctl-fw-1', 0), manual('ctl-fw-2', 0));
at(4 * MIN + 38, 'Pressurizer level is rising fast: operators throttle injection, fearing a full pressurizer', { kind: 'controller', id: 'ctl-start-2', mode: 'manual' }, setValve('val-hpi-1', MAKEUP_EARLY));
at(4 * MIN + 58, 'And open letdown wide, to bring the level down', setValve('val-letdown-1', 1));
at(8 * MIN + 18, 'An operator finds the emergency feed block valves shut, and opens them', setValve('val-efwb-1', 1), setValve('val-efwb-2', 1));
at(73 * MIN + 29, 'Loop B coolant pumps are shaking badly: stopped', pumpOff('pump-3'), pumpOff('pump-4'));
at(94 * MIN + 10, 'Steam generator A is filled with cold feed, hoping for natural circulation, and steamed down', manual('ctl-efw-1', EFW_FILL), manual('ctl-tbv-1', BYPASS_OPEN));
at(100 * MIN + 37, 'Loop A coolant pumps stopped: nothing now moves the coolant', pumpOff('pump-1'), pumpOff('pump-2'));
at(102 * MIN, 'Steam generator B is thought to leak, and is shut off', manual('ctl-efw-2', 0));
at(113 * MIN, 'Letdown is shut off', setValve('val-letdown-1', 0), setValve('val-hpi-1', MAKEUP_110));
at(124 * MIN, 'Steam generator A has been filled: feed off', manual('ctl-efw-1', 0), { kind: 'controller', id: 'ctl-tbv-1', mode: 'auto' });
at(129 * MIN, 'Feed to steam generator A again', manual('ctl-efw-1', EFW_FILL));
at(134 * MIN, 'And off', manual('ctl-efw-1', 0));
at(142 * MIN, 'The PORV block valve is shut: the leak is stopped', setValve('val-block-1', 0), setValve('val-hpi-1', MAKEUP_70));
at(174 * MIN + 9, 'Coolant pump 2B is started', { kind: 'pump', id: 'pump-4', running: true, speed: 1 });
at(192 * MIN + 28, 'The PORV block valve is opened again', setValve('val-block-1', 1));
at(192 * MIN + 53, 'Coolant pump 2B is stopped', pumpOff('pump-4'));
at(197 * MIN, 'The PORV block valve is shut', setValve('val-block-1', 0));
at(199 * MIN + 45, 'High pressure injection turned on full', setValve('val-hpi-1', 1));

// ---------------------------------------------------------------------- write it
lengthenLines(components as [string, PlantComponent][], connections as Connection[]);
if (SETTLE_SECONDS > 0) {
  const sim = buildSimFromPlantJson({ components, connections });
  const report = () => {
    const s = sim.state, sg = s.flowNodes.get('sg-1')!.fluid, bundle = s.flowNodes.get('hx-1-shell')!.fluid;
    console.log(`t=${s.time.toFixed(0)} power ${(s.neutronics.power / 1e6).toFixed(0)} MW, Thot ${s.flowNodes.get('cb-1-z4')!.fluid.temperature.toFixed(1)}, ` +
      `Tcold ${s.flowNodes.get('rv-1')!.fluid.temperature.toFixed(1)} K, pzr ${(s.flowNodes.get('pzr-1')!.fluid.pressure / 1e5).toFixed(1)} bar, ` +
      `SG ${(sg.pressure / 1e5).toFixed(1)} bar ${((sg.mass + bundle.mass) / 1e3).toFixed(1)} t`);
  };
  while (sim.state.time < SETTLE_SECONDS - 1e-6) {
    sim.state = sim.solver.advance(sim.state, 0.5).state;
    if (Math.abs(sim.state.time % 60) < 0.01 || sim.state.time % 60 > 59.99) report();
  }
  const plant = { components: new Map(components), connections } as unknown as PlantState;
  writeSimulationStateToPlant(sim.state, plant);
  for (const c of connections) {
    const ends = [c.fromComponentId, c.toComponentId];
    const flow = sim.state.flowConnections.find(f => f.id === `flow-${ends[0]}-${ends[1]}`);
    if (flow) c.initialFlowRate = round(flow.massFlowRate, 1);
  }
}
const out = {
  _comment: 'Babcock & Wilcox 177-assembly PWR, loosely Three Mile Island Unit 2, with the accident of 28 March 1979 as its scenario. ' +
    'Generated by scripts/gen-tmi2.ts; see docs/tmi2.md.',
  components, connections,
  scenario: {
    name: 'Three Mile Island Unit 2',
    description: 'Feedwater is lost at t=60 s (04:00:37). The PORV lifts on pressure and sticks open; the operators, going by pressurizer level, ' +
      'cut back injection and later stop the coolant pumps. The PORV block valve is shut at 2 h 22 min and injection restored at 3 h 20 min.',
    events,
  },
};
fs.writeFileSync(OUT, JSON.stringify(out, null, 1) + '\n');
console.log(`wrote ${OUT}: ${components.length} components, ${connections.length} connections`);
