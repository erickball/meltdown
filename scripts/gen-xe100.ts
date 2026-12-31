/**
 * Generator for the Xe-100 preset family: src/presets/xe100.json and its
 * four scenario presets, xe100-sbo / -dlofc / -chute / -sgtr.json (the same
 * plant with a timed accident sequence attached).
 *
 * X-energy Xe-100: 200 MWt helium-cooled pebble-bed module, 60 bar primary,
 * 260 C core inlet / 750 C core outlet, feeding a HELICAL ONCE-THROUGH steam
 * generator with WATER IN THE TUBES and HELIUM ON THE SHELL SIDE - the
 * opposite of our HTGR preset, and the arrangement that makes an SG tube leak
 * push steam INTO the primary coolant.
 *
 * Built as the plant is actually arranged:
 *
 *  - Everything above grade. The steam generator vessel stands on the ground
 *    floor of its own building and the reactor vessel is ELEVATED beside it,
 *    so the coaxial cross-vessel runs from low on the RPV (just under the
 *    core) into the TOP of the SG vessel.
 *  - Downward core flow. Cold helium enters the RPV at the duct elevation,
 *    climbs the downcomer to the top plenum, flows DOWN through the pebble
 *    bed and leaves the bottom of the core straight into the hot gas duct.
 *  - Two rectangular buildings sharing a wall, the cross-vessel passing
 *    through it, with a small gas path around the penetration.
 *  - Two circulators in parallel on top of the SG bundle, INSIDE the SG
 *    pressure vessel.
 *  - A steam and a feedwater isolation valve on each bundle, joining outboard
 *    common main-steam and feedwater pipes; the MSSV/dump on the steam pipe.
 *  - A regenerative feed train: LP heater, deaerator and HP heater, each on
 *    its own turbine extraction, with the heater drains cascading backwards
 *    down the train. Two feed pumps in parallel under the elevated deaerator.
 *  - Spring safety valves on each steam line inboard of its isolation valve,
 *    venting outdoors, set above the turbine bypass that dumps to the
 *    condenser.
 *
 * The comments below explain the design point, each component, each
 * connection and the control philosophy, including the tuning history that
 * produced the numbers.
 *
 * Run: npx tsx scripts/gen-xe100.ts [outDir]
 *
 * outDir defaults to src/presets. The five files there are this script's
 * output and nothing else: change the plant HERE and re-run, never by editing
 * the JSON, or the next run silently undoes the edit.
 * scripts/test-xe100-generator.ts fails when the two disagree.
 */

import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { heatExchangerPorts } from '../src/construction/construction-manager';
import { shortConnections } from '../src/construction/connection-length';
import { designWallThickness, crossVesselWalls, buildingWalls } from '../src/simulation/wall-sizing';
import { reactorBarrelExtent } from '../src/reactor-geometry';
import { valveVisualHeight } from '../src/types';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = process.argv[2] ?? path.join(HERE, '..', 'src', 'presets');

// ---------------------------------------------------------------------------
// Design point
// ---------------------------------------------------------------------------
const P_HE_BAR = 60;            // primary helium pressure (bar)
// Design pressure of the primary helium boundary - the rating every primary
// wall is sized from (ASME Section III, wall-sizing.ts), ~17% over the
// operating helium. It used to be 90 with a hand-set 0.22 m RPV wall: 2.6x
// the code minimum, a 450-bar vessel holding 60 bar.
const P_DESIGN_BAR = 70;
const T_CORE_IN = 533;          // K (260 C)
const T_CORE_OUT = 1023;        // K (750 C)
const THERMAL_POWER = 200e6;    // W

const P_STEAM = 165e5;          // Pa - once-through SG outlet
const T_STEAM = 838;            // K (565 C) main steam
const T_FEED = 473;             // K (200 C) feedwater
const FEED_FLOW = 77;           // kg/s - design feedwater = design steam flow
// Feedwater is heated in three steps, each by steam bled from the turbine at
// the lowest pressure that will do the job, so the steam does as much work as
// it can first. Bleed flows are the design heat balance of the train:
//   LP heater   63 kg/s of condensate 39 ->  95 C, 15 MW
//   deaerator   mixes to saturation at 6 bar, 159 C
//   HP heater   77 kg/s of feed 162 -> 200 C, 13 MW
const P_EXTRACTION = 25e5;      // Pa - HP heater bleed point in the turbine
const P_EXTRACTION_DA = 6.5e5;  // Pa - deaerator bleed
const P_EXTRACTION_LP = 1.2e5;  // Pa - LP heater bleed
const EXTRACTION_FLOW = 6.2;    // kg/s - HP heater
const EXTRACTION_FLOW_DA = 7.6; // kg/s - deaerator
const EXTRACTION_FLOW_LP = 7.1; // kg/s - LP heater
const FEED_PUMP_RATED_FLOW = 40; // kg/s - each of the two feed pumps
const HOTWELL_MAKEUP_LEVEL = 0.6;   // m - the hotwell rides at about 1 m
const P_DEAERATOR = 6e5;        // Pa - the DA bleed less its line loss
const T_DEAERATOR = 432;        // K - saturation at P_DEAERATOR
const T_LP_HEATER = 368;        // K - condensate leaving the LP heater
// What the condensate pump moves: the feed, less what the deaerator collects
// from its own bleed and from the HP heater's drain
const CONDENSATE_FLOW = FEED_FLOW - EXTRACTION_FLOW - EXTRACTION_FLOW_DA;   // 63.2

// Where the plant settles, read off runs of this preset (probe-xe100-load.ts).
// These are not design inputs: the numbers above decide where it goes, and these
// only start it there, so that a session opens on a plant at power and not on
// ten minutes of it filling its boiler and warming its graphite. If a change
// moves the operating point, the start drifts for a while; read them off again.
const START = {
  sgHeliumOut: 503,      // K - helium off the bundles, and the vessel space it fills
  annulus: 509,          // K - the cold return, warmed a little on its way back
  coreIn: 522,           // K
  coreOut: 994,         // K
  shellMean: 619,        // K - the shell-side helium, averaged up the bundles
  pebbles: 1024,         // K
  kernels: 1067,         // K
  reflector: { inner: 872, outer: 578 },  // K
  economizer: 0.724,     // of the tube length, feed end
  superheater: 0.102,    // of the tube length, steam end
  // The boiler is filled as if each section were heated evenly along its
  // length. The settled one takes more heat at the cold end of each, so it
  // stands a little warmer in the middle; filling between end temperatures
  // this much higher puts the same heat in it.
  boilerFill: { feed: 481, steam: 850 },  // K
  feed: 475,             // K - leaving the HP heater
  condensate: 304,       // K
  condenserPressure: 4450, // Pa - saturation at that
};

// Trace steam pressure in the helium spaces. `fluid.pressure` on a gas node is
// the STEAM partial pressure; the helium is added on top of it from
// initialNcg (bar). Keep it small but nonzero - fluid.mass is water-only, so a
// helium node is "vapor at trace steam pressure + NCG".
const P_TRACE_STEAM = 700;      // Pa - steam partial pressure in the helium spaces
const HE = { He: P_HE_BAR };

// Primary walls from the design pressure (ASME Section III Class 1, SA-533B
// unless the component names its own material) - the same sizing the
// factory and the construction dialogs use, so the preset's walls are what
// a player would get building the same vessel.
const primaryWall = (innerDiameter: number, material?: string) => designWallThickness({
  pressureBar: P_DESIGN_BAR, diameter: innerDiameter, measuredOn: 'inner',
  form: 'welded', nqa1: true, material,
});
// The duct's outer shell (Alloy 800H, sized on its OD). The inner pipe is an
// insulated liner across a ~1 bar differential, not a pressure wall, so it
// keeps its own 20 mm.
const ductShellWall = (outerDiameter: number, innerDiameter: number) =>
  crossVesselWalls(P_DESIGN_BAR, outerDiameter, innerDiameter, true, 'alloy-800h').outerWallThickness;
const AIR = { N2: 0.78, O2: 0.21, Ar: 0.009 };

// ---------------------------------------------------------------------------
// Elevations: the whole primary is above grade
// ---------------------------------------------------------------------------
// The SG vessel stands on the ground floor and the cross-vessel enters it
// near the top; the RPV is raised so that the same duct leaves it just under
// the core. The duct centerline is the bundle top, so the whole heat sink
// sits below the core - which is also why LOFC natural circulation is weak
// and conduction/radiation carry the decay heat, as in the real plant. The
// RCCS panels and tank keep the geometry relative to the vessel that the
// thermosyphon was verified with (panels from the RPV base up, tank 26 m
// above the lower panel), lifted with the vessel.
const SG_VESSEL_HEIGHT = 19.5;          // head room over the circulators
const SG_BUNDLE_BASE = 1.5;             // OTSG bundle stands on the vessel floor
const SG_BUNDLE_HEIGHT = 14;
const SG_BUNDLE_WIDTH = 2.8;
const SG_PLENUM = 0.8;                  // tube-side headers, below and above the bundle
const SG_BUNDLE_TOP = SG_BUNDLE_BASE + SG_BUNDLE_HEIGHT;   // 15.5 m
const DUCT_OD = 1.8;
const DUCT_CENTERLINE = SG_BUNDLE_TOP;  // hot gas enters the bundle at its top
const DUCT_BASE = DUCT_CENTERLINE - DUCT_OD / 2;           // 14.6 m
// The annulus lines meet the duct at its axis (the connection elevation,
// DUCT_OD / 2); their nozzles are only DRAWN this far off the axis, on the
// side facing the other end of the line, clear of the inner pipe's nozzle.
// Port local y = 0 is the duct centerline (the inner pipe); the annulus band
// starts at the inner pipe's outer wall, 0.52 from the centerline, and runs
// out to the shell's inner wall, so 0.65 lands inside the band.
const ANNULUS_NOZZLE_DROP = 0.65;
const CIRCULATOR_BASE = 16.0;           // above the bundle, under the vessel dome
// Nozzle heights on the SG vessel, above its floor
const SG_IN_ELEVATION = 1.5;            // bundle discharge into the vessel space, low
const SG_SUCTION_ELEVATION = 16.5;      // circulator suctions, beside the circulators

// The reactor vessel and its core barrel. The barrel is placed by the SAME
// formula the vessel painter draws it with (reactor-geometry.ts): its gaps
// are measured from the inner dome surface at the barrel's radius, and a
// 4.4 m barrel in a 4.6 m vessel meets the heads 1.74 m up the curve. The
// top gap is whatever leaves an 11 m barrel, so the core-barrel component
// (whose height sets the core's volume) IS the barrel on screen and its top
// and bottom ports sit on the drawn ends.
const RPV_HEIGHT = 20;
const RPV_ID = 4.6, RPV_WALL = primaryWall(RPV_ID);   // ~90 mm at 70 bar
// The barrel wraps the SIDE REFLECTOR (core 2.4 m + 2 x 1.0 m graphite), not
// the bare bed - the downcomer is the narrow annulus between barrel and
// vessel.
const BARREL_DIAMETER = 4.4, BARREL_THICKNESS = 0.06;
const BARREL_GAP = 1.5;                 // under the barrel
const CORE_BARREL_HEIGHT = 11;
const CORE_BOTTOM_IN_BARREL = 0.4;
const rpvGeometry = (barrelTopGap: number) => ({
  height: RPV_HEIGHT, wallThickness: RPV_WALL, innerDiameter: RPV_ID,
  barrelDiameter: BARREL_DIAMETER, barrelThickness: BARREL_THICKNESS,
  barrelBottomGap: BARREL_GAP, barrelTopGap,
});
const BARREL_TOP_GAP = reactorBarrelExtent(rpvGeometry(0)).height - CORE_BARREL_HEIGHT;
const BARREL = reactorBarrelExtent(rpvGeometry(BARREL_TOP_GAP));   // from the RPV base
// The downcomer node's volume, pinned at what the factory derived for the
// old 1.5 m / 1.5 m gaps (it takes height less both gaps when no volume is
// given), so re-seating the barrel changes the drawing and not the plant.
const RPV_DOWNCOMER_VOLUME =
  Math.PI * ((RPV_ID / 2) ** 2 - (BARREL_DIAMETER / 2 + BARREL_THICKNESS) ** 2) * (RPV_HEIGHT - 2 * 1.5);
// RPV base: raised so the duct centerline sits 0.4 m under the fuel
// Not rounded: the barrel bottom (the core outlet) must sit exactly on the
// duct's axis, so the hot duct runs straight into it
const RPV_LIFT = DUCT_CENTERLINE + 0.4 - CORE_BOTTOM_IN_BARREL - BARREL.bottom;
// Sanity: the duct centerline must sit a little BELOW the core bottom
const CORE_BOTTOM_ABS = RPV_LIFT + BARREL.bottom + CORE_BOTTOM_IN_BARREL;   // ~15.9 m
if (!(DUCT_CENTERLINE < CORE_BOTTOM_ABS && DUCT_CENTERLINE > RPV_LIFT)) {
  throw new Error(`Duct centerline ${DUCT_CENTERLINE} m is not between the RPV base ${RPV_LIFT} and the core bottom ${CORE_BOTTOM_ABS}`);
}

// ---------------------------------------------------------------------------
// Plan layout (metres). The reactor building's clear space spans x 28-50,
// the SG building's x 52.7-66.7, and both run y 67-89. A building's width is its
// CLEAR width and its wall stands outside it, so two halls that share a wall
// are set that wall's thickness apart: their two walls then stand in the same
// place, and neither is inside the other's room. P_BUILDING_BAR makes the
// reactor building's wall 2.67 m and the SG building's 2.23 m; the gap is the
// thicker, and 3 cm so that its outer face is not in the plane of the next
// room's inner one.
// ---------------------------------------------------------------------------
const SHARED_WALL = 2.7;
const RX_BLDG = {
  x: 39, y: 78, width: 22, length: 22, height: 60,
  // Slabs under the reactor vessel and under the RCCS tank: elevation of the
  // underside, and thickness
  floors: [11, 37], floorThickness: [1, 1],
};
const SG_BLDG = { x: 59.7, y: 78, width: 14, length: 22, height: 26 };
const RX_EAST_FACE = RX_BLDG.x + RX_BLDG.width / 2;           // 50
const SG_WEST_FACE = SG_BLDG.x - SG_BLDG.width / 2;           // 52.7
if (Math.abs(SG_WEST_FACE - RX_EAST_FACE - SHARED_WALL) > 1e-9) throw new Error('buildings do not share a wall');
if (!(RX_BLDG.floors[0] + RX_BLDG.floorThickness[0] <= RPV_LIFT)) throw new Error('the lower slab is not under the RPV');

const RPV_X = 44;
const SG_X = 55, SG_WIDTH = 4.2;
const RPV_OUTER_FACE = RPV_X + RPV_ID / 2 + RPV_WALL;          // 46.52
const SG_OUTER_FACE = SG_X - SG_WIDTH / 2;                     // 52.9
const DUCT_LENGTH = +(SG_OUTER_FACE - RPV_OUTER_FACE).toFixed(2);   // wall to wall, 6.38 m
const DUCT_X = +((RPV_OUTER_FACE + SG_OUTER_FACE) / 2).toFixed(2);
if (!(RPV_OUTER_FACE < RX_EAST_FACE && SG_OUTER_FACE > SG_WEST_FACE)) {
  throw new Error('the cross-vessel must pass through the shared wall');
}

// The turbine hall. The machine stands on a deck over its own condenser, so
// the exhaust drops straight down into it, and the condensate pump stands in a
// pit: the hotwell is at saturation, and the height of the water over the pump
// is all that keeps it from cavitating.
const TURBINE_DECK = 7;
const CONDENSER_BASE = 1;
const COND_PUMP_PIT = -2;
const STEAM_LINE_END = { x: 72.5, y: 72, elevation: TURBINE_DECK + 1.3 };   // at the stop valve

const components: Array<[string, any]> = [];
const connections: any[] = [];

function add(id: string, obj: Record<string, unknown>) {
  components.push([id, Object.assign({ id }, obj)]);
}

// planSide: the side of the component the nozzle is on in plan (grid view)
function ports(list: Array<[string, number, number, string?, string?]>) {
  return list.map(([id, x, y, direction, planSide]) => ({
    id, position: { x, y }, direction: direction || 'both', ...(planSide ? { planSide } : {}),
  }));
}

function connect(from: string, fromPort: string, to: string, toPort: string, opts: Record<string, number | string>) {
  connections.push(Object.assign({
    fromComponentId: from, fromPortId: fromPort,
    toComponentId: to, toPortId: toPort,
  }, opts));
}

// Helium fluid block for a primary-side component
function heFluid(T: number) {
  return { temperature: T, pressure: P_TRACE_STEAM, phase: 'vapor', quality: 1, flowRate: 0 };
}

// ---------------------------------------------------------------------------
// Buildings: two rectangular halls sharing a wall
// ---------------------------------------------------------------------------
// A building's `fluid.pressure` is the TOTAL (the factory subtracts the air
// partials to get the steam partial) - the one component with that
// convention.
// Both halls are built to hold P_BUILDING_BAR, and the wall follows from that:
// 2.67 m of reinforced concrete for the reactor building, 2.23 m for the SG
// building. A flat wall carries pressure in bending, so a square hall this
// size needs far more concrete to hold 4 bar than a cylinder would.
const P_BUILDING_BAR = 4;
function building(id: string, label: string, b: { x: number; y: number; width: number; length: number; height: number; floors?: number[]; floorThickness?: number[] },
                  portList: Array<[string, number, number, string?]>) {
  const steelFraction = 0.05;
  const spec = { shape: 'rectangle', width: b.width, length: b.length, height: b.height,
                 steelFraction, steelForm: 'rebar' as const, nqa1: true, label };
  const wallThickness = buildingWalls(spec, P_BUILDING_BAR).wall;
  add(id, {
    type: 'building', label,
    position: { x: b.x, y: b.y }, rotation: 0, elevation: 0,
    shape: 'rectangle', width: b.width, length: b.length, height: b.height,
    ...(b.floors ? { floors: b.floors, floorThickness: b.floorThickness } : {}),
    // steelForm explicitly, not left to buildingSpecOf's pre-model default:
    // declaring it is what tells the factory this building was authored
    // against the current wall model, so its thickness and rating are
    // checked against each other instead of being taken on trust.
    wallThickness, steelFraction, steelForm: 'rebar',
    pressureRating: P_BUILDING_BAR,
    fillLevel: 0,
    ports: ports(portList),
    fluid: { temperature: 300, pressure: 101325, phase: 'vapor', quality: 1, flowRate: 0 },
    initialNcg: AIR,
    nqa1: true,
  });
}

building('bui-rx', 'Reactor Building', RX_BLDG, [
  ['bui-rx-east', RX_BLDG.width / 2, 0],       // the penetration in the shared wall
  ['bui-rx-vent-2', -8, -RX_BLDG.length / 2],  // RCCS tank relief discharge
]);
building('bui-sg', 'Steam Generator Building', SG_BLDG, [
  ['bui-sg-west', -SG_BLDG.width / 2, 0],
  ['bui-sg-vent-1', +(SG_X - SG_BLDG.x).toFixed(2), -SG_BLDG.length / 2],  // primary safety valve discharge
]);

// ---------------------------------------------------------------------------
// Reactor vessel + pebble core (elevated)
// ---------------------------------------------------------------------------
// The RPV node lumps the downcomer with both plenums; the core is one
// well-mixed node. Neither carries an axial profile, so the flow direction
// through the core is set purely by how the connections below are wired.
add('rv-1', {
  type: 'reactorVessel', label: 'Xe-100 RPV',
  position: { x: RPV_X, y: 78 }, rotation: 0, elevation: RPV_LIFT,
  innerDiameter: RPV_ID, wallThickness: RPV_WALL, height: RPV_HEIGHT, pressureRating: P_DESIGN_BAR,
  fillLevel: 0,
  barrelDiameter: BARREL_DIAMETER, barrelThickness: BARREL_THICKNESS,
  barrelBottomGap: BARREL_GAP, barrelTopGap: BARREL_TOP_GAP,
  volume: RPV_DOWNCOMER_VOLUME,
  coreBarrelId: 'cb-1',
  // Port y is measured down from the vessel's centre
  ports: ports([
    // annulus return: at the duct's axis, where the annulus line meets the duct welded to the wall here
    ['rv-1-cold-leg', -RPV_ID / 2, RPV_HEIGHT / 2 - (DUCT_CENTERLINE - RPV_LIFT)],
    ['rv-1-core-in', 0, RPV_HEIGHT / 2 - (BARREL.top + BARREL_TOP_GAP / 2)],        // top plenum, over the barrel
  ]),
  fluid: heFluid(START.coreIn),
  nqa1: true, containedBy: 'bui-rx', initialNcg: HE,
});

add('cb-1', {
  type: 'coreBarrel', label: 'Pebble Core',
  position: { x: RPV_X, y: 78 }, rotation: 0, elevation: RPV_LIFT + BARREL.bottom,
  innerDiameter: 2.4, thickness: 0.06, height: CORE_BARREL_HEIGHT, bottomGap: BARREL_GAP, topGap: BARREL_TOP_GAP,
  fuelRodCount: 8, fuelTemperature: START.kernels, matrixStartTemperature: START.pebbles,
  reflectorStartTemperature: START.reflector,
  activeFuelHeight: 8.9, coreBottomElevation: CORE_BOTTOM_IN_BARREL,
  controlRodCount: 6, controlRodPosition: 0.85,
  initializeCritical: true, excessReactivity: 0.025,
  initialPower: THERMAL_POWER, controlRodWorth: 0.09,
  // On the barrel's ends. Helium enters the top and leaves the bottom
  // (downward core flow), but the ports are named for where they are.
  ports: ports([['cb-1-top', 0, -CORE_BARREL_HEIGHT / 2], ['cb-1-bottom', 0, CORE_BARREL_HEIGHT / 2]]),
  fluid: heFluid(START.coreOut),
  nqa1: true, containedBy: 'rv-1',
  // Xe-100 pebble: 60 mm graphite sphere, ~7 g heavy metal, 15.5% enriched
  fuelForm: 'pebbles', pebbleDiameter: 60, pebbleCount: 220000,
  heavyMetalPerPebble: 7, kernelMaterial: 'UCO', enrichment: 0.155,
  reflectorThickness: 1.0, thermalPower: THERMAL_POWER,
  initialNcg: HE,
});

// ---------------------------------------------------------------------------
// Steam generator vessel on the ground floor, bundle inside, circulators on top
// ---------------------------------------------------------------------------
// The OTSG bundle sits INSIDE its own pressure vessel (a tank), which is what
// makes the creep story honest without any special casing: the 750 C helium
// enters the bundle shell through the coaxial duct's inner pipe, flows DOWN
// the tube bundle giving up its heat, and exits the shell bottom at ~260 C
// into the surrounding vessel space - so the SG pressure boundary (the tank
// wall) only ever touches cold gas, exactly like the real design. The
// circulators sit above the bundle inside the same vessel, draw from the
// vessel space, and discharge into the coaxial duct's ANNULUS back to the
// RPV - no exposed cold piping at all, matching HTR-PM/Xe-100.
add('tank-sg-1', {
  type: 'tank', label: 'SG Vessel',
  position: { x: SG_X, y: 78 }, rotation: 0, elevation: 0,
  width: SG_WIDTH, height: SG_VESSEL_HEIGHT, wallThickness: primaryWall(SG_WIDTH), pressureRating: P_DESIGN_BAR,
  fillLevel: 0,
  ports: ports([
    ['tank-sg-in', 1.8, SG_VESSEL_HEIGHT / 2 - SG_IN_ELEVATION],               // bundle discharge, low
    ['tank-sg-suction-a', -1.0, SG_VESSEL_HEIGHT / 2 - SG_SUCTION_ELEVATION],  // circulator A suction
    ['tank-sg-suction-b', 1.0, SG_VESSEL_HEIGHT / 2 - SG_SUCTION_ELEVATION],   // circulator B suction
    ['tank-sg-top', 0, -SG_VESSEL_HEIGHT / 2],   // primary safety valve nozzle on the head
  ]),
  fluid: heFluid(START.sgHeliumOut),
  nqa1: true, containedBy: 'bui-sg', initialNcg: HE,
});

// Tube-side nozzles on the bundles' own plenums, where the construction
// manager puts them for any exchanger (heatExchangerPorts): each bundle has a
// header below (feedwater in) and above (steam out), centred on its slot.
// Port y runs down from the component's centre, so a nozzle's elevation above
// the bundle base is height/2 - y: below the base for the lower header.
const SG_TUBE_PORTS = heatExchangerPorts({
  id: 'hx-1', isVertical: true, hxType: 'helical',
  shellDiameter: SG_BUNDLE_WIDTH, shellLength: SG_BUNDLE_HEIGHT,
  plenumLength: SG_PLENUM, bundleCount: 2,
}).filter(p => p.id.includes('-tube-'));
const nozzleElevation = (portList: Array<{ id: string; position: { y: number } }>, height: number, id: string) => {
  const p = portList.find(q => q.id === id);
  if (!p) throw new Error(`no port ${id} in ${portList.map(q => q.id).join(', ')}`);
  return height / 2 - p.position.y;
};
const SG_FEED_NOZZLE = nozzleElevation(SG_TUBE_PORTS, SG_BUNDLE_HEIGHT, 'hx-1-tube-bottom');    // -0.8
const SG_STEAM_NOZZLE = nozzleElevation(SG_TUBE_PORTS, SG_BUNDLE_HEIGHT, 'hx-1-tube-top');      // 14.8

// ONE helical once-through SG with the moving-boundary tube model
// (docs/otsg-moving-boundary-design.md): subcooled / boiling / superheat
// sections whose boundaries track the phase boundaries.
//
// TWO tube bundles share the shell, as in the real machine: a Xe-100 SG is
// built from helical bundle assemblies stacked around the central riser, each
// with its own feedwater inlet header and its own steam outlet header, and
// they see one common helium stream. `bundleCount` gives each bundle its own
// flow path, tube metal and moving partition; tubeCount stays the SG total
// and is split between them, so the shell holds the same number of tubes
// either way. A tube leak (the SGTR scenario) is a defect in ONE bundle,
// which the split represents honestly - the scenario bursts bundle 1's tube
// node, hx-1-tube.
//
// Tubes are Alloy 800H: at 60 bar and SG temperatures low-alloy steel would
// creep-rupture, and 800H is what real helical HTGR steam generators use.
add('hx-1', {
  type: 'heatExchanger', label: 'Helical Once-Through SG',
  position: { x: SG_X, y: 78 }, rotation: 0, elevation: SG_BUNDLE_BASE,
  // 300 tubes, not 5000: helical coil length comes from bundle packing
  // (hx-bundles.ts), so tube count sets coil length as well as area - 5000
  // tubes packed into this shell made each coil absurdly short.
  width: SG_BUNDLE_WIDTH, height: SG_BUNDLE_HEIGHT, hxType: 'helical', tubeCount: 300,
  tubeModel: 'moving-boundary', bundleCount: 2,
  // Start AT the operating point: 165 bar with the economizer over most of the
  // tube, a short boiling length, and the superheater running saturation -> 565 C
  // in the top eighth. The lengths are what the heat transfer leaves, not a
  // choice: started at 25/40/35% the tubes held half the water they settle at,
  // and steam ran 100 K hot for the six minutes the feed took to make it up. The factory builds the node totals,
  // slug ledger and metal temperatures this partition implies - a plant
  // initialized at its design state should simply STAY there instead of
  // boiling through the whole startup transient every session.
  initialSections: { pressureBar: 165, TFeedK: START.boilerFill.feed, TSteamK: START.boilerFill.steam, L1: START.economizer, L3: START.superheater, flowKgs: FEED_FLOW / 2 },
  material: 'alloy-800h',
  pressureRating: P_DESIGN_BAR, tubePressureRating: 200, shellPressureRating: P_DESIGN_BAR,
  plenumLength: SG_PLENUM, tubeOD: 0.019,
  ports: [
    ...SG_TUBE_PORTS,               // hx-1-tube-bottom/-top (bundle 1), ...-b2 (bundle 2)
    ...ports([
      ['hx-1-shell-1', -1.8, -6],   // hot helium in (top, from the duct)
      ['hx-1-shell-2', 1.8, 6],     // cold helium out (bottom, to vessel space)
    ]),
  ],
  tubeFluid: { temperature: 624, pressure: P_STEAM, phase: 'two-phase', quality: 0.22, flowRate: 0 },
  primaryFluid: { temperature: 624, pressure: P_STEAM, phase: 'two-phase', quality: 0.22, flowRate: 0 },
  shellFluid: { temperature: START.shellMean, pressure: P_TRACE_STEAM, phase: 'vapor', quality: 1, flowRate: 0 },
  secondaryFluid: { temperature: START.shellMean, pressure: P_TRACE_STEAM, phase: 'vapor', quality: 1, flowRate: 0 },
  shellInitialNcg: HE,
  nqa1: true, containedBy: 'tank-sg-1',
});

// Two helium circulators in parallel, mounted above the bundle INSIDE the SG
// vessel: they draw from the vessel space under the dome and discharge into
// the cross-vessel annulus. Each carries half the design flow at the same
// 1.6 bar rise, most of it for the pebble bed (1.25 bar). Head is rho*g*H with the NCG density included, so a gas
// circulator needs a very large "head" in metres to make a modest pressure
// rise: helium at 60 bar / 533 K is only ~5.4 kg/m3, so 1.6 bar takes
// ~3000 m. Each gets a discharge non-return
// flap, as parallel machines must: without one a tripped circulator is an
// open bypass through which its running twin short-circuits.
// containedBy the tank: the casings are gauged against, and would burst into,
// the vessel's own helium. containedBy only records containment, it does not
// move anything, so the plan positions below have to be inside the vessel's
// footprint themselves or the circulators draw outside it.
function circulator(id: string, label: string, x: number, orientation: string) {
  add(id, {
    type: 'pump', label,
    position: { x, y: 78 }, rotation: 0, elevation: CIRCULATOR_BASE,
    diameter: 0.9, running: true, speed: 0.93,
    ratedFlow: 40, ratedHead: 3000, orientation, dischargeCheck: true,
    ports: orientation === 'right-left'
      ? ports([[`${id}-inlet`, 0.5, 0, 'in'], [`${id}-outlet`, -0.5, 0, 'out']])
      : ports([[`${id}-inlet`, -0.5, 0, 'in'], [`${id}-outlet`, 0.5, 0, 'out']]),
    fluid: heFluid(START.sgHeliumOut),
    nqa1: true, containedBy: 'tank-sg-1', initialNcg: HE, pressureRating: P_DESIGN_BAR,
  });
}
// Both discharge toward the duct (lower x), so both face right-to-left
circulator('pump-1a', 'He Circulator A', SG_X - 0.9, 'right-left');
circulator('pump-1b', 'He Circulator B', SG_X + 0.9, 'right-left');

// ---------------------------------------------------------------------------
// Coaxial hot gas duct (cross-vessel) through the shared wall
// ---------------------------------------------------------------------------
// This is NOT cosmetic. A bare steel duct carrying 750 C helium at 60 bar
// creep-ruptures in about a minute in this model (creepRuptureTime at 1023 K
// gives ~109 s even at a stress ratio of 0.2) - and that is correct: real
// HTGRs never expose the pressure boundary to core-outlet temperature. Hot
// helium runs down the insulated INNER pipe while the cold return fills the
// ANNULUS, so the outer wall - the actual pressure boundary - sits at core
// inlet temperature. Exactly the HTR-PM / Xe-100 arrangement.
//
// Sized wall to wall so it is drawn welded to both vessels. Inner pipe: hot
// leg, core bottom -> bundle top. Annulus: circulator discharge -> RPV cold
// leg. Contained by the reactor building: that is which atmosphere its
// outer shell sees and where the annulus would vent - the two halls are
// connected around the penetration anyway (below).
add('cv-1', {
  type: 'crossVessel', label: 'Coaxial Gas Duct',
  position: { x: DUCT_X, y: 78 }, rotation: 0, elevation: DUCT_BASE,
  outerDiameter: DUCT_OD, wallThickness: ductShellWall(DUCT_OD, 1.0), length: DUCT_LENGTH,
  innerDiameter: 1.0, innerWallThickness: 0.02,
  // Hot-duct lining: 50 mm of fibre insulation in helium (~0.3 W/m-K) inside
  // the inner pipe. A bare liner leaks ~3.3 MW from the hot leg into the cold
  // annulus; lined, ~70 kW (scripts/check-hot-duct-leak.ts).
  innerInsulationThickness: 0.05, innerInsulationConductivity: 0.3,
  pressureRating: P_DESIGN_BAR,
  // Alloy 800H. Even with the cold return in the annulus keeping the pressure
  // boundary near core-inlet temperature, the inner liner sees 750 C - and the
  // outer wall still runs ~460 C, where low-alloy steel is marginal.
  material: 'alloy-800h',
  targetComponentId: 'hx-1', orientation: 'horizontal',
  ports: ports([
    ['cv-1-inner-in', -DUCT_LENGTH / 2, 0],      // RPV end: hot gas in
    ['cv-1-inner-out', DUCT_LENGTH / 2, 0],      // SG end: hot gas out
    ['cv-1-annulus-1', -DUCT_LENGTH / 2, ANNULUS_NOZZLE_DROP],  // RPV end: cold return out
    ['cv-1-annulus-2', DUCT_LENGTH / 2, ANNULUS_NOZZLE_DROP],   // SG end: circulator discharge in
  ]),
  fluid: heFluid(START.coreOut),       // inner pipe: hot leg
  annulusFluid: heFluid(START.annulus),  // annulus: cold return
  initialNcg: HE,
  annulusInitialNcg: HE,
  nqa1: true, containedBy: 'bui-rx',
});

// ---------------------------------------------------------------------------
// Isolation valves, one steam and one feed per bundle, inside the SG building
// ---------------------------------------------------------------------------
// Ordinary gate valves, open. Steam bodies are 304H like the MSSV (they sit
// on 565 C superheat, past where the low-alloy default creeps). Explicit
// volumes: sub-litre valve nodes on flashing/superheated paths diverge the
// solver, and the factory only lumps half of each adjacent line into them.
function isolationValve(id: string, label: string, x: number, y: number, elevation: number,
                        steam: boolean) {
  add(id, {
    type: 'valve', label,
    valveType: 'gate',
    ...(steam ? { material: 'stainless-304' } : {}),
    position: { x, y }, rotation: 0, elevation,
    diameter: steam ? 0.2 : 0.15, opening: 1, volume: steam ? 0.15 : 0.1,
    ports: ports([[`${id}-in`, -0.1, 0, 'in'], [`${id}-out`, 0.1, 0, 'out']]),
    fluid: steam
      ? { temperature: T_STEAM, pressure: P_STEAM, phase: 'vapor', quality: 1, flowRate: 0 }
      : { temperature: T_FEED, pressure: 186e5, phase: 'liquid', quality: 0, flowRate: 0 },
    nqa1: true, containedBy: 'bui-sg', pressureRating: 250,
  });
}
// Steam isolation valves level with the bundle steam outlets (upper headers)
const STEAM_OUTLET_ABS = SG_BUNDLE_BASE + SG_STEAM_NOZZLE;   // 16.3 m
isolationValve('val-msiv-1', 'Main Steam Isolation Valve 1', 59, 73, STEAM_OUTLET_ABS, true);
isolationValve('val-msiv-2', 'Main Steam Isolation Valve 2', 62, 73, STEAM_OUTLET_ABS, true);
// Feed isolation valves level with the bundle feed nozzles (lower headers)
const FEED_INLET_ABS = SG_BUNDLE_BASE + SG_FEED_NOZZLE;      // 0.7 m
isolationValve('val-fwiv-1', 'Feedwater Isolation Valve 1', 57, 86, FEED_INLET_ABS, false);
isolationValve('val-fwiv-2', 'Feedwater Isolation Valve 2', 61, 86, FEED_INLET_ABS, false);

// ---------------------------------------------------------------------------
// Outboard pipes: common main steam and common feedwater
// ---------------------------------------------------------------------------
// A pipe's origin is its START end; the node sits at the mid-run elevation
// and both ports at local 0 (see the condensate-line note in
// pwr-condensate-line-regression). Length is the true run, drop included.
function pipe(id: string, label: string,
              start: { x: number; y: number; elevation: number },
              end: { x: number; y: number; elevation: number },
              diameter: number, fluid: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const dx = end.x - start.x, dy = end.y - start.y, dz = end.elevation - start.elevation;
  const plan = Math.hypot(dx, dy);
  const length = +Math.hypot(plan, dz).toFixed(2);
  add(id, {
    type: 'pipe', label,
    position: { x: start.x, y: start.y }, rotation: Math.atan2(dy, dx), elevation: start.elevation,
    endPosition: { x: end.x, y: end.y }, endElevation: end.elevation,
    diameter, thickness: 0.03, length,
    ports: ports([[`${id}-left`, 0, 0], [`${id}-right`, plan, 0]]),
    fluid,
    nqa1: true, pressureRating: 250,
    ...extra,
  });
}

// Defuel chute: carries on from the chute under the bed, out through the
// RPV's bottom head and the floor slab, to the fuel handling room below. It
// stands full of pebbles and open to the core's helium. Laid from its lower
// end; the fuel handling machine that closes it off is not modelled. Eight
// pebbles across, so that they do not bridge.
const CHUTE_BORE = 0.48, CHUTE_FOOT = 4;
pipe('pipe-chute-1', 'Defuel Chute',
  { x: RPV_X, y: 78, elevation: CHUTE_FOOT }, { x: RPV_X, y: 78, elevation: RPV_LIFT },
  CHUTE_BORE, heFluid(T_CORE_IN), {
    pebbleChute: true, containedBy: 'bui-rx', initialNcg: HE,
    pressureRating: P_DESIGN_BAR,
    thickness: designWallThickness({ pressureBar: P_DESIGN_BAR, diameter: CHUTE_BORE, measuredOn: 'inner', form: 'seamless', nqa1: true }),
  });

const P_DUMP = 175e5; // Pa, header pressure the turbine bypass holds

// Main steam header: from the SG building wall down to the turbine floor.
// Both bundles discharge into it through their isolation valves, and the
// turbine (through its stop valve) and the steam dump both draw from it -
// the arrangement of a real main steam line.
// Without a header - each bundle running its own line straight to the
// turbine - the only thing tying the two bundles together at steam pressure
// is the 0.1 m3 body of the closed dump valve. Whenever the bundles' outlet
// pressures drifted a few tenths of a bar apart, up to 5 kg/s of steam
// crossed between them through that ~5 kg valve body, and the flow solve
// could not predict its pressure: ~1.5% of steps rejected and ~50% more
// steps at design helium flow.
// 0.35 m bore - at 165 bar / 565 C that is ~1.2 m3 and ~55 kg of steam for
// 77 kg/s, a comfortable inventory for the throughput. Stainless for the
// same creep reason as the valves on it (see val-msv-1).
pipe('pipe-ms-1', 'Main Steam Line',
  { x: 64.5, y: 72, elevation: STEAM_OUTLET_ABS }, { x: STEAM_LINE_END.x, y: STEAM_LINE_END.y, elevation: STEAM_LINE_END.elevation },
  0.35, { temperature: T_STEAM, pressure: P_STEAM, phase: 'vapor', quality: 1, flowRate: 0 },
  { material: 'stainless-304' });

// Feedwater header: from the FW check valve up to the feed isolation valves
pipe('pipe-fw-1', 'Feedwater Line',
  { x: 59, y: 101, elevation: 0 }, { x: 59, y: 90.5, elevation: FEED_INLET_ABS },
  0.25, { temperature: T_FEED, pressure: 186e5, phase: 'liquid', quality: 0, flowRate: 0 });

// ---------------------------------------------------------------------------
// Turbine stop valve: the header ends here, the machine starts here
// ---------------------------------------------------------------------------
// What sits between a real header and a real machine, and the trip lever
// for scenarios: shutting it isolates the turbine.
add('val-tsv-1', {
  type: 'valve', label: 'Turbine Stop Valve',
  valveType: 'gate',
  material: 'stainless-304',
  position: { x: 74.5, y: 72 }, rotation: 0, elevation: TURBINE_DECK + 0.3,
  diameter: 0.3, seatDiameter: 0.16, opening: 1, volume: 0.2,
  ports: ports([['val-tsv-1-in', -0.1, 0, 'in'], ['val-tsv-1-out', 0.1, 0, 'out']]),
  fluid: { temperature: T_STEAM, pressure: P_STEAM, phase: 'vapor', quality: 1, flowRate: 0 },
  nqa1: false, pressureRating: 250,
});

// ---------------------------------------------------------------------------
// Steam dump: main steam line -> condenser (turbine bypass duty)
// ---------------------------------------------------------------------------
// With the governor shut the boiler is bottled while the helium keeps
// delivering heat, so main-steam pressure climbs. Throttled by ctl-dump-1 to
// hold 175 bar: it must catch the boil-off spike well before ~190, where superheated-steam
// property evaluation approaches the (u,v) grid's dome-top fringe.
// Tapped off the header through a 0.005 m2 line; the outlet matches it. That
// is the full design steam flow at that pressure, which is what a
// turbine trip at power asks of it: the heater extraction is bled from the
// turbine, so a trip takes the bleed away with the machine and ALL 77 kg/s
// has to leave through the dump. Sizing history: the original 0.01 m2 line
// passed ~210 kg/s, four times generation, and every lift became a blowdown
// spiral - pressure crashed, the pump flooded the boiler 10 t past design,
// and recovery took half an hour of simulated time. 0.002 m2 (~40 kg/s) was
// too little: a bottled boiler's boil-off is real steam that has to leave
// through SOMETHING. 0.003 m2 was enough only while the extraction tapped
// the steam header and kept drawing 25 kg/s through a trip; with the bleed
// on the turbine it measured ~52 kg/s against ~75 kg/s of generation and a
// full-load trip compressed the boiler past 200 bar in fifteen seconds.
add('val-msv-1', {
  type: 'valve', label: 'Turbine Bypass (Steam Dump)',
  valveType: 'globe',
  // Stainless 304H, not the low-alloy default. This body sits on the
  // superheated main steam header, and SA-533B "loses strength fast above
  // ~700 K" by the material table's own note - at the 565 C design outlet it
  // is already past that, and the wall-node change (which gave valves real
  // metal instead of a slow lag of their fluid) turned that from an
  // unmodelled assumption into a creep rupture in under three minutes. Real
  // superheater-outlet valves are alloy or austenitic for exactly this
  // reason.
  material: 'stainless-304',
  // Due south of the tee off the steam line, its centreline at the line's own
  // height: a straight level run in from the north, and out to the east, round
  // the turbine deck to the condenser's south face
  position: { x: STEAM_LINE_END.x, y: STEAM_LINE_END.y - 5 }, rotation: 0,
  elevation: STEAM_LINE_END.elevation - valveVisualHeight({ diameter: 0.12 }) / 2,
  diameter: 0.12, opening: 0, volume: 0.1,
  pressureRating: 250,
  ports: ports([['val-msv-1-in', -0.1, 0, 'in', 'N'], ['val-msv-1-out', 0.1, 0, 'out']]),
  fluid: { temperature: T_STEAM, pressure: P_STEAM, phase: 'vapor', quality: 1, flowRate: 0 },
  nqa1: false,
});

// ---------------------------------------------------------------------------
// Main steam safety valves: one per bundle, inboard of its isolation valve
// ---------------------------------------------------------------------------
// The bypass hangs on the common header, so shutting the isolation valves
// leaves the boiler with no relief at all. The code safety valves therefore
// stand between the generator and the isolation valve, where nothing can shut
// them off, and blow outdoors through the roof, needing neither the condenser
// nor its vacuum. Set 10 bar above the bypass: a turbine trip should go to
// the condenser and keep its water, and only a boiler the bypass cannot serve
// should lift these. Each line passes about half of rated steam flow choked.
const MSSV_STACK = SG_BLDG.height + 5;   // m above grade, clear of the roof
for (const [n, x] of [[1, 57], [2, 64.5]] as const) {
  add(`val-mssv-${n}`, {
    type: 'valve', label: `Main Steam Safety Valve ${n}`,
    valveType: 'relief', material: 'stainless-304',
    position: { x, y: 70 }, rotation: 0, elevation: STEAM_OUTLET_ABS,
    diameter: 0.12, opening: 0, volume: 0.1,
    pressureRating: 250, setpoint: 185e5, blowdown: 0.03,
    ports: ports([[`val-mssv-${n}-in`, -0.1, 0, 'in'], [`val-mssv-${n}-out`, 0.1, 0, 'out']]),
    fluid: { temperature: T_STEAM, pressure: P_STEAM, phase: 'vapor', quality: 1, flowRate: 0 },
    nqa1: true, containedBy: 'bui-sg',
  });
}

// ---------------------------------------------------------------------------
// Primary safety valve: SG vessel head -> SG building
// ---------------------------------------------------------------------------
// The primary pressure boundary needs overpressure protection like any other:
// a stalled SG with the reactor at temperature ran the helium from 60 to 91
// bar in tuning and burst the vessel. Real HTGRs carry safety valves venting
// to the building around them. This one is on the top of the steam generator
// vessel, the one big helium volume that is not the reactor, discharging
// into the SG hall. Set at 75 bar (operating 60) with a tight 3% blowdown -
// helium is expensive, so reseat promptly. 75, not 70: off its design point
// the helium runs 64-67 bar hot, and a 70-bar setpoint sat inside the
// ordinary transient band - the valve lifted during normal operation and
// quietly vented helium to the building. Safety valves belong above the
// operating excursion band. (The setpoint dates from when the boundary was
// rated 90 bar; it is now ABOVE the 70 bar P_DESIGN_BAR the walls are sized
// from.)
const PREL_ELEVATION = SG_VESSEL_HEIGHT + 1;
add('val-prel-1', {
  type: 'valve', label: 'Primary Safety Valve',
  valveType: 'relief',
  position: { x: SG_X, y: 74 }, rotation: 0, elevation: PREL_ELEVATION,
  diameter: 0.1, opening: 0, volume: 0.1,
  pressureRating: P_DESIGN_BAR, setpoint: 75e5, blowdown: 0.03,
  ports: ports([['val-prel-1-in', -0.1, 0, 'in'], ['val-prel-1-out', 0.1, 0, 'out']]),
  fluid: heFluid(START.sgHeliumOut),
  nqa1: true, containedBy: 'bui-sg', initialNcg: HE,
});

// ---------------------------------------------------------------------------
// Reactor cavity cooling system (RCCS)
// ---------------------------------------------------------------------------
// The ultimate heat sink an HTGR actually relies on, and the reason it can be
// walked away from. A ring of water-filled standpipes lines the concrete
// cavity around the RPV and takes the vessel's heat by THERMAL RADIATION
// across the air gap - no pump, no valve, no signal, nothing to fail. The
// water rises by its own buoyancy into a large elevated tank and returns cold
// down the outside, a thermosyphon that runs on the temperature difference it
// is trying to remove.
//
// The physics is all in the T^4: at the 260 C the vessel runs on load the
// panels take about 1 MW - a real and correctly-sized parasitic loss, 0.5% of
// core power - while at the 400-500 C the vessel reaches with the circulators
// dead the same panels take 3-4 MW without anything being switched on. Decay
// heat one hour after trip is about 2 MW, so the system self-selects: it is
// weak when the plant is healthy and strong exactly when it is not.
//
// PANEL. 120 standpipes on a 6.0 m circle around the ~4.8 m OD vessel,
// 60 mm bore, 6 mm wall, the full 20 m of vessel height. Split into two 10 m
// sections in series, which is what makes the thermosyphon honest: this model
// puts a node's fluid at its component's BASE elevation and charges the
// column between bases to the connections, so a single 20 m lump would drive
// the whole loop with its hot outlet density. Two sections give the riser a
// real axial profile and let each face its own 10 m of vessel.
//
// Drawn as the lumped standpipe it hydraulically is - 0.66 m by 10 m holds
// the bank's 3.4 m3 a section (120 * pi/4 * 0.06^2 * 10) as an honest
// cylinder. The RING is described in radiantSurface below, which is the right
// place for it: that block is the panel's METAL, and it is deliberately
// independent of the component's shape. Carrying the ring as the drawn
// diameter and pinning the water with an explicit `volume` was the other
// option, and it is a trap - the dialog drops a stored volume the moment
// anyone edits the geometry, and the bank would silently become 283 m3 of
// water.
//
// The panels stand on the vessel's own centre: the views draw a radiant tank
// as its ring of standpipes around its position, so this is what puts the
// ring around the RPV.
//
// Lifted with the vessel: panels face the raised RPV, the tank keeps its
// 26 m stand-off above the lower panel, so every pressure seed and the
// thermosyphon head are exactly those of the verified loop.
const RCCS_LIFT = RPV_LIFT;
const rccsPanel = (id: string, elevation: number, pressure: number, half: string) => add(id, {
  type: 'tank', label: `RCCS Cavity Panels (${half})`,
  // On the vessel's centre, so the ring of standpipes is drawn around it
  position: { x: RPV_X, y: 78 }, rotation: 0, elevation,
  width: 0.66, height: 10, wallThickness: 0.006,
  fillLevel: 1, pressureRating: 16,
  // The metal that sees the vessel. Emissivities: 0.9 for the painted panel
  // face (they are deliberately blackened for exactly this reason), 0.8 for
  // the oxidised carbon-steel RPV - the same value the reflector-to-vessel
  // path uses. hydraulicDiameter is the TUBE bore: the lump has no passage of
  // its own, and using the 6 m ring diameter for the water-side convection
  // would price it as a plenum instead of a tube.
  radiantSurface: {
    facesComponentId: 'rv-1',
    diameter: 6.0, height: 10,
    emissivity: 0.9, facingEmissivity: 0.8,
    thickness: 0.006, hydraulicDiameter: 0.06,
  },
  ports: ports([
    [`${id}-in`, -3.0, 5],    // bottom: up from the section below (or the downcomer)
    [`${id}-out`, 3.0, -5],   // top: on up the riser
  ]),
  // Seeded on the static ladder under a water surface 39.6 m above the lower
  // panel's base. A rung out here is a standing wave in a loop with no pump
  // to absorb it.
  fluid: { temperature: 326, pressure, phase: 'liquid', quality: 0, flowRate: 0 },
  nqa1: true, containedBy: 'bui-rx',
});
rccsPanel('rccs-panel-1', RCCS_LIFT + 0, 4.72e5, 'lower');
rccsPanel('rccs-panel-2', RCCS_LIFT + 10, 3.75e5, 'upper');

// TANK. 201 m3 high in the reactor building, 85% full: 171 t of water. That
// inventory IS the grace period - 2 MW of decay heat spends about six hours
// just warming it to boiling and another two days boiling it off, which is
// where the "72 hours with no operator action" claim in these designs comes
// from. It is also the loop's cold leg and its expansion space: the air
// cushion over the water takes the thermal expansion of the whole loop, so
// nothing has to be vented while the water is still subcooled.
//
// 4 x 16 m and not a squat 6 x 8 of the same volume: the hydrostatic model
// derives a node's height from its VOLUME (h = sqrt(V/(pi/4))), so a drawn
// shape that does not satisfy width = sqrt(height) reports a liquid column it
// does not have. At 4 x 16 the two agree and its 13.6 m of water is 13.6 m
// of head.
//
// Two-phase at the saturation pressure of 40 C water with an atmosphere of
// air on top - a vented tank of cold water, which is what it is. Filling it
// as "1 bar, 40 C" instead makes it saturated at 100 C: a partly-filled tank
// takes its temperature from its pressure, not from the number typed here.
add('rccs-tank-1', {
  type: 'tank', label: 'RCCS Water Tank',
  position: { x: 35, y: 70 }, rotation: 0, elevation: RCCS_LIFT + 26,
  width: 4, height: 16, wallThickness: 0.012,
  fillLevel: 0.85, pressureRating: 10,
  ports: ports([
    ['rccs-tank-1-draw', -2, 8],     // downcomer to the panels
    ['rccs-tank-1-return', 2, 8],    // riser return
    ['rccs-tank-1-vent', 0, -8],     // relief on the dome
    ['rccs-tank-1-vb', 1, -8],       // vacuum breaker on the dome
  ]),
  fluid: { temperature: 313, pressure: 7375, phase: 'liquid', quality: 0, flowRate: 0 },
  initialNcg: AIR,
  nqa1: true, containedBy: 'bui-rx',
});

// Overpressure protection for the closed loop. An open pool would boil at
// atmospheric pressure and vent outdoors through a stack; this loop is closed
// and slightly pressurised, so once the tank reaches saturation at 2 bar the
// steam goes to the reactor building. Without it the tank is a sealed vessel
// with a boiler under it and the only ending is a rupture.
add('val-rccs-1', {
  type: 'valve', label: 'RCCS Tank Relief',
  valveType: 'relief',
  position: { x: 31, y: 70 }, rotation: 0, elevation: RCCS_LIFT + 42,
  diameter: 0.1, opening: 0, volume: 0.1,
  pressureRating: 20, setpoint: 2e5, blowdown: 0.05,
  ports: ports([['val-rccs-1-in', -0.1, 0, 'in'], ['val-rccs-1-out', 0.1, 0, 'out']]),
  fluid: { temperature: 313, pressure: 7375, phase: 'vapor', quality: 1, flowRate: 0 },
  initialNcg: AIR,
  nqa1: true, containedBy: 'bui-rx',
});

// Vacuum breaker: the tank is a closed vessel inside the reactor building,
// and its 12 mm shell is built for 10 bar from INSIDE - against outside
// pressure it buckles at ~0.64 bar. A primary break that pressurises the
// building to 1.5 bar crushed it (depressurized cooldown, t = 887 s) and tore
// it open under water. A check valve from the building into the dome lets
// building gas in whenever the outside leads by its 3 kPa cracking pressure,
// the usual setting for a tank vacuum breaker.
add('val-rccs-vb-1', {
  type: 'valve', label: 'RCCS Tank Vacuum Breaker',
  valveType: 'check',
  position: { x: 33, y: 70 }, rotation: 0, elevation: RCCS_LIFT + 42,
  diameter: 0.15, opening: 0, crackingPressure: 3000, volume: 0.1,
  pressureRating: 20,
  ports: ports([['val-rccs-vb-1-in', -0.1, 0, 'in'], ['val-rccs-vb-1-out', 0.1, 0, 'out']]),
  fluid: { temperature: 313, pressure: 7375, phase: 'vapor', quality: 1, flowRate: 0 },
  initialNcg: AIR,
  nqa1: true, containedBy: 'bui-rx',
});

// No tube-leak valve: a tube rupture is a scripted burst of a bundle's tube
// node (hx-1-tube or hx-1-tube-b2), which discharges into the shell the way
// any tube failure does.

// ---------------------------------------------------------------------------
// Secondary: turbine (with an extraction port), condenser, pumps, heater
// ---------------------------------------------------------------------------
// The turbine carries three extraction ports, which make it a four-stage
// machine: the header enters the first stage (the factory's
// `turbine-1-extraction-1` node, seeded at the 25 bar design interstage
// pressure and holding a second of rated flow), and each stage discharges
// through a fixed nozzle row, sized for its design through-flow, into the
// next and the last into the exhaust. A bleed leaves its stage sideways
// through the port, at that stage's own outlet state, and its pressure droops
// with load as a real one does.
add('turbine-1', {
  type: 'turbine-generator', label: 'Turbine-Generator',
  position: { x: 78, y: 74 }, rotation: 0, elevation: TURBINE_DECK,
  width: 10, height: 3, orientation: 'left-right', stages: 1,
  running: true, power: 0,
  ratedPower: 80e6, ratedSteamFlow: 77, efficiency: 0.87,
  // Governor starts at 25%, not closed and not full: the plant initializes
  // at its design point, and the governed inlet line (0.02 m2, below) is
  // sized so the design 77 kg/s passes at exactly this opening. The hold
  // needs the t=0 draw within a few percent of generation; the pressure loop
  // trims the rest. What the other starts did:
  //  - fully open was a shock: full draw quenched the superheater 250 K in a
  //    second;
  //  - 2% was the overcorrection: it bottles ~150 MW of boil-off behind the
  //    dump valve while the turbine takes 40 s to roll, and the boiler
  //    compresses toward water-solid by t=7;
  //  - a start only ~10% short of generation (MEASURED at 165 bar) left
  //    ~15 MW of surplus duty that climbed the boiler 30 bar/s, reversed the
  //    feed dP, and lit a draw-starvation spiral.
  governorValve: 0.258, generatorEfficiency: 0.98,
  extractionPorts: [
    { id: 'extraction-1', pressure: P_EXTRACTION },
    { id: 'extraction-2', pressure: P_EXTRACTION_DA },
    { id: 'extraction-3', pressure: P_EXTRACTION_LP },
  ],
  ports: ports([
    ['inlet', -5, 0, 'in'],
    ['extraction-1', -2.5, 1.5, 'out'],
    ['extraction-2', 0, 1.5, 'out'],
    ['extraction-3', 2.5, 1.5, 'out'],
    ['outlet', 4, 0, 'out'],            // over the condenser
  ]),
  // EXHAUST conditions, not main-steam: this seeds the turbine's exhaust
  // node, which sits DOWNSTREAM of the governor and the stage nozzles - it
  // is the LP end, a breath above the condenser. (The first stage is seeded
  // separately, from the extraction port's pressure.) Seeding it at 165 bar
  // parked a high-pressure pocket behind an unthrottled exhaust duct, and
  // the instant the governor was not closed it discharged into the 0.07-bar
  // condenser at ~7000 kg/s and shockwaved the whole secondary - the real
  // mechanism behind the old 'starting the governor open wrecks every
  // control scheme' rule.
  inletFluid: { temperature: 361, pressure: 0.66e5, phase: 'two-phase', quality: 0.79, flowRate: 0 },
  nqa1: false,
});

add('condenser-1', {
  type: 'condenser', label: 'Condenser',
  position: { x: 81, y: 74 }, rotation: 0, elevation: CONDENSER_BASE,
  width: 6, height: 4,
  coolingWaterTemp: 293, coolingWaterFlow: 12000, coolingCapacity: 200e6,
  fillLevel: 0.25,
  ports: ports([
    ['condenser-1-inlet', 0, -2],                    // turbine exhaust
    ['condenser-1-bottom', 0, 2],                    // hotwell
    ['condenser-1-dump', -1, 0, 'both', 'S'],        // turbine bypass
    ['condenser-1-drain', 3, 0, 'both', 'E'],        // LP heater drain
    ['condenser-1-makeup', 3, 1, 'both', 'E'],
  ]),
  fluid: { temperature: START.condensate, pressure: START.condenserPressure, phase: 'two-phase', quality: 0.5, flowRate: 0 },
  nqa1: false,
});

add('cond-pump-1', {
  type: 'pump', label: 'Condensate Pump',
  position: { x: 80, y: 82 }, rotation: 0, elevation: COND_PUMP_PIT,
  diameter: 0.4, running: true, speed: 1,
  // Head for the deaerator: 6 bar, 19 m up, plus the level control valve
  ratedFlow: 80, ratedHead: 200, orientation: 'left-right',
  // The suction run from the hotwell and the discharge header to the feed
  // pump - 0.4 m bore, ~30 m of it. The rating-derived default is 0.32 m3,
  // which is the bare casing and nothing else, and on a station blackout
  // this line VOIDS: the node drained to 0.2 kg of flashed steam passing 16
  // kg/s, turned over its whole inventory every step, and collapsed the
  // timestep to the floor. Real condensate piping absorbs that.
  volume: 4,
  ports: ports([['cond-pump-1-inlet', -0.3, 0, 'in'], ['cond-pump-1-outlet', 0.3, 0, 'out']]),
  fluid: { temperature: START.condensate, pressure: START.condenserPressure, phase: 'liquid', quality: 0, flowRate: 0 },
  nqa1: false, pressureRating: 40,
});

// Pump-discharge check valves. A windmilling centrifugal pump does not block
// reverse flow (the impeller block applies only while it runs), and without
// these a station blackout let the 170 C feed line flash and blow ~560 kg/s
// BACKWARDS through both tripped pumps into the condenser, emptying the
// heater tube and both pump bodies in six seconds. Every real feed train has
// them, one per pump discharge. Volume is the discharge spool, not a bare
// disc: sub-litre valve nodes on flashing paths diverge the solver.
add('val-cpcv-1', {
  type: 'valve', label: 'Condensate Pump Discharge Check',
  valveType: 'check',
  position: { x: 81.5, y: 88 }, rotation: 0, elevation: 0,
  diameter: 0.25, opening: 1, crackingPressure: 10000, volume: 0.3,
  ports: ports([['val-cpcv-1-in', -0.1, 0, 'in'], ['val-cpcv-1-out', 0.1, 0, 'out']]),
  fluid: { temperature: START.condensate, pressure: 2e6, phase: 'liquid', quality: 0, flowRate: 0 },
  nqa1: false, pressureRating: 40,
});

// A vertical U-tube feedwater heater: feed in the tubes, bleed steam
// condensing on the shell, its drain pool level-controlled at the bottom.
// Both tube nozzles are on the one header under the tube sheet.
const FWH_HEIGHT = 7;
const FWH_LEVEL = 2;   // m of drain pool the level controllers hold
function feedwaterHeater(id: string, label: string, x: number, y: number, o: {
  tubeCount: number; tubeRating: number; shellRating: number;
  tube: { temperature: number; pressure: number };
  shell: { temperature: number; pressure: number; quality: number };
}) {
  const tubePorts = heatExchangerPorts({
    id, isVertical: true, hxType: 'utube',
    shellDiameter: 1.8, shellLength: FWH_HEIGHT, plenumLength: 0.5, bundleCount: 1,
  }).filter(p => p.id.includes('-tube-'));
  const tubeFluid = { ...o.tube, phase: 'liquid', quality: 0, flowRate: 0 };
  const shellFluid = { ...o.shell, phase: 'two-phase', flowRate: 0 };
  add(id, {
    type: 'heatExchanger', label,
    // Raised by its header's depth so the header stands on the ground
    position: { x, y }, rotation: 0, elevation: 0.5,
    width: 1.8, height: FWH_HEIGHT, hxType: 'utube', tubeCount: o.tubeCount,
    tubeModel: 'lumped',
    material: 'low-alloy-steel',
    pressureRating: o.shellRating, tubePressureRating: o.tubeRating, shellPressureRating: o.shellRating,
    plenumLength: 0.5, tubeOD: 0.019,
    tubeFluid, primaryFluid: tubeFluid,
    shellFluid, secondaryFluid: shellFluid,
    fillLevel: 0.3,
    ports: [
      ...tubePorts,                  // -tube-1 (feed in), -tube-2 (feed out)
      ...ports([
        [`${id}-shell-1`, -1.1, -3],   // extraction steam in
        [`${id}-shell-2`, 1.1, 3],     // condensed drain out (bottom)
      ]),
    ],
    nqa1: false,
  });
  return nozzleElevation(tubePorts, FWH_HEIGHT, `${id}-tube-1`);   // -0.48
}

// LP heater. Its shell floats at whatever pressure its steam condenses at, a
// little under the 1.2 bar stage: there is no valve on the bleed, because the
// heater takes exactly the steam its cold tubes can condense. Quality 0.0016
// is FWH_LEVEL of water in the shell at this pressure (it is a mass fraction,
// and steam this thin weighs almost nothing).
const LP_TUBE_NOZZLE = feedwaterHeater('fwh-lp-1', 'LP Feedwater Heater', 91, 96, {
  tubeCount: 900, tubeRating: 40, shellRating: 10,
  tube: { temperature: T_LP_HEATER, pressure: 19e5 },
  shell: { temperature: 375, pressure: 1.08e5, quality: 0.0016 },
});

// Deaerator and feedwater storage tank. An open heater: the condensate falls
// through the bleed steam and leaves saturated, which is what drives the
// dissolved air out of it. It is also the feed train's reservoir, 17 m3 or
// about three and a half minutes of full feed, so the feed pumps do not see
// the condensate side's every wobble.
// It has to stand high. The water in it is AT saturation, so the only thing
// between the feed pumps and cavitation is the height of the leg down to
// them: 12 m here, plus the level.
// 2.45 x 6 m, not longer and thinner: the hydrostatic model takes a node's
// height from its volume (see rccs-tank-1).
const DA_BASE = 12, DA_HEIGHT = 6, DA_LEVEL = 3.6;
add('deaerator-1', {
  type: 'tank', label: 'Deaerator',
  position: { x: 84, y: 105 }, rotation: 0, elevation: DA_BASE,
  width: 2.45, height: DA_HEIGHT, wallThickness: 0.015,
  fillLevel: DA_LEVEL / DA_HEIGHT, pressureRating: 12,
  ports: ports([
    ['deaerator-1-cond', 1.22, -2.5],    // condensate in, over the steam
    ['deaerator-1-steam', 1.22, -2],   // bleed steam in
    ['deaerator-1-drain', -1.22, -2],    // HP heater drain in, flashing
    ['deaerator-1-draw-1', -0.6, 3],     // to the feed pumps
    ['deaerator-1-draw-2', 0.6, 3],
  ]),
  fluid: { temperature: T_DEAERATOR, pressure: P_DEAERATOR, phase: 'two-phase', quality: 0, flowRate: 0 },
  nqa1: false,
});

// Condensate control valve: holds the deaerator's level by throttling what
// the condensate pump sends it. The valve takes the pump's spare head, so its
// seat is a third of the bore of its line: at full bore it would hold the
// level barely cracked open.
add('val-dalcv-1', {
  type: 'valve', label: 'Condensate Control Valve',
  valveType: 'globe',
  position: { x: 89.5, y: 107 }, rotation: 0, elevation: 0,
  diameter: 0.2, seatDiameter: 0.08, opening: 0.299, volume: 0.1,
  ports: ports([['val-dalcv-1-in', 0.1, 0, 'in'], ['val-dalcv-1-out', -0.1, 0, 'out']]),
  fluid: { temperature: T_LP_HEATER, pressure: 18e5, phase: 'liquid', quality: 0, flowRate: 0 },
  nqa1: false, pressureRating: 40,
});

// Condensate storage tank and makeup. The steam circuit is closed until a
// safety valve lifts, and then the water it blows out of the roof is gone for
// good, so a plant keeps a day tank of clean condensate to replace it. The
// makeup needs no pump: the condenser is under vacuum and the tank is open to
// the air, so opening the valve is enough. 200 m3, several times what the
// whole circuit holds.
add('tank-cst-1', {
  type: 'tank', label: 'Condensate Storage Tank',
  position: { x: 88, y: 118 }, rotation: 0, elevation: 0,
  width: 6.3, height: 6.4, wallThickness: 0.008,
  fillLevel: 0.85, pressureRating: 2,
  ports: ports([['tank-cst-1-draw', 3.1, 3], ['tank-cst-1-vent', 0, -3.2]]),
  fluid: { temperature: 298, pressure: 3170, phase: 'liquid', quality: 0, flowRate: 0 },
  initialNcg: AIR,
  nqa1: false,
});
add('val-makeup-1', {
  type: 'valve', label: 'Condensate Makeup Valve',
  valveType: 'gate',
  position: { x: 97, y: 112 }, rotation: 0, elevation: 0,
  diameter: 0.1, opening: 0, volume: 0.05,
  ports: ports([['val-makeup-1-in', -0.1, 0, 'in'], ['val-makeup-1-out', 0.1, 0, 'out']]),
  fluid: { temperature: 298, pressure: 1.5e5, phase: 'liquid', quality: 0, flowRate: 0 },
  nqa1: false, pressureRating: 16,
});

// Two feed pumps in parallel, each carrying half the feed, each with its own
// discharge check and its own speed control. Losing one leaves the other at
// its limit, a little over half: the circulators cut the helium to match, the
// rods follow, and the plant runs back in power, as a real one does.
for (const [n, y] of [[1, 101], [2, 105]] as const) {
add(`fw-pump-${n}`, {
  type: 'pump', label: `Feedwater Pump ${n}`,
  position: { x: 78, y }, rotation: 0, elevation: 0,
  // 0.675 when initializing at the design point: the pump must lift 7.5 bar
  // of suction to the TOP of the feed-train ladder, ~188 bar (boiler 165 +
  // bundle orifices ~20 + piping), at 38.5 kg/s:
  // 1.25 s^2 = 0.337 + 0.25 (38.5/40)^2. From there ctl-fw-N drives the speed.
  //
  // How the speed got here, because each step says something about the
  // boiler. Speed picks the pump-curve balance pressure: a passive feed
  // equilibrium sits where delivery(P) = generation(P), and delivery follows
  // the head curve (1.25 s^2 - 0.25 q^2 = P/(rho g H_rated)). Speed is also
  // the INVENTORY knob: with the governor pinning 165 bar, delivery-at-165
  // sets where the evaporator froth level settles, and too much kept the
  // superheater flooded with wet carryover (saturated 350 C steam forever).
  // With the moving-boundary OTSG that saturated-vs-superheated dichotomy is
  // gone - lower delivery just grows the superheat section continuously
  // instead of flipping a whole lump dry.
  // Cold starts (every loop flow zero) had their own trap: a speed whose
  // shutoff head beats the boiler's 165 bar slammed 70 kg/s of cold feed
  // into the tubes in the first second, the partition pressure dipped as the
  // slug swallowed the vapor space, and the deeper dip drew harder - 530 kg
  // in the boiler by t=6 and a 200-bar recovery that takes 40 s. The
  // deadhead cliff for 165 bar is at ~0.47: starting far below it (0.30)
  // starved the boiler to 40 kg while the turbine drained the tubes;
  // starting exactly at it (0.46) left the boiler feedless for the first
  // ~12 s of full primary heat, and the 211-bar spike that built set the
  // governor and the relief cycling hard enough to ring the whole secondary.
  diameter: 0.3, running: true, speed: 0.678,
  // High rated head + low speed = a STEEP operating curve: delivery varies
  // only ~60% between 165 and 60 bar of back-pressure instead of 2.3x. The
  // flat curve was a flood machine - any pressure sag made the pump
  // over-deliver, cold feed swelled the subcooled section, boiling area
  // collapsed, generation fell, and the sag deepened.
  ratedFlow: FEED_PUMP_RATED_FLOW, ratedHead: 6000, orientation: 'right-left',
  // The leg down from the deaerator plus the pump's own casing (see
  // cond-pump-1 for why the 0.32 m3 default is not survivable when the line
  // voids).
  volume: 1.5,
  ports: ports([[`fw-pump-${n}-inlet`, 0.3, 0, 'in'], [`fw-pump-${n}-outlet`, -0.3, 0, 'out']]),
  fluid: { temperature: T_DEAERATOR, pressure: 7.5e5, phase: 'liquid', quality: 0, flowRate: 0 },
  nqa1: false, pressureRating: 250,
});

// Feed pump discharge check (see val-cpcv-1). Sits on the ladder at the
// pump's delivery pressure, ~188 bar at design flow. In parallel it does a
// second job: it keeps the running pump from spinning a tripped one backwards.
add(`val-fpcv-${n}`, {
  type: 'valve', label: `Feed Pump ${n} Discharge Check`,
  valveType: 'check',
  position: { x: 74.5, y }, rotation: 0, elevation: 0,
  diameter: 0.15, opening: 1, crackingPressure: 10000, volume: 0.2,
  ports: ports([[`val-fpcv-${n}-in`, 0.1, 0, 'in'], [`val-fpcv-${n}-out`, -0.1, 0, 'out']]),
  fluid: { temperature: T_DEAERATOR + 3, pressure: 188e5, phase: 'liquid', quality: 0, flowRate: 0 },
  nqa1: false, pressureRating: 250,
});
}

add('val-fwcv-1', {
  type: 'valve', label: 'FW Check Valve',
  valveType: 'check',
  position: { x: 62, y: 101 }, rotation: 0, elevation: 0,
  // Starts OPEN: design feed flows through it from t=0. Starting closed
  // made the pump wind the feed line to 287 bar cracking it open.
  diameter: 0.2, opening: 1, crackingPressure: 10000, volume: 0.3,
  ports: ports([['val-fwcv-1-in', 0.1, 0, 'in'], ['val-fwcv-1-out', -0.1, 0, 'out']]),
  // On the ladder: boiler + orifice drop (see fwh-1 tube comment)
  fluid: { temperature: START.feed, pressure: 190e5, phase: 'liquid', quality: 0, flowRate: 0 },
  nqa1: true, pressureRating: 250,
});

// HP feedwater heater: the last step, 162 C to T_FEED, on 25 bar bleed.
// No `extractionSource` here: the bleed point is the turbine's own
// extraction node, reached through val-bleed-1. (That tag makes a heater
// shell the turbine's first stage; on an earlier arrangement it turned the
// bleed into the machine's inlet and the main steam did no work.)
// Tubes at 188 bar, not 170: the feed-train pressure LADDER at design flow is
// boiler 165 + bundle orifices ~20 + piping ~2. Nodes seeded a rung low let
// the pump hammer the line while the solve re-finds the ladder.
// Shell at 16.3 bar saturated (204 C): the heater makes its duty at a few K
// of approach, and the shell settles a breath above the feed it is heating.
// Seeding it hotter is not conservative: at 36 bar it drove 435 MW into the
// tube side's stiff liquid and burst it in half a second.
// QUALITY 0.023, NOT 0.25: it is a MASS fraction, and 0.023 is FWH_LEVEL of
// water at this pressure. At 0.25 the shell starts nearly dry, the drain
// slams to its 2% stop and stays there. (When the bleed was a tap off the
// 165 bar main steam header that was fatal: the shell walked to 53 bar and
// burst at 64 s. Bled from the turbine, the 25 bar stage is the most it sees.)
const FWH_TUBE_NOZZLE = feedwaterHeater('fwh-1', 'HP Feedwater Heater', 69, 101, {
  tubeCount: 900, tubeRating: 250, shellRating: 40,
  tube: { temperature: START.feed, pressure: 188e5 },
  shell: { temperature: 479, pressure: 17.7e5, quality: 0.026 },
});

// Extraction valve: on the bleed line from the turbine's first stage to the
// HP heater shell, throttled by ctl-fwh-1 to hold the feed temperature. It is
// listed as the `from` end of its outlet connection last, so that is the
// connection it throttles.
add('val-bleed-1', {
  type: 'valve', label: 'FWH Extraction Valve',
  valveType: 'gate',
  // Stainless 304H rather than the low-alloy default: kept from when this
  // valve hung off the 565 C main steam header, where a low-alloy body
  // creep-ruptured in minutes (see val-msv-1). On the extraction line it
  // sees the first stage's outlet steam instead.
  material: 'stainless-304',
  position: { x: 74, y: 84 }, rotation: 0, elevation: 2,
  diameter: 0.16, opening: 0.175,
  // The extraction LINE's inventory. This valve is the only node that
  // represents that line, and the factory's lumping pass credits a small
  // node only HALF of each adjacent connection - the other halves go to the
  // big nodes at the far ends. Left at the factory floor for a valve body
  // (0.01 m3 was the floor for a 0.1 m valve) the node passes tens of kg/s
  // of steam through almost no inventory: it turned over a quarter of
  // itself per step, and the throughput sanity guard rejected 22k steps over
  // a 300 s run - 78% of ALL rejections in the preset.
  volume: 0.3,
  ports: ports([['val-bleed-1-in', -0.1, 0], ['val-bleed-1-out', 0.1, 0]]),
  fluid: { temperature: 500, pressure: P_EXTRACTION, phase: 'vapor', quality: 1, flowRate: 0 },
  nqa1: false, pressureRating: 60,
});

// Non-return valves, one per bleed. A heater shell and the deaerator are pools
// of saturated water open to the turbine: when a trip collapses the stage
// pressure that water flashes, and without these the steam goes back through
// the blading and overspeeds the machine. A control valve is no substitute,
// since it takes many seconds to stroke shut.
// The volume is the bleed line's inventory (see val-bleed-1); light flaps,
// since 0.1 bar of cracking pressure would be a tenth of the LP stage's.
for (const [id, label, x, y, diameter, volume, pressure] of [
  ['val-nrv-hp-1', 'HP Heater Bleed Non-Return Valve', 74, 88, 0.16, 0.3, P_EXTRACTION],
  ['val-nrv-da-1', 'Deaerator Bleed Non-Return Valve', 83.5, 84, 0.3, 1.0, P_EXTRACTION_DA],
  ['val-nrv-lp-1', 'LP Heater Bleed Non-Return Valve', 87, 84, 0.6, 3.0, P_EXTRACTION_LP],
] as const) {
  add(id, {
    type: 'valve', label, valveType: 'check',
    position: { x, y }, rotation: 0, elevation: 2,
    diameter, opening: 1, crackingPressure: 1000, volume,
    ports: ports([[`${id}-in`, -0.1, 0, 'in'], [`${id}-out`, 0.1, 0, 'out']]),
    fluid: { temperature: { [P_EXTRACTION]: 500, [P_EXTRACTION_DA]: 440, [P_EXTRACTION_LP]: 380 }[pressure as number], pressure: pressure * 0.97, phase: 'vapor', quality: 1, flowRate: 0 },
    nqa1: false, pressureRating: 60,
  });
}

// Heater drain valves, holding the level in each shell. The drains cascade
// down the train, each to the next lower-pressure vessel: the HP heater's
// 200 C drain into the deaerator, where it gives up its heat, and the LP
// heater's into the condenser.
for (const [id, label, x, y, opening, temperature, pressure] of [
  ['val-fwhdr-1', 'HP Heater Drain Valve', 72, 109, 0.079, 479, 17.6e5],
  ['val-lphdr-1', 'LP Heater Drain Valve', 95, 93, 0.128, 374, 1.1e5],
] as const) {
  add(id, {
    type: 'valve', label, valveType: 'gate',
    position: { x, y }, rotation: 0, elevation: 0,
    diameter: 0.1, opening,
    ports: ports([[`${id}-in`, -0.1, 0], [`${id}-out`, 0.1, 0]]),
    fluid: { temperature, pressure, phase: 'liquid', quality: 0, flowRate: 0 },
    nqa1: false, pressureRating: 60,
  });
}

// ---------------------------------------------------------------------------
// Controls
// ---------------------------------------------------------------------------
// A once-through SG has no water level to hold, so the control pairing differs
// from the PWR preset: the turbine governor holds MAIN STEAM PRESSURE, and
// feedwater flow follows the steam leaving, trimmed on STEAM OUTLET
// TEMPERATURE (too little feed and the tube bundle runs away hot, too much
// and it floods toward saturation). Rods hold core outlet temperature.
//
// The panels stand in the control building, three rows of four.
const CTL_BLDG = { x: 80, y: 57, width: 16, length: 12, height: 5 };
add('bui-ctl', {
  type: 'building', label: 'Control Building',
  position: { x: CTL_BLDG.x, y: CTL_BLDG.y }, rotation: 0, elevation: 0,
  shape: 'rectangle', width: CTL_BLDG.width, length: CTL_BLDG.length, height: CTL_BLDG.height,
  wallThickness: 0.6, steelFraction: 0.05, pressureRating: 2,
  fillLevel: 0, ports: [],
  fluid: { temperature: 293, pressure: 101325, phase: 'vapor', quality: 1, flowRate: 0 },
  initialNcg: AIR,
  nqa1: true,
});
function controller(id: string, label: string, row: number, column: number, pid: Record<string, unknown>) {
  add(id, {
    type: 'controller', controllerType: 'pid', label,
    position: { x: CTL_BLDG.x + (column - 1.5) * 3.5, y: CTL_BLDG.y + (1 - row) * 4 }, rotation: 0, elevation: 0,
    width: 2.5, height: 2.5, ports: [], pid, containedBy: 'bui-ctl',
  });
}

controller('ctl-rods-1', 'Rod Control (Core Outlet T)', 0, 0, {
  sensor: { kind: 'node-temperature', targetId: 'cb-1' },
  setpoint: T_CORE_OUT,
  actuator: { kind: 'control-rods', targetId: '', min: 0, max: 1, rateLimit: 0.001 },
});

// SG control philosophy, learned the hard way: the design point is OPEN-LOOP
// STABLE with both actuators parked at their design values. If pressure dips,
// the feed pump delivers more against the lower head while the turbine passes
// less - both restoring. If inventory creeps up, generation rises, pressure
// rises, the pump backs down. The controllers are therefore AUTHORITY-BOUNDED
// trims around those design positions (governor 0.05-0.45, feed pump speed
// 0.40-1.0). Every unbounded or mis-paired scheme tried in tuning found a way
// to rail an actuator on an unreachable setpoint and carry the plant out of
// the stable basin:
//   - governor-on-pressure choked a drying boiler into hot stagnation and
//     burst the vessel at 91 bar (low steam pressure means low GENERATION;
//     strangling the outflow is the wrong answer - see ctl-msp-1 for what
//     made this pairing work in the end);
//   - feed-on-temperature and governor-on-temperature both wound up against
//     a two-phase node whose T is pinned to T_sat < 374 C, far below the
//     565 C setpoint - monotone windup into flooding or freeze-up;
//   - an unbounded flow-holding governor railed wide open chasing 77 kg/s
//     from a flooded boiler that could only generate 65, collapsing the
//     secondary to 27 bar saturated.
controller('ctl-msp-1', 'Steam Pressure (Governor)', 0, 1, {
  // Pressure-holding governor, take two. The original attempt at this
  // pairing died in a dry-side death spiral: at low pressure it closed, and
  // a DRY boiler could not raise pressure no matter how bottled, so the
  // primary lost its heat sink and burst. What broke the spiral is the
  // feed pump's curve: at low pressure the pump over-delivers strongly (head
  // margin), refloods the boiler, and generation resumes - so "close and let
  // pressure build" now always works. High pressure -> open (invert), low ->
  // close; the steam dump and primary safety valve guard the corners.
  sensor: { kind: 'node-pressure', targetId: 'hx-1-tube' },
  setpoint: P_STEAM,
  invert: true,
  // EHC-grade authority, not startup-roll gentleness: at 165 bar the plant
  // sits 55 bar under the critical point, and a +40 bar excursion collapses
  // the dome - the boiling section (the boiler's own negative feedback)
  // vanishes geometrically and the pressure runs away. The governor must
  // kill excursions in the first seconds; real electro-hydraulic governors
  // act in tenths of a second for exactly this reason.
  aggressiveness: 2.0,
  // 0.1-s scans and a 2-s stroke across the band: a once-through boiler
  // carries ~4 s of thermal inertia, so its open-loop pressure drifts ~6 bar
  // per MW-second of mismatch - real Benson-class plants hold their point
  // with exactly this grade of electro-hydraulic governor, and nothing
  // slower can.
  scanPeriod: 0.1,
  actuator: { kind: 'governor-valve', targetId: 'turbine-1', min: 0.05, max: 0.45, rateLimit: 0.25 },
});

// Turbine bypass: holds the header at P_DUMP when the turbine cannot take the
// steam, and stays shut otherwise. It was a pop valve with 3% blowdown, and
// chattered: fully open it passes a full plant's steam, the header holds about
// a second of that, and so it slammed open and shut once a second for as long
// as the turbine was off. Throttling is what a real bypass does; the safety
// valves above it are the pop valves.
//
// The gains are set by hand because the automatic ones answer to the wrong
// inventory. They are sized from the sensed node alone, the ~90 kg in the
// header, but the boiler tubes stand open to it and hold most of what sets
// the pressure: 10 bar high opened the valve 3%, and the safety valves
// chattered instead. Sensing a bundle would give the right inventory and the
// wrong pressure once that bundle is isolated. Full stroke over 20 bar holds
// a full-power turbine trip to 179 bar here, which keeps the bundles just under
// the 185 bar safeties; half that band rings, and a slower integral lifts them.
controller('ctl-dump-1', 'Turbine Bypass (Steam Dump)', 1, 3, {
  sensor: { kind: 'node-pressure', targetId: 'pipe-ms-1' },
  setpoint: P_DUMP,
  invert: true,
  gains: { kp: 1 / 20e5, ki: 1 / 100e5 },
  scanPeriod: 0.1,
  actuator: { kind: 'valve-position', targetId: 'val-msv-1', min: 0, max: 1, rateLimit: 1 },
});

// Feedwater heater outlet temperature, trimmed by the extraction valve. The
// setpoint IS T_FEED - this loop is what makes the design feedwater
// temperature real instead of an initial condition. Slewed at 0.02/s because
// extraction steal comes straight off turbine work; the full stroke is
// allowed because at the stage's 25 bar even a wide-open line only passes
// about what the heater needs (see val-bleed-1).
controller('ctl-fwh-1', 'FW Heater Outlet Temp', 1, 2, {
  sensor: { kind: 'node-temperature', targetId: 'fwh-1-tube' },
  setpoint: T_FEED,
  aggressiveness: 1.0,
  actuator: { kind: 'valve-position', targetId: 'val-bleed-1', min: 0, max: 1.0, rateLimit: 0.02 },
});

// Heater shell levels: high level -> open the drain (hence invert). A minimum
// 0.02 opening keeps the drain from latching shut and flooding the tube
// bundle, which would kill the heater's duty.
for (const [id, label, column, heater, valve] of [
  ['ctl-fwhlvl-1', 'HP Heater Level', 0, 'fwh-1', 'val-fwhdr-1'],
  ['ctl-lphlvl-1', 'LP Heater Level', 1, 'fwh-lp-1', 'val-lphdr-1'],
] as const) {
  controller(id, label, 2, column, {
    sensor: { kind: 'node-level', targetId: `${heater}-shell` },
    setpoint: FWH_LEVEL,
    invert: true,
    aggressiveness: 1.5,
    actuator: { kind: 'valve-position', targetId: valve, min: 0.02, max: 1.0, rateLimit: 0.05 },
  });
}

// Deaerator level: the condensate valve makes up whatever the feed pumps take.
// Slow on purpose. The tank is there to absorb the difference, and cold
// condensate admitted in a hurry quenches its steam space and drops the feed
// pumps' suction pressure.
controller('ctl-dalvl-1', 'Deaerator Level', 2, 2, {
  sensor: { kind: 'node-level', targetId: 'deaerator-1' },
  setpoint: DA_LEVEL,
  aggressiveness: 1.0,
  actuator: { kind: 'valve-position', targetId: 'val-dalcv-1', min: 0, max: 1.0, rateLimit: 0.02 },
});

// Three-element feedwater control. Every SINGLE-element active feed loop
// failed: pressure trim has positive feedback when flooded (more feed cools
// the boiler, pressure falls, it demands more feed); temperature trim winds
// up against a two-phase node pinned at T_sat; bare level trim fights
// shrink-swell. Three-element evades all three because the dominant term is
// FEEDFORWARD - match the steam leaving, summed over both bundles - and the
// third element only trims around it. The pump curve's droop is still
// underneath as the fallback if the loop saturates.
//
// The steam-flow feedforward reads the two bundle lines at their isolation
// valves (distinct component pairs, so the plain flow ids apply). That is
// upstream of everything that takes steam: the turbine, the heater
// extraction bled from it, and the dump. A real three-element loop meters
// total steam flow upstream of every extraction, and it matters: an earlier
// feedforward that missed the ~15-25 kg/s heater bleed ran the feed short by
// that much, the boiler drained (tube mass 450 -> 250 kg over 900 s), the
// superheat section grew to ~3/4 of the tube, and the steam leaving
// approached the helium inlet: ~710 C at 165 bar instead of the design 565.
// The 304H extraction valve then creep-ruptured at t~900 s of a run with no
// fault in it - honestly, at that temperature. (Dump flow is counted too,
// since the MSSV is downstream of these meters; a relief pop chased with
// feed is the swing the aggressiveness note below is about.)
//
// The trim is on OUTLET STEAM TEMPERATURE. Matching steam flow only holds
// the inventory wherever it happens to be, and in a once-through boiler that
// inventory IS the steam temperature: the outlet runs toward the helium
// inlet as the superheat section lengthens. Level was the wrong handle on
// it - a 1 kg/s-per-metre level trim never stopped the slow dry-out even
// with the bleed metered (steam 600-680 C and climbing at 1500 s, valve
// creep life ~2 h). Hotter -> drier -> more feed.
//
// It was on superheat FRACTION (0.35) for a while, as a stand-in for the
// temperature before the boiler reported one. But the fraction that makes
// 565 C is a property of the heat transfer, not of the plant's design: by
// the time the loop actually held 0.35 the steam it made was 527 C, and
// 565 C wanted 0.40. The temperature is what the turbine and the creep life
// of every valve downstream are designed to, so it is what the loop holds.
// The gain is small because the boiler does the integrating: any feed over
// the steam drawn accumulates as inventory and cools the outlet, so the
// loop rests only where feed equals draw AND the outlet is at T_STEAM.
const T_STEAM_TRIM_GAIN = 0.1;   // kg/s of feed per kelvin of outlet steam over T_STEAM
// The same reading off both bundles, averaged, as a flow correction.
const steamTemperatureTrim = (gain: number) => ['hx-1-tube', 'hx-1-tube-b2'].map(targetId => ({
  op: 'scale' as const, factor: gain / 2, offset: -gain / 2 * T_STEAM,
  input: { kind: 'otsg-outlet-temperature' as const, targetId },
}));
const feedPumpFlow = (n: number) => ({
  kind: 'connection-flow' as const, targetId: `flow-fw-pump-${n}-val-fpcv-${n}`,
});

// Each pump makes up whatever the OTHER one is not delivering, up to its own
// limit. Asking each for half of the demand works only while both run: the
// demand is the steam flow, and a boiler on one pump boils what that pump
// gives it, so the survivor's half is half of its own delivery and the two
// walk down together. They stop where the temperature trim alone is the whole
// feed - 18 kg/s, with the steam 180 K hot and staying there (F = (F + trim)/2,
// so trim = F).
//
// The limit is a pump's 10% margin over its rating. The curve would let one
// pump run out to 72 kg/s, 80% over, which no feed pump is allowed to do; the
// plant runs back instead (see the circulators below).
const FEED_PUMP_LIMIT = 1.1 * FEED_PUMP_RATED_FLOW;   // kg/s
for (const [n, column] of [[1, 0], [2, 1]] as const) controller(`ctl-fw-${n}`, `Feedwater Pump ${n} (3-element)`, 1, column, {
  sensor: feedPumpFlow(n),
  setpoint: {
    op: 'min',
    inputs: [
      { op: 'const', value: FEED_PUMP_LIMIT },
      { op: 'diff', inputs: [
        { op: 'sum', inputs: [
          // Steam leaving the two bundles (through their isolation valves)
          { kind: 'connection-flow', targetId: 'flow-hx-1-val-msiv-1' },
          { kind: 'connection-flow', targetId: 'flow-hx-1-val-msiv-2' },
          ...steamTemperatureTrim(T_STEAM_TRIM_GAIN),
        ] },
        feedPumpFlow(3 - n),
      ] },
    ],
  },
  // Both pumps answer the same error, so together they are twice as fast as
  // either: 1.25 each is 2.5 for the feed as a whole. 2.5, not the 4.0 a bench
  // retune used: against governor/relief cycling
  // the hotter loop swung feed 0 -> 40 kg/s and the swings themselves
  // cornered the boiler's books. 2.5 still turns the auto-tune's 120 s
  // integral time (glacial against 40 kg/s errors) into ~50 s, without
  // chasing every relief pop.
  aggressiveness: 1.25,
  scanPeriod: 0.25,   // feedwater control on the same fast-plant footing
  // min 0.40, not 0.05: below the ~0.47 deadhead the pump moves no water at
  // boiler pressure, so everything under the cliff is one dead actuator
  // band - and a loop that dives into it needs seconds of ramp just to get
  // its gradient back while the boiler drains. 0.40 keeps the low end just
  // under the cliff: still nearly zero flow, never out of authority.
  actuator: { kind: 'pump-speed', targetId: `fw-pump-${n}`, min: 0.40, max: 1.0, rateLimit: 0.05 },
});

// Makeup: opens only when the hotwell is short. Set below where the level
// rides at power, so that in ordinary running the valve is shut and the
// circuit is closed; what brings it in is water lost outdoors.
controller('ctl-makeup-1', 'Hotwell Makeup', 2, 3, {
  sensor: { kind: 'node-level', targetId: 'condenser-1' },
  setpoint: HOTWELL_MAKEUP_LEVEL,
  aggressiveness: 1.0,
  actuator: { kind: 'valve-position', targetId: 'val-makeup-1', min: 0, max: 1.0, rateLimit: 0.05 },
});

// NO controller holds the hotwell UP to a level by the condensate pump - one was starving the plant. Its 0.80 setpoint
// needed 115 t of water in a 144 m3 condenser shell when the whole secondary
// only holds 51 t, so it was unreachable by construction, and the loop
// answered by driving the condensate pump to its 0.05 minimum. That collapsed
// the FEED PUMP's suction from 16 bar to 0.02 bar and flashed it two-phase -
// the feed pump was pumping steam - after which feed delivery went erratic,
// the boiler flooded to 23 t, steam pressure sagged, and the governor railed
// shut trying to raise it. Every symptom of the oscillation traced back here.
//
// The condensate pump runs at fixed speed, and the hotwell takes whatever
// swing the deaerator's level control puts on it. The circuit is closed, so
// the two levels together say how much water the plant has.

// ---------------------------------------------------------------------------
// Primary loop connections (helium) - DOWNWARD core flow
// ---------------------------------------------------------------------------
// Design-point loop flows, seeded onto the connections so an at-the-design-
// point start does not begin from rest: with every flow at zero the feed
// pump momentarily rams its shutoff head into the feed train (287 bar was
// accepted into fwh-1-tube before the solve caught up) and the governor's
// draw arrives as a step. 78.6 kg/s of helium carries 200 MWt across the
// 490 K core rise; 77 kg/s of water is the design steam/feed flow.
const HE_FLOW_INIT = THERMAL_POWER / (5195 * (T_CORE_OUT - T_CORE_IN));
// Top plenum -> core top, then down through the bed. The pebbles, the loop's
// dominant flow resistance, are added by the factory from the core's own design.
connect('rv-1', 'rv-1-core-in', 'cb-1', 'cb-1-top',
  { initialFlowRate: HE_FLOW_INIT, fromElevation: BARREL.top + BARREL_TOP_GAP / 2, toElevation: CORE_BARREL_HEIGHT,
    flowArea: 1.76, length: 8.9, resistanceCoeff: 1.5 });
// Core bottom -> hot gas duct inner pipe, at the duct centerline
connect('cb-1', 'cb-1-bottom', 'cv-1', 'cv-1-inner-in',
  { initialFlowRate: HE_FLOW_INIT, fromElevation: 0, toElevation: DUCT_OD / 2, flowArea: 0.78, length: 3, resistanceCoeff: 1.5 });
// Core bottom -> defuel chute: a dead end, full of pebbles
connect('cb-1', 'cb-1-bottom', 'pipe-chute-1', 'pipe-chute-1-right',
  { initialFlowRate: 0, fromElevation: 0, toElevation: 0, flowArea: +(Math.PI * CHUTE_BORE ** 2 / 4).toFixed(4),
    length: +BARREL.bottom.toFixed(2), resistanceCoeff: 1.5 });
// Duct inner pipe -> bundle shell top
connect('cv-1', 'cv-1-inner-out', 'hx-1', 'hx-1-shell-1',
  { initialFlowRate: HE_FLOW_INIT, fromElevation: DUCT_OD / 2, toElevation: SG_BUNDLE_HEIGHT, flowArea: 0.78, length: 3, resistanceCoeff: 1.5 });
// Bundle shell bottom -> SG vessel space (low): an open internal discharge,
// so the pressure vessel only ever holds ~260 C gas
connect('hx-1', 'hx-1-shell-2', 'tank-sg-1', 'tank-sg-in',
  { initialFlowRate: HE_FLOW_INIT, fromElevation: 1, toElevation: SG_BUNDLE_BASE + 1, flowArea: 2.0, length: 2, resistanceCoeff: 0.5 });
// Vessel space (under the dome) -> each circulator -> duct annulus -> RPV
// downcomer, entering LOW on the vessel (the duct elevation). The annulus is
// DOWNSTREAM of the circulators, as in the real plant.
for (const [pump, suction] of [['pump-1a', 'tank-sg-suction-a'], ['pump-1b', 'tank-sg-suction-b']] as const) {
  connect('tank-sg-1', suction, pump, `${pump}-inlet`,
    { initialFlowRate: HE_FLOW_INIT / 2, fromElevation: CIRCULATOR_BASE, toElevation: 0, flowArea: 0.3, length: 2, resistanceCoeff: 1 });
  // Into the annulus at the duct's axis. It is DRAWN on the top side, the
  // side facing the circulators (annulusNozzleDrawElevation)
  connect(pump, `${pump}-outlet`, 'cv-1', 'cv-1-annulus-2',
    { initialFlowRate: HE_FLOW_INIT / 2, fromElevation: 0, toElevation: DUCT_OD / 2, flowArea: 0.5, length: 2, resistanceCoeff: 1 });
}
// Helium flow control: each circulator holds its half of the design mass
// flow by varying its speed, as a variable-speed circulator does (the plant
// infers the flow from differential pressure; the sensor here reads it
// directly). At a fixed speed the flow is whatever the loop's density makes
// it - a colder cold leg packs more helium through the same head - and with
// the rods limited to 100% power any flow over design comes out of the
// core's temperature rise (82 kg/s through the loop instead of 78.6 gave
// 713 C at the outlet instead of 750). Rated speed is the top of the band:
// the circulators are sized with a few percent in hand at design, and have
// no overspeed to offer.
//
// The helium is also held to what the feed pumps can cool. Heat the feed cannot
// take up can only come out as hotter steam, so with the feed at its limit the
// circulators are the only hand left on steam temperature. Rods hold the core
// outlet, so reactor power comes down with the helium.
//
// The limit is set by the feed the running pumps COULD deliver, not the feed
// they are delivering. Feed follows steam and steam follows helium, so helium
// that followed feed would close a circle with nothing in it to fix the load:
// tried, and any shortfall fed on itself (the hot start took helium to 50 kg/s
// and left the steam hotter). A pump counts for its whole limit once it moves a
// quarter of it, and for nothing when it is stopped.
const HE_FEED_MARGIN = 0.95;       // helium per kg of available feed, over the design ratio
const HE_STEAM_TRIM_GAIN = 0.1;    // kg/s of helium off, per kelvin of steam over T_STEAM
const feedPumpAvailable = (n: number) => ({
  op: 'min' as const, inputs: [
    { op: 'const' as const, value: FEED_PUMP_LIMIT },
    { op: 'scale' as const, factor: 4, input: feedPumpFlow(n) },
  ],
});
([['pump-1a', 'A', 2], ['pump-1b', 'B', 3]] as const).forEach(([pump, tag, column]) => {
  controller(`ctl-circ-${tag.toLowerCase()}`, `He Flow (Circulator ${tag} Speed)`, 0, column, {
    sensor: { kind: 'connection-flow', targetId: `flow-${pump}-cv-1` },
    setpoint: {
      op: 'min',
      inputs: [
        { op: 'const', value: HE_FLOW_INIT / 2 },
        { op: 'sum', inputs: [
          ...[1, 2].map(n => ({
            op: 'scale' as const, factor: HE_FEED_MARGIN * HE_FLOW_INIT / 2 / FEED_FLOW, input: feedPumpAvailable(n),
          })),
          ...steamTemperatureTrim(-HE_STEAM_TRIM_GAIN / 2),
        ] },
      ],
    },
    actuator: { kind: 'pump-speed', targetId: pump, min: 0.2, max: 1.0, rateLimit: 0.02 },
  });
});
// Duct annulus -> RPV cold leg, just under the core. The duct is welded to
// the vessel, so both nozzles are the one opening, at the duct's axis.
connect('cv-1', 'cv-1-annulus-1', 'rv-1', 'rv-1-cold-leg',
  { initialFlowRate: HE_FLOW_INIT, fromElevation: DUCT_OD / 2, toElevation: DUCT_CENTERLINE - RPV_LIFT,
    flowArea: 1.0, length: 3, resistanceCoeff: 1.5 });

// ---------------------------------------------------------------------------
// The two halls breathe through the gap around the duct penetration
// ---------------------------------------------------------------------------
connect('bui-rx', 'bui-rx-east', 'bui-sg', 'bui-sg-west',
  { fromElevation: DUCT_CENTERLINE, toElevation: DUCT_CENTERLINE, flowArea: 0.05, length: 1.5, resistanceCoeff: 5 });

// ---------------------------------------------------------------------------
// Secondary: main steam
// ---------------------------------------------------------------------------
// Bundle steam outlets -> steam isolation valves -> main steam line. Steam
// comes off the upper header at the very top of each bundle - the elevated
// takeoff draws VAPOR, and the OTSG model hands it the superheat section's
// enthalpy. The bundle lines and valves are full-bore (0.03 m2); the
// THROTTLE that sets rated steam flow is on the line into the turbine below.
for (const [n, port] of [[1, 'hx-1-tube-top'], [2, 'hx-1-tube-top-b2']] as const) {
  connect('hx-1', port, `val-msiv-${n}`, `val-msiv-${n}-in`,
    { initialFlowPhase: 'vapor', initialFlowRate: FEED_FLOW / 2, fromElevation: SG_STEAM_NOZZLE, toElevation: 0,
      flowArea: 0.03, length: 4, resistanceCoeff: 1, fromPhaseTolerance: 0 });
  connect(`val-msiv-${n}`, `val-msiv-${n}-out`, 'pipe-ms-1', 'pipe-ms-1-left',
    { initialFlowPhase: 'vapor', initialFlowRate: FEED_FLOW / 2, fromElevation: 0, toElevation: 0,
      flowArea: 0.03, length: 3, resistanceCoeff: 1 });
}
// Main steam line -> stop valve (header bore, no area stated so it takes
// the pipe's) -> turbine first stage. ALL the steam enters here, the bleed
// included, so the seat it is governed at (val-tsv-1) is 0.02 m2, chosen so the design 77 kg/s
// passes at the design drop and the governor's 0.25 start. The throttling
// drop from the header is taken there, so its area is what sets the steam
// flow at a given governor opening; the pipe on to the turbine is the
// header's bore. A
// once-through bundle has no two-phase pool to pin its pressure, so an
// oversized inlet simply blows the tube side down in seconds.
connect('pipe-ms-1', 'pipe-ms-1-right', 'val-tsv-1', 'val-tsv-1-in',
  { initialFlowPhase: 'vapor', initialFlowRate: FEED_FLOW, fromElevation: 0, toElevation: 0,
    resistanceCoeff: 1 });
connect('val-tsv-1', 'val-tsv-1-out', 'turbine-1', 'inlet',
  { initialFlowPhase: 'vapor', initialFlowRate: FEED_FLOW, fromElevation: 0, toElevation: 0,
    flowArea: 0.0962, length: 3, resistanceCoeff: 2 });
// NO turbine-exhaust pipe: at 0.07 bar a duct of any plausible size holds
// only a few kg of vapor while the whole exhaust flow passes through it, so
// it pins the plant's timestep via the throughput sanity check (it was the
// single biggest step-rejector in the 900 s tuning runs, 99% of rejections).
// The turbine exhausts directly into the condenser, which is large and
// partly flooded - exactly the neck-mounted arrangement of a real LP turbine
// anyway. The opening is sized for the steam, 0.05 m2 per kg/s at full load,
// and K 1 is the exit velocity lost in the condenser.
connect('turbine-1', 'outlet', 'condenser-1', 'condenser-1-inlet',
  { initialFlowPhase: 'vapor', initialFlowRate: CONDENSATE_FLOW - EXTRACTION_FLOW_LP, fromElevation: 0, toElevation: 4, flowArea: 4, length: 6, resistanceCoeff: 1 });

// Turbine bypass off the main steam line, which both bundles relieve
// through, discharging into the condenser (full design steam flow at the
// lift pressure; see val-msv-1 for the sizing)
connect('pipe-ms-1', 'pipe-ms-1-right', 'val-msv-1', 'val-msv-1-in',
  { fromElevation: 0, toElevation: 0, flowArea: 0.005, length: 5, resistanceCoeff: 2 });
connect('val-msv-1', 'val-msv-1-out', 'condenser-1', 'condenser-1-dump',
  { fromElevation: 0, toElevation: 3.4, flowArea: 0.005, length: 15, resistanceCoeff: 2 });

// Safety valves, straight off each bundle's steam header and out by the roof
for (const [n, port] of [[1, 'hx-1-tube-top'], [2, 'hx-1-tube-top-b2']] as const) {
  connect('hx-1', port, `val-mssv-${n}`, `val-mssv-${n}-in`,
    { fromElevation: SG_STEAM_NOZZLE, toElevation: 0, flowArea: 0.005, length: 4, resistanceCoeff: 1, fromPhaseTolerance: 0 });
  connect(`val-mssv-${n}`, `val-mssv-${n}-out`, 'atmosphere', 'environment',
    { fromElevation: 0, toElevation: MSSV_STACK, flowArea: 0.005, length: 15, resistanceCoeff: 2 });
}

// Bleeds enter each shell near its top, above the drain pool: a nozzle under
// water sends that water, not steam, back up the line when a trip turns the
// flow round. toOpeningHeight is the nozzle's own bore. Without it a line that
// climbs is taken to see a stretch of the vessel as tall as its climb, and the
// deaerator's water ran down its bleed line from a nozzle standing in steam.
const BLEED_NOZZLE = 6.5;
// Heater extraction: turbine first stage -> extraction valve -> heater
// shell. The initial flow on the extraction port is what the factory sizes
// the stage nozzle around (rated flow less this bleed passes on to the
// exhaust). The valve meters on its outlet connection (listed last).
connect('turbine-1', 'extraction-1', 'val-bleed-1', 'val-bleed-1-in',
  { initialFlowPhase: 'vapor', initialFlowRate: EXTRACTION_FLOW, fromElevation: 0, toElevation: 0, flowArea: 0.02, length: 10, resistanceCoeff: 2 });
connect('val-bleed-1', 'val-bleed-1-out', 'val-nrv-hp-1', 'val-nrv-hp-1-in',
  { initialFlowPhase: 'vapor', initialFlowRate: EXTRACTION_FLOW, fromElevation: 0, toElevation: 0, flowArea: 0.02, length: 3, resistanceCoeff: 1 });
connect('val-nrv-hp-1', 'val-nrv-hp-1-out', 'fwh-1', 'fwh-1-shell-1',
  { initialFlowPhase: 'vapor', initialFlowRate: EXTRACTION_FLOW, fromElevation: 0, toElevation: BLEED_NOZZLE, toOpeningHeight: 0.16, flowArea: 0.02, length: 12, resistanceCoeff: 1 });

// Deaerator and LP heater bleeds, each through its non-return valve. Bores
// follow the steam: the lower the stage the bigger the pipe.
connect('turbine-1', 'extraction-2', 'val-nrv-da-1', 'val-nrv-da-1-in',
  { initialFlowPhase: 'vapor', initialFlowRate: EXTRACTION_FLOW_DA, fromElevation: 0, toElevation: 0, flowArea: 0.07, length: 10, resistanceCoeff: 2 });
connect('val-nrv-da-1', 'val-nrv-da-1-out', 'deaerator-1', 'deaerator-1-steam',
  { initialFlowPhase: 'vapor', initialFlowRate: EXTRACTION_FLOW_DA, fromElevation: 0, toElevation: 5, toOpeningHeight: 0.3, flowArea: 0.07, length: 32, resistanceCoeff: 3 });
connect('turbine-1', 'extraction-3', 'val-nrv-lp-1', 'val-nrv-lp-1-in',
  { initialFlowPhase: 'vapor', initialFlowRate: EXTRACTION_FLOW_LP, fromElevation: 0, toElevation: 0, flowArea: 0.28, length: 10, resistanceCoeff: 1 });
connect('val-nrv-lp-1', 'val-nrv-lp-1-out', 'fwh-lp-1', 'fwh-lp-1-shell-1',
  { initialFlowPhase: 'vapor', initialFlowRate: EXTRACTION_FLOW_LP, fromElevation: 0, toElevation: BLEED_NOZZLE, toOpeningHeight: 0.6, flowArea: 0.28, length: 15, resistanceCoeff: 1 });

// ---------------------------------------------------------------------------
// Secondary: condensate and feed train
// ---------------------------------------------------------------------------
connect('condenser-1', 'condenser-1-bottom', 'cond-pump-1', 'cond-pump-1-inlet',
  { initialFlowPhase: 'liquid', initialFlowRate: CONDENSATE_FLOW, fromElevation: 0.1, toElevation: 0, flowArea: 0.2, length: 4 });
// Condensate pump -> discharge check -> LP heater tubes -> control valve ->
// deaerator, in above the water
connect('cond-pump-1', 'cond-pump-1-outlet', 'val-cpcv-1', 'val-cpcv-1-in',
  { initialFlowPhase: 'liquid', initialFlowRate: CONDENSATE_FLOW, fromElevation: 0, toElevation: 0, flowArea: 0.05, length: 2 });
connect('val-cpcv-1', 'val-cpcv-1-out', 'fwh-lp-1', 'fwh-lp-1-tube-1',
  { initialFlowPhase: 'liquid', initialFlowRate: CONDENSATE_FLOW, fromElevation: 0, toElevation: LP_TUBE_NOZZLE, flowArea: 0.05, length: 6 });
connect('fwh-lp-1', 'fwh-lp-1-tube-2', 'val-dalcv-1', 'val-dalcv-1-in',
  { initialFlowPhase: 'liquid', initialFlowRate: CONDENSATE_FLOW, fromElevation: LP_TUBE_NOZZLE, toElevation: 0, flowArea: 0.05, length: 7 });
connect('val-dalcv-1', 'val-dalcv-1-out', 'deaerator-1', 'deaerator-1-cond',
  { initialFlowPhase: 'liquid', initialFlowRate: CONDENSATE_FLOW, fromElevation: 0, toElevation: 5.5, flowArea: 0.05, length: 24, resistanceCoeff: 2 });
// Makeup, and the storage tank's vent to the air
connect('tank-cst-1', 'tank-cst-1-draw', 'val-makeup-1', 'val-makeup-1-in',
  { fromElevation: 0.3, toElevation: 0, flowArea: 0.0078, length: 8, resistanceCoeff: 1 });
connect('val-makeup-1', 'val-makeup-1-out', 'condenser-1', 'condenser-1-makeup',
  { fromElevation: 0, toElevation: 2, flowArea: 0.0078, length: 30, resistanceCoeff: 2 });
connect('tank-cst-1', 'tank-cst-1-vent', 'atmosphere', 'environment',
  { fromElevation: 6.4, flowArea: 0.05, length: 1, resistanceCoeff: 2 });
// Deaerator -> feed pumps -> discharge checks -> HP heater tubes -> check valve
for (const n of [1, 2]) {
  connect('deaerator-1', `deaerator-1-draw-${n}`, `fw-pump-${n}`, `fw-pump-${n}-inlet`,
    { initialFlowPhase: 'liquid', initialFlowRate: FEED_FLOW / 2, fromElevation: 0, toElevation: 0, flowArea: 0.05, length: 20, resistanceCoeff: 1 });
  connect(`fw-pump-${n}`, `fw-pump-${n}-outlet`, `val-fpcv-${n}`, `val-fpcv-${n}-in`,
    { initialFlowPhase: 'liquid', initialFlowRate: FEED_FLOW / 2, fromElevation: 0, toElevation: 0, flowArea: 0.025, length: 3 });
  connect(`val-fpcv-${n}`, `val-fpcv-${n}-out`, 'fwh-1', 'fwh-1-tube-1',
    { initialFlowPhase: 'liquid', initialFlowRate: FEED_FLOW / 2, fromElevation: 0, toElevation: FWH_TUBE_NOZZLE, flowArea: 0.025, length: 5 });
}
connect('fwh-1', 'fwh-1-tube-2', 'val-fwcv-1', 'val-fwcv-1-in',
  { initialFlowPhase: 'liquid', initialFlowRate: FEED_FLOW, fromElevation: FWH_TUBE_NOZZLE, toElevation: 0, flowArea: 0.05, length: 4, resistanceCoeff: 2 });
// FW check valve -> feedwater line -> feed isolation valves -> bundle
// orifices, into the lower header at the bottom of each bundle. The header
// splits to both bundles, each line carrying half the flow area.
// K = 600, not 2: these are the bundle ORIFICES. Two bundles fed from one
// header with no resistance of their own share flow by whichever happens to
// be boiling less, which is unstable - one bundle floods while the other
// dries. A real once-through SG orifices each inlet hard so the split is set
// by geometry instead of by the boiling state.
connect('val-fwcv-1', 'val-fwcv-1-out', 'pipe-fw-1', 'pipe-fw-1-left',
  { initialFlowPhase: 'liquid', initialFlowRate: FEED_FLOW, fromElevation: 0, toElevation: 0, flowArea: 0.05, length: 3, resistanceCoeff: 1 });
for (const [n, port] of [[1, 'hx-1-tube-bottom'], [2, 'hx-1-tube-bottom-b2']] as const) {
  connect('pipe-fw-1', 'pipe-fw-1-right', `val-fwiv-${n}`, `val-fwiv-${n}-in`,
    { initialFlowPhase: 'liquid', initialFlowRate: FEED_FLOW / 2, fromElevation: 0, toElevation: 0,
      flowArea: 0.03, length: 4, resistanceCoeff: 1 });
  connect(`val-fwiv-${n}`, `val-fwiv-${n}-out`, 'hx-1', port,
    { initialFlowPhase: 'liquid', initialFlowRate: FEED_FLOW / 2, fromElevation: 0, toElevation: SG_FEED_NOZZLE,
      flowArea: 0.015, length: 6, resistanceCoeff: 600 });
}

// Heater drains. Valve-side elevations are pinned to the valve port (0.1 m
// for a 0.1 m valve): claiming more draws the line in midair and puts a
// phantom gravity head across the valve. The lift belongs on the far side.
connect('fwh-1', 'fwh-1-shell-2', 'val-fwhdr-1', 'val-fwhdr-1-in',
  { initialFlowPhase: 'liquid', initialFlowRate: EXTRACTION_FLOW, fromElevation: 0, toElevation: 0.1, flowArea: 0.005, length: 8, resistanceCoeff: 2 });
connect('val-fwhdr-1', 'val-fwhdr-1-out', 'deaerator-1', 'deaerator-1-drain',
  { initialFlowPhase: 'liquid', initialFlowRate: EXTRACTION_FLOW, fromElevation: 0.1, toElevation: 5, flowArea: 0.005, length: 28, resistanceCoeff: 4 });
connect('fwh-lp-1', 'fwh-lp-1-shell-2', 'val-lphdr-1', 'val-lphdr-1-in',
  { initialFlowPhase: 'liquid', initialFlowRate: EXTRACTION_FLOW_LP, fromElevation: 0, toElevation: 0.1, flowArea: 0.0078, length: 5, resistanceCoeff: 1 });
connect('val-lphdr-1', 'val-lphdr-1-out', 'condenser-1', 'condenser-1-drain',
  { initialFlowPhase: 'liquid', initialFlowRate: EXTRACTION_FLOW_LP, fromElevation: 0.1, toElevation: 2, flowArea: 0.0078, length: 18, resistanceCoeff: 2 });

// ---------------------------------------------------------------------------
// Primary safety valve: off the SG vessel head, discharging into the SG hall
// ---------------------------------------------------------------------------
connect('tank-sg-1', 'tank-sg-top', 'val-prel-1', 'val-prel-1-in',
  { fromElevation: SG_VESSEL_HEIGHT, toElevation: 0, flowArea: 0.008, length: 3, resistanceCoeff: 2 });
connect('val-prel-1', 'val-prel-1-out', 'bui-sg', 'bui-sg-vent-1',
  { fromElevation: 0, toElevation: PREL_ELEVATION, flowArea: 0.008, length: 6, resistanceCoeff: 2 });

// ---------------------------------------------------------------------------
// RCCS thermosyphon: tank -> down the outside -> panels -> up -> tank
// ---------------------------------------------------------------------------
// Nothing drives this but density. Cold water falls 26 m from the tank to the
// bottom of the panels and the warmed water climbs the same 26 m back, so the
// head is g times the difference between those two columns - a couple of kPa,
// nothing, and it is enough because there is almost nothing to push against.
// The LINES set the flow, not the tubes: 120 parallel 60 mm bores are
// hydraulically invisible (~10 Pa at design) while the 0.15 m headers at K~8
// take the whole head. Lands ~10 kg/s and ~25 K of rise at the ~1 MW on-load
// duty, which is what these systems are built to do.
// Each panel's outlet is at its TOP (10 m up): steam made in a panel has to
// be able to leave it. With both nozzles at the bottom the steam was trapped
// under the panel's roof, pushed all 3 t of water out into the tank, blew
// down and reflooded - every few minutes, for hours (xe100-sbo, 2026-11-15).
connect('rccs-tank-1', 'rccs-tank-1-draw', 'rccs-panel-1', 'rccs-panel-1-in',
  { initialFlowPhase: 'liquid', initialFlowRate: 6.5, fromElevation: 0, toElevation: 0,
    flowArea: 0.0177, length: 32, resistanceCoeff: 8 });
connect('rccs-panel-1', 'rccs-panel-1-out', 'rccs-panel-2', 'rccs-panel-2-in',
  { initialFlowPhase: 'liquid', initialFlowRate: 6.5, fromElevation: 10, toElevation: 0,
    flowArea: 0.0177, length: 10, resistanceCoeff: 2 });
connect('rccs-panel-2', 'rccs-panel-2-out', 'rccs-tank-1', 'rccs-tank-1-return',
  { initialFlowPhase: 'liquid', initialFlowRate: 6.5, fromElevation: 10, toElevation: 0,
    flowArea: 0.0177, length: 18, resistanceCoeff: 6 });
connect('rccs-tank-1', 'rccs-tank-1-vent', 'val-rccs-1', 'val-rccs-1-in',
  { fromElevation: 16, toElevation: 0, flowArea: 0.008, length: 3, resistanceCoeff: 2 });
connect('val-rccs-1', 'val-rccs-1-out', 'bui-rx', 'bui-rx-vent-2',
  { fromElevation: 0, toElevation: RCCS_LIFT + 42, flowArea: 0.008, length: 6, resistanceCoeff: 2 });
connect('bui-rx', 'bui-rx-vent-2', 'val-rccs-vb-1', 'val-rccs-vb-1-in',
  { fromElevation: RCCS_LIFT + 42, toElevation: 0, flowArea: 0.0177, length: 1, resistanceCoeff: 2 });
connect('val-rccs-vb-1', 'val-rccs-vb-1-out', 'rccs-tank-1', 'rccs-tank-1-vb',
  { fromElevation: 0, toElevation: 16, flowArea: 0.0177, length: 1, resistanceCoeff: 2 });

// ---------------------------------------------------------------------------
// The lengths above are what each line would be with everything close by. One
// that cannot reach across the layout as it stands is as long as it has to be,
// and a line that states none (half of the pipe it joins) lengthens that pipe.
// ---------------------------------------------------------------------------
{
  const plant = { components: new Map(components), connections } as unknown as Parameters<typeof shortConnections>[0];
  const upTo = (m: number) => Math.ceil(m * 10 - 1e-6) / 10;
  for (const { connection, span } of shortConnections(plant)) {
    if (connection.length !== undefined) { connection.length = upTo(span); continue; }
    const ends = [connection.fromComponentId, connection.toComponentId].map(id => plant.components.get(id));
    const line = ends.find(c => c?.type === 'pipe');
    if (line?.type !== 'pipe') throw new Error(`${connection.fromPortId} -> ${connection.toPortId} states no length and joins no pipe`);
    line.length = upTo(2 * span);
  }
  const left = shortConnections(plant);
  if (left.length > 0) throw new Error(`Still too short: ${left.map(s => s.connection.fromPortId).join(', ')}`);
}

// ---------------------------------------------------------------------------
const out = { components, connections };
const target = path.join(OUT_DIR, 'xe100.json');
fs.writeFileSync(target, JSON.stringify(out, null, 2) + '\n');
console.log(`Wrote ${target}: ${components.length} components, ${connections.length} connections`);

// ---------------------------------------------------------------------------
// Scenario presets: the same plant with a timed accident sequence attached
// (src/simulation/scenario-types.ts). The events act on the plant exactly as
// an operator would, after a settling period from the design-point start.
// scripts/xe100-scenarios.ts runs these same files headless.
// ---------------------------------------------------------------------------
const SETTLE = 400; // s at the design point before the fault

const stationBlackout = {
  description: 'Station blackout at t=400 s: circulators, feed and condensate pumps trip, ' +
    'turbine shut, rods drop on loss of power. The pebble bed rides it out on decay heat and ' +
    'the reflector-to-cavity heat path alone.',
  events: [{
    time: SETTLE,
    message: 'Station blackout - circulators, feed, condensate and cooling water pumps tripped, turbine shut, rods dropped',
    actions: [
      // Loss of ALL forced cooling, the design-basis event this plant is
      // built around - not just the helium circulators. A station blackout
      // takes the feed and condensate pumps with it and shuts the turbine.
      { kind: 'pump', id: 'pump-1a', running: false, speed: 0 },
      { kind: 'pump', id: 'pump-1b', running: false, speed: 0 },
      { kind: 'pump', id: 'fw-pump-1', running: false, speed: 0 },
      { kind: 'pump', id: 'fw-pump-2', running: false, speed: 0 },
      { kind: 'pump', id: 'cond-pump-1', running: false, speed: 0 },
      // The condenser's cooling water pumps
      { kind: 'pump', id: 'condenser-1', running: false, speed: 0 },
      // Speed controllers off with the machines they drive, or they wind up
      // commanding a dead machine and slam the speed back the moment anything
      // returns.
      { kind: 'controller', id: 'ctl-circ-a', mode: 'manual', manualOutput: 0 },
      { kind: 'controller', id: 'ctl-circ-b', mode: 'manual', manualOutput: 0 },
      { kind: 'controller', id: 'ctl-fw-1', mode: 'manual', manualOutput: 0 },
      { kind: 'controller', id: 'ctl-fw-2', mode: 'manual', manualOutput: 0 },
      // Nothing left to pump condensate, and the makeup valve is air-operated:
      // both water valves go shut
      { kind: 'controller', id: 'ctl-dalvl-1', mode: 'manual', manualOutput: 0 },
      { kind: 'controller', id: 'ctl-makeup-1', mode: 'manual', manualOutput: 0 },
      // Governor shut with the turbine: fully, a blackout trips it. (It was
      // 0.02 only because the governor actuator once bottomed out there; the
      // leak blew the SG down to the condenser through every blackout.)
      { kind: 'controller', id: 'ctl-msp-1', mode: 'manual', manualOutput: 0 },
      { kind: 'turbine-governor', id: 'turbine-1', value: 0 },
      // The extraction line feeds a heater with no drain pumps left; shut it
      // with the plant.
      { kind: 'valve', id: 'val-bleed-1', position: 0 },
      { kind: 'controller', id: 'ctl-fwh-1', mode: 'manual', manualOutput: 0 },
      // The rod drives hold the rods on power: losing it drops them. (Holding
      // them through a blackout is an extra failure - a scenario that wants
      // it leaves this out and puts ctl-rods-1 in manual.)
      { kind: 'scram', reason: 'loss of power to the control rod drives - rods released' },
    ],
  }],
};

// Depressurized loss of forced cooling: the HTGR design-basis heat-up. The
// blackout of stationBlackout plus a break in the primary pressure boundary,
// so the bed loses its helium as well as its circulators - convection inside
// the vessel collapses and decay heat must leave by conduction and
// radiation alone (bed -> reflector -> vessel wall -> RCCS). Fuel peaks a
// day or two later; the TRISO barrier is what keeps the source term at the
// as-manufactured defect level. The break is a ~60 mm opening high on the
// RPV (an instrument or relief nozzle shearing off), the size range DLOFC
// analyses use: it blows the primary down in minutes rather than seconds.
const depressurizedCooldown = {
  description: 'Depressurized loss of forced cooling at t=400 s: station blackout plus a ' +
    '~60 mm break high on the RPV into the reactor building; the rods drop. Helium blows down, ' +
    'in-vessel convection collapses, and decay heat leaves by conduction and radiation ' +
    'through the reflector to the vessel wall and the RCCS.',
  events: [{
    time: SETTLE,
    message: 'Primary boundary breached (~60 mm, top of RPV) with station blackout, rods dropped',
    actions: [
      ...stationBlackout.events[0].actions,
      {
        kind: 'burst', id: 'rv-1', area: 0.003, elevation: 18,
        breachMessage: 'RPV nozzle sheared - primary helium blowing down into the reactor building',
      },
    ],
  }],
};

// Defuel chute break: the chute cracks open in the fuel handling room under
// the reactor, halfway down its run. The 0.2 m opening (a few pebble
// diameters) both blows the primary down and lets the bed drain through it
// at the Beverloo rate - ~8 kg/s, the whole core in an hour and a half -
// onto that room's floor, where the hot pebbles pile up in air
// (PebbleSpillRateOperator). Station blackout as in the DLOFC.
// It comes early, as the tube rupture below does.
const CHUTE_BREAK = 40; // s
const chuteBreak = {
  description: 'Defuel chute break at t=40 s: the pipe the pebbles leave the core by ' +
    'breaks in the room below the reactor, with station blackout; the rods drop. Helium blows down through the 0.2 m ' +
    'opening and the pebble bed drains out through it onto that room\'s floor, ' +
    'where the spilled pebbles heat up under their own decay heat and burn in the air.',
  events: [{
    time: CHUTE_BREAK,
    message: 'Defuel chute broken below the RPV with station blackout, rods dropped, steam generator isolated',
    actions: [
      ...stationBlackout.events[0].actions,
      {
        kind: 'burst', id: 'pipe-chute-1', area: Math.PI * 0.1 * 0.1, elevation: 0,
        breachMessage: 'Defuel chute broken - helium and pebbles pouring into the room below the reactor',
      },
      // The steam and feed isolation valves shut on the trip, as they do on a
      // blackout. Left coupled to the dead turbine loop the steam generator's
      // tubes flood, which the OTSG model could not represent when this was
      // written.
      ...['val-msiv-1', 'val-msiv-2', 'val-fwiv-1', 'val-fwiv-2']
        .map(id => ({ kind: 'valve', id, position: 0 })),
    ],
  }],
};

// SG tube rupture. There is no leak valve in this plant: the rupture is a
// scripted burst of one bundle's tube node, which discharges into the shell
// the way any tube failure does. 3e-4 m2 is a single severed 19 mm tube,
// double-ended (~2.3e-4 m2) with a little margin, 5 m up the bundle.
// The fault comes early, not after SETTLE: the plant starts close enough to its
// design point, and what this preset is for only begins at the rupture. It
// comes at power, as a real one does, with nothing scripted after it: tripping
// and isolating the steam generator is the operator's move. (A turbine trip
// used to come first, from when steam pressure sagged to near the helium's and
// an at-power rupture would only have swapped a little gas. The governor holds
// 165 bar now, about 100 bar over the helium.)
const SGTR_BREAK = 40; // s, tube rupture
const tubeRupture = {
  description: 'At t=40 s, at full power, an SG tube ruptures: steam at about 160 bar into ' +
    '60-bar helium, carried to the hot graphite where it gasifies to H2 and CO. Nothing ' +
    'trips by itself.',
  events: [
    {
      time: SGTR_BREAK,
      message: 'SG tube ruptured (full 3e-4 m2 double-ended)',
      actions: [{
        kind: 'burst', id: 'hx-1-tube', area: 3e-4, elevation: 5,
        breachMessage: 'SG tube severed - boiler water and steam blowing into the primary helium',
      }],
    },
  ],
};

for (const [file, scenario] of [
  ['xe100-sbo.json', stationBlackout],
  ['xe100-dlofc.json', depressurizedCooldown],
  ['xe100-chute.json', chuteBreak],
  ['xe100-sgtr.json', tubeRupture],
] as const) {
  const t = path.join(OUT_DIR, file);
  fs.writeFileSync(t, JSON.stringify({ ...out, scenario }, null, 2) + '\n');
  console.log(`Wrote ${t}: ${scenario.events.length} scenario event(s)`);
}
