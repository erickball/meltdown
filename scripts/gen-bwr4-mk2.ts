/**
 * Writes src/presets/bwr4-mk2.json: a full-size BWR/4 (251 inch vessel, 764
 * bundles, 3293 MWt) in a Mark II containment, loosely Limerick.
 *
 *   npx tsx scripts/gen-bwr4-mk2.ts [directory]
 *
 * See docs/bwr4-mk2.md for where each number comes from, which are only
 * remembered, and what the preset stands in for with something else.
 */
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { reactorVolumes } from '../src/reactor-geometry';
import { jetPumpAreas, jetPumpBankWidth, jetPumpPorts } from '../src/jet-pump-geometry';
import { separatorBankWidth, separatorPorts } from '../src/separator-geometry';
import { buildingWalls } from '../src/simulation/wall-sizing';
import { saturationPressure, saturationTemperature } from '../src/simulation/water-properties';
import { lengthenLines } from './lib/lengthen-lines';

const DIR = process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'presets');
const components: [string, any][] = [];
const connections: any[] = [];
const round = (v: number, places = 3): number => Number(v.toFixed(places));
const IN = 0.0254;

// --- Operating point ---------------------------------------------------------
const P_DOME = 7.03e6, T_SAT = saturationTemperature(P_DOME), T_DOWNCOMER = 551, T_CORE_INLET = 550;
const POWER = 3293e6, STEAM = 1784, CORE_FLOW = 12600;
const T_FEED = 489, P_HEATER = saturationPressure(T_FEED);
const P_CONDENSER = 5000, T_CONDENSER = saturationTemperature(P_CONDENSER);
const T_ROOM = 308;                                   // 95 F: pool and wetwell
const N2_INERTED = { N2: 0.97, O2: 0.03 };
const AIR = { N2: 0.78, O2: 0.21, Ar: 0.009 };

const liquid = (temperature: number, pressure: number) => ({ temperature: round(temperature, 1), pressure: Math.round(pressure), phase: 'liquid', quality: 0, flowRate: 0 });
const vapor = (temperature: number, pressure: number) => ({ temperature: round(temperature, 1), pressure: Math.round(pressure), phase: 'vapor', quality: 1, flowRate: 0 });
const mixed = (pressure: number, quality: number) => ({ temperature: round(saturationTemperature(pressure), 1), pressure: Math.round(pressure), phase: 'two-phase', quality, flowRate: 0 });

type At = { x: number; y: number };
type Dir = 'in' | 'out' | 'both';
const port = (id: string, x: number, y: number, direction: Dir = 'both', more: object = {}) => ({ id, position: { x: round(x), y: round(y) }, direction, ...more });
const add = (id: string, type: string, label: string, position: At, elevation: number, more: object): any => {
  const c = { id, type, label, position: { x: round(position.x), y: round(position.y) }, rotation: 0, elevation: round(elevation), nqa1: true, ...more };
  components.push([id, c]);
  return c;
};
const get = (id: string): any => components.find(([k]) => k === id)![1];
/** A line from one port to another. Heights are over each component's own base. */
const line = (from: string, fromPort: string, fromElevation: number, to: string, toPort: string, toElevation: number,
  flowArea: number, length: number, more: object = {}): void => {
  const named = (id: string, p: string) => (id === 'atmosphere' ? 'environment' : id === 'turbine-1' ? p : `${id}-${p}`);
  connections.push({
    fromComponentId: from, fromPortId: named(from, fromPort), toComponentId: to, toPortId: named(to, toPort),
    fromElevation: round(fromElevation), toElevation: round(toElevation), flowArea: round(flowArea, 5), length, ...more,
  });
};
const pump = (id: string, label: string, at: At, elevation: number, more: { diameter: number } & Record<string, unknown>) =>
  add(id, 'pump', label, at, elevation, {
    running: true, speed: 1, orientation: 'left-right',
    ports: [port(`${id}-inlet`, -(more.diameter / 2 + 0.1), 0, 'in'), port(`${id}-outlet`, more.diameter / 2 + 0.1, 0, 'out')], ...more,
  });
const valve = (id: string, label: string, valveType: string, at: At, elevation: number, diameter: number, more: object) =>
  add(id, 'valve', label, at, elevation, {
    valveType, diameter, opening: 0, volume: round(Math.max(0.05, 4 * diameter ** 3), 2),
    ports: [port(`${id}-in`, -diameter / 2, 0, 'in'), port(`${id}-out`, diameter / 2, 0, 'out')], ...more,
  });
const bore = (d: number): number => Math.PI * d * d / 4;

// --- Containment ---------------------------------------------------------------
// The cone over the cylinder is two cylinders here, each with the free volume
// of the real space and its own height. The wetwell is a tank, for only a tank
// can keep its water and the gas over it at temperatures of their own.
const CX = 40, CY = 80, CENTRE = { x: CX, y: CY };
const DRYWELL_VOLUME = 6900, DRYWELL_HEIGHT = 30, SLAB = 1.07;
const WETWELL_HEIGHT = 16, POOL_DEPTH = 7.3, POOL_VOLUME = 3600, VENTS = 87, VENT_BORE = 23.25 * IN, SUBMERGENCE = 3.35;
const DRYWELL_FLOOR = WETWELL_HEIGHT + SLAB;
const wetwellWidth = round(Math.sqrt(4 * POOL_VOLUME / POOL_DEPTH / Math.PI), 2);
const drywellWidth = round(Math.sqrt(4 * DRYWELL_VOLUME / DRYWELL_HEIGHT / Math.PI), 2);
const CONTAINMENT_BAR = 4.8;                            // 55 psig, absolute

const bui: any = add('bui-1', 'building', 'Drywell (Mark II)', CENTRE, DRYWELL_FLOOR, {
  shape: 'cylinder', height: DRYWELL_HEIGHT, diameter: drywellWidth, sealing: 'containment',
  steelForm: 'rebar', steelFraction: 0.02, pressureRating: CONTAINMENT_BAR, fillLevel: 0,
  ports: [port('bui-1-vents', 0, DRYWELL_HEIGHT / 2), port('bui-1-breakers', -drywellWidth / 2, 0), port('bui-1-break', drywellWidth / 2, 0)],
  fluid: { ...vapor(330, 101325) }, initialNcg: N2_INERTED,
});
bui.wallThickness = round(buildingWalls(bui, CONTAINMENT_BAR).wall);
add('wetwell-1', 'tank', 'Suppression Chamber', CENTRE, 0, {
  width: wetwellWidth, height: WETWELL_HEIGHT, twoRegions: true, pressureRating: CONTAINMENT_BAR,
  fillLevel: round(POOL_DEPTH / WETWELL_HEIGHT, 4), fluid: mixed(saturationPressure(T_ROOM), 1e-5), initialNcg: { N2: 0.93, O2: 0.03 },
  ports: ['vents', 'breakers', 'quencher-1', 'quencher-2', 'quencher-3', 'suction-1', 'suction-2', 'suction-3', 'suction-4',
    'hpci-exhaust', 'rcic-exhaust', 'cooling', 'vent'].map((name, k, all) =>
    // (the downcomers and the relief valves' lines come down through the roof)
    name === 'vents' ? port('wetwell-1-vents', 0, -WETWELL_HEIGHT / 2)
      : name.startsWith('quencher') ? port(`wetwell-1-${name}`, -2.4 - 1.5 * k, -WETWELL_HEIGHT / 2)
        : port(`wetwell-1-${name}`, wetwellWidth * ((k + 0.5) / all.length - 0.5), ['vent', 'breakers'].includes(name) ? -7.5 : 6)),
});
line('bui-1', 'vents', 0.46, 'wetwell-1', 'vents', POOL_DEPTH - SUBMERGENCE, VENTS * bore(VENT_BORE), 13.5, { resistanceCoeff: 2.2 });
valve('val-vb-1', 'Wetwell-to-Drywell Vacuum Breakers (4)', 'check', { x: CX - 6, y: CY + 4 }, DRYWELL_FLOOR + 0.5, 1,
  { crackingPressure: 2000, volume: 1.5, pressureRating: 20, fluid: vapor(330, 3000), initialNcg: N2_INERTED, containedBy: 'bui-1' });
line('wetwell-1', 'breakers', 15.5, 'val-vb-1', 'in', 0, 4 * bore(0.5), 3);
line('val-vb-1', 'out', 0, 'bui-1', 'breakers', 1, 4 * bore(0.5), 1);

// --- Vessel ----------------------------------------------------------------------
// Heights in the vessel are the drawings', inches over vessel zero
const RV = DRYWELL_FLOOR + 5;                           // on its pedestal, over the rod drives
const DRYER_TOP = 20, CORE_ENTRY = 0;
const H = {
  recirc: 161.5 * IN, jetPump: 320 * IN, feed: 498 * IN, steam: 648 * IN, level: 563.5 * IN,
  fuelBottom: 216.3 * IN, fuelTop: 366.3 * IN, break: 161.5 * IN,
};
const VESSEL = 251 * IN, VESSEL_HEIGHT = 22.2, SHROUD = 207 * IN, SHROUD_WALL = 2 * IN;
const BARREL_BOTTOM = 1.75, BARREL_TOP = 11.1, BARREL = BARREL_TOP - BARREL_BOTTOM;
const inDome = VESSEL / 2 - Math.sqrt((VESSEL / 2) ** 2 - (SHROUD / 2) ** 2), WALL = 0.16;
const vessel: any = {
  innerDiameter: round(VESSEL), wallThickness: WALL, height: VESSEL_HEIGHT, pressureRating: 88,
  barrelDiameter: round(SHROUD - SHROUD_WALL), barrelThickness: round(SHROUD_WALL),
  barrelBottomGap: round(BARREL_BOTTOM - WALL - inDome), barrelTopGap: round(VESSEL_HEIGHT - WALL - inDome - BARREL_TOP),
};
const volumes = reactorVolumes(vessel, BARREL), R = VESSEL / 2;
add('rv-1', 'reactorVessel', 'Reactor Vessel', CENTRE, RV, {
  // (the simulation takes this space for a prism, so that its level is its fill)
  ...vessel, fillLevel: round(H.level / VESSEL_HEIGHT, 4), coreBarrelId: 'cb-1',
  bottomPenetrations: 185 + 55, bottomPenetrationDiameter: 0.15,
  ports: [
    port('rv-1-recirc-1', R, 7), port('rv-1-recirc-2', -R, 7), port('rv-1-jet-1', 2.9, 3), port('rv-1-jet-2', -2.9, 3),
    port('rv-1-steam', 0.9 * R, -8.9), port('rv-1-feedwater', R, -1.5), port('rv-1-separator-steam', 0.6, -5), port('rv-1-separator-drain', 2.5, -3.3),
    port('rv-1-relief', -R, -5.3), port('rv-1-hpci-steam', -R, -4.5),
  ],
  fluid: liquid(T_DOWNCOMER, P_DOME), containedBy: 'bui-1',
});
add('cb-1', 'coreBarrel', 'Core', CENTRE, RV + BARREL_BOTTOM, {
  innerDiameter: round(SHROUD - 2 * SHROUD_WALL), thickness: round(SHROUD_WALL), height: round(BARREL),
  bottomGap: vessel.barrelBottomGap, topGap: vessel.barrelTopGap,
  // 764 bundles on a 6 inch pitch, 62 rods in each
  coreDiameter: round(Math.sqrt(4 * 764 * (6 * IN) ** 2 / Math.PI), 2),
  fuelRodCount: 8, actualFuelRodCount: 764 * 62, rodDiameter: 12.3, fuelTemperature: 780,
  activeFuelHeight: round(H.fuelTop - H.fuelBottom, 2), coreBottomElevation: round(H.fuelBottom - BARREL_BOTTOM),
  // The bottom level is the plenum under the core, with an inch or two of fuel
  axialNodes: 5, axialBounds: [0.03, 0.27, 0.51, 0.75],
  controlRodCount: 5, controlRodPosition: 0.8, initializeCritical: true, excessReactivity: 0.035, controlRodWorth: 0.2,
  coolantDensityCoeff: 0.00014, thermalPower: POWER, initialPower: POWER, decayHeatPower: POWER,
  ports: [port('cb-1-jet-1', 1, BARREL / 2), port('cb-1-jet-2', -1, BARREL / 2), port('cb-1-outlet', 0, -BARREL / 2)],
  fluid: mixed(P_DOME + 0.8e5, 0.1), inletTemperature: T_CORE_INLET, containedBy: 'rv-1',
});
const SEP = { units: 180, barrelDiameter: 0.2, height: 2 }, SEP_BASE = 14.3;
const bank = round(separatorBankWidth(SEP.units, SEP.barrelDiameter), 2);
add('sep-1', 'separator', 'Steam Separators', CENTRE, RV + SEP_BASE, {
  ...SEP, vaneAngle: 45, lossCoefficient: 8, skimmerFraction: 0.4, width: bank, fillLevel: 0.25, pressureRating: 20,
  ports: separatorPorts('sep-1', bank, SEP.height), fluid: mixed(P_DOME, 0.14), containedBy: 'rv-1',
});
line('cb-1', 'outlet', BARREL, 'sep-1', 'inlet', 0, SEP.units * bore(6 * IN), 3.3,
  { resistanceCoeff: 1, initialFlowRate: CORE_FLOW });
line('sep-1', 'steam', SEP.height, 'rv-1', 'separator-steam', 15.5, 6, 1, { resistanceCoeff: 1.5, toOpeningHeight: 1, initialFlowRate: STEAM });
line('sep-1', 'drain', 0.3, 'rv-1', 'separator-drain', 12.8, 8, 1, { resistanceCoeff: 3, initialFlowRate: CORE_FLOW - STEAM });

// --- Recirculation: two loops, each driving ten jet pumps --------------------------
// 20 in all, standing round the annulus, ten a side: 8.18 in throats and the
// five-hole nozzle's area in one hole. A bank's nozzles take the whole of its
// loop's head, and what it lifts the annulus water by comes out of its own
// momentum balance: nothing here is set to make the flow.
const DRIVE = 2140, SUCTION = CORE_FLOW / 2 - DRIVE, LOOP_BORE = 0.66, FROM_DOME = 1 - STEAM / CORE_FLOW;
// What the loop and the core put up against the pumps beyond their pipes: the
// flow control valve, manifold and ten risers of a loop, and the orifices under
// the fuel. Chosen so the pumps deliver the design flows.
const RISERS = 15, ORIFICES = 7;
const JETS = {
  units: 10, nozzleDiameter: 0.0798, throatDiameter: round(8.18 * IN), outletDiameter: 0.48, height: 5.8,
  nozzleLoss: 0.05, suctionLoss: 0.1, diffuserLoss: 0.25, ringDiameter: round((VESSEL + SHROUD) / 2),
};
for (const [k, side] of [[1, 1], [2, -1]] as const) {
  const A = 'AB'[k - 1], id = `recirc-pump-${k}`, jet = `jet-${k}`;
  const at = { x: CX + side * 5.8, y: CY + side * 4 };
  pump(id, `Recirculation Pump ${A}`, at, DRYWELL_FLOOR + 1.5, {
    diameter: 0.9, ratedFlow: DRIVE, ratedHead: 217, pressureRating: 110, fluid: liquid(T_DOWNCOMER, P_DOME + 1e5), containedBy: 'bui-1',
  });
  const bankOf = { ...JETS, ringAngle: k === 1 ? 0 : 180 };
  add(jet, 'jetPump', `Jet Pumps ${A} (10)`, CENTRE, RV + H.jetPump - JETS.height, {
    ...bankOf, width: round(jetPumpBankWidth(bankOf)), fillLevel: 1, pressureRating: 20, fluid: liquid(T_DOWNCOMER, P_DOME + 2.1e5),
    ports: jetPumpPorts(jet, bankOf), containedBy: 'rv-1',
  });
  // Suction and riser, each a pipe with the loop's water in it
  const pipe = (pid: string, label: string, pressure: number, a: At, za: number, b: At, zb: number): void => {
    const length = round(Math.hypot(b.x - a.x, b.y - a.y, zb - za) + 6, 1);
    add(pid, 'pipe', label, a, za, {
      diameter: LOOP_BORE, thickness: 0.032, length, pressureRating: 110, rotation: Math.atan2(b.y - a.y, b.x - a.x),
      ports: [port(`${pid}-left`, 0, 0), port(`${pid}-right`, length, 0)], fluid: liquid(T_DOWNCOMER, pressure),
      endPosition: { x: round(b.x), y: round(b.y) }, endElevation: round(zb), containedBy: 'bui-1',
    });
  };
  const suction = `pipe-suction-${k}`, riser = `pipe-riser-${k}`, mid = LOOP_BORE / 2;
  pipe(suction, `Recirculation Suction ${A}`, P_DOME + 1e5, { x: CX + side * 3.4, y: CY + side * 0.6 }, RV + H.recirc - mid, { x: at.x, y: at.y - side * 0.6 }, DRYWELL_FLOOR + 1.5);
  pipe(riser, `Recirculation Discharge ${A}`, P_DOME + 16.7e5, { x: at.x, y: at.y + side * 0.6 }, DRYWELL_FLOOR + 1.5, { x: CX + side * 3.4, y: CY - side * 0.6 }, RV + H.jetPump - mid);
  const join = { flowArea: round(bore(LOOP_BORE), 5) };
  connections.push(
    { fromComponentId: 'rv-1', fromPortId: `rv-1-recirc-${k}`, toComponentId: suction, toPortId: `${suction}-left`, fromElevation: round(H.recirc), toElevation: mid, resistanceCoeff: 0.5, initialFlowRate: DRIVE * FROM_DOME, ...join },
    { fromComponentId: suction, fromPortId: `${suction}-right`, toComponentId: id, toPortId: `${id}-inlet`, fromElevation: mid, toElevation: 0, resistanceCoeff: 0.5, initialFlowRate: DRIVE, ...join },
    { fromComponentId: id, fromPortId: `${id}-outlet`, toComponentId: riser, toPortId: `${riser}-left`, fromElevation: 0, toElevation: mid, resistanceCoeff: 1, initialFlowRate: DRIVE, ...join },
    { fromComponentId: riser, fromPortId: `${riser}-right`, toComponentId: jet, toPortId: `${jet}-drive`, fromElevation: mid, toElevation: JETS.height, resistanceCoeff: RISERS, ...join, initialFlowRate: DRIVE },
  );
  line('rv-1', `jet-${k}`, H.jetPump, jet, 'suction', JETS.height, round(jetPumpAreas({ id: jet, ...JETS }).suction), 1, { resistanceCoeff: 0, initialFlowRate: SUCTION * FROM_DOME });
  line(jet, 'discharge', 0, 'cb-1', `jet-${k}`, CORE_ENTRY, JETS.units * bore(JETS.outletDiameter), 2, { resistanceCoeff: ORIFICES, initialFlowRate: DRIVE + SUCTION });
}
// Guillotine of the loop A suction line, at the vessel nozzle
valve('val-break-1', 'Recirculation Suction Break (scenario)', 'gate', { x: CX + 7, y: CY - 3 }, DRYWELL_FLOOR + 6, 0.66,
  { pressureRating: 110, fluid: liquid(T_DOWNCOMER, P_DOME), containedBy: 'bui-1' });
line('pipe-suction-1', 'left', LOOP_BORE / 2, 'val-break-1', 'in', 0, bore(LOOP_BORE), 3, { resistanceCoeff: 0.5 });
line('val-break-1', 'out', 0, 'bui-1', 'break', 6, bore(LOOP_BORE), 1, { resistanceCoeff: 1 });

// --- Steam lines, isolation and relief -----------------------------------------------
const STEAM_AREA = 4 * bore(0.6), steam = vapor(T_SAT, P_DOME);
// A valve throttles one way through, so what branches does so at a pipe on either side of it
const main = (id: string, label: string, x: number, elevation: number, length: number, more: object): void => add(id, 'pipe', label, { x, y: CY - 5 }, elevation, {
  diameter: 1.2, thickness: 0.06, length, pressureRating: 110, fluid: steam,
  ports: [port(`${id}-left`, 0, 0), port(`${id}-right`, length, 0)], endPosition: { x: x + length, y: CY - 5 }, endElevation: elevation, ...more,
});
main('pipe-steam-1', 'Main Steam Lines (4)', CX + 3, DRYWELL_FLOOR + 1, 5, { containedBy: 'bui-1' });
main('pipe-steam-2', 'Main Steam Header', CX + 20, 14, 8, { nqa1: false });
valve('val-msiv-1', 'Main Steam Isolation Valves (4 lines)', 'gate', { x: CX + 14, y: CY - 5 }, DRYWELL_FLOOR, 1.2, { opening: 1, pressureRating: 110, volume: 2, fluid: steam });
// (from where steam leaves the dryers, which are not modelled)
line('rv-1', 'steam', DRYER_TOP, 'pipe-steam-1', 'left', 0.6, STEAM_AREA, 30, { resistanceCoeff: 3, initialFlowRate: STEAM });
line('pipe-steam-1', 'right', 0.6, 'val-msiv-1', 'in', 0, STEAM_AREA, 6, { resistanceCoeff: 0.5, initialFlowRate: STEAM });
line('val-msiv-1', 'out', 0, 'pipe-steam-2', 'left', 0.6, STEAM_AREA, 8, { resistanceCoeff: 0.5, initialFlowRate: STEAM });
// Limerick's fourteen, by setpoint (psig); the five that depressurize are of the middle group
const psig = (p: number) => Math.round((p + 14.7) * 6894.76);
const THROAT = 0.0115;                                 // m2: 109 kg/s at 1130 psig
const srv = (k: number, label: string, count: number, set: number, valveType: 'relief' | 'porv', x: number, y: number): void => {
  const id = `val-srv-${k}`, a = count * THROAT;
  valve(id, label, valveType, { x: CX + x, y: CY + y }, DRYWELL_FLOOR + 21, round(Math.sqrt(4 * a / Math.PI)), {
    ports: [port(`${id}-in`, -0.15, 0, 'in'), port(`${id}-out`, 0.6, 0, 'out')],
    setpoint: psig(set), blowdown: 0.04, pressureRating: 110, volume: 0.5, fluid: vapor(330, 3000), initialNcg: N2_INERTED, containedBy: 'bui-1',
    ...(valveType === 'porv' ? { controlMode: 'auto' } : {}),
  });
  line('rv-1', 'relief', H.steam, id, 'in', 0, a, 5, { resistanceCoeff: 0.5, fromPhaseTolerance: 0 });
  line(id, 'out', 0, 'wetwell-1', `quencher-${k}`, 1.5, count * bore(0.3), 45, { resistanceCoeff: 3, toHoleDiameter: 0.01 });
};
srv(1, 'Safety Relief Valves, 1130 psig (4)', 4, 1130, 'relief', -4.5, -4);
srv(2, 'ADS Valves, 1140 psig (5)', 5, 1140, 'porv', -3, -5.5);
srv(3, 'Safety Relief Valves, 1150 psig (5)', 5, 1150, 'relief', -1, -6.5);

// --- Turbine, condenser and feed ---------------------------------------------------------
// All the feedwater heating is one direct-contact heater on one bleed
const TX = CX + 38, BLEED = 2.25e6;
add('turbine-1', 'turbine-generator', 'Turbine-Generator', { x: TX, y: 74 }, 13, {
  width: 20, height: 5, orientation: 'left-right', generatorEnd: 'inlet', stages: 1, running: true, power: 0,
  ratedPower: 1115e6, ratedSteamFlow: STEAM, efficiency: 0.85, governorValve: 0.22, generatorEfficiency: 0.98, nqa1: false, pressureRating: 100,
  ports: [port('inlet', -8, 0, 'in', { planSide: 'S' }), port('extraction-1', -2, 2.5, 'out'), port('outlet', 10, 0, 'out')],
  extractionPorts: [{ id: 'extraction-1', pressure: BLEED }], designInletPressure: 6.65e6,
  inletFluid: vapor(319, 10000), outletFluid: mixed(P_CONDENSER, 0.9),
});
line('pipe-steam-2', 'right', 0.6, 'turbine-1', 'inlet', 0, STEAM_AREA, 50, { resistanceCoeff: 2, initialFlowRate: STEAM });
add('condenser-1', 'condenser', 'Condenser', { x: TX + 4, y: 74 }, 1, {
  width: 14, height: 9, pressureRating: 2, heatRejection: 0, fillLevel: 0.2, coolingWaterTemp: 293, coolingWaterFlow: 90000, coolingCapacity: 2.3e9, tubeCount: 50000,
  nqa1: false, fluid: mixed(P_CONDENSER, 0.1),
  ports: [port('condenser-1-inlet', -5, -4.5, 'in'), port('condenser-1-bottom', 0, 4.5, 'out'), port('condenser-1-bypass', -7, -2)],
});
line('turbine-1', 'outlet', 0, 'condenser-1', 'inlet', 9, 70, 11.5, { resistanceCoeff: 1 });
valve('val-bypass-1', 'Turbine Bypass Valves (25%)', 'globe', { x: TX - 12, y: 68 }, 8, 0.35, { pressureRating: 100, volume: 1, nqa1: false, fluid: steam });
line('pipe-steam-2', 'right', 0.6, 'val-bypass-1', 'in', 0, 0.05, 30, { resistanceCoeff: 2 });
line('val-bypass-1', 'out', 0, 'condenser-1', 'bypass', 7, 0.15, 20, { resistanceCoeff: 2 });

valve('val-bleed-1', 'Bleed Non-Return Valve', 'check', { x: TX - 2, y: 82 }, 11, 1,
  { opening: 1, crackingPressure: 1000, pressureRating: 60, volume: 8, nqa1: false, fluid: vapor(saturationTemperature(BLEED) + 1, BLEED) });
add('heater-1', 'tank', 'Feedwater Heater (all stages as one)', { x: TX - 2, y: 92 }, 18, {
  width: 9, height: 9, wallThickness: 0.05, fillLevel: 0.6, pressureRating: 30, nqa1: false, fluid: mixed(P_HEATER, 0),
  ports: [port('heater-1-condensate', 3, -4), port('heater-1-steam', 0, -4), port('heater-1-draw-1', -1, 4.5), port('heater-1-draw-2', 1, 4.5), port('heater-1-relief', 1.5, -4.5)],
});
line('turbine-1', 'extraction-1', 0, 'val-bleed-1', 'in', 0, 0.4, 12, { resistanceCoeff: 2, initialFlowPhase: 'vapor', initialFlowRate: 550 });
line('val-bleed-1', 'out', 0, 'heater-1', 'steam', 8.5, 0.4, 20, { resistanceCoeff: 2, initialFlowPhase: 'vapor', initialFlowRate: 550, toOpeningHeight: 0.9 });
valve('val-heater-rv-1', 'Feedwater Heater Relief Valve', 'relief', { x: TX + 5, y: 92 }, 27, 0.3, { setpoint: 2.8e6, blowdown: 0.05, pressureRating: 40, volume: 0.2, nqa1: false, fluid: vapor(T_FEED, P_HEATER) });
line('heater-1', 'relief', 8.95, 'val-heater-rv-1', 'in', 0, 0.07, 4);
line('val-heater-rv-1', 'out', 0, 'atmosphere', '', 25, 0.07, 5);

pump('cond-pump-1', 'Condensate Pumps', { x: TX + 4, y: 86 }, -5, { diameter: 0.9, ratedFlow: 1400, ratedHead: 330, pressureRating: 60, dischargeCheck: true, nqa1: false, fluid: liquid(T_CONDENSER - 1, P_CONDENSER) });
line('condenser-1', 'bottom', 0.1, 'cond-pump-1', 'inlet', 0, 0.9, 16, { resistanceCoeff: 1 });
line('cond-pump-1', 'outlet', 0, 'heater-1', 'condensate', 8.5, 0.35, 45, { resistanceCoeff: 4 });
for (const k of [1, 2]) {
  const id = `fw-pump-${k}`, y = 90 + 4 * k, fluid = liquid(T_FEED, P_HEATER);
  pump(id, `Feedwater Pump ${'AB'[k - 1]}`, { x: TX - 12, y }, 0, { diameter: 0.6, speed: 0.88, ratedFlow: 1100, ratedHead: 850, pressureRating: 130, dischargeCheck: true, nqa1: false, fluid });
  line('heater-1', `draw-${k}`, 0, id, 'inlet', 0, 0.7, 36, { resistanceCoeff: 1, initialFlowRate: STEAM / 2 });
  // (each on the side of the vessel its jet pumps are)
  const pipe = `pipe-feed-${k}`, x = k === 1 ? CX + 12 : CX - 12, run = k === 1 ? 8 : -8, y0 = CY + 8 + 2 * k;
  add(pipe, 'pipe', `Feedwater Line ${'AB'[k - 1]}`, { x, y: y0 }, DRYWELL_FLOOR, {
    diameter: 0.5, thickness: 0.04, length: 8, pressureRating: 130, fluid: liquid(T_FEED, P_DOME + 3.3e5), rotation: k === 1 ? 0 : Math.PI,
    ports: [port(`${pipe}-left`, 0, 0), port(`${pipe}-right`, 8, 0)], endPosition: { x: x + run, y: y0 }, endElevation: DRYWELL_FLOOR,
  });
  line(id, 'outlet', 0, pipe, 'right', 0.25, 0.2, 45, { resistanceCoeff: 3, initialFlowRate: STEAM / 2 });
  // The ring over the annulus cools all the water going down it, but the vessel
  // here is one node, all of it boiling: so the feed goes straight to where that
  // water goes next, in the same shares
  for (const [to, toPort, height, share] of [[`jet-${k}`, 'suction', JETS.height, SUCTION], [`pipe-suction-${k}`, 'left', LOOP_BORE / 2, DRIVE]] as const) {
    line(pipe, 'left', 0.25, to, toPort, height, 0.2 * share / (SUCTION + DRIVE), 30, { resistanceCoeff: 4, initialFlowRate: STEAM / 2 * share / (SUCTION + DRIVE) });
  }
}

// --- High-pressure injection: steam-driven, from the condensate storage tank ------------------
add('cst-1', 'tank', 'Condensate Storage Tank', { x: -2, y: 104 }, 0, {
  width: 14, height: 12, wallThickness: 0.02, fillLevel: 0.9, pressureRating: 2, nqa1: false, fluid: mixed(3600, 1e-5), initialNcg: { N2: 0.78, O2: 0.21 },
  ports: [port('cst-1-hpci', 3, 6), port('cst-1-rcic', -3, 6)],
});
// (steam left in the casings, which stand shut off between the drive's valve and the exhaust's)
const idle = vapor(400, 1.4e5);
const injection = (id: string, label: string, y: number, flow: number, drive: number, exhaust: string, steamArea: number): void => {
  add(id, 'turbine-driven-pump', `${label} Pump`, { x: 14, y }, 0, {
    width: 4, height: 1.5, orientation: 'left-right', stages: 1, running: true, ratedSteamFlow: drive, turbineEfficiency: 0.6, governorValve: 0,
    pumpFlow: 0, ratedPumpFlow: flow, ratedHead: 900, pumpEfficiency: 0.75, pressureRating: 110, inletFluid: idle, outletFluid: idle,
    ports: [port(`${id}-steam-inlet`, -2, -0.5, 'in'), port(`${id}-steam-exhaust`, -2, 0.5, 'out'), port(`${id}-pump-suction`, 2, 0.5, 'in'), port(`${id}-pump-discharge`, 2, -0.5, 'out')],
  });
  line('rv-1', 'hpci-steam', H.steam - 1, id, 'steam-inlet', 1.2, steamArea, 60);
  const back = `val-${id}ex`;
  valve(back, `${label} Exhaust Check Valve`, 'check', { x: 22, y: y - 1 }, 1, round(Math.sqrt(4 * 6 * steamArea / Math.PI), 2), { crackingPressure: 5000, pressureRating: 20, fluid: idle });
  line(id, 'steam-exhaust', 1, back, 'in', 0, 6 * steamArea, 8);
  line(back, 'out', 0, 'wetwell-1', exhaust, 3.5, 6 * steamArea, 12, { toHoleDiameter: 0.02 });
  line('cst-1', id.slice(0, 4), 0.5, id, 'pump-suction', 0.3, flow / 3000, 30, { toPhaseTolerance: 0 });
  const check = `val-${id}cv`;
  valve(check, `${label} Check Valve`, 'check', { x: 22, y: y + 3 }, 0, round(Math.sqrt(flow / 5000), 2), { crackingPressure: 10000, pressureRating: 110, fluid: liquid(300, 1e5) });
  line(id, 'pump-discharge', 0.3, check, 'in', 0, flow / 5000, 12);
  line(check, 'out', 0, 'rv-1', 'feedwater', H.feed, flow / 5000, 60);
};
injection('hpci-1', 'HPCI', 98, 355, 23, 'hpci-exhaust', 0.02);
injection('rcic-1', 'RCIC', 104, 38, 4, 'rcic-exhaust', 0.004);

// --- Low-pressure injection, from the suppression pool -------------------------------------------
const SUCTION_HEIGHT = 2, cold = liquid(T_ROOM, 1.4e5);
for (const k of [1, 2]) {
  const A = 'AB'[k - 1];
  // Two pumps of a loop as one. Limerick's LPCI goes in through the shroud
  pump(`lpci-pump-${k}`, `RHR/LPCI Pumps ${A} (2)`, { x: 14, y: 50 + 5 * k }, -1, { diameter: 0.9, running: false, ratedFlow: 1260, ratedHead: 95, pressureRating: 35, dischargeCheck: true, fluid: cold });
  line('wetwell-1', `suction-${k}`, SUCTION_HEIGHT, `lpci-pump-${k}`, 'inlet', 0, 0.55, 20, { resistanceCoeff: 2, toPhaseTolerance: 0 });
  pump(`cs-pump-${k}`, `Core Spray Pumps ${A} (2)`, { x: 14, y: 62 + 5 * k }, -1, { diameter: 0.6, running: false, ratedFlow: 394, ratedHead: 200, pressureRating: 50, dischargeCheck: true, fluid: cold });
  line('wetwell-1', `suction-${k + 2}`, SUCTION_HEIGHT, `cs-pump-${k}`, 'inlet', 0, 0.25, 20, { resistanceCoeff: 2, toPhaseTolerance: 0 });
  line(`lpci-pump-${k}`, 'outlet', 0, 'cb-1', 'outlet', BARREL - 1, 0.2, 60, { resistanceCoeff: 3 });
  line(`cs-pump-${k}`, 'outlet', 0, 'cb-1', 'outlet', BARREL - 0.5, 0.06, 60, { resistanceCoeff: 3 });
}
valve('val-vent-1', 'Hardened Wetwell Vent', 'gate', { x: CX - 15, y: CY - 12 }, 15, 0.4, { pressureRating: 20, fluid: vapor(T_ROOM, 3000), initialNcg: N2_INERTED });
line('wetwell-1', 'vent', 15.3, 'val-vent-1', 'in', 0, bore(0.4), 8);
line('val-vent-1', 'out', 0, 'atmosphere', '', 50, bore(0.4), 60);

// --- Controls ------------------------------------------------------------------------------------
add('bui-ctl', 'building', 'Control Building', { x: TX - 1.5, y: 46 }, 0, {
  sealing: 'sealed', shape: 'rectangle', width: 19.5, length: 17, height: 5, steelForm: 'rebar', steelFraction: 0.05, pressureRating: 2,
  fillLevel: 0, ports: [], fluid: vapor(293, 101325), initialNcg: AIR,
});
get('bui-ctl').wallThickness = round(buildingWalls(get('bui-ctl'), 2).wall);
let slot = 0;
const controller = (id: string, label: string, more: object): void => {
  const k = slot++;
  components.push([id, { id, type: 'controller', label, position: { x: TX - 8.5 + 3.5 * (k % 5), y: 52 - 4 * Math.floor(k / 5) }, rotation: 0, elevation: 0, width: 2.5, height: 2.5, ports: [], ...more, containedBy: 'bui-ctl' }]);
};
const pid = (id: string, label: string, spec: object): void => controller(id, label, { controllerType: 'pid', pid: spec });
controller('ctl-scram-1', 'Reactor Protection (SCRAM)', { controllerType: 'scram', connectedCoreId: 'cb-1', setpoints: { highPower: 118, lowPower: 2, highFuelTemp: 0.95, lowCoolantFlow: 1500 } });
pid('ctl-rods-1', 'Rod Control (Power)', { sensor: { kind: 'reactor-power', targetId: '' }, setpoint: 1, actuator: { kind: 'control-rods', targetId: '', min: 0, max: 1, rateLimit: 0.001 } });
pid('ctl-gov-1', 'Dome Pressure (Governor)', { sensor: { kind: 'node-pressure', targetId: 'rv-1' }, setpoint: P_DOME, invert: true, aggressiveness: 2, actuator: { kind: 'governor-valve', targetId: 'turbine-1', min: 0.02, max: 1, rateLimit: 0.2 } });
pid('ctl-bypass-1', 'Dome Pressure (Bypass)', { sensor: { kind: 'node-pressure', targetId: 'rv-1' }, setpoint: P_DOME + 1.5e5, invert: true, aggressiveness: 6, actuator: { kind: 'valve-position', targetId: 'val-bypass-1', min: 0, max: 1, rateLimit: 0.5 } });
// (each pump would answer the whole of a change in steam flow: no feedforward)
for (const k of [1, 2]) {
  pid(`ctl-level-${k}`, `RPV Level (Feedwater ${'AB'[k - 1]})`, { sensor: { kind: 'node-level', targetId: 'rv-1' }, setpoint: round(H.level, 1), aggressiveness: 0.3,
    actuator: { kind: 'pump-speed', targetId: `fw-pump-${k}`, min: 0.05, max: 1, rateLimit: 0.05 } });
}
pid('ctl-heater-1', 'Heater Level (Condensate Pumps)', { sensor: { kind: 'node-level', targetId: 'heater-1' }, setpoint: 5.4, aggressiveness: 2, actuator: { kind: 'pump-speed', targetId: 'cond-pump-1', min: 0.05, max: 1, rateLimit: 0.05 } });
for (const [id, name] of [['hpci-1', 'HPCI'], ['rcic-1', 'RCIC']]) {
  pid(`ctl-${id}`, `${name} (RPV level)`, { sensor: { kind: 'node-level', targetId: 'rv-1' }, setpoint: 14, actuator: { kind: 'governor-valve', targetId: id, min: 0, max: 1, rateLimit: 0.1 }, mode: 'manual', manualOutput: 0 });
}

// What starts and stops by itself. Levels are the instruments', in inches over their zero
// (527.5 in over the vessel's); the setpoints are typical BWR/4 ones from memory.
const level = (inches: number): number => round((527.5 + inches) * IN, 2);
const L1 = level(-129), L2 = level(-38), L3 = level(12.5), L8 = level(54);
const DRYWELL_HIGH = psig(1.68);
// Steam pressure their turbines are shut off at
const HPCI_STEAM = psig(100), RCIC_STEAM = psig(60);
const rpv = { kind: 'node-level', targetId: 'rv-1' }, dome = { kind: 'node-pressure', targetId: 'rv-1' }, drywell = { kind: 'node-pressure', targetId: 'bui-1' };
const pumps = (ids: string[], running: boolean): object[] => ids.map(id => ({ kind: 'pump', id, running, ...(running ? { speed: 1 } : {}) }));
const auto = (id: string): object => ({ kind: 'controller', id, mode: 'auto' });
const shut = (id: string): object => ({ kind: 'controller', id, mode: 'manual', manualOutput: 0 });
const LOW_PRESSURE = ['cs-pump-1', 'cs-pump-2', 'lpci-pump-1', 'lpci-pump-2'];
const FEED_OFF = [shut('ctl-level-1'), shut('ctl-level-2'), ...pumps(['fw-pump-1', 'fw-pump-2'], false)];
const logic = (id: string, label: string, conditions: object[], actions: object[], delay = 0): void =>
  controller(id, label, { controllerType: 'trip', trip: { conditions, actions, ...(delay ? { delay } : {}) } });
const only = (c: object): object => ({ ...c, permissive: true });
logic('ctl-trip-1', 'Reactor Trip (L3, Drywell, Dome, MSIV)', [{ sensor: rpv, below: L3 }, { sensor: drywell, above: DRYWELL_HIGH },
  { sensor: dome, above: psig(1055) }, { sensor: { kind: 'valve-position', targetId: 'val-msiv-1' }, below: 0.9 }], [{ kind: 'scram', reason: 'trip logic' }]);
logic('ctl-start-1', 'HPCI Start (L2, Drywell)', [{ sensor: rpv, below: L2 }, { sensor: drywell, above: DRYWELL_HIGH }, only({ sensor: dome, above: HPCI_STEAM })], [auto('ctl-hpci-1')]);
logic('ctl-start-2', 'RCIC Start, Recirc Trip (L2)', [{ sensor: rpv, below: L2 }], [auto('ctl-rcic-1'), ...pumps(['recirc-pump-1', 'recirc-pump-2'], false)]);
logic('ctl-start-3', 'Core Spray, LPCI Start (L1, Drywell)', [{ sensor: rpv, below: L1 }, { sensor: drywell, above: DRYWELL_HIGH }], pumps(LOW_PRESSURE, true));
logic('ctl-high-1', 'HPCI, RCIC, Feed Stop (L8)', [{ sensor: rpv, above: L8 }], [shut('ctl-hpci-1'), shut('ctl-rcic-1'), ...FEED_OFF]);
// The feed pumps are turbine-driven in the plant: no steam, no feed. The valves take 3 s or more
// to shut there and none here, so the time is the logic's.
logic('ctl-isolate-1', 'Steam Line Isolation (L1, Low Pressure)', [{ sensor: rpv, below: L1 }, { sensor: { kind: 'node-pressure', targetId: 'pipe-steam-1' }, below: psig(756) }],
  [{ kind: 'valve', id: 'val-msiv-1', position: 0 }, ...FEED_OFF], 3);
const running = only({ sensor: { op: 'max', inputs: LOW_PRESSURE.map(targetId => ({ kind: 'pump-speed', targetId })) }, above: 0.5 });
const ADS = [{ kind: 'valve', id: 'val-srv-2', position: 1 }];
logic('ctl-ads-1', 'ADS (L1 and Drywell, 105 s)', [{ sensor: rpv, below: L1 }, only({ sensor: drywell, above: DRYWELL_HIGH }), running], ADS, 105);
logic('ctl-ads-2', 'ADS (L1 alone, 525 s)', [{ sensor: rpv, below: L1 }, running], ADS, 525);
logic('ctl-isolate-2', 'HPCI Isolation (Low Steam Pressure)', [{ sensor: dome, below: HPCI_STEAM }], [shut('ctl-hpci-1')]);
logic('ctl-isolate-3', 'RCIC Isolation (Low Steam Pressure)', [{ sensor: dome, below: RCIC_STEAM }], [shut('ctl-rcic-1')]);

// Lagged, as it is in the plant: bare, it would heat the drywell to its high-pressure trip in minutes
for (const [id, c] of components) if (c.containedBy === 'bui-1' && id !== 'val-vb-1') c.insulationThickness = 0.09;

lengthenLines(components, connections);
const plant = {
  _comment: 'A full-size BWR/4 (3293 MWt) in a Mark II containment, loosely Limerick. ECCS, ADS, isolation and scram act by themselves (the trip logic cabinets in the control building: inhibit one to fail its system). Scenario levers: val-break-1 (recirculation ' +
    'suction LOCA), val-msiv-1 (isolation), val-srv-2 (ADS), ctl-hpci-1 and ctl-rcic-1, the lpci and cs pumps, val-vent-1. Generated by scripts/gen-bwr4-mk2.ts.',
  components, connections,
};
fs.writeFileSync(path.join(DIR, 'bwr4-mk2.json'), JSON.stringify(plant, null, 1) + '\n');
console.log(`drywell ${drywellWidth} m wide, wall ${get('bui-1').wallThickness} m; wetwell ${wetwellWidth} m wide, ${(Math.PI / 4 * wetwellWidth ** 2 * (WETWELL_HEIGHT - POOL_DEPTH)).toFixed(0)} m3 of gas; ` +
  `vessel ${volumes.total.toFixed(0)} m3, ${volumes.core.toFixed(0)} inside the shroud; level at ${get('rv-1').fillLevel} of the rest`);
